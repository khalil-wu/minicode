import { useI18n } from "../i18n";
import { useEffect, useRef, useState } from "react";
import { Check, Copy, ExternalLink, Github, LoaderCircle, RefreshCw } from "../lib/icons";
import { apiBase, authHeaders, errorMessageFromResponseText, fetchWithTimeout } from "../protocol/api";
import { isDesktop, openExternal } from "../desktop/runtime";
import { copyText } from "../lib/clipboard";
import "./GithubConnection.css";

interface GithubStatus {
  available: boolean;
  authenticated: boolean;
  login: string | null;
  host: string;
  message: string;
}
interface LoginEvent {
  phase: "starting" | "authorizing" | "connected" | "error";
  user_code?: string;
  verification_uri?: string;
  message?: string;
  connection?: GithubStatus;
}

export function GithubConnection({ active = true }: { active?: boolean }) {
  const { t: tr } = useI18n();
  const [connection, setConnection] = useState<GithubStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [authorization, setAuthorization] = useState<LoginEvent | null>(null);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  const [revision, setRevision] = useState(0);
  const operation = useRef<AbortController | null>(null);

  useEffect(() => {
    if (!active || operation.current) return;
    const controller = new AbortController();
    setLoading(true); setError("");
    void fetchWithTimeout(new URL("/api/github/status", apiBase()), {
      headers: authHeaders(), signal: controller.signal,
    }).then(async (response) => {
      if (!response.ok) throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
      return response.json() as Promise<GithubStatus>;
    }).then((status) => { if (!controller.signal.aborted) setConnection(status); })
      .catch((reason) => { if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : String(reason)); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [active, revision]);
  useEffect(() => () => operation.current?.abort(), []);

  const connect = async () => {
    if (operation.current) return;
    const controller = operation.current = new AbortController();
    const owns = () => operation.current === controller && !controller.signal.aborted;
    setConnecting(true); setAuthorization(null); setCopied(false); setError(""); setMessage(tr("正在准备 GitHub 授权…"));
    try {
      const response = await fetch(new URL("/api/github/login", apiBase()), {
        method: "POST", headers: authHeaders(), signal: controller.signal,
      });
      if (!owns()) { await response.body?.cancel().catch(() => {}); return; }
      if (!response.ok) throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
      if (!response.body) throw new Error(tr("授权连接中断，尚未收到 GitHub 的完成状态，请重新连接。"));
      const reader = response.body.getReader();
      const cancelReader = () => { void reader.cancel().catch(() => {}); };
      controller.signal.addEventListener("abort", cancelReader, { once: true });
      const decoder = new TextDecoder();
      let pending = "";
      let completed = false;
      const isValidStatus = (value: unknown): value is GithubStatus => Boolean(
        value
        && typeof value === "object"
        && typeof (value as GithubStatus).available === "boolean"
        && typeof (value as GithubStatus).authenticated === "boolean"
        && typeof (value as GithubStatus).host === "string",
      );
      const receive = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let parsed: unknown;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          throw new Error(tr("授权连接中断，尚未收到 GitHub 的完成状态，请重新连接。"));
        }
        if (!parsed || typeof parsed !== "object" || typeof (parsed as { phase?: unknown }).phase !== "string") {
          throw new Error(tr("授权连接中断，尚未收到 GitHub 的完成状态，请重新连接。"));
        }
        const event = parsed as LoginEvent;
        setMessage(typeof event.message === "string" ? event.message : "");
        if (event.phase === "authorizing") setAuthorization((previous) => ({ ...previous, ...event }));
        if (event.phase === "connected") {
          completed = true;
          if (isValidStatus(event.connection)) {
            setConnection(event.connection);
          } else {
            setRevision((value) => value + 1);
          }
          setAuthorization(null);
        }
        if (event.phase === "error") {
          completed = true;
          setError(event.message || tr("GitHub 连接失败。"));
          setAuthorization(null);
        }
      };
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (!owns()) return;
          pending += decoder.decode(value, { stream: !done });
          const lines = pending.split("\n"); pending = lines.pop()!;
          for (const line of lines.filter(Boolean)) receive(line);
          if (done) { if (pending.trim()) receive(pending); break; }
        }
      } finally {
        controller.signal.removeEventListener("abort", cancelReader);
        if (!completed) await reader.cancel().catch(() => {});
        reader.releaseLock();
      }
      if (!completed) throw new Error(tr("授权连接中断，尚未收到 GitHub 的完成状态，请重新连接。"));
    } catch (reason) {
      if (owns()) { controller.abort(); setError(reason instanceof Error ? reason.message : String(reason)); setAuthorization(null); }
    } finally {
      if (operation.current === controller) { operation.current = null; setConnecting(false); }
    }
  };
  const cancel = () => {
    operation.current?.abort(); operation.current = null;
    setConnecting(false); setAuthorization(null); setError(""); setMessage(tr("已取消连接。"));
  };
  const openAuthorization = async () => {
    const controller = operation.current;
    try {
      const target = authorization?.verification_uri;
      if (!target) return;
      if (isDesktop()) {
        if (!await openExternal(target)) throw new Error(tr("未能打开授权页面，请重试。"));
      } else {
        window.open(target, "_blank", "noopener,noreferrer");
      }
    } catch (reason) { if (operation.current === controller && !controller?.signal.aborted) setError(reason instanceof Error ? reason.message : String(reason)); }
  };
  const authenticated = Boolean(connection?.available && connection.authenticated);
  const knownAccount = authenticated ? connection?.login ?? null : null;
  const connected = authenticated && !error;
  const stateLabel = connecting ? tr("等待授权") : loading ? tr("读取连接状态…") : connected ? tr("已连接")
    : error ? tr("状态待确认") : connection?.available ? tr("尚未连接") : connection ? tr("连接组件未就绪") : tr("尚未读取");

  return <section className="settings-group github-connection" aria-label={tr("GitHub 连接")}>
    <h3 className="settings-group-title">GitHub</h3>
    <div className="settings-card">
      <div className="settings-row settings-row-compact">
        <div className="settings-row-copy"><div className="settings-row-title github-connection-title"><Github size={18} aria-hidden="true" />{knownAccount || tr("连接 GitHub")}</div>
          <div className="settings-row-description">{knownAccount ? (connection?.host ?? "github.com") + (error ? tr(" · 上次连接账号，当前状态待确认。") : tr(" · 读取 PR 与检查状态，提交和推送由你发起。")) : tr("连接账号后，在工作区查看 PR、检查状态并创建草稿 PR。")}</div></div>
        <div className="settings-row-control github-connection-controls">
          <span className="github-connection-status" data-connected={connected} role="status">{connecting || loading ? <LoaderCircle size={13} className="settings-spin" /> : connected ? <Check size={13} /> : null}{stateLabel}</span>
          {!authenticated && !connecting && <button type="button" className="settings-action-button" disabled={loading || !connection?.available} onClick={() => void connect()}>{tr("连接 GitHub")}</button>}
          {!connecting && <button type="button" className="settings-icon-button" aria-label={tr("刷新 GitHub 连接状态")} disabled={loading} onClick={() => { setMessage(""); setRevision((value) => value + 1); }}><RefreshCw size={14} /></button>}
        </div>
      </div>
      {connecting && <div className="github-authorization">
        <p>{message || tr("正在等待 GitHub 授权…")}</p>
        {authorization?.user_code && <>
          <div className="github-authorization-code"><code aria-label={tr("GitHub 授权码")}>{authorization.user_code}</code><button type="button" className="settings-icon-button" aria-label={copied ? tr("授权码已复制") : tr("复制授权码")} onClick={() => {
            const controller = operation.current;
            void copyText(authorization.user_code!, tr("授权码")).then((success) => { if (operation.current === controller && !controller?.signal.aborted) setCopied(success); });
          }}>{copied ? <Check size={15} className="anim-icon-swap" /> : <Copy size={15} />}</button></div>
          <p className="github-authorization-help">{tr("在 GitHub 授权页面输入验证码并确认。完成后，这里会显示连接账号。")}</p>
        </>}
        <div className="github-authorization-actions">{authorization?.verification_uri && <button type="button" className="settings-action-button" onClick={() => void openAuthorization()}><ExternalLink size={14} />{tr("打开授权页面")}</button>}
          <button type="button" className="settings-action-button" onClick={cancel}>{tr("取消连接")}</button></div>
      </div>}
      {!connecting && !connected && connection && !error && <p className="github-connection-note">{connection.message}</p>}
      {!connecting && message && !error && <p className="github-connection-note" role="status">{message}</p>}
      {error && <p className="github-connection-error" role="alert">{error}</p>}
    </div>
  </section>;
}
