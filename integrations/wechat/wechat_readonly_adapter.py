"""Academic-OS adapter for the pinned WeChat Readonly MCP engine.

The upstream project owns WeChat 4.x key discovery, SQLCipher/WAL decryption,
message decoding, contacts, and media/file resolution. This module adds:
- account pinning and a per-account process lock;
- a persistent, atomic, source-snapshot-checked decrypted SQLite cache;
- a narrow event adapter for the existing Academic-OS task pipeline.

This module performs no network I/O. Full chat history, account keys, and
decrypted databases stay local; the existing collector later sends filtered
task candidates to TickTick. WeChat Cloud receives the existing hashed group
roster/configuration and status/counts, never message bodies or database files.
"""
from __future__ import annotations

from contextlib import closing, contextmanager
import hashlib
import importlib
import json
import os
from pathlib import Path
import re
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import threading
from typing import Any, Callable, Iterator

UPSTREAM_REPOSITORY = "https://github.com/Sereneoned/wechat-readonly-mcp"
UPSTREAM_COMMIT = "cebb358dd78c089e8a392f449844f28eafcce363"
LEGACY_CACHE_SCHEMA = "wechat-cli-plus-0.2.4"
SQLITE_HEADER = b"SQLite format 3\x00"
SAFE_MSG_TABLE = re.compile(r"^Msg_[0-9a-f]{32}$")
UPSTREAM_GIT_BLOBS = {
    "server/crypto_engine.py": "90a5217675de71327c506b5c7082eeae6b37b1e0",
    "server/wechat_store.py": "1a572d18cd41f589fa2bc8d5ab448d5b01d9374f",
    "server/file_reader.py": "f3c3c11b3426c5277ce57a94f0ba90d4683b1402",
    "server/voice_engine.py": "c3286423ed491df2a8eb99695a78dbab4c9291cb",
    "requirements.txt": "59e1ba1127fd3181f62f9c93ca3dbdced67a5217",
    "LICENSE": "0b9250fc61bef17a3b953eb77940e492c05dadec",
    "THIRD_PARTY_NOTICES.md": "6180cc36165ca80aebf3e10bc7cc4386f1880c51",
}


def _git_blob_sha1(path: Path) -> str:
    data = path.read_bytes()
    header = f"blob {len(data)}\0".encode("ascii")
    return hashlib.sha1(header + data).hexdigest()


def _is_reparse_point(path: Path) -> bool:
    try:
        if path.is_symlink():
            return True
        is_junction = getattr(path, "is_junction", None)
        return bool(is_junction and is_junction())
    except OSError:
        return True


class ReaderSetupError(RuntimeError):
    """The pinned local reader or a unique WeChat account is unavailable."""


class CacheBusyError(RuntimeError):
    """Another collector process currently owns this account cache."""


class CacheSourceChangedError(RuntimeError):
    """The encrypted DB/WAL changed while a stable decrypted snapshot was built."""


class CacheIntegrityError(RuntimeError):
    """The decrypted cache could not be committed or validated safely."""


def _state_root() -> Path:
    if os.name == "nt":
        local = os.environ.get("LOCALAPPDATA", "").strip()
        if not local:
            raise ReaderSetupError("Windows LOCALAPPDATA 不可用；拒绝把解密缓存写入临时目录。")
        return Path(local) / "Academic-OS" / "wechat-readonly"
    return Path.home() / ".local" / "share" / "academic-os" / "wechat-readonly"


def _secure_directory(path: Path) -> None:
    """Protect a cache directory and let its inheritable ACL secure existing/new children."""
    if _is_reparse_point(path) or any(_is_reparse_point(parent) for parent in path.parents):
        raise ReaderSetupError("微信本地缓存目录路径不能经过符号链接或目录联接。")
    path.mkdir(parents=True, exist_ok=True)
    if _is_reparse_point(path):
        raise ReaderSetupError("微信本地缓存目录不能是符号链接或目录联接。")
    if os.name == "nt":
        try:
            identity = subprocess.run(
                ["whoami"], check=True, capture_output=True, text=True, timeout=10
            ).stdout.strip()
            if not identity:
                raise RuntimeError("Windows 当前用户身份不可用")
            # Do not use /T here. (OI)(CI) are directory inheritance flags;
            # applying them recursively also targets files and can strip their
            # effective read ACLs. Updating each protected directory lets its
            # inherited ACEs propagate to existing and future children.
            command = [
                "icacls", str(path), "/inheritance:r", "/grant:r",
                f"{identity}:(OI)(CI)F", "SYSTEM:(OI)(CI)F",
            ]
            result = subprocess.run(
                command, capture_output=True, text=True, timeout=30
            )
            if result.returncode != 0:
                raise RuntimeError(result.stderr.strip() or result.stdout.strip())
            # Remove explicit broad-group grants that may have been placed on
            # pre-existing directories before they were moved into this store.
            # The current user and SYSTEM already have direct full-control ACEs.
            remove_broad_grants = [
                "icacls", str(path), "/remove:g",
                "*S-1-5-32-544",  # BUILTIN\\Administrators
                "*S-1-5-32-545",  # BUILTIN\\Users
                "*S-1-5-11",       # Authenticated Users
                "*S-1-1-0",        # Everyone
                "*S-1-3-0",        # CREATOR OWNER
                "*S-1-3-4",        # OWNER RIGHTS
            ]
            removed = subprocess.run(
                remove_broad_grants, capture_output=True, text=True, timeout=30
            )
            if removed.returncode != 0:
                raise RuntimeError(removed.stderr.strip() or removed.stdout.strip())
        except Exception as exc:
            raise ReaderSetupError(
                "无法将微信解密缓存 ACL 限制为当前 Windows 用户和 SYSTEM；已停止读取。"
            ) from exc
    else:
        try:
            path.chmod(0o700)
        except OSError as exc:
            raise ReaderSetupError("无法设置微信解密缓存目录权限。") from exc


