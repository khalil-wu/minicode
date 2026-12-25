import { useEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "../i18n";
import { formatBytes } from "../lib/format-bytes";
import { apiBase, authHeaders, errorMessageFromResponseText, fetchWithTimeout } from "../protocol/api";
import { appendWorkspaceOwner, workspaceRequestPath, type WorkspaceRequestOwner } from "../protocol/workspace-owner";

const PAGE_SIZE = 4096;

export interface HexDumpRow {
  offset: number;
  offsetHex: string;
  bytes: number[];
  ascii: string;
}

export function formatHexRows(bytes: Uint8Array, baseOffset = 0): HexDumpRow[] {
  const rows: HexDumpRow[] = [];
  for (let i = 0; i < bytes.length; i += 16) {
    const slice = bytes.subarray(i, i + 16);
    const list: number[] = [];
    let ascii = "";
    for (let j = 0; j < slice.length; j++) {
      const byte = slice[j];
      list.push(byte);
      ascii += byte >= 0x20 && byte <= 0x7e ? String.fromCharCode(byte) : ".";
    }
    const rowOffset = baseOffset + i;
    rows.push({
      offset: rowOffset,
      offsetHex: rowOffset.toString(16).toUpperCase().padStart(8, "0"),
      bytes: list,
      ascii,
    });
  }
  return rows;
}

function parseHexQueryBytes(raw: string): Uint8Array | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const spaced = trimmed.split(/\s+/);
  if (spaced.every((part) => /^[0-9a-fA-F]{2}$/.test(part))) {
    return Uint8Array.from(spaced.map((hex) => parseInt(hex, 16)));
  }
  if (/^0x[0-9a-fA-F]+$/i.test(trimmed)) {
    const body = trimmed.slice(2);
    if (body.length % 2 === 0 && body.length > 0) {
      const out = new Uint8Array(body.length / 2);
      for (let i = 0; i < body.length; i += 2) {
        out[i / 2] = parseInt(body.slice(i, i + 2), 16);
      }
      return out;
    }
  }
  return null;
}

export function findByteSequence(bytes: Uint8Array, query: string): { index: number; length: number } {
  const clean = query.trim();
  if (!clean || bytes.length === 0) return { index: -1, length: 0 };

  const hexNeedle = parseHexQueryBytes(clean);
  const needle = hexNeedle ?? new TextEncoder().encode(clean);
  if (needle.length === 0 || needle.length > bytes.length) return { index: -1, length: 0 };

  outer: for (let i = 0; i <= bytes.length - needle.length; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (bytes[i + j] !== needle[j]) continue outer;
    }
    return { index: i, length: needle.length };
  }
  return { index: -1, length: 0 };
}

