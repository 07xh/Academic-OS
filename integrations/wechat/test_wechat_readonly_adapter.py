"""Synthetic tests for the pinned WeChat Readonly MCP adapter and cache."""
from __future__ import annotations

from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import struct
import subprocess
import threading
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from wechat_readonly_adapter import (
    CacheBusyError,
    CacheSourceChangedError,
    HardenedPersistentDBCache,
    ReaderSetupError,
    WeChatReadonlyAdapter,
    _git_blob_sha1,
    _load_legacy_message_key_names,
    _migrate_legacy_keys,
    _pin_account,
    _select_account,
    _secure_directory,
    _validate_legacy_account_binding,
    exclusive_process_lock,
)

SQLITE_HEADER = b"SQLite format 3\x00"


class FakeCrypto:
    PAGE_SZ = 4096
    WAL_HEADER_SZ = 32

    def __init__(self):
        self.full_calls = 0
        self.wal_offsets = []
        self.mutate_source = None

    @staticmethod
    def normalize_key_lookup(keys, rel_key):
        return keys.get(rel_key)

    @staticmethod
    def read_wal_salts(wal_path):
        path = Path(wal_path)
        if not path.is_file():
            return 0, 0, 0
        data = path.read_bytes()
        if len(data) < 32:
            return 0, 0, len(data)
        salt1, salt2 = struct.unpack(">II", data[16:24])
        return salt1, salt2, len(data)

    def full_decrypt(self, db_path, out_path, enc_key):
        self.full_calls += 1
        source = Path(db_path).read_bytes()
        Path(out_path).write_bytes(SQLITE_HEADER + source)
        if self.mutate_source is not None:
            self.mutate_source(Path(db_path), self.full_calls)

    def decrypt_wal(self, wal_path, out_path, enc_key, start_offset=32):
        data = Path(wal_path).read_bytes()
        self.wal_offsets.append(start_offset)
        with Path(out_path).open("ab") as stream:
            stream.write(data[max(32, start_offset):])
        return (1, len(data))


def _write_wal(path: Path, payload: bytes):
    header = bytearray(32)
    struct.pack_into(">II", header, 16, 0x12345678, 0x90ABCDEF)
    path.write_bytes(bytes(header) + payload)


class LegacyAccountBindingTests(unittest.TestCase):
    def test_existing_legacy_config_must_match_selected_account(self):
        with TemporaryDirectory() as temp:
            home = Path(temp)
            legacy = home / ".wechat-cli"
            legacy.mkdir()
            account = home / "Documents" / "xwechat_files" / "wxid_a"
            (account / "db_storage").mkdir(parents=True)
            (legacy / "config.json").write_text(
                json.dumps({"db_dir": str(account / "db_storage")}),
                encoding="utf-8",
            )
            with patch("wechat_readonly_adapter.Path.home", return_value=home):
                _validate_legacy_account_binding(account, 1)

    def test_legacy_cursor_for_another_account_fails_closed(self):
        with TemporaryDirectory() as temp:
            home = Path(temp)
            legacy = home / ".wechat-cli"
            legacy.mkdir()
            selected = home / "Documents" / "xwechat_files" / "wxid_new"
            old = home / "Documents" / "xwechat_files" / "wxid_old"
            (selected / "db_storage").mkdir(parents=True)
            (old / "db_storage").mkdir(parents=True)
            (legacy / "config.json").write_text(
                json.dumps({"db_dir": str(old / "db_storage")}),
                encoding="utf-8",
            )
            (legacy / "xiaoxu-sync-state.json").write_text("{}", encoding="utf-8")
            with patch("wechat_readonly_adapter.Path.home", return_value=home):
                with self.assertRaisesRegex(ReaderSetupError, "另一个账号"):
                    _validate_legacy_account_binding(selected, 2)

    def test_old_cursor_without_old_config_fails_closed(self):
        with TemporaryDirectory() as temp:
            home = Path(temp)
            legacy = home / ".wechat-cli"
            legacy.mkdir()
            (legacy / "xiaoxu-sync-state.json").write_text("{}", encoding="utf-8")
            account = home / "wxid_a"
            (account / "db_storage").mkdir(parents=True)
            with patch("wechat_readonly_adapter.Path.home", return_value=home):
                with self.assertRaisesRegex(ReaderSetupError, "旧版微信同步游标"):
                    _validate_legacy_account_binding(account, 1)

    def test_legacy_config_without_db_dir_is_ambiguous_for_multiple_accounts(self):
        with TemporaryDirectory() as temp:
            home = Path(temp)
            legacy = home / ".wechat-cli"
            legacy.mkdir()
            (legacy / "config.json").write_text("{}", encoding="utf-8")
            (legacy / "xiaoxu-sync-state.json").write_text("{}", encoding="utf-8")
            account = home / "wxid_a"
            (account / "db_storage").mkdir(parents=True)
            with patch("wechat_readonly_adapter.Path.home", return_value=home):
                with self.assertRaisesRegex(ReaderSetupError, "共享任务游标"):
                    _validate_legacy_account_binding(account, 2)


    def test_stale_legacy_config_does_not_block_new_account_without_shared_cursor(self):
        with TemporaryDirectory() as temp:
            home = Path(temp)
            legacy = home / ".wechat-cli"
            legacy.mkdir()
            old = home / "wxid_old" / "db_storage"
            old.mkdir(parents=True)
            selected = home / "wxid_new"
            (selected / "db_storage").mkdir(parents=True)
            (legacy / "config.json").write_text(
                json.dumps({"db_dir": str(old)}), encoding="utf-8"
            )
            with patch("wechat_readonly_adapter.Path.home", return_value=home):
                _validate_legacy_account_binding(selected, 2)