@contextmanager
def exclusive_process_lock(path: str | Path):
    """Cross-process, non-blocking account lock; the lock file is never deleted."""
    lock_path = Path(path)
    if _is_reparse_point(lock_path.parent):
        raise ReaderSetupError("微信读取进程锁父目录不能是符号链接或目录联接。")
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    if _is_reparse_point(lock_path) or (lock_path.exists() and not lock_path.is_file()):
        raise ReaderSetupError("微信读取进程锁路径无效；拒绝绕过并发保护。")
    with lock_path.open("a+b") as stream:
        if os.name == "nt":
            import msvcrt

            stream.seek(0, os.SEEK_END)
            if stream.tell() == 0:
                stream.write(b"\0")
                stream.flush()
            stream.seek(0)
            try:
                msvcrt.locking(stream.fileno(), msvcrt.LK_NBLCK, 1)
            except OSError as exc:
                raise CacheBusyError("another collector owns this WeChat account cache") from exc
            try:
                yield
            finally:
                stream.seek(0)
                msvcrt.locking(stream.fileno(), msvcrt.LK_UNLCK, 1)
        elif os.name == "posix":
            import fcntl

            try:
                fcntl.flock(stream.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError as exc:
                raise CacheBusyError("another collector owns this WeChat account cache") from exc
            try:
                yield
            finally:
                fcntl.flock(stream.fileno(), fcntl.LOCK_UN)
        else:
            raise ReaderSetupError("当前操作系统不支持安全的微信缓存进程锁。")


def _load_reader_modules():
    raw_dir = os.environ.get("WECHAT_READONLY_SOURCE_DIR", "").strip()
    if not raw_dir:
        raise ReaderSetupError("尚未安装固定版本的 wechat-readonly-mcp；运行 run.ps1 reader-setup。")
    server_dir = Path(raw_dir).expanduser()
    required = ("crypto_engine.py", "wechat_store.py", "file_reader.py", "voice_engine.py")
    marker = server_dir.parent / "UPSTREAM_COMMIT.txt"
    expected_dir = f"wechat-readonly-mcp-{UPSTREAM_COMMIT[:12]}"
    try:
        marker_valid = (
            marker.is_file()
            and not _is_reparse_point(marker)
            and marker.read_text(encoding="ascii").strip() == UPSTREAM_COMMIT
        )
    except (OSError, UnicodeDecodeError):
        marker_valid = False
    if (
        not server_dir.is_dir()
        or _is_reparse_point(server_dir)
        or _is_reparse_point(server_dir.parent)
        or server_dir.parent.name != expected_dir
        or not marker_valid
        or any(not (server_dir / name).is_file() or _is_reparse_point(server_dir / name) for name in required)
    ):
        raise ReaderSetupError("本机 wechat-readonly-mcp 源码版本或文件不匹配；运行 run.ps1 reader-setup 修复。")

    source_root = server_dir.parent.resolve()
    for relative_path, expected_sha in UPSTREAM_GIT_BLOBS.items():
        source_file = source_root / Path(relative_path)
        try:
            if (
                _is_reparse_point(source_file)
                or not source_file.is_file()
                or not source_file.resolve().is_relative_to(source_root)
                or _git_blob_sha1(source_file) != expected_sha
            ):
                raise ReaderSetupError(
                    f"固定微信读取引擎文件校验失败：{relative_path}；请重新运行 reader-setup。"
                )
        except OSError as exc:
            raise ReaderSetupError(
                f"固定微信读取引擎文件不可读取：{relative_path}；请重新运行 reader-setup。"
            ) from exc

    resolved = server_dir.resolve()
    for name in ("crypto_engine", "wechat_store", "file_reader", "voice_engine"):
        loaded = sys.modules.get(name)
        loaded_path = getattr(loaded, "__file__", None) if loaded is not None else None
        if loaded_path:
            try:
                if not Path(loaded_path).resolve().is_relative_to(resolved):
                    del sys.modules[name]
            except (OSError, ValueError):
                del sys.modules[name]
    if str(resolved) in sys.path:
        sys.path.remove(str(resolved))
    sys.path.insert(0, str(resolved))
    importlib.invalidate_caches()
    try:
        crypto = importlib.import_module("crypto_engine")
        store_module = importlib.import_module("wechat_store")
    except Exception as exc:
        raise ReaderSetupError(
            "固定版本的微信读取引擎无法加载；请运行 reader-setup 检查依赖。"
        ) from exc
    for name in ("crypto_engine", "wechat_store", "file_reader", "voice_engine"):
        module = sys.modules.get(name)
        module_path = Path(module.__file__).resolve() if module and getattr(module, "__file__", None) else None
        if module_path is None or not module_path.is_relative_to(resolved):
            raise ReaderSetupError("微信读取引擎模块路径不属于已固定的本地源码目录。")
    return crypto, store_module


def _select_account(crypto) -> tuple[str, Path, int]:
    try:
        accounts = crypto.discover_all_wechat_account_dirs()
    except Exception as exc:
        raise ReaderSetupError("无法发现本机微信 4.x 账号目录。") from exc
    if not accounts:
        raise ReaderSetupError("未发现微信 4.x 账号目录；请确认电脑版微信已登录。")

    requested = os.environ.get("WECHAT_ACCOUNT", "").strip().casefold()
    if not requested and len(accounts) > 1:
        pin_path = _state_root() / "active_account.json"
        if _is_reparse_point(pin_path):
            raise ReaderSetupError("本机微信账号绑定文件不能是符号链接或目录联接。")
        if pin_path.is_file():
            try:
                raw = pin_path.read_bytes()
                if len(raw) > 4096:
                    raise ValueError("oversized pin")
                saved = json.loads(raw.decode("utf-8"))
            except (OSError, UnicodeDecodeError, ValueError, RecursionError) as exc:
                raise ReaderSetupError("本机微信账号绑定文件损坏；拒绝自动选择账号。") from exc
            if not isinstance(saved, dict) or saved.get("schema") != "academic-os-wechat-account-v1":
                raise ReaderSetupError("本机微信账号绑定文件格式不兼容；拒绝自动选择账号。")
            requested = str(saved.get("account_id") or "").casefold()
    if requested:
        matches = [
            item for item in accounts
            if requested in {
                str(item.get("account_id") or "").casefold(),
                str(item.get("username") or "").casefold(),
            }
        ]
        if len(matches) != 1:
            raise ReaderSetupError(
                "WECHAT_ACCOUNT 或本机账号绑定未能唯一匹配；请核对账号目录，不会自动切换。"
            )
        selected = matches[0]
    else:
        if len(accounts) != 1:
            ids = [str(item.get("account_id") or "") for item in accounts]
            raise ReaderSetupError(
                "检测到多个微信账号，已停止自动选择以避免串号。请在当前 PowerShell 会话设置 "
                "WECHAT_ACCOUNT 为目标账号的完整 account_id。可用账号：" + "、".join(ids[:8])
            )
        selected = accounts[0]

    account_id = str(selected.get("account_id") or "").strip()
    account_dir = Path(str(selected.get("account_dir") or "")).expanduser()
    db_storage = account_dir / "db_storage"
    if (
        not account_id
        or _is_reparse_point(account_dir)
        or not account_dir.is_dir()
        or _is_reparse_point(db_storage)
        or not db_storage.is_dir()
    ):
        raise ReaderSetupError("选定的微信账号目录不完整；未读取任何消息。")
    return account_id, account_dir.resolve(), len(accounts)


def _validate_legacy_account_binding(account_dir: Path, account_count: int) -> None:
    """Do not attach an existing shared cursor file to a different/unknown account."""
    legacy_root = Path.home() / ".wechat-cli"
    config_path = legacy_root / "config.json"
    state_path = legacy_root / "xiaoxu-sync-state.json"
    if any(_is_reparse_point(path) for path in (legacy_root, config_path, state_path)):
        raise ReaderSetupError("旧版微信配置或同步游标不能是符号链接；拒绝复用共享状态。")
    if not config_path.is_file():
        if state_path.exists():
            raise ReaderSetupError(
                "发现旧版微信同步游标，但旧读取配置缺失，无法确认游标所属账号；拒绝自动复用。"
            )
        return

    try:
        raw = config_path.read_bytes()
        if len(raw) > 1024 * 1024:
            raise ValueError("oversized config")
        config = json.loads(raw.decode("utf-8"))
    except (OSError, UnicodeDecodeError, ValueError, RecursionError) as exc:
        raise ReaderSetupError("旧版微信读取配置无法核验；拒绝复用共享任务游标。") from exc
    if not isinstance(config, dict):
        raise ReaderSetupError("旧版微信读取配置格式无效；拒绝复用共享任务游标。")

    # The old account configuration is relevant only when there is a shared
    # cursor to preserve. Without that cursor, an explicit new account choice
    # must not be blocked by stale CLI configuration.
    if not state_path.exists():
        return

    configured_db_dir = str(config.get("db_dir") or "").strip()
    if not configured_db_dir:
        raise ReaderSetupError(
            "旧版读取配置没有固定 db_dir，但存在共享任务游标；无法确认游标所属账号。"
        )

    old_db_dir = Path(configured_db_dir).expanduser()
    if not old_db_dir.is_absolute():
        old_db_dir = legacy_root / old_db_dir
    old_key = os.path.normcase(os.path.realpath(os.path.abspath(os.fspath(old_db_dir))))
    selected_key = os.path.normcase(
        os.path.realpath(os.path.abspath(os.fspath(account_dir / "db_storage")))
    )
    if old_key != selected_key:
        raise ReaderSetupError(
            "旧版微信读取配置指向另一个账号；为防止共享游标串号，拒绝自动切换。"
        )


def _account_slug(value: str) -> str:
    slug = re.sub(r"[^0-9A-Za-z._-]+", "_", value.strip()).strip("._-")
    return slug or "default"


def _migrate_legacy_keys(state_dir: Path, account_dir: Path, crypto) -> bool:
    """Copy an existing legacy key map only when its configured DB path matches this account."""
    destination = state_dir / "all_keys.json"
    if _is_reparse_point(destination):
        raise ReaderSetupError("新微信账号密钥文件不能是符号链接或目录联接。")
    if destination.exists():
        return False

    legacy_root = Path.home() / ".wechat-cli"
    config_path = legacy_root / "config.json"
    if _is_reparse_point(legacy_root) or not config_path.is_file() or _is_reparse_point(config_path):
        return False
    try:
        raw_config = config_path.read_bytes()
        if len(raw_config) > 1024 * 1024:
            return False
        config = json.loads(raw_config.decode("utf-8"))
    except (OSError, UnicodeDecodeError, ValueError, RecursionError):
        return False
    if not isinstance(config, dict):
        return False

    old_db_value = str(config.get("db_dir") or "").strip()
    if not old_db_value:
        return False
    old_db_dir = Path(old_db_value).expanduser()
    if not old_db_dir.is_absolute():
        old_db_dir = legacy_root / old_db_dir
    old_key = os.path.normcase(os.path.realpath(os.path.abspath(os.fspath(old_db_dir))))
    selected_key = os.path.normcase(
        os.path.realpath(os.path.abspath(os.fspath(account_dir / "db_storage")))
    )
    if old_key != selected_key:
        return False

    keys_value = str(config.get("keys_file") or "all_keys.json").strip()
    keys_path = Path(keys_value).expanduser()
    if not keys_path.is_absolute():
        keys_path = legacy_root / keys_path
    try:
        if _is_reparse_point(keys_path):
            return False
        keys_path = keys_path.resolve(strict=True)
        if not keys_path.is_relative_to(legacy_root.resolve()) or not keys_path.is_file():
            return False
        raw_keys = keys_path.read_bytes()
        if len(raw_keys) > 32 * 1024 * 1024:
            return False
        loaded = json.loads(raw_keys.decode("utf-8"))
    except (OSError, UnicodeDecodeError, ValueError, RecursionError):
        return False
    if not isinstance(loaded, dict):
        return False

    try:
        filtered = crypto.strip_key_metadata(loaded)
    except Exception:
        return False
    if not isinstance(filtered, dict):
        return False

    safe_keys = {}
    has_message = False
    has_contact = False
    for raw_key, info in filtered.items():
        if not isinstance(raw_key, str) or not isinstance(info, dict):
            continue
        enc_key = info.get("enc_key")
        if not isinstance(enc_key, str) or not re.fullmatch(r"[0-9a-fA-F]{64}", enc_key):
            continue
        normalized = raw_key.replace("\\", "/")
        if re.fullmatch(r"message/message_\d+\.db", normalized):
            has_message = True
        elif normalized == "contact/contact.db":
            has_contact = True
        else:
            # Keep other valid database keys too; the store may need them later.
            pass
        safe_keys[raw_key] = info
    if not (has_message and has_contact):
        return False

    temporary = state_dir / f".all_keys.{os.getpid()}.tmp"
    try:
        with temporary.open("x", encoding="utf-8") as stream:
            json.dump(safe_keys, stream, ensure_ascii=False, separators=(",", ":"))
            stream.flush()
            os.fsync(stream.fileno())
        if os.name != "nt":
            temporary.chmod(0o600)
        os.replace(temporary, destination)
    except FileExistsError:
        return False
    except OSError as exc:
        raise ReaderSetupError("无法安全迁移本机旧版微信数据库密钥。") from exc
    finally:
        try:
            temporary.unlink(missing_ok=True)
        except OSError:
            pass
    return True


def _pin_account(root: Path, account_id: str) -> None:
    """Bind the existing shared cursor store to one local WeChat account."""
    pin_path = root / "active_account.json"
    if _is_reparse_point(pin_path) or (pin_path.exists() and not pin_path.is_file()):
        raise ReaderSetupError("本机微信账号绑定文件必须是普通文件。")
    if pin_path.exists():
        try:
            raw = pin_path.read_bytes()
            if len(raw) > 4096:
                raise ValueError("oversized pin")
            saved = json.loads(raw.decode("utf-8"))
        except (OSError, UnicodeDecodeError, ValueError, RecursionError) as exc:
            raise ReaderSetupError("本机微信账号绑定文件损坏；拒绝复用共享任务游标。") from exc
        if not isinstance(saved, dict) or saved.get("schema") != "academic-os-wechat-account-v1":
            raise ReaderSetupError("本机微信账号绑定文件格式不兼容；拒绝复用共享任务游标。")
        if saved.get("account_id") != account_id:
            raise ReaderSetupError(
                "当前 Academic-OS 任务游标已绑定另一个微信账号；为防止跨账号漏读或串任务，拒绝切换。"
            )
        return

    temporary = pin_path.with_name(pin_path.name + f".{os.getpid()}.tmp")
    try:
        with temporary.open("x", encoding="utf-8") as stream:
            json.dump(
                {"schema": "academic-os-wechat-account-v1", "account_id": account_id},
                stream,
                ensure_ascii=False,
                separators=(",", ":"),
            )
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, pin_path)
    except OSError as exc:
        raise ReaderSetupError("无法固定本机微信账号；拒绝启动采集。") from exc
    finally:
        try:
            temporary.unlink(missing_ok=True)
        except OSError:
            pass


