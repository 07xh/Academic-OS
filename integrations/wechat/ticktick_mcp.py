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
from message_enrichment import redact_media_markup
from task_subject import normalize_task_subject

ENDPOINT = "https://mcp.dida365.com"
TICKTICK_HOST = urllib.parse.urlsplit(ENDPOINT).hostname or ""
PROTOCOL = "2025-03-26"
CLIENT_TZ = "Asia/Shanghai"
# Migration-only: strip this legacy tag from old tasks; never create or attach it.
RETIRED_REVIEW_TAG = "微信待审核"
SOURCE_TAG = "微信来源"
CHANGE_TAG = "微信变更待确认"
TARGET_PROJECT = "微信读取"
LEGACY_PROJECT = "微信待确认"
COLUMN_NAMES = ("待确认", "作业学习", "活动通知", "考试安排")
SOURCE_MARKER = "【校序微信消息ID:"
TASK_KEY_MARKER = "【校序微信任务键:"
CHAT_KEY_MARKER = "【校序微信群键:"
MAX_RESPONSE = 2_000_000
MAX_LINKS = 3
SENSITIVE_LINK_SUBSTR = re.compile(
    r"token|secret|password|passwd|credential|jwt|bearer|oauth|ticket|accesskey|"
    r"authkey|passticket|sessionid|jsessionid|cookie|signature|invite[_-]?code", re.I)
SENSITIVE_LINK_PARAM = re.compile(
    r"(?:^|[_-])(?:auth|authorization|session|sid|sig|sas|apikey|api[_-]?key|"
    r"api[_-]?secret|code|key|pass|pwd|ticket|access[_-]?key|auth[_-]?key|"
    r"pass[_-]?ticket|invite[_-]?code)(?:$|[_-])", re.I)
PERCENT_INVALID = re.compile(r"%(?![0-9A-Fa-f]{2})")


class TickTickError(Exception):
    pass


class TickTickProxyHandler(urllib.request.ProxyHandler):
    """Bypass environment proxies only for the TickTick MCP endpoint."""

    def http_open(self, req):
        return self.proxy_open(req, self.proxies.get("http"), "http")

    def https_open(self, req):
        return self.proxy_open(req, self.proxies.get("https"), "https")

    def proxy_open(self, req, proxy, proxy_type):
        host = urllib.parse.urlsplit(req.full_url).hostname or ""
        if host.casefold() == TICKTICK_HOST:
            return None
        return super().proxy_open(req, proxy, proxy_type)


class AmbiguousMatch(TickTickError):
    """A candidate matched more than one plausible existing task."""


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
        self.opener = opener or urllib.request.build_opener(
            NoRedirect(), TickTickProxyHandler()
        )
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


def _ensure_source_tags(client):
    tags = _items(client.call("list_tags", {}))
    existing = {
        row.get("name") or row.get("label")
        for row in tags if isinstance(row, dict)
    }
    for name in (SOURCE_TAG, CHANGE_TAG):
        if name not in existing:
            client.call("create_tag", {
                "tag": {"name": name, "label": name, "type": 1}
            })


PROJECT_PAGE_SIZE = 100
MAX_PROJECT_PAGES = 20


def _find_project_ids(client, name, include_closed=False):
    """Return every matching project ID, paging fully before deduplication."""
    matches = []
    seen_pages = set()
    offset = 0
    for _ in range(MAX_PROJECT_PAGES):
        projects = _items(client.call("list_projects", {
            "offset": offset, "limit": PROJECT_PAGE_SIZE,
        }))
        if not projects:
            return matches
        page_identity = tuple(
            str(row.get("id") or row.get("projectId") or row.get("project_id") or "")
            for row in projects if isinstance(row, dict)
        )
        if page_identity in seen_pages:
            raise TickTickError("滴答清单项目列表分页重复；本轮停止，避免漏查历史项目")
        seen_pages.add(page_identity)
        for row in projects:
            if not isinstance(row, dict) or row.get("name") != name:
                continue
            if not include_closed and row.get("closed") is True:
                continue
            project_id = row.get("id") or row.get("projectId") or row.get("project_id")
            if not isinstance(project_id, (str, int)) or not str(project_id).strip():
                raise TickTickError(f"滴答清单「{name}」项目缺少有效 ID；本轮停止")
            value = str(project_id).strip()
            if value not in matches:
                matches.append(value)
        if len(projects) < PROJECT_PAGE_SIZE:
            return matches
        offset += len(projects)
    raise TickTickError(
        f"滴答清单项目超过安全分页上限（{PROJECT_PAGE_SIZE * MAX_PROJECT_PAGES}）；"
        "本轮停止，避免漏查历史项目"
    )


def _find_project_id(client, name, include_closed=False):
    matches = _find_project_ids(client, name, include_closed=include_closed)
    if len(matches) > 1:
        raise TickTickError(f"滴答清单存在多个「{name}」项目；本轮停止，避免写错位置")
    return matches[0] if matches else None


