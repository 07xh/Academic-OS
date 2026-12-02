"""Direct TickTick MCP client for the existing rule-based Windows collector.

No AI client or agent is required on the PC. This module speaks MCP over HTTP
using the same TickTick MCP endpoint and Personal Access Token convention as
syskuku/wechat-todo. Only the local collector calls write tools.
"""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
import json
import re
import urllib.error
import urllib.parse
import urllib.request

from http_utils import NoRedirect
from task_subject import normalize_task_subject

ENDPOINT = "https://mcp.dida365.com"
PROTOCOL = "2025-03-26"
CLIENT_TZ = "Asia/Shanghai"
REVIEW_TAG = "微信待审核"
SOURCE_TAG = "微信来源"
CHANGE_TAG = "微信变更待确认"
SOURCE_PROJECT = "微信读取"
REVIEW_COLUMN = "待确认"
COLUMN_BY_KIND = {
    "homework": "作业学习",
    "exam": "考试安排",
    "signup": "活动通知",
    "activity": "活动通知",
}
SOURCE_MARKER = "【校序微信消息ID:"
TASK_KEY_MARKER = "【校序微信任务键:"
CHAT_KEY_MARKER = "【校序微信群键:"
MAX_RESPONSE = 2_000_000
MAX_LINKS = 3


class TickTickError(Exception):
    pass


def _read_response(response):
    raw = response.read(MAX_RESPONSE + 1)
    if len(raw) > MAX_RESPONSE:
        raise TickTickError("滴答 MCP 响应超过安全上限")
    text = raw.decode("utf-8", errors="strict")
    content_type = response.headers.get("Content-Type", "").lower()
    if "text/event-stream" in content_type:
        for event in text.split("\n\n"):
            data = "\n".join(line[5:].strip() for line in event.splitlines() if line.startswith("data:"))
            if data:
                try:
                    return json.loads(data)
                except ValueError:
                    continue
        raise TickTickError("滴答 MCP 未返回有效事件")
    try:
        return json.loads(text) if text.strip() else None
    except ValueError as exc:
        raise TickTickError("滴答 MCP 返回格式无效") from exc


class Client:
    def __init__(self, token: str, *, opener=None, timeout=20):
        if not isinstance(token, str) or len(token) < 20 or len(token) > 4096 or any(c.isspace() for c in token):
            raise TickTickError("滴答 MCP 令牌格式无效")
        self.token = token
        self.opener = opener or urllib.request.build_opener(NoRedirect())
        self.timeout = timeout
        self.request_id = 0
        self.session_id = ""
        self.protocol = PROTOCOL
        self.tools = {}

    def _post(self, payload, *, notification=False):
        headers = {
            "Authorization": "Bearer " + self.token,
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
            "MCP-Protocol-Version": self.protocol,
            "User-Agent": "Xiaoxu-WeChat-TickTick/1.0",
        }
        if self.session_id:
            headers["MCP-Session-Id"] = self.session_id
        req = urllib.request.Request(ENDPOINT, data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
                                     headers=headers, method="POST")
        try:
            response = self.opener.open(req, timeout=self.timeout)
        except urllib.error.HTTPError as exc:
            if exc.code in (401, 403):
                raise TickTickError("滴答 MCP 认证失败，请检查本机保存的个人访问令牌") from None
            raise TickTickError(f"滴答 MCP 请求失败（HTTP {exc.code}）") from None
        except (urllib.error.URLError, TimeoutError, OSError):
            raise TickTickError("无法连接滴答 MCP，请检查网络或代理") from None
        with response:
            sid = response.headers.get("MCP-Session-Id")
            if sid:
                self.session_id = sid
            if notification and response.status in (200, 202, 204):
                return None
            result = _read_response(response)
        if not isinstance(result, dict):
            raise TickTickError("滴答 MCP 响应不是 JSON-RPC 对象")
        if result.get("error"):
            raise TickTickError("滴答 MCP 返回 JSON-RPC 错误")
        return result

    def rpc(self, method, params=None, *, notification=False):
        payload = {"jsonrpc": "2.0", "method": method}
        if not notification:
            self.request_id += 1
            payload["id"] = self.request_id
        if params is not None:
            payload["params"] = params
        response = self._post(payload, notification=notification)
        if notification:
            return None
        if response.get("id") != self.request_id:
            raise TickTickError("滴答 MCP 响应 ID 不匹配")
        return response.get("result")

    def connect(self):
        init = self.rpc("initialize", {
            "protocolVersion": PROTOCOL,
            "capabilities": {},
            "clientInfo": {"name": "xiaoxu-wechat-collector", "version": "1.0.0"},
        })
        if not isinstance(init, dict) or not init.get("protocolVersion"):
            raise TickTickError("滴答 MCP 初始化失败")
        self.protocol = init["protocolVersion"]
        self.rpc("notifications/initialized", notification=True)
        listed = self.rpc("tools/list", {})
        rows = listed.get("tools", []) if isinstance(listed, dict) else []
        self.tools = {row.get("name"): row for row in rows if isinstance(row, dict) and isinstance(row.get("name"), str)}
        required = {"list_projects", "list_columns", "list_tags", "create_tag", "filter_tasks", "list_completed_tasks_by_date", "get_task_by_id", "create_task", "update_task"}
        missing = required - set(self.tools)
        if missing:
            raise TickTickError("滴答 MCP 缺少必要工具：" + ", ".join(sorted(missing)))
        return self

    def call(self, name, arguments):
        if name not in self.tools:
            raise TickTickError("滴答 MCP 未提供工具：" + name)
        result = self.rpc("tools/call", {"name": name, "arguments": arguments})
        if not isinstance(result, dict):
            raise TickTickError("滴答 MCP 工具返回格式无效：" + name)
        if result.get("isError") is True:
            raise TickTickError("滴答 MCP 工具执行失败：" + name)
        if "structuredContent" in result:
            return result["structuredContent"]
        parts = [item.get("text", "") for item in result.get("content", [])
                 if isinstance(item, dict) and item.get("type") == "text"]
        if not parts:
            return result
        text = "\n".join(parts)
        try:
            return json.loads(text)
        except ValueError:
            return {"text": text}


