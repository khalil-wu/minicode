"""Pure-Python Linux classic BPF (seccomp) filter builder for Bubblewrap fallback.

Ports Codex `codex-rs/linux-sandbox/src/seccomp.rs` 1:1 so the Python `bwrap`
fallback path enforces syscall-level restrictions via `--seccomp <fd>` across
`x86_64` and `aarch64`:
- `restricted`: no network (`!allow_network`); denies `ptrace`, `process_vm_*`,
  `io_uring_*`, network socket/connect/bind/accept/send/sockopt syscalls, and
  restricts `socket`/`socketpair` to `AF_UNIX`.
- `proxy_routed`: managed network proxy; denies `ptrace`, `process_vm_*`,
  `io_uring_*`, restricts `socket` to `AF_INET`/`AF_INET6` (plus `AF_UNIX` only
  when `dangerouslyAllowAllUnixSockets` is enabled), and restricts `socketpair`
  to `AF_UNIX`.
- `vm_socket_restricted`: filesystem-restricted with ordinary network; denies
  `io_uring_*` and `AF_VSOCK` on `socket`/`socketpair` (preventing WSL2 vsock
  host-bridge bypasses).
"""

from __future__ import annotations

import platform
import struct
from collections.abc import Mapping
from typing import Any

# Classic BPF opcodes (linux/filter.h)
_BPF_LD = 0x00
_BPF_W = 0x00
_BPF_ABS = 0x20
_BPF_JMP = 0x05
_BPF_JEQ = 0x10
_BPF_K = 0x00
_BPF_RET = 0x06

_BPF_LD_W_ABS = _BPF_LD | _BPF_W | _BPF_ABS
_BPF_JMP_JEQ_K = _BPF_JMP | _BPF_JEQ | _BPF_K
_BPF_RET_K = _BPF_RET | _BPF_K

# seccomp_data struct offsets (linux/seccomp.h)
_OFF_NR = 0
_OFF_ARCH = 4
_OFF_ARG0_LO = 16  # little-endian low 32 bits of args[0]

# seccomp return actions
_SECCOMP_RET_KILL_PROCESS = 0x80000000
_SECCOMP_RET_ERRNO = 0x00050000
_SECCOMP_RET_ALLOW = 0x7FFF0000
_EPERM = 1

# Audit architectures (linux/audit.h)
_AUDIT_ARCH_X86_64 = 0xC000003E
_AUDIT_ARCH_AARCH64 = 0xC00000B7

# Socket address families (linux/socket.h)
_AF_UNIX = 1
_AF_INET = 2
_AF_INET6 = 10
_AF_VSOCK = 40

# Linux syscall tables by architecture
_SYSCALLS_X86_64: dict[str, int] = {
    "socket": 41,
    "connect": 42,
    "accept": 43,
    "sendto": 44,
    "shutdown": 48,
    "bind": 49,
    "listen": 50,
    "getsockname": 51,
    "getpeername": 52,
    "socketpair": 53,
    "setsockopt": 54,
    "getsockopt": 55,
    "ptrace": 101,
    "accept4": 288,
    "recvmmsg": 299,
    "sendmmsg": 307,
    "process_vm_readv": 310,
    "process_vm_writev": 311,
    "io_uring_setup": 425,
    "io_uring_enter": 426,
    "io_uring_register": 427,
}

_SYSCALLS_AARCH64: dict[str, int] = {
    "ptrace": 117,
    "socket": 198,
    "socketpair": 199,
    "bind": 200,
    "listen": 201,
    "accept": 202,
    "connect": 203,
    "getsockname": 204,
    "getpeername": 205,
    "sendto": 206,
    "setsockopt": 208,
    "getsockopt": 209,
    "shutdown": 210,
    "accept4": 242,
    "recvmmsg": 243,
    "sendmmsg": 269,
    "process_vm_readv": 270,
    "process_vm_writev": 271,
    "io_uring_setup": 425,
    "io_uring_enter": 426,
    "io_uring_register": 427,
}