def _ensure_target_project(client):
    project_id = _find_project_id(client, TARGET_PROJECT)
    if not project_id:
        raise TickTickError("未找到唯一的滴答清单「微信读取」项目；本轮未创建项目或任务")
    return project_id


def _ensure_target_columns(client, project_id):
    columns = _items(client.call("list_columns", {"project_id": project_id}))
    by_name = {
        row.get("name"): str(row.get("id"))
        for row in columns
        if isinstance(row, dict) and row.get("name") in COLUMN_NAMES
        and isinstance(row.get("id"), (str, int)) and str(row.get("id")).strip()
    }
    missing = [name for name in COLUMN_NAMES if name not in by_name]
    if missing:
        raise TickTickError("「微信读取」看板缺少必要分类：" + "、".join(missing) + "；本轮未写入任务")
    return by_name


def _column_for_record(record):
    deadline = record.get("deadline")
    precision = deadline.get("precision") if isinstance(deadline, dict) else "unknown"
    kind = record.get("kind")
    if (
        precision == "ambiguous"
        or record.get("manualReview")
        or record.get("scopeStatus") in ("unscoped", "out_of_scope")
    ):
        return "待确认"
    return {
        "homework": "作业学习",
        "exam": "考试安排",
        "signup": "活动通知",
        "activity": "活动通知",
    }.get(kind, "待确认")


def _task_tags(record, existing=None):
    tags = [
        value for value in (existing if isinstance(existing, list) else [])
        if isinstance(value, str) and value not in (SOURCE_TAG, RETIRED_REVIEW_TAG, CHANGE_TAG)
    ]
    if SOURCE_TAG not in tags:
        tags.append(SOURCE_TAG)
    action = record.get("action") if record.get("action") in ("cancel", "reschedule", "correct") else "create"
    if action != "create":
        tags.append(CHANGE_TAG)
    return list(dict.fromkeys(tags))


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


def _sensitive_link_params(raw):
    for piece in re.split(r"[&;]", raw):
        if not piece:
            continue
        raw_name = piece.split("=", 1)[0]
        if PERCENT_INVALID.search(raw_name):
            return True
        try:
            name = urllib.parse.unquote(raw_name, errors="strict").strip()
        except UnicodeDecodeError:
            return True
        if name and (SENSITIVE_LINK_SUBSTR.search(name) or SENSITIVE_LINK_PARAM.search(name)):
            return True
    return False


def _safe_links(value):
    """Keep only short HTTPS links without embedded credentials or secret-like parameters."""
    if not isinstance(value, list):
        return []
    result = []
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
        if _sensitive_link_params(parts.query) or _sensitive_link_params(parts.fragment):
            continue
        if any(ord(ch) < 0x20 or ch == "\x7f" for ch in raw):
            continue
        if raw not in result:
            result.append(raw)
    return result



def _markdown_text(value, limit=1000):
    text = redact_media_markup(str(value or ""))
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


def _quote_lines(record):
    lines = []
    for ref in record.get("quoteReferences") or []:
        if not isinstance(ref, dict) or not ref.get("sentAt") or not ref.get("replyAt"):
            continue
        source = "原通知：" + _markdown_text(ref["sentAt"], 30)
        if ref.get("senderName"):
            source += " · " + _markdown_text(ref["senderName"], 80)
        if ref.get("text"):
            source += " · " + _markdown_text(ref["text"], 250)
        media = ref.get("media")
        if media and ref.get("quotedAt"):
            source += "（引用" + _markdown_text(media, 12) + " " + _markdown_text(ref["quotedAt"], 30) + "）"
        reply = "引用跟进：" + _markdown_text(ref["replyAt"], 30)
        if ref.get("reply"):
            reply += " · " + _markdown_text(ref["reply"], 400)
        for line in (source, reply):
            if line not in lines:
                lines.append(line)
    return lines


def _format_markdown_content(record, marker, notice_marker=""):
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
    refs = _quote_lines(record)
    if refs:
        lines.extend(["", *refs])
    deadline = record.get("deadline")
    if isinstance(deadline, dict) and deadline.get("precision") == "date":
        day = str(deadline.get("date") or "")
        try:
            datetime.strptime(day, "%Y-%m-%d")
            due = _due_date(deadline)
            clock = (" " + due[11:16]) if due and deadline.get("time") else ""
            lines.extend(["", "截止：" + day + clock])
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

    body = "\n".join(lines)
    return body[:6000].rstrip()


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


def _source_chat_matches(content, chat_label):
    chat = _normalise_source_text(chat_label)
    if not chat:
        return False
    for line in str(content or "").splitlines()[:20]:
        normalized = _normalise_source_text(line)
        if "来源" in normalized and chat in normalized:
            return True
    return False


