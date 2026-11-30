"""校序 Windows 微信采集桥接（个人授权场景）。

复用已安装 wechat-cli-plus 0.2.4 的 AppContext/resolve_chat_context/_query_messages。
本脚本不实现微信解密、不调用微信发送接口、不扫描未选择的群。
首次运行需在校序网站显式绑定电脑并选择微信群；消息筛选为保守规则，
不代表 AI 准确理解，更不代表官方学校作业状态。

运行环境：Python 3.12 虚拟环境，PYTHONPATH 仅包含微信工具 tool。
"""
from __future__ import annotations

import argparse
import base64
import ctypes
from ctypes import wintypes
from datetime import date, datetime, timedelta, timezone
import getpass
import hashlib
import hmac
import json
import os
from pathlib import Path
import re
import secrets
import socket
import sqlite3
import ssl
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

CHINA = timezone(timedelta(hours=8))
DEFAULT_SITE = "https://dorm-os-dk9.pages.dev"
CONFIG = Path.home() / ".wechat-cli" / "xiaoxu-bridge.json"
STATE = Path.home() / ".wechat-cli" / "xiaoxu-sync-state.json"
MAX_CHAT = 36
MAX_ROWS_PER_CHAT = 1500
PAGE = 250
OVERLAP_SECONDS = 24 * 3600
BOOTSTRAP_SECONDS = 72 * 3600
MAX_LINKS = 3
MAX_LINK_LEN = 512
TASK_WORDS = re.compile(r"作业|实验报告|课程报告|提交|上交|截止|ddl|考试|测验|互评|报名|签到|考核|作图|结课|打卡", re.I)
# Link extraction keeps the URL body away from adjacent Chinese text: real
# chat links percent-encode non-ASCII, so raw CJK/full-width characters mark
# the boundary between the URL and the surrounding sentence.
LINK_URL = re.compile(
    r"https://[^\s<>\"'`\x5c\x7f\u2e80-\u9fff\ufe30-\ufe4f\uff00-\uffef]+", re.I)
LINK_TRAIL_PUNCT = ".,;:!?\u2026\u00b7\u2014\u201d\uff0c\u3002\uff1b\uff01\uff1f\u3001\uff09)]}\u3011\u300d\u300f\u3009"
# Query/fragment parameter names that mark credential-bearing URLs. Two tiers
# keep camelCase composites covered without over-matching:
# - SUBSTR: high-specificity credential words match anywhere in the name
#   (authToken, clientSecret, secretKey, refreshToken, ... all hit).
# - PARAM: generic words (code, key, auth, session, ...) only match as whole
#   tokens separated by _ or -, so "classcode" and "keyboard" stay safe.
SENSITIVE_SUBSTR = re.compile(
    r"token|secret|password|passwd|credential|jwt|bearer|oauth", re.I)
SENSITIVE_PARAM = re.compile(
    r"(?:^|[_-])(?:auth|authorization|session|sessionid|sid|sig|signature|sas|"
    r"apikey|api[_-]?key|api[_-]?secret|code|key|pass|pwd)(?:$|[_-])", re.I)
PERCENT_INVALID = re.compile(r"%(?![0-9A-Fa-f]{2})")
CLEAN_URL = re.compile(r"https?://\S+", re.I)
CLEAN_PHONE = re.compile(r"(?<!\d)1[3-9]\d{9}(?!\d)")
CLEAN_LONG_ID = re.compile(r"(?<!\d)\d{8,}(?!\d)")
CLEAN_EMAIL = re.compile(r"[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}")
DAY_ISO = re.compile(r"(?<!\d)(20\d{2})[-/.年](\d{1,2})[-/.月](\d{1,2})日?(?!\d)")
DAY_SHORT = re.compile(r"(?<!\d)(\d{1,2})月(\d{1,2})日")
ID = re.compile(r"^wxd_[A-Za-z0-9_-]{24}$")
TOKEN = re.compile(r"^wxu_[A-Za-z0-9_-]{43}$")


