"""Daemon / control Unix-domain socket directory isolation for macOS Seatbelt and Linux bwrap.

Ports Codex:
- ``codex-rs/uds/src/daemon_directory.rs`` (shared daemon socket dir resolution/validation)
- ``codex-rs/sandboxing/src/seatbelt_daemon.rs`` (mandatory Seatbelt pathname/UDS/ancestor denies)
- ``codex-rs/linux-sandbox/src/daemon_mounts.rs`` & ``bwrap.rs:798-830`` (Linux ``/proc/self/mountinfo``
  + Btrfs ``mnt_id`` verification + bind-mount alias masking)
"""

from __future__ import annotations

from collections.abc import Sequence
import ctypes
import json
import os
from pathlib import Path
import stat
import sys

BTRFS_SUPER_MAGIC = 0x9123683E


def shared_daemon_socket_directories() -> tuple[Path, ...]:
    """Return canonical privileged daemon/IPC UDS directories to isolate from sandboxes.

    Always includes both MiniCode's and Codex's per-UID daemon socket directories under
    canonical ``/tmp`` (resolving ``/tmp`` -> ``/private/tmp`` on macOS), plus any
    explicit override from ``MINICODE_DAEMON_SOCKET_DIR`` / ``CODEX_DAEMON_SOCKET_DIR``.
    """
    candidates: list[Path] = []
    for env_key in ("MINICODE_DAEMON_SOCKET_DIR", "CODEX_DAEMON_SOCKET_DIR"):
        raw = str(os.environ.get(env_key) or "").strip()
        if raw:
            try:
                candidates.append(Path(raw).expanduser().resolve(strict=False))
            except OSError:
                candidates.append(Path(raw).expanduser())
    if hasattr(os, "geteuid"):
        uid = os.geteuid()
        try:
            tmp_root = Path("/tmp").resolve()
        except OSError:
            tmp_root = Path("/tmp")
        candidates.append(tmp_root / f"minicode-daemon-{uid}")
        candidates.append(tmp_root / f"codex-daemon-{uid}")
    deduped: list[Path] = []
    seen: set[str] = set()
    for path in candidates:
        key = str(path)
        if key not in seen:
            seen.add(key)
            deduped.append(path)
    return tuple(deduped)


def prepare_shared_daemon_socket_directory(directory: Path) -> Path:
    """Ensure *directory* exists as a 0700 user-owned non-symlink directory."""
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    meta = os.lstat(directory)
    if (
        not stat.S_ISDIR(meta.st_mode)
        or (hasattr(os, "geteuid") and meta.st_uid != os.geteuid())
        or (meta.st_mode & 0o777) != 0o700
    ):
        raise PermissionError(
            "app-server socket directory must be a user-owned directory with mode 0700"
        )
    return directory


def seatbelt_daemon_protection_policy(directory: Path) -> str:
    """Emit mandatory Seatbelt deny rules for *directory* and its ancestors.

    Matches ``codex-rs/sandboxing/src/seatbelt_daemon.rs:7-24``:
    emitted AFTER all allow rules (including global unix-socket allows) so Seatbelt's
    last-match-wins semantics block file reads/writes, outbound unix-socket connections,
    and ancestor directory relocation (``file-write-unlink``).
    """
    variants: list[Path] = [directory]
    try:
        resolved = directory.resolve(strict=False)
        if resolved != directory:
            variants.append(resolved)
    except OSError:
        pass

    rules: list[str] = []
    seen_dirs: set[str] = set()
    seen_ancestors: set[str] = set()
    for target in variants:
        target_str = str(target)
        if target_str not in seen_dirs:
            seen_dirs.add(target_str)
            quoted = json.dumps(target_str)
            rules.append(
                f"(deny file-read* file-write* (literal {quoted}) (subpath {quoted}))\n"
                f"(deny network-outbound (remote unix-socket (subpath {quoted})))"
            )
        for ancestor in target.parents:
            anc_str = str(ancestor)
            if anc_str in seen_ancestors:
                continue
            seen_ancestors.add(anc_str)
            anc_quoted = json.dumps(anc_str)
            rules.append(
                f"(deny file-write-unlink (require-all (vnode-type DIRECTORY) (literal {anc_quoted})))"
            )
    return "\n".join(rules)


