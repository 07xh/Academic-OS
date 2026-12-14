"""微信 App 消息卡片与文件元数据解析。

只解析本机已读取的消息 XML 和精确文件名，不下载附件、不打开链接、
不执行文件，也不把本机绝对路径发送到云端。
"""
from __future__ import annotations

from datetime import datetime
from pathlib import Path
import re
import hashlib
import os
import stat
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


def _valid_relay_filename(name: str) -> bool:
    return bool(isinstance(name,str) and 0<len(name)<=MAX_FILE_NAME_CHARS
                and not CONTROL_CHARS.search(name) and not any(c in name for c in '<>:"/\\|?*')
                and name.lower().endswith(".pdf"))


def resolve_relay_pdf(db_dir: str, sent_ts: int, filename: str, md5: str, max_size: int) -> Path | None:
    """Check only two exact download paths for the matching message checksum."""
    if not _valid_relay_filename(filename) or not re.fullmatch(r"[a-f0-9]{32}",md5):
        return None
    try:
        db = Path(db_dir)
        if db.name.casefold()!="db_storage":
            return None
        account = db.parent.resolve(strict=True)
        sent = datetime.fromtimestamp(int(sent_ts))
        next_month = f"{sent.year+1:04d}-01" if sent.month==12 else f"{sent.year:04d}-{sent.month+1:02d}"
    except (OSError,ValueError,TypeError,OverflowError):
        return None

    def linked(info):
        return stat.S_ISLNK(info.st_mode) or bool(getattr(info,"st_file_attributes",0)&0x400)

    def identity(info):
        return (info.st_dev,info.st_ino,info.st_size,info.st_mtime_ns)

    for month in (sent.strftime("%Y-%m"),next_month):
        path=account
        try:
            for sub in ("msg","file",month):
                path=path/sub
                info=path.lstat()
                if linked(info) or not stat.S_ISDIR(info.st_mode):
                    break
            else:
                path=path/filename
                before=path.lstat()
                if (linked(before) or not stat.S_ISREG(before.st_mode) or before.st_nlink!=1
                        or not 5<=before.st_size<=max_size or path.resolve(strict=True)!=path):
                    continue
                with path.open("rb") as source:
                    if identity(os.fstat(source.fileno()))!=identity(before):
                        continue
                    data=source.read(max_size+1)
                    if identity(os.fstat(source.fileno()))!=identity(before):
                        continue
                if (identity(path.lstat())==identity(before) and len(data)==before.st_size
                        and data.startswith(b"%PDF-") and hashlib.md5(data,usedforsecurity=False).hexdigest()==md5):
                    return path
        except (OSError,ValueError):
            continue
    return None


def parse_app_message(
    content: str,
    local_type: int,
    sent_ts: int,
    db_storage_dir: str = "",
    link_extractor=None,
    *, relay_metadata=False,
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

    original_title = appmsg.findtext("title") or ""
    title = _clean(original_title, MAX_FILE_NAME_CHARS)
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
        relay_md5 = ""
        if relay_metadata and file_ext.lower() == "pdf":
            candidates = [
                (attach.findtext("filemd5") if attach is not None else "") or "",
                appmsg.findtext("md5") or "",
            ]
            candidates = {v.strip().lower() for v in candidates if v.strip()}
            if len(candidates) == 1:
                relay_md5 = next(iter(candidates))
                if not re.fullmatch(r"[a-f0-9]{32}", relay_md5):
                    relay_md5 = ""
        return {
            **({"_relayMd5": relay_md5, "_relayFilename": original_title}
               if relay_md5 and _valid_relay_filename(original_title) else {}),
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