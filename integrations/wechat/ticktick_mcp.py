"""Direct TickTick MCP client for the existing rule-based Windows collector.

No AI client or agent is required on the PC. This module speaks MCP over HTTP
using the same TickTick MCP endpoint and Personal Access Token convention as
syskuku/wechat-todo. Only the local collector calls write tools.
"""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
import json
import time
import urllib.error
import urllib.parse
import urllib.request

ENDPOINT = "https://mcp.dida365.com"
PROTOCOL = "2025-03-26"
CLIENT_TZ = "Asia/Shanghai"
REVIEW_TAG = "微信待审核"
REVIEW_PROJECT = "微信待确认"
SOURCE_MARKER = "【校序微信消息ID:"
MAX_RESPONSE = 2_000_000
MAX_LINKS = 3


class TickTickError(Exception):
    pass


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """Never forward the TickTick PAT to a redirect target."""
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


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
        required = {"list_projects", "create_project", "list_tags", "create_tag", "filter_tasks", "list_completed_tasks_by_date", "get_task_by_id", "create_task"}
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
    value = client.call("get_task_by_id", {"id": task_id})
    if isinstance(value, dict) and isinstance(value.get("result"), dict):
        value = value["result"]
    if isinstance(value, dict) and isinstance(value.get("task"), dict):
        value = value["task"]
    return value if isinstance(value, dict) else None


def _ensure_review_tag(client):
    tags = _items(client.call("list_tags", {}))
    if any((row.get("name") == REVIEW_TAG or row.get("label") == REVIEW_TAG)
           for row in tags if isinstance(row, dict)):
        return
    client.call("create_tag", {"tag": {"name": REVIEW_TAG, "label": REVIEW_TAG, "type": 1}})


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


def _ensure_review_project(client):
    def find_project():
        projects = _items(client.call("list_projects", {"offset": 0, "limit": 100}))
        for row in projects:
            if not isinstance(row, dict) or row.get("name") != REVIEW_PROJECT or row.get("closed") is True:
                continue
            project_id = row.get("id") or row.get("projectId") or row.get("project_id")
            if isinstance(project_id, (str, int)) and str(project_id).strip():
                return str(project_id).strip()
        return None

    existing = find_project()
    if existing:
        return existing
    created = client.call("create_project", {"name": REVIEW_PROJECT})
    project_id = _project_id(created)
    if project_id:
        return project_id
    # Some MCP wrappers return a short acknowledgement; re-read the project
    # list before failing so a successful server-side create is not repeated.
    project_id = find_project()
    if project_id:
        return project_id
    raise TickTickError("无法确认滴答清单「微信待确认」项目 ID；本轮未创建任务")


def _marker(message_key):
    return SOURCE_MARKER + str(message_key) + "】"


def _already_exists(client, record, marker, open_tasks, completed_tasks):
    # The remote search tool can return empty results for existing tasks.
    # Prefer the stable source marker in active/completed task content. If a
    # list row omits content, expand only exact-title matches by task ID.
    title = " ".join(str(record.get("title") or "").split()).casefold()
    for row in [*open_tasks, *completed_tasks]:
        if not isinstance(row, dict):
            continue
        content = str(row.get("content") or row.get("desc") or "")
        if marker in content:
            return True
        row_title = " ".join(str(row.get("title") or "").split()).casefold()
        if title and row_title == title:
            detail = _task_detail(client, row)
            detail_content = str((detail or {}).get("content") or (detail or {}).get("desc") or "")
            if marker in detail_content:
                return True
    return False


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
    client = client_factory(token).connect()
    project_id = _ensure_review_project(client)
    _ensure_review_tag(client)
    now = datetime.now(timezone.utc)
    start = (now - timedelta(days=365)).isoformat(timespec="seconds")
    end = (now + timedelta(days=1)).isoformat(timespec="seconds")
    # Include abandoned tasks as well: a user-ignored candidate must not
    # be recreated if the same batch is retried after an interrupted sync.
    open_tasks = _items(client.call("filter_tasks", {
        "filter": {"status": [0, -1]}, "client_timezone": CLIENT_TZ
    }))
    completed_tasks = _items(client.call("list_completed_tasks_by_date", {
        "search": {"startDate": start, "endDate": end}, "client_timezone": CLIENT_TZ
    }))
    created = duplicates = 0
    for record in records:
        message_key = record.get("messageKey")
        title = str(record.get("title") or "").strip()
        if not isinstance(message_key, str) or not message_key or not title:
            raise TickTickError("微信候选缺少稳定消息标识或标题；本轮未推进游标")
        marker = _marker(message_key)
        if _already_exists(client, record, marker, open_tasks, completed_tasks):
            duplicates += 1
            continue
        sent_at = str(record.get("sentAt") or "")
        source_text = str(record.get("sourceMessage") or "").strip()
        chat = str(record.get("chatLabel") or "已授权微信群")
        links = _safe_links(record.get("links"))
        content_lines = [
            "状态：待人工确认",
            "来源群聊：" + chat,
            "消息时间：" + sent_at,
            marker,
            "【脱敏后的消息摘要】",
            source_text[:3000] if source_text else title,
        ]
        if links:
            content_lines.extend(["【已过滤敏感参数的消息链接】", *links])
        content_lines.append("【校序筛选】本地规则命中；任务性质和日期仍需核实。")
        content = "\n".join(content_lines)
        task = {
            "title": title[:200],
            "projectId": project_id,
            "content": content[:6000],
            "timeZone": CLIENT_TZ,
            "isAllDay": True,
            "tags": [REVIEW_TAG],
            "kind": "TEXT",
        }
        due = _due_date(record.get("deadline"))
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
        open_tasks.append({"id": result.get("id") or result.get("taskId"),
                           "title": title, "content": content, "status": 0})
    return {"created": created, "duplicates": duplicates, "total": len(records)}


def verify(token):
    client = Client(token).connect()
    return sorted(client.tools)