def _items(value):
    if isinstance(value, list):
        return value
    if isinstance(value, dict):
        for key in ("result", "tasks", "items", "tags", "projects"):
            if isinstance(value.get(key), list):
                return value[key]
    return []


def _task_detail(client, result):
    task_id = result.get("id") or result.get("taskId")
    if not isinstance(task_id, str) or not task_id:
        return None
    tool = getattr(client, "tools", {}).get("get_task_by_id")
    if tool is None:
        argument = "id"  # Legacy adapters without advertised schemas.
    else:
        properties = tool.get("inputSchema", {}).get("properties", {})
        if "task_id" in properties:
            argument = "task_id"
        elif "id" in properties:
            argument = "id"
        else:
            raise TickTickError("滴答任务详情工具参数不受支持")
    value = client.call("get_task_by_id", {argument: task_id})
    if isinstance(value, dict) and isinstance(value.get("result"), dict):
        value = value["result"]
    if isinstance(value, dict) and isinstance(value.get("task"), dict):
        value = value["task"]
    return value if isinstance(value, dict) else None


def _ensure_review_tags(client):
    tags = _items(client.call("list_tags", {}))
    existing = {
        row.get("name") or row.get("label")
        for row in tags if isinstance(row, dict)
    }
    for name in (SOURCE_TAG, REVIEW_TAG, CHANGE_TAG):
        if name not in existing:
            client.call("create_tag", {
                "tag": {"name": name, "label": name, "type": 1}
            })


def _project_id(value):
    if not isinstance(value, dict):
        return None
    for key in ("result", "project", "data"):
        nested = value.get(key)
        if isinstance(nested, dict):
            value = nested
            break
    for key in ("id", "projectId", "project_id"):
        candidate = value.get(key)
        if isinstance(candidate, (str, int)) and str(candidate).strip():
            return str(candidate).strip()
    return None


def _ensure_source_project(client):
    """Resolve the one canonical WeChat project and its four existing columns.

    Never create a second project or silently fall back to the legacy review
    project: a missing/ambiguous target must stop the sync before any write.
    """
    projects = _items(client.call("list_projects", {"offset": 0, "limit": 100}))
    matches = [
        row for row in projects
        if isinstance(row, dict)
        and row.get("name") == SOURCE_PROJECT
        and row.get("closed") is not True
    ]
    if len(matches) != 1:
        if not matches:
            raise TickTickError(
                "滴答清单中未找到「微信读取」项目；为避免再次创建第二项目，本轮未写入"
            )
        raise TickTickError(
            "滴答清单存在多个「微信读取」项目；无法确定唯一写入目标，本轮未写入"
        )
    row = matches[0]
    project_id = row.get("id") or row.get("projectId") or row.get("project_id")
    if not isinstance(project_id, (str, int)) or not str(project_id).strip():
        raise TickTickError("「微信读取」项目缺少有效 ID；本轮未写入")
    project_id = str(project_id).strip()

    expected_columns = {REVIEW_COLUMN, *COLUMN_BY_KIND.values()}
    columns = {}
    for item in _items(client.call("list_columns", {"project_id": project_id})):
        if not isinstance(item, dict):
            continue
        name = item.get("name")
        column_id = item.get("id") or item.get("columnId") or item.get("column_id")
        if name not in expected_columns:
            continue
        if name in columns:
            raise TickTickError(f"「微信读取」存在重复的「{name}」分栏；本轮未写入")
        if not isinstance(column_id, (str, int)) or not str(column_id).strip():
            raise TickTickError(f"「微信读取」的「{name}」分栏缺少有效 ID；本轮未写入")
        columns[name] = str(column_id).strip()
    missing = expected_columns - set(columns)
    if missing:
        raise TickTickError(
            "「微信读取」缺少必要分栏：" + "、".join(sorted(missing)) + "；本轮未写入"
        )
    return project_id, columns


