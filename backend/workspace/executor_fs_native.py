"""Source no-follow primitives; path admission and OS isolation happen outside.

POSIX operations stay anchored to directory descriptors. Windows uses the
same NtCreateFile OBJ_DONT_REPARSE boundary and Windows 10 volume-root
fallback as Source no_follow/windows.rs and windows_volume_fallback.rs.
"""
from __future__ import annotations

from contextlib import contextmanager
import errno
import os
from pathlib import Path
import stat
import sys
from typing import Any

_STATUS_REPARSE_POINT_ENCOUNTERED = 0xC000050B
_OBJ_CASE_INSENSITIVE = 0x40
_OBJ_DONT_REPARSE = 0x1000
_FILE_OPEN = 1
_FILE_CREATE = 2
_FILE_OPEN_IF = 3
_FILE_DIRECTORY_FILE = 0x00000001
_FILE_SYNCHRONOUS_IO_NONALERT = 0x00000020
_FILE_NON_DIRECTORY_FILE = 0x00000040
_FILE_OPEN_REPARSE_POINT = 0x00200000
_FILE_READ_ATTRIBUTES = 0x00000080
_FILE_TRAVERSE = 0x00000020
_SYNCHRONIZE = 0x00100000
_FILE_ATTRIBUTE_DIRECTORY = 0x00000010
_FILE_ATTRIBUTE_REPARSE_POINT = 0x00000400
_FILE_TYPE_DISK = 1
_VOLUME_NAME_NT = 2
_DOS_DRIVE_ROOT_LEN = len("\\??\\C:\\")

if os.name != "nt":
    _POSIX_DIR_SEARCH_FLAG = getattr(
        os,
        "O_PATH",
        getattr(os, "O_SEARCH", 0x40000000 if sys.platform == "darwin" else os.O_RDONLY),
    )

if os.name == "nt":
    import ctypes
    from ctypes import wintypes
    import msvcrt

    class _UnicodeString(ctypes.Structure):
        _fields_ = [
            ("Length", wintypes.USHORT),
            ("MaximumLength", wintypes.USHORT),
            ("Buffer", wintypes.LPWSTR),
        ]

    class _ObjectAttributes(ctypes.Structure):
        _fields_ = [
            ("Length", wintypes.ULONG),
            ("RootDirectory", wintypes.HANDLE),
            ("ObjectName", ctypes.POINTER(_UnicodeString)),
            ("Attributes", wintypes.ULONG),
            ("SecurityDescriptor", wintypes.LPVOID),
            ("SecurityQualityOfService", wintypes.LPVOID),
        ]

    class _IoStatusBlock(ctypes.Structure):
        _fields_ = [
            ("Status", ctypes.c_void_p),
            ("Information", ctypes.c_size_t),
        ]

    class _SecurityQualityOfService(ctypes.Structure):
        _fields_ = [
            ("Length", wintypes.DWORD),
            ("ImpersonationLevel", ctypes.c_int),
            ("ContextTrackingMode", ctypes.c_ubyte),
            ("EffectiveOnly", ctypes.c_ubyte),
        ]

    class _ByHandleFileInformation(ctypes.Structure):
        _fields_ = [
            ("dwFileAttributes", wintypes.DWORD),
            ("ftCreationTime", wintypes.FILETIME),
            ("ftLastAccessTime", wintypes.FILETIME),
            ("ftLastWriteTime", wintypes.FILETIME),
            ("dwVolumeSerialNumber", wintypes.DWORD),
            ("nFileSizeHigh", wintypes.DWORD),
            ("nFileSizeLow", wintypes.DWORD),
            ("nNumberOfLinks", wintypes.DWORD),
            ("nFileIndexHigh", wintypes.DWORD),
            ("nFileIndexLow", wintypes.DWORD),
        ]

    # Bind Win32/NT ABIs once at module import time for thread-safe reuse.
    _kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    _ntdll = ctypes.WinDLL("ntdll")

    _create_regular_file = _kernel32.CreateFileW
    _create_regular_file.restype = wintypes.HANDLE
    _create_regular_file.argtypes = [
        wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, wintypes.LPVOID,
        wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE,
    ]

    _close_handle = _kernel32.CloseHandle
    _close_handle.restype = wintypes.BOOL
    _close_handle.argtypes = [wintypes.HANDLE]

    _get_file_type = _kernel32.GetFileType
    _get_file_type.restype = wintypes.DWORD
    _get_file_type.argtypes = [wintypes.HANDLE]

    _get_file_information_by_handle = _kernel32.GetFileInformationByHandle
    _get_file_information_by_handle.restype = wintypes.BOOL
    _get_file_information_by_handle.argtypes = [wintypes.HANDLE, ctypes.POINTER(_ByHandleFileInformation)]

    _get_final_path_name_by_handle = _kernel32.GetFinalPathNameByHandleW
    _get_final_path_name_by_handle.restype = wintypes.DWORD
    _get_final_path_name_by_handle.argtypes = [wintypes.HANDLE, wintypes.LPWSTR, wintypes.DWORD, wintypes.DWORD]

    _set_file_information_by_handle = _kernel32.SetFileInformationByHandle
    _set_file_information_by_handle.restype = wintypes.BOOL
    _set_file_information_by_handle.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_void_p, ctypes.c_uint]

    _delete_file_w = _kernel32.DeleteFileW
    _delete_file_w.restype = wintypes.BOOL
    _delete_file_w.argtypes = [wintypes.LPCWSTR]

    _nt_create_file = _ntdll.NtCreateFile
    _nt_create_file.restype = wintypes.LONG
    _nt_create_file.argtypes = [
        ctypes.POINTER(wintypes.HANDLE), wintypes.DWORD, ctypes.POINTER(_ObjectAttributes),
        ctypes.POINTER(_IoStatusBlock), ctypes.c_void_p, wintypes.ULONG, wintypes.ULONG,
        wintypes.ULONG, wintypes.ULONG, ctypes.c_void_p, wintypes.ULONG,
    ]

    _rtl_ntstatus_to_dos_error = _ntdll.RtlNtStatusToDosError
    _rtl_ntstatus_to_dos_error.argtypes = [wintypes.LONG]
    _rtl_ntstatus_to_dos_error.restype = wintypes.ULONG


