"""Controlled playback of an existing cover WAV.

The plugin only supplies an opaque order id. The host resolves the artifact and
hashes it; this module re-resolves the queue description, copies the bytes into
a private job file while hashing, and never calls a TTS provider.
"""
import hashlib
import json
import os
import re
import stat
import subprocess
import time
import uuid
from contextlib import contextmanager


MAX_BYTES = 64 * 1024 * 1024
MIN_BYTES = 44
COVER_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$")
FILE_ATTRIBUTE_REPARSE_POINT = 0x400


class TrustedCoverRoot:
    """Opaque root capability created only from host config."""

    __slots__ = ("path",)

    def __init__(self, path):
        self.path = path


def _cancelled(check):
    try:
        return bool(check and check())
    except Exception:
        return True


def _linked_path(path_value):
    try:
        literal = os.path.abspath(path_value)
        expected = os.path.join(os.path.realpath(os.path.dirname(literal)), os.path.basename(literal))
        real = os.path.realpath(literal)
        return os.path.normcase(os.path.normpath(expected)) != os.path.normcase(os.path.normpath(real))
    except Exception:
        return True


def _reparse_point(path_value):
    try:
        info = os.lstat(path_value)
        return (stat.S_ISLNK(info.st_mode)
                or bool(getattr(info, "st_file_attributes", 0) & FILE_ATTRIBUTE_REPARSE_POINT))
    except OSError:
        return True


def _assert_no_reparse_chain(path_value):
    absolute = os.path.abspath(path_value)
    drive, tail = os.path.splitdrive(absolute)
    current = drive + os.sep if drive else os.sep
    for part in [part for part in re.split(r"[\\/]+", tail) if part]:
        current = os.path.join(current, part)
        if not os.path.exists(current) or _reparse_point(current):
            raise ValueError("cover_root_invalid")


def _root(value):
    text = str(value or "").strip()
    if not text or not os.path.isabs(text):
        raise ValueError("cover_root_invalid")
    if os.path.islink(text) or _linked_path(text):
        raise ValueError("cover_root_invalid")
    _assert_no_reparse_chain(text)
    real = os.path.realpath(text)
    if not os.path.isdir(real):
        raise ValueError("cover_root_invalid")
    return real


def configured_root(config):
    """Only the host-owned config object may authorize a cover root."""
    value = (config or {}).get("cover", {}).get("dataRoot", "")
    return TrustedCoverRoot(_root(value))


def _trusted_root(value):
    if not isinstance(value, TrustedCoverRoot):
        raise ValueError("cover_root_untrusted")
    return _root(value.path)


def _artifact_path(root, relative):
    if isinstance(root, TrustedCoverRoot):
        root = _trusted_root(root)
    else:
        root = _root(root)
    text = str(relative or "").strip()
    if (not text or os.path.isabs(text) or re.match(r"^[A-Za-z]:", text)
            or "\0" in text or ":" in text):
        raise ValueError("cover_artifact_unsafe")
    parts = [part for part in re.split(r"[\\/]+", text) if part]
    if not parts or any(part in (".", "..") for part in parts) or "/".join(parts) != re.sub(r"\\", "/", text):
        raise ValueError("cover_artifact_unsafe")
    _assert_no_reparse_chain(root)
    current = root
    for index, part in enumerate(parts):
        current = os.path.join(current, part)
        stat = os.lstat(current)
        if _reparse_point(current) or _linked_path(current):
            raise ValueError("cover_artifact_unsafe")
        if index < len(parts) - 1 and not os.path.isdir(current):
            raise ValueError("cover_artifact_unsafe")
    stat = os.lstat(current)
    if not os.path.isfile(current) or stat.st_size < MIN_BYTES or stat.st_size > MAX_BYTES:
        raise ValueError("cover_artifact_invalid")
    return current


def _valid_wav_header(header):
    return len(header) >= 12 and header[:4] == b"RIFF" and header[8:12] == b"WAVE"


def _open_no_follow(path_value, flags):
    nofollow = getattr(os, "O_NOFOLLOW", 0)
    binary = getattr(os, "O_BINARY", 0)
    return os.open(path_value, flags | nofollow | binary, 0o600)


def _same_file(left, right):
    fields = ("st_dev", "st_ino", "st_size", "st_mtime_ns")
    return all(getattr(left, name, None) == getattr(right, name, None) for name in fields)