def decode_mountinfo_path(encoded: bytes) -> Path:
    """Decode Linux ``/proc/self/mountinfo`` octal escapes (``\\040``, ``\\011``, ``\\012``, ``\\134``)."""
    out = bytearray()
    idx = 0
    length = len(encoded)
    while idx < length:
        byte = encoded[idx]
        if byte == ord("\\"):
            esc = encoded[idx + 1 : idx + 4]
            if esc == b"040":
                out.append(ord(" "))
            elif esc == b"011":
                out.append(ord("\t"))
            elif esc == b"012":
                out.append(ord("\n"))
            elif esc == b"134":
                out.append(ord("\\"))
            else:
                raise OSError("invalid mountinfo path escape")
            idx += 4
            continue
        out.append(byte)
        idx += 1
    decoded = os.fsdecode(bytes(out))
    path = Path(decoded)
    if not path.is_absolute():
        raise OSError("mountinfo path is not absolute")
    return path


def _path_is_relative_to(path: Path, base: Path) -> bool:
    try:
        path.relative_to(base)
        return True
    except ValueError:
        return False


def _join_mount_root(root: Path, relative: Path) -> Path:
    if not relative.parts:
        return root
    return root / relative


def check_daemon_mounts(
    directory: Path,
    *,
    device: str,
    is_btrfs: bool,
    mount_id: str | None,
    mountinfo: bytes,
    masked_root: Path | None = None,
) -> list[Path]:
    """Pure 1:1 port of ``codex-rs/linux-sandbox/src/daemon_mounts.rs::check_mounts``.

    Parses ``/proc/self/mountinfo`` (supporting Btrfs per-subvolume device mismatch
    only when verified via ``mnt_id``), walks mount ancestry to detect covering mounts,
    locates all bind-mount aliases of *directory*, rejects nested mounts or direct
    directory/socket aliases with ``PermissionError``, and returns the sorted list of
    host paths to mask inside bubblewrap.
    """
    invalid_msg = "cannot establish app-server socket mount isolation"
    raw_mounts: list[tuple[bytes, bytes, bytes, bytes, Path, bytes]] = []
    for raw_line in mountinfo.split(b"\n"):
        if not raw_line:
            continue
        fields = raw_line.split(b" ")
        if len(fields) < 5:
            raise OSError(invalid_msg)
        mid, parent, mdev, root_bytes, dest_bytes = fields[:5]
        destination = decode_mountinfo_path(dest_bytes)
        try:
            sep_idx = fields.index(b"-", 5)
        except ValueError as exc:
            raise OSError(invalid_msg) from exc
        if sep_idx + 1 >= len(fields):
            raise OSError(invalid_msg)
        mount_fs = fields[sep_idx + 1]
        raw_mounts.append((mid, parent, mdev, root_bytes, destination, mount_fs))

    device_bytes = device.encode("ascii")
    selected_index: int | None = None
    if mount_id is not None:
        mount_id_bytes = mount_id.encode("ascii")
        matching = [
            (idx, entry)
            for idx, entry in enumerate(raw_mounts)
            if entry[0] == mount_id_bytes
        ]
        if len(matching) != 1:
            raise OSError(invalid_msg)
        idx, (_, _, mdev, _, _, mfs) = matching[0]
        if mdev != device_bytes and (not is_btrfs or mfs != b"btrfs"):
            raise OSError(invalid_msg)
        selected_index = idx

    mount_device = raw_mounts[selected_index][2] if selected_index is not None else device_bytes
    mounts: list[tuple[bytes, bytes, bytes, Path | None, Path]] = []
    for mid, parent, cand_dev, root_bytes, destination, _ in raw_mounts:
        parsed_root = (
            decode_mountinfo_path(root_bytes)
            if cand_dev in {device_bytes, mount_device}
            else None
        )
        mounts.append((mid, parent, cand_dev, parsed_root, destination))

    containing_mount: tuple[bytes, Path] | None = None
    if mount_id is not None and selected_index is not None:
        selected = mounts[selected_index]
        _, _, _, sel_root, sel_dest = selected
        if sel_root is None or not _path_is_relative_to(directory, sel_dest):
            raise OSError(invalid_msg)
        relative = directory.relative_to(sel_dest)
        current: tuple[bytes, bytes, bytes, Path | None, Path] | None = selected
        visible_child: Path | None = None
        visited: set[bytes] = set()
        while current is not None:
            cid, cparent, _, _, cdest = current
            if cid in visited:
                raise OSError(invalid_msg)
            visited.add(cid)
            for child_id, child_parent, _, _, child_dest in mounts:
                if (
                    child_id != cid
                    and child_parent == cid
                    and _path_is_relative_to(directory, child_dest)
                    and not (visible_child is not None and _path_is_relative_to(child_dest, visible_child))
                ):
                    raise OSError(invalid_msg)
            if cid == cparent:
                break
            visible_child = cdest
            current = next((entry for entry in mounts if entry[0] == cparent), None)
        location = _join_mount_root(sel_root, relative)
        containing_mount = (mount_id.encode("ascii"), sel_dest)
    else:
        locations: set[Path] = set()
        for _, _, _, mroot, mdest in mounts:
            if mroot is None:
                continue
            if _path_is_relative_to(directory, mdest):
                locations.add(_join_mount_root(mroot, directory.relative_to(mdest)))
        if len(locations) != 1:
            raise OSError(invalid_msg)
        location = next(iter(locations))

    mask_paths: set[Path] = {directory}
    for mid, _, _, mroot, mdest in mounts:
        nested = mdest != directory and _path_is_relative_to(mdest, directory)
        alias: tuple[Path, bool] | None = None
        if mroot is not None:
            if _path_is_relative_to(location, mroot):
                rel = location.relative_to(mroot)
                alias = (_join_mount_root(mdest, rel), bool(rel.parts))
            elif _path_is_relative_to(mroot, location):
                alias = (mdest, False)

        exposed_alias: tuple[Path, bool] | None = None
        if alias is not None:
            alias_path, can_mask = alias
            hidden = (
                containing_mount is not None
                and mid != containing_mount[0]
                and _path_is_relative_to(containing_mount[1], mdest)
                and _path_is_relative_to(alias_path, containing_mount[1])
            )
            if (
                not _path_is_relative_to(alias_path, directory)
                and not (masked_root is not None and _path_is_relative_to(alias_path, masked_root))
                and not hidden
            ):
                exposed_alias = (alias_path, can_mask)

        if nested or (exposed_alias is not None and not exposed_alias[1]):
            raise PermissionError(
                f"app-server socket directory has an unsupported host mount at {mdest}; "
                "remove the bind-mount alias or nested mount before starting the sandbox"
            )
        if exposed_alias is not None:
            mask_paths.add(exposed_alias[0])

    return sorted(mask_paths, key=str)