def _is_local_volume_root(name: str) -> bool:
    """Match Codex `windows_volume_fallback::is_local_volume_root`."""
    prefix = "\\Device\\HarddiskVolume"
    if not name.startswith(prefix) or not name.endswith("\\"):
        return False
    number = name[len(prefix):-1]
    return bool(number) and number.isascii() and number.isdigit()


def _is_dos_drive_nt_path(value: str) -> bool:
    return (
        len(value) >= _DOS_DRIVE_ROOT_LEN
        and value.startswith("\\??\\")
        and value[4].isascii()
        and value[4].isalpha()
        and value[5:7] == ":\\"
    )


def _validate_normalized_absolute_path(path: Path) -> None:
    if not path.is_absolute() or any(part in {".", ".."} for part in path.parts):
        raise OSError(errno.EINVAL, "no-follow filesystem operations require a normalized absolute path", str(path))


@contextmanager
def parent_fd(path: Path):
    _validate_normalized_absolute_path(path)
    if len(path.parts) == 1:
        raise OSError(errno.EINVAL, "path must name an entry", str(path))
    flags = _POSIX_DIR_SEARCH_FLAG | os.O_DIRECTORY | os.O_CLOEXEC
    descriptor = os.open(path.anchor, flags)
    try:
        for part in path.parts[1:-1]:
            next_fd = os.open(part, flags | os.O_NOFOLLOW, dir_fd=descriptor)
            os.close(descriptor)
            descriptor = next_fd
        yield descriptor, path.name
    finally:
        os.close(descriptor)


def _nt_open_handle(
    nt_name: str,
    root_handle: Any,
    access: int,
    disposition: int,
    options: int,
    attributes_flags: int,
) -> tuple[int, int]:
    encoded_length = len(nt_name.encode("utf-16-le", errors="surrogatepass"))
    if encoded_length + 2 > 65535:
        raise OSError(errno.ENAMETOOLONG, "filesystem path is too long", nt_name)
    buffer = ctypes.create_unicode_buffer(nt_name)
    name = _UnicodeString(encoded_length, encoded_length + 2, ctypes.cast(buffer, wintypes.LPWSTR))
    qos = _SecurityQualityOfService(ctypes.sizeof(_SecurityQualityOfService), 1, 0, 1)
    attributes = _ObjectAttributes(
        ctypes.sizeof(_ObjectAttributes),
        root_handle,
        ctypes.pointer(name),
        attributes_flags,
        None,
        ctypes.cast(ctypes.pointer(qos), wintypes.LPVOID),
    )
    status_block, handle = _IoStatusBlock(), wintypes.HANDLE()
    status_code = _nt_create_file(
        ctypes.byref(handle),
        access | _SYNCHRONIZE,
        ctypes.byref(attributes),
        ctypes.byref(status_block),
        None,
        0x80,
        7,
        disposition,
        options | _FILE_SYNCHRONOUS_IO_NONALERT,
        None,
        0,
    )
    return int(status_code), int(handle.value or 0)


