"""本机附件文本提取。只读文件，不解压到磁盘、不执行宏或嵌入对象。"""
from __future__ import annotations

from contextlib import contextmanager
from io import BytesIO
from itertools import islice
from pathlib import Path, PurePosixPath
from zipfile import BadZipFile, ZipFile
import lzma
import re
import xml.etree.ElementTree as ET
import zlib

MAX_FILE_BYTES = 20 * 1024 * 1024
MAX_ARCHIVE_BYTES = 50 * 1024 * 1024
MAX_ARCHIVE_ENTRIES = 2048
MAX_XML_BYTES = 5 * 1024 * 1024
MAX_TEXT_CHARS = 30000
MAX_PDF_PAGES = 10
MAX_PPT_SLIDES = 30
MAX_XLSX_SHEETS = 5
MAX_XLSX_CELLS = 1500
CONTROL_CHARS = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")
UNSAFE_XML = re.compile(br"<!DOCTYPE|<!ENTITY", re.I)


class ArchivePolicyError(ValueError):
    """A stable, public status for a rejected archive."""


def _clean_preview(text: str) -> str:
    clean = CONTROL_CHARS.sub(" ", text)
    clean = re.sub(r"[ \t]+", " ", clean)
    return re.sub(r"\n{3,}", "\n\n", clean).strip()


def _result(status: str, text: str = "") -> dict:
    clean = _clean_preview(text or "")[:MAX_TEXT_CHARS]
    return {"status": status if clean else ("no_text" if status == "ok" else status),
            "text": clean, "charCount": len(clean)}


def _parse_xml(data: bytes):
    if not data or len(data) > MAX_XML_BYTES or UNSAFE_XML.search(data.replace(b"\x00", b"")):
        return None
    try:
        return ET.fromstring(data)
    except (ET.ParseError, LookupError, ValueError):
        return None


def _local_name(tag: str) -> str:
    return tag.rsplit("}", 1)[-1]


def _paragraphs(root):
    for paragraph in root.iter():
        if _local_name(paragraph.tag) != "p":
            continue
        # Nested paragraphs (for example, Word text boxes) get their own
        # turn in the outer traversal; don't count them in the parent.
        stack = list(reversed(paragraph))
        pieces = []
        while stack:
            node = stack.pop()
            name = _local_name(node.tag)
            if name == "p":
                continue
            if name == "t" and node.text:
                pieces.append(node.text)
            stack.extend(reversed(node))
        value = "".join(pieces).strip()
        if value:
            yield value


@contextmanager
def _zip_open(path: Path):
    with ZipFile(path, "r") as archive:
        infos = archive.infolist()
        if len(infos) > MAX_ARCHIVE_ENTRIES:
            raise ArchivePolicyError("too_many_entries")
        total = 0
        for info in infos:
            name = PurePosixPath(info.filename)
            if name.is_absolute() or ".." in name.parts:
                raise ArchivePolicyError("unsafe_archive_path")
            total += max(0, int(info.file_size))
            if total > MAX_ARCHIVE_BYTES:
                raise ArchivePolicyError("archive_too_large")
        yield archive


def _zip_read(archive: ZipFile, name: str) -> bytes:
    try:
        info = archive.getinfo(name)
    except KeyError:
        return b""
    if info.file_size < 0 or info.file_size > MAX_XML_BYTES:
        raise ArchivePolicyError("xml_too_large")
    if info.flag_bits & 1:
        raise ArchivePolicyError("encrypted")
    with archive.open(info) as stream:
        data = stream.read(MAX_XML_BYTES + 1)
    if len(data) > MAX_XML_BYTES:
        raise ArchivePolicyError("xml_too_large")
    return data


def _extract_docx(archive: ZipFile) -> str:
    root = _parse_xml(_zip_read(archive, "word/document.xml"))
    if root is None:
        return ""
    return "\n".join(_paragraphs(root))


def _extract_pptx(archive: ZipFile) -> str:
    names = []
    for name in archive.namelist():
        match = re.fullmatch(r"ppt/slides/slide(\d+)\.xml", name)
        if match:
            names.append((int(match.group(1)), name))
    names.sort()
    slides = []
    for number, name in names[:MAX_PPT_SLIDES]:
        root = _parse_xml(_zip_read(archive, name))
        if root is None:
            continue
        text = "；".join(_paragraphs(root))
        if text:
            slides.append(f"第{number}页：" + text)
    return "\n".join(slides)


def _xlsx_rich_text(node) -> str:
    pieces = []
    for child in node:
        kind = _local_name(child.tag)
        if kind == "t":
            pieces.append(child.text or "")
        elif kind == "r":
            pieces.extend(text.text or "" for text in child if _local_name(text.tag) == "t")
    return _clean_preview("".join(pieces))


