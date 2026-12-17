"""纯合成数据测试微信链接卡片和文件元数据解析。"""
from datetime import datetime
import os
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from message_enrichment import parse_app_message, redact_media_markup


class MessageEnrichmentTests(unittest.TestCase):
    def setUp(self):
        self.ts = int(datetime(2026, 11, 30, 12, 0, 0).timestamp())

    def safe_links(self, value):
        if value == "https://school.example/submit":
            return [value]
        return []

    def test_parse_web_link_card(self):
        xml = (
            "<msg><appmsg><title>实验报告提交入口</title>"
            "<des>请在截止前提交</des><type>5</type>"
            "<url>https://school.example/submit</url></appmsg></msg>"
        )
        result = parse_app_message(xml, 49, self.ts, link_extractor=self.safe_links)
        self.assertEqual(result, {
            "kind": "link", "title": "实验报告提交入口",
            "description": "请在截止前提交",
            "url": "https://school.example/submit",
        })

    def test_parse_reference_reply_preserves_current_and_quoted_text_separately(self):
        xml = (
            "<msg><appmsg><title>延期到2026年12月4日</title><type>57</type>"
            "<refermsg><type>1</type><displayname>张老师</displayname><createtime>1793764800</createtime>"
            "<content>原定2026年12月7日前提交电气实验报告</content>"
            "</refermsg></appmsg></msg>"
        )
        result = parse_app_message(xml, (57 << 32) | 49, self.ts)
        self.assertEqual(result, {
            "kind": "text",
            "title": "延期到2026年12月4日",
            "quotedText": "原定2026年12月7日前提交电气实验报告",
            "quotedSentTs": 1793764800,
            "quotedSenderName": "张老师",
        })

    def test_reference_quote_with_empty_optional_nodes_is_safe(self):
        for reference in ("<refermsg/>", "<refermsg><type/><displayname/><createtime/><svrid/><content/></refermsg>"):
            with self.subTest(reference=reference):
                xml = (
                    "<msg><appmsg><title>提醒同学按时完成</title><type>57</type>"
                    + reference +
                    "</appmsg></msg>"
                )
                result = parse_app_message(xml, (57 << 32) | 49, self.ts)
                self.assertEqual(result["kind"], "text")
                self.assertEqual(result["title"], "提醒同学按时完成")
                self.assertEqual(result["quotedText"], "")
                self.assertIsNone(result["quotedSentTs"])
                self.assertEqual(result["quotedSenderName"], "")
                self.assertNotIn("quotedServerId", result)

    def test_reference_media_does_not_expose_cdn_or_aes_key(self):
        xml = (
            "<msg><appmsg><title>请查看图片</title><type>57</type><refermsg>"
            "<type>3</type><svrid>17876543210123</svrid>"
            "<content>&lt;img cdnurl=&quot;https://media.example.invalid/image&quot; "
            "aeskey=&quot;sensitive-value&quot;/&gt;</content>"
            "</refermsg></appmsg></msg>"
        )
        result = parse_app_message(xml, (57 << 32) | 49, self.ts)
        self.assertEqual(result["quotedMedia"], "图片")
        self.assertEqual(result["quotedText"], "")
        self.assertEqual(result["quotedServerId"], 17876543210123)
        self.assertNotIn("media.example.invalid", str(result))
        self.assertNotIn("sensitive-value", str(result))

    def test_media_markup_is_redacted_before_export(self):
        value = (
            "通知 https://school.example/submit ↳ "
            "<img cdnurl=&quot;https://media.example.invalid/image&quot; aeskey=&quot;secret&quot;/>"
        )
        redacted = redact_media_markup(value)
        self.assertIn("https://school.example/submit", redacted)
        self.assertIn("[引用媒体]", redacted)
        self.assertNotIn("cdnurl", redacted)
        self.assertNotIn("aeskey", redacted)
        self.assertNotIn("media.example.invalid", redacted)


    def test_file_sent_at_month_end_is_found_in_next_month_download_directory(self):
        with TemporaryDirectory() as temp:
            db_storage_dir = Path(temp) / "db_storage"
            db_storage_dir.mkdir(parents=True)
            sent_date = datetime.fromtimestamp(self.ts)
            next_month = (
                f"{sent_date.year + 1:04d}-01"
                if sent_date.month == 12
                else f"{sent_date.year:04d}-{sent_date.month + 1:02d}"
            )
            file_dir = db_storage_dir.parent / "msg" / "file" / next_month
            file_dir.mkdir(parents=True)
            (file_dir / "跨月下载的实验报告.pdf").write_bytes(b"synthetic-pdf")
            xml = (
                "<msg><appmsg><title>跨月下载的实验报告.pdf</title><type>6</type>"
                "<appattach><fileext>pdf</fileext><totallen>13</totallen>"
                "</appattach></appmsg></msg>"
            )
            result = parse_app_message(xml, 49, self.ts, str(db_storage_dir))
            self.assertTrue(result["localAvailable"])
            self.assertEqual(result["name"], "跨月下载的实验报告.pdf")

    def test_reference_quote_is_truncated_to_160_characters(self):
        quoted = "原始通知" + ("补充内容" * 60)
        xml = (
            "<msg><appmsg><title>顺延到下周一</title><type>57</type>"
            f"<refermsg><type>1</type><displayname>张老师</displayname><content>{quoted}</content>"
            "</refermsg></appmsg></msg>"
        )
        result = parse_app_message(xml, (57 << 32) | 49, self.ts)
        self.assertEqual(result["kind"], "text")
        self.assertEqual(len(result["quotedText"]), 160)
        self.assertEqual(result["title"], "顺延到下周一")

    def test_parse_file_metadata_and_exact_local_path(self):
        with TemporaryDirectory() as temp:
            db_storage_dir = Path(temp) / "db_storage"
            db_storage_dir.mkdir(parents=True)
            month = datetime.fromtimestamp(self.ts).strftime("%Y-%m")
            file_dir = db_storage_dir.parent / "msg" / "file" / month
            file_dir.mkdir(parents=True)
            local_file = file_dir / "实验报告模板.docx"
            local_file.write_bytes(b"synthetic-docx")
            xml = (
                "<msg><appmsg><title>实验报告模板.docx</title><type>6</type>"
                "<appattach><fileext>docx</fileext><totallen>14</totallen>"
                "</appattach></appmsg></msg>"
            )
            result = parse_app_message(xml, 49, self.ts, str(db_storage_dir), self.safe_links)
            self.assertEqual(result["name"], "实验报告模板.docx")
            self.assertEqual(result["extension"], "docx")
            self.assertEqual(result["sizeBytes"], 14)
            self.assertTrue(result["localAvailable"])
            self.assertNotIn("localPath", result)
            self.assertNotIn(str(temp), str(result))

    def test_reject_symlinked_attachment_file_even_when_target_is_inside_folder(self):
        with TemporaryDirectory() as temp:
            db_storage_dir = Path(temp) / "db_storage"
            db_storage_dir.mkdir(parents=True)
            month = datetime.fromtimestamp(self.ts).strftime("%Y-%m")
            file_dir = db_storage_dir.parent / "msg" / "file" / month
            file_dir.mkdir(parents=True)
            target = file_dir / "different-file.txt"
            target.write_text("not the named attachment", encoding="utf-8")
            link = file_dir / "报告.txt"
            try:
                link.symlink_to(target)
            except (OSError, NotImplementedError):
                self.skipTest("symlink creation is unavailable")
            result = parse_app_message(
                "<msg><appmsg><title>报告.txt</title><type>6</type></appmsg></msg>",
                49, self.ts, str(db_storage_dir),
            )
            self.assertFalse(result["localAvailable"])

    def test_reject_symlinked_month_directory(self):
        with TemporaryDirectory() as temp:
            db_storage_dir = Path(temp) / "db_storage"
            db_storage_dir.mkdir(parents=True)
            month = datetime.fromtimestamp(self.ts).strftime("%Y-%m")
            file_root = db_storage_dir.parent / "msg" / "file"
            file_root.mkdir(parents=True)
            outside = Path(temp) / "outside"
            outside.mkdir()
            (outside / "报告.txt").write_text("outside account storage", encoding="utf-8")
            month_link = file_root / month
            try:
                month_link.symlink_to(outside, target_is_directory=True)
            except (OSError, NotImplementedError):
                self.skipTest("symlink creation is unavailable")
            result = parse_app_message(
                "<msg><appmsg><title>报告.txt</title><type>6</type></appmsg></msg>",
                49, self.ts, str(db_storage_dir),
            )
            self.assertFalse(result["localAvailable"])

    def test_reject_windows_alternate_data_stream_filename(self):
        with TemporaryDirectory() as temp:
            db_storage_dir = Path(temp) / "db_storage"
            db_storage_dir.mkdir(parents=True)
            result = parse_app_message(
                "<msg><appmsg><title>报告.txt:secret</title><type>6</type></appmsg></msg>",
                49, self.ts, str(db_storage_dir),
            )
            self.assertFalse(result["localAvailable"])

    def test_reject_file_path_traversal(self):
        with TemporaryDirectory() as temp:
            db_storage_dir = Path(temp) / "db_storage"
            db_storage_dir.mkdir(parents=True)
            xml = (
                "<msg><appmsg><title>../private.pdf</title><type>6</type>"
                "<appattach><fileext>pdf</fileext></appattach></appmsg></msg>"
            )
            result = parse_app_message(xml, 49, self.ts, str(db_storage_dir), self.safe_links)
            self.assertFalse(result["localAvailable"])
            self.assertEqual(result["name"], "../private.pdf")

    def test_reject_unsafe_xml_and_unknown_types(self):
        self.assertIsNone(parse_app_message(
            "<!DOCTYPE x [<!ENTITY y 'z'>]><msg/>", 49, self.ts, link_extractor=self.safe_links
        ))
        self.assertIsNone(parse_app_message(
            "<msg><appmsg><title>x</title><type>99</type></appmsg></msg>",
            49, self.ts, link_extractor=self.safe_links
        ))
        self.assertIsNone(parse_app_message(
            "<msg><appmsg><title>x</title><type>5</type></appmsg></msg>",
            1, self.ts, link_extractor=self.safe_links
        ))


    def test_attachment_filename_keeps_consecutive_spaces_for_exact_lookup(self):
        with TemporaryDirectory() as temp:
            db_dir = Path(temp) / "db_storage"
            folder = Path(temp) / "msg" / "file" / datetime.fromtimestamp(self.ts).strftime("%Y-%m")
            folder.mkdir(parents=True)
            (folder / "实验  报告.txt").write_text("正确的附件", encoding="utf-8")
            (folder / "实验 报告.txt").write_text("另一个附件", encoding="utf-8")
            xml = "<msg><appmsg><title>实验  报告.txt</title><type>6</type></appmsg></msg>"
            result = parse_app_message(xml, 49, self.ts, str(db_dir))
            self.assertEqual(result["name"], "实验  报告.txt")
            self.assertEqual(result["sizeBytes"], len("正确的附件".encode("utf-8")))
            self.assertTrue(result["localAvailable"])

    def test_local_attachment_preview_preserves_card_on_error(self):
        from message_enrichment import enrich_local_attachment, resolve_exact_local_file

        with TemporaryDirectory() as temp:
            db_dir = Path(temp) / "db_storage"
            folder = Path(temp) / "msg" / "file" / datetime.fromtimestamp(self.ts).strftime("%Y-%m")
            folder.mkdir(parents=True)
            path = folder / "报告.txt"
            path.write_text("实验通知", encoding="utf-8")
            card = {"kind": "file", "name": "报告.txt", "extension": "txt", "sizeBytes": None}
            for fail in (False, True):
                with self.subTest(fail=fail):
                    def preview(file, extension):
                        self.assertEqual(file, path.resolve())
                        self.assertEqual(extension, "txt")
                        if fail:
                            raise OSError("local detail")
                        return {"status": "ok", "text": "实验通知"}

                    with patch("message_enrichment.resolve_exact_local_file", wraps=resolve_exact_local_file) as lookup:
                        result = enrich_local_attachment(card, str(db_dir), self.ts, preview=preview)
                    lookup.assert_called_once()
                    self.assertTrue(result["localAvailable"])
                    self.assertEqual(result["sizeBytes"], path.stat().st_size)
                    self.assertEqual(result["textStatus"], "read_error" if fail else "ok")
                    self.assertEqual(result.get("textPreview"), None if fail else "实验通知")
                    self.assertNotIn(str(path), str(result))
                    self.assertNotIn("local detail", str(result))


    def _same_name_files(self, root, first, second=None):
        db_dir = root / "db_storage"
        db_dir.mkdir()
        name = "报告.txt"
        month = datetime.fromtimestamp(self.ts).strftime("%Y-%m")
        file_root = root / "msg" / "file"
        older = file_root / month / name
        newer = file_root / "2026-12" / name
        older.parent.mkdir(parents=True)
        older.write_bytes(first)
        if second is not None:
            newer.parent.mkdir(parents=True)
            newer.write_bytes(second)
        return db_dir, name

    def test_zero_reported_attachment_size_is_treated_as_unknown(self):
        with TemporaryDirectory() as temp:
            db_dir, name = self._same_name_files(Path(temp), b"actual local attachment")
            xml = (
                f"<msg><appmsg><title>{name}</title><type>6</type>"
                "<appattach><fileext>txt</fileext><totallen>0</totallen>"
                "</appattach></appmsg></msg>"
            )
            result = parse_app_message(xml, 49, self.ts, str(db_dir))
            self.assertTrue(result["localAvailable"])
            self.assertEqual(result["sizeBytes"], len(b"actual local attachment"))

    def test_attachment_size_selects_the_matching_download_month(self):
        from message_enrichment import enrich_local_attachment

        with TemporaryDirectory() as temp:
            db_dir, name = self._same_name_files(Path(temp), b"old", b"new lab report")
            card = {"kind": "file", "name": name, "extension": "txt", "sizeBytes": len(b"new lab report")}
            result = enrich_local_attachment(
                card, str(db_dir), self.ts,
                preview=lambda path, _: {"status": "ok", "text": path.read_text(encoding="utf-8")},
            )
            self.assertEqual(result["textPreview"], "new lab report")

    def test_attachment_does_not_preview_partial_download(self):
        from message_enrichment import enrich_local_attachment

        with TemporaryDirectory() as temp:
            db_dir, name = self._same_name_files(Path(temp), b"incomplete")
            card = {"kind": "file", "name": name, "extension": "txt", "sizeBytes": 100}

            def preview(*args):
                self.fail("An incomplete file should not be parsed")

            result = enrich_local_attachment(card, str(db_dir), self.ts, preview=preview)
            self.assertFalse(result["localAvailable"])
            self.assertNotIn("textPreview", result)

    def test_attachment_does_not_guess_between_two_eligible_local_files(self):
        from message_enrichment import enrich_local_attachment

        with TemporaryDirectory() as temp:
            db_dir, name = self._same_name_files(Path(temp), b"old", b"new")
            for size in (None, 3):
                with self.subTest(size=size):
                    card = {"kind": "file", "name": name, "extension": "txt", "sizeBytes": size}

                    def preview(*args):
                        self.fail("An ambiguous file should not be parsed")

                    result = enrich_local_attachment(card, str(db_dir), self.ts, preview=preview)
                    self.assertFalse(result["localAvailable"])
                    self.assertNotIn("textPreview", result)


if __name__ == "__main__":
    unittest.main()