def _needs_review(record):
    action = record.get("action")
    if action in ("cancel", "reschedule", "correct"):
        return True
    deadline = record.get("deadline")
    if isinstance(deadline, dict) and deadline.get("precision") == "ambiguous":
        return True
    if record.get("scopeStatus") == "unscoped":
        return True
    kind = record.get("kind")
    if kind not in COLUMN_BY_KIND:
        return True
    source_messages = record.get("sourceMessages")
    if not isinstance(source_messages, list):
        source_messages = [record.get("sourceMessage") or ""]
    text = " ".join(
        str(value) for value in [record.get("title") or "", *source_messages]
        if value
    )
    if re.search(r"待确认|待定|不确定|是否|另行通知|资格|符合条件|仅限", text):
        return True
    return False


def _target_column(record, columns):
    if _needs_review(record):
        name = REVIEW_COLUMN
    else:
        name = COLUMN_BY_KIND.get(record.get("kind"), REVIEW_COLUMN)
        # A past exam paper or revision resource belongs with study materials,
        # not with scheduled exams or admission-ticket obligations.
        if name == "考试安排":
            source_messages = record.get("sourceMessages")
            if not isinstance(source_messages, list):
                source_messages = [record.get("sourceMessage") or ""]
            text = " ".join(str(value) for value in [record.get("title") or "", *source_messages])
            if (re.search(r"试卷|真题|题库|复习资料", text)
                    and not re.search(r"准考证|考场|考试时间|考试安排|考试通知|考试指南|考试日期|开考", text)):
                name = "作业学习"
    return columns[name], name


def _marker(message_key):
    return SOURCE_MARKER + str(message_key) + "】"


def _notice_marker(notice_key):
    key = str(notice_key or "")
    if not re.fullmatch(r"[A-Za-z0-9_-]{20,80}", key):
        return ""
    return "【校序微信通知ID:" + key + "】"


def _task_marker(task_key):
    key = str(task_key or "")
    if not re.fullmatch(r"[A-Za-z0-9_-]{43}", key):
        return ""
    return TASK_KEY_MARKER + key + "】"


def _chat_marker(chat_key):
    key = str(chat_key or "")
    if not re.fullmatch(r"[A-Za-z0-9_-]{43}", key):
        return ""
    return CHAT_KEY_MARKER + key + "】"


def _record_message_markers(record, marker=""):
    keys = record.get("sourceMessageKeys")
    if not isinstance(keys, list) or not keys:
        keys = [record.get("messageKey")]
    values = []
    for key in keys[:20]:
        if isinstance(key, str) and key:
            value = _marker(key)
            if value not in values:
                values.append(value)
    if marker and marker not in values:
        values.insert(0, marker)
    return values


def _normalise_task_subject(value):
    """Normalize existing TickTick task titles using the shared rules."""
    return normalize_task_subject(value, strip_review_prefix=True)


def _valid_day(value):
    if not isinstance(value, str) or not re.fullmatch(r"20\d{2}-\d{2}-\d{2}", value):
        return None
    try:
        datetime.strptime(value, "%Y-%m-%d")
    except ValueError:
        return None
    return value


def _existing_due_day(task):
    if not isinstance(task, dict):
        return None
    for key in ("dueDate", "due_date"):
        value = task.get(key)
        if isinstance(value, str):
            day = _valid_day(value[:10])
            if day:
                return day
    content = str(task.get("content") or task.get("desc") or "")
    adjusted = re.search(
        r"截止日期调整\s*[：:]\s*20\d{2}-\d{2}-\d{2}\s*(?:→|->)\s*(20\d{2}-\d{2}-\d{2})",
        content,
    )
    if adjusted:
        return _valid_day(adjusted.group(1))
    explicit = re.search(
        r"(?:截止(?:日期)?|新截止日期)\s*[：:]\s*(20\d{2}-\d{2}-\d{2})",
        content,
    )
    return _valid_day(explicit.group(1)) if explicit else None


def _normalise_source_text(value):
    text = str(value or "").casefold()
    text = re.sub(r"https?://\S+", " ", text)
    return re.sub(r"[\W_]+", "", text, flags=re.UNICODE)


def _same_task_cycle(record, existing):
    """Match a replay by due date or exact source text, never by title alone."""
    deadline = record.get("deadline")
    precision = deadline.get("precision") if isinstance(deadline, dict) else "unknown"
    existing_day = _existing_due_day(existing)

    content = str(existing.get("content") or existing.get("desc") or "")
    normalized_content = _normalise_source_text(content)
    source_messages = record.get("sourceMessages")
    if not isinstance(source_messages, list) or not source_messages:
        source_messages = [record.get("sourceMessage") or ""]
    same_source = any(
        len(normalized_source) >= 8 and normalized_source in normalized_content
        for normalized_source in (_normalise_source_text(item) for item in source_messages[:8])
    )

    if precision == "date":
        candidate_day = _valid_day(deadline.get("date"))
        if not candidate_day:
            return False
        if existing_day:
            return candidate_day == existing_day
    return same_source


def _source_chat_matches(content, chat_label):
    """Match the visible source group in both reader and assistant-formatted tasks."""
    target = _normalise_source_text(chat_label)
    if not target:
        return False
    for line in str(content or "").splitlines():
        plain = re.sub(r"[*`]", "", line)
        match = re.search(r"来源\s*[：:]\s*(.*?)\s*[·•]", plain)
        if match and _normalise_source_text(match.group(1)) == target:
            return True
    return False