def _open_volume_root(root_nt_name: str, path: Path) -> int:
    status_code, handle_value = _nt_open_handle(
        root_nt_name,
        None,
        _FILE_READ_ATTRIBUTES | _FILE_TRAVERSE,
        _FILE_OPEN,
        _FILE_DIRECTORY_FILE | _FILE_OPEN_REPARSE_POINT,
        _OBJ_CASE_INSENSITIVE,
    )
    if status_code < 0:
        if (status_code & 0xFFFFFFFF) == _STATUS_REPARSE_POINT_ENCOUNTERED:
            raise OSError(errno.EINVAL, "path contains a reparse point", str(path))
        raise ctypes.WinError(_rtl_ntstatus_to_dos_error(status_code))
    try:
        info = _ByHandleFileInformation()
        if not _get_file_information_by_handle(handle_value, ctypes.byref(info)):
            raise ctypes.WinError(ctypes.get_last_error())
        attrs = int(info.dwFileAttributes)
        if not (attrs & _FILE_ATTRIBUTE_DIRECTORY) or (attrs & _FILE_ATTRIBUTE_REPARSE_POINT):
            raise OSError(errno.EINVAL, "path contains a reparse point", str(path))
        final_buf = ctypes.create_unicode_buffer(128)
        length = _get_final_path_name_by_handle(handle_value, final_buf, 128, _VOLUME_NAME_NT)
        if length == 0:
            raise ctypes.WinError(ctypes.get_last_error())
        if length >= 128 or not _is_local_volume_root(final_buf.value[:length]):
            raise OSError(errno.EINVAL, "path contains a reparse point", str(path))
        return handle_value
    except BaseException:
        _close_handle(handle_value)
        raise


def _nt_open(path: Path, access: int, disposition: int, options: int = 0) -> int:
    value = str(path)
    if value.startswith("\\\\?\\UNC\\"):
        value = "\\??\\UNC\\" + value[8:]
    elif value.startswith("\\\\?\\"):
        value = "\\??\\" + value[4:]
    elif value.startswith("\\\\"):
        value = "\\??\\UNC\\" + value[2:]
    elif path.is_absolute() and len(path.drive) == 2:
        value = "\\??\\" + value
    else:
        raise OSError(errno.EINVAL, "no-follow filesystem operations require a local disk or UNC path", str(path))

    status_code, handle_value = _nt_open_handle(
        value,
        None,
        access,
        disposition,
        options,
        _OBJ_CASE_INSENSITIVE | _OBJ_DONT_REPARSE,
    )
    if status_code < 0 and (status_code & 0xFFFFFFFF) == _STATUS_REPARSE_POINT_ENCOUNTERED and _is_dos_drive_nt_path(value):
        # Windows 10 OBJ_DONT_REPARSE rejects DOS drive-letter aliases (\??\C:\...).
        # Verify the volume root is a real physical disk directory, then reopen the
        # relative path underneath it with OBJ_DONT_REPARSE still enforced.
        root_handle = _open_volume_root(value[:_DOS_DRIVE_ROOT_LEN], path)
        try:
            relative_name = value[_DOS_DRIVE_ROOT_LEN:]
            status_code, handle_value = _nt_open_handle(
                relative_name,
                root_handle,
                access,
                disposition,
                options,
                _OBJ_CASE_INSENSITIVE | _OBJ_DONT_REPARSE,
            )
        finally:
            _close_handle(root_handle)

    if status_code < 0:
        if (status_code & 0xFFFFFFFF) == _STATUS_REPARSE_POINT_ENCOUNTERED:
            raise OSError(errno.EINVAL, "path contains a reparse point", str(path))
        raise ctypes.WinError(_rtl_ntstatus_to_dos_error(status_code))
    return msvcrt.open_osfhandle(handle_value, os.O_BINARY | (os.O_WRONLY if access & 0x2 else os.O_RDONLY))


