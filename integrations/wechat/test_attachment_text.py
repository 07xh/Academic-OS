"""合成 Office/TXT/PDF 附件文本提取测试。"""
from pathlib import Path
from tempfile import TemporaryDirectory
from zipfile import ZipFile
from types import SimpleNamespace
from unittest.mock import patch
import sys
import unittest

from attachment_text import extract_attachment_text


class AttachmentTextTests(unittest.TestCase):
    def _zip(self, path, files):
        with ZipFile(path, "w") as archive:
            for name, value in files.items():
                archive.writestr(name, value)

    def test_docx_text_extraction(self):
        with TemporaryDirectory() as temp:
            path = Path(temp) / "sample.docx"
            xml = (
                '<w:document xmlns:w="urn:w"><w:body>'
                '<w:p><w:r><w:t>实验报告标题</w:t></w:r></w:p>'
                '<w:p><w:r><w:t>请在周五前提交</w:t></w:r></w:p>'
                '</w:body></w:document>'
            )
            self._zip(path, {"word/document.xml": xml})
            result = extract_attachment_text(path, "docx")
            self.assertEqual(result["status"], "ok")
            self.assertIn("实验报告标题", result["text"])
            self.assertIn("周五前提交", result["text"])

    def test_pptx_text_extraction(self):
        with TemporaryDirectory() as temp:
            path = Path(temp) / "sample.pptx"
            xml = (
                '<p:sld xmlns:p="urn:p" xmlns:a="urn:a"><p:sp><p:txBody>'
                '<a:p><a:r><a:t>第一张幻灯片</a:t></a:r></a:p>'
                '</p:txBody></p:sp></p:sld>'
            )
            self._zip(path, {"ppt/slides/slide1.xml": xml})
            result = extract_attachment_text(path, "pptx")
            self.assertEqual(result["status"], "ok")
            self.assertIn("第一张幻灯片", result["text"])

    def test_xlsx_text_extraction(self):
        with TemporaryDirectory() as temp:
            path = Path(temp) / "sample.xlsx"
            shared = (
                '<sst xmlns="urn:s"><si><t>课程名称</t></si>'
                '<si><t>电路实验</t></si></sst>'
            )
            sheet = (
                '<worksheet xmlns="urn:s"><sheetData>'
                '<row r="1"><c r="A1" t="s"><v>0</v></c>'
                '<c r="B1" t="s"><v>1</v></c></row>'
                '<row r="2"><c r="A2"><v>95</v></c></row>'
                '</sheetData></worksheet>'
            )
            self._zip(path, {
                "xl/sharedStrings.xml": shared,
                "xl/worksheets/sheet1.xml": sheet,
            })
            result = extract_attachment_text(path, "xlsx")
            self.assertEqual(result["status"], "ok")
            self.assertIn("课程名称", result["text"])
            self.assertIn("电路实验", result["text"])
            self.assertIn("95", result["text"])

    def test_txt_encoding_and_size_limit(self):
        with TemporaryDirectory() as temp:
            path = Path(temp) / "note.txt"
            path.write_bytes("实验报告".encode("gb18030"))
            result = extract_attachment_text(path, "txt")
            self.assertEqual(result["status"], "ok")
            self.assertIn("实验报告", result["text"])
            path.write_bytes("UTF-16附件文字".encode("utf-16"))
            utf16_result = extract_attachment_text(path, "txt")
            self.assertEqual(utf16_result["status"], "ok")
            self.assertIn("UTF-16附件文字", utf16_result["text"])
            path.write_bytes(b"x")
            with path.open("r+b") as stream:
                stream.truncate(21 * 1024 * 1024)
            self.assertEqual(extract_attachment_text(path, "txt")["status"], "too_large")

    def test_utf16_little_and_big_endian_bom_are_detected_exactly(self):
        text = "电气工程实验报告"
        payloads = (
            bytes.fromhex("fffe") + text.encode("utf-16-le"),
            bytes.fromhex("feff") + text.encode("utf-16-be"),
        )
        with TemporaryDirectory() as temp:
            path = Path(temp) / "utf16.txt"
            for payload in payloads:
                with self.subTest(bom=payload[:2]):
                    path.write_bytes(payload)
                    result = extract_attachment_text(path, "txt")
                    self.assertEqual(result["status"], "ok")
                    self.assertEqual(result["text"], text)

    def test_pdf_extraction_uses_pypdf_without_network_or_external_process(self):
        class FakePage:
            def extract_text(self):
                return "PDF实验报告文字"

        class FakeReader:
            def __init__(self, path, strict=False):
                self.is_encrypted = False
                self.pages = [FakePage()]

        with TemporaryDirectory() as temp:
            path = Path(temp) / "sample.pdf"
            path.write_bytes(b"%PDF synthetic fixture")
            fake_module = SimpleNamespace(PdfReader=FakeReader)
            with patch.dict(sys.modules, {"pypdf": fake_module}):
                result = extract_attachment_text(path, "pdf")
            self.assertEqual(result["status"], "ok")
            self.assertIn("PDF实验报告文字", result["text"])

    def test_unsafe_archive_and_unsupported_type_are_rejected(self):
        with TemporaryDirectory() as temp:
            path = Path(temp) / "unsafe.docx"
            self._zip(path, {"../outside.txt": "not safe"})
            self.assertEqual(extract_attachment_text(path, "docx")["status"], "unsafe_archive_path")
            self.assertEqual(extract_attachment_text(path, "exe")["status"], "unsupported")

    def test_archive_read_errors_return_stable_status_without_exception_details(self):
        with TemporaryDirectory() as temp:
            path = Path(temp) / "sample.docx"
            self._zip(path, {"word/document.xml": "<document/>"})
            for error in (RuntimeError("private error detail"),
                          NotImplementedError("private error detail"),
                          ValueError("private error detail")):
                with self.subTest(error=type(error).__name__), patch(
                    "attachment_text._zip_read", side_effect=error,
                ):
                    result = extract_attachment_text(path, "docx")
                    self.assertEqual(result, {"status": "invalid_archive", "text": "", "charCount": 0})

    def test_text_read_enforces_size_at_read_time(self):
        with TemporaryDirectory() as temp:
            path = Path(temp) / "sample.txt"
            path.write_bytes(b"small")
            with patch("attachment_text.MAX_FILE_BYTES", 4):
                from attachment_text import _extract_txt
                self.assertEqual(_extract_txt(path)["status"], "too_large")

    def test_disallowed_xml_declaration_is_rejected_in_utf16(self):
        with TemporaryDirectory() as temp:
            path = Path(temp) / "sample.docx"
            xml = '<!DOCTYPE document><document><p><t>sample</t></p></document>'
            self._zip(path, {"word/document.xml": xml.encode("utf-16")})
            self.assertEqual(extract_attachment_text(path, "docx")["status"], "no_text")

    def test_negative_shared_string_index_is_not_valid(self):
        with TemporaryDirectory() as temp:
            path = Path(temp) / "sample.xlsx"
            self._zip(path, {
                "xl/sharedStrings.xml": "<sst><si><t>unrelated value</t></si></sst>",
                "xl/worksheets/sheet1.xml": '<worksheet><sheetData><row><c t="s"><v>-1</v></c></row></sheetData></worksheet>',
            })
            self.assertEqual(extract_attachment_text(path, "xlsx")["status"], "no_text")


    def test_docx_textbox_paragraph_appears_once(self):
        with TemporaryDirectory() as temp:
            path = Path(temp) / "notice.docx"
            xml = (
                '<w:document xmlns:w="urn:w"><w:body><w:p>'
                '<w:r><w:t>实验通知</w:t><w:drawing><w:txbxContent>'
                '<w:p><w:r><w:t>周五提交</w:t></w:r></w:p>'
                '</w:txbxContent></w:drawing></w:r></w:p></w:body></w:document>'
            )
            self._zip(path, {"word/document.xml": xml})
            self.assertEqual(extract_attachment_text(path, "docx")["text"], "实验通知\n周五提交")

    def test_pdf_page_iterator_stops_at_preview_limit(self):
        visited = []

        class Page:
            def __init__(self, number):
                self.number = number

            def extract_text(self):
                return f"page {self.number}"

        def pages():
            for number in range(1, 5):
                visited.append(number)
                yield Page(number)

        with TemporaryDirectory() as temp:
            path = Path(temp) / "notice.pdf"
            path.write_bytes(b"%PDF synthetic fixture")
            reader = SimpleNamespace(is_encrypted=False, pages=pages())
            with patch.dict(sys.modules, {"pypdf": SimpleNamespace(PdfReader=lambda *a, **k: reader)}), patch(
                "attachment_text.MAX_PDF_PAGES", 2,
            ):
                result = extract_attachment_text(path, "pdf")
            self.assertEqual(result["text"], "page 1\npage 2")
            self.assertEqual(visited, [1, 2])

    def test_pdf_failed_extraction_is_distinct_from_blank_page(self):
        class Page:
            def __init__(self, value):
                self.value = value

            def extract_text(self):
                if self.value is None:
                    raise ValueError("page not readable")
                return self.value

        with TemporaryDirectory() as temp:
            path = Path(temp) / "notice.pdf"
            path.write_bytes(b"%PDF synthetic fixture")
            for values, status, text in [
                ([""], "no_text", ""),
                ([None, ""], "read_error", ""),
                ([None, "第二页正文"], "ok", "第二页正文"),
            ]:
                with self.subTest(values=values):
                    reader = SimpleNamespace(is_encrypted=False, pages=[Page(value) for value in values])
                    with patch.dict(sys.modules, {"pypdf": SimpleNamespace(PdfReader=lambda *a, **k: reader)}):
                        result = extract_attachment_text(path, "pdf")
                    self.assertEqual((result["status"], result["text"]), (status, text))


    def test_xlsx_stops_reading_sheets_once_preview_is_full(self):
        from attachment_text import _zip_read

        with TemporaryDirectory() as temp:
            path = Path(temp) / "schedule.xlsx"
            row = (
                '<worksheet><sheetData><row><c t="inlineStr"><is>'
                '<t>Monday laboratory session</t></is></c></row></sheetData></worksheet>'
            )
            self._zip(path, {"xl/worksheets/sheet1.xml": row, "xl/worksheets/sheet2.xml": row})
            with patch("attachment_text.MAX_TEXT_CHARS", 13), patch(
                "attachment_text._zip_read", wraps=_zip_read,
            ) as reads:
                result = extract_attachment_text(path, "xlsx")
            self.assertEqual(result["text"], "工作表 1：\nMonday")
            self.assertNotIn("xl/worksheets/sheet2.xml", [call.args[1] for call in reads.call_args_list])

    def test_xlsx_does_not_read_extra_sheet_after_exact_cell_budget(self):
        from attachment_text import _zip_read

        with TemporaryDirectory() as temp:
            path = Path(temp) / "marks.xlsx"
            row = "<worksheet><row><c><v>71</v></c><c><v>83</v></c></row></worksheet>"
            self._zip(path, {"xl/worksheets/sheet1.xml": row, "xl/worksheets/sheet2.xml": row})
            with patch("attachment_text.MAX_XLSX_CELLS", 2), patch(
                "attachment_text._zip_read", wraps=_zip_read,
            ) as reads:
                result = extract_attachment_text(path, "xlsx")
            self.assertEqual(result["text"], "工作表 1：\n71 | 83")
            self.assertNotIn("xl/worksheets/sheet2.xml", [call.args[1] for call in reads.call_args_list])

    def test_xlsx_rich_cell_keeps_display_text_without_phonetics(self):
        with TemporaryDirectory() as temp:
            path = Path(temp) / "notice.xlsx"
            rich = '<r><t>实验</t></r><r><t>报告</t></r><rPh sb="0" eb="2"><t>shi yan</t></rPh>'
            self._zip(path, {
                "xl/sharedStrings.xml": "<sst><si>" + rich + "</si></sst>",
                "xl/worksheets/sheet1.xml": (
                    '<worksheet><row><c t="s"><v>0</v></c><c t="inlineStr"><is>'
                    + rich + "</is></c></row></worksheet>"
                ),
            })
            result = extract_attachment_text(path, "xlsx")
            self.assertEqual(result["text"], "工作表 1：\n实验报告 | 实验报告")


if __name__ == "__main__":
    unittest.main()
