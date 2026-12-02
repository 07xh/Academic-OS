"""Synthetic integration against the real wechat-cli-plus 0.2.4 query APIs.

No live WeChat process, account, encryption key, or user database is accessed.
Only AppContext discovery is replaced; SQL pagination, Name2Id resolution,
decompression, group sender parsing, and table iteration use upstream code.
"""
from contextlib import closing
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

import cache_safety
import wechat_cli.main as upstream_main
from wechat_cli.core import config as upstream_config
from wechat_cli.core import contacts, context, db_cache, messages

import collector as bridge


class WeChatCliPlusIntegrationTests(unittest.TestCase):
    def test_upstream_024_query_and_sender_apis_feed_collector(self):
        self.assertEqual(upstream_main._VERSION, "0.2.4")

        with TemporaryDirectory() as temp:
            root = Path(temp)
            db_storage = root / "account" / "db_storage"
            db_storage.mkdir(parents=True)
            cache_dir = root / "cache"
            cache_dir.mkdir()
            db_path = cache_dir / "123456789abc.db"
            legacy_db_path = str(Path(db_cache.DBCache.CACHE_DIR) / db_path.name)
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

            with closing(sqlite3.connect(db_path)) as con, con:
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
                patch.object(bridge, "CONFIG", root / "xiaoxu-bridge.json"),
                patch.object(upstream_config, "load_config", return_value={"db_dir": str(db_storage)}),
                patch.object(cache_safety, "cache_directory", return_value=root / "cache"),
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
            secret = b"synthetic-integration-key"
            old_message_key = bridge.fingerprint(secret, "msg", chat, legacy_db_path + "/" + table, 1, sent)
            self.assertEqual(record["candidateKey"], bridge.fingerprint(secret, "candidate", old_message_key, 0))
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


    def test_upstream_024_reference_reply_becomes_change_notice_with_current_deadline(self):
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

            reference_xml = (
                "wxid_teacher:\n<msg><appmsg><title>延期到2026年12月4日</title>"
                "<type>57</type><refermsg><type>1</type><displayname>张老师</displayname>"
                "<content>原定2026年12月7日前提交电气实验报告</content>"
                "</refermsg></appmsg></msg>"
            )
            with closing(sqlite3.connect(db_path)) as con, con:
                con.execute("CREATE TABLE Name2Id (user_name TEXT)")
                con.execute("INSERT INTO Name2Id(rowid, user_name) VALUES (1, ?)", ("wxid_teacher",))
                con.execute(
                    f"CREATE TABLE [{table}] (local_id INTEGER, local_type INTEGER, "
                    "create_time INTEGER, real_sender_id INTEGER, message_content TEXT, "
                    "WCDB_CT_message_content INTEGER)"
                )
                con.execute(
                    f"INSERT INTO [{table}] VALUES (?, ?, ?, ?, ?, ?)",
                    (1, (57 << 32) | 49, sent, 1, reference_xml, 0),
                )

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

            with (
                patch.object(bridge, "CONFIG", root / "xiaoxu-bridge.json"),
                patch.object(upstream_config, "load_config", return_value={"db_dir": str(db_storage)}),
                patch.object(cache_safety, "cache_directory", return_value=root / "cache"),
                patch.object(context, "AppContext", return_value=app),
                patch.object(contacts, "get_contact_names", return_value=names),
                patch.object(contacts, "resolve_username", return_value=username),
            ):
                records, next_cursors, summary = bridge.extract_groups(
                    {"chats": [chat]}, b"synthetic-reference-key", {},
                    now_ts=sent + 3600,
                )

            self.assertEqual(len(records), 1)
            record = records[0]
            self.assertEqual(record["action"], "reschedule")
            self.assertEqual(record["deadline"], {"precision": "date", "date": "2026-12-04"})
            self.assertIn("电气实验报告", record["taskSubject"])
            self.assertIn("2026年12月7日", record["sourceMessage"])
            self.assertIn("延期到2026年12月4日", record["sourceMessage"])
            self.assertEqual(record["senderName"], "张老师")
            self.assertEqual(next_cursors[chat], sent)
            self.assertTrue(any("文字 1" in item for item in summary))

    def test_upstream_query_cap_ignores_non_text_message_rows(self):
        self.assertEqual(upstream_main._VERSION, "0.2.4")
        with TemporaryDirectory() as temp:
            root = Path(temp)
            db_storage = root / "account" / "db_storage"
            db_storage.mkdir(parents=True)
            db_path = root / "message_1.db"
            chat = "活跃年级大群"
            username = "grade@chatroom"
            table = "Msg_" + hashlib.md5(username.encode("utf-8")).hexdigest()
            sent = int(datetime(2026, 11, 30, 12, 0, tzinfo=timezone.utc).timestamp())

            with closing(sqlite3.connect(db_path)) as con, con:
                con.execute("CREATE TABLE Name2Id (user_name TEXT)")
                con.execute("INSERT INTO Name2Id(rowid, user_name) VALUES (1, ?)", ("wxid_teacher",))
                con.execute(
                    f"CREATE TABLE [{table}] (local_id INTEGER, local_type INTEGER, "
                    "create_time INTEGER, real_sender_id INTEGER, message_content TEXT, "
                    "WCDB_CT_message_content INTEGER)"
                )
                rows = [
                    (index + 1, 3, sent + 100, 1, "ignored media row", 0)
                    for index in range(1501)
                ]
                rows.append((2000, 1, sent + 200, 1,
                             "wxid_teacher:\n请于12月4日前提交电气实验报告", 0))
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
            with (
                patch.object(bridge, "CONFIG", root / "xiaoxu-bridge.json"),
                patch.object(upstream_config, "load_config", return_value={"db_dir": str(db_storage)}),
                patch.object(cache_safety, "cache_directory", return_value=root / "cache"),
                patch.object(context, "AppContext", return_value=app),
                patch.object(contacts, "get_contact_names", return_value=names),
                patch.object(contacts, "resolve_username", return_value=username),
            ):
                records, next_cursors, summary = bridge.extract_groups(
                    {"chats": [chat]}, b"synthetic-large-chat-key", {},
                    now_ts=sent + 3600,
                )

            self.assertEqual(len(records), 1)
            self.assertEqual(records[0]["senderName"], "张老师")
            self.assertEqual(next_cursors[chat], sent + 200)
            self.assertTrue(any("文字 1" in item for item in summary))

    def test_runtime_rejects_unpinned_wechat_cli_plus_version(self):
        with patch.object(upstream_main, "_VERSION", "0.2.5"):
            with self.assertRaisesRegex(bridge.BridgeError, "需要 0.2.4"):
                bridge.extract_groups(
                    {"chats": ["课程群"]}, b"synthetic-version-key", {},
                    now_ts=1793764800,
                )

    def test_upstream_024_reads_same_chat_across_multiple_message_db_shards(self):
        self.assertEqual(upstream_main._VERSION, "0.2.4")

        with TemporaryDirectory() as temp:
            root = Path(temp)
            db_storage = root / "account" / "db_storage"
            db_storage.mkdir(parents=True)
            chat = "电气工程课程群"
            username = "course@chatroom"
            table = "Msg_" + hashlib.md5(username.encode("utf-8")).hexdigest()
            sent = int(datetime(2026, 11, 30, 12, 0, tzinfo=timezone.utc).timestamp())

            shard_rows = [
                ("message/message_1.db", "message_1.db", 1, sent, 1,
                 "wxid_teacher:\n请于12月5日前提交电气实验报告"),
                ("message/message_2.db", "message_2.db", 2, sent + 30, 2,
                 "wxid_teacher:\n请于12月6日前提交高数作业"),
            ]
            paths = {}
            for relative_key, filename, local_id, timestamp, sender_id, content in shard_rows:
                db_path = root / filename
                paths[relative_key] = str(db_path)
                with closing(sqlite3.connect(db_path)) as con, con:
                    con.execute("CREATE TABLE Name2Id (user_name TEXT)")
                    con.execute(
                        "INSERT INTO Name2Id(rowid, user_name) VALUES (?, ?)",
                        (sender_id, "wxid_teacher"),
                    )
                    con.execute(
                        f"CREATE TABLE [{table}] (local_id INTEGER, local_type INTEGER, "
                        "create_time INTEGER, real_sender_id INTEGER, message_content TEXT, "
                        "WCDB_CT_message_content INTEGER)"
                    )
                    con.execute(
                        f"INSERT INTO [{table}] VALUES (?, ?, ?, ?, ?, ?)",
                        (local_id, 1, timestamp, sender_id, content, 0),
                    )

            class SyntheticCache:
                def get(self, relative_path):
                    return paths.get(relative_path)

            app = SimpleNamespace(
                msg_db_keys=list(paths),
                cache=SyntheticCache(),
                decrypted_dir=str(root / "decrypted"),
                db_dir=str(db_storage),
                display_name_fn=lambda value, names: names.get(value, value),
            )
            names = {"wxid_teacher": "张老师", username: chat}

            # Keep the upstream database discovery, table enumeration, SQL
            # paging, per-shard Name2Id mapping and sender resolution live across both
            # message_*.db shards. Only OS AppContext and contact lookup are
            # replaced with deterministic synthetic fixtures.
            with (
                patch.object(bridge, "CONFIG", root / "xiaoxu-bridge.json"),
                patch.object(upstream_config, "load_config", return_value={"db_dir": str(db_storage)}),
                patch.object(cache_safety, "cache_directory", return_value=root / "cache"),
                patch.object(context, "AppContext", return_value=app),
                patch.object(contacts, "get_contact_names", return_value=names),
                patch.object(contacts, "resolve_username", return_value=username),
                patch.object(bridge, "PAGE", 1),
            ):
                resolved = messages.resolve_chat_context(
                    chat, app.msg_db_keys, app.cache, app.decrypted_dir
                )
                table_contexts = list(messages._iter_table_contexts(resolved))
                self.assertEqual(len(table_contexts), 2)
                self.assertEqual(
                    {item["db_path"] for item in table_contexts},
                    set(paths.values()),
                )

                records, next_cursors, summary = bridge.extract_groups(
                    {"chats": [chat]}, b"synthetic-multi-shard-key", {},
                    now_ts=sent + 3600,
                )

            self.assertEqual(len(records), 2)
            self.assertEqual(
                {record["senderName"] for record in records},
                {"张老师"},
            )
            self.assertEqual(
                {record["sentAtTs"] for record in records},
                {sent, sent + 30},
            )
            self.assertEqual(next_cursors[chat], sent + 30)
            self.assertTrue(
                any("扫描 2 条消息（文字 2，资料 0，范围排除 0）" in item for item in summary)
            )

    def test_upstream_024_long_reference_reply_preserves_links_and_late_deadline(self):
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

            padding = "请各位同学务必核对实验数据与图表格式要求，" * 10  # > 180 chars
            reply_body = (
                f"补充说明：{padding}"
                "在线提交入口 https://course.example/submit-form?author=teacher ，"
                "截止时间顺延到2026年12月9日"
            )
            reference_xml = (
                f"wxid_teacher:\n<msg><appmsg><title>{reply_body}</title>"
                "<type>57</type><refermsg><type>1</type><displayname>张老师</displayname>"
                "<content>请提交电气实验报告</content>"
                "</refermsg></appmsg></msg>"
            )
            with closing(sqlite3.connect(db_path)) as con, con:
                con.execute("CREATE TABLE Name2Id (user_name TEXT)")
                con.execute("INSERT INTO Name2Id(rowid, user_name) VALUES (1, ?)", ("wxid_teacher",))
                con.execute(
                    f"CREATE TABLE [{table}] (local_id INTEGER, local_type INTEGER, "
                    "create_time INTEGER, real_sender_id INTEGER, message_content TEXT, "
                    "WCDB_CT_message_content INTEGER)"
                )
                con.execute(
                    f"INSERT INTO [{table}] VALUES (?, ?, ?, ?, ?, ?)",
                    (1, (57 << 32) | 49, sent, 1, reference_xml, 0),
                )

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

            with (
                patch.object(bridge, "CONFIG", root / "xiaoxu-bridge.json"),
                patch.object(upstream_config, "load_config", return_value={"db_dir": str(db_storage)}),
                patch.object(cache_safety, "cache_directory", return_value=root / "cache"),
                patch.object(context, "AppContext", return_value=app),
                patch.object(contacts, "get_contact_names", return_value=names),
                patch.object(contacts, "resolve_username", return_value=username),
            ):
                records, _, _ = bridge.extract_groups(
                    {"chats": [chat]}, b"synthetic-long-ref-key", {},
                    now_ts=sent + 3600,
                )

            self.assertEqual(len(records), 1)
            record = records[0]
            self.assertEqual(record["action"], "reschedule")
            self.assertEqual(record["deadline"], {"precision": "date", "date": "2026-12-09"})
            self.assertEqual(record["links"], ["https://course.example/submit-form?author=teacher"])
            self.assertNotIn("https://course.example/submit-form", record["title"])


if __name__ == "__main__":
    unittest.main()