def _minute_stamp(value):
    match = re.search(
        r"(20\d{2})[-年](\d{1,2})[-月](\d{1,2})日?\s*(\d{1,2}):(\d{2})",
        str(value or ""),
    )
    if not match:
        return ""
    year, month, day, hour, minute = (int(part) for part in match.groups())
    return f"{year:04d}-{month:02d}-{day:02d} {hour:02d}:{minute:02d}"


def _source_time_matches(content, record):
    expected = _minute_stamp(record.get("sentAt"))
    if not expected:
        return False
    for line in str(content or "").splitlines():
        plain = re.sub(r"[*`]", "", line)
        if re.search(r"发送时间\s*[：:]", plain):
            value = re.split(r"发送时间\s*[：:]", plain, maxsplit=1)[1]
            if _minute_stamp(value) == expected:
                return True
        if re.search(r"来源\s*[：:]", plain):
            parts = plain.split("·")
            if len(parts) >= 3 and _minute_stamp(parts[-1]) == expected:
                return True
    return False


def _source_similarity(record, content):
    """Measure source-text coverage without storing message IDs or hashes in tasks."""
    normalized_content = _normalise_source_text(content)
    source_messages = record.get("sourceMessages")
    candidates = list(source_messages[:8]) if isinstance(source_messages, list) else []
    candidates.extend((record.get("sourceMessage"), record.get("title")))
    best = 0.0
    for value in candidates:
        normalized = _normalise_source_text(value)
        if len(normalized) < 8:
            continue
        bigrams = {normalized[index:index + 2] for index in range(len(normalized) - 1)}
        if not bigrams:
            continue
        coverage = sum(1 for gram in bigrams if gram in normalized_content) / len(bigrams)
        best = max(best, coverage)
    return best


def _source_identity_matches(record, content, existing):
    chat_label = record.get("chatLabel") or ""
    if not _source_chat_matches(content, chat_label):
        return False
    similarity = _source_similarity(record, content)
    if similarity < 0.50:
        return False
    # Exact group + minute + strong source overlap identifies the same message
    # even if a later organizer has rewritten the task body or due date.
    if _source_time_matches(content, record) and similarity >= 0.50:
        return True
    # Reposted notices with a different send time still map to the same task
    # only when the source subject and assignment cycle agree.
    return _same_task_cycle(record, {**existing, "content": content})


def _safe_links(value):
    """Keep only short HTTPS links without embedded credentials or secret-like parameters."""
    if not isinstance(value, list):
        return []
    result = []
    sensitive = ("token", "secret", "password", "passwd", "auth", "api_key",
                 "apikey", "signature", "session", "cookie", "credential", "invite_code")
    for raw in value[:3]:
        if not isinstance(raw, str) or not 12 <= len(raw) <= 512 or any(ch.isspace() for ch in raw):
            continue
        try:
            parts = urllib.parse.urlsplit(raw)
            port = parts.port
        except ValueError:
            continue
        if parts.scheme != "https" or not parts.hostname or parts.username or parts.password:
            continue
        if port is not None and not 0 <= port <= 65535:
            continue
        params = urllib.parse.parse_qsl(parts.query, keep_blank_values=True)
        params += urllib.parse.parse_qsl(parts.fragment, keep_blank_values=True)
        if any(any(term in key.lower() for term in sensitive) for key, _ in params):
            continue
        if raw not in result:
            result.append(raw)
    return result



def _markdown_text(value, limit=1000):
    text = str(value or "")
    text = "".join(ch if ord(ch) >= 32 and ord(ch) != 127 else " " for ch in text)
    text = " ".join(text.split())[:limit]
    for char in ("\\", chr(96), "*", "_", "[", "]", "<", ">"):
        text = text.replace(char, "\\" + char)
    return text


def _safe_link_cards(value):
    if not isinstance(value, list):
        return []
    result, seen = [], set()
    for row in value[:MAX_LINKS]:
        if not isinstance(row, dict):
            continue
        title = _markdown_text(row.get("title"), 120)
        description = _markdown_text(row.get("description"), 240)
        urls = _safe_links([row.get("url")]) if row.get("url") else []
        url = urls[0] if urls else ""
        kind = "mini_program" if row.get("kind") == "mini_program" else "link"
        key = (title, description, url, kind)
        if key in seen or not (title or url):
            continue
        seen.add(key)
        result.append({"title": title, "description": description, "url": url, "kind": kind})
    return result


def _safe_attachments(value):
    if not isinstance(value, list):
        return []
    result, seen = [], set()
    for row in value[:10]:
        if not isinstance(row, dict):
            continue
        raw_name = str(row.get("name") or "").strip()
        name = re.split(r"[\\/]", raw_name)[-1]
        name = _markdown_text(name, 180)
        if not name or name in (".", ".."):
            continue
        extension = str(row.get("extension") or "").lower().lstrip(".")
        if not re.fullmatch(r"[a-z0-9]{1,12}", extension):
            extension = ""
        size = row.get("sizeBytes")
        if not isinstance(size, int) or isinstance(size, bool) or size < 0 or size > 2**53:
            size = None
        available = row.get("localAvailable") is True
        key = (name, extension, size)
        if key in seen:
            continue
        seen.add(key)
        preview = _markdown_text(row.get("textPreview"), 320)
        text_status = str(row.get("textStatus") or "")[:40]
        result.append({
            "name": name, "extension": extension,
            "sizeBytes": size, "localAvailable": available,
            "textPreview": preview, "textStatus": text_status,
        })
    return result