class DirectorySecurityTests(unittest.TestCase):
    def test_existing_sensitive_file_remains_readable_after_directory_hardening(self):
        with TemporaryDirectory() as temp:
            directory = Path(temp) / "account-state"
            directory.mkdir()
            secret_file = directory / "all_keys.json"
            secret_file.write_text('{"synthetic":"value"}', encoding="utf-8")

            _secure_directory(directory)

            try:
                actual = secret_file.read_text(encoding="utf-8")
            except PermissionError:
                if os.name == "nt":
                    print("ACL diagnostic whoami:", subprocess.run(
                        ["whoami"], capture_output=True, text=True, check=False
                    ).stdout.strip())
                    for target in (directory, secret_file):
                        result = subprocess.run(
                            ["icacls", str(target)], capture_output=True, text=True, check=False
                        )
                        print(f"ACL diagnostic {target.name}: {result.stdout.strip()} {result.stderr.strip()}")
                raise
            self.assertEqual(actual, '{"synthetic":"value"}')
            if os.name == "nt":
                for target in (directory, secret_file):
                    acl = subprocess.run(
                        ["icacls", str(target)], capture_output=True, text=True, check=True
                    ).stdout
                    self.assertIn("SYSTEM:", acl)
                    for broad_principal in (
                        "BUILTIN\\\\Administrators",
                        "BUILTIN\\\\Users",
                        "Authenticated Users",
                        "Everyone",
                        "CREATOR OWNER",
                        "OWNER RIGHTS",
                    ):
                        self.assertNotIn(broad_principal, acl)

    def test_new_sensitive_file_inherits_hardened_directory_access(self):
        with TemporaryDirectory() as temp:
            directory = Path(temp) / "account-state"
            directory.mkdir()

            _secure_directory(directory)

            secret_file = directory / "all_keys.json"
            secret_file.write_text('{"synthetic":"value"}', encoding="utf-8")
            self.assertEqual(secret_file.read_text(encoding="utf-8"), '{"synthetic":"value"}')


class UpstreamPinTests(unittest.TestCase):
    def test_git_blob_sha1_uses_git_object_header(self):
        with TemporaryDirectory() as temp:
            path = Path(temp) / "empty"
            path.write_bytes(b"")
            self.assertEqual(
                _git_blob_sha1(path),
                "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391",
            )


