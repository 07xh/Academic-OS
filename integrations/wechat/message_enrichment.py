"""微信 App 消息卡片与文件元数据解析。

只解析本机已读取的消息 XML 和精确文件名，不下载附件、不打开链接、
不执行文件，也不把本机绝对路径发送到云端。
"""
from __future__ import annotations

from datetime import datetime
from pathlib import Path
from stat import S_ISREG
import re
import xml.etree.ElementTree as ET

MAX_XML_CHARS = 20000
MAX_FILE_NAME_CHARS = 255
UNSAFE_XML = re.compile(r"<!DOCTYPE|<!ENTITY", re.I)
CONTROL_CHARS = re.compile(r"[\x00-\x1f\x7f]")
MEDIA_MARKUP = re.compile(r"(?:<|&lt;)\s*/?(?:msg|img|videomsg|voicemsg|emoji|appmsg)\b|\baeskey\s*=", re.I)
MEDIA_TYPES = {"3": "图片", "34": "语音", "43": "视频", "47": "表情", "49": "卡片"}


def redact_media_markup(text: str) -> str:
    """Discard the raw media fragment before including a message in task content."""
    match = MEDIA_MARKUP.search(text)
    if not match:
        return text
    prefix = text[:match.start()].rstrip()
    # Older formatters placed a reply author and raw media on the same line.
    prefix = re.sub(r"\s*↳\s*回复[^\r\n]*$", "", prefix).rstrip()
    return (prefix + " " if prefix else "") + "[引用媒体]"



def _clean(value: object, limit: int = 240) -> str:
    text = CONTROL_CHARS.sub(" ", str(value or ""))
    return re.sub(r"\s+", " ", text).strip()[:limit]


def _xml_root(content: str):
    if not isinstance(content, str) or not content or len(content) > MAX_XML_CHARS:
        return None
    if UNSAFE_XML.search(content):
        return None
    try:
        return ET.fromstring(content)
    except ET.ParseError:
        return None


def _is_reparse_point(path: Path) -> bool:
    try:
        if path.is_symlink():
            return True
        is_junction = getattr(path, "is_junction", None)
        return bool(is_junction and is_junction())
    except OSError:
        return True


def _exact_local_file(db_storage_dir: str, sent_ts: int, filename: str, *,
                      expected_size: int | None = None) -> Path | None:
    """只在发送月和次月查找文件名精确匹配且大小相符的唯一文件。"""
    if not db_storage_dir or not filename or len(filename) > MAX_FILE_NAME_CHARS:
        return None
    if (
        filename in (".", "..")
        or "/" in filename
        or "\\" in filename
        or ":" in filename
        or CONTROL_CHARS.search(filename)
    ):
        return None
    try:
        db_storage = Path(db_storage_dir).expanduser()
        account_root = db_storage.parent
        if _is_reparse_point(db_storage) or _is_reparse_point(account_root):
            return None
        sent_date = datetime.fromtimestamp(int(sent_ts))
        year, month = sent_date.year, sent_date.month
        next_month = f"{year + 1:04d}-01" if month == 12 else f"{year:04d}-{month + 1:02d}"
        matches = set()
        for month_name in (sent_date.strftime("%Y-%m"), next_month):
            base_path = account_root / "msg" / "file" / month_name
            if any(
                _is_reparse_point(part)
                for part in (account_root / "msg", account_root / "msg" / "file", base_path)
            ):
                continue
            candidate_path = base_path / filename
            if _is_reparse_point(candidate_path):
                continue
            try:
                base = base_path.resolve(strict=True)
                candidate = candidate_path.resolve(strict=True)
                if candidate.parent != base:
                    continue
                info = candidate.stat()
            except FileNotFoundError:
                continue
            if not S_ISREG(info.st_mode) or (expected_size is not None and info.st_size != expected_size):
                continue
            matches.add(candidate)
        return matches.pop() if len(matches) == 1 else None
    except (OSError, ValueError, TypeError):
        return None