def _format_size(size):
    if not isinstance(size, int) or size < 0:
        return ""
    if size >= 1024 * 1024:
        return f"{size / (1024 * 1024):.1f} MB"
    if size >= 1024:
        return f"{size / 1024:.0f} KB"
    return f"{size} B"


def _resource_lines(record):
    cards = _safe_link_cards(record.get("linkCards"))
    attachments = _safe_attachments(record.get("attachments"))
    lines, card_urls = [], set()
    for card in cards:
        title = card["title"] or "打开链接"
        if card["url"]:
            card_urls.add(card["url"])
            line = f"- [{title}]({card['url']})"
        elif card["kind"] == "mini_program":
            line = "- " + title + "（小程序）"
        else:
            line = "- " + title + "（链接地址未保留）"
        if card["description"]:
            line += " · " + card["description"]
        lines.append(line)
    for url in _safe_links(record.get("links")):
        if url not in card_urls:
            lines.append(f"- [打开链接]({url})")
    extension_labels = {
        "pdf": "PDF", "doc": "Word", "docx": "Word",
        "ppt": "PPT", "pptx": "PPT", "xls": "Excel",
        "xlsx": "Excel", "txt": "TXT",
    }
    for item in attachments:
        ext = item["extension"]
        label = extension_labels.get(ext, ext.upper() if ext else "文件")
        status = "本机已找到" if item["localAvailable"] else "本机未找到"
        size = _format_size(item["sizeBytes"])
        detail = " · ".join(part for part in (label, status, size) if part)
        lines.append("- " + chr(96) + item["name"] + chr(96) + "（" + detail + "）")
        if item["textPreview"]:
            lines.append("  摘要：" + item["textPreview"])
        else:
            status_labels = {
                "dependency_missing": "PDF 解析组件未安装",
                "no_text": "未提取到可搜索文字（扫描件需 OCR）",
                "encrypted": "文件受密码保护",
                "too_large": "超过本机读取上限",
                "unsupported": "暂不支持内容提取",
                "read_error": "本机读取失败",
                "invalid_archive": "文件结构无法解析",
                "archive_too_large": "压缩包内容超过读取上限",
                "too_many_entries": "压缩包文件数量超过读取上限",
            }
            status_label = status_labels.get(item["textStatus"])
            if status_label and item["localAvailable"]:
                lines.append("  文本：" + status_label)
    return list(dict.fromkeys(lines))


def _task_priority(record):
    value = record.get("priority", 0) if isinstance(record, dict) else 0
    return value if type(value) is int and value in (0, 1, 3, 5) else 0


def _format_markdown_content(record):
    chat = _markdown_text(record.get("chatLabel") or "已授权微信群", 80)
    sender = _markdown_text(record.get("senderName") or "发言人未识别", 80)
    sent_at = _markdown_text(record.get("sentAt") or "", 40)
    source_messages = record.get("sourceMessages")
    if not isinstance(source_messages, list) or not source_messages:
        source_messages = [record.get("sourceMessage") or record.get("title") or ""]
    source_messages = [
        _markdown_text(item, 500) for item in source_messages[:4] if str(item or "").strip()
    ]
    lines = [f"来源：{chat} · {sender} · {sent_at}"]
    role_labels = {"teacher": "老师/上级", "class_rep": "班委", "monitor": "班长", "student": "普通同学", "other": "其他"}
    sender_role = record.get("senderRole")
    if sender_role in role_labels:
        lines.append("发言人角色：" + role_labels[sender_role])
    priority_reason = _markdown_text(record.get("priorityReason") or "", 60)
    if _task_priority(record) > 0 and priority_reason:
        lines.append("优先级依据：" + priority_reason)
    if record.get("scopeStatus") == "unscoped":
        lines.append("适用范围：通知未明确限定对象，保留人工核对")
    if source_messages:
        lines.extend(["", "内容：" + "；".join(source_messages)])
    deadline = record.get("deadline")
    if isinstance(deadline, dict) and deadline.get("precision") == "date":
        day = str(deadline.get("date") or "")
        try:
            datetime.strptime(day, "%Y-%m-%d")
            lines.extend(["", "截止：" + day])
        except ValueError:
            pass
    elif isinstance(deadline, dict) and deadline.get("precision") == "ambiguous":
        lines.extend(["", "日期待确认：" + _markdown_text(deadline.get("expression") or "时间范围不明确", 40)])

    action = record.get("action") if record.get("action") in ("create", "cancel", "reschedule", "correct") else "create"
    action_labels = {
        "reschedule": "延期/改期通知",
        "cancel": "取消通知",
        "correct": "更正通知",
    }
    if action in action_labels:
        lines.extend(["", "事件：" + action_labels[action] + "（待人工核对）"])
        if action == "cancel":
            lines.append("原任务不会被自动删除或标记完成。")

    resources = _resource_lines(record)
    if resources:
        lines.extend(["", "资料：", *resources])
    return "\n".join(lines)[:6000].rstrip()