def copy_verified(source, target, expected_sha256, expected_size, cancelled=None):
    """Copy source into a private file, validating bytes before it is exposed."""
    expected_sha256 = str(expected_sha256 or "").lower()
    expected_size = int(expected_size)
    if not re.fullmatch(r"[a-f0-9]{64}", expected_sha256):
        raise ValueError("cover_hash_invalid")
    digest = hashlib.sha256()
    total = 0
    if _reparse_point(source) or _linked_path(source):
        raise ValueError("cover_artifact_unsafe")
    source_stat = os.stat(source, follow_symlinks=False)
    if source_stat.st_size != expected_size:
        raise ValueError("cover_size_changed")
    source_fd = None
    try:
        source_fd = _open_no_follow(source, os.O_RDONLY)
        opened_stat = os.fstat(source_fd)
        if not _same_file(source_stat, opened_stat):
            raise ValueError("cover_artifact_changed")
        with os.fdopen(source_fd, "rb") as src, open(target, "xb") as dst:
            source_fd = None
            header = src.read(12)
            if not _valid_wav_header(header):
                raise ValueError("cover_artifact_invalid")
            dst.write(header)
            digest.update(header)
            total = len(header)
            while True:
                if _cancelled(cancelled):
                    raise RuntimeError("cover_delivery_cancelled")
                chunk = src.read(64 * 1024)
                if not chunk:
                    break
                total += len(chunk)
                if total > MAX_BYTES:
                    raise ValueError("cover_artifact_too_large")
                dst.write(chunk)
                digest.update(chunk)
            dst.flush()
            os.fsync(dst.fileno())
            if not _same_file(opened_stat, os.fstat(src.fileno())):
                raise ValueError("cover_artifact_changed")
        if total != expected_size:
            raise ValueError("cover_size_changed")
        if digest.hexdigest() != expected_sha256:
            raise ValueError("cover_hash_mismatch")
        return total
    except Exception:
        if source_fd is not None:
            try:
                os.close(source_fd)
            except OSError:
                pass
        try:
            os.remove(target)
        except OSError:
            pass
        raise


def _private_job_directory(root):
    base = _root(root)
    data = os.path.join(base, "data")
    if not os.path.exists(data):
        os.mkdir(data)
    if _reparse_point(data) or _linked_path(data) or not os.path.isdir(data):
        raise ValueError("cover_job_directory_unsafe")
    directory = os.path.join(data, "voice-send-jobs")
    if not os.path.exists(directory):
        os.mkdir(directory)
    _assert_no_reparse_chain(directory)
    if _linked_path(directory) or not os.path.isdir(directory):
        raise ValueError("cover_job_directory_unsafe")
    return directory


def verify_private_audio(path_value, directory, expected_sha256, expected_size, cancelled=None):
    """Re-hash the copied WAV after the job handoff and before playback."""
    trusted = _artifact_path(directory, os.path.basename(path_value))
    if os.path.normcase(os.path.normpath(trusted)) != os.path.normcase(os.path.normpath(path_value)):
        raise ValueError("cover_job_unsafe")
    expected_sha256 = str(expected_sha256 or "").lower()
    expected_size = int(expected_size)
    if not re.fullmatch(r"[a-f0-9]{64}", expected_sha256):
        raise ValueError("cover_hash_invalid")
    digest = hashlib.sha256()
    total = 0
    fd = _open_no_follow(trusted, os.O_RDONLY)
    try:
        before = os.fstat(fd)
        if before.st_size != expected_size:
            raise ValueError("cover_size_changed")
        with os.fdopen(fd, "rb") as handle:
            fd = None
            header = handle.read(12)
            if not _valid_wav_header(header):
                raise ValueError("cover_artifact_invalid")
            digest.update(header)
            total = len(header)
            while True:
                if _cancelled(cancelled):
                    raise RuntimeError("cover_delivery_cancelled")
                chunk = handle.read(64 * 1024)
                if not chunk:
                    break
                total += len(chunk)
                digest.update(chunk)
            if not _same_file(before, os.fstat(handle.fileno())):
                raise ValueError("cover_artifact_changed")
    finally:
        if fd is not None:
            try:
                os.close(fd)
            except OSError:
                pass
    if total != expected_size or digest.hexdigest() != expected_sha256:
        raise ValueError("cover_hash_mismatch")
    return total