def _source_text_matches(record, content):
    normalized_content = _normalise_source_text(content)
    source_messages = record.get("sourceMessages")
    if not isinstance(source_messages, list) or not source_messages:
        source_messages = [record.get("sourceMessage") or ""]
    for value in source_messages[:8]:
        normalized = _normalise_source_text(value)
        if len(normalized) >= 8 and normalized in normalized_content:
            return True
    return False


def _timestamp_minute(value):
    match = re.search(
        r"(20\d{2})[-/.年](\d{1,2})[-/.月](\d{1,2})日?\s*[T ]?(\d{1,2}):(\d{2})",
        str(value or ""),
    )
    if not match:
        return None
    try:
        parts = tuple(int(value) for value in match.groups())
        datetime(*parts)
    except (TypeError, ValueError):
        return None
    return parts


def _source_timestamp_matches(record, content):
    """Match summarized legacy tasks by the exact source chat, sender and minute."""
    chat = _normalise_source_text(record.get("chatLabel"))
    sent_at = _timestamp_minute(record.get("sentAt"))
    if not chat or not sent_at:
        return False
    source_lines = [
        line for line in str(content or "").splitlines()[:20]
        if "来源" in _normalise_source_text(line)
    ]
    if not any(chat in _normalise_source_text(line) for line in source_lines):
        return False
    sender = _normalise_source_text(record.get("senderName"))
    sender = re.sub(r"^编号", "", sender)
    if sender and not any(sender in _normalise_source_text(line) for line in source_lines):
        return False
    lines = str(content or "").splitlines()[:20]
    # Current task bodies keep chat, sender and sentAt together on the
    # "来源：群聊 · 发言人 · 时间" line. Older manually summarized entries
    # may instead have a separate "发送时间：" line; support both formats.
    timestamp_lines = source_lines + [
        line for line in lines
        if "发送时间" in _normalise_source_text(line)
    ]
    return any(_timestamp_minute(line) == sent_at for line in timestamp_lines)


def _has_inferred_quote(record):
    return any(isinstance(ref, dict) and ref.get("inferred") for ref in record.get("quoteReferences") or [])


def _quoted_source_matches(record, row, content):
    for ref in record.get("quoteReferences") or []:
        if not isinstance(ref, dict):
            continue
        key = ref.get("sourceKey")
        if key and _marker(key) in content:
            return True
        anchor = {"chatLabel": record.get("chatLabel"), "senderName": ref.get("senderName"),
                  "sentAt": ref.get("sentAt")}
        if not anchor["senderName"] or not _source_timestamp_matches(anchor, content):
            continue
        excerpt = _normalise_source_text(ref.get("text"))
        if len(excerpt) >= 4 and excerpt == _normalise_source_text(row.get("title")):
            return True
        if len(excerpt) >= 14 and (
            excerpt[:28] in _normalise_source_text(content) or _task_similarity(record, row) >= 0.30
        ):
            return True
    return False


def _bigram_similarity(left, right):
    left = _normalise_task_subject(left)
    right = _normalise_task_subject(right)
    if len(left) < 4 or len(right) < 4:
        return 0.0
    left_pairs = {left[index:index + 2] for index in range(len(left) - 1)}
    right_pairs = {right[index:index + 2] for index in range(len(right) - 1)}
    denominator = min(len(left_pairs), len(right_pairs))
    return len(left_pairs & right_pairs) / denominator if denominator else 0.0


def _task_similarity(record, task):
    subject = str(record.get("taskSubject") or record.get("title") or "")
    title = str(task.get("title") or "")
    return max(
        _bigram_similarity(subject, title),
        _bigram_similarity(record.get("title") or "", title),
    )


def _same_task_cycle(record, existing, similarity=0.0):
    deadline = record.get("deadline")
    precision = deadline.get("precision") if isinstance(deadline, dict) else "unknown"
    candidate_day = _valid_day(deadline.get("date")) if precision == "date" else None
    existing_day = _existing_due_day(existing)
    content = str(existing.get("content") or existing.get("desc") or "")
    source_match = (
        _source_text_matches(record, content)
        or _source_timestamp_matches(record, content)
    )
    if candidate_day and existing_day:
        delta = abs((datetime.strptime(candidate_day, "%Y-%m-%d") -
                     datetime.strptime(existing_day, "%Y-%m-%d")).days)
        if delta == 0:
            return source_match or similarity >= 0.28
        if delta == 1:
            return source_match or similarity >= 0.34
        return False
    return source_match


def _strip_internal_markers(content):
    text = str(content or "")
    text = re.sub(r"【校序微信(?:消息ID|通知ID|任务键|群键):[^】]+】", "", text)
    text = re.sub(r"\n{3,}", "\n\n", text)
    return text.rstrip()