def _find_existing_task(client, record, marker, open_tasks, completed_tasks, notice_marker=""):
    title = " ".join(str(record.get("title") or "").split()).casefold()
    subject = str(record.get("taskSubject") or "")
    subject_compact = _normalise_source_text(subject)
    action = record.get("action") if record.get("action") in ("cancel", "reschedule", "correct") else "create"
    is_change = action != "create"
    quoted_followup = record.get("quotedFollowup") is True
    task_marker = _task_marker(record.get("taskKey"))
    match_task_key = bool(task_marker)
    chat_marker = _chat_marker(record.get("chatKey"))
    message_markers = _record_message_markers(record, marker)
    exact_matches = []
    task_matches = []
    ambiguous_task_matches = []
    chat_label = _markdown_text(record.get("chatLabel") or "已授权微信群", 80)

    def matches_source(content, item):
        return (
            any(value in content for value in message_markers)
            or bool(notice_marker and notice_marker in content)
            or _source_identity_matches(record, content, item)
        )

    def add_task_match(row, detail, completed, *, legacy=False, fail_if_cycle_unknown=False):
        item = {**row, **(detail or {}), "_xiaoxuCompleted": completed}
        if legacy:
            item["_xiaoxuLegacyMatch"] = True
        if is_change or quoted_followup or _same_task_cycle(record, item):
            task_matches.append(item)
        elif fail_if_cycle_unknown:
            deadline = record.get("deadline")
            candidate_day = (
                _valid_day(deadline.get("date"))
                if isinstance(deadline, dict) and deadline.get("precision") == "date"
                else None
            )
            existing_day = _existing_due_day(item)
            clearly_different_cycle = bool(
                candidate_day and existing_day and candidate_day != existing_day
            )
            if not clearly_different_cycle:
                ambiguous_task_matches.append(item)

    for rows, completed in ((open_tasks, False), (completed_tasks, True)):
        for row in rows:
            if not isinstance(row, dict):
                continue
            content = str(row.get("content") or row.get("desc") or "")
            if matches_source(content, row):
                exact_matches.append({
                    **row, "_xiaoxuCompleted": completed,
                    "_xiaoxuOriginMatch": _source_identity_matches(record, content, row),
                })
                continue
            if match_task_key and task_marker in content:
                detail = None
                item = {**row, "_xiaoxuCompleted": completed}
                if not (is_change or quoted_followup) and _existing_due_day(item) is None:
                    detail = _task_detail(client, row)
                    detail = {
                        key: value for key, value in (detail or {}).items()
                        if value not in (None, "")
                    }
                add_task_match(
                    row, detail, completed, fail_if_cycle_unknown=not (is_change or quoted_followup)
                )
                continue

            row_title = " ".join(str(row.get("title") or "").split()).casefold()
            same_subject = bool(subject) and _normalise_task_subject(row_title) == subject
            normalized_content = _normalise_source_text(content)
            subject_in_content = bool(
                len(subject_compact) >= 4 and subject_compact in normalized_content
            )
            same_identity = (title and row_title == title) or same_subject or subject_in_content
            if not same_identity:
                continue

            detail = _task_detail(client, row)
            detail_content = str(
                (detail or {}).get("content")
                or (detail or {}).get("desc")
                or content
            )
            detail = {
                key: value for key, value in (detail or {}).items()
                if value not in (None, "")
            }
            merged = {**row, **detail}
            if matches_source(detail_content, merged):
                exact_matches.append({
                    **merged, "_xiaoxuCompleted": completed,
                    "_xiaoxuOriginMatch": _source_identity_matches(record, detail_content, merged),
                })
                continue
            if match_task_key and task_marker in detail_content:
                add_task_match(
                    row, detail, completed, fail_if_cycle_unknown=not (is_change or quoted_followup)
                )
                continue

            same_chat = bool(
                (chat_marker and chat_marker in detail_content)
                or _source_chat_matches(detail_content, chat_label)
            )
            if same_chat:
                add_task_match(
                    row, detail, completed, legacy=True,
                    fail_if_cycle_unknown=not (is_change or quoted_followup),
                )

    if len(exact_matches) == 1:
        return exact_matches[0]
    if len(exact_matches) > 1:
        raise TickTickError(
            "同一微信来源已匹配到多个滴答任务；为避免继续重复创建，本轮已停止，请人工核对"
        )
    if ambiguous_task_matches:
        raise TickTickError(
            "同一事项已存在但无法确认是否属于同一截止周期；为避免重复创建，本轮已停止，请人工核对"
        )
    if task_matches:
        active = [
            item for item in task_matches
            if item.get("_xiaoxuCompleted") is False and item.get("status") in (None, 0)
        ]
        if len(active) == 1:
            return active[0]
        if len(active) > 1:
            reason = "引用回复" if quoted_followup else ("变更通知" if is_change else "同一事项")
            raise TickTickError(
                reason + "匹配到多个同主题任务；为避免误更新或重复创建，本轮已停止，请人工核对"
            )
        if len(task_matches) == 1:
            return task_matches[0]
        raise TickTickError(
            "同一事项匹配到多个历史滴答任务；为避免重复创建，本轮已停止，请人工核对"
        )
    return None


