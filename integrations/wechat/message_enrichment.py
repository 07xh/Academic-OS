"""微信 App 消息卡片与文件元数据解析。

只解析本机已读取的消息 XML 和精确文件名，不下载附件、不打开链接、
不执行文件，也不把本机绝对路径发送到云端。
"""
from __future__ import annotations

from datetime import datetime
from pathlib import Path
import re
import xml.etree.ElementTree as ET

MAX_XML_CHARS = 20000
MAX_FILE_NAME_CHARS = 255
UNSAFE_XML = re.compile(r"<!DOCTYPE|<!ENTITY", re.I)
CONTROL_CHARS = re.compile(r"[\x00-\x1f\x7f]")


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


def _exact_local_file(db_storage_dir: str, sent_ts: int, filename: str) -> Path | None:
    """只按 YYYY-MM/精确文件名定位，不模糊匹配其他文件。"""
    if not db_storage_dir or not filename or len(filename) > MAX_FILE_NAME_CHARS:
        return None
    if filename in (".", "..") or "/" in filename or "\\" in filename:
        return None
    try:
        sent_date = datetime.fromtimestamp(int(sent_ts))
        year, month = sent_date.year, sent_date.month
        next_month = f"{year + 1:04d}-01" if month == 12 else f"{year:04d}-{month + 1:02d}"
        for month_name in (sent_date.strftime("%Y-%m"), next_month):
            base = (Path(db_storage_dir).parent / "msg" / "file" / month_name).resolve()
            try:
                candidate = (base / filename).resolve(strict=True)
            except FileNotFoundError:
                continue
            if candidate.parent == base and candidate.is_file():
                return candidate
        return None
    except (OSError, ValueError, TypeError):
        return None

def _strip_quoted_sender_prefix(value: object) -> str:
    return re.sub(
        r"^\s*(?:wxid_[A-Za-z0-9_-]+|gh_[A-Za-z0-9_-]+)\s*:\s*(?:\r?\n)?",
        "",
        str(value or ""),
        count=1,
        flags=re.I,
    ).strip()


def _nested_reference_text(content: str, link_extractor=None, depth: int = 0) -> str:
    """Convert nested type-49 XML to bounded human text; never return raw XML."""
    if depth >= 3:
        return ""
    root = _xml_root(_strip_quoted_sender_prefix(content))
    if root is None:
        return ""
    appmsg = root.find(".//appmsg")
    if appmsg is None:
        return ""
    try:
        app_type = int((appmsg.findtext("type") or "0").strip() or "0")
    except (TypeError, ValueError):
        return ""
    title = _clean(appmsg.findtext("title"), 1200)
    description = _clean(appmsg.findtext("des"), 300)
    if app_type == 57:
        nested = _quoted_reference_text(appmsg.find(".//refermsg"), link_extractor, depth + 1)
        return _clean("；".join(x for x in (title, nested) if x), 1200)
    if app_type in (5, 33, 36, 44):
        raw_url = _clean(appmsg.findtext("url"), 2048)
        safe_url = ""
        if raw_url and callable(link_extractor):
            links = link_extractor(raw_url)
            if links:
                safe_url = links[0]
        return _clean("；".join(x for x in (title, description, safe_url) if x), 1200)
    return title or description


def _quoted_reference_text(reference, link_extractor=None, depth: int = 0) -> str:
    if reference is None or depth >= 3:
        return ""
    raw = _strip_quoted_sender_prefix(reference.findtext("content") or "")
    if _clean(reference.findtext("type"), 8) == "49" or raw.lstrip().startswith(("<msg", "<?xml")):
        return _nested_reference_text(raw, link_extractor, depth + 1)
    return _clean(raw, 1200)


def _quoted_reference_timestamp(reference) -> int:
    if reference is None:
        return 0
    try:
        value = int(_clean(reference.findtext("createtime"), 24))
    except (TypeError, ValueError):
        return 0
    return value if 0 < value <= 2**53 else 0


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
        if size_bytes is not None and not 0 <= size_bytes <= 2**53:
            size_bytes = None
    except ValueError:
        size_bytes = None

    if app_type == 57:
        reference = appmsg.find(".//refermsg")
        quoted_text = _quoted_reference_text(reference, link_extractor)
        quoted_sender = _clean(
            reference.findtext("displayname") if reference is not None else "", 80
        )
        quoted_sent_ts = _quoted_reference_timestamp(reference)
        reference_title = _clean(appmsg.findtext("title"), 1200)
        if not reference_title and not quoted_text:
            return None
        return {
            "kind": "text",
            "title": reference_title,
            "quotedText": quoted_text,
            "quotedSenderName": quoted_sender,
            "quotedSentTs": quoted_sent_ts,
        }

    if app_type == 6:
        if not title:
            return None
        local_file = _exact_local_file(db_storage_dir, sent_ts, title)
        if not file_ext:
            file_ext = Path(title).suffix.lstrip(".").lower()
        if not re.fullmatch(r"[A-Za-z0-9]{1,12}", file_ext or ""):
            file_ext = ""
        if size_bytes is None and local_file is not None:
            try:
                size_bytes = local_file.stat().st_size
            except OSError:
                size_bytes = None
        return {
            "kind": "file",
            "name": title,
            "extension": file_ext.lower(),
            "sizeBytes": size_bytes,
            "localAvailable": local_file is not None,
        }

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

def resolve_exact_local_file(db_dir: str, sent_ts: int, filename: str) -> Path | None:
    """Expose the same exact-path resolver for local-only text extraction."""
    return _exact_local_file(db_dir, sent_ts, filename)