def _find_existing_task(client, record, marker, open_tasks, completed_tasks, notice_marker="",
                        target_project_id=None, legacy_project_ids=None):
    if record.get("unresolvedQuote"):
        raise AmbiguousMatch("无法可靠定位这条媒体引用对应的原通知；本项待核对")
    action = record.get("action") if record.get("action") in ("cancel", "reschedule", "correct") else "create"
    is_change = action != "create"
    task_marker = _task_marker(record.get("taskKey"))
    message_markers = _record_message_markers(record, marker)
    legacy_project_id_set = {str(value) for value in (legacy_project_ids or [])}
    exact_target, exact_legacy = [], []
    reference_target, reference_legacy = [], []
    semantic_target, semantic_legacy = [], []
    ambiguous = []

    def matches_source(content):
        return (
            any(value in content for value in message_markers)
            or bool(notice_marker and notice_marker in content)
        )

    for rows, completed in ((open_tasks, False), (completed_tasks, True)):
        for row in rows:
            if not isinstance(row, dict):
                continue
            project_id = str(row.get("projectId") or target_project_id or "")
            if project_id != str(target_project_id or "") and project_id not in legacy_project_id_set:
                continue
            content = str(row.get("content") or row.get("desc") or "")
            row_title = " ".join(str(row.get("title") or "").split()).casefold()
            subject = str(record.get("taskSubject") or "")
            similarity = _task_similarity(record, row)

            if not content and (similarity >= 0.2 or task_marker):
                detail = _task_detail(client, row)
                if detail:
                    content = str(detail.get("content") or detail.get("desc") or "")
                    row = {**row, **detail}
                    similarity = _task_similarity(record, row)

            item = {**row, "_xiaoxuCompleted": completed}
            exact = matches_source(content)
            chat_marker = _chat_marker(record.get("chatKey"))
            same_chat = (
                bool(chat_marker and chat_marker in content)
                or _source_chat_matches(content, record.get("chatLabel"))
            )
            has_task_key = bool(task_marker and task_marker in content)

            if _quoted_source_matches(record, row, content):
                item["_xiaoxuSourceOwned"] = exact or has_task_key
                (reference_target if project_id == target_project_id else reference_legacy).append(item)
                continue
            if exact:
                item["_xiaoxuSourceOwned"] = True
                (exact_target if project_id == target_project_id else exact_legacy).append(item)
                continue

            if has_task_key:
                item["_xiaoxuSourceOwned"] = True
                if is_change or _same_task_cycle(record, item, similarity):
                    (semantic_target if project_id == target_project_id else semantic_legacy).append(item)
                else:
                    candidate_day = (
                        _valid_day(record.get("deadline", {}).get("date"))
                        if isinstance(record.get("deadline"), dict)
                        and record.get("deadline", {}).get("precision") == "date"
                        else None
                    )
                    existing_day = _existing_due_day(item)
                    clearly_different_cycle = bool(
                        candidate_day and existing_day and candidate_day != existing_day
                    )
                    if not clearly_different_cycle:
                        ambiguous.append(item)
                continue

            same_identity = bool(subject) and (
                _normalise_task_subject(row_title) == subject
                or similarity >= 0.30
            )
            legacy_already_merged = (
                project_id != target_project_id
                and "已合并到「微信读取」中的对应任务；此记录仅作历史保留。" in content
                and same_chat
                and _source_text_matches(record, content)
            )
            if legacy_already_merged:
                # Historical entries explicitly marked as merged remain dedupe-only,
                # even when their old title differs from the newer canonical subject.
                semantic_legacy.append(item)
                continue
            if same_chat and same_identity and (
                is_change or _same_task_cycle(record, item, similarity)
            ):
                (semantic_target if project_id == target_project_id else semantic_legacy).append(item)

    def unique_or_stop(items, message):
        unique = {}
        for item in items:
            task_id = item.get("id") or item.get("taskId")
            unique[str(task_id or id(item))] = item
        if len(unique) > 1:
            raise AmbiguousMatch(message)
        return next(iter(unique.values())) if unique else None

    target_ref = unique_or_stop(reference_target, "引用原通知匹配到多条滴答任务；本项待核对")
    if target_ref:
        return target_ref
    legacy_ref = unique_or_stop(reference_legacy, "引用原通知匹配到多条历史任务；本项待核对")
    if legacy_ref:
        return legacy_ref
    if _has_inferred_quote(record):
        raise AmbiguousMatch("媒体引用只能推定原通知，且未找到对应的滴答任务；本项待核对")
    if record.get("quoteReferences") and (exact_target or exact_legacy):
        raise AmbiguousMatch("找到旧的独立回复任务，但无法定位原通知任务；本项待核对")
    target_exact = unique_or_stop(
        exact_target, "同一微信消息已匹配到多个「微信读取」任务；本轮停止，避免继续重复写入"
    )
    if target_exact:
        return target_exact

    target_semantic = unique_or_stop(
        semantic_target, "同一事项在「微信读取」中匹配到多个任务；本轮停止，避免误更新或重复创建"
    )
    if target_semantic:
        return target_semantic

    if ambiguous:
        raise AmbiguousMatch("同一事项已存在但无法确认是否属于同一截止周期；本轮停止，避免重复创建")

    legacy_exact = unique_or_stop(
        exact_legacy, "同一微信消息在旧项目中匹配到多个任务；本轮停止，请人工核对"
    )
    if legacy_exact:
        return legacy_exact

    return unique_or_stop(
        semantic_legacy, "同一事项在旧项目中匹配到多个任务；本轮停止，请人工核对"
    )