@contextmanager
def _send_slot(lock, check):
    if lock is None:
        yield
        return
    deadline = time.monotonic() + 15
    while not lock.acquire(timeout=0.1):
        if _cancelled(check):
            raise RuntimeError("cover_delivery_cancelled")
        if time.monotonic() >= deadline:
            raise TimeoutError("等待微信发送通道超时，尚未开始播放")
    try:
        if _cancelled(check):
            raise RuntimeError("cover_delivery_cancelled")
        yield
    finally:
        lock.release()


def deliver(root, cover_id, cover_root, cover_artifact, cover_sha256, cover_size,
            hwnd, prepare, log, cancelled=None, outcome=None, send_lock=None):
    """Deliver one verified cover WAV through the existing recording channel."""
    if not COVER_ID.fullmatch(str(cover_id or "")):
        raise ValueError("cover_id_invalid")
    trusted_root = _trusted_root(cover_root)
    source = _artifact_path(trusted_root, cover_artifact)
    directory = _private_job_directory(root)
    path = os.path.join(directory, uuid.uuid4().hex + ".json")
    audio = path + ".wav"
    process = None
    released = False

    def check():
        if _cancelled(cancelled):
            raise RuntimeError("cover_delivery_cancelled")

    try:
        check()
        trusted_root = _trusted_root(cover_root)
        copy_verified(source, audio, cover_sha256, cover_size, cancelled=check)
        with open(path, "x", encoding="utf-8") as handle:
            json.dump({
                "Mode": "cover",
                "Sha256": str(cover_sha256).lower(),
                "Size": int(cover_size),
                "Hwnd": int(hwnd),
            }, handle, ensure_ascii=False)
        process = subprocess.Popen(
            [os.path.join(root, "WhaleLauncher.exe"), "--voice-reply-job", path],
            cwd=root,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        deadline = time.monotonic() + 30
        while process.poll() is None and not os.path.exists(path + ".ready"):
            check()
            if time.monotonic() > deadline:
                raise TimeoutError("原音频校验或声卡准备超时")
            time.sleep(0.1)
        if not os.path.exists(path + ".ready") or process.poll() is not None:
            raise RuntimeError("原音频工作进程未就绪")
        with _send_slot(send_lock, check):
            check()
            trusted_root = _trusted_root(cover_root)
            if source != _artifact_path(trusted_root, cover_artifact):
                raise RuntimeError("翻唱原音频路径在播放前发生变化")
            verify_private_audio(audio, directory, cover_sha256, cover_size, cancelled=check)
            chat = prepare()
            if not chat:
                raise RuntimeError("无法确认目标账号或会话")
            check()
            with open(path + ".go.tmp", "x", encoding="utf-8") as handle:
                json.dump({"Chat": chat}, handle, ensure_ascii=False)
            os.replace(path + ".go.tmp", path + ".go")
            released = True
            deadline = time.monotonic() + 90
            while process.poll() is None:
                check()
                if time.monotonic() > deadline:
                    raise TimeoutError("原音频播放发送超时")
                try:
                    process.wait(timeout=0.1)
                except subprocess.TimeoutExpired:
                    pass
        if os.path.exists(path + ".result"):
            with open(path + ".result", encoding="utf-8-sig") as handle:
                result = json.load(handle)
            status = result.get("Status")
            if outcome is not None:
                outcome.update(Status=status, Error=str(result.get("Error", "")))
            log("翻唱原音频：", status, result.get("Error", ""))
            return status in ("sent_unconfirmed", "uncertain")
        if outcome is not None:
            outcome.update(Status="uncertain" if released else "failed", Error="未收到原音频工作进程结果")
        return released
    except Exception as exc:
        if outcome is not None:
            outcome.update(Status="uncertain" if released else "failed", Error=str(exc))
        log("翻唱原音频未完成：", str(exc))
        return released
    finally:
        if process is not None and process.poll() is None:
            try:
                with open(path + ".cancel", "w", encoding="utf-8"):
                    pass
                process.wait(timeout=5)
            except Exception:
                pass
        if process is None or process.poll() is not None:
            for suffix in ("", ".wav", ".ready", ".go", ".go.tmp", ".result", ".cancel", ".claimed"):
                try:
                    os.remove(path + suffix)
                except OSError:
                    pass
