"""Windows 本地微信读取桥接（个人授权场景）。

复用已安装 wechat-cli-plus 0.2.4 的 AppContext/resolve_chat_context/_query_messages。
本脚本不实现微信解密、不调用微信发送接口、不扫描未选择的群。
微信读取、筛选和滴答任务同步留在本机；WeChat Cloud 只提供独立设备配对、
策略轮询和运行状态管理，不接收聊天正文。

运行环境：Python 3.12 虚拟环境，PYTHONPATH 仅包含微信工具 tool。
"""
from __future__ import annotations

import argparse
import base64
import ctypes
from contextlib import closing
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
import sqlite3
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

from http_utils import NoRedirect
from attachment_cache import AttachmentPreviewCache
from attachment_text import extract_attachment_text
from message_enrichment import parse_app_message, resolve_exact_local_file, redact_media_markup
from task_subject import normalize_task_subject

CHINA = timezone(timedelta(hours=8))
DEFAULT_SITE = "https://dorm.0701000.xyz"
WECHAT_CLOUD_SITE = "https://wechat-cloud-dev.3267597860.workers.dev"
ALLOWED_SITE_HOSTS = frozenset({"dorm.0701000.xyz", "dorm-os-dk9.pages.dev", "wechat-cloud-dev.3267597860.workers.dev"})
CONFIG = Path.home() / ".wechat-cli" / "xiaoxu-bridge.json"
STATE = Path.home() / ".wechat-cli" / "xiaoxu-sync-state.json"
REVIEW_QUEUE = STATE.with_name("xiaoxu-sync-review.json")
MAX_CHAT = 36
MAX_ROWS_PER_CHAT = 1500
PAGE = 250
OVERLAP_SECONDS = 24 * 3600
BOOTSTRAP_SECONDS = 72 * 3600
MAX_LINKS = 3
MAX_LINK_LEN = 512
RESOURCE_ASSOCIATION_SECONDS = 180
FOLLOWUP_WORDS = re.compile(r"补充|更正|修正|延期|推迟|延后|顺延|改期|改到|调整|变更|取消|作废|撤销|模板|附件|如下|具体要求|格式|入口|链接|文件|请看|说明|注意|参考|上传|下载|群文件|提交入口")
TASK_RULES = (
    ("exam", re.compile(r"考试|测验|考核|期中|期末|补考", re.I)),
    ("signup", re.compile(r"报名|登记|申请|预约|填报", re.I)),
    ("activity", re.compile(r"签到|打卡|活动|讲座|会议|竞赛|比赛", re.I)),
    ("homework", re.compile(r"作业|实验报告|课程报告|提交|上交|截止|ddl|互评|作图|结课", re.I)),
)
TASK_WORDS = re.compile(r"作业|实验报告|课程报告|提交|上交|截止|ddl|考试|测验|互评|报名|签到|考核|作图|结课|打卡|登记|申请|预约|填报|活动|讲座|会议|竞赛|比赛|期中|期末|补考", re.I)
IGNORE_TASK_WORDS = re.compile(r"已收齐", re.I)
CANCEL_ACTION = re.compile(r"取消|作废|撤销|终止|不再举行|不再开展|无需提交|不需要提交|不用提交|不必提交|(?:不用|无需|不必)(?:再)?交了|无需报名|不需要报名|不用报名|不再收取", re.I)
CORRECTION_ACTION = re.compile(r"更正|修正|纠正|以.{1,12}为准|原定.{0,12}(?:有误|错误)", re.I)
RESCHEDULE_ACTION = re.compile(r"延期|推迟|延后|顺延|改期|改到|调整到|调整为|更改为|变更为|截止(?:时间|日期)?(?:改为|改到|调整为|调整到)|延长(?:至|到)|提前(?:至|到)", re.I)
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
    r"token|secret|password|passwd|credential|jwt|bearer|oauth|ticket|accesskey|"
    r"authkey|passticket|sessionid|jsessionid|cookie|signature", re.I)
SENSITIVE_PARAM = re.compile(
    r"(?:^|[_-])(?:auth|authorization|session|sessionid|sid|sig|signature|sas|"
    r"apikey|api[_-]?key|api[_-]?secret|code|key|pass|pwd|ticket|access[_-]?key|"
    r"auth[_-]?key|pass[_-]?ticket)(?:$|[_-])", re.I)
PERCENT_INVALID = re.compile(r"%(?![0-9A-Fa-f]{2})")
CLEAN_URL = re.compile(r"https?://\S+", re.I)
CLEAN_PHONE = re.compile(r"(?<!\d)1[3-9]\d{9}(?!\d)")
CLEAN_LONG_ID = re.compile(r"(?<!\d)\d{8,}(?!\d)")
CLEAN_EMAIL = re.compile(r"[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}")
DAY_ISO = re.compile(r"(?<!\d)(20\d{2})[-/.年](\d{1,2})[-/.月](\d{1,2})(?!\d)日?")
DAY_SHORT = re.compile(r"(?<!\d)(\d{1,2})(?:月|[./])(\d{1,2})(?!\d)(?:日|号)?")
ID = re.compile(r"^wxd_[A-Za-z0-9_-]{24}$")
TOKEN = re.compile(r"^wxu_[A-Za-z0-9_-]{43}$")
PAIRING_CODE = re.compile(r"^[A-Za-z0-9_-]{43}$")


class BridgeError(Exception):
    pass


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
    try:
        u = urllib.parse.urlsplit(raw.rstrip("/"))
        port = u.port
    except ValueError as exc:
        raise BridgeError("服务地址格式无效") from exc
    host = (u.hostname or "").lower()
    if (u.scheme != "https" or not host or u.username or u.password or
            port not in (None, 443) or u.path or u.query or u.fragment):
        raise BridgeError("服务地址必须是 HTTPS 站点根地址")
    if host not in ALLOWED_SITE_HOSTS:
        raise BridgeError("仅允许连接已配置的校序旧站或 WeChat Cloud 测试域名，拒绝向未知站点发送设备凭据")
    return "https://" + host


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
        raise BridgeError("尚未配置电脑。首次使用请运行 cloud-setup，已有校序设备请运行 migrate-cloud") from exc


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


def _month_end(year: int, month: int) -> date:
    if month == 12:
        return date(year, 12, 31)
    return date(year, month + 1, 1) - timedelta(days=1)


def _parse_short_calendar_date(month: int, day: int, sent: date) -> date | None:
    try:
        parsed = date(sent.year, month, day)
    except ValueError:
        return None
    if (sent - parsed).days > 30:
        try:
            parsed = date(sent.year + 1, month, day)
        except ValueError:
            return None
    return parsed


NOTICE_CLOCK = re.compile(
    r"[ \t]*(?:[（(](?:本|这|下)?(?:周|星期|礼拜)[一二三四五六日天][）)]|[）)])?"
    r"[ \t]*(?P<period>凌晨|早上|上午|中午|下午|傍晚|晚上|晚|夜间)?[ \t]*"
    r"(?P<hour>\d{1,2}|[一二三四五六七八九十两]{1,3})"
    r"(?:[:：](?P<minute>\d{2})(?!\d)|[点时](?P<spoken_minute>半|[0-5]?\d分?)?(?!\d))"
)


def _notice_clock(text: str, date_end: int, expression: str):
    match = NOTICE_CLOCK.match(text, date_end)
    if not match:
        return None
    raw_hour = match["hour"]
    numbers = dict(zip("一二三四五六七八九", range(1, 10)))
    numbers["两"] = 2
    if raw_hour.isascii():
        hour = int(raw_hour)
    elif "十" in raw_hour:
        tens, units = raw_hour.split("十", 1)
        hour = 10 * numbers.get(tens, 1) + numbers.get(units, 0)
    elif raw_hour in numbers:
        hour = numbers[raw_hour]
    else:
        return None
    minute = match["minute"] or (match["spoken_minute"] or "0").rstrip("分")
    minute = 30 if minute == "半" else int(minute)
    period = match["period"] or ("晚上" if expression in ("今晚", "明晚") else "")
    if period in ("下午", "傍晚", "晚上", "晚", "夜间") and 1 <= hour < 12:
        hour += 12
    elif period == "中午" and 1 <= hour <= 2:
        hour += 12
    elif period == "凌晨" and hour == 12:
        hour = 0
    if 0 <= hour < 24 and 0 <= minute < 60:
        return f"{hour:02}:{minute:02}", match.end()
    return None