def parse_app_message(
    content: str,
    local_type: int,
    sent_ts: int,
    db_storage_dir: str = "",
    link_extractor=None,
) -> dict | None:
    """解析微信网页/文件/小程序卡片及引用回复(type 57)。"""
    try:
        numeric_type = int(local_type)
    except (TypeError, ValueError):
        return None
    if numeric_type & 0xFFFFFFFF != 49:
        return None

    root = _xml_root(content)
    if root is None:
        return None
    appmsg = root.find(".//appmsg")
    if appmsg is None:
        return None
    try:
        fallback_type = numeric_type >> 32
        app_type = int((appmsg.findtext("type") or "").strip() or fallback_type)
    except (TypeError, ValueError):
        return None

    title = _clean(appmsg.findtext("title"), MAX_FILE_NAME_CHARS)
    description = _clean(appmsg.findtext("des"), 500)
    attach = appmsg.find("appattach")
    file_ext = _clean(attach.findtext("fileext") if attach is not None else "", 16)
    raw_size = _clean(attach.findtext("totallen") if attach is not None else "", 24)
    try:
        size_bytes = int(raw_size) if raw_size else None
        # WeChat may report totallen=0 when the attachment size is unknown.
        # Do not let that placeholder reject an otherwise exact local file.
        if size_bytes is not None and not 0 < size_bytes <= 2**53:
            size_bytes = None
    except ValueError:
        size_bytes = None

    if app_type == 57:
        reference = appmsg.find(".//refermsg")
        raw_quote = (reference.findtext("content") or "") if reference is not None else ""
        quoted_type = (reference.findtext("type") or "").strip() if reference is not None else ""
        quoted_media = MEDIA_TYPES.get(quoted_type)
        if not quoted_media and (quoted_type not in ("", "1") or MEDIA_MARKUP.search(raw_quote)):
            quoted_media = "媒体"
        quoted_text = "" if quoted_media else _clean(raw_quote, 160)
        quoted_sender = _clean(
            reference.findtext("displayname") if reference is not None else "", 80
        ) if not quoted_media else ""
        raw_server_id = (reference.findtext("svrid") or "").strip() if reference is not None else ""
        server_id = int(raw_server_id) if re.fullmatch(r"[0-9]{1,19}", raw_server_id) else 0
        raw_quoted_ts = (reference.findtext("createtime") or "").strip() if reference is not None else ""
        quoted_ts = int(raw_quoted_ts) if re.fullmatch(r"[0-9]{1,10}", raw_quoted_ts) else None
        reference_title = _clean(appmsg.findtext("title"), 1200)
        if not reference_title and not quoted_text and not quoted_media:
            return None
        return {
            "kind": "text",
            "title": reference_title,
            "quotedText": quoted_text,
            "quotedSentTs": quoted_ts,
            "quotedSenderName": quoted_sender,
            **({"quotedMedia": quoted_media} if quoted_media else {}),
            **({"quotedServerId": server_id} if 0 < server_id < 2**63 else {}),
        }

    if app_type == 6:
        filename = appmsg.findtext("title") or ""
        if not filename.strip() or len(filename) > MAX_FILE_NAME_CHARS or CONTROL_CHARS.search(filename):
            return None
        if not file_ext:
            file_ext = Path(filename).suffix.lstrip(".").lower()
        if not re.fullmatch(r"[A-Za-z0-9]{1,12}", file_ext or ""):
            file_ext = ""
        card = {
            "kind": "file",
            "name": filename,
            "extension": file_ext.lower(),
            "sizeBytes": size_bytes,
            "localAvailable": False,
        }
        return enrich_local_attachment(card, db_storage_dir, sent_ts) if db_storage_dir else card

    if app_type in (5, 33, 36, 44):
        raw_url = _clean(appmsg.findtext("url"), 2048)
        safe_url = ""
        if raw_url and callable(link_extractor):
            links = link_extractor(raw_url)
            if links:
                safe_url = links[0]
        return {
            "kind": "mini_program" if app_type in (33, 36, 44) else "link",
            "title": title,
            "description": description,
            "url": safe_url,
        }
    return None

def resolve_exact_local_file(db_dir: str, sent_ts: int, filename: str, *,
                             expected_size: int | None = None) -> Path | None:
    """Resolve a unique local attachment without downloading the file."""
    return _exact_local_file(db_dir, sent_ts, filename, expected_size=expected_size)


def enrich_local_attachment(attachment: dict, db_dir: str, sent_ts: int, *, preview=None) -> dict:
    """Fill local-only availability and optional preview without exporting the path."""
    result = dict(attachment)
    local_file = resolve_exact_local_file(db_dir, sent_ts, result["name"], expected_size=result.get("sizeBytes"))
    result["localAvailable"] = local_file is not None
    if local_file is not None and result.get("sizeBytes") is None:
        try:
            result["sizeBytes"] = local_file.stat().st_size
        except OSError:
            pass
    if preview is not None:
        result["textStatus"] = "local_missing"
        if local_file is not None:
            try:
                extracted = preview(local_file, result.get("extension", ""))
            except (OSError, ValueError, RuntimeError):
                # An optional preview cannot replace or abort the file card.
                result["textStatus"] = "read_error"
            else:
                result["textStatus"] = extracted["status"]
                if extracted.get("text"):
                    result["textPreview"] = extracted["text"]
    return result
