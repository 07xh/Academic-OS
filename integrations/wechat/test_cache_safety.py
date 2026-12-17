"""Synthetic tests for the process-safe adapter around wechat-cli-plus 0.2.4."""
import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from cache_safety import (
    CacheBusyError,
    CacheCleanupError,
    cache_directory,
    cleanup_decrypted_cache,
    ephemeral_cache_lock,
    exclusive_cache_lock,
    install_upstream_cache,
)
from wechat_cli.core import context as context_module
from wechat_cli.core import db_cache


class CacheSafetyTests(unittest.TestCase):
    def setUp(self):
        self.original_context_cache = context_module.DBCache
        self.original_cache_dir = db_cache.DBCache.CACHE_DIR
        self.original_mtime_file = db_cache.DBCache.MTIME_FILE
        self.temp = TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.db_dir = self.root / "wechat" / "db_storage"
        (self.db_dir / "message").mkdir(parents=True)
        self.db_path = self.db_dir / "message" / "message_1.db"
        self.db_path.write_bytes(b"encrypted-db-v1")

    def tearDown(self):
        context_module.DBCache = self.original_context_cache
        db_cache.DBCache.CACHE_DIR = self.original_cache_dir
        db_cache.DBCache.MTIME_FILE = self.original_mtime_file
        self.temp.cleanup()

    def install(self):
        return install_upstream_cache(self.db_dir, cache_root=self.root / "cache")

    def fake_decrypt(self, source, destination, _key):
        Path(destination).write_bytes(b"decrypted:" + Path(source).read_bytes())

    def test_cache_namespace_isolated_by_canonical_database_directory(self):
        root = self.root / "cache"
        first = cache_directory(self.root / "account-a" / "db_storage", root)
        same = cache_directory(self.root / "account-a" / "nested" / ".." / "db_storage", root)
        second = cache_directory(self.root / "account-b" / "db_storage", root)
        self.assertEqual(first, same)
        self.assertNotEqual(first, second)

    def test_lock_rejects_a_second_process_and_releases_after_exit(self):
        directory = self.root / "cache"
        probe = (
            "import sys\n"
            "from cache_safety import CacheBusyError, exclusive_cache_lock\n"
            "try:\n"
            "    with exclusive_cache_lock(sys.argv[1]):\n"
            "        print('ACQUIRED')\n"
            "except CacheBusyError:\n"
            "    print('BUSY')\n"
        )
        with exclusive_cache_lock(directory):
            result = subprocess.run(
                [sys.executable, "-c", probe, str(directory)],
                cwd=Path(__file__).parent,
                capture_output=True,
                text=True,
                timeout=15,
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(result.stdout.strip(), "BUSY")
        with exclusive_cache_lock(directory):
            pass

    def test_cache_hit_is_reused_within_run_then_plaintext_is_removed(self):
        directory = self.install()
        self.assertEqual(db_cache.DBCache.CACHE_DIR, self.original_cache_dir)
        self.assertEqual(db_cache.DBCache.MTIME_FILE, self.original_mtime_file)
        calls = []

        def decrypt(source, destination, key):
            calls.append(source)
            self.fake_decrypt(source, destination, key)

        with ephemeral_cache_lock(directory):
            with (
                patch.object(db_cache, "get_key_info", return_value={"enc_key": "00" * 32}),
                patch.object(db_cache, "full_decrypt", side_effect=decrypt),
                patch.object(db_cache, "decrypt_wal", return_value=0),
            ):
                first = context_module.DBCache([], str(self.db_dir))
                path = first.get("message/message_1.db")
                self.assertEqual(first.get("message/message_1.db"), path)
                second = context_module.DBCache([], str(self.db_dir))
                self.assertEqual(second.get("message/message_1.db"), path)

            self.assertEqual(len(calls), 1)
            self.assertEqual(Path(path).read_bytes(), b"decrypted:encrypted-db-v1")
            metadata = Path(context_module.DBCache.MTIME_FILE)
            self.assertEqual(json.loads(metadata.read_text(encoding="utf-8"))["message/message_1.db"]["db_sig"][2],
                             len(b"encrypted-db-v1"))
            self.assertFalse(metadata.with_name(metadata.name + ".tmp").exists())

        self.assertFalse(Path(path).exists())
        self.assertFalse(metadata.exists())
        self.assertTrue((directory / ".collector.lock").exists())

    def test_ephemeral_cache_lock_purges_files_after_exception(self):
        directory = self.root / "cache" / "xiaoxu" / "test"
        with self.assertRaisesRegex(RuntimeError, "synthetic collector failure"):
            with ephemeral_cache_lock(directory):
                (directory / "message.db").write_bytes(b"plaintext database")
                (directory / "_mtimes.json").write_text("{}", encoding="utf-8")
                (directory / "message.db.building").write_bytes(b"partial plaintext")
                raise RuntimeError("synthetic collector failure")

        self.assertEqual(
            [entry.name for entry in directory.iterdir()],
            [".collector.lock"],
        )

    def test_cleanup_refuses_unexpected_subdirectories(self):
        directory = self.root / "cache" / "xiaoxu" / "test"
        with exclusive_cache_lock(directory):
            (directory / "unexpected").mkdir()
            with self.assertRaises(CacheCleanupError):
                cleanup_decrypted_cache(directory)

    def test_db_change_during_decrypt_retries_before_publishing_cache(self):
        self.install()
        calls = []

        def changing_decrypt(source, destination, key):
            calls.append(Path(source).read_bytes())
            self.fake_decrypt(source, destination, key)
            if len(calls) == 1:
                source_path = Path(source)
                source_path.write_bytes(b"encrypted-db-v2")
                # Windows filesystems/runners can expose coarse timestamp
                # granularity; make the same-size rewrite observable to the
                # stat-based source signature used by this compatibility adapter.
                stat = source_path.stat()
                os.utime(
                    source_path,
                    ns=(stat.st_atime_ns, stat.st_mtime_ns + 5_000_000_000),
                )

        with patch.object(db_cache, "get_key_info", return_value={"enc_key": "00" * 32}), \
             patch.object(db_cache, "full_decrypt", side_effect=changing_decrypt), \
             patch.object(db_cache, "decrypt_wal", return_value=0):
            cache = context_module.DBCache([], str(self.db_dir))
            path = cache.get("message/message_1.db")

        self.assertEqual(calls, [b"encrypted-db-v1", b"encrypted-db-v2"])
        self.assertEqual(Path(path).read_bytes(), b"decrypted:encrypted-db-v2")

    def test_wal_change_invalidates_cached_database(self):
        self.install()
        calls = []
        wal_path = Path(str(self.db_path) + "-wal")

        def decrypt(source, destination, key):
            calls.append(source)
            self.fake_decrypt(source, destination, key)

        def apply_wal(wal, destination, _key):
            with open(destination, "ab") as output:
                output.write(b":wal:" + Path(wal).read_bytes())

        with patch.object(db_cache, "get_key_info", return_value={"enc_key": "00" * 32}), \
             patch.object(db_cache, "full_decrypt", side_effect=decrypt), \
             patch.object(db_cache, "decrypt_wal", side_effect=apply_wal):
            cache = context_module.DBCache([], str(self.db_dir))
            first = cache.get("message/message_1.db")
            wal_path.write_bytes(b"wal-v1")
            second = cache.get("message/message_1.db")

        self.assertEqual(len(calls), 2)
        self.assertEqual(first, second)
        self.assertTrue(Path(second).read_bytes().endswith(b":wal:wal-v1"))

    def test_failed_rebuild_does_not_replace_last_good_cache(self):
        self.install()
        with patch.object(db_cache, "get_key_info", return_value={"enc_key": "00" * 32}), \
             patch.object(db_cache, "full_decrypt", side_effect=self.fake_decrypt), \
             patch.object(db_cache, "decrypt_wal", return_value=0):
            cache = context_module.DBCache([], str(self.db_dir))
            path = cache.get("message/message_1.db")
            original = Path(path).read_bytes()

        self.db_path.write_bytes(b"encrypted-db-v2")

        def interrupted(_source, destination, _key):
            Path(destination).write_bytes(b"partial-decrypt")
            raise OSError("synthetic interrupted decrypt")

        with patch.object(db_cache, "get_key_info", return_value={"enc_key": "00" * 32}), \
             patch.object(db_cache, "full_decrypt", side_effect=interrupted), \
             patch.object(db_cache, "decrypt_wal", return_value=0):
            with self.assertRaisesRegex(OSError, "synthetic interrupted"):
                cache.get("message/message_1.db")

        self.assertEqual(Path(path).read_bytes(), original)
        self.assertFalse(Path(path + ".building").exists())

    def test_corrupt_cache_index_is_ignored_and_rebuilt(self):
        directory = self.install()
        directory.mkdir(parents=True, exist_ok=True)
        (directory / "_mtimes.json").write_text("{broken", encoding="utf-8")
        with patch.object(db_cache, "get_key_info", return_value={"enc_key": "00" * 32}), \
             patch.object(db_cache, "full_decrypt", side_effect=self.fake_decrypt), \
             patch.object(db_cache, "decrypt_wal", return_value=0):
            cache = context_module.DBCache([], str(self.db_dir))
            path = cache.get("message/message_1.db")
        self.assertEqual(Path(path).read_bytes(), b"decrypted:encrypted-db-v1")
        self.assertEqual(json.loads((directory / "_mtimes.json").read_text(encoding="utf-8")).keys(),
                         {"message/message_1.db"})


if __name__ == "__main__":
    unittest.main()