def _append_missing_resources(client, existing, record, marker, notice_marker="", task_marker=""):
    task_id = existing.get("id") or existing.get("taskId")
    if not isinstance(task_id, (str, int)) or not str(task_id):
        return False
    if existing.get("_xiaoxuCompleted") is True or existing.get("status") not in (None, 0):
        return False

    detail = existing
    content = str(detail.get("content") or detail.get("desc") or "")
    message_markers = _record_message_markers(record, marker)
    task_marker = task_marker or _task_marker(record.get("taskKey"))
    match_markers = [*message_markers, notice_marker, task_marker]
    origin_match = existing.get("_xiaoxuOriginMatch") is True
    legacy_match = existing.get("_xiaoxuLegacyMatch") is True
    has_legacy_marker = any(value and value in content for value in match_markers)
    if not content or not (has_legacy_marker or origin_match or legacy_match):
        expanded = _task_detail(client, existing)
        if not expanded:
            return False
        detail = {**existing, **expanded}
        content = str(detail.get("content") or detail.get("desc") or "")
        origin_match = origin_match or _source_identity_matches(record, content, detail)
        has_legacy_marker = any(value and value in content for value in match_markers)
    if not content or not (has_legacy_marker or origin_match or legacy_match):
        return False

    marker_prefixes = (SOURCE_MARKER, "【校序微信通知ID:", TASK_KEY_MARKER, CHAT_KEY_MARKER)
    existing_marker_lines = [
        line.strip() for line in content.splitlines()
        if line.strip().startswith(marker_prefixes)
    ]
    body_lines = [
        line for line in content.splitlines()
        if not line.strip().startswith(marker_prefixes)
    ]
    body = "\n".join(body_lines).rstrip()

    source_messages = record.get("sourceMessages")
    if not isinstance(source_messages, list) or not source_messages:
        source_messages = [record.get("sourceMessage") or record.get("title") or ""]
    source_messages = [
        _markdown_text(item, 500) for item in source_messages[:8] if str(item or "").strip()
    ]
    new_source_messages = [item for item in source_messages if item and item not in body]
    action = record.get("action") if record.get("action") in ("create", "cancel", "reschedule", "correct") else "create"
    action_labels = {
        "reschedule": "延期/改期",
        "cancel": "取消",
        "correct": "更正",
    }
    additions = []
    if action in action_labels:
        change_line = f"变更记录（{action_labels[action]}）：{_markdown_text(record.get('sentAt') or '', 40)}"
        if change_line not in body:
            additions.append(change_line)
            additions.extend(new_source_messages)
        if action == "cancel":
            cancel_note = "原任务未自动删除或标记完成，请人工核对是否确实取消。"
            if cancel_note not in body:
                additions.append(cancel_note)
        else:
            deadline = record.get("deadline")
            due = _due_date(deadline)
            old_due = str(detail.get("dueDate") or existing.get("dueDate") or "")
            if due:
                if old_due and old_due[:10] != due[:10]:
                    additions.append(f"截止日期调整：{old_due[:10]} → {due[:10]}")
                elif not old_due:
                    additions.append("新截止日期：" + due[:10])
            elif isinstance(deadline, dict) and deadline.get("precision") == "ambiguous":
                ambiguous_line = "新日期待确认：" + _markdown_text(deadline.get("expression") or "时间范围不明确", 40)
                if ambiguous_line not in body:
                    additions.append(ambiguous_line)
    elif new_source_messages and not origin_match:
        sent_at = _markdown_text(record.get("sentAt") or "", 40)
        source = "；".join(new_source_messages[:4])
        line = "再次通知：" + sent_at + (" · " + source if source else "")
        if line not in body:
            additions.append(line)

    missing_resources = [line for line in _resource_lines(record) if line not in body]
    if missing_resources:
        additions.extend(["补充资料：", *missing_resources])

    requested_priority = _task_priority(record)
    current_priority = detail.get("priority", existing.get("priority"))
    priority_update = requested_priority > 0 and (type(current_priority) is not int or requested_priority > current_priority)
    priority_reason = _markdown_text(record.get("priorityReason") or "", 60)
    if priority_update and priority_reason and ("优先级依据：" + priority_reason) not in body:
        additions.append("优先级依据：" + priority_reason)
    if not additions and not priority_update and not existing_marker_lines:
        return False

    new_body = body
    if additions:
        new_body = (new_body + "\n\n" if new_body else "") + "\n".join(additions)
    updated_content = new_body[:6000].rstrip()

    task = {"id": str(task_id), "content": updated_content, "kind": "TEXT"}
    if priority_update:
        task["priority"] = requested_priority
    project_id = detail.get("projectId") or existing.get("projectId")
    if isinstance(project_id, str) and project_id:
        task["projectId"] = project_id

    if action in ("reschedule", "correct"):
        due = _due_date(record.get("deadline"))
        old_due = str(detail.get("dueDate") or existing.get("dueDate") or "")
        if due and old_due[:10] != due[:10]:
            task["dueDate"] = due

    if action in action_labels:
        existing_tags = detail.get("tags") or existing.get("tags")
        if isinstance(existing_tags, list) and all(isinstance(value, str) for value in existing_tags):
            task["tags"] = list(dict.fromkeys([*existing_tags, CHANGE_TAG]))

    existing["content"] = updated_content
    if "priority" in task:
        existing["priority"] = task["priority"]
    if "dueDate" in task:
        existing["dueDate"] = task["dueDate"]
    client.call("update_task", {
        "task_id": str(task_id), "task": task, "client_timezone": CLIENT_TZ
    })
    return True


