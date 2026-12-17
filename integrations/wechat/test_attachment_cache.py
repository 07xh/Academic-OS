"""Synthetic tests for the local attachment preview cache."""
from __future__ import annotations

import base64
import json
import os
import time
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch

from attachment_cache import (
    AttachmentPreviewCache,
    CACHE_MAX_ENTRIES,
    CACHE_SCHEMA,
    CACHE_TTL_SECONDS,
    EXTRACTOR_REVISION,
)


def _seal(value: bytes) -> str:
    # Test codec only. Production passes the Windows DPAPI seal/open helpers.
    return base64.b64encode(value).decode("ascii")


def _unseal(value: str) -> bytes:
    return base64.b64decode(value.encode("ascii"), validate=True)


def _sanitise(value: str) -> str:
    return value.replace("13812345678", "[电话]")[:320]


class AttachmentPreviewCacheTests(TestCase):
    def test_unchanged_file_reuses_encrypted_redacted_preview(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            source = root / "assignment.txt"
            cache_path = root / "cache.json"
            source.write_text("请联系 13812345678 提交实验报告", encoding="utf-8")
            calls = []

            def extract(path, extension):
                calls.append((str(path), extension))
                return {"status": "ok", "text": "请联系 13812345678 提交实验报告"}

            first_cache = AttachmentPreviewCache(
                cache_path, b"test-secret", seal=_seal, unseal=_unseal
            )
            first = first_cache.get(source, "txt", extract, _sanitise)
            self.assertTrue(first_cache.save())

            stored = cache_path.read_text(encoding="utf-8")
            self.assertNotIn("13812345678", stored)
            self.assertNotIn("请联系", stored)

            second_cache = AttachmentPreviewCache(
                cache_path, b"test-secret", seal=_seal, unseal=_unseal
            )
            second = second_cache.get(source, "txt", extract, _sanitise)
            self.assertEqual(first, second)
            self.assertEqual(len(calls), 1)
            self.assertEqual(second_cache.hits, 1)
            self.assertEqual(second_cache.parses, 0)

    def test_symlinked_attachment_is_rejected_before_extraction(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            target = root / "real.txt"
            target.write_text("private target", encoding="utf-8")
            link = root / "attachment.txt"
            try:
                link.symlink_to(target)
            except (OSError, NotImplementedError):
                self.skipTest("symlink creation is unavailable")
            calls = []
            cache = AttachmentPreviewCache(
                root / "cache.json", b"test-secret", seal=_seal, unseal=_unseal
            )
            with self.assertRaises(ValueError):
                cache.get(
                    link, "txt",
                    lambda *_: calls.append(1) or {"status": "ok", "text": "unexpected"},
                    _sanitise,
                )
            self.assertEqual(calls, [])

    def test_symlinked_cache_file_is_not_read_or_overwritten(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            target = root / "unrelated.json"
            original = '{"unrelated":"do not overwrite"}'
            target.write_text(original, encoding="utf-8")
            cache_path = root / "cache.json"
            try:
                cache_path.symlink_to(target)
            except (OSError, NotImplementedError):
                self.skipTest("symlink creation is unavailable")
            cache = AttachmentPreviewCache(
                cache_path, b"test-secret", seal=_seal, unseal=_unseal
            )
            self.assertFalse(cache.entries)
            cache.dirty = True
            self.assertFalse(cache.save())
            self.assertEqual(target.read_text(encoding="utf-8"), original)

    def test_mtime_change_invalidates_cache(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            source = root / "assignment.txt"
            source.write_text("first", encoding="utf-8")
            calls = []

            def extract(path, extension):
                calls.append(source.read_text(encoding="utf-8"))
                return {"status": "ok", "text": calls[-1]}

            cache = AttachmentPreviewCache(
                root / "cache.json", b"test-secret", seal=_seal, unseal=_unseal
            )
            cache.get(source, "txt", extract, _sanitise)
            cache.save()
            before = source.stat()
            source.write_text("second", encoding="utf-8")
            os.utime(source, ns=(before.st_atime_ns, before.st_mtime_ns + 2_000_000_000))
            result = cache.get(source, "txt", extract, _sanitise)
            self.assertEqual(calls, ["first", "second"])
            self.assertEqual(result["text"], "second")
            self.assertEqual(cache.parses, 2)

    def test_size_change_invalidates_cache_even_when_mtime_is_preserved(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            source = root / "assignment.txt"
            source.write_text("a", encoding="utf-8")
            calls = []

            def extract(path, extension):
                calls.append(source.read_text(encoding="utf-8"))
                return {"status": "ok", "text": calls[-1]}

            cache = AttachmentPreviewCache(
                root / "cache.json", b"test-secret", seal=_seal, unseal=_unseal
            )
            cache.get(source, "txt", extract, _sanitise)
            cache.save()
            before = source.stat()
            source.write_text("longer", encoding="utf-8")
            os.utime(source, ns=(before.st_atime_ns, before.st_mtime_ns))
            result = cache.get(source, "txt", extract, _sanitise)
            self.assertEqual(calls, ["a", "longer"])
            self.assertEqual(result["text"], "longer")

    def test_transient_failures_are_not_cached(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            source = root / "assignment.pdf"
            source.write_bytes(b"pdf")
            calls = []

            def extract(path, extension):
                calls.append(1)
                return {"status": "dependency_missing", "text": ""}

            cache = AttachmentPreviewCache(
                root / "cache.json", b"test-secret", seal=_seal, unseal=_unseal
            )
            cache.get(source, "pdf", extract, _sanitise)
            cache.get(source, "pdf", extract, _sanitise)
            self.assertEqual(len(calls), 2)
            self.assertFalse(cache.entries)

    def test_corrupt_cache_is_ignored_and_rebuilt(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            source = root / "assignment.txt"
            source.write_text("hello", encoding="utf-8")
            cache_path = root / "cache.json"
            cache_path.write_text("{broken", encoding="utf-8")
            calls = []

            def extract(path, extension):
                calls.append(1)
                return {"status": "ok", "text": "hello"}

            cache = AttachmentPreviewCache(
                cache_path, b"test-secret", seal=_seal, unseal=_unseal
            )
            result = cache.get(source, "txt", extract, _sanitise)
            self.assertEqual(result["text"], "hello")
            self.assertEqual(len(calls), 1)
            self.assertTrue(cache.save())
            self.assertEqual(json.loads(cache_path.read_text())["schema"], CACHE_SCHEMA)

    def test_file_changed_during_extraction_does_not_return_old_preview(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            source = root / "assignment.txt"
            source.write_text("first", encoding="utf-8")
            calls = []

            def extract(path, extension):
                calls.append(1)
                value = source.read_text(encoding="utf-8")
                if len(calls) == 1:
                    source.write_text("changed while reading", encoding="utf-8")
                    changed = source.stat()
                    os.utime(
                        source,
                        ns=(changed.st_atime_ns, changed.st_mtime_ns + 2_000_000_000),
                    )
                return {"status": "ok", "text": value}

            cache = AttachmentPreviewCache(
                root / "cache.json", b"test-secret", seal=_seal, unseal=_unseal
            )
            first = cache.get(source, "txt", extract, _sanitise)
            second = cache.get(source, "txt", extract, _sanitise)
            self.assertEqual(first, {"status": "read_error", "text": ""})
            self.assertEqual(second["text"], "changed while reading")
            self.assertEqual(len(calls), 2)

    def test_cache_is_bounded(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            cache_path = root / "cache.json"
            base_time = int(time.time()) - CACHE_MAX_ENTRIES - 20
            entries = {
                f"key-{index:04d}-" + "x" * 40: {
                    "status": "ok",
                    "previewDpapi": "",
                    "cachedAt": base_time + index,
                }
                for index in range(CACHE_MAX_ENTRIES + 10)
            }
            cache_path.write_text(
                json.dumps({"schema": CACHE_SCHEMA, "extractorRevision": EXTRACTOR_REVISION, "entries": entries}),
                encoding="utf-8",
            )
            cache = AttachmentPreviewCache(
                cache_path, b"test-secret", seal=_seal, unseal=_unseal
            )
            self.assertEqual(len(cache.entries), CACHE_MAX_ENTRIES)
            self.assertTrue(cache.dirty)

    def test_expired_entry_is_ignored_in_long_running_instance(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            source = root / "sample.txt"
            source.write_text("sample", encoding="utf-8")
            now = [10000000]
            calls = []

            def extract(path, extension):
                calls.append(1)
                return {"status": "ok", "text": "sample"}

            cache = AttachmentPreviewCache(root / "cache.json", b"test-secret",
                seal=_seal, unseal=_unseal, clock=lambda: now[0])
            cache.get(source, "txt", extract, _sanitise)
            now[0] += CACHE_TTL_SECONDS + 1
            cache.get(source, "txt", extract, _sanitise)
            self.assertEqual(len(calls), 2)
            self.assertEqual(cache.hits, 0)

    def test_nonfinite_cache_timestamp_is_discarded(self):
        with TemporaryDirectory() as temp:
            path = Path(temp) / "cache.json"
            path.write_text(json.dumps({"schema": CACHE_SCHEMA, "extractorRevision": EXTRACTOR_REVISION, "entries": {
                "x" * 43: {"status": "ok", "previewDpapi": "", "cachedAt": float("inf")}
            }}), encoding="utf-8")
            cache = AttachmentPreviewCache(path, b"test-secret", seal=_seal, unseal=_unseal)
            self.assertFalse(cache.entries)
            self.assertTrue(cache.dirty)


    def test_large_cache_file_is_ignored_and_can_be_rebuilt(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            path = root / "cache.json"
            source = root / "sample.txt"
            source.write_text("当前摘要", encoding="utf-8")
            cache = AttachmentPreviewCache(path, b"test-secret", seal=_seal, unseal=_unseal)
            cache.get(source, "txt", lambda *_: {"status": "ok", "text": "旧摘要"}, _sanitise)
            self.assertTrue(cache.save())

            with patch("attachment_cache.CACHE_MAX_FILE_BYTES", path.stat().st_size - 1):
                rebuilt = AttachmentPreviewCache(path, b"test-secret", seal=_seal, unseal=_unseal)
                result = rebuilt.get(
                    source, "txt", lambda *_: {"status": "ok", "text": "当前摘要"}, _sanitise
                )
            self.assertEqual(result["text"], "当前摘要")
            self.assertEqual(rebuilt.hits, 0)
            self.assertTrue(rebuilt.save())

    def test_save_leaves_unrelated_temporary_file_alone(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            path = root / "cache.json"
            unrelated = root / f"cache.json.{os.getpid()}.tmp"
            unrelated.write_text("其他操作留下的文件", encoding="utf-8")
            source = root / "sample.txt"
            source.write_text("摘要", encoding="utf-8")
            cache = AttachmentPreviewCache(path, b"test-secret", seal=_seal, unseal=_unseal)
            cache.get(source, "txt", lambda *_: {"status": "ok", "text": "摘要"}, _sanitise)

            self.assertTrue(cache.save())
            self.assertEqual(unrelated.read_text(encoding="utf-8"), "其他操作留下的文件")
            self.assertEqual(set(root.iterdir()), {source, path, unrelated})


    def test_replaced_file_with_same_size_and_mtime_rebuilds_preview(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            original = root / "notice.txt"
            original.write_text("old", encoding="utf-8")
            cache = AttachmentPreviewCache(root / "cache.json", b"test-secret", seal=_seal, unseal=_unseal)

            def extract(path, extension):
                return {"status": "ok", "text": path.read_text(encoding="utf-8")}

            self.assertEqual(cache.get(original, "txt", extract, _sanitise)["text"], "old")
            before = original.stat()
            replacement = root / "new-download.txt"
            replacement.write_text("new", encoding="utf-8")
            os.utime(replacement, ns=(before.st_atime_ns, before.st_mtime_ns))
            replacement.replace(original)
            self.assertEqual(original.stat().st_size, before.st_size)
            self.assertEqual(original.stat().st_mtime_ns, before.st_mtime_ns)
            self.assertEqual(cache.get(original, "txt", extract, _sanitise)["text"], "new")
            self.assertEqual(cache.hits, 0)

    def test_previous_parser_revision_is_not_retained_on_save(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            path = root / "cache.json"
            source = root / "notice.txt"
            source.write_text("摘要", encoding="utf-8")
            cache = AttachmentPreviewCache(path, b"test-secret", seal=_seal, unseal=_unseal)
            cache.get(source, "txt", lambda *_: {"status": "ok", "text": "旧摘要"}, _sanitise)
            self.assertTrue(cache.save())
            previous = json.loads(path.read_text(encoding="utf-8"))
            for old_revision in (None, "previous-parser"):
                with self.subTest(revision=old_revision):
                    payload = dict(previous)
                    if old_revision is None:
                        payload.pop("extractorRevision", None)
                    else:
                        payload["extractorRevision"] = old_revision
                    path.write_text(json.dumps(payload), encoding="utf-8")

                    cache = AttachmentPreviewCache(path, b"test-secret", seal=_seal, unseal=_unseal)
                    self.assertFalse(cache.entries)
                    self.assertTrue(cache.save())
                    saved = json.loads(path.read_text(encoding="utf-8"))
                    self.assertEqual(saved["extractorRevision"], EXTRACTOR_REVISION)
                    self.assertEqual(saved["entries"], {})


if __name__ == "__main__":
    import unittest
    unittest.main()