class BridgeError(Exception):
    pass


class NoRedirect(urllib.request.HTTPRedirectHandler):
    # Device credentials are never forwarded to a redirect target.
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


# Windows DPAPI: encrypt the pairing token and local HMAC key for the
# current Windows user. No plaintext token or full chat database in config.
class Blob(ctypes.Structure):
    _fields_ = [("cbData", wintypes.DWORD), ("pbData", ctypes.POINTER(ctypes.c_ubyte))]


def protect_windows(raw: bytes, decrypt: bool = False) -> bytes:
    if sys.platform != "win32":
        raise BridgeError("设备凭据保护仅支持 Windows；请勿改为明文存储")
    data = (ctypes.c_ubyte * len(raw)).from_buffer_copy(raw)
    src = Blob(len(raw), ctypes.cast(data, ctypes.POINTER(ctypes.c_ubyte)))
    dest = Blob()
    lib = ctypes.windll.crypt32
    proc = lib.CryptUnprotectData if decrypt else lib.CryptProtectData
    if not proc(ctypes.byref(src), None, None, None, None, 0x01, ctypes.byref(dest)):
        raise BridgeError("Windows 设备凭据保护/读取失败")
    try:
        return ctypes.string_at(dest.pbData, dest.cbData)
    finally:
        ctypes.windll.kernel32.LocalFree(ctypes.cast(dest.pbData, ctypes.c_void_p))


def sealed(raw: bytes) -> str:
    return base64.b64encode(protect_windows(raw)).decode("ascii")


def opened(value: str) -> bytes:
    try:
        return protect_windows(base64.b64decode(value, validate=True), decrypt=True)
    except (ValueError, TypeError) as exc:
        raise BridgeError("设备凭据已损坏，请在校序撤销旧设备后重新绑定") from exc


def save_json(path: Path, value: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    try:
        with tmp.open("w", encoding="utf-8") as f:
            json.dump(value, f, ensure_ascii=False, separators=(",", ":"))
        os.replace(tmp, path)
    finally:
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass


def validate_site(raw: str) -> str:
    u = urllib.parse.urlsplit(raw.rstrip("/"))
    if u.scheme != "https" or not u.hostname or u.username or u.password or u.port not in (None, 443) or u.path or u.query or u.fragment:
        raise BridgeError("校序网址必须是 HTTPS 站点根地址")
    if u.hostname.lower() != "dorm-os-dk9.pages.dev":
        raise BridgeError("仅允许连接校序正式域名，拒绝向未知站点发送设备凭据")
    return "https://dorm-os-dk9.pages.dev"


def load_config(path: Path = CONFIG) -> dict:
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
        if value.get("schema") != "xiaoxu-wechat-bridge-v1":
            raise BridgeError("本地设置格式不受支持")
        if not ID.fullmatch(value["deviceId"]):
            raise BridgeError("设备 ID 不合法")
        validate_site(value["site"])
        chats = value["chats"]
        if not isinstance(chats, list) or not 1 <= len(chats) <= MAX_CHAT or len(set(chats)) != len(chats):
            raise BridgeError("必须明确选择 1 至 36 个不同的课程群")
        if any(not isinstance(x, str) or not x.strip() or len(x) > 80 for x in chats):
            raise BridgeError("所选群名无效")
        return value
    except (FileNotFoundError, KeyError, ValueError, TypeError) as exc:
        raise BridgeError("尚未配置电脑。请在校序绑定设备后运行 setup") from exc


def fingerprint(secret: bytes, *parts: object) -> str:
    value = "\x1e".join(str(x) for x in parts).encode("utf-8")
    return base64.urlsafe_b64encode(hmac.new(secret, value, hashlib.sha256).digest()).rstrip(b"=").decode("ascii")


def contract_text(value: str, max_units: int) -> str:
    """Match the Cloudflare JS contract's UTF-16 unit limit, not Python len().

    JavaScript counts emoji and other non-BMP glyphs as two string units.
    Do not retain C0 control characters rejected by the server.
    """
    value = re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f]", " ", value)
    value = re.sub(r"\s+", " ", value).strip()
    remaining = max_units
    output = []
    for char in value:
        units = 2 if ord(char) > 0xFFFF else 1
        if units > remaining:
            break
        output.append(char)
        remaining -= units
    return "".join(output).strip()