_ARCH_SPECS: dict[str, tuple[int, dict[str, int]]] = {
    "x86_64": (_AUDIT_ARCH_X86_64, _SYSCALLS_X86_64),
    "amd64": (_AUDIT_ARCH_X86_64, _SYSCALLS_X86_64),
    "aarch64": (_AUDIT_ARCH_AARCH64, _SYSCALLS_AARCH64),
    "arm64": (_AUDIT_ARCH_AARCH64, _SYSCALLS_AARCH64),
}


def _stmt(code: int, k: int) -> tuple[int, int, int, int]:
    return (code, 0, 0, k)


def _jump(code: int, k: int, jt: int, jf: int) -> tuple[int, int, int, int]:
    return (code, jt, jf, k)


def seccomp_mode_for_policy(
    resolved: Any,
    *,
    proxy_routing_active: bool | None = None,
) -> tuple[str | None, bool]:
    """Return `(mode, allow_all_unix_sockets)` matching Codex `seccomp.rs:107-128`.

    When `proxy_routing_active` is explicitly `False` (or unset on a non-proxied
    path), managed-network policies fail closed to `"restricted"` instead of
    emitting `"proxy_routed"` without an active proxy-routing bridge.
    """
    network = resolved.managed_network if isinstance(getattr(resolved, "managed_network", None), Mapping) else {}
    allow_all_unix = bool(
        network.get("dangerouslyAllowAllUnixSockets")
        or network.get("dangerously_allow_all_unix_sockets")
    )
    enforce_managed = bool(getattr(resolved, "enforce_managed_network", False))
    allow_network = bool(getattr(resolved, "allow_network", False))
    if proxy_routing_active is None:
        resolved_proxy_active = getattr(resolved, "proxy_routing_active", None)
        proxy_active = enforce_managed if resolved_proxy_active is None else bool(resolved_proxy_active)
    else:
        proxy_active = bool(proxy_routing_active)
    if not allow_network or enforce_managed:
        return ("proxy_routed" if proxy_active else "restricted"), allow_all_unix
    # codex-rs/linux-sandbox/src/seccomp.rs:63 checks has_full_disk_write_access(),
    # so ROOT:WRITE narrowed by read-only/deny carveouts still blocks io_uring & AF_VSOCK.
    if not getattr(resolved, "full_disk_write", False):
        return "vm_socket_restricted", allow_all_unix
    return None, allow_all_unix


