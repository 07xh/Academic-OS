"""Synthetic integration against the real wechat-cli-plus 0.2.4 query APIs.

No live WeChat process, account, encryption key, or user database is accessed.
Only AppContext discovery is replaced; SQL pagination, Name2Id resolution,
decompression, group sender parsing, and table iteration use upstream code.
"""
from datetime import datetime, timezone
import hashlib
from pathlib import Path
import sqlite3
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import patch
from zipfile import ZipFile

import zstandard as zstd

import wechat_cli.main as upstream_main
from wechat_cli.core import contacts, context, messages

import collector as bridge


class WeChatCliPlusIntegrationTests(unittest.TestCase):
    def test_upstream_024_query_and_sender_apis_feed_collector(self):
        self.assertEqual(upstream_main._VERSION, "0.2.4")

        with TemporaryDirectory() as temp:
            root = Path(temp)
            db_storage = root / "account" / "db_storage"
            db_storage.mkdir(parents=True)
            db_path = root / "message_1.db"
            chat = "电气工程课程群"
            username = "course@chatroom"
            table = "Msg_" + hashlib.md5(username.encode("utf-8")).hexdigest()
            sent = int(datetime(2026, 11, 30, 12, 0, tzinfo=timezone.utc).timestamp())

            month = datetime.fromtimestamp(sent).strftime("%Y-%m")
            file_dir = db_storage.parent / "msg" / "file" / month
            file_dir.mkdir(parents=True)
            docx = file_dir / "实验报告模板.docx"
            with ZipFile(docx, "w") as archive:
                archive.writestr(
                    "word/document.xml",
                    '<?xml version="1.0" encoding="UTF-8"?>'
                    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
                    '<w:body><w:p><w:r><w:t>实验报告应包含测量数据和误差分析</w:t></w:r></w:p></w:body>'
                    '</w:document>',
                )

            compressed_text = "wxid_teacher:\n请于11月6日前提交电气实验报告"
            compressed_content = zstd.ZstdCompressor().compress(compressed_text.encode("utf-8"))

            with sqlite3.connect(db_path) as con:
                con.execute("CREATE TABLE Name2Id (user_name TEXT)")
                con.execute("INSERT INTO Name2Id(rowid, user_name) VALUES (1, ?)", ("wxid_teacher",))
                con.execute(
                    f"CREATE TABLE [{table}] (local_id INTEGER, local_type INTEGER, "
                    "create_time INTEGER, real_sender_id INTEGER, message_content TEXT, "
                    "WCDB_CT_message_content INTEGER)"
                )
                rows = [
                    (1, 1, sent, 1, sqlite3.Binary(compressed_content), 4),
                    (2, 49, sent + 30, 1, "wxid_teacher:\n<msg><appmsg><title>实验报告模板.docx</title>"
                     "<type>6</type><appattach><fileext>docx</fileext><totallen>0</totallen>"
                     "</appattach></appmsg></msg>", 0),
                    (3, 49, sent + 40, 1, "wxid_teacher:\n<msg><appmsg><title>实验报告提交入口</title>"
                     "<des>在线提交实验报告</des><type>5</type>"
                     "<url>https://course.example/submit</url></appmsg></msg>", 0),
                ]
                con.executemany(f"INSERT INTO [{table}] VALUES (?, ?, ?, ?, ?, ?)", rows)

            class SyntheticCache:
                def get(self, relative_path):
                    return str(db_path) if relative_path == "message/message_1.db" else None

            app = SimpleNamespace(
                msg_db_keys=["message/message_1.db"],
                cache=SyntheticCache(),
                decrypted_dir=str(root / "decrypted"),
                db_dir=str(db_storage),
                display_name_fn=lambda value, names: names.get(value, value),
            )
            names = {"wxid_teacher": "张老师", username: chat}

            # Keep upstream resolve_chat_context, _find_msg_tables_for_user,
            # _iter_table_contexts and SQL query code live. Only replace the
            # OS-specific AppContext and synthetic contact lookup boundary.
            with (
                patch.object(context, "AppContext", return_value=app),
                patch.object(contacts, "get_contact_names", return_value=names),
                patch.object(contacts, "resolve_username", return_value=username),
                patch.object(bridge, "PAGE", 2),  # Force the real SQL API through two pages.
            ):
                records, next_cursors, summary = bridge.extract_groups(
                    {"chats": [chat]}, b"synthetic-integration-key", {},
                    now_ts=sent + 3600,
                )

            self.assertEqual(messages.decompress_content(compressed_content, 4), compressed_text)
            self.assertEqual(len(records), 1)
            record = records[0]
            self.assertEqual(record["senderName"], "张老师")
            self.assertEqual(record["kind"], "homework")
            self.assertEqual(record["deadline"], {"precision": "date", "date": "2026-11-06"})
            self.assertEqual(len(record["attachments"]), 1)
            attachment = record["attachments"][0]
            self.assertEqual(attachment["name"], "实验报告模板.docx")
            self.assertTrue(attachment["localAvailable"])
            self.assertEqual(attachment["textStatus"], "ok")
            self.assertIn("测量数据和误差分析", attachment["textPreview"])
            self.assertEqual(len(record["linkCards"]), 1)
            self.assertEqual(record["linkCards"][0]["url"], "https://course.example/submit")
            self.assertNotIn(str(root), str(record))
            self.assertEqual(next_cursors[chat], sent + 40)
            self.assertTrue(any("文字 1，资料 2" in item for item in summary))


if __name__ == "__main__":
    unittest.main()