def due_date(text: str, sent_ts: int) -> dict:
    sent = datetime.fromtimestamp(sent_ts, CHINA).date()
    for regex in (DAY_ISO, DAY_SHORT):
        m = regex.search(text)
        if not m:
            continue
        try:
            if regex is DAY_ISO:
                year, month, day = (int(p) for p in m.groups())
            else:
                month, day = (int(p) for p in m.groups())
                year = sent.year
            parsed = date(year, month, day)
            if regex is DAY_SHORT and (sent - parsed).days > 30:
                parsed = date(year + 1, month, day)
            return {"precision": "date", "date": parsed.isoformat()}
        except ValueError:
            continue
    return {"precision": "unknown"}


def _sensitive_params(raw: str) -> bool:
    """True when a query/fragment carries a credential-style parameter name."""
    for piece in re.split(r"[&;]", raw):
        if not piece:
            continue
        raw_name = piece.split("=", 1)[0]
        # Malformed percent-encoding is treated as unvalidatable and dropped,
        # matching the JavaScript contract's decode failure behaviour.
        if PERCENT_INVALID.search(raw_name):
            return True
        try:
            # errors="strict" mirrors JavaScript decodeURIComponent: byte
            # sequences that are not valid UTF-8 (e.g. %FF) raise instead of
            # being replaced, so both ends reject the same URLs.
            name = urllib.parse.unquote(raw_name, errors="strict").strip()
        except UnicodeDecodeError:
            return True
        if name and (SENSITIVE_SUBSTR.search(name) or SENSITIVE_PARAM.search(name)):
            return True
    return False


def extract_https_links(text: str) -> list[str]:
    """Extract at most MAX_LINKS validated HTTPS links from a message body.

    Validation is structural only and mirrors the cloud contract's WHATWG
    URL checks (scheme, hostname, no credentials, numeric port in range, no
    credential-style query/fragment parameters such as ?token= or
    #access_token=). Links are never opened, previewed or fetched; only
    their literal text is kept for later human review.
    """
    seen: set[str] = set()
    links: list[str] = []
    for match in LINK_URL.finditer(text):
        url = match.group(0)
        while url and url[-1] in LINK_TRAIL_PUNCT:
            url = url[:-1]
        # Markdown/wiki style "(see https://x/a)" keeps the closing bracket
        # out; an unbalanced opening paren means it was never part of the URL.
        while url.count("(") > url.count(")"):
            url = url[:-1]
            while url and url[-1] in LINK_TRAIL_PUNCT:
                url = url[:-1]
        if not 12 <= len(url) <= MAX_LINK_LEN or url in seen:
            continue
        try:
            parts = urllib.parse.urlsplit(url)
            port = parts.port
        except ValueError:
            continue
        if parts.scheme != "https" or not parts.hostname or parts.username or parts.password:
            continue
        if port is not None and not 0 <= port <= 65535:
            continue
        if _sensitive_params(parts.query) or _sensitive_params(parts.fragment):
            continue
        if any(ord(ch) < 0x20 or ch == "\x7f" for ch in url):
            continue
        seen.add(url)
        links.append(url)
        if len(links) >= MAX_LINKS:
            break
    return links