def _load_legacy_message_key_names(current_db_dir: str | Path) -> dict[str, str]:
    """Read only old key-path names so message HMAC identities can survive migration."""
    legacy_root = Path.home() / ".wechat-cli"
    config_path = legacy_root / "config.json"
    if _is_reparse_point(legacy_root) or _is_reparse_point(config_path):
        return {}
    try:
        raw_config = config_path.read_bytes()
        if len(raw_config) > 1024 * 1024:
            return {}
        config = json.loads(raw_config.decode("utf-8"))
    except (OSError, UnicodeDecodeError, ValueError, RecursionError):
        return {}
    if not isinstance(config, dict):
        return {}

    old_db_value = str(config.get("db_dir") or "").strip()
    if not old_db_value:
        return {}
    old_db_dir = Path(old_db_value).expanduser()
    if not old_db_dir.is_absolute():
        old_db_dir = config_path.parent / old_db_dir
    current_key = os.path.normcase(os.path.realpath(os.path.abspath(os.fspath(current_db_dir))))
    old_key = os.path.normcase(os.path.realpath(os.path.abspath(os.fspath(old_db_dir))))
    if current_key != old_key:
        return {}

    keys_value = str(config.get("keys_file") or "all_keys.json").strip()
    keys_path = Path(keys_value).expanduser()
    if not keys_path.is_absolute():
        keys_path = config_path.parent / keys_path
    try:
        if _is_reparse_point(keys_path):
            return {}
        keys_path = keys_path.resolve(strict=True)
        if not keys_path.is_relative_to(legacy_root.resolve()):
            return {}
        raw_keys = keys_path.read_bytes()
        if len(raw_keys) > 32 * 1024 * 1024:
            return {}
        keys = json.loads(raw_keys.decode("utf-8"))
    except (OSError, UnicodeDecodeError, ValueError, RecursionError):
        return {}
    if not isinstance(keys, dict):
        return {}

    result: dict[str, str] = {}
    for raw_key in sorted(key for key in keys if isinstance(key, str)):
        normalized = raw_key.replace("\\", "/")
        if re.fullmatch(r"message/message_\d+\.db", normalized):
            result.setdefault(normalized, raw_key)
    return result