def build_linux_seccomp_bpf(
    mode: str,
    *,
    allow_all_unix_sockets: bool = False,
    arch: str | None = None,
) -> bytes | None:
    """Assemble raw classic BPF bytes suitable for `bwrap --seccomp <fd>`.

    Returns `None` on unsupported CPU architectures.
    """
    machine = str(arch or platform.machine() or "").strip().lower()
    spec = _ARCH_SPECS.get(machine)
    if spec is None:
        return None
    audit_arch, syscalls = spec

    deny_unconditional: list[int] = [
        syscalls["io_uring_setup"],
        syscalls["io_uring_enter"],
        syscalls["io_uring_register"],
    ]
    if mode != "vm_socket_restricted":
        deny_unconditional.extend([
            syscalls["ptrace"],
            syscalls["process_vm_readv"],
            syscalls["process_vm_writev"],
        ])

    # Per-syscall arg0 (domain) policy:
    # ("allow_only", (domain, ...)) -> allow only listed domains, deny all others
    # ("deny_only", (domain, ...))  -> deny listed domains, allow all others
    arg0_rules: list[tuple[int, str, tuple[int, ...]]] = []
    if mode == "restricted":
        deny_unconditional.extend([
            syscalls["connect"],
            syscalls["accept"],
            syscalls["accept4"],
            syscalls["bind"],
            syscalls["listen"],
            syscalls["getpeername"],
            syscalls["getsockname"],
            syscalls["shutdown"],
            syscalls["sendto"],
            syscalls["sendmmsg"],
            syscalls["recvmmsg"],
            syscalls["getsockopt"],
            syscalls["setsockopt"],
        ])
        arg0_rules.append((syscalls["socket"], "allow_only", (_AF_UNIX,)))
        arg0_rules.append((syscalls["socketpair"], "allow_only", (_AF_UNIX,)))
    elif mode == "proxy_routed":
        allowed_socket_domains = (
            (_AF_INET, _AF_INET6, _AF_UNIX)
            if allow_all_unix_sockets
            else (_AF_INET, _AF_INET6)
        )
        arg0_rules.append((syscalls["socket"], "allow_only", allowed_socket_domains))
        arg0_rules.append((syscalls["socketpair"], "allow_only", (_AF_UNIX,)))
    elif mode == "vm_socket_restricted":
        arg0_rules.append((syscalls["socket"], "deny_only", (_AF_VSOCK,)))
        arg0_rules.append((syscalls["socketpair"], "deny_only", (_AF_VSOCK,)))
    else:
        raise ValueError(f"Unsupported seccomp mode: {mode}")

    # Build symbolic instruction list with labeled jumps so offsets are exact.
    # Layout:
    #   [prologue: arch check + load nr]
    #   [unconditional deny checks -> jump to DENY]
    #   [arg0 conditional blocks -> jump to ALLOW or DENY]
    #   [ALLOW: RET SECCOMP_RET_ALLOW]
    #   [DENY:  RET SECCOMP_RET_ERRNO | EPERM]
    #   [KILL:  RET SECCOMP_RET_KILL_PROCESS]
    ops: list[tuple[str, Any]] = [
        ("ins", _stmt(_BPF_LD_W_ABS, _OFF_ARCH)),
        ("jeq_label", (audit_arch, None, "KILL")),  # if arch != expected -> KILL
        ("ins", _stmt(_BPF_LD_W_ABS, _OFF_NR)),
    ]

    for nr in sorted(set(deny_unconditional)):
        ops.append(("jeq_label", (nr, "DENY", None)))

    for idx, (nr, kind, domains) in enumerate(arg0_rules):
        next_label = f"ARG_NEXT_{idx}"
        ops.append(("jeq_label", (nr, None, next_label)))
        ops.append(("ins", _stmt(_BPF_LD_W_ABS, _OFF_ARG0_LO)))
        if kind == "allow_only":
            for domain in domains:
                ops.append(("jeq_label", (domain, "ALLOW", None)))
            ops.append(("ins", _stmt(_BPF_RET_K, _SECCOMP_RET_ERRNO | _EPERM)))
        else:
            for domain in domains:
                ops.append(("jeq_label", (domain, "DENY", None)))
            ops.append(("ins", _stmt(_BPF_RET_K, _SECCOMP_RET_ALLOW)))
        ops.append(("label", next_label))
        ops.append(("ins", _stmt(_BPF_LD_W_ABS, _OFF_NR)))

    ops.append(("label", "ALLOW"))
    ops.append(("ins", _stmt(_BPF_RET_K, _SECCOMP_RET_ALLOW)))
    ops.append(("label", "DENY"))
    ops.append(("ins", _stmt(_BPF_RET_K, _SECCOMP_RET_ERRNO | _EPERM)))
    ops.append(("label", "KILL"))
    ops.append(("ins", _stmt(_BPF_RET_K, _SECCOMP_RET_KILL_PROCESS)))

    # Resolve labels to instruction indices.
    label_pos: dict[str, int] = {}
    pc = 0
    for tag, payload in ops:
        if tag == "label":
            label_pos[payload] = pc
        else:
            pc += 1

    instructions: list[tuple[int, int, int, int]] = []
    pc = 0
    for tag, payload in ops:
        if tag == "label":
            continue
        if tag == "ins":
            instructions.append(payload)
        elif tag == "jeq_label":
            val, true_label, false_label = payload
            jt = (label_pos[true_label] - (pc + 1)) if true_label is not None else 0
            jf = (label_pos[false_label] - (pc + 1)) if false_label is not None else 0
            if not (0 <= jt <= 255 and 0 <= jf <= 255):
                raise ValueError(f"BPF jump offset out of range: jt={jt}, jf={jf}")
            instructions.append(_jump(_BPF_JMP_JEQ_K, val, jt, jf))
        pc += 1

    return b"".join(struct.pack("<HBBI", code, jt, jf, k) for code, jt, jf, k in instructions)