def _fd_is_btrfs_linux(fd: int) -> bool:
    if sys.platform != "linux":
        return False
    try:
        libc = ctypes.CDLL(None, use_errno=True)

        class _Statfs(ctypes.Structure):
            _fields_ = [("f_type", ctypes.c_long), ("_pad", ctypes.c_byte * 256)]

        buf = _Statfs()
        if libc.fstatfs(fd, ctypes.byref(buf)) == 0:
            return int(buf.f_type) == BTRFS_SUPER_MAGIC
    except Exception:
        pass
    return False


def daemon_socket_mask_paths(
    directory: Path,
    *,
    masked_root: Path | None = None,
) -> list[Path]:
    """Resolve all Linux host mount aliases for *directory* via ``/proc/self/mountinfo``."""
    flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0)
    fd = os.open(directory, flags)
    try:
        st = os.fstat(fd)
        dev = f"{os.major(st.st_dev)}:{os.minor(st.st_dev)}"
        is_btrfs = _fd_is_btrfs_linux(fd)
        mount_id: str | None = None
        try:
            fdinfo = Path(f"/proc/self/fdinfo/{fd}").read_text(encoding="utf-8", errors="ignore")
            for line in fdinfo.splitlines():
                if line.startswith("mnt_id:"):
                    raw_id = line.split(":", 1)[1].strip()
                    if raw_id.isdigit():
                        mount_id = raw_id
                        break
        except OSError:
            mount_id = None
        mountinfo = Path("/proc/self/mountinfo").read_bytes()
    finally:
        os.close(fd)
    return check_daemon_mounts(
        directory,
        device=dev,
        is_btrfs=is_btrfs,
        mount_id=mount_id,
        mountinfo=mountinfo,
        masked_root=masked_root,
    )


def append_daemon_socket_masks(
    args: list[str],
    mount_root: Path,
    daemon_directories: Sequence[Path],
) -> None:
    """Append bwrap ``--perms 000 --tmpfs <dest> --remount-ro <dest>`` masks after a bind mount.

    Matches ``codex-rs/linux-sandbox/src/bwrap.rs:798-830``.
    """
    if not daemon_directories:
        return
    try:
        source = mount_root.resolve(strict=False)
    except OSError:
        source = mount_root
    for daemon_dir in daemon_directories:
        if _path_is_relative_to(source, daemon_dir):
            raise PermissionError("app-server socket directory cannot be a sandbox mount root")
        if _path_is_relative_to(daemon_dir, source):
            relative = daemon_dir.relative_to(source)
            destination = _join_mount_root(mount_root, relative)
            dest_str = str(destination)
            args.extend(("--perms", "000", "--tmpfs", dest_str, "--remount-ro", dest_str))


__all__ = [
    "BTRFS_SUPER_MAGIC",
    "append_daemon_socket_masks",
    "check_daemon_mounts",
    "daemon_socket_mask_paths",
    "decode_mountinfo_path",
    "prepare_shared_daemon_socket_directory",
    "seatbelt_daemon_protection_policy",
    "shared_daemon_socket_directories",
]