def redact_message(text: str, max_units: int = 2000) -> str:
    """Redact contact details, direct URLs and long IDs from task titles."""
    cleaned = CLEAN_URL.sub("[链接]", text)
    cleaned = CLEAN_EMAIL.sub("[邮箱]", cleaned)
    cleaned = CLEAN_PHONE.sub("[电话]", cleaned)
    cleaned = CLEAN_LONG_ID.sub("[编号]", cleaned)
    return contract_text(cleaned, max_units)


def classify(text: str, sent_ts: int) -> dict | None:
    # Existing conservative classifier remains the default, without an AI dependency.
    if not TASK_WORDS.search(text):
        return None
    links = extract_https_links(text)
    cleaned = redact_message(text)
    if len(cleaned) < 4:
        return None
    if re.search(r"考试|测验|考核", text):
        kind = "exam"
    elif re.search(r"报名", text):
        kind = "signup"
    elif re.search(r"签到|打卡", text):
        kind = "activity"
    else:
        kind = "homework"
    return {"kind": kind, "title": contract_text(cleaned, 120), "deadline": due_date(text, sent_ts), "links": links}


def extract_groups(config: dict, secret: bytes, cursors: dict, *,
                   reader=None, now_ts=None) -> tuple[list[dict], dict, list[str]]:
    now_ts = int(time.time()) if now_ts is None else int(now_ts)
    if reader is None:
        # Reuse wechat-cli-plus ONLY. It has already been installed and tested
        # by the user; do not implement a second database reader.
        from wechat_cli.core.context import AppContext
        from wechat_cli.core.messages import (
            _iter_table_contexts, _query_messages, decompress_content,
            _parse_message_content, resolve_chat_context,
        )
        app = AppContext()
        def reader(chat, cutoff):
            ctx = resolve_chat_context(chat, app.msg_db_keys, app.cache, app.decrypted_dir)
            if not ctx or not ctx["is_group"] or ctx["display_name"] != chat or not ctx["db_path"]:
                raise BridgeError("所选群不存在、名称不唯一或没有可读历史；请在电脑上核对群名称")
            total = 0
            for table in _iter_table_contexts(ctx):
                with sqlite3.connect(table["db_path"]) as con:
                    offset = 0
                    while True:
                        rows = _query_messages(con, table["table_name"], start_ts=cutoff,
                                               limit=PAGE, offset=offset)
                        total += len(rows)
                        if total > MAX_ROWS_PER_CHAT:
                            raise BridgeError("某个群消息量超过本轮安全上限；未推进游标，避免漏消息")
                        for local_id, local_type, ts, sender_id, content, ct in rows:
                            if int(local_type) & 0xFFFFFFFF != 1:
                                continue
                            raw = decompress_content(content, ct)
                            if not isinstance(raw, str):
                                continue
                            _, body = _parse_message_content(raw, local_type, True)
                            # Stable source identity: installed reader table + message ID.
                            # Include the stable source shard path privately; local IDs
                            # may repeat across separate message_*.db partitions.
                            shard = str(table["db_path"]) + "/" + str(table["table_name"])
                            yield (shard, int(local_id), int(ts), body)
                        if len(rows) < PAGE:
                            break
                        offset += len(rows)
    candidates, next_cursors, summary = [], dict(cursors), []
    for chat in config["chats"]:
        old = int(cursors.get(chat, 0))
        since = max(0, old - OVERLAP_SECONDS) if old else now_ts - BOOTSTRAP_SECONDS
        total = 0
        max_ts = old
        for table_name, local_id, ts, text in reader(chat, since):
            total += 1
            if total > MAX_ROWS_PER_CHAT:
                raise BridgeError("群消息量超过本轮上限；请缩小首次同步范围")
            max_ts = max(max_ts, ts)
            group_key = fingerprint(secret, "chat", chat)
            msg_key = fingerprint(secret, "msg", chat, table_name, local_id, ts)
            task = classify(text, ts)
            if task is None:
                continue
            candidate_key = fingerprint(secret, "candidate", msg_key, 0)
            candidates.append({
                "messageKey": msg_key, "candidateKey": candidate_key,
                "chatKey": group_key, "chatLabel": contract_text(chat, 80),
                "kind": task["kind"], "title": task["title"],
                # Display time in China Standard Time; retain source Unix time for ordering.
                "sentAt": datetime.fromtimestamp(ts, CHINA).strftime("%Y-%m-%d %H:%M:%S"),
                "sentAtTs": int(ts),
                "deadline": task["deadline"],
                "links": task.get("links", []),
                # Never copy raw phone/email/URL/token-like text into TickTick.
                # Validated public links are carried separately in the links field.
                "sourceMessage": redact_message(text, 3000),
            })
        next_cursors[chat] = max_ts or now_ts
        summary.append(f"已选群：扫描 {total} 条文本记录")
    # Dedup when the upstream reader references the same logical message twice.
    unique = {item["candidateKey"]: item for item in candidates}
    return sorted(unique.values(), key=lambda v: (int(v["sentAtTs"]), v["candidateKey"])), next_cursors, summary