def _due_date(deadline):
    if not isinstance(deadline, dict) or deadline.get("precision") != "date":
        return None
    day = deadline.get("date")
    if not isinstance(day, str) or len(day) != 10:
        return None
    try:
        datetime.strptime(day, "%Y-%m-%d")
    except ValueError:
        return None
    return day + "T23:59:00+08:00"


def sync_records(token, records, *, client_factory=Client):
    """Create candidates directly in TickTick; caller advances cursor only on success."""
    if not records:
        return {"created": 0, "updated": 0, "duplicates": 0, "total": 0}
    client = client_factory(token).connect()
    project_id, columns = _ensure_source_project(client)
    _ensure_review_tags(client)
    now = datetime.now(timezone.utc)
    start = (now - timedelta(days=365)).isoformat(timespec="seconds")
    end = (now + timedelta(days=1)).isoformat(timespec="seconds")
    # Scope deduplication to the canonical project only. Old/archived projects
    # and unrelated personal tasks must never become write targets.
    open_tasks = _items(client.call("filter_tasks", {
        "filter": {"status": [0, -1], "projectIds": [project_id]},
        "client_timezone": CLIENT_TZ
    }))
    completed_tasks = _items(client.call("list_completed_tasks_by_date", {
        "search": {"projectIds": [project_id], "startDate": start, "endDate": end},
        "client_timezone": CLIENT_TZ
    }))
    created = duplicates = updated = 0
    for record in records:
        message_key = record.get("messageKey")
        title = str(record.get("title") or "").strip()
        if not isinstance(message_key, str) or not message_key or not title:
            raise TickTickError("微信候选缺少稳定消息标识或标题；本轮未推进游标")
        marker = _marker(message_key)
        notice_marker = _notice_marker(record.get("noticeKey"))
        task_marker = _task_marker(record.get("taskKey"))
        existing = _find_existing_task(client, record, marker, open_tasks, completed_tasks, notice_marker)
        if existing is not None:
            duplicates += 1
            if _append_missing_resources(client, existing, record, marker, notice_marker, task_marker):
                updated += 1
                task_id = existing.get("id") or existing.get("taskId")
                for row in open_tasks:
                    if (row.get("id") or row.get("taskId")) == task_id:
                        row["content"] = existing.get("content", row.get("content", ""))
                        if "dueDate" in existing:
                            row["dueDate"] = existing["dueDate"]
            continue
        content = _format_markdown_content(record)
        action = record.get("action") if record.get("action") in ("create", "cancel", "reschedule", "correct") else "create"
        action_prefixes = {
            "cancel": "【取消通知待审核】",
            "reschedule": "【改期通知待审核】",
            "correct": "【更正通知待审核】",
        }
        action_prefix = action_prefixes.get(action, "")
        task_title = action_prefix + title[:max(0, 200 - len(action_prefix))]
        column_id, column_name = _target_column(record, columns)
        task_tags = [SOURCE_TAG]
        if column_name == REVIEW_COLUMN:
            task_tags.append(REVIEW_TAG)
        if action != "create":
            task_tags.append(CHANGE_TAG)
        task = {
            "title": task_title,
            "projectId": project_id,
            "columnId": column_id,
            "content": content[:6000],
            "timeZone": CLIENT_TZ,
            "isAllDay": True,
            "tags": task_tags,
            "priority": _task_priority(record),
            "kind": "TEXT",
        }
        due = _due_date(record.get("deadline")) if action != "cancel" else None
        if due:
            task["dueDate"] = due
        result = client.call("create_task", {"task": task, "client_timezone": CLIENT_TZ})
        if isinstance(result, dict) and isinstance(result.get("result"), dict):
            result = result["result"]
        if not isinstance(result, dict) or not (result.get("id") or result.get("taskId")):
            # A timeout after server-side creation is recoverable: the stable
            # marker is checked in active/completed tasks on the next run before another create.
            raise TickTickError("滴答清单未返回任务 ID；本轮游标不推进，重试前会先按消息标识查重")
        created += 1
        created_row = {"id": result.get("id") or result.get("taskId"),
                       "title": task_title, "content": content, "status": 0,
                       "projectId": project_id, "columnId": column_id, "tags": task_tags}
        if "dueDate" in task:
            created_row["dueDate"] = task["dueDate"]
        open_tasks.append(created_row)
    return {"created": created, "updated": updated, "duplicates": duplicates, "total": len(records)}


def verify(token):
    client = Client(token).connect()
    return sorted(client.tools)
