"""纯合成数据测试微信链接卡片和文件元数据解析。"""
from datetime import datetime
import html
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from message_enrichment import parse_app_message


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
            f"<refermsg><type>1</type><displayname>张老师</displayname><createtime>{self.ts}</createtime>"
            "<content>wxid_teacher:\n原定2026年12月7日前提交电气实验报告</content>"
            "</refermsg></appmsg></msg>"
        )
        result = parse_app_message(xml, (57 << 32) | 49, self.ts)
        self.assertEqual(result, {
            "kind": "text",
            "title": "延期到2026年12月4日",
            "quotedText": "原定2026年12月7日前提交电气实验报告",
            "quotedSenderName": "张老师",
            "quotedSentTs": self.ts,
        })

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

    def test_reference_quote_is_bounded_to_1200_characters(self):
        quoted = "原始通知" + ("补充内容" * 400)
        xml = (
            "<msg><appmsg><title>顺延到下周一</title><type>57</type>"
            f"<refermsg><type>1</type><displayname>张老师</displayname><content>{quoted}</content>"
            "</refermsg></appmsg></msg>"
        )
        result = parse_app_message(xml, (57 << 32) | 49, self.ts)
        self.assertEqual(result["kind"], "text")
        self.assertEqual(len(result["quotedText"]), 1200)
        self.assertEqual(result["title"], "顺延到下周一")

    def test_nested_type49_file_quote_is_rendered_as_title_not_raw_xml(self):
        nested = "<msg><appmsg><title>2026学年评优汇总表.xlsx</title><type>6</type></appmsg></msg>"
        xml = (
            "<msg><appmsg><title>这个表格周五前交</title><type>57</type><refermsg>"
            "<type>49</type><displayname>班长</displayname>"
            f"<createtime>{self.ts}</createtime><content>{html.escape(nested)}</content>"
            "</refermsg></appmsg></msg>"
        )
        result = parse_app_message(xml, (57 << 32) | 49, self.ts)
        self.assertEqual(result["quotedText"], "2026学年评优汇总表.xlsx")
        self.assertEqual(result["quotedSentTs"], self.ts)
        self.assertNotIn("<msg", result["quotedText"])
        self.assertNotIn("<appmsg", result["quotedText"])

    def test_nested_type49_link_quote_keeps_only_validated_human_text_and_url(self):
        nested = (
            "<msg><appmsg><title>作业提交入口</title><des>在线提交</des><type>5</type>"
            "<url>https://school.example/submit</url></appmsg></msg>"
        )
        xml = (
            "<msg><appmsg><title>请按入口提交</title><type>57</type><refermsg>"
            "<type>49</type><content>" + html.escape(nested) +
            "</content></refermsg></appmsg></msg>"
        )
        result = parse_app_message(xml, (57 << 32) | 49, self.ts, link_extractor=self.safe_links)
        self.assertIn("作业提交入口", result["quotedText"])
        self.assertIn("https://school.example/submit", result["quotedText"])
        self.assertNotIn("<msg", result["quotedText"])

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


if __name__ == "__main__":
    unittest.main()