def choose_chats() -> list[str]:
    print("逐个输入你允许同步的微信群名。请确保群名与微信显示完全一致；空行结束。")
    chats = []
    while len(chats) < MAX_CHAT:
        name = input(f"群 {len(chats)+1}：").strip()
        if not name:
            break
        if len(name) > 80 or name in chats:
            raise BridgeError("群名称重复或过长")
        chats.append(name)
    if not chats:
        raise BridgeError("至少选择一个群，不会默认读取全部微信")
    return chats


def setup() -> None:
    site = validate_site(input(f"校序网址 [{DEFAULT_SITE}]：").strip() or DEFAULT_SITE)
    device_id = input("校序网页中创建的设备 ID：").strip()
    if not ID.fullmatch(device_id):
        raise BridgeError("设备 ID 格式错误")
    token = getpass.getpass("一次性设备凭据（输入不显示）：").strip()
    if not TOKEN.fullmatch(token):
        raise BridgeError("设备凭据格式错误")
    if CONFIG.exists():
        raise BridgeError("已存在桥接配置。请勿覆盖现有设备凭据；如只需更新滴答令牌，请运行 ticktick-token")
    chats = choose_chats()
    ticktick_token = getpass.getpass("滴答清单 MCP Personal Access Token（输入不显示）：").strip()
    if len(ticktick_token) < 20 or len(ticktick_token) > 4096 or any(c.isspace() for c in ticktick_token):
        raise BridgeError("滴答 MCP 令牌格式无效")
    save_json(CONFIG, {
        "schema": "xiaoxu-wechat-bridge-v1", "site": site, "deviceId": device_id,
        "chats": chats, "tokenDpapi": sealed(token.encode("utf-8")),
        "hmacDpapi": sealed(secrets.token_bytes(32)),
        "ticktickTokenDpapi": sealed(ticktick_token.encode("utf-8")),
    })
    print(f"本地配置完成：已选择 {len(chats)} 个群。微信设备凭据和滴答令牌均由 Windows DPAPI 保护；尚未读取或同步消息。")


def set_ticktick_token() -> None:
    config = load_config()
    value = getpass.getpass("滴答清单 MCP Personal Access Token（输入不显示）：").strip()
    if len(value) < 20 or len(value) > 4096 or any(c.isspace() for c in value):
        raise BridgeError("滴答 MCP 令牌格式无效")
    save_json(CONFIG, {**config, "ticktickTokenDpapi": sealed(value.encode("utf-8"))})
    print("滴答 MCP 令牌已由 Windows DPAPI 加密保存；未写入校序云端或 Git。")