def due_date(text: str, sent_ts: int, *, absolute_only: bool = False) -> dict:
    """Parse the last explicit/relative date phrase in a message.

    A vague period such as "下周" is deliberately marked ambiguous; it is
    never converted into an invented deadline. When a message corrects an
    earlier date, the last date expression wins.
    """
    sent = datetime.fromtimestamp(sent_ts, CHINA).date()
    candidates: list[tuple[int, int, date | None, str]] = []

    def add(pattern, parser):
        for match in pattern.finditer(text):
            parsed = parser(match)
            if parsed is not False:
                candidates.append((match.start(), match.end(), parsed, match.group(0)))

    iso_matches = list(DAY_ISO.finditer(text))
    for match in iso_matches:
        try:
            year, month, day = (int(part) for part in match.groups())
            parsed = date(year, month, day)
        except ValueError:
            continue
        candidates.append((match.start(), match.end(), parsed, match.group(0)))

    for match in DAY_SHORT.finditer(text):
        if any(parent.start() <= match.start() and match.end() <= parent.end()
               for parent in iso_matches):
            continue
        parsed = _parse_short_calendar_date(int(match.group(1)), int(match.group(2)), sent)
        if parsed is not None:
            candidates.append((match.start(), match.end(), parsed, match.group(0)))

    def offset_days(days):
        return lambda match: sent + timedelta(days=days)

    add(re.compile(r"大后天"), offset_days(3))
    add(re.compile(r"(?<!大)后天"), offset_days(2))
    add(re.compile(r"明天|明日|明晚"), offset_days(1))
    add(re.compile(r"今天|今日|今晚"), offset_days(0))

    weekdays = {"一": 0, "二": 1, "三": 2, "四": 3, "五": 4, "六": 5, "日": 6, "天": 6}
    week_start = sent - timedelta(days=sent.weekday())

    add(re.compile(r"下(?:周末|星期末|礼拜末)"),
        lambda match: week_start + timedelta(days=13))
    add(re.compile(r"(?:本|这)(?:周末|星期末|礼拜末)|(?<!下)周末"),
        lambda match: week_start + timedelta(days=6))
    add(re.compile(r"下(?:周|星期|礼拜)([一二三四五六日天])"),
        lambda match: week_start + timedelta(days=7 + weekdays[match.group(1)]))
    add(re.compile(r"(?:本|这)(?:周|星期|礼拜)([一二三四五六日天])"),
        lambda match: week_start + timedelta(days=weekdays[match.group(1)]))
    add(re.compile(r"(?<!下)(?<!本)(?<!这)(?:周|星期|礼拜)([一二三四五六日天])"),
        lambda match: sent + timedelta(days=(weekdays[match.group(1)] - sent.weekday()) % 7))

    def next_month_end(_match):
        year, month = (sent.year + 1, 1) if sent.month == 12 else (sent.year, sent.month + 1)
        return _month_end(year, month)

    add(re.compile(r"下(?:个月|月)(?:底|末)"), next_month_end)
    add(re.compile(r"(?:本月底|本月末|这月底|这月末|(?<!下个)(?<!下)月底)"),
        lambda match: _month_end(sent.year, sent.month))

    def add_calendar_days(match):
        count = int(match.group(1))
        return sent + timedelta(days=count) if 1 <= count <= 365 else False

    add(re.compile(r"(?<!\d)(\d{1,3})\s*天后"), add_calendar_days)

    def add_weeks(match):
        count = int(match.group(1))
        return sent + timedelta(days=count * 7) if 1 <= count <= 52 else False

    add(re.compile(r"(?<!\d)(\d{1,2})\s*周后"), add_weeks)
    chinese_weeks = {"一": 1, "两": 2, "二": 2, "三": 3, "四": 4}
    add(re.compile(r"([一两二三四])周后"),
        lambda match: sent + timedelta(days=chinese_weeks[match.group(1)] * 7))

    def add_workdays(match):
        count = int(match.group(1))
        if not 1 <= count <= 60:
            return False
        result = sent
        while count:
            result += timedelta(days=1)
            if result.weekday() < 5:
                count -= 1
        return result

    add(re.compile(r"(?<!\d)(\d{1,2})\s*个工作日后"), add_workdays)

    ambiguous_patterns = (
        re.compile(r"下(?:周|星期|礼拜)(?![一二三四五六日天末])"),
        re.compile(r"(?:本|这)(?:周|星期|礼拜)(?![一二三四五六日天末])"),
        re.compile(r"下(?:个月|月)(?!底|末)"),
        re.compile(r"(?:本月|这月)(?!底|末)"),
    )
    for pattern in ambiguous_patterns:
        for match in pattern.finditer(text):
            candidates.append((match.start(), match.end(), None, match.group(0)))

    def is_opening_date(item):
        start, end = item[:2]
        separators = list(re.finditer(r"[，,。；;！？!?\n]", text))
        left = max((m.end() for m in separators if m.end() <= start), default=0)
        right = min((m.start() for m in separators if m.start() >= end), default=len(text))
        clause = text[left:right]
        opening = re.compile(r"开启|开放|开通|开始|启动")
        deadline_action = re.compile(r"截止|截至|最迟|不晚于|之前|以前|提交|上交|补交|交齐|完成")
        if not opening.search(clause):
            return False
        if not deadline_action.search(clause):
            return True
        next_date = min((other[0] for other in candidates if other[0] >= end), default=right)
        following = text[end:min(right, next_date)]
        if re.search(r"(?:之前|以前|前)[^。！？!?；;\n]{0,8}(?:提交|上交|补交|交齐|完成)", following):
            return False
        open_match = opening.search(following)
        deadline_match = deadline_action.search(following)
        if open_match and (deadline_match is None or open_match.start() < deadline_match.start()):
            return True
        return bool(re.search(r"(?:开启|开放|开通|开始|启动)(?:时间)?(?:为|是|在|于|：|:|\s)*$", text[left:start]))

    if absolute_only:
        explicit_dates = {match.span() for match in iso_matches}
        explicit_dates.update(match.span() for match in DAY_SHORT.finditer(text))
        candidates = [item for item in candidates if item[:2] in explicit_dates]
    candidates = [item for item in candidates if not is_opening_date(item)]
    if not candidates:
        return {"precision": "unknown"}

    # Prefer a date attached to the final change instruction, not an older
    # date mentioned later as context (for example: "改到下周一（原定11月6日）").
    raw_change_cues = list(re.finditer(
        r"延期(?:到|至)|推迟(?:到|至)|延后(?:到|至)|顺延(?:到|至)|改期(?:到|至)|改到|"
        r"调整(?:到|至|为)|更改(?:到|至|为)|变更(?:到|至|为)|延长(?:到|至)|提前(?:到|至)|"
        r"更正(?:为|到)|修正(?:为|到)|纠正(?:为|到)|改为|新截止日期(?:为|是)?|"
        r"延期|推迟|延后|顺延|改期|提前|更正|修正|纠正",
        text,
    ))
    change_cues = [
        cue for cue in raw_change_cues
        if not re.search(
            r"(?:不要|请勿|禁止|未|并未|没有|无需|不必|不用|不再)\s*$",
            text[max(0, cue.start() - 8):cue.start()],
        )
    ]

    def is_original_date(position):
        prefix = text[max(0, position - 24):position]
        return bool(re.search(
            r"(?:原定|原计划|原截止(?:日期|时间)?|原日期|原来(?:是|定为))[^，,；;。]{0,12}$",
            prefix,
        ))

    chosen = None
    if change_cues:
        last_cue = change_cues[-1]
        preferred = [
            item for item in candidates
            if item[0] >= last_cue.end() and not is_original_date(item[0])
        ]
        if preferred:
            clause = re.search(r"[，,。；;！？!?\n]", text[last_cue.end():])
            boundary = last_cue.end() + clause.start() if clause else len(text)
            same_clause = [item for item in preferred if item[0] < boundary]
            if same_clause:
                chosen = max(same_clause, key=lambda item: (item[0], item[1]))
            else:
                chosen = min(preferred, key=lambda item: (item[0], -item[1]))
        else:
            non_original = [item for item in candidates if not is_original_date(item[0])]
            if non_original:
                chosen = max(non_original, key=lambda item: (item[0], item[1]))
    else:
        def deadline_rank(item):
            start, end, parsed, expression = item
            clock = _notice_clock(text, end, expression) if parsed is not None else None
            left = text[max(0, start - 25):start]
            right = text[(clock[1] if clock else end):]
            if re.search(r"(?:截止(?:日期|时间)?|截至|最迟|不晚于|递交时间|投稿时间)"
                         r"(?:为|是|于|到|至|[:：]|[ \t])*$", left):
                return 3
            if re.match(r"[ \t]*(?:前|以前|之前|截止)", right):
                return 3
            return 2 if clock else 0

        chosen = max(candidates, key=lambda item: (deadline_rank(item), item[0], item[1]))

    if chosen is None:
        return {"precision": "unknown"}
    _, end, parsed, expression = chosen
    if parsed is None:
        return {"precision": "ambiguous", "expression": expression}
    result = {"precision": "date", "date": parsed.isoformat()}
    clock = _notice_clock(text, end, expression)
    if clock:
        result["time"] = clock[0]
    return result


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
    for match in LINK_URL.finditer(redact_media_markup(text)):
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
    cleaned = CLEAN_URL.sub("[链接]", redact_media_markup(text))
    cleaned = CLEAN_EMAIL.sub("[邮箱]", cleaned)
    cleaned = CLEAN_PHONE.sub("[电话]", cleaned)
    cleaned = CLEAN_LONG_ID.sub("[编号]", cleaned)
    return contract_text(cleaned, max_units)


def _event_action(text: str) -> str:
    if re.search(
        r"(?:不要|请勿|禁止|未|并未|没有|无需|不必|不用|不再)\s*"
        r"(?:取消|作废|撤销|延期|推迟|延后|顺延|改期|改到|调整|更正|修正|纠正)",
        text,
    ):
        return "create"
    if CORRECTION_ACTION.search(text):
        return "correct"
    if RESCHEDULE_ACTION.search(text):
        return "reschedule"
    if CANCEL_ACTION.search(text):
        return "cancel"
    return "create"


def _task_subject(text: str) -> str:
    """Normalize source text through the shared task-subject rules."""
    return normalize_task_subject(text)