def _source_copy_matches(record, marker, notice_marker, open_tasks, completed_tasks):
    """Find exact source-linked copies across the canonical and all legacy projects."""
    message_markers = _record_message_markers(record, marker)
    found = {}
    for rows, completed in ((open_tasks, False), (completed_tasks, True)):
        for row in rows:
            if not isinstance(row, dict):
                continue
            content = str(row.get("content") or row.get("desc") or "")
            marker_match = (
                any(value in content for value in message_markers)
                or bool(notice_marker and notice_marker in content)
            )
            chat = _normalise_source_text(record.get("chatLabel"))
            sender = _normalise_source_text(record.get("senderName"))
            sender = re.sub(r"^编号", "", sender)
            source_identity_match = bool(chat) and any(
                "来源" in _normalise_source_text(line)
                and chat in _normalise_source_text(line)
                and (not sender or sender in _normalise_source_text(line))
                for line in content.splitlines()[:20]
            )
            source_match = (
                _source_timestamp_matches(record, content)
                or (source_identity_match and _source_text_matches(record, content))
            )
            if not marker_match and not source_match:
                continue
            task_id = row.get("id") or row.get("taskId")
            project_id = row.get("projectId")
            key = str(task_id or f"{project_id}:{row.get('title') or ''}")
            found[key] = {**row, "_xiaoxuCompleted": completed}
    return list(found.values())


def audit_records(token, records, *, client_factory=Client):
    """Read-only remote deduplication audit; never creates or updates TickTick data."""
    if not records:
        return {"existing": 0, "unmatched": 0, "review": 0, "duplicateCopies": 0,
                "total": 0, "items": []}
    client = client_factory(token).connect()
    target_project_id = _find_project_id(client, TARGET_PROJECT)
    if not target_project_id:
        raise TickTickError("未找到唯一的「微信读取」项目；只读查重已停止")
    legacy_project_ids = _find_project_ids(client, LEGACY_PROJECT, include_closed=True)
    legacy_project_ids = [value for value in legacy_project_ids if value != target_project_id]
    legacy_project_id_set = set(legacy_project_ids)
    project_ids = [target_project_id, *legacy_project_ids]
    now = datetime.now(timezone.utc)
    start = (now - timedelta(days=365)).isoformat(timespec="seconds")
    end = (now + timedelta(days=1)).isoformat(timespec="seconds")
    open_tasks = _items(client.call("filter_tasks", {
        "filter": {"projectIds": project_ids, "status": [0, -1]},
        "client_timezone": CLIENT_TZ,
    }))
    completed_tasks = _items(client.call("list_completed_tasks_by_date", {
        "search": {"projectIds": project_ids, "startDate": start, "endDate": end},
        "client_timezone": CLIENT_TZ,
    }))
    items = []
    counts = {"existing": 0, "unmatched": 0, "review": 0, "duplicateCopies": 0}
    for record in records:
        title = str(record.get("title") or "").strip()
        message_key = record.get("messageKey")
        if not title or not isinstance(message_key, str) or not message_key:
            items.append({"status": "review", "title": title or "（无标题）",
                          "reason": "候选缺少稳定消息标识或标题"})
            counts["review"] += 1
            continue
        marker = _marker(message_key)
        notice_marker = _notice_marker(record.get("noticeKey"))
        try:
            existing = _find_existing_task(
                client, record, marker, open_tasks, completed_tasks, notice_marker,
                target_project_id=target_project_id, legacy_project_ids=legacy_project_ids,
            )
        except TickTickError as exc:
            items.append({"status": "review", "title": title, "reason": str(exc)})
            counts["review"] += 1
            continue
        if existing is None:
            items.append({"status": "unmatched", "title": title})
            counts["unmatched"] += 1
            continue
        project_id = str(existing.get("projectId") or target_project_id)
        project_name = LEGACY_PROJECT if project_id in legacy_project_id_set else TARGET_PROJECT
        if existing.get("_xiaoxuCompleted") is True or existing.get("status") == 2:
            task_state = "completed"
        elif existing.get("status") == -1:
            task_state = "abandoned"
        else:
            task_state = "active"
        copies = _source_copy_matches(
            record, marker, notice_marker, open_tasks, completed_tasks
        )
        existing_id = str(existing.get("id") or existing.get("taskId") or "")
        if existing_id and not any(
            str(row.get("id") or row.get("taskId") or "") == existing_id for row in copies
        ):
            copies.append(existing)
        copy_items = []
        for row in copies:
            row_project_id = str(row.get("projectId") or target_project_id)
            row_status = row.get("status")
            row_state = (
                "completed" if row.get("_xiaoxuCompleted") is True or row_status == 2
                else "abandoned" if row_status == -1
                else "active"
            )
            copy_items.append({
                "projectName": LEGACY_PROJECT if row_project_id in legacy_project_id_set else TARGET_PROJECT,
                "projectId": row_project_id,
                "taskId": str(row.get("id") or row.get("taskId") or ""),
                "title": str(row.get("title") or "（无标题）"),
                "taskState": row_state,
            })
        duplicate_copies = max(0, len(copy_items) - 1)
        counts["duplicateCopies"] += duplicate_copies
        items.append({
            "status": "existing", "title": title,
            "existingTitle": str(existing.get("title") or "（无标题）"),
            "projectName": project_name, "taskState": task_state,
            "taskId": existing_id, "duplicateCopies": duplicate_copies,
            "copies": copy_items,
        })
        counts["existing"] += 1
    return {**counts, "total": len(records), "items": items}