def _xlsx_value(cell, shared: list[str]) -> str:
    cell_type = cell.get("t")
    if cell_type == "inlineStr":
        inline = next((node for node in cell if _local_name(node.tag) == "is"), None)
        return _xlsx_rich_text(inline) if inline is not None else ""
    value_node = next((node for node in cell if _local_name(node.tag) == "v"), None)
    value = (value_node.text or "") if value_node is not None else ""
    if cell_type == "s":
        try:
            index = int(value)
        except ValueError:
            return ""
        return shared[index] if 0 <= index < len(shared) else ""
    return _clean_preview(value)


def _extract_xlsx(archive: ZipFile) -> str:
    root = _parse_xml(_zip_read(archive, "xl/sharedStrings.xml"))
    shared = [
        _xlsx_rich_text(item)[:MAX_TEXT_CHARS]
        for item in root.iter() if _local_name(item.tag) == "si"
    ] if root is not None else []

    sheet_names = []
    for name in archive.namelist():
        match = re.fullmatch(r"xl/worksheets/sheet(\d+)\.xml", name)
        if match:
            sheet_names.append((int(match.group(1)), name))

    output = []
    chars_left = MAX_TEXT_CHARS
    cells_left = MAX_XLSX_CELLS
    for sheet_no, name in sorted(sheet_names)[:MAX_XLSX_SHEETS]:
        if cells_left <= 0:
            break
        root = _parse_xml(_zip_read(archive, name))
        if root is None:
            continue
        first_in_sheet = True
        for row in root.iter():
            if _local_name(row.tag) != "row":
                continue
            first_in_row = True
            for cell in row:
                if _local_name(cell.tag) != "c":
                    continue
                cells_left -= 1
                value = _xlsx_value(cell, shared)
                if value:
                    if first_in_sheet:
                        separator = ("\n\n" if output else "") + f"工作表 {sheet_no}：\n"
                    else:
                        separator = "\n" if first_in_row else " | "
                    prefix = separator[:chars_left]
                    excerpt = value[:chars_left - len(prefix)]
                    output.extend((prefix, excerpt))
                    chars_left -= len(prefix) + len(excerpt)
                    first_in_sheet = first_in_row = False
                if chars_left <= 0 or cells_left <= 0:
                    return "".join(output)
    return "".join(output)


def _read_preview_bytes(path: Path) -> bytes:
    with path.open("rb") as stream:
        return stream.read(MAX_FILE_BYTES + 1)


def _extract_txt(path: Path) -> dict:
    raw = _read_preview_bytes(path)
    if len(raw) > MAX_FILE_BYTES:
        return _result("too_large")
    # UTF-16 needs its BOM to be identified before trying legacy Chinese
    # encodings; otherwise arbitrary GB18030 bytes may decode as mojibake.
    if raw.startswith((b"\xff\xfe", b"\xfe\xff")):
        encodings = ("utf-16", "utf-8-sig", "gb18030")
    else:
        encodings = ("utf-8-sig", "gb18030", "utf-16")
    for encoding in encodings:
        try:
            return _result("ok", raw.decode(encoding))
        except UnicodeDecodeError:
            continue
    return _result("decode_error")


def _extract_pdf(path: Path) -> dict:
    try:
        from pypdf import PdfReader
    except ImportError:
        return _result("dependency_missing")
    try:
        raw = _read_preview_bytes(path)
        if len(raw) > MAX_FILE_BYTES:
            return _result("too_large")
        with BytesIO(raw) as stream:
            reader = PdfReader(stream, strict=False)
            if reader.is_encrypted:
                try:
                    if not reader.decrypt(""):
                        return _result("encrypted")
                except Exception:
                    return _result("encrypted")
            pieces = []
            page_failed = False
            for page in islice(reader.pages, MAX_PDF_PAGES):
                try:
                    value = page.extract_text() or ""
                except Exception:
                    page_failed = True
                    continue
                if value.strip():
                    pieces.append(value)
            if page_failed and not pieces:
                return _result("read_error")
            return _result("ok", "\n".join(pieces))
    except Exception:
        return _result("read_error")


def extract_attachment_text(path: str | Path, extension: str) -> dict:
    """Return bounded local text. Never returns the input path or binary content."""
    try:
        file_path = Path(path)
        if not file_path.is_file():
            return _result("local_missing")
        size = file_path.stat().st_size
        if size < 0 or size > MAX_FILE_BYTES:
            return _result("too_large")
        ext = str(extension or file_path.suffix.lstrip(".")).lower().lstrip(".")
        if ext == "txt":
            return _extract_txt(file_path)
        if ext == "pdf":
            return _extract_pdf(file_path)
        if ext not in ("docx", "pptx", "xlsx"):
            return _result("unsupported")
        try:
            with _zip_open(file_path) as archive:
                if ext == "docx":
                    text = _extract_docx(archive)
                elif ext == "pptx":
                    text = _extract_pptx(archive)
                else:
                    text = _extract_xlsx(archive)
            return _result("ok", text)
        except ArchivePolicyError as exc:
            return _result(str(exc))
        except (BadZipFile, RuntimeError, ValueError, EOFError, zlib.error, lzma.LZMAError):
            return _result("invalid_archive")
    except OSError:
        return _result("read_error")