def _non_actionable_personal_message(text: str, action: str = "create") -> bool:
    # Keep instructions even when an announcement quotes a question or past work.
    directive = re.search(
        r"(?:请(?!允许|问|老师|您|你(?!们)|帮)|务必|必须|记得|要求|需要)[^。！？!?；;\n]{0,24}"
        r"(?:提交|上交|补交|上传|完成|报名|参加|参与|填写|交齐)"
        r"|(?:^|[，,。；;：:\n])\s*(?:大家|同学们|全体|所有人|各位|你们)"
        r"[^。！？!?；;\n]{0,24}(?:提交|上交|补交|上传|完成|报名|参加|参与|填写|交齐)", text)
    if directive:
        return False
    completed = re.search(
        r"(?:我|本人)[^。！？!?；;\n]{0,12}(?:已经|已|早就|刚刚)"
        r"[^。！？!?；;\n]{0,8}(?:完成|提交|交了|交过|做完|写完)", text)
    request = re.search(
        r"(?:能不能|能否|可不可以|可否)[^。！？!?；;\n]{0,12}"
        r"(?:晚|迟|补|延期|延迟)[^。！？!?；;\n]{0,12}(?:交|提交|作业|报告)"
        r"|"
        r"(?:能不能|能否|能|可不可以|可以|可否)[^。！？!?；;\n]{0,12}"
        r"(?:晚|迟|补|延期|延迟)[^。！？!?；;\n]{0,12}"
        r"(?:交|提交|作业|报告)[^。！？!?；;\n]{0,8}(?:吗|么|嘛|[?？])", text)
    question = re.search(
        r"(?:作业|报告|考试|报名)[^。！？!?；;\n]{0,16}(?:怎么|如何|何时|什么时候|哪里|在哪)"
        r"|(?:怎么|如何|何时|什么时候|哪里|在哪)[^。！？!?；;\n]{0,16}(?:提交|交作业|考试|报名)", text)
    explanation = re.search(r"见附件|见群公告|见通知|方法如下|流程如下|说明如下", text)
    return bool((completed and action == "create") or request or (question and not explanation))


def classify(text: str, sent_ts: int, rules: dict | None = None) -> dict | None:
    # Deterministic local rules only; all new text is read before this filter.
    if not isinstance(text, str) or not text.strip() or IGNORE_TASK_WORDS.search(text):
        return None
    rules = rules if isinstance(rules, dict) else {}
    action = _event_action(text)
    if _non_actionable_personal_message(text, action):
        return None
    folded = text.casefold()
    ignore_phrases = rules.get("ignorePhrases", [])
    if action == "create" and any(
        isinstance(phrase, str) and phrase.casefold() in folded for phrase in ignore_phrases
    ):
        return None
    if action == "create" and re.search(r"拟推荐(?:人选|名单).{0,18}公示", text[:120]) and not re.search(
        r"(?:请|须|务必)[^，。\n]{0,25}(?:提交|反馈|联系|填写|确认)|如有异议", text
    ):
        return None
    practice_notice = bool(re.search(r"(?:布置|发布)[^，。\n]{0,20}练习题", text))
    if re.search(r"征稿", text) and re.search(r"投稿(?:截止|时间|方式|地址)|请[^。\n]{0,18}投稿", text):
        kind = "activity"
    elif "报名截止" in text and re.search(r"朋辈课堂|辅导课|讲座|分享会", text):
        kind = "signup"
    elif re.search(r"大赛|竞赛|比赛", text) and re.search(r"作品提交|作品征集", text):
        kind = "activity"
    elif practice_notice:
        kind = "homework"
    elif re.search(r"(?:请|要求|务必)[^。\n]{0,12}(?:寝室长|宿舍长)[^。\n]{0,26}"
                   r"(?:上报|报备|汇报|反馈|接龙|核对|统计|提交)", text):
        kind = "activity"
    else:
        kind = next((name for name, pattern in TASK_RULES if pattern.search(text)), None)
    custom_rules = (
        ("homework", rules.get("extraHomework", [])),
        ("exam", rules.get("extraExam", [])),
        ("signup", rules.get("extraSignup", [])),
        ("activity", rules.get("extraActivity", [])),
    )
    if kind is None:
        kind = next((name for name, words in custom_rules
                     if any(isinstance(word, str) and word.casefold() in folded for word in words)), None)
    if kind is None:
        return None
    cleaned = redact_message(text)
    if len(cleaned) < 4:
        return None
    deadline = ({"precision": "unknown"} if practice_notice and "每周" in text
                and not re.search(r"截止|截至|最迟|之前|以前|\d[点时：:]", text)
                else due_date(text, sent_ts))
    return {
        "kind": kind,
        "action": action,
        "title": contract_text(cleaned, 120),
        "deadline": deadline,
        "links": extract_https_links(text),
        **({"manualReview": True} if practice_notice and deadline["precision"] == "unknown" else {}),
    }


def _normalise_reader_event(row) -> dict:
    """兼容旧合成四元组，并接受增强后的消息事件。"""
    if isinstance(row, dict):
        try:
            return {
                "shard": str(row.get("shard") or "unknown"),
                "localId": int(row.get("localId", row.get("local_id", 0))),
                "sentTs": int(row.get("sentTs", row.get("sent_ts", 0))),
                "kind": str(row.get("kind") or "text"),
                "text": str(row.get("text") or ""),
                "senderName": str(row.get("senderName") or row.get("sender_name") or ""),
                "senderIdentity": str(row.get("senderIdentity") or row.get("sender_identity") or ""),
                "attachment": row.get("attachment") if isinstance(row.get("attachment"), dict) else None,
                "linkCard": row.get("linkCard") if isinstance(row.get("linkCard"), dict) else None,
                "quotedText": str(row.get("quotedText") or ""),
                "quotedSentTs": row.get("quotedSentTs"),
                "quotedSenderName": str(row.get("quotedSenderName") or ""),
                "quotedMedia": str(row.get("quotedMedia") or ""),
                "quotedLookup": row.get("quotedLookup") is True,
                "quotedAnchor": row.get("quotedAnchor") if isinstance(row.get("quotedAnchor"), dict) else {},
                "displayText": str(row.get("displayText") or ""),
            }
        except (TypeError, ValueError) as exc:
            raise BridgeError("微信读取器返回了无效消息记录") from exc
    if isinstance(row, (tuple, list)) and len(row) == 4:
        shard, local_id, sent_ts, text = row
        try:
            return {
                "shard": str(shard), "localId": int(local_id), "sentTs": int(sent_ts),
                "kind": "text", "text": str(text or ""), "senderName": "",
                "senderIdentity": "", "attachment": None, "linkCard": None,
                "quotedText": "", "quotedSenderName": "", "displayText": "",
            }
        except (TypeError, ValueError) as exc:
            raise BridgeError("微信读取器返回了无效消息记录") from exc
    raise BridgeError("微信读取器消息格式不受支持")


def _public_sender_name(value: str) -> str:
    label = contract_text(value, 80)
    if not label:
        return ""
    if label.lower() == "me":
        return "我"
    if "@chatroom" in label.lower() or re.match(r"^(wxid_|gh_)", label, re.I):
        return ""
    if re.fullmatch(r"[0-9a-fA-F]{24,}", label):
        return ""
    label = CLEAN_PHONE.sub("[电话]", label)
    label = CLEAN_EMAIL.sub("[邮箱]", label)
    label = CLEAN_LONG_ID.sub("[编号]", label)
    return contract_text(label, 80)


def _scope_aliases(value) -> list[str]:
    if isinstance(value, str):
        values = re.split(r"[,，;；|]", value)
    elif isinstance(value, list):
        values = value
    else:
        values = []
    return [str(item).strip() for item in values if isinstance(item, str) and item.strip()]


def _scope_is_target(text: str, start: int, end: int) -> bool:
    before = text[max(0, start - 14):start]
    after = text[end:min(len(text), end + 12)]
    return bool(
        re.search(r"仅限|只限|面向|针对|适用于|适用对象|限于|只面向|仅面向", before)
        or re.match(r"\s*(?:的)?(?:学生|同学|本科生|研究生|班级|人员|报名)", after)
    )


def evaluate_scope(text: str, scope: dict | None = None) -> tuple[str, str]:
    """Only exclude a message when its target scope clearly conflicts with the configured profile."""
    scope = scope if isinstance(scope, dict) else {}
    configured = any(_scope_aliases(scope.get(key)) for key in ("school", "campus", "grade", "major", "class"))
    excludes = _scope_aliases(scope.get("excludePhrases"))
    folded = str(text or "").casefold()
    for phrase in excludes:
        if phrase.casefold() in folded:
            return "out_of_scope", "命中用户排除词：" + contract_text(phrase, 40)

    dimensions = (
        ("school", re.compile(r"[\u4e00-\u9fff]{2,24}(?:大学|学院)")),
        ("campus", re.compile(r"[\u4e00-\u9fff]{2,12}校区")),
        ("grade", re.compile(r"(?:20\d{2}级|大[一二三四])")),
        ("major", re.compile(r"[\u4e00-\u9fffA-Za-z0-9]{2,28}专业")),
        ("class", re.compile(r"[\u4e00-\u9fffA-Za-z0-9]{1,16}班")),
    )
    matched = False
    for key, pattern in dimensions:
        aliases = _scope_aliases(scope.get(key))
        if not aliases:
            continue
        found = list(pattern.finditer(str(text or "")))
        if not found:
            continue
        # The dimension regex may include leading target words such as "面向".
        # Match configured aliases against the complete message to avoid false conflicts.
        if any(alias.casefold() in folded for alias in aliases):
            matched = True
            continue
        targets = [item for item in found if _scope_is_target(str(text or ""), item.start(), item.end())]
        if targets:
            return "out_of_scope", f"范围冲突：{key}={contract_text(targets[0].group(0), 32)}"

    if not configured:
        return "not_configured", ""
    return ("matched", "") if matched else ("unscoped", "")