def _move_legacy_task(client, existing, record, target_project_id, column_id):
    task_id = existing.get("id") or existing.get("taskId")
    legacy_project_id = existing.get("projectId")
    if not isinstance(task_id, (str, int)) or not str(task_id):
        raise TickTickError("旧项目任务缺少任务 ID；本轮停止，避免重新创建副本")
    original_content = str(existing.get("content") or existing.get("desc") or "")
    source_owned = any(
        marker in original_content
        for marker in (SOURCE_MARKER, "【校序微信通知ID:", TASK_KEY_MARKER, CHAT_KEY_MARKER)
    )
    content = _strip_internal_markers(original_content)
    tags = _task_tags(record, existing.get("tags"))
    client.call("update_task", {
        "task_id": str(task_id),
        "task": {
            "id": str(task_id),
            "projectId": target_project_id,
            "columnId": column_id,
            "content": content,
            "tags": tags,
            "kind": "TEXT",
        },
        "client_timezone": CLIENT_TZ,
    })
    existing.update({
        "projectId": target_project_id,
        "columnId": column_id,
        "content": content,
        "tags": tags,
        "_xiaoxuSourceOwned": source_owned,
    })
    return existing


def _append_missing_resources(client, existing, record, target_project_id, column_id):
    task_id = existing.get("id") or existing.get("taskId")
    if not isinstance(task_id, (str, int)) or not str(task_id):
        return False
    if existing.get("_xiaoxuCompleted") is True or existing.get("status") not in (None, 0):
        return False

    detail = existing
    content = str(detail.get("content") or detail.get("desc") or "")
    if not content:
        expanded = _task_detail(client, existing)
        if expanded:
            detail = {**existing, **expanded}
            content = str(detail.get("content") or detail.get("desc") or "")

    body = _strip_internal_markers(content)
    additions = [line for line in _quote_lines(record) if line not in body]
    if _has_inferred_quote(record):
        if not additions:
            return False
        content = (content.rstrip() + "\n\n" if content.strip() else "") + "\n".join(additions)
        client.call("update_task", {
            "task_id": str(task_id),
            "task": {"id": str(task_id), "projectId": str(existing.get("projectId") or target_project_id),
                     "content": content},
            "client_timezone": CLIENT_TZ,
        })
        existing["content"] = content
        return True
    action = record.get("action") if record.get("action") in ("create", "cancel", "reschedule", "correct") else "create"
    action_labels = {"reschedule": "延期/改期", "cancel": "取消", "correct": "更正"}
    source_messages = record.get("sourceMessages")
    if not isinstance(source_messages, list) or not source_messages:
        source_messages = [record.get("sourceMessage") or record.get("title") or ""]
    source_messages = [
        _markdown_text(item, 500) for item in source_messages[:8] if str(item or "").strip()
    ]
    if action == "create" and existing.get("_xiaoxuSourceOwned") is True:
        normalized_body = _normalise_source_text(body)
        new_source_messages = [
            value for value in source_messages
            if len(_normalise_source_text(value)) >= 8
            and _normalise_source_text(value) not in normalized_body
        ]
        if new_source_messages:
            stamp = _markdown_text(record.get("sentAt") or "", 40)
            line = "再次通知：" + stamp + " · " + "；".join(new_source_messages[:4])
            if line not in body:
                additions.append(line)

    if action in action_labels:
        change_text = "；".join(source_messages[:4])
        stamp = _markdown_text(record.get("sentAt") or "", 40)
        line = f"变更记录（{action_labels[action]}）：{stamp}"
        if line not in body:
            additions.extend([line, *([change_text] if change_text else [])])
            if action == "cancel":
                additions.append("原任务不会被自动删除或标记完成，请人工核对后续处置。")
            else:
                deadline = record.get("deadline")
                due = _due_date(deadline)
                old_day = _existing_due_day(detail)
                if due and old_day and old_day != due[:10]:
                    additions.append(f"截止日期调整：{old_day} → {due[:10]}")
                elif due and not old_day:
                    additions.append("通知中的新截止日期：" + due[:10] + "（原生日期未自动覆盖）")
                elif isinstance(deadline, dict) and deadline.get("precision") == "ambiguous":
                    additions.append("新日期待确认：" + _markdown_text(deadline.get("expression") or "时间范围不明确", 40))

    missing_resources = [line for line in _resource_lines(record) if line not in body]
    if missing_resources:
        additions.extend(["补充资料：", *missing_resources])

    requested_priority = _task_priority(record)
    current_priority = detail.get("priority", existing.get("priority"))
    priority_update = requested_priority > 0 and (
        type(current_priority) is not int or requested_priority > current_priority
    )
    priority_reason = _markdown_text(record.get("priorityReason") or "", 60)
    if priority_update and priority_reason and ("优先级依据：" + priority_reason) not in body:
        additions.append("优先级依据：" + priority_reason)

    updated_content = body
    if additions:
        updated_content = (body + "\n\n" if body else "") + "\n".join(additions)
    current_tags = detail.get("tags") or existing.get("tags") or []
    current_column = detail.get("columnId") or existing.get("columnId")
    current_project = detail.get("projectId") or existing.get("projectId")
    reclassify = current_column is not None and current_column != column_id
    # Always normalize system tags on matched active tasks. This removes the
    # retired review tag without changing unrelated user tags.
    tags = (
        _task_tags(record, current_tags)
        if reclassify or RETIRED_REVIEW_TAG in current_tags
        else current_tags
    )
    target_column = column_id if reclassify else current_column
    deadline = record.get("deadline")
    due = _due_date(deadline)
    timed = isinstance(deadline, dict) and bool(deadline.get("time"))
    new_is_all_day = not timed
    old_due = str(detail.get("dueDate") or existing.get("dueDate") or "")
    old_is_all_day = detail.get("isAllDay", existing.get("isAllDay"))
    source_owned_change = (
        action in ("reschedule", "correct")
        and existing.get("_xiaoxuSourceOwned") is True
        and bool(due)
    )
    due_update = bool(
        source_owned_change
        and (
            old_due[:16] != due[:16]
            or old_is_all_day is None
            or bool(old_is_all_day) != new_is_all_day
        )
    )
    needs_update = (
        updated_content != content
        or tags != current_tags
        or (reclassify and current_column != target_column)
        or current_project != target_project_id
        or priority_update
        or due_update
    )
    if not needs_update:
        return False

    # TickTick uses the project ID to find an existing task, including for partial updates.
    task = {"id": str(task_id), "projectId": target_project_id, "kind": "TEXT"}
    if reclassify:
        task["columnId"] = target_column
    if tags != current_tags:
        task["tags"] = tags
    if updated_content != content:
        task["content"] = updated_content
    if priority_update:
        task["priority"] = requested_priority
    if due_update:
        task["dueDate"] = due
        task["isAllDay"] = new_is_all_day
    client.call("update_task", {
        "task_id": str(task_id), "task": task, "client_timezone": CLIENT_TZ
    })
    existing.update({
        "content": updated_content,
        "projectId": target_project_id,
        "columnId": target_column,
        "tags": tags,
    })
    if "priority" in task:
        existing["priority"] = task["priority"]
    if "dueDate" in task:
        existing["dueDate"] = task["dueDate"]
    if "isAllDay" in task:
        existing["isAllDay"] = task["isAllDay"]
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
    at = deadline.get("time")
    if isinstance(at, str) and re.fullmatch(r"(?:[01]\d|2[0-3]):[0-5]\d", at):
        return f"{day}T{at}:00+08:00"
    return day + "T23:59:00+08:00"