def ticktick_token(config: dict) -> str:
    value = config.get("ticktickTokenDpapi")
    if not isinstance(value, str) or not value:
        raise BridgeError("尚未配置滴答 MCP 令牌；请运行 run.ps1 ticktick-token")
    token = opened(value).decode("utf-8")
    if len(token) < 20 or len(token) > 4096 or any(c.isspace() for c in token):
        raise BridgeError("本机滴答 MCP 令牌无效；请重新运行 ticktick-token")
    return token


def sync_to_ticktick(config: dict, records: list[dict], next_state: dict) -> dict:
    from ticktick_mcp import sync_records, TickTickError
    token = ticktick_token(config)
    try:
        result = sync_records(token, records)
    except TickTickError as exc:
        raise BridgeError(str(exc)) from None
    # Only per-chat read cursors remain locally. No task copy, title, content,
    # TickTick task ID, or task status is written to the Academic OS database.
    save_json(STATE, next_state)
    print("滴答清单同步完成：新建 {created} 条，已存在/重复 {duplicates} 条，共处理 {total} 条。".format(**result))
    return result


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="校序 · 原有微信读取器 → 滴答清单 MCP（无本机 AI）")
    parser.add_argument("command", choices=("setup", "preview", "sync", "status", "verify", "ticktick-token",
                                            "manage-enable", "manage-disable", "manage-groups", "scheduled"))
    args = parser.parse_args(argv)
    if args.command == "setup":
        setup()
        return 0
    config = load_config()
    if args.command == "ticktick-token":
        set_ticktick_token()
        return 0
    if args.command == "status":
        state = read_state()
        configured = bool(config.get("ticktickTokenDpapi"))
        print(f"已选 {len(config['chats'])} 个群；已保存读取游标 {len(state)} 个；滴答 MCP：{'已配置' if configured else '未配置'}")
        return 0
    if args.command == "verify":
        from ticktick_mcp import verify as verify_ticktick, TickTickError
        try:
            tools = verify_ticktick(ticktick_token(config))
        except TickTickError as exc:
            raise BridgeError(str(exc)) from None
        print(f"滴答 MCP 连接成功；可用工具 {len(tools)} 个。未读取微信消息，也未改变同步游标。")
        return 0
    secret = opened(config["hmacDpapi"])
    import managed_sync
    if args.command == "manage-groups":
        with managed_sync.managed_lock():
            save_json(CONFIG, {**load_config(), "chats": choose_chats()})
        print("已保存本机授权群；下一次采集检查会刷新网页版名单。")
        return 0
    if args.command in ("manage-enable", "manage-disable"):
        managed_sync.configure(args.command == "manage-enable")
        return 0
    if managed_sync.local_settings() is not None:
        return managed_sync.run(config, secret, args.command)
    if args.command == "scheduled":
        now = datetime.now(CHINA)
        if not 420 <= now.hour * 60 + now.minute <= 1380:
            return 0
    cursors = read_state()
    records, next_state, notes = extract_groups(config, secret, cursors)
    for note in notes:
        print(note)
    print(f"规则筛选得到 {len(records)} 条微信任务候选；未调用 GPT 或其他 AI。")
    if args.command == "preview":
        for item in records[:10]:
            print("· " + item["title"] + " [" + item["deadline"]["precision"] + "]")
        print("仅在本机预览，没有创建滴答任务或推进游标。")
        return 0
    sync_to_ticktick(config, records, next_state)
    return 0


def read_state() -> dict:
    try:
        value = json.loads(STATE.read_text(encoding="utf-8"))
        if not isinstance(value, dict) or any(
            not isinstance(k, str) or not isinstance(v, int) or v < 0
            for k, v in value.items()
        ):
            raise BridgeError("本地同步游标损坏；未继续采集")
        return value
    except FileNotFoundError:
        return {}
    except (ValueError, TypeError) as exc:
        raise BridgeError("本地同步游标损坏；未继续采集") from exc


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except BridgeError as exc:
        # Never print message bodies, tokens, internal account directories.
        print("校序微信同步：" + str(exc), file=sys.stderr)
        raise SystemExit(1)