class HardenedPersistentDBCache:
    """Persistent SQLite plaintext cache with atomic WAL patches and source snapshots.

    Incremental WAL application is allowed only when the base DB signature,
    WAL salts, previous committed WAL tail guard, and cache file signature all still match.
    The caller must hold the per-account process lock for the lifetime of use.
    WAL tail guards are combined with SQLite's salts and append-only WAL semantics.
    """

    def __init__(self, all_keys: dict[str, Any], db_dir: str | Path,
                 cache_dir: str | Path, crypto) -> None:
        self._all_keys = all_keys or {}
        raw_db_dir = Path(db_dir)
        raw_cache_dir = Path(cache_dir)
        if _is_reparse_point(raw_db_dir) or _is_reparse_point(raw_cache_dir):
            raise CacheIntegrityError("微信数据库或解密缓存目录不能是符号链接或目录联接。")
        self._db_dir = raw_db_dir.resolve()
        self._cache_dir = raw_cache_dir.resolve()
        self._cache_dir.mkdir(parents=True, exist_ok=True)
        if _is_reparse_point(self._cache_dir):
            raise CacheIntegrityError("微信解密缓存目录不能是符号链接或目录联接。")
        self._meta_file = self._cache_dir / "_academic_os_mtimes.json"
        self._crypto = crypto
        self._lock = threading.RLock()
        self._meta: dict[str, dict[str, Any]] = {}
        self._load_meta()

    def update_keys(self, all_keys: dict[str, Any]) -> None:
        with self._lock:
            self._all_keys = all_keys or {}

    @staticmethod
    def _signature(path: Path) -> tuple[int, int, int, int, int] | None:
        try:
            stat = path.stat()
        except FileNotFoundError:
            return None
        return (
            int(stat.st_dev), int(stat.st_ino), int(stat.st_size),
            int(stat.st_mtime_ns), int(stat.st_ctime_ns),
        )

    def _source_path(self, rel_key: str) -> Path | None:
        if not isinstance(rel_key, str) or not rel_key:
            return None
        normalized = rel_key.replace("\\", "/")
        parts = normalized.split("/")
        if normalized.startswith("/") or any(
            part in ("", ".", "..")
            or ":" in part
            or any(ord(char) < 32 for char in part)
            for part in parts
        ):
            return None
        candidate_path = self._db_dir
        for part in parts:
            candidate_path = candidate_path / part
            if _is_reparse_point(candidate_path):
                return None
        candidate = candidate_path.resolve()
        try:
            if not candidate.is_relative_to(self._db_dir):
                return None
        except (OSError, ValueError):
            return None
        return candidate

    def _cache_path(self, rel_key: str) -> Path:
        normalized = rel_key.replace("\\", "/")
        digest = hashlib.md5(normalized.encode("utf-8")).hexdigest()[:12]
        return self._cache_dir / f"{Path(normalized).stem}_{digest}.db"

    @staticmethod
    def _valid_signature(value: Any) -> bool:
        return (
            isinstance(value, list)
            and len(value) == 5
            and all(type(item) is int and item >= 0 for item in value)
        )

    @staticmethod
    def _valid_uint(value: Any, maximum: int = 2**63 - 1) -> bool:
        return type(value) is int and 0 <= value <= maximum

    def _load_meta(self) -> None:
        if _is_reparse_point(self._cache_dir) or _is_reparse_point(self._meta_file) or (
            self._meta_file.exists() and not self._meta_file.is_file()
        ):
            return
        try:
            raw = self._meta_file.read_bytes()
            if len(raw) > 8 * 1024 * 1024:
                return
            value = json.loads(raw.decode("utf-8"))
        except (OSError, UnicodeDecodeError, ValueError, RecursionError):
            return
        if not isinstance(value, dict) or value.get("schema") != "academic-os-wechat-cache-v1":
            return
        entries = value.get("entries")
        if not isinstance(entries, dict):
            return
        for key, entry in entries.items():
            if not isinstance(key, str) or not isinstance(entry, dict):
                continue
            if self._source_path(key) is None:
                continue
            if not self._valid_signature(entry.get("db_sig")):
                continue
            if not self._valid_signature(entry.get("cache_sig")):
                continue
            wal_sig = entry.get("wal_sig")
            if wal_sig is not None and not self._valid_signature(wal_sig):
                continue
            if not all(
                self._valid_uint(entry.get(field), 0xFFFFFFFF)
                for field in ("wal_s1", "wal_s2")
            ):
                continue
            if not self._valid_uint(entry.get("wal_size")):
                continue
            if not self._valid_uint(entry.get("wal_end")):
                continue
            if entry["wal_end"] < 32 or entry["wal_end"] > max(entry["wal_size"], 32):
                continue
            guard = entry.get("wal_guard")
            if not isinstance(guard, str) or (guard and not re.fullmatch(r"[0-9a-f]{64}", guard)):
                continue
            if not isinstance(entry.get("path"), str):
                continue
            expected = self._cache_path(key)
            if os.path.normcase(os.path.abspath(entry["path"])) != os.path.normcase(os.path.abspath(expected)):
                continue
            if _is_reparse_point(expected):
                continue
            self._meta[key] = entry

    def _save_meta(self) -> None:
        payload = {
            "schema": "academic-os-wechat-cache-v1",
            "entries": self._meta,
        }
        tmp: Path | None = None
        try:
            with tempfile.NamedTemporaryFile(
                mode="w", encoding="utf-8", dir=self._cache_dir,
                prefix=f"{self._meta_file.name}.", suffix=".tmp", delete=False,
            ) as stream:
                tmp = Path(stream.name)
                json.dump(payload, stream, ensure_ascii=False, separators=(",", ":"))
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(tmp, self._meta_file)
        finally:
            if tmp is not None:
                try:
                    tmp.unlink(missing_ok=True)
                except OSError:
                    pass

    def _wal_guard(self, wal_path: Path, end_offset: int) -> str:
        if end_offset <= 0 or not wal_path.is_file():
            return ""
        start = max(0, end_offset - 4096)
        digest = hashlib.sha256()
        with wal_path.open("rb") as stream:
            stream.seek(start)
            remaining = end_offset - start
            while remaining:
                chunk = stream.read(min(1024 * 1024, remaining))
                if not chunk:
                    break
                digest.update(chunk)
                remaining -= len(chunk)
        if remaining:
            return ""
        return digest.hexdigest()

    def _snapshot(self, db_path: Path, wal_path: Path):
        db_sig = self._signature(db_path)
        wal_sig = self._signature(wal_path)
        if db_sig is None:
            return None
        wal_s1, wal_s2, wal_size = self._crypto.read_wal_salts(str(wal_path))
        return db_sig, wal_sig, int(wal_s1), int(wal_s2), int(wal_size)

    def get(self, rel_key: str) -> str | None:
        with self._lock:
            key_info = self._crypto.normalize_key_lookup(self._all_keys, rel_key)
            if not key_info or not isinstance(key_info.get("enc_key"), str):
                return None
            db_path = self._source_path(rel_key)
            if db_path is None or not db_path.is_file():
                return None
            wal_path = Path(str(db_path) + "-wal")
            if _is_reparse_point(wal_path):
                raise CacheIntegrityError("微信 WAL 路径不能是符号链接；拒绝读取。")
            out_path = self._cache_path(rel_key)
            if _is_reparse_point(out_path):
                raise CacheIntegrityError("微信解密缓存路径被替换为符号链接；拒绝读取。")
            previous = self._meta.get(rel_key)
            try:
                enc_key = bytes.fromhex(key_info["enc_key"])
            except (TypeError, ValueError):
                raise CacheIntegrityError("微信数据库密钥格式无效。") from None

            for attempt in range(2):
                before = self._snapshot(db_path, wal_path)
                if before is None:
                    return None
                db_sig, wal_sig, wal_s1, wal_s2, wal_size = before

                if (
                    previous
                    and out_path.is_file()
                    and tuple(previous.get("db_sig", ())) == db_sig
                    and (tuple(previous["wal_sig"]) if previous.get("wal_sig") is not None else None) == wal_sig
                    and int(previous.get("wal_s1", 0)) == wal_s1
                    and int(previous.get("wal_s2", 0)) == wal_s2
                    and int(previous.get("wal_size", 0)) == wal_size
                    and tuple(previous.get("cache_sig", ())) == self._signature(out_path)
                    and self._wal_guard(wal_path, int(previous.get("wal_end", 32)))
                        == str(previous.get("wal_guard") or "")
                ):
                    return str(out_path)

                can_increment = bool(
                    previous
                    and out_path.is_file()
                    and tuple(previous.get("db_sig", ())) == db_sig
                    and tuple(previous.get("cache_sig", ())) == self._signature(out_path)
                    and wal_s1 != 0
                    and int(previous.get("wal_s1", 0)) == wal_s1
                    and int(previous.get("wal_s2", 0)) == wal_s2
                    and wal_size >= int(previous.get("wal_end", 32))
                    and self._wal_guard(wal_path, int(previous.get("wal_end", 32)))
                        == str(previous.get("wal_guard") or "")
                )
                tmp_path: Path | None = None
                try:
                    with tempfile.NamedTemporaryFile(
                        mode="w+b", dir=self._cache_dir,
                        prefix=f"{out_path.name}.building.", suffix=".tmp",
                        delete=False,
                    ) as temporary:
                        tmp_path = Path(temporary.name)
                    if can_increment:
                        shutil.copyfile(out_path, tmp_path)
                        _, wal_end = self._crypto.decrypt_wal(
                            str(wal_path), str(tmp_path), enc_key,
                            start_offset=int(previous.get("wal_end", 32)),
                        )
                    else:
                        self._crypto.full_decrypt(str(db_path), str(tmp_path), enc_key)
                        wal_end = 32
                        if wal_size > 32:
                            _, wal_end = self._crypto.decrypt_wal(
                                str(wal_path), str(tmp_path), enc_key, start_offset=32
                            )
                except Exception as exc:
                    changed = self._snapshot(db_path, wal_path) != before
                    if tmp_path is not None:
                        try:
                            tmp_path.unlink(missing_ok=True)
                        except OSError:
                            pass
                    if changed and attempt == 0:
                        previous = None
                        continue
                    if changed:
                        raise CacheSourceChangedError("微信数据库在解密期间持续变化；请稍后重试。") from exc
                    raise CacheIntegrityError("微信解密缓存构建失败；未推进同步游标。") from exc

                if tmp_path is None:
                    raise CacheIntegrityError("微信解密临时文件未能安全创建。")
                wal_guard = self._wal_guard(wal_path, int(wal_end))
                if self._snapshot(db_path, wal_path) != before:
                    try:
                        tmp_path.unlink(missing_ok=True)
                    except OSError:
                        pass
                    if attempt == 0:
                        previous = None
                        continue
                    raise CacheSourceChangedError("微信数据库在读取期间持续变化；请稍后重试。")

                try:
                    with tmp_path.open("r+b") as stream:
                        if stream.read(len(SQLITE_HEADER)) != SQLITE_HEADER:
                            raise CacheIntegrityError("解密结果不是有效 SQLite 数据库。")
                        stream.flush()
                        os.fsync(stream.fileno())
                    os.replace(tmp_path, out_path)
                except Exception:
                    try:
                        tmp_path.unlink(missing_ok=True)
                    except OSError:
                        pass
                    raise

                cache_sig = self._signature(out_path)
                if cache_sig is None:
                    raise CacheIntegrityError("解密缓存文件在提交后不可用。")
                self._meta[rel_key] = {
                    "db_sig": list(db_sig),
                    "wal_sig": list(wal_sig) if wal_sig is not None else None,
                    "cache_sig": list(cache_sig),
                    "wal_s1": wal_s1,
                    "wal_s2": wal_s2,
                    "wal_size": wal_size,
                    "wal_end": int(wal_end),
                    "wal_guard": wal_guard,
                    "path": str(out_path),
                }
                try:
                    self._save_meta()
                except OSError as exc:
                    self._meta.pop(rel_key, None)
                    raise CacheIntegrityError("微信缓存索引未能原子保存；本轮不推进游标。") from exc
                return str(out_path)

            raise CacheSourceChangedError("微信数据库在解密期间持续变化；请稍后重试。")