class HardenedPersistentDBCacheTests(unittest.TestCase):
    def _cache(self, root: Path, crypto=None):
        db_dir = root / "db"
        db_dir.mkdir()
        cache_dir = root / "cache"
        cache_dir.mkdir()
        source = db_dir / "message" / "message_1.db"
        source.parent.mkdir()
        source.write_bytes(b"encrypted-db-v1")
        wal = Path(str(source) + "-wal")
        _write_wal(wal, b"frame-one")
        crypto = crypto or FakeCrypto()
        cache = HardenedPersistentDBCache(
            {"message/message_1.db": {"enc_key": "11" * 32}},
            db_dir,
            cache_dir,
            crypto,
        )
        return cache, crypto, source, wal, cache_dir

    def test_full_build_then_incremental_wal_append(self):
        with TemporaryDirectory() as temp:
            cache, crypto, source, wal, cache_dir = self._cache(Path(temp))
            result = Path(cache.get("message/message_1.db"))
            self.assertEqual(result.read_bytes(), SQLITE_HEADER + b"encrypted-db-v1" + b"frame-one")
            self.assertEqual(crypto.full_calls, 1)
            first_end = wal.stat().st_size

            with wal.open("ab") as stream:
                stream.write(b"frame-two")
            second = Path(cache.get("message/message_1.db"))

            self.assertEqual(second, result)
            self.assertTrue(second.read_bytes().endswith(b"frame-oneframe-two"))
            self.assertEqual(crypto.full_calls, 1, "WAL growth must not trigger a full DB decrypt")
            self.assertEqual(crypto.wal_offsets, [32, first_end])

            cache_again = HardenedPersistentDBCache(
                {"message/message_1.db": {"enc_key": "11" * 32}},
                source.parent.parent,
                cache_dir,
                crypto,
            )
            unchanged = cache_again.get("message/message_1.db")
            self.assertEqual(unchanged, str(result))
            self.assertEqual(crypto.full_calls, 1)
            self.assertEqual(crypto.wal_offsets, [32, first_end])

    def test_wal_tail_change_forces_full_rebuild(self):
        with TemporaryDirectory() as temp:
            cache, crypto, source, wal, cache_dir = self._cache(Path(temp))
            first = Path(cache.get("message/message_1.db"))
            before = wal.stat()
            _write_wal(wal, b"frame-NEW")
            os.utime(wal, ns=(before.st_atime_ns, before.st_mtime_ns))
            second = Path(cache.get("message/message_1.db"))
            self.assertEqual(second, first)
            self.assertEqual(crypto.full_calls, 2)
            self.assertTrue(second.read_bytes().endswith(b"frame-NEW"))

    def test_database_replacement_with_same_size_and_mtime_forces_full_rebuild(self):
        with TemporaryDirectory() as temp:
            cache, crypto, source, wal, cache_dir = self._cache(Path(temp))
            first = Path(cache.get("message/message_1.db"))
            before = source.stat()
            replacement = source.with_name("replacement.db")
            replacement.write_bytes(b"encrypted-db-v2")
            self.assertEqual(replacement.stat().st_size, before.st_size)
            os.utime(replacement, ns=(before.st_atime_ns, before.st_mtime_ns))
            os.replace(replacement, source)
            second = Path(cache.get("message/message_1.db"))
            self.assertEqual(second, first)
            self.assertEqual(crypto.full_calls, 2)
            self.assertTrue(second.read_bytes().startswith(SQLITE_HEADER + b"encrypted-db-v2"))

    def test_source_change_during_full_decrypt_retries_before_atomic_commit(self):
        with TemporaryDirectory() as temp:
            crypto = FakeCrypto()

            def mutate_once(source, call_number):
                if call_number == 1:
                    source.write_bytes(b"encrypted-db-v2")
                    # Windows runners may expose coarse filesystem timestamp
                    # granularity; force a distinct mtime for this same-size rewrite.
                    stat = source.stat()
                    os.utime(source, ns=(stat.st_atime_ns, stat.st_mtime_ns + 5_000_000_000))

            crypto.mutate_source = mutate_once
            cache, crypto, source, wal, cache_dir = self._cache(Path(temp), crypto)
            result = Path(cache.get("message/message_1.db"))
            self.assertEqual(crypto.full_calls, 2)
            self.assertTrue(result.read_bytes().startswith(SQLITE_HEADER + b"encrypted-db-v2"))

    def test_repeated_source_changes_fail_without_publishing_partial_cache(self):
        with TemporaryDirectory() as temp:
            crypto = FakeCrypto()

            def mutate_every_time(source, call_number):
                source.write_bytes(source.read_bytes() + b"x")

            crypto.mutate_source = mutate_every_time
            cache, crypto, source, wal, cache_dir = self._cache(Path(temp), crypto)
            with self.assertRaises(CacheSourceChangedError):
                cache.get("message/message_1.db")
            self.assertFalse(cache._cache_path("message/message_1.db").exists())

    def test_corrupt_metadata_values_are_ignored_and_cache_is_rebuilt(self):
        with TemporaryDirectory() as temp:
            cache, crypto, source, wal, cache_dir = self._cache(Path(temp))
            cache.get("message/message_1.db")
            metadata = json.loads(cache._meta_file.read_text(encoding="utf-8"))
            metadata["entries"]["message/message_1.db"]["wal_s1"] = "not-an-integer"
            cache._meta_file.write_text(json.dumps(metadata), encoding="utf-8")

            reopened = HardenedPersistentDBCache(
                {"message/message_1.db": {"enc_key": "11" * 32}},
                source.parent.parent,
                cache_dir,
                crypto,
            )
            rebuilt = Path(reopened.get("message/message_1.db"))
            self.assertEqual(crypto.full_calls, 2)
            self.assertTrue(rebuilt.read_bytes().startswith(SQLITE_HEADER))

    def test_predictable_temp_symlinks_are_never_followed(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            cache, crypto, source, wal, cache_dir = self._cache(root)
            outside_cache_target = root / "outside-cache-target"
            outside_meta_target = root / "outside-meta-target"
            outside_cache_target.write_text("must remain unchanged", encoding="utf-8")
            outside_meta_target.write_text("must also remain unchanged", encoding="utf-8")

            out_path = cache._cache_path("message/message_1.db")
            stale_building = out_path.with_name(
                out_path.name + f".building.{os.getpid()}.{threading.get_ident()}"
            )
            stale_meta = cache._meta_file.with_name(
                cache._meta_file.name + f".{os.getpid()}.{threading.get_ident()}.tmp"
            )
            try:
                stale_building.symlink_to(outside_cache_target)
                stale_meta.symlink_to(outside_meta_target)
            except (OSError, NotImplementedError):
                self.skipTest("symlink creation is unavailable")

            result = Path(cache.get("message/message_1.db"))
            self.assertTrue(result.read_bytes().startswith(SQLITE_HEADER))
            self.assertEqual(outside_cache_target.read_text(encoding="utf-8"), "must remain unchanged")
            self.assertEqual(outside_meta_target.read_text(encoding="utf-8"), "must also remain unchanged")
            self.assertTrue(stale_building.is_symlink())
            self.assertTrue(stale_meta.is_symlink())

    def test_modified_plaintext_cache_is_rebuilt_before_reuse(self):
        with TemporaryDirectory() as temp:
            cache, crypto, source, wal, cache_dir = self._cache(Path(temp))
            result = Path(cache.get("message/message_1.db"))
            result.write_bytes(b"tampered plaintext cache")
            rebuilt = Path(cache.get("message/message_1.db"))
            self.assertEqual(crypto.full_calls, 2)
            self.assertTrue(rebuilt.read_bytes().startswith(SQLITE_HEADER + b"encrypted-db-v1"))

    def test_invalid_relative_key_cannot_escape_database_root(self):
        with TemporaryDirectory() as temp:
            cache, crypto, source, wal, cache_dir = self._cache(Path(temp))
            cache.update_keys({"../outside.db": {"enc_key": "11" * 32}})
            self.assertIsNone(cache.get("../outside.db"))
            self.assertEqual(crypto.full_calls, 0)

    def test_database_path_rejects_symlinked_db_shards(self):
        with TemporaryDirectory() as temp:
            cache, crypto, source, wal, cache_dir = self._cache(Path(temp))
            outside = Path(temp) / "outside.db"
            outside.write_bytes(b"not a WeChat database")
            link = source.parent / "message_2.db"
            try:
                link.symlink_to(outside)
            except (OSError, NotImplementedError):
                self.skipTest("symlink creation is unavailable")
            self.assertIsNone(cache._source_path("message/message_2.db"))
            self.assertEqual(crypto.full_calls, 0)

    def test_database_path_rejects_windows_ads_and_control_characters(self):
        with TemporaryDirectory() as temp:
            cache, crypto, source, wal, cache_dir = self._cache(Path(temp))
            self.assertIsNone(cache._source_path("message/message_1.db:secret"))
            self.assertIsNone(cache._source_path("message/message_1.db\x00"))
            self.assertEqual(crypto.full_calls, 0)

    def test_missing_key_does_not_create_plaintext_cache(self):
        with TemporaryDirectory() as temp:
            cache, crypto, source, wal, cache_dir = self._cache(Path(temp))
            cache.update_keys({})
            self.assertIsNone(cache.get("message/message_1.db"))
            self.assertEqual(crypto.full_calls, 0)

    def test_process_lock_rejects_second_collector(self):
        with TemporaryDirectory() as temp:
            lock = Path(temp) / "account" / ".reader.lock"
            with exclusive_process_lock(lock):
                with self.assertRaises(CacheBusyError):
                    with exclusive_process_lock(lock):
                        self.fail("second process lock must not be acquired")


class AccountSelectionTests(unittest.TestCase):
    def test_multiple_accounts_require_explicit_pin(self):
        crypto = SimpleNamespace(discover_all_wechat_account_dirs=lambda: [
            {"account_id": "wxid_a_1111", "username": "wxid_a", "account_dir": "/tmp/a"},
            {"account_id": "wxid_b_2222", "username": "wxid_b", "account_dir": "/tmp/b"},
        ])
        with patch.dict(os.environ, {"WECHAT_ACCOUNT": ""}, clear=False):
            with self.assertRaisesRegex(ReaderSetupError, "多个微信账号"):
                _select_account(crypto)

    def test_saved_account_pin_is_reused_when_a_second_account_appears(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            _pin_account(root, "wxid_a_1111")
            crypto = SimpleNamespace(discover_all_wechat_account_dirs=lambda: [
                {"account_id": "wxid_a_1111", "username": "wxid_a", "account_dir": str(root / "wxid_a_1111")},
                {"account_id": "wxid_b_2222", "username": "wxid_b", "account_dir": str(root / "wxid_b_2222")},
            ])
            selected_dir = root / "wxid_a_1111"
            (selected_dir / "db_storage").mkdir(parents=True)
            with patch.dict(os.environ, {"WECHAT_ACCOUNT": ""}, clear=False), patch(
                "wechat_readonly_adapter._state_root", return_value=root
            ):
                account_id, selected, account_count = _select_account(crypto)
            self.assertEqual(account_id, "wxid_a_1111")
            self.assertEqual(selected, selected_dir.resolve())
            self.assertEqual(account_count, 2)

    def test_account_pin_rejects_switching_the_shared_cursor_store(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            _pin_account(root, "wxid_a_1111")
            with self.assertRaisesRegex(ReaderSetupError, "已绑定另一个微信账号"):
                _pin_account(root, "wxid_b_2222")

    def test_explicit_account_pin_is_exact(self):
        with TemporaryDirectory() as temp:
            account_dir = Path(temp) / "wxid_b_2222"
            (account_dir / "db_storage").mkdir(parents=True)
            crypto = SimpleNamespace(discover_all_wechat_account_dirs=lambda: [
                {"account_id": "wxid_a_1111", "username": "wxid_a", "account_dir": str(Path(temp) / "wxid_a_1111")},
                {"account_id": "wxid_b_2222", "username": "wxid_b", "account_dir": str(account_dir)},
            ])
            with patch.dict(os.environ, {"WECHAT_ACCOUNT": "wxid_b_2222"}, clear=False):
                account_id, selected, account_count = _select_account(crypto)
            self.assertEqual(account_id, "wxid_b_2222")
            self.assertEqual(selected, account_dir.resolve())
            self.assertEqual(account_count, 2)


class LegacyKeyMigrationTests(unittest.TestCase):
    def test_migrate_keys_only_when_legacy_db_path_matches_selected_account(self):
        with TemporaryDirectory() as temp:
            home = Path(temp)
            legacy = home / ".wechat-cli"
            legacy.mkdir()
            account_dir = home / "xwechat_files" / "wxid_a"
            db_dir = account_dir / "db_storage"
            db_dir.mkdir(parents=True)
            state_dir = home / "new-state"
            state_dir.mkdir()
            keys_path = legacy / "all_keys.json"
            keys = {
                r"message\message_1.db": {"enc_key": "11" * 32},
                r"contact\contact.db": {"enc_key": "22" * 32},
                "_db_dir": str(db_dir),
            }
            keys_path.write_text(json.dumps(keys), encoding="utf-8")
            (legacy / "config.json").write_text(
                json.dumps({"db_dir": str(db_dir), "keys_file": str(keys_path)}),
                encoding="utf-8",
            )
            crypto = SimpleNamespace(
                strip_key_metadata=lambda value: {
                    key: item for key, item in value.items()
                    if not key.startswith("_") and isinstance(item, dict) and item.get("enc_key")
                }
            )
            with patch("pathlib.Path.home", return_value=home):
                migrated = _migrate_legacy_keys(state_dir, account_dir, crypto)
            self.assertTrue(migrated)
            copied = json.loads((state_dir / "all_keys.json").read_text(encoding="utf-8"))
            self.assertEqual(copied, {
                r"message\message_1.db": {"enc_key": "11" * 32},
                r"contact\contact.db": {"enc_key": "22" * 32},
            })

    def test_do_not_migrate_legacy_keys_for_another_account(self):
        with TemporaryDirectory() as temp:
            home = Path(temp)
            legacy = home / ".wechat-cli"
            legacy.mkdir()
            selected = home / "xwechat_files" / "wxid_b"
            (selected / "db_storage").mkdir(parents=True)
            other_db = home / "xwechat_files" / "wxid_a" / "db_storage"
            other_db.mkdir(parents=True)
            state_dir = home / "new-state"
            state_dir.mkdir()
            keys_path = legacy / "all_keys.json"
            keys_path.write_text(json.dumps({
                r"message\message_1.db": {"enc_key": "11" * 32},
                r"contact\contact.db": {"enc_key": "22" * 32},
            }), encoding="utf-8")
            (legacy / "config.json").write_text(
                json.dumps({"db_dir": str(other_db), "keys_file": str(keys_path)}),
                encoding="utf-8",
            )
            crypto = SimpleNamespace(strip_key_metadata=lambda value: value)
            with patch("pathlib.Path.home", return_value=home):
                migrated = _migrate_legacy_keys(state_dir, selected, crypto)
            self.assertFalse(migrated)
            self.assertFalse((state_dir / "all_keys.json").exists())


class LegacyMessageIdentityTests(unittest.TestCase):
    def test_legacy_key_names_are_loaded_only_for_the_matching_db_root(self):
        with TemporaryDirectory() as temp:
            home = Path(temp)
            legacy = home / ".wechat-cli"
            legacy.mkdir()
            db_dir = home / "xwechat_files" / "wxid_a" / "db_storage"
            db_dir.mkdir(parents=True)
            keys_path = legacy / "all_keys.json"
            keys_path.write_text(json.dumps({
                r"message\message_1.db": {"enc_key": "11" * 32},
                r"message\message_2.db": {"enc_key": "22" * 32},
            }), encoding="utf-8")
            (legacy / "config.json").write_text(
                json.dumps({"db_dir": str(db_dir), "keys_file": str(keys_path)}),
                encoding="utf-8",
            )
            with patch("pathlib.Path.home", return_value=home):
                result = _load_legacy_message_key_names(db_dir)
                rejected = _load_legacy_message_key_names(db_dir.parent / "other")
            self.assertEqual(result, {
                "message/message_1.db": r"message\message_1.db",
                "message/message_2.db": r"message\message_2.db",
            })
            self.assertEqual(rejected, {})

    def test_message_shard_uses_original_backslash_key_spelling_when_available(self):
        with TemporaryDirectory() as temp:
            adapter = object.__new__(WeChatReadonlyAdapter)
            adapter._legacy_cache_dir = Path(temp)
            adapter._legacy_raw_key_by_normalized = {
                "message/message_1.db": r"message\message_1.db"
            }
            table = "Msg_" + ("a" * 32)
            actual = adapter._message_shard("message/message_1.db", table)
            digest = hashlib.md5(r"message\message_1.db".encode("utf-8")).hexdigest()[:12]
            expected = str(Path(temp) / f"{digest}.db") + "/" + table
            self.assertEqual(actual, expected)


class ReaderContractTests(unittest.TestCase):
    def test_reader_emits_stable_task_event_from_readonly_sqlite(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            db_path = root / "message_1.db"
            chat_name = "电气工程课程群"
            chat_id = "course@chatroom"
            table = "Msg_" + hashlib.md5(chat_id.encode("utf-8")).hexdigest()
            sent = 1_798_000_000
            with closing(sqlite3.connect(db_path)) as conn, conn:
                conn.execute("CREATE TABLE Name2Id (user_name TEXT)")
                conn.execute(
                    "INSERT INTO Name2Id(rowid, user_name) VALUES (1, ?)",
                    ("wxid_teacher",),
                )
                conn.execute(
                    f"CREATE TABLE [{table}] (local_id INTEGER, local_type INTEGER, "
                    "create_time INTEGER, real_sender_id INTEGER, message_content TEXT, "
                    "WCDB_CT_message_content INTEGER)"
                )
                conn.execute(
                    f"INSERT INTO [{table}] VALUES (?, ?, ?, ?, ?, ?)",
                    (1, 1, sent, 1, "wxid_teacher:\n请于12月5日前提交电气实验报告", 0),
                )

            class SyntheticCache:
                def get(self, relative_path):
                    return str(db_path) if relative_path == "message/message_1.db" else None

            class SyntheticStore:
                db_dir = str(root / "account" / "db_storage")
                cache = SyntheticCache()

                def resolve_chat(self, query, limit=30):
                    return [{
                        "chat_id": chat_id,
                        "display_name": chat_name,
                        "is_group": True,
                    }]

                def _find_tables_for_chat(self, selected_chat_id):
                    return [(str(db_path), table)] if selected_chat_id == chat_id else []

                def _msg_db_keys(self):
                    return ["message/message_1.db"]

                def _load_contacts(self):
                    return {"wxid_teacher": "张老师"}, []

                def _parse_single_message(
                    self, local_id, local_type, create_time, sender_id,
                    raw_content, ct, selected_chat_id, selected_chat_name,
                    is_group, names, id_to_user, include_media=False,
                ):
                    body = str(raw_content).split(":\n", 1)[-1]
                    return {"sender": names.get("wxid_teacher", ""), "text": body}

            store_module = SimpleNamespace(
                _decompress=lambda content, ct: str(content),
                _ro_connect=lambda path: sqlite3.connect(
                    Path(path).resolve().as_uri() + "?mode=ro", uri=True
                ),
            )
            adapter = object.__new__(WeChatReadonlyAdapter)
            adapter.store = SyntheticStore()
            adapter.store_module = store_module
            adapter.parse_app_message = lambda *args, **kwargs: None
            adapter.enrich_local_attachment = lambda *args, **kwargs: args[0]
            adapter.attachment_preview = lambda *args, **kwargs: {"status": "ok", "text": ""}
            adapter.extract_https_links = lambda text: []
            adapter.classify_message = lambda *args, **kwargs: None
            adapter.fingerprint = lambda *args: "fingerprint"
            adapter.redact_message = lambda value, limit: str(value)[:limit]
            adapter.public_sender_name = lambda value: value
            adapter.bridge_error = RuntimeError
            adapter.config_rules = {}
            adapter.max_rows = 1500
            adapter.page_size = 10
            adapter._legacy_cache_dir = root / "legacy-cache"
            adapter._legacy_raw_key_by_normalized = {}
            adapter._secret = b"test-secret"

            before = db_path.stat()
            events = list(adapter.reader(chat_name, sent - 1))
            after = db_path.stat()

            self.assertEqual(len(events), 1)
            self.assertEqual(events[0]["kind"], "text")
            self.assertEqual(events[0]["senderName"], "张老师")
            self.assertEqual(events[0]["senderIdentity"], "wxid_teacher")
            self.assertEqual(events[0]["text"], "请于12月5日前提交电气实验报告")
            legacy_name = hashlib.md5(b"message/message_1.db").hexdigest()[:12] + ".db"
            self.assertEqual(
                events[0]["shard"],
                str(root / "legacy-cache" / legacy_name) + "/" + table,
            )
            self.assertEqual((before.st_size, before.st_mtime_ns), (after.st_size, after.st_mtime_ns))


if __name__ == "__main__":
    unittest.main()
