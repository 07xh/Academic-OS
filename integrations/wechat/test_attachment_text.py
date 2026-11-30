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


if __name__ == "__main__":
    unittest.main()
