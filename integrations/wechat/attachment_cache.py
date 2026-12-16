"""本机附件摘要缓存。

仅缓存脱敏后的短摘要；摘要使用当前 Windows 用户的 DPAPI 加密。
缓存键使用本机 HMAC，不在缓存文件中保存原始附件路径。
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import time
from pathlib import Path
from tempfile import NamedTemporaryFile
from typing import Callable

CACHE_SCHEMA = "xiaoxu-attachment-preview-cache-v1"
EXTRACTOR_REVISION = "attachment-text-v4"
CACHE_TTL_SECONDS = 90 * 24 * 60 * 60
CACHE_MAX_ENTRIES = 2048
CACHE_MAX_FILE_BYTES = 16 * 1024 * 1024
TRANSIENT_STATUSES = frozenset({
    "dependency_missing",
    "read_error",
    "local_missing",
})


class AttachmentPreviewCache:
    """Cache bounded, redacted attachment previews by file identity."""

    def __init__(
        self,
        path: str | Path,
        secret: bytes,
        *,
        seal: Callable[[bytes], str],
        unseal: Callable[[str], bytes],
        clock: Callable[[], float] | None = None,
    ) -> None:
        self.path = Path(path)
        self.secret = bytes(secret)
        self.seal = seal
        self.unseal = unseal
        self.clock = clock or time.time
        self.entries: dict[str, dict] = {}
        self.dirty = False
        self.hits = 0
        self.parses = 0
        self._load()

    def _identity(self, path: str | Path, extension: str) -> tuple[str, tuple]:
        file_path = Path(path)
        stat = file_path.stat()
        if not file_path.is_file():
            raise FileNotFoundError(str(file_path))
        mtime_ns = int(getattr(stat, "st_mtime_ns", int(stat.st_mtime * 1_000_000_000)))
        size = int(stat.st_size)
        ext = str(extension or file_path.suffix.lstrip(".")).lower().lstrip(".")
        canonical_path = os.path.normcase(os.path.realpath(os.fspath(file_path)))
        identity = (
            EXTRACTOR_REVISION,
            canonical_path,
            str(mtime_ns),
            str(size),
            ext,
        )
        payload = "\x1f".join(identity).encode("utf-8")
        digest = hmac.new(self.secret, payload, hashlib.sha256).digest()
        key = base64.urlsafe_b64encode(digest).rstrip(b"=").decode("ascii")
        return key, (mtime_ns, size, ext)

    def _load(self) -> None:
        try:
            with self.path.open("rb") as stream:
                raw = stream.read(CACHE_MAX_FILE_BYTES + 1)
            if len(raw) > CACHE_MAX_FILE_BYTES:
                return
            payload = json.loads(raw.decode("utf-8"))
        except (OSError, ValueError, RecursionError):
            return
        if not isinstance(payload, dict) or payload.get("schema") != CACHE_SCHEMA:
            return
        raw_entries = payload.get("entries")
        if not isinstance(raw_entries, dict):
            return

        now = int(self.clock())
        for key, entry in raw_entries.items():
            if (
                not isinstance(key, str)
                or not 32 <= len(key) <= 64
                or not isinstance(entry, dict)
                or not isinstance(entry.get("status"), str)
                or len(entry["status"]) > 64
                or not isinstance(entry.get("previewDpapi", ""), str)
            ):
                self.dirty = True
                continue
            try:
                cached_at = int(entry.get("cachedAt", 0))
            except (TypeError, ValueError, OverflowError):
                self.dirty = True
                continue
            if not self._is_fresh(cached_at, now):
                self.dirty = True
                continue
            if entry["status"] in TRANSIENT_STATUSES:
                self.dirty = True
                continue
            self.entries[key] = {
                "status": entry["status"],
                "previewDpapi": entry.get("previewDpapi", ""),
                "cachedAt": cached_at,
            }

        if len(self.entries) > CACHE_MAX_ENTRIES:
            self._trim()

    @staticmethod
    def _is_fresh(cached_at: int, now: int) -> bool:
        return 0 < cached_at <= now + 300 and now - cached_at <= CACHE_TTL_SECONDS

    @staticmethod
    def _normalise_result(result: dict, sanitizer: Callable[[str], str]) -> dict:
        if not isinstance(result, dict):
            return {"status": "read_error", "text": ""}
        status = str(result.get("status") or "read_error")[:64]
        text = result.get("text")
        preview = sanitizer(text if isinstance(text, str) else "")
        return {"status": status, "text": preview}

    def get(
        self,
        path: str | Path,
        extension: str,
        extractor: Callable[[str | Path, str], dict],
        sanitizer: Callable[[str], str],
    ) -> dict:
        try:
            key, _ = self._identity(path, extension)
        except OSError:
            self.parses += 1
            return self._normalise_result(extractor(path, extension), sanitizer)

        entry = self.entries.get(key)
        if entry is not None and not self._is_fresh(entry["cachedAt"], int(self.clock())):
            self.entries.pop(key, None)
            self.dirty = True
            entry = None
        if entry is not None:
            try:
                encrypted = entry.get("previewDpapi", "")
                preview = self.unseal(encrypted).decode("utf-8") if encrypted else ""
                current_key, _ = self._identity(path, extension)
                if current_key == key:
                    self.hits += 1
                    return {"status": entry["status"], "text": preview}
            except Exception:
                # A stale/corrupt DPAPI entry is only a cache miss; it must
                # never prevent the underlying attachment from being read.
                pass
            self.entries.pop(key, None)
            self.dirty = True

        self.parses += 1
        result = self._normalise_result(extractor(path, extension), sanitizer)
        if result["status"] in TRANSIENT_STATUSES:
            return result

        try:
            current_key, _ = self._identity(path, extension)
            if current_key == key:
                preview_dpapi = self.seal(result["text"].encode("utf-8")) if result["text"] else ""
                self.entries[key] = {
                    "status": result["status"],
                    "previewDpapi": preview_dpapi,
                    "cachedAt": int(self.clock()),
                }
                self.dirty = True
                self._trim()
        except Exception:
            # Caching is an optimization. DPAPI or filesystem failures must
            # not turn a successful read into a failed collection.
            pass
        return result

    def _trim(self) -> None:
        if len(self.entries) <= CACHE_MAX_ENTRIES:
            return
        newest = sorted(
            self.entries.items(),
            key=lambda item: int(item[1].get("cachedAt", 0)),
            reverse=True,
        )[:CACHE_MAX_ENTRIES]
        self.entries = dict(newest)
        self.dirty = True

    def save(self) -> bool:
        if not self.dirty:
            return True
        temporary = None
        try:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            with NamedTemporaryFile(
                mode="w", encoding="utf-8", dir=self.path.parent,
                prefix=f"{self.path.name}.", suffix=".tmp", delete=False,
            ) as stream:
                temporary = Path(stream.name)
                json.dump(
                    {"schema": CACHE_SCHEMA, "entries": self.entries},
                    stream,
                    ensure_ascii=False,
                    separators=(",", ":"),
                )
                if stream.tell() > CACHE_MAX_FILE_BYTES:
                    return False
            os.replace(temporary, self.path)
            self.dirty = False
            return True
        except OSError:
            return False
        finally:
            try:
                if temporary is not None:
                    temporary.unlink(missing_ok=True)
            except OSError:
                pass