def open_regular(path: Path, mode: str, *, follow: bool = True) -> int:
    if mode not in {"read", "replace"}:
        raise OSError(errno.EINVAL, "file mode must be read or replace", str(path))
    if os.name == "nt":
        if not follow:
            access = 0x120089 if mode == "read" else _FILE_READ_ATTRIBUTES | 0x2
            descriptor = _nt_open(path, access, _FILE_OPEN if mode == "read" else _FILE_OPEN_IF, _FILE_NON_DIRECTORY_FILE)
        else:
            handle = _create_regular_file(
                str(path),
                0x80000000 if mode == "read" else 0x40000000,
                7,
                None,
                3 if mode == "read" else 2,
                0x00100000 | 0x00010000,
                None,
            )
            if handle == ctypes.c_void_p(-1).value:
                raise ctypes.WinError(ctypes.get_last_error())
            descriptor = msvcrt.open_osfhandle(handle, os.O_BINARY | (os.O_RDONLY if mode == "read" else os.O_WRONLY))
    else:
        flags = (
            (os.O_RDONLY if mode == "read" else os.O_WRONLY | os.O_CREAT)
            | os.O_NONBLOCK
            | os.O_CLOEXEC
            | getattr(os, "O_NOCTTY", 0)
        )
        if follow:
            descriptor = os.open(path, flags | (os.O_TRUNC if mode == "replace" else 0), 0o666)
        else:
            with parent_fd(path) as (parent, leaf):
                descriptor = os.open(leaf, flags | os.O_NOFOLLOW, 0o666, dir_fd=parent)
    try:
        if os.name == "nt" and _get_file_type(msvcrt.get_osfhandle(descriptor)) != _FILE_TYPE_DISK:
            raise OSError(errno.EINVAL, "path is not a regular disk file", str(path))
        if not stat.S_ISREG(os.fstat(descriptor).st_mode):
            raise OSError(errno.EINVAL, "path is not a regular file", str(path))
        if mode == "replace" and not follow:
            os.ftruncate(descriptor, 0)
        return descriptor
    except BaseException:
        os.close(descriptor)
        raise


def nofollow_stat(path: Path):
    if os.name == "nt":
        descriptor = _nt_open(path, _FILE_READ_ATTRIBUTES, _FILE_OPEN)
        try:
            return os.fstat(descriptor)
        finally:
            os.close(descriptor)
    if path == Path(path.anchor):
        result = path.stat()
    else:
        with parent_fd(path) as (parent, leaf):
            result = os.stat(leaf, dir_fd=parent, follow_symlinks=False)
    if stat.S_ISLNK(result.st_mode):
        raise OSError(errno.EINVAL, "path contains a symbolic link", str(path))
    return result


def nofollow_mkdir(path: Path, recursive: bool) -> None:
    _validate_normalized_absolute_path(path)
    if os.name == "nt":
        targets = list(reversed(path.parents))[1:] + [path] if recursive else [path]
        for target in targets:
            descriptor = _nt_open(target, _FILE_READ_ATTRIBUTES, _FILE_OPEN_IF if recursive else _FILE_CREATE, _FILE_DIRECTORY_FILE)
            os.close(descriptor)
        return
    if path == Path(path.anchor):
        if not recursive:
            raise FileExistsError(errno.EEXIST, "directory already exists", str(path))
        return
    if not recursive:
        with parent_fd(path) as (parent, leaf):
            os.mkdir(leaf, dir_fd=parent)
        return
    flags = _POSIX_DIR_SEARCH_FLAG | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
    descriptor = os.open(path.anchor, flags)
    try:
        for part in path.parts[1:]:
            try:
                next_fd = os.open(part, flags, dir_fd=descriptor)
            except FileNotFoundError:
                try:
                    os.mkdir(part, dir_fd=descriptor)
                except FileExistsError:
                    pass
                next_fd = os.open(part, flags, dir_fd=descriptor)
            os.close(descriptor)
            descriptor = next_fd
    finally:
        os.close(descriptor)


def nofollow_remove(path: Path, *, recursive: bool, force: bool) -> None:
    if recursive:
        raise OSError(errno.ENOTSUP, "recursive no-follow removal is unsupported", str(path))
    try:
        if os.name == "nt":
            metadata = nofollow_stat(path)
            descriptor = _nt_open(path, 0x10000, _FILE_OPEN, _FILE_DIRECTORY_FILE if stat.S_ISDIR(metadata.st_mode) else _FILE_NON_DIRECTORY_FILE)
            try:
                disposition = ctypes.c_ubyte(1)
                if not _set_file_information_by_handle(msvcrt.get_osfhandle(descriptor), 4, ctypes.byref(disposition), 1):
                    raise ctypes.WinError(ctypes.get_last_error())
            finally:
                os.close(descriptor)
        else:
            with parent_fd(path) as (parent, leaf):
                metadata = os.stat(leaf, dir_fd=parent, follow_symlinks=False)
                if stat.S_ISLNK(metadata.st_mode):
                    raise OSError(errno.EINVAL, "path contains a symbolic link", str(path))
                (os.rmdir if stat.S_ISDIR(metadata.st_mode) else os.unlink)(leaf, dir_fd=parent)
    except FileNotFoundError:
        if not force:
            raise


def remove_file(path: Path) -> None:
    if os.name != "nt":
        path.unlink()
        return

    # Source DirectFileSystem calls std::fs::remove_file / DeleteFileW even
    # for directory reparse points. Python unlink instead removes junctions
    # through RemoveDirectoryW, which would turn Source's real error into a
    # successful mutation.
    if not _delete_file_w(str(path)):
        raise ctypes.WinError(ctypes.get_last_error())