function decodeBase64Bytes(b64: string): Uint8Array {
  if (!b64) return new Uint8Array(0);
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function parseOffsetInput(raw: string): number | null {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  if (trimmed.startsWith("0x")) {
    const parsed = Number.parseInt(trimmed.slice(2), 16);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
  }
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

export function HexBinaryViewer({
  path,
  workingDirectory,
  owner,
  readComparison,
}: {
  path: string;
  workingDirectory: string;
  owner?: WorkspaceRequestOwner;
  readComparison?: (signal: AbortSignal) => Promise<Blob>;
}) {
  const { t: tr } = useI18n();
  const [offset, setOffset] = useState(0);
  const [jumpInput, setJumpInput] = useState("0x0");
  const [searchQuery, setSearchQuery] = useState("");
  const [sizeBytes, setSizeBytes] = useState(0);
  const [bytes, setBytes] = useState<Uint8Array>(new Uint8Array(0));
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const comparison = useRef<Blob | null>(null);
  useEffect(() => { comparison.current = null; }, [readComparison]);
  const ownerKey = `${owner?.session_id ?? ""}\0${owner?.conversation_id ?? ""}\0${owner?.environment_id ?? ""}`;

  useEffect(() => {
    setOffset(0);
    setJumpInput("0x0");
  }, [path, workingDirectory]);

  useEffect(() => {
    if (!path || !workingDirectory || typeof fetch !== "function") {
      setLoading(false);
      setError(tr("无法加载十六进制内容"));
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    async function loadPage() {
      // The workspace hex endpoint reads the live file. Page through one Git snapshot instead.
      if (readComparison) {
        const blob = comparison.current ?? await readComparison(controller.signal);
        if (controller.signal.aborted) return;
        comparison.current = blob;
        const page = await blob.slice(offset, offset + PAGE_SIZE).arrayBuffer();
        return { size: blob.size, data: new Uint8Array(page) };
      }
      const url = new URL("/api/workspace/hex", apiBase());
      url.searchParams.set("path", workspaceRequestPath(path, workingDirectory));
      url.searchParams.set("workspace_root", workingDirectory);
      url.searchParams.set("offset", String(offset));
      url.searchParams.set("limit", String(PAGE_SIZE));
      appendWorkspaceOwner(url, owner);

      const response = await fetchWithTimeout(url, {
        method: "GET",
        signal: controller.signal,
        headers: authHeaders(),
      });
      if (!response.ok) {
        throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
      }
      const payload = (await response.json()) as {
        size_bytes?: number;
        offset?: number;
        bytes_b64?: string;
      };
      return { size: Number(payload.size_bytes ?? 0), data: decodeBase64Bytes(String(payload.bytes_b64 ?? "")) };
    }
    void loadPage().then(page => {
      if (!page || controller.signal.aborted) return;
      setSizeBytes(page.size);
      setBytes(page.data);
      setLoading(false);
    }).catch((err) => {
      if (controller.signal.aborted) return;
      setError(err instanceof Error && err.message ? err.message : tr("无法加载十六进制内容"));
      setLoading(false);
    });

    return () => controller.abort();
  }, [path, workingDirectory, offset, ownerKey, tr, readComparison]);

  const rows = useMemo(() => formatHexRows(bytes, offset), [bytes, offset]);
  const match = useMemo(() => findByteSequence(bytes, searchQuery), [bytes, searchQuery]);
  const canPrev = offset > 0;
  const canNext = offset + PAGE_SIZE < sizeBytes;

  const handleJump = () => {
    const parsed = parseOffsetInput(jumpInput);
    if (parsed === null) return;
    const aligned = Math.floor(Math.min(parsed, Math.max(0, sizeBytes - 1)) / 16) * 16;
    setOffset(Math.max(0, aligned));
  };

  return (
    <div className="mc-hex-viewer" aria-label={tr("十六进制视图")}>
      <div className="mc-hex-toolbar">
        <span className="mc-hex-badge">{tr("十六进制视图")} · {tr("只读")}</span>
        <span className="mc-hex-meta">
          {tr("文件大小")}: {formatBytes(sizeBytes)}
          {bytes.length > 0
            ? ` · ${tr("第 {from}–{to} 字节 / 共 {total} 字节", {
              from: offset,
              to: offset + bytes.length - 1,
              total: sizeBytes,
            })}`
            : ""}
        </span>
        <div className="mc-hex-controls">
          <button type="button" disabled={!canPrev || loading} onClick={() => setOffset((v) => Math.max(0, v - PAGE_SIZE))}>
            {tr("上一页")}
          </button>
          <button type="button" disabled={!canNext || loading} onClick={() => setOffset((v) => v + PAGE_SIZE)}>
            {tr("下一页")}
          </button>
          <input
            type="text"
            aria-label={tr("偏移量")}
            value={jumpInput}
            onChange={(event) => setJumpInput(event.target.value)}
            onKeyDown={(event) => { if (event.key === "Enter") handleJump(); }}
            className="mc-hex-input"
          />
          <button type="button" onClick={handleJump}>{tr("跳转")}</button>
          <input
            type="search"
            aria-label={tr("搜索字节或文本")}
            placeholder={tr("搜索字节或文本")}
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.target.value)}
            className="mc-hex-search"
          />
          {searchQuery.trim() && match.index < 0 && (
            <span className="mc-hex-miss">{tr("未找到匹配")}</span>
          )}
        </div>
      </div>
      <div className="mc-hex-body">
        {loading ? (
          <div className="mc-hex-status">{tr("正在加载二进制内容...")}</div>
        ) : error ? (
          <div className="mc-hex-status mc-hex-error">{error}</div>
        ) : rows.length === 0 ? (
          <div className="mc-hex-status">{tr("空文件")}</div>
        ) : (
          <div className="mc-hex-grid">
            {rows.map((row) => (
              <div key={row.offset} className="mc-hex-row">
                <span className="mc-hex-offset">{row.offsetHex}</span>
                <span className="mc-hex-bytes">
                  {Array.from({ length: 16 }, (_, col) => {
                    const byte = row.bytes[col];
                    if (byte === undefined) {
                      return <span key={col} className="mc-hex-byte is-empty">{"  "}</span>;
                    }
                    const byteOffset = row.offset - offset + col;
                    const hit = match.index >= 0 && byteOffset >= match.index && byteOffset < match.index + match.length;
                    return (
                      <span key={col} className={`mc-hex-byte${hit ? " is-match" : ""}`}>
                        {byte.toString(16).toUpperCase().padStart(2, "0")}
                      </span>
                    );
                  })}
                </span>
                <span className="mc-hex-ascii">{row.ascii}</span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