def sync_records(token, records, *, client_factory=Client, defer_ambiguous=False, capture_attachment_targets=False):
    """Write WeChat tasks only to the canonical TickTick project; fail closed on ambiguity."""
    if not records:
        return {"created": 0, "updated": 0, "duplicates": 0, "total": 0}

    client = client_factory(token).connect()
    project_id = _ensure_target_project(client)
    columns = _ensure_target_columns(client, project_id)
    legacy_project_ids = _find_project_ids(client, LEGACY_PROJECT, include_closed=True)
    legacy_project_ids = [value for value in legacy_project_ids if value != project_id]
    project_ids = [project_id, *legacy_project_ids]

    _ensure_source_tags(client)
    now = datetime.now(timezone.utc)
    start = (now - timedelta(days=365)).isoformat(timespec="seconds")
    end = (now + timedelta(days=1)).isoformat(timespec="seconds")
    open_tasks = _items(client.call("filter_tasks", {
        "filter": {"projectIds": project_ids, "status": [0, -1]},
        "client_timezone": CLIENT_TZ,
    }))
    completed_tasks = _items(client.call("list_completed_tasks_by_date", {
        "search": {"projectIds": project_ids, "startDate": start, "endDate": end},
        "client_timezone": CLIENT_TZ,
    }))

    created = duplicates = updated = 0
    deferred = {}
    attachment_targets = {}
    for record in records:
        message_key = record.get("messageKey")
        title = str(record.get("title") or "").strip()
        if not isinstance(message_key, str) or not message_key or not title:
            raise TickTickError("微信候选缺少稳定消息标识或标题；本轮未推进游标")

        marker = _marker(message_key)
        notice_marker = _notice_marker(record.get("noticeKey"))
        column_name = _column_for_record(record)
        column_id = columns[column_name]
        try:
            existing = _find_existing_task(
                client, record, marker, open_tasks, completed_tasks, notice_marker,
                target_project_id=project_id, legacy_project_ids=legacy_project_ids,
            )
        except AmbiguousMatch as exc:
            key = record.get("candidateKey")
            if not defer_ambiguous or not key:
                raise
            deferred[key] = str(exc).replace("；本轮停止", "；本项待核对")
            continue
        if existing is not None:
            duplicates += 1
            existing_project = existing.get("projectId")
            if _has_inferred_quote(record):
                if _append_missing_resources(client, existing, record, project_id, column_id):
                    updated += 1
            elif (
                existing_project in legacy_project_ids
                and (
                    existing.get("_xiaoxuCompleted") is True
                    or existing.get("status") in (None, 0)
                )
            ):
                # Migrate completed or active tasks without changing their status.
                existing = _move_legacy_task(
                    client, existing, record, project_id, column_id
                )
                updated += 1
            elif (
                existing_project not in legacy_project_ids
                and existing.get("_xiaoxuCompleted") is not True
                and existing.get("status") in (None, 0)
            ):
                if _append_missing_resources(client, existing, record, project_id, column_id):
                    updated += 1

            task_id = existing.get("id") or existing.get("taskId")
            if task_id:
                if (capture_attachment_targets and record.get("candidateKey") and existing.get("projectId") == project_id
                        and existing_project == project_id and existing.get("_xiaoxuCompleted") is not True and existing.get("status") in (None, 0)
                        and marker in str(existing.get("content") or "")):
                    attachment_targets[record["candidateKey"]] = (project_id, str(task_id))
                for row in open_tasks:
                    if (row.get("id") or row.get("taskId")) == task_id:
                        row.update({
                            "projectId": existing.get("projectId", row.get("projectId", project_id)),
                            "columnId": existing.get("columnId", row.get("columnId")),
                            "content": existing.get("content", row.get("content", "")),
                            "tags": existing.get("tags", row.get("tags", [])),
                            "dueDate": existing.get("dueDate", row.get("dueDate")),
                        })
            continue

        content = _format_markdown_content(record, "", "")
        action = record.get("action") if record.get("action") in ("create", "cancel", "reschedule", "correct") else "create"
        action_prefixes = {
            "cancel": "【取消通知待审核】",
            "reschedule": "【改期通知待审核】",
            "correct": "【更正通知待审核】",
        }
        action_prefix = action_prefixes.get(action, "")
        task_title = action_prefix + title[:max(0, 200 - len(action_prefix))]
        task_tags = _task_tags(record)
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
            task["isAllDay"] = not bool(record["deadline"].get("time"))
        result = client.call("create_task", {"task": task, "client_timezone": CLIENT_TZ})
        if isinstance(result, dict) and isinstance(result.get("result"), dict):
            result = result["result"]
        if not isinstance(result, dict) or not (result.get("id") or result.get("taskId")):
            raise TickTickError("滴答清单未返回任务 ID；本轮游标不推进，重试前会先按来源、群聊和事项周期查重")

        created += 1
        created_row = {
            "id": result.get("id") or result.get("taskId"),
            "title": task_title,
            "content": content,
            "status": 0,
            "projectId": project_id,
            "columnId": column_id,
            "tags": task_tags,
            "dueDate": task.get("dueDate"),
        }
        open_tasks.append(created_row)
        if (capture_attachment_targets and record.get("candidateKey")
                and result.get("projectId") == project_id):
            attachment_targets[record["candidateKey"]] = (project_id, str(created_row["id"]))

    return {"created": created, "updated": updated, "duplicates": duplicates, "total": len(records),
            **({"deferred": deferred} if deferred else {}),
            **({"attachmentTargets": attachment_targets} if capture_attachment_targets else {})}


def verify(token):
    client = Client(token).connect()
    return sorted(client.tools)
