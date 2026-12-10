"""Process-safe cache hardening for the pinned wechat-cli-plus 0.2.4 reader.

The upstream reader remains responsible for key lookup and SQLCipher/WAL
cryptography. This adapter only isolates cache identity, serializes collector
processes, validates source snapshots, and commits decrypted cache files
atomically.
"""
from __future__ import annotations

from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
import tempfile


UPSTREAM_CACHE_SCHEMA = "wechat-cli-plus-0.2.4"


class CacheBusyError(RuntimeError):
    """Another Xiaoxu collector process currently owns this cache."""


class CacheSourceChangedError(RuntimeError):
    """The encrypted DB/WAL changed repeatedly while a stable cache was built."""


def cache_directory(db_dir, cache_root=None) -> Path:
    """Return a cache directory isolated by canonical source DB path and reader version."""
    source = os.path.normcase(os.path.realpath(os.path.abspath(os.fspath(db_dir))))
    identity = (UPSTREAM_CACHE_SCHEMA + "\0" + source).encode("utf-8", "surrogatepass")
    digest = hashlib.sha256(identity).hexdigest()[:24]
    root = Path(cache_root) if cache_root is not None else Path(tempfile.gettempdir()) / "wechat_cli_cache"
    return root / "xiaoxu" / digest


@contextmanager
def exclusive_cache_lock(cache_dir):
    """Acquire a non-blocking process lock for one source database cache."""
    directory = Path(cache_dir)
    directory.mkdir(parents=True, exist_ok=True)
    lock_path = directory / ".collector.lock"
    with lock_path.open("a+b") as stream:
        if os.name == "nt":
            import msvcrt

            stream.seek(0, os.SEEK_END)
            if stream.tell() == 0:
                stream.write(b"\\0")
                stream.flush()
            stream.seek(0)
            try:
                msvcrt.locking(stream.fileno(), msvcrt.LK_NBLCK, 1)
            except OSError as exc:
                raise CacheBusyError("another collector owns this cache") from exc
            def unlock():
                stream.seek(0)
                msvcrt.locking(stream.fileno(), msvcrt.LK_UNLCK, 1)
        elif os.name == "posix":
            import fcntl

            try:
                fcntl.flock(stream.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError as exc:
                raise CacheBusyError("another collector owns this cache") from exc
            unlock = lambda: fcntl.flock(stream.fileno(), fcntl.LOCK_UN)
        else:
            raise RuntimeError("unsupported platform for process-safe cache locking")
        try:
            yield
        finally:
            unlock()


class CacheCleanupError(RuntimeError):
    """A decrypted cache file could not be safely removed."""


def cleanup_decrypted_cache(cache_dir):
    """Remove every plaintext cache artifact while the caller owns the cache lock.

    The lock file itself is deliberately preserved: deleting it while another
    process may be opening the same lock path would create a split-lock race.
    The cache format is flat; unexpected subdirectories fail closed.
    """
    directory = Path(cache_dir)
    if not directory.exists():
        return
    lock_path = directory / ".collector.lock"
    if not lock_path.is_file():
        raise CacheCleanupError("cache lock is missing; refusing unlocked cleanup")

    for entry in directory.iterdir():
        if entry == lock_path:
            continue
        try:
            if entry.is_symlink() or entry.is_file():
                entry.unlink()
            else:
                raise CacheCleanupError(
                    f"unexpected directory in decrypted cache: {entry.name}"
                )
        except CacheCleanupError:
            raise
        except OSError as exc:
            raise CacheCleanupError(
                f"unable to remove decrypted cache file: {entry.name}"
            ) from exc

    remaining = [entry.name for entry in directory.iterdir() if entry != lock_path]
    if remaining:
        raise CacheCleanupError("decrypted cache remains after cleanup")


@contextmanager
def ephemeral_cache_lock(cache_dir):
    """Serialize a collector run and purge plaintext cache before releasing its lock."""
    with exclusive_cache_lock(cache_dir):
        try:
            yield
        finally:
            cleanup_decrypted_cache(cache_dir)


def install_upstream_cache(db_dir, cache_root=None):
    """Install a hardened DBCache adapter into wechat-cli-plus AppContext."""
    from wechat_cli.core import context as context_module
    from wechat_cli.core import db_cache

    directory = cache_directory(db_dir, cache_root=cache_root)
    class SafeDBCache(db_cache.DBCache):
        CACHE_DIR = os.fspath(directory)
        MTIME_FILE = os.fspath(directory / "_mtimes.json")

        @staticmethod
        def _file_signature(path):
            try:
                stat = os.stat(path)
            except FileNotFoundError:
                return None
            return (
                int(stat.st_dev),
                int(stat.st_ino),
                int(stat.st_size),
                int(stat.st_mtime_ns),
                int(stat.st_ctime_ns),
            )

        def _source_path(self, rel_key):
            if not isinstance(rel_key, str) or not rel_key:
                return None
            normalized = rel_key.replace("\\", "/")
            if normalized.startswith("/") or any(part in ("", ".", "..") for part in normalized.split("/")):
                return None
            base = os.path.realpath(os.path.abspath(self._db_dir))
            candidate = os.path.realpath(os.path.join(base, *normalized.split("/")))
            try:
                if os.path.commonpath((base, candidate)) != base:
                    return None
            except ValueError:
                return None
            return candidate

        def _load_persistent_cache(self):
            try:
                with open(self.MTIME_FILE, encoding="utf-8") as stream:
                    saved = json.load(stream)
            except (FileNotFoundError, OSError, ValueError):
                return
            if not isinstance(saved, dict):
                return
            for rel_key, info in saved.items():
                if not isinstance(info, dict):
                    continue
                db_path = self._source_path(rel_key)
                if db_path is None:
                    continue
                expected_path = self._cache_path(rel_key)
                saved_path = info.get("path")
                db_sig = info.get("db_sig")
                wal_sig = info.get("wal_sig")
                if not isinstance(saved_path, str) or os.path.normcase(os.path.abspath(saved_path)) != os.path.normcase(os.path.abspath(expected_path)):
                    continue
                if not isinstance(db_sig, list) or len(db_sig) != 5:
                    continue
                if wal_sig is not None and (not isinstance(wal_sig, list) or len(wal_sig) != 5):
                    continue
                current_db = self._file_signature(db_path)
                current_wal = self._file_signature(db_path + "-wal")
                if (current_db is not None and tuple(db_sig) == current_db
                        and (tuple(wal_sig) if wal_sig is not None else None) == current_wal
                        and os.path.isfile(expected_path)):
                    self._cache[rel_key] = (current_db, current_wal, expected_path)

        def _save_persistent_cache(self):
            data = {}
            for rel_key, (db_sig, wal_sig, path) in self._cache.items():
                data[rel_key] = {
                    "db_sig": list(db_sig),
                    "wal_sig": list(wal_sig) if wal_sig is not None else None,
                    "path": path,
                }
            target = Path(self.MTIME_FILE)
            target.parent.mkdir(parents=True, exist_ok=True)
            temporary = target.with_name(target.name + ".tmp")
            try:
                with temporary.open("w", encoding="utf-8") as stream:
                    json.dump(data, stream, ensure_ascii=False, separators=(",", ":"))
                    stream.flush()
                    os.fsync(stream.fileno())
                os.replace(temporary, target)
            finally:
                try:
                    temporary.unlink(missing_ok=True)
                except OSError:
                    pass

        def cleanup(self):
            # Upstream AppContext registers this with atexit, after the collector
            # releases its process lock. Never persist decrypted DB metadata here:
            # ephemeral_cache_lock purges all plaintext cache artifacts before unlock.
            return None

        def get(self, rel_key):
            key_info = db_cache.get_key_info(self._all_keys, rel_key)
            if not key_info:
                return None
            db_path = self._source_path(rel_key)
            if db_path is None or not os.path.isfile(db_path):
                return None
            wal_path = db_path + "-wal"

            for attempt in range(2):
                db_sig = self._file_signature(db_path)
                if db_sig is None:
                    return None
                wal_sig = self._file_signature(wal_path)
                cached = self._cache.get(rel_key)
                if (cached is not None and cached[0] == db_sig and cached[1] == wal_sig
                        and os.path.isfile(cached[2])):
                    return cached[2]

                final_path = self._cache_path(rel_key)
                building_path = final_path + ".building"
                try:
                    enc_key = bytes.fromhex(key_info["enc_key"])
                    db_cache.full_decrypt(db_path, building_path, enc_key)
                    if wal_sig is not None:
                        db_cache.decrypt_wal(wal_path, building_path, enc_key)
                except Exception as exc:
                    changed = (self._file_signature(db_path) != db_sig
                               or self._file_signature(wal_path) != wal_sig)
                    try:
                        os.unlink(building_path)
                    except OSError:
                        pass
                    if changed and attempt == 0:
                        continue
                    if changed:
                        raise CacheSourceChangedError("encrypted database changed during cache build") from exc
                    raise

                if (self._file_signature(db_path) != db_sig
                        or self._file_signature(wal_path) != wal_sig):
                    try:
                        os.unlink(building_path)
                    except OSError:
                        pass
                    if attempt == 0:
                        continue
                    raise CacheSourceChangedError("encrypted database changed during cache build")

                os.replace(building_path, final_path)
                self._cache[rel_key] = (db_sig, wal_sig, final_path)
                self._save_persistent_cache()
                return final_path

            raise CacheSourceChangedError("encrypted database changed during cache build")

    context_module.DBCache = SafeDBCache
    return directory