def _candidate_priority(sender_role: str, text: str, scope: dict | None = None) -> tuple[int, str]:
    scope = scope if isinstance(scope, dict) else {}
    folded = str(text or "").casefold()
    for role in _scope_aliases(scope.get("ownRoles")):
        if role.casefold() in folded:
            return 5, "本人职务匹配：" + contract_text(role, 32)
    if sender_role == "teacher":
        return 3, "老师/上级通知"
    if sender_role in ("class_rep", "monitor"):
        return 1, "班委/学生干部通知"
    return 0, "按截止日期排序"


def _nearest_candidate_group(groups: list[dict], event: dict, window_seconds: int = RESOURCE_ASSOCIATION_SECONDS, *, unique=False) -> dict | None:
    sender_key = event.get("senderKey")
    if not sender_key:
        return None
    matches = []
    for group in groups:
        if group["chatKey"] != event["chatKey"] or group["senderKey"] != sender_key:
            continue
        distance = min(abs(int(event["sentTs"]) - int(item["sentTs"]))
                       for item in group["allEvents"])
        if distance <= window_seconds:
            matches.append((distance, int(group["firstTs"]), group))
    return min(matches, key=lambda item: (item[0], item[1]))[2] if matches and (not unique or len(matches) == 1) else None

def _merge_item_identity(field: str, item):
    if field == "attachments" and isinstance(item, dict):
        return item.get("name"), item.get("extension"), item.get("sizeBytes")
    if field == "linkCards" and isinstance(item, dict):
        return item.get("title"), item.get("url"), item.get("kind")
    if field == "quoteReferences" and isinstance(item, dict):
        return item.get("sourceKey"), item.get("replyAt"), item.get("reply")
    return item


def _merge_unique_field(target: dict, record: dict, field: str) -> None:
    existing = target.setdefault(field, [])
    seen = {_merge_item_identity(field, item) for item in existing}
    for item in record.get(field, []):
        identity = _merge_item_identity(field, item)
        if identity not in seen:
            existing.append(item)
            seen.add(identity)


def _merge_duplicate_notices(records: list[dict]) -> list[dict]:
    merged = {}
    for record in records:
        key = record.get("noticeKey")
        if not key or record.get("unresolvedQuote"):
            merged[(record["candidateKey"],)] = record
            continue
        target = merged.get(key)
        if target is None:
            merged[key] = record
            continue
        for field in ("sourceMessages", "links", "linkCards", "attachments", "quoteReferences"):
            if field in record:
                _merge_unique_field(target, record, field)
        source_keys = target.setdefault("sourceMessageKeys", [])
        for source_key in record.get("sourceMessageKeys", []):
            if source_key not in source_keys:
                source_keys.append(source_key)
        target["sourceMessageKeys"] = source_keys[:20]
        target["quotedFollowup"] = bool(
            target.get("quotedFollowup") or record.get("quotedFollowup")
        )
        if not target.get("senderName") and record.get("senderName"):
            target["senderName"] = record["senderName"]
        if int(record.get("priority") or 0) > int(target.get("priority") or 0):
            target["priority"] = int(record.get("priority") or 0)
            target["priorityReason"] = record.get("priorityReason") or ""
        target_action_ts = int(target.get("actionAtTs") or -1)
        record_action_ts = int(record.get("actionAtTs") or -1)
        if record_action_ts > target_action_ts:
            target["action"] = record.get("action") or target.get("action", "create")
            target["actionAtTs"] = record_action_ts
        if target.get("deadline", {}).get("precision") != "date" and record.get("deadline", {}).get("precision") == "date":
            target["deadline"] = record["deadline"]
        target["sourceMessages"] = target["sourceMessages"][:8]
        target["links"] = target["links"][:MAX_LINKS]
        target["linkCards"] = target["linkCards"][:MAX_LINKS]
        target["attachments"] = target["attachments"][:10]
        if "quoteReferences" in target:
            target["quoteReferences"] = target["quoteReferences"][:8]
        target["sourceMessage"] = contract_text("；".join(target["sourceMessages"]), 3000)
    return sorted(merged.values(), key=lambda item: (int(item["sentAtTs"]), item["candidateKey"]))


