"""Contract test against the real pinned upstream store using synthetic SQLite databases.

No live WeChat account, process, credential, or user database is accessed.
"""
from __future__ import annotations

from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import sqlite3
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from wechat_readonly_adapter import (
    UPSTREAM_COMMIT,
    UPSTREAM_GIT_BLOBS,
    WeChatReadonlyAdapter,
    _load_reader_modules,
)


class SyntheticCache:
    def __init__(self, paths):
        self.paths = {key: str(Path(value)) for key, value in paths.items()}

    def get(self, relative_key):
        return self.paths.get(relative_key.replace("\\", "/"))


class PinnedUpstreamContractTests(unittest.TestCase):
    def _source_dir(self):
        source_dir = os.environ.get("WECHAT_READONLY_SOURCE_DIR", "").strip()
        if not source_dir:
            self.skipTest("pinned upstream source is prepared only in the dedicated CI job")
        return Path(source_dir)

    def test_windows_key_discovery_uses_read_only_process_access(self):
        source = (self._source_dir() / "crypto_engine.py").read_text(encoding="utf-8")
        self.assertIn("_kernel32.OpenProcess(0x0410", source)
        self.assertIn("_kernel32.VirtualQueryEx", source)
        self.assertIn("_kernel32.ReadProcessMemory", source)
        for forbidden in (
            "WriteProcessMemory",
            "CreateRemoteThread",
            "VirtualAllocEx",
            "NtWriteVirtualMemory",
        ):
            self.assertNotIn(forbidden, source)

    def test_setup_script_hash_lock_matches_runtime_adapter(self):
        repo_root = Path(__file__).resolve().parents[2]
        setup_script = (repo_root / "integrations" / "wechat" / "setup-wechat-reader.ps1").read_text(
            encoding="utf-8-sig"
        )
        for relative_path, expected_sha in UPSTREAM_GIT_BLOBS.items():
            self.assertIn(f'"{relative_path}" = "{expected_sha}"', setup_script)

    def test_core_runtime_dependencies_are_exactly_pinned(self):
        repo_root = Path(__file__).resolve().parents[2]
        requirements = (repo_root / "integrations" / "wechat" / "requirements-wechat-readonly.txt").read_text(
            encoding="utf-8"
        )
        self.assertIn("pycryptodome==4.8.0", requirements)
        self.assertIn("zstandard==0.26.0", requirements)
        self.assertNotRegex(requirements, r"(?m)^(?:pycryptodome|zstandard)>=")

    def test_real_store_and_adapter_read_a_synthetic_group_message(self):
        source_dir = self._source_dir()
        marker = source_dir.parent / "UPSTREAM_COMMIT.txt"
        self.assertTrue(marker.is_file())
        self.assertEqual(marker.read_text(encoding="ascii").strip(), UPSTREAM_COMMIT)

        crypto, store_module = _load_reader_modules()
        with TemporaryDirectory() as temp:
            home = Path(temp)
            root = home / "reader-state"
            account_dir = home / "xwechat_files" / "wxid_contract"
            db_storage = account_dir / "db_storage"
            db_storage.mkdir(parents=True)
            state_dir = root / "accounts" / account_dir.name

            all_keys = {
                "message/message_1.db": {"enc_key": "11" * 32},
                "contact/contact.db": {"enc_key": "22" * 32},
            }

            def seed_synthetic_keys(state_dir, _account_dir, _crypto):
                # Simulate a verified legacy-key migration after the adapter
                # has secured the account directory, without touching a live process.
                (state_dir / "all_keys.json").write_text(
                    json.dumps(all_keys), encoding="utf-8"
                )
                return True

            chat_id = "contract@chatroom"
            chat_name = "合成读取验收群"
            table = "Msg_" + hashlib.md5(chat_id.encode("utf-8")).hexdigest()
            sent = 1_798_000_000
            synthetic_cache_dir = state_dir / "db_cache"
            synthetic_cache_dir.mkdir(parents=True)
            contact_db = synthetic_cache_dir / "synthetic-contact.db"
            message_db = synthetic_cache_dir / "synthetic-message.db"

            with closing(sqlite3.connect(contact_db)) as conn, closing(sqlite3.connect(message_db)) as msg_conn:
                conn.execute(
                    "CREATE TABLE contact (username TEXT, nick_name TEXT, remark TEXT, alias TEXT)"
                )
                conn.executemany(
                    "INSERT INTO contact VALUES (?, ?, ?, ?)",
                    [
                        (chat_id, chat_name, "", ""),
                        ("wxid_teacher", "张老师", "", ""),
                    ],
                )
                conn.commit()

                msg_conn.execute("CREATE TABLE Name2Id (user_name TEXT)")
                msg_conn.execute(
                    "INSERT INTO Name2Id(rowid, user_name) VALUES (1, ?)",
                    ("wxid_teacher",),
                )
                msg_conn.execute(
                    f"CREATE TABLE [{table}] (local_id INTEGER, local_type INTEGER, "
                    "create_time INTEGER, real_sender_id INTEGER, message_content TEXT, "
                    "WCDB_CT_message_content INTEGER)"
                )
                msg_conn.execute(
                    f"INSERT INTO [{table}] VALUES (?, ?, ?, ?, ?, ?)",
                    (
                        1,
                        1,
                        sent,
                        1,
                        "wxid_teacher:\n请于12月5日前提交电气实验报告",
                        0,
                    ),
                )
                msg_conn.commit()

            account_record = {
                "account_id": account_dir.name,
                "username": account_dir.name,
                "account_dir": str(account_dir),
                "db_count": 2,
                "last_active": "",
                "mtime": 1,
            }
            with (
                patch.dict(
                    os.environ,
                    {
                        "WECHAT_READONLY_SOURCE_DIR": str(source_dir),
                        "WECHAT_ACCOUNT": "",
                    },
                    clear=False,
                ),
                patch("wechat_readonly_adapter._state_root", return_value=root),
                patch("wechat_readonly_adapter.Path.home", return_value=home),
                patch("wechat_readonly_adapter._migrate_legacy_keys", side_effect=seed_synthetic_keys),
                patch.object(
                    crypto,
                    "discover_all_wechat_account_dirs",
                    return_value=[account_record],
                ),
                patch.object(
                    store_module,
                    "discover_wechat_account_dir",
                    return_value=account_dir,
                ),
            ):
                with WeChatReadonlyAdapter(
                    parse_app_message=lambda *args, **kwargs: None,
                    enrich_local_attachment=lambda card, *args, **kwargs: card,
                    attachment_preview=lambda *args, **kwargs: {"status": "ok", "text": ""},
                    extract_https_links=lambda value: [],
                    classify_message=lambda *args, **kwargs: None,
                    fingerprint=lambda *args: "synthetic-fingerprint",
                    redact_message=lambda value, limit: str(value)[:limit],
                    public_sender_name=lambda value: value,
                    bridge_error=RuntimeError,
                    secret=b"synthetic-secret",
                    config_rules={},
                    max_rows=20,
                    page_size=10,
                ) as adapter:
                    self.assertEqual(Path(adapter.store.account_dir), account_dir)
                    self.assertEqual(adapter.store.all_keys, all_keys)
                    adapter.store.cache = SyntheticCache({
                        "contact/contact.db": contact_db,
                        "message/message_1.db": message_db,
                    })

                    events = list(adapter.reader(chat_name, sent - 1))

            self.assertEqual(len(events), 1)
            self.assertEqual(events[0]["kind"], "text")
            self.assertEqual(events[0]["senderName"], "张老师")
            self.assertEqual(events[0]["senderIdentity"], "wxid_teacher")
            self.assertEqual(events[0]["text"], "请于12月5日前提交电气实验报告")
            self.assertTrue(events[0]["shard"].endswith("/" + table))


if __name__ == "__main__":
    unittest.main()