class WeChatReadonlyAdapter:
    def __init__(
        self,
        *,
        parse_app_message: Callable,
        enrich_local_attachment: Callable,
        attachment_preview: Callable,
        extract_https_links: Callable,
        classify_message: Callable,
        fingerprint: Callable,
        redact_message: Callable,
        public_sender_name: Callable,
        bridge_error: type[Exception],
        secret: bytes,
        config_rules: dict,
        max_rows: int = 1500,
        page_size: int = 250,
    ) -> None:
        self.parse_app_message = parse_app_message
        self.enrich_local_attachment = enrich_local_attachment
        self.attachment_preview = attachment_preview
        self.extract_https_links = extract_https_links
        self.classify_message = classify_message
        self.fingerprint = fingerprint
        self.redact_message = redact_message
        self.public_sender_name = public_sender_name
        self.bridge_error = bridge_error
        self._secret = bytes(secret)
        self.config_rules = config_rules
        self.max_rows = max(1, int(max_rows))
        self.page_size = max(1, min(int(page_size), 500))
        self.crypto = None
        self.store_module = None
        self.store = None
        self._lock_context = None
        self._legacy_cache_dir: Path | None = None
        self._legacy_raw_key_by_normalized: dict[str, str] = {}
        self.legacy_identity_exact = False

    def __enter__(self):
        self.crypto, self.store_module = _load_reader_modules()
        account_id, account_dir, account_count = _select_account(self.crypto)
        _validate_legacy_account_binding(account_dir, account_count)
        root = _state_root()
        _secure_directory(root)
        with exclusive_process_lock(root / ".account-pin.lock"):
            _pin_account(root, account_id)
        accounts_root = root / "accounts"
        accounts_root.mkdir(parents=True, exist_ok=True)
        if _is_reparse_point(accounts_root):
            raise ReaderSetupError("微信账号缓存父目录不能是符号链接。")
        _secure_directory(accounts_root)
        state_dir = accounts_root / _account_slug(account_dir.name)
        state_dir.mkdir(parents=True, exist_ok=True)
        if _is_reparse_point(state_dir):
            raise ReaderSetupError("微信账号缓存目录不能是符号链接。")

        self._lock_context = exclusive_process_lock(state_dir / ".reader.lock")
        self._lock_context.__enter__()
        try:
            _secure_directory(state_dir)
            _migrate_legacy_keys(state_dir, account_dir, self.crypto)
            self.store = self.store_module.WeChatReadonlyStore(
                data_dir=root,
                account_dir=str(account_dir),
                account=account_id,
            )
            raw_state_path = Path(self.store.state_dir)
            raw_cache_path = Path(self.store.cache_dir)
            raw_account_path = Path(self.store.account_dir)
            raw_db_path = Path(self.store.db_dir)
            if any(_is_reparse_point(path) for path in (
                raw_state_path, raw_cache_path, raw_account_path, raw_db_path
            )):
                raise ReaderSetupError("上游读取引擎账号或缓存路径不能是符号链接或目录联接。")
            state_path = raw_state_path.resolve()
            cache_path = raw_cache_path.resolve()
            store_account = raw_account_path.resolve()
            store_db = raw_db_path.resolve()
            if (
                store_account != account_dir.resolve()
                or store_db != (account_dir / "db_storage").resolve()
                or state_path != state_dir.resolve()
                or not state_path.is_relative_to(root.resolve())
                or not cache_path.is_relative_to(state_path)
            ):
                raise ReaderSetupError("上游读取引擎账号或缓存路径与已锁定账号目录不一致。")
            _secure_directory(state_path)
            _secure_directory(cache_path)
            self.store.cache = HardenedPersistentDBCache(
                self.store.all_keys, self.store.db_dir, self.store.cache_dir, self.crypto
            )
            if not self.store.all_keys:
                raise ReaderSetupError(
                    "未能取得所选微信账号的数据库密钥；请确认微信已登录并重新运行 reader-setup 后重试。"
                )
            source = os.path.normcase(os.path.realpath(os.path.abspath(self.store.db_dir)))
            identity = (LEGACY_CACHE_SCHEMA + "\0" + source).encode("utf-8", "surrogatepass")
            digest = hashlib.sha256(identity).hexdigest()[:24]
            self._legacy_cache_dir = (
                Path(tempfile.gettempdir()) / "wechat_cli_cache" / "xiaoxu" / digest
            )
            self._legacy_raw_key_by_normalized = _load_legacy_message_key_names(self.store.db_dir)
            self.legacy_identity_exact = bool(self._legacy_raw_key_by_normalized)
            return self
        except Exception:
            self._lock_context.__exit__(*sys.exc_info())
            self._lock_context = None
            raise

    def __exit__(self, exc_type, exc, tb):
        if self._lock_context is not None:
            self._lock_context.__exit__(exc_type, exc, tb)
            self._lock_context = None
        self.store = None
        return False

    def _message_shard(self, rel_key: str, table_name: str) -> str:
        normalized = rel_key.replace("\\", "/")
        legacy_rel_key = self._legacy_raw_key_by_normalized.get(normalized, normalized)
        digest = hashlib.md5(legacy_rel_key.encode("utf-8")).hexdigest()[:12]
        # wechat-cli-plus 0.2.4 used exactly <md5(raw_rel_key)[:12]>.db.
        # Prefer the old all_keys spelling; normalized slash form is the first-install fallback.
        cache_name = f"{digest}.db"
        return str(self._legacy_cache_dir / cache_name) + "/" + table_name

    @staticmethod
    def _sender_from_body(body: str, is_group: bool) -> tuple[str, str]:
        if is_group and ":\n" in body:
            return tuple(body.split(":\n", 1))
        return "", body

    def _resolve_tables(self, chat: str):
        matches = self.store.resolve_chat(chat, limit=30)
        exact = [
            item for item in matches
            if item.get("is_group") is True and item.get("display_name") == chat
        ]
        if len(exact) != 1:
            raise self.bridge_error(
                "所选群不存在、名称不唯一或不是群聊；请在电脑上核对群名称。"
            )
        chat_id = exact[0]["chat_id"]
        found = self.store._find_tables_for_chat(chat_id)
        if not found:
            raise self.bridge_error("所选群没有可读取的本地消息历史；未推进该群游标。")

        path_to_key: dict[str, str] = {}
        for rel_key in self.store._msg_db_keys():
            cached = self.store.cache.get(rel_key)
            if cached:
                path_to_key[os.path.normcase(os.path.realpath(cached))] = rel_key

        tables = []
        for db_path, table_name in found:
            if not SAFE_MSG_TABLE.fullmatch(table_name):
                raise CacheIntegrityError("微信消息表名称无效；已停止读取。")
            rel_key = path_to_key.get(os.path.normcase(os.path.realpath(db_path)))
            if not rel_key:
                raise CacheIntegrityError("无法将解密分片映射回原始数据库；已停止读取。")
            tables.append({
                "db_path": db_path,
                "table_name": table_name,
                "rel_key": rel_key,
            })
        return chat_id, chat, tables

    def _load_id_map(self, conn: sqlite3.Connection) -> dict[int, str]:
        try:
            return {
                int(rowid): str(username)
                for rowid, username in conn.execute(
                    "SELECT rowid, user_name FROM Name2Id"
                ).fetchall()
            }
        except sqlite3.Error:
            return {}

    def _parse_row(self, row, chat_id: str, chat_name: str, names: dict,
                   id_to_user: dict[int, str]):
        local_id, local_type, ts, sender_id, content, ct = row
        try:
            base_type = int(local_type) & 0xFFFFFFFF
            timestamp = int(ts)
        except (TypeError, ValueError, OverflowError):
            return None
        if base_type not in (1, 49):
            return None
        raw = self.store_module._decompress(content, ct)
        if not isinstance(raw, str) or raw == "(zstd_decompress_failed)":
            return None
        sender_from_content, body = self._sender_from_body(raw, True)
        try:
            sender_row_id = int(sender_id)
        except (TypeError, ValueError, OverflowError):
            sender_row_id = -1
        record = self.store._parse_single_message(
            local_id, local_type, timestamp, sender_id, content, ct,
            chat_id, chat_name, True, names, id_to_user, include_media=False,
        )
        sender_name = self.public_sender_name(
            record.get("sender") or sender_from_content
        )
        # Match the previous collector exactly: never substitute a display name
        # for a missing sender identity, which could merge distinct senders.
        sender_identity = id_to_user.get(sender_row_id, "") or sender_from_content
        return {
            "localId": int(local_id),
            "localType": int(local_type),
            "sentTs": timestamp,
            "senderId": sender_id,
            "senderName": sender_name,
            "senderIdentity": sender_identity,
            "body": body,
            "parsedRecord": record,
        }

    def _quoted_origin(self, chat_id: str, chat_name: str, tables: list[dict],
                       ref_id: int, reply_ts: int, names: dict, config_rules: dict,
                       depth: int = 0):
        if not isinstance(ref_id, int) or ref_id <= 0 or depth > 4:
            return None
        rows = []
        fields = (
            "local_id, local_type, create_time, real_sender_id, "
            "message_content, WCDB_CT_message_content"
        )
        for table in tables:
            name = table["table_name"]
            with closing(self.store_module._ro_connect(table["db_path"])) as conn:
                columns = {column[1] for column in conn.execute(f"PRAGMA table_info([{name}])")}
                server_column = next(
                    (column for column in ("server_id", "svr_id") if column in columns),
                    None,
                )
                if server_column is None:
                    continue
                try:
                    found = conn.execute(
                        f"SELECT {fields} FROM [{name}] WHERE [{server_column}]=? "
                        "AND create_time<=? LIMIT 2",
                        (ref_id, reply_ts),
                    ).fetchall()
                except sqlite3.Error:
                    continue
                rows.extend((table, row) for row in found)
        if len(rows) != 1:
            return None

        table, row = rows[0]
        local_id, local_type, original_ts, sender_id, _, _ = row
        original_ts = int(original_ts)
        kind = int(local_type) & 0xFFFFFFFF

        def plain_text(value):
            _, field_type, _, _, raw_content, compression = value
            decoded = self.store_module._decompress(raw_content, compression)
            if not isinstance(decoded, str) or decoded == "(zstd_decompress_failed)":
                return "", ""
            return self._sender_from_body(decoded, True)

        sender_from_content, text = plain_text(row)
        if kind == 49 and depth < 4:
            parent = self.parse_app_message(
                text, local_type, original_ts, link_extractor=self.extract_https_links
            )
            parent_id = (parent or {}).get("quotedServerId")
            if parent_id and parent_id != ref_id:
                resolved = self._quoted_origin(
                    chat_id, chat_name, tables, parent_id, original_ts,
                    names, config_rules, depth + 1,
                )
                if resolved is not None:
                    return {**resolved, "quotedTs": original_ts}

        inferred = kind != 1
        if inferred:
            if kind not in (3, 49) or not sender_id:
                return None
            span = int(config_rules.get("associationSeconds", 180))
            table_name = table["table_name"]
            with closing(self.store_module._ro_connect(table["db_path"])) as conn:
                nearby = conn.execute(
                    f"SELECT {fields} FROM [{table_name}] "
                    "WHERE (local_type & 4294967295)=1 AND real_sender_id=? "
                    "AND create_time BETWEEN ? AND ? LIMIT 81",
                    (sender_id, original_ts - span, min(original_ts, reply_ts - 1)),
                ).fetchall()
            if len(nearby) >= 81:
                return None
            matches = []
            for candidate in nearby:
                _, candidate_text = plain_text(candidate)
                if self.classify_message(candidate_text, candidate[2], config_rules):
                    matches.append((candidate, candidate_text))
            if len(matches) != 1:
                return None
            row, text = matches[0]
            local_id, local_type, original_ts, sender_id, _, _ = row
            sender_from_content, _ = plain_text(row)

        if not text:
            return None
        try:
            sender_row_id = int(sender_id)
        except (TypeError, ValueError, OverflowError):
            sender_row_id = -1
        context = self._table_context_by_path.get(
            os.path.normcase(os.path.realpath(table["db_path"])), {}
        )
        id_to_user = context.get("id_to_user", {})
        parsed = self.store._parse_single_message(
            local_id, local_type, original_ts, sender_id,
            row[4], row[5], chat_id, chat_name, True, names, id_to_user,
            include_media=False,
        )
        author = self.public_sender_name(parsed.get("sender") or sender_from_content)
        shard = self._message_shard(table["rel_key"], table["table_name"])
        return {
            "sourceKey": self.fingerprint(
                self._secret, "msg", chat_name, shard, int(local_id), int(original_ts)
            ),
            "sentTs": int(original_ts),
            "quotedTs": int(original_ts),
            "inferred": inferred,
            "senderName": author,
            "text": self.redact_message(text, 2000),
            "links": self.extract_https_links(text),
        }

    def reader(self, chat: str, cutoff: int) -> Iterator[dict]:
        if self.store is None:
            raise ReaderSetupError("微信读取引擎尚未初始化。")
        chat_id, chat_name, tables = self._resolve_tables(chat)
        names, _ = self.store._load_contacts()
        self._table_context_by_path: dict[str, dict] = {}
        eligible_total = 0
        for table in tables:
            with closing(self.store_module._ro_connect(table["db_path"])) as conn:
                id_to_user = self._load_id_map(conn)
                self._table_context_by_path[
                    os.path.normcase(os.path.realpath(table["db_path"]))
                ] = {"id_to_user": id_to_user}
                try:
                    eligible_total += int(conn.execute(
                        f"SELECT COUNT(*) FROM [{table['table_name']}] "
                        "WHERE create_time>=? AND (local_type & 4294967295) IN (1,49)",
                        (int(cutoff),),
                    ).fetchone()[0])
                except sqlite3.Error as exc:
                    raise CacheIntegrityError("微信消息分片结构不兼容；已停止读取。") from exc
        if eligible_total > self.max_rows:
            raise self.bridge_error(
                "某个群消息量超过本轮安全上限；未推进游标，避免漏消息。"
            )

        for table in tables:
            table_name = table["table_name"]
            with closing(self.store_module._ro_connect(table["db_path"])) as conn:
                id_to_user = self._table_context_by_path[
                    os.path.normcase(os.path.realpath(table["db_path"]))
                ]["id_to_user"]
                offset = 0
                while True:
                    rows = conn.execute(
                        f"SELECT local_id, local_type, create_time, real_sender_id, "
                        f"message_content, WCDB_CT_message_content FROM [{table_name}] "
                        "WHERE create_time>=? AND (local_type & 4294967295) IN (1,49) "
                        "ORDER BY create_time ASC, local_id ASC LIMIT ? OFFSET ?",
                        (int(cutoff), self.page_size, offset),
                    ).fetchall()
                    for row in rows:
                        parsed_row = self._parse_row(row, chat_id, chat_name, names, id_to_user)
                        if not parsed_row:
                            continue
                        common = {
                            "shard": self._message_shard(table["rel_key"], table_name),
                            "localId": parsed_row["localId"],
                            "sentTs": parsed_row["sentTs"],
                            "senderName": parsed_row["senderName"],
                            "senderIdentity": parsed_row["senderIdentity"],
                        }
                        if parsed_row["localType"] & 0xFFFFFFFF == 1:
                            yield {**common, "kind": "text", "text": parsed_row["parsedRecord"].get("text") or parsed_row["body"]}
                            continue

                        parsed = self.parse_app_message(
                            parsed_row["body"], parsed_row["localType"], parsed_row["sentTs"],
                            link_extractor=self.extract_https_links,
                        )
                        if not parsed:
                            continue
                        if parsed.get("title"):
                            parsed["title"] = self.redact_message(parsed["title"], 180)
                        if parsed.get("description"):
                            parsed["description"] = self.redact_message(parsed["description"], 300)

                        if parsed["kind"] == "text":
                            quoted_text = self.redact_message(parsed.get("quotedText") or "", 160)
                            quoted_sender = self.public_sender_name(parsed.get("quotedSenderName") or "")
                            quoted_id = parsed.get("quotedServerId")
                            anchor = self._quoted_origin(
                                chat_id, chat_name, tables, quoted_id, parsed_row["sentTs"],
                                names, self.config_rules,
                            ) if quoted_id else None
                            rendered = parsed.get("title") or ""
                            if parsed.get("quotedMedia"):
                                rendered += " ↳ 引用：" + parsed["quotedMedia"]
                            elif quoted_text:
                                label = f" {quoted_sender}" if quoted_sender else ""
                                rendered += f" ↳ 回复{label}：{quoted_text}"
                            yield {
                                **common,
                                "kind": "text",
                                "text": parsed.get("title") or "",
                                "quotedText": quoted_text,
                                "quotedSentTs": parsed.get("quotedSentTs"),
                                "quotedSenderName": quoted_sender,
                                "quotedLookup": bool(quoted_id),
                                "quotedAnchor": anchor,
                                "quotedMedia": parsed.get("quotedMedia", ""),
                                "displayText": self.redact_message(
                                    rendered or parsed.get("title") or "", 1600
                                ),
                            }
                        elif parsed["kind"] == "file":
                            raw_filename = parsed.get("name", "")
                            parsed = self.enrich_local_attachment(
                                parsed, self.store.db_dir, parsed_row["sentTs"],
                                preview=self.attachment_preview,
                            )
                            parsed["name"] = self.redact_message(raw_filename, 180)
                            yield {**common, "kind": "file", "attachment": parsed}
                        else:
                            yield {**common, "kind": "link", "linkCard": parsed}
                    if len(rows) < self.page_size:
                        break
                    offset += len(rows)