def _merge_candidate_events(text_events: list[dict], resource_events: list[dict],
                            secret: bytes, rules: dict | None = None) -> list[dict]:
    """合并同一发言人的补充消息，并关联附近的文件/链接卡片。"""
    rules = rules if isinstance(rules, dict) else {}
    window_seconds = rules.get("associationSeconds", RESOURCE_ASSOCIATION_SECONDS)
    duplicate_days = rules.get("duplicateWindowDays", 7)
    task_events, context_events = [], []
    quote_cues = re.compile(
        r"提醒|别忘|不要忘|请记得|务必按时|请按时|抓紧|尽快|附上|没有交的|还[没未]|"
        r"发给我|补交|最少需要|按[^，。]{0,12}(?:坐|填写|提交|参加)"
    )
    for event in text_events:
        reply = event["text"]
        sent_ts = event["sentTs"]
        action = _event_action(reply)
        anchor = event.get("quotedAnchor") or {}
        quoted_text = str(anchor.get("text") or event.get("quotedText") or "").strip()
        media_quote = bool(event.get("quotedMedia"))
        if (quoted_text or event.get("quotedLookup") or media_quote) and _non_actionable_personal_message(reply, action):
            continue
        task = classify(reply, sent_ts, rules)
        if quoted_text:
            quoted_ts = anchor.get("sentTs") or event.get("quotedSentTs")
            has_anchor = type(quoted_ts) is int and 0 < quoted_ts <= sent_ts
            quoted_task = classify(quoted_text, quoted_ts if has_anchor else sent_ts, rules)
            if quoted_task is not None:
                # Reminder text may mention a separate meeting; only explicit
                # change language can set a new deadline for an existing task.
                reply_deadline = (due_date(reply, sent_ts) if action in ("reschedule", "correct")
                                  else {"precision": "unknown"})
                quoted_deadline = (
                    quoted_task["deadline"] if has_anchor
                    else due_date(quoted_text, sent_ts, absolute_only=True)
                )
                reminder = quote_cues.search(reply)
                reply_links = extract_https_links(reply)
                has_followup_detail = bool(FOLLOWUP_WORDS.search(reply))
                has_new_deadline = (
                    reply_deadline["precision"] != "unknown"
                    and reply_deadline != quoted_deadline
                )
                quoted_subject = _task_subject(quoted_text)
                reply_subject = _task_subject(reply)
                independent_reply = bool(
                    task and quoted_subject and reply_subject
                    and reply_subject != quoted_subject
                    and not has_followup_detail and not reminder and not reply_links
                    and action == "create"
                )
                related_task_text = bool(
                    task and (not reply_subject or reply_subject == quoted_subject)
                )
                if independent_reply:
                    # Keep a genuinely different task in the reply as its own candidate.
                    pass
                elif action != "create" or has_new_deadline or reply_links or has_followup_detail or reminder or related_task_text:
                    # All actionable reference replies retain the quoted task identity.
                    # In particular, do not derive a new task key from "提醒一下/提交".
                    effective_action = (
                        action if action != "create"
                        else ("reschedule" if has_new_deadline else "create")
                    )
                    task = {
                        **quoted_task,
                        "action": effective_action,
                        "deadline": (
                            reply_deadline
                            if reply_deadline["precision"] != "unknown" else quoted_deadline
                        ),
                        "title": quoted_task["title"] if anchor else contract_text(
                            redact_message(quoted_text + "\n" + reply), 120
                        ),
                        "quotedSubject": quoted_text,
                        "quotedFollowup": True,
                        "links": list(dict.fromkeys([
                            *(quoted_task.get("links") or []), *(anchor.get("links") or []), *reply_links
                        ])),
                    }
                else:
                    task = None
        if (media_quote and not (task or {}).get("quotedFollowup")
                and (action != "create" or quote_cues.search(reply))):
            task = {**(task or {
                "kind": "activity", "action": action, "title": redact_message(reply, 120),
                "deadline": {"precision": "unknown"}, "links": [],
            }), "unresolvedQuote": True}
        if task is None:
            event["changeAction"] = action if action != "create" else ""
            context_events.append(event)
        else:
            event["task"] = task
            task_events.append(event)

    task_events.sort(key=lambda item: (int(item["sentTs"]), item["messageKey"]))
    groups = []
    by_source = {}
    for event in task_events:
        anchor_key = (event.get("quotedAnchor") or {}).get("sourceKey") if event["task"].get("quotedFollowup") else None
        target = by_source.get(anchor_key)
        if target is None and not anchor_key and not event["task"].get("unresolvedQuote") and event["senderKey"]:
            for group in reversed(groups):
                if group["chatKey"] != event["chatKey"] or group["senderKey"] != event["senderKey"]:
                    continue
                previous_event = group["taskEvents"][-1]
                if previous_event["task"].get("unresolvedQuote"):
                    continue
                gap = int(event["sentTs"]) - int(previous_event["sentTs"])
                if gap > window_seconds:
                    break
                if (gap >= 0 and event["task"]["kind"] == previous_event["task"]["kind"] and
                        (FOLLOWUP_WORDS.search(event["text"]) or FOLLOWUP_WORDS.search(previous_event["text"]))):
                    target = group
                    break
        if target is not None:
            target["taskEvents"].append(event)
            target["allEvents"].append(event)
        else:
            target = {
                "chatKey": event["chatKey"],
                "chatLabel": event["chatLabel"],
                "senderKey": event["senderKey"],
                "firstTs": int(event["sentTs"]),
                "taskEvents": [event],
                "allEvents": [event],
                "attachments": [],
                "linkCards": [],
            }
            groups.append(target)
        by_source[event["messageKey"]] = target
        if anchor_key:
            by_source[anchor_key] = target

    for event in context_events:
        if not (FOLLOWUP_WORDS.search(event["text"]) or event.get("changeAction")):
            continue
        group = _nearest_candidate_group(groups, event, window_seconds)
        if group is not None and all(
            item["messageKey"] != event["messageKey"] for item in group["allEvents"]
        ):
            group["allEvents"].append(event)

    for event in resource_events:
        group = _nearest_candidate_group(groups, event, window_seconds)
        if group is None:
            continue
        if event["kind"] == "file" and event.get("attachment"):
            attachment = dict(event["attachment"])
            if "_relaySource" in attachment and _nearest_candidate_group(groups, event, window_seconds, unique=True) is not group:
                attachment.pop("_relaySource", None)
            group["attachments"].append(attachment)
        elif event["kind"] == "link" and event.get("linkCard"):
            group["linkCards"].append(event["linkCard"])

    records = []
    for group in groups:
        task_events = sorted(group["taskEvents"], key=lambda item: (int(item["sentTs"]), item["messageKey"]))
        primary = task_events[0]
        all_text_events = sorted(group["allEvents"], key=lambda item: (int(item["sentTs"]), item["messageKey"]))
        source_messages, seen_messages, links = [], set(), []
        source_message_keys = []
        quote_references = []
        deadline = {"precision": "unknown"}
        action = "create"
        action_ts = -1
        for event in all_text_events:
            if event["messageKey"] not in source_message_keys:
                source_message_keys.append(event["messageKey"])
            anchor = event.get("quotedAnchor") or {}
            if anchor and event.get("task", {}).get("quotedFollowup"):
                source_key = anchor["sourceKey"]
                if source_key not in source_message_keys:
                    source_message_keys.append(source_key)
                def stamp(ts):
                    return datetime.fromtimestamp(ts, CHINA).strftime("%Y-%m-%d %H:%M:%S")
                quote_references.append({
                    "sourceKey": source_key, "sentAt": stamp(anchor["sentTs"]),
                    "quotedAt": stamp(anchor.get("quotedTs") or event.get("quotedSentTs") or anchor["sentTs"]),
                    "replyAt": stamp(event["sentTs"]), "senderName": anchor.get("senderName", ""),
                    "text": redact_message(anchor["text"], 320), "reply": redact_message(event["text"], 420),
                    "media": event.get("quotedMedia", ""), "inferred": bool(anchor.get("inferred")),
                })
            source_text = event.get("displayText") or event["text"]
            clean = redact_message(source_text, 1200)
            if clean and clean not in seen_messages:
                source_messages.append(clean)
                seen_messages.add(clean)
            for url in event.get("task", {}).get("links", []):
                if url not in links:
                    links.append(url)
            parsed_deadline = (
                event.get("task", {}).get("deadline")
                if isinstance(event.get("task"), dict) else None
            )
            if not isinstance(parsed_deadline, dict) or (
                parsed_deadline.get("precision") not in ("date", "ambiguous")
                and not event.get("task", {}).get("manualReview")
                and not event.get("task", {}).get("quotedFollowup")
            ):
                parsed_deadline = due_date(event["text"], event["sentTs"])
            if parsed_deadline["precision"] in ("date", "ambiguous"):
                deadline = parsed_deadline
            event_action = event.get("task", {}).get("action") or event.get("changeAction") or "create"
            if event_action != "create" and int(event["sentTs"]) >= action_ts:
                action = event_action
                action_ts = int(event["sentTs"])

        link_cards, seen_cards = [], set()
        for card in group["linkCards"]:
            key = (card.get("kind"), card.get("title"), card.get("url"))
            if key not in seen_cards:
                link_cards.append(card)
                seen_cards.add(key)
            if card.get("url") and card["url"] not in links:
                links.append(card["url"])

        attachments, seen_attachments = [], set()
        for item in group["attachments"]:
            key = (item.get("name"), item.get("extension"), item.get("sizeBytes"))
            if key not in seen_attachments:
                attachments.append(item)
                seen_attachments.add(key)

        primary_key = primary["messageKey"]
        sender_name = next((item["senderName"] for item in all_text_events if item["senderName"]), "")
        subject_source = primary["task"].get("quotedSubject", primary["text"])
        subject = _task_subject(subject_source)
        task_key = fingerprint(secret, "task", group["chatKey"], primary["task"]["kind"], subject) if len(subject) >= 4 else ""
        if task_key:
            if deadline.get("precision") == "date":
                notice_scope = "date:" + str(deadline.get("date") or "")
            elif deadline.get("precision") == "ambiguous":
                notice_scope = "ambiguous:" + str(deadline.get("expression") or "")
            else:
                duplicate_days = rules.get("duplicateWindowDays", 7)
                notice_scope = "window:" + str(int(primary["sentTs"]) // (duplicate_days * 86400))
            notice_key = fingerprint(secret, "notice", task_key, notice_scope)
        else:
            notice_key = ""
        sender_role = next((item.get("senderRole") for item in all_text_events if item.get("senderRole")), "")
        scope_status = ("matched" if any(item.get("scopeStatus") == "matched" for item in all_text_events)
                        else next((item.get("scopeStatus") for item in all_text_events if item.get("scopeStatus")), "not_configured"))
        priority, priority_reason = _candidate_priority(sender_role, "；".join(source_messages), rules.get("scope"))
        records.append({
            "messageKey": primary_key,
            "sourceMessageKeys": source_message_keys[:20],
            **({"quoteReferences": quote_references[:8]} if quote_references else {}),
            **({"unresolvedQuote": True} if primary["task"].get("unresolvedQuote") else {}),
            "taskKey": task_key,
            "noticeKey": notice_key,
            "quotedFollowup": any(
                item.get("task", {}).get("quotedFollowup") is True for item in task_events
            ),
            "taskSubject": subject,
            "action": action,
            "actionAtTs": action_ts if action_ts >= 0 else None,
            "candidateKey": fingerprint(secret, "candidate", primary_key, 0),
            "chatKey": group["chatKey"],
            "chatLabel": group["chatLabel"],
            "senderName": sender_name,
            "senderRole": sender_role,
            "priority": priority,
            "priorityReason": priority_reason,
            "scopeStatus": scope_status,
            "kind": primary["task"]["kind"],
            **({"manualReview": True} if primary["task"].get("manualReview")
               and deadline["precision"] == "unknown" else {}),
            "title": primary["task"]["title"],
            "sentAt": datetime.fromtimestamp(primary["sentTs"], CHINA).strftime("%Y-%m-%d %H:%M:%S"),
            "sentAtTs": int(primary["sentTs"]),
            "deadline": deadline,
            "links": links[:MAX_LINKS],
            "linkCards": link_cards[:MAX_LINKS],
            "attachments": attachments[:10],
            "sourceMessages": source_messages[:8],
            "sourceMessage": contract_text("；".join(source_messages), 3000),
        })
    return sorted(records, key=lambda item: (int(item["sentAtTs"]), item["candidateKey"]))


def extract_groups(config: dict, secret: bytes, cursors: dict, *,
                   reader=None, now_ts=None, relay_group=None) -> tuple[list[dict], dict, list[str]]:
    now_ts = int(time.time()) if now_ts is None else int(now_ts)
    config_rules = config.get("rules") if isinstance(config.get("rules"), dict) else {}
    scope = config.get("scope") if isinstance(config.get("scope"), dict) else {}
    config_rules = {**config_rules, "scope": scope}
    sender_roles = config.get("senderRoles") if isinstance(config.get("senderRoles"), list) else []
    if reader is None:
        attachment_cache = AttachmentPreviewCache(
            CONFIG.parent / "xiaoxu-attachment-preview-cache.json",
            secret,
            seal=sealed,
            unseal=opened,
        )
        # 复用已安装的 wechat-cli-plus 及其联系人/Name2Id 解析。
        # 读取全部新增文字消息和支持的文件/链接卡片，之后才执行本地任务规则。
        from cache_safety import (
            CacheBusyError, CacheCleanupError, CacheSourceChangedError,
            ephemeral_cache_lock, install_upstream_cache,
        )
        from wechat_cli.core.config import load_config as load_wechat_config
        from wechat_cli.core.context import AppContext
        from wechat_cli.core.db_cache import DBCache
        from wechat_cli.core.contacts import get_contact_names
        from wechat_cli.core.messages import (
            _is_safe_msg_table_name, _iter_table_contexts, _query_messages, _load_name2id_maps,
            _resolve_sender_label, decompress_content, _parse_message_content,
            resolve_chat_context,
        )
        from wechat_cli.main import _VERSION as WECHAT_CLI_VERSION

        if WECHAT_CLI_VERSION != "0.2.4":
            raise BridgeError(
                f"微信读取器版本不兼容：需要 0.2.4，当前为 {WECHAT_CLI_VERSION}"
            )
        cache_dir = install_upstream_cache(load_wechat_config()["db_dir"])
        try:
            with ephemeral_cache_lock(cache_dir):
                app = AppContext()
                # Do not use the upstream persistent plaintext contact DB from prior runs.
                app.decrypted_dir = os.fspath(cache_dir / "_disabled_legacy_plaintext")
                names = get_contact_names(app.cache, app.decrypted_dir)

                def message_shard(table):
                    cache_path = Path(table["db_path"])
                    if cache_path.parent == cache_dir:
                        # Keep existing source keys stable across the cache path migration.
                        cache_path = Path(DBCache.CACHE_DIR) / cache_path.name
                    return str(cache_path) + "/" + table["table_name"]

                def quoted_origin(ctx, tables, ref_id, reply_ts, depth=0):
                    rows = []
                    fields = "local_id, local_type, create_time, real_sender_id, message_content, WCDB_CT_message_content"
                    for table in tables:
                        name = table["table_name"]
                        if not _is_safe_msg_table_name(name):
                            raise BridgeError("微信消息表名称无效")
                        with closing(sqlite3.connect(table["db_path"])) as con:
                            if "server_id" not in {column[1] for column in con.execute(f"PRAGMA table_info([{name}])")}:
                                continue
                            for row in con.execute(
                                f"SELECT {fields} FROM [{name}] WHERE server_id=? AND create_time<=? LIMIT 2",
                                (ref_id, reply_ts),
                            ):
                                rows.append((table, row))
                    if len(rows) != 1:
                        return None
                    table, row = rows[0]
                    local_id, typ, original_ts, sender_id, _, _ = row
                    quoted_ts = int(original_ts)
                    kind = int(typ) & 0xFFFFFFFF

                    def plain_text(value):
                        _, field_type, _, _, raw, compression = value
                        body = decompress_content(raw, compression)
                        if not isinstance(body, str):
                            return "", ""
                        return _parse_message_content(body, field_type, True)

                    if kind == 49 and depth < 4:
                        _, xml = plain_text(row)
                        parent = parse_app_message(xml, typ, original_ts)
                        parent_id = (parent or {}).get("quotedServerId")
                        if parent_id and parent_id != ref_id:
                            resolved = quoted_origin(ctx, tables, parent_id, original_ts, depth + 1)
                            if resolved is not None:
                                return {**resolved, "quotedTs": quoted_ts}
                    inferred = kind != 1
                    if not inferred:
                        sender_from_content, text = plain_text(row)
                    else:
                        # Materials are related only when the same author posted one
                        # identifiable notice nearby. Neither media nor attachments are downloaded.
                        if kind not in (3, 49) or not sender_id:
                            return None
                        span = config_rules.get("associationSeconds", RESOURCE_ASSOCIATION_SECONDS)
                        name = table["table_name"]
                        with closing(sqlite3.connect(table["db_path"])) as con:
                            nearby = list(con.execute(
                                f"SELECT {fields} FROM [{name}] WHERE (local_type & 4294967295)=1 "
                                "AND real_sender_id=? AND create_time BETWEEN ? AND ? LIMIT 80",
                                (sender_id, original_ts - span, min(original_ts, reply_ts - 1)),
                            ))
                        if len(nearby) == 80:
                            return None
                        matches = []
                        for candidate in nearby:
                            sender_from_content, text = plain_text(candidate)
                            if classify(text, candidate[2], config_rules):
                                matches.append((candidate, sender_from_content, text))
                        if len(matches) != 1:
                            return None
                        row, sender_from_content, text = matches[0]
                        local_id, _, original_ts, sender_id, _, _ = row
                    if not text:
                        return None
                    with closing(sqlite3.connect(table["db_path"])) as con:
                        mappings = _load_name2id_maps(con)
                    author = _resolve_sender_label(
                        sender_id, sender_from_content, True, ctx["username"], ctx["display_name"],
                        names, mappings, app.display_name_fn
                    )
                    return {
                        "sourceKey": fingerprint(secret, "msg", ctx["display_name"], message_shard(table),
                                                 int(local_id), int(original_ts)),
                        "sentTs": int(original_ts), "quotedTs": quoted_ts, "inferred": inferred,
                        "senderName": _public_sender_name(author),
                        "text": redact_message(text, 2000),
                        "links": extract_https_links(text),
                    }

                def reader(chat, cutoff):
                    capture_relay = bool(relay_group and fingerprint(secret, "chat", chat) == relay_group)
                    ctx = resolve_chat_context(chat, app.msg_db_keys, app.cache, app.decrypted_dir)
                    if not ctx or not ctx["is_group"] or ctx["display_name"] != chat or not ctx["db_path"]:
                        raise BridgeError("所选群不存在、名称不唯一或没有可读历史；请在电脑上核对群名称")
                    total = 0
                    tables = list(_iter_table_contexts(ctx))
                    for table in tables:
                        with closing(sqlite3.connect(table["db_path"])) as con:
                            id_to_username = _load_name2id_maps(con)
                            offset = 0
                            while True:
                                rows = _query_messages(con, table["table_name"], start_ts=cutoff,
                                                       limit=PAGE, offset=offset)
                                total += sum(
                                    1 for row in rows
                                    if (int(row[1]) & 0xFFFFFFFF) in (1, 49)
                                )
                                if total > MAX_ROWS_PER_CHAT:
                                    raise BridgeError("某个群消息量超过本轮安全上限；未推进游标，避免漏消息")
                                for local_id, local_type, ts, sender_id, content, ct in rows:
                                    base_type = int(local_type) & 0xFFFFFFFF
                                    if base_type not in (1, 49):
                                        continue
                                    raw = decompress_content(content, ct)
                                    if not isinstance(raw, str):
                                        continue
                                    sender_from_content, body = _parse_message_content(raw, local_type, True)
                                    try:
                                        sender_row_id = int(sender_id)
                                    except (TypeError, ValueError):
                                        sender_row_id = -1
                                    sender_identity = id_to_username.get(sender_row_id, "") or sender_from_content
                                    sender_label = _resolve_sender_label(
                                        sender_row_id, sender_from_content, True, ctx["username"],
                                        ctx["display_name"], names, id_to_username, app.display_name_fn
                                    )
                                    sender_name = _public_sender_name(sender_label)
                                    shard = message_shard(table)
                                    common = {
                                        "shard": shard, "localId": int(local_id), "sentTs": int(ts),
                                        "senderName": sender_name, "senderIdentity": sender_identity,
                                    }
                                    if base_type == 1:
                                        yield {**common, "kind": "text", "text": body}
                                        continue
                                    parsed = parse_app_message(
                                        body, local_type, int(ts), app.db_dir, extract_https_links,
                                        **({"relay_metadata": True} if capture_relay else {}),
                                    )
                                    if not parsed:
                                        continue
                                    if parsed.get("title"):
                                        title_limit = 180
                                        parsed["title"] = redact_message(parsed["title"], title_limit)
                                    if parsed.get("description"):
                                        parsed["description"] = redact_message(parsed["description"], 300)
                                    if parsed["kind"] == "text":
                                        quoted_text = redact_message(parsed.get("quotedText") or "", 160)
                                        quoted_sender = _public_sender_name(parsed.get("quotedSenderName") or "")
                                        quoted_id = parsed.get("quotedServerId")
                                        anchor = quoted_origin(ctx, tables, quoted_id, int(ts)) if quoted_id else None
                                        # Build the quote from the sanitized parser fields only.
                                        rendered = parsed.get("title") or ""
                                        if parsed.get("quotedMedia"):
                                            rendered += " ↳ 引用：" + parsed["quotedMedia"]
                                        elif quoted_text:
                                            label = f" {quoted_sender}" if quoted_sender else ""
                                            rendered += f" ↳ 回复{label}：{quoted_text}"
                                        yield {
                                            **common,
                                            "kind": "text",
                                            "text": parsed.get("title") or "",
                                            "quotedText": quoted_text,
                                            "quotedSentTs": parsed.get("quotedSentTs"),
                                            "quotedSenderName": quoted_sender,
                                            "quotedLookup": bool(quoted_id),
                                            "quotedAnchor": anchor,
                                            "quotedMedia": parsed.get("quotedMedia", ""),
                                            "displayText": redact_message(
                                                rendered or parsed.get("title") or "", 1600
                                            ),
                                        }
                                    elif parsed["kind"] == "file":
                                        raw_filename = parsed.get("name", "")
                                        relay_md5 = parsed.pop("_relayMd5", None)
                                        relay_filename = parsed.pop("_relayFilename", None)
                                        declared_size = parsed.get("sizeBytes")
                                        if (capture_relay and relay_md5 and relay_filename
                                                and isinstance(declared_size, int) and 5 <= declared_size <= 5 * 1024 * 1024):
                                            parsed["_relaySource"] = {
                                                "group": relay_group, "message": fingerprint(secret, "msg", chat, shard, int(local_id), int(ts)),
                                                "sent": int(ts), "root": str(app.db_dir), "name": relay_filename, "md5": relay_md5,
                                            }
                                        local_file = resolve_exact_local_file(
                                            app.db_dir, int(ts), raw_filename
                                        )
                                        parsed["localAvailable"] = local_file is not None
                                        if local_file is not None:
                                            extracted = attachment_cache.get(
                                                local_file,
                                                parsed.get("extension", ""),
                                                extract_attachment_text,
                                                lambda value: redact_message(value, 320),
                                            )
                                            parsed["textStatus"] = extracted["status"]
                                            if extracted.get("text"):
                                                parsed["textPreview"] = extracted["text"]
                                        else:
                                            parsed["textStatus"] = "local_missing"
                                        parsed["name"] = redact_message(raw_filename, 180)
                                        yield {**common, "kind": "file", "attachment": parsed}
                                    else:
                                        yield {**common, "kind": "link", "linkCard": parsed}
                                if len(rows) < PAGE:
                                    break
                                offset += len(rows)
                records, next_cursors, summary = extract_groups(
                    config, secret, cursors, reader=reader, now_ts=now_ts
                )
                cache_saved = attachment_cache.save()
        except CacheBusyError as exc:
            raise BridgeError("本机已有微信数据库读取正在运行；本轮未采集。") from exc
        except CacheCleanupError as exc:
            raise BridgeError("本机解密缓存未能完整清理；本轮未继续同步。") from exc
        except CacheSourceChangedError as exc:
            raise BridgeError("微信数据库在读取期间持续变化；本轮未推进游标，请稍后重试。") from exc

        if attachment_cache.hits or attachment_cache.parses:
            summary.append(
                f"附件文本缓存：命中 {attachment_cache.hits}，重新解析 {attachment_cache.parses}"
            )
        if not cache_saved:
            summary.append("附件文本缓存写入失败；不影响本轮读取，后续将重新解析未缓存附件")
        return records, next_cursors, summary

    candidates, next_cursors, summary = [], dict(cursors), []
    for chat in config["chats"]:
        old = int(cursors.get(chat, 0))
        since = max(0, old - OVERLAP_SECONDS) if old else now_ts - BOOTSTRAP_SECONDS
        total = text_total = resource_total = scope_excluded = 0
        max_ts = old
        text_events, resource_events = [], []
        group_key = fingerprint(secret, "chat", chat)
        try:
            for row in reader(chat, since):
                event = _normalise_reader_event(row)
                total += 1
                if total > MAX_ROWS_PER_CHAT:
                    raise BridgeError("群消息量超过本轮上限；请缩小首次同步范围")
                ts = int(event["sentTs"])
                max_ts = max(max_ts, ts)
                event["chatKey"] = group_key
                event["chatLabel"] = contract_text(chat, 80)
                identity = event.get("senderIdentity") or event.get("senderName")
                event["senderKey"] = fingerprint(secret, "sender", chat, identity) if identity else ""
                event["senderRole"] = next((
                    item["role"] for item in sender_roles
                    if isinstance(item, dict) and item.get("groupKey") == group_key
                    and isinstance(item.get("senderName"), str)
                    and item["senderName"].casefold() == str(event.get("senderName") or "").casefold()
                ), "")
                event["messageKey"] = fingerprint(
                    secret, "msg", chat, event["shard"], event["localId"], ts
                )
                if event["kind"] == "text":
                    text_total += 1
                    scope_text = event["text"]
                    quote_text = (event.get("quotedAnchor") or {}).get("text") or event.get("quotedText")
                    if quote_text:
                        scope_text = str(quote_text) + "\n" + scope_text
                    scope_status, scope_reason = evaluate_scope(scope_text, scope)
                    if scope_status == "out_of_scope":
                        scope_excluded += 1
                        continue
                    event["scopeStatus"] = scope_status
                    event["scopeReason"] = scope_reason
                    text_events.append(event)
                elif event["kind"] in ("file", "link"):
                    resource_total += 1
                    resource_events.append(event)
            candidates.extend(_merge_candidate_events(text_events, resource_events, secret, config_rules))
            next_cursors[chat] = max_ts or now_ts
            summary.append(f"已选群：扫描 {total} 条消息（文字 {text_total}，资料 {resource_total}，范围排除 {scope_excluded}）")
        except BridgeError as exc:
            # A failed chat keeps its previous cursor; other authorized chats
            # continue and can still be synchronized in this run.
            summary.append(
                f"群读取失败：{contract_text(chat, 80)}；保留旧游标（{type(exc).__name__}）"
            )
    unique = {item["candidateKey"]: item for item in candidates}
    ordered = sorted(unique.values(), key=lambda item: (int(item["sentAtTs"]), item["candidateKey"]))
    return _merge_duplicate_notices(ordered), next_cursors, summary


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


def pair_with_wechat_cloud(pairing_code: str, name: str) -> tuple[str, str]:
    if not PAIRING_CODE.fullmatch(pairing_code):
        raise BridgeError("WeChat Cloud 配对码格式无效。")
    if (not isinstance(name, str) or not name.strip() or len(name.strip()) > 80
            or any(ord(char) < 32 or ord(char) == 127 for char in name)):
        raise BridgeError("设备名称必须为 1 至 80 个可打印字符。")

    payload = {"pairingCode": pairing_code, "deviceName": name.strip()}
    request = urllib.request.Request(
        WECHAT_CLOUD_SITE + "/v1/devices/pair",
        data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
        method="POST",
        headers={
            "Content-Type": "application/json",
            "Accept": "application/json",
            "User-Agent": "WeChat-Cloud-Windows-Bridge/1.0",
        },
    )
    opener = urllib.request.build_opener(NoRedirect())
    try:
        with opener.open(request, timeout=15) as response:
            if response.status != 201 or "application/json" not in response.headers.get("Content-Type", ""):
                raise BridgeError("WeChat Cloud 配对接口返回格式无效。")
            value = json.loads(response.read(16000))
    except urllib.error.HTTPError as exc:
        status = exc.code
        exc.close()
        if status in (401, 409):
            raise BridgeError("WeChat Cloud 配对失败：配对码无效、已过期或已使用。") from None
        raise BridgeError(f"WeChat Cloud 配对接口返回 HTTP {status}。") from None
    except urllib.error.URLError as exc:
        reason = exc.reason
        raise BridgeError(f"WeChat Cloud 连接失败（{type(reason).__name__}）。") from None
    except (OSError, ValueError):
        raise BridgeError("WeChat Cloud 配对请求失败或回执不是有效 JSON。") from None

    if not isinstance(value, dict):
        raise BridgeError("WeChat Cloud 配对回执格式无效；本机未保存设备凭据。")
    device = value.get("device")
    device_id = device.get("id") if isinstance(device, dict) else None
    token = value.get("deviceToken")
    if (value.get("ok") is not True or not isinstance(device_id, str) or not ID.fullmatch(device_id)
            or not isinstance(token, str) or not TOKEN.fullmatch(token)):
        raise BridgeError("WeChat Cloud 配对回执格式无效；本机未保存设备凭据。")
    return device_id, token


def cloud_setup() -> None:
    if CONFIG.exists():
        raise BridgeError("已存在本地桥接配置。请运行 migrate-cloud 迁移现有设备，不要覆盖本地凭据。")
    chats = choose_chats()
    ticktick_token = getpass.getpass("滴答清单 MCP Personal Access Token（输入不显示）：").strip()
    if len(ticktick_token) < 20 or len(ticktick_token) > 4096 or any(c.isspace() for c in ticktick_token):
        raise BridgeError("滴答 MCP 令牌格式无效")

    device_name = input("设备名称 [Windows PC]：").strip() or "Windows PC"
    pairing_code = getpass.getpass("WeChat Cloud 一次性配对码（输入不显示）：").strip()
    device_id, token = pair_with_wechat_cloud(pairing_code, device_name)
    save_json(CONFIG, {
        "schema": "xiaoxu-wechat-bridge-v1", "site": WECHAT_CLOUD_SITE, "deviceId": device_id,
        "chats": chats, "tokenDpapi": sealed(token.encode("utf-8")),
        "hmacDpapi": sealed(secrets.token_bytes(32)),
        "ticktickTokenDpapi": sealed(ticktick_token.encode("utf-8")),
    })
    import managed_sync
    save_json(managed_sync.CONTROL, {"active": False})
    print(f"WeChat Cloud 设备配对完成：已选择 {len(chats)} 个群。云端管理默认暂停；设备凭据和滴答令牌均由 Windows DPAPI 保护，尚未读取或同步消息。")


def migrate_cloud() -> None:
    config = load_config()
    if config["site"] == WECHAT_CLOUD_SITE:
        raise BridgeError("当前设备已经连接 WeChat Cloud。")
    device_name = input("新云端设备名称 [Windows PC]：").strip() or "Windows PC"
    pairing_code = getpass.getpass("WeChat Cloud 一次性配对码（输入不显示）：").strip()
    device_id, token = pair_with_wechat_cloud(pairing_code, device_name)
    save_json(CONFIG, {
        **config,
        "site": WECHAT_CLOUD_SITE,
        "deviceId": device_id,
        "tokenDpapi": sealed(token.encode("utf-8")),
    })
    import managed_sync
    save_json(managed_sync.CONTROL, {"active": False})
    print("本机控制通道已切换到独立 WeChat Cloud；群白名单、HMAC 密钥、滴答令牌和读取游标均保留。")
    print("云端管理已默认暂停；检查策略后运行 manage-enable 才会恢复远程管理。")
    print("原校序云端设备不会自动撤销；确认新云端正常后，可在原管理端单独撤销旧设备。")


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


def read_review_queue() -> dict:
    try:
        document = json.loads(REVIEW_QUEUE.read_text(encoding="utf-8"))
        entries = json.loads(opened(document["sealed"]).decode("utf-8"))
        if not isinstance(entries, dict) or any(
            not isinstance(entry, dict)
            or not isinstance(entry.get("record"), dict)
            or entry["record"].get("candidateKey") != key
            or not isinstance(entry.get("reason"), str)
            for key, entry in entries.items()
        ):
            raise ValueError("invalid review queue")
        return entries
    except FileNotFoundError:
        return {}
    except (ValueError, TypeError, KeyError, OSError, BridgeError):
        raise BridgeError("本机待核对队列无法读取；请先检查队列文件。") from None


def save_review_queue(entries: dict) -> None:
    raw = json.dumps(entries, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    save_json(REVIEW_QUEUE, {"sealed": sealed(raw)})


def resolve_review_item(key: str) -> None:
    if not re.fullmatch(r"[A-Za-z0-9_-]{8,43}", key):
        raise BridgeError("请使用 review 显示的待核对编号。")
    pending = read_review_queue()
    matches = [candidate for candidate in pending if candidate.startswith(key)]
    if len(matches) != 1:
        raise BridgeError("待核对编号不存在或不唯一。")
    del pending[matches[0]]
    save_review_queue(pending)


def sync_to_ticktick(config: dict, records: list[dict], next_state: dict, *,
                     active_chat_keys=None, retry_review=False, capture_attachment_targets=False) -> dict:
    pending = read_review_queue() if active_chat_keys is not None else {}
    if retry_review:
        batch = {key: item["record"] for key, item in pending.items()
                 if item["record"].get("chatKey") in active_chat_keys}
        batch.update((record["candidateKey"], record) for record in records)
        records = sorted(batch.values(), key=lambda record: int(record.get("sentAtTs") or 0))
    if not records:
        result = {"created": 0, "updated": 0, "duplicates": 0, "total": 0}
        save_json(STATE, next_state)
        print("本轮没有新的微信任务候选；已更新本机读取游标，未连接滴答清单。")
        return result
    from ticktick_mcp import sync_records, TickTickError
    token = ticktick_token(config)
    try:
        if active_chat_keys is None:
            result = sync_records(token, records)
        else:
            result = sync_records(token, records, defer_ambiguous=True,
                                  **({"capture_attachment_targets": True} if capture_attachment_targets else {}))
    except TickTickError as exc:
        raise BridgeError(str(exc)) from None
    if active_chat_keys is not None:
        reviewed = {record["candidateKey"]: record for record in records}
        remaining = {key: item for key, item in pending.items() if key not in reviewed}
        remaining.update((key, {"record": reviewed[key], "reason": reason})
                         for key, reason in result.get("deferred", {}).items())
        if remaining != pending:
            # Save unresolved tasks before advancing the cursors, so failures can be retried.
            save_review_queue(remaining)
        if remaining:
            print(f"本机待核对 {len(remaining)} 条；运行 review 查看。")
    # Only counts are reported to the Academic OS control API.
    save_json(STATE, next_state)
    print("滴答清单同步完成：新建 {created} 条，更新/补充 {updated} 条，已存在/重复 {duplicates} 条，共处理 {total} 条。".format(created=result.get("created", 0), updated=result.get("updated", 0), duplicates=result.get("duplicates", 0), total=result.get("total", 0)))
    return result


def audit_to_ticktick(config: dict, records: list[dict]) -> dict:
    """Compare local candidates with remote TickTick tasks without writing or checkpointing."""
    if not records:
        print("本轮没有微信任务候选；无需查询滴答清单。未推进读取游标。")
        return {"existing": 0, "unmatched": 0, "review": 0, "total": 0, "items": []}
    from ticktick_mcp import audit_records, TickTickError
    try:
        result = audit_records(ticktick_token(config), records)
    except TickTickError as exc:
        raise BridgeError(str(exc)) from None
    print(
        "滴答清单远端只读查重：已存在 {existing} 条，未匹配 {unmatched} 条，"
        "需人工核对 {review} 条；发现历史同源副本 {duplicateCopies} 条，共 {total} 条。".format(**result)
    )
    state_labels = {"active": "进行中", "completed": "已完成", "abandoned": "已放弃"}
    for item in result["items"]:
        title = contract_text(redact_message(str(item.get("title") or "（无标题）")), 120)
        if item["status"] == "existing":
            existing_title = contract_text(
                redact_message(str(item.get("existingTitle") or "（无标题）")), 120
            )
            project = item.get("projectName") or "项目未知"
            state = state_labels.get(item.get("taskState"), "状态未知")
            print(f"· [已存在] {title} → {existing_title}（{project} / {state}）")
            if item.get("duplicateCopies"):
                copies = item.get("copies") if isinstance(item.get("copies"), list) else []
                labels = "、".join(
                    f"{copy.get('projectName', '项目未知')}#{str(copy.get('taskId') or '')[-6:]}"
                    for copy in copies
                )
                print(
                    f"  └ [历史副本 {item['duplicateCopies']} 条，未修改] {labels}"
                )
        elif item["status"] == "unmatched":
            print(f"· [未匹配，暂不创建] {title}")
        else:
            reason = contract_text(str(item.get("reason") or "匹配结果不明确"), 160)
            print(f"· [需人工核对，禁止写入] {title}：{reason}")
    print("本次只读取滴答清单并执行查重；未创建、更新或删除任务，也未推进微信读取游标。")
    return result


def preview_lines(records: list[dict], limit: int = 10) -> list[str]:
    """Return a bounded, privacy-filtered local preview shared by both run modes."""
    action_labels = {"create": "待远端查重", "reschedule": "延期/改期", "cancel": "取消", "correct": "更正"}
    kind_labels = {"homework": "作业", "exam": "考试", "signup": "报名", "activity": "活动"}
    lines = []
    for item in records[:limit]:
        deadline = item.get("deadline")
        if not isinstance(deadline, dict):
            deadline = {}
        if deadline.get("precision") == "date":
            deadline_label = str(deadline.get("date") or "")
        elif deadline.get("precision") == "ambiguous":
            deadline_label = "日期待确认：" + str(deadline.get("expression") or "时间范围不明确")
        else:
            deadline_label = "日期未识别"
        action_label = action_labels.get(item.get("action") or "create", "新任务")
        fields = []
        chat = contract_text(redact_message(str(item.get("chatLabel") or "")), 80)
        sender = contract_text(redact_message(str(item.get("senderName") or "")), 80)
        sent_at = contract_text(str(item.get("sentAt") or ""), 32)
        kind = kind_labels.get(item.get("kind") or "", "")
        if chat:
            fields.append("群 " + chat)
        if sender:
            fields.append("发言人 " + sender)
        if sent_at:
            fields.append("发送 " + sent_at)
        if kind:
            fields.append("类型 " + kind)
        title = contract_text(redact_message(str(item.get("title") or "")), 120) or "（无标题）"
        prefix = " / ".join(fields)
        lines.append("· " + ((prefix + "：") if prefix else "") +
                     title + " [" + deadline_label + "] [" + action_label + "]")

        resources = []
        attachments = item.get("attachments") if isinstance(item.get("attachments"), list) else []
        names = [
            contract_text(redact_message(str(entry.get("name") or "")), 60)
            for entry in attachments[:3] if isinstance(entry, dict) and entry.get("name")
        ]
        if names:
            suffix = f" 等 {len(attachments)} 个" if len(attachments) > len(names) else ""
            resources.append("附件：" + "、".join(names) + suffix)
        cards = item.get("linkCards") if isinstance(item.get("linkCards"), list) else []
        card_titles = [
            contract_text(redact_message(str(card.get("title") or "")), 60) or "未命名链接"
            for card in cards[:3] if isinstance(card, dict)
        ]
        if card_titles:
            suffix = f" 等 {len(cards)} 个" if len(cards) > len(card_titles) else ""
            resources.append("链接卡片：" + "、".join(card_titles) + suffix)
        else:
            links = item.get("links") if isinstance(item.get("links"), list) else []
            if links:
                resources.append(f"安全链接：{len(links)} 条")
        if resources:
            lines.append("  " + "；".join(resources))
    if len(records) > limit:
        lines.append(f"… 其余 {len(records) - limit} 条候选未显示")
    return lines


def print_preview(records: list[dict]) -> None:
    """Print the same safe candidate details in managed and standalone preview."""
    print(f"规则筛选得到 {len(records)} 条微信任务候选；未调用 GPT 或其他 AI。")
    for line in preview_lines(records):
        print(line)
    print("仅在本机预览，没有创建滴答任务或推进游标。")


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="Windows 本地微信读取器 → 滴答清单 MCP；WeChat Cloud 仅负责独立设备控制")
    parser.add_argument("command", choices=("setup", "cloud-setup", "migrate-cloud", "preview", "audit", "review", "review-resolve", "sync", "status", "verify", "ticktick-token",
                                            "manage-enable", "manage-disable", "manage-groups", "scheduled"))
    parser.add_argument("review_key", nargs="?")
    args = parser.parse_args(argv)
    if bool(args.review_key) != (args.command == "review-resolve"):
        parser.error("只有 review-resolve 需要指定待核对编号")
    if args.command == "setup":
        setup()
        return 0
    if args.command == "cloud-setup":
        cloud_setup()
        return 0
    if args.command == "migrate-cloud":
        migrate_cloud()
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
    if args.command == "review":
        pending = read_review_queue()
        print(f"本机待核对 {len(pending)} 条。")
        for key, item in pending.items():
            record = item["record"]
            title = redact_message(str(record.get("title") or "无标题"), 120)
            sent_at = contract_text(str(record.get("sentAt") or ""), 30)
            print(f"· [{key[:12]}] {sent_at} {title}：{item['reason']}")
        if pending:
            print("核对后可运行 review-resolve 编号，标记本机记录已处理。")
        return 0
    if args.command == "review-resolve":
        from managed_sync import managed_lock
        with managed_lock():
            resolve_review_item(args.review_key)
        print("已标记该本机待核对记录为已处理。")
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
        # Defense in depth: scheduled-run.ps1 applies the same Beijing window
        # before launching this command; direct CLI calls must not bypass it.
        now = datetime.now(CHINA)
        if not 420 <= now.hour * 60 + now.minute <= 1380:
            return 0
    with managed_sync.managed_lock():
        cursors = read_state()
        records, next_state, notes = extract_groups(config, secret, cursors)
        for note in notes:
            print(note)
        if args.command == "preview":
            print_preview(records)
            return 0
        if args.command == "audit":
            audit_to_ticktick(config, records)
            return 0
        print(f"规则筛选得到 {len(records)} 条微信任务候选；未调用 GPT 或其他 AI。")
        active_keys = {fingerprint(secret, "chat", name) for name in config["chats"]}
        sync_to_ticktick(config, records, next_state, active_chat_keys=active_keys,
                         retry_review=args.command == "sync")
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
    sys.modules.setdefault("collector", sys.modules[__name__])
    try:
        raise SystemExit(main())
    except BridgeError as exc:
        # Never print message bodies, tokens, internal account directories.
        print("校序微信同步：" + str(exc), file=sys.stderr)
        raise SystemExit(1)