import { useEffect, useId, useRef, useState } from "react";
import { Button, IconButton } from "../../components/Button";
import { ContextMenu, type ContextMenuItem } from "../../components/ContextMenu";
import { LoadingIndicator, MoreHorizontal } from "../../lib/codex-source-icons";
import { Maximize2, Minimize2, PictureInPicture2, Volume2, VolumeX } from "../../lib/icons";
import { createSourceIconFactory } from "../../lib/source-icon";
import { copyText } from "../../lib/clipboard";
import { saveBlobFile } from "../../lib/save-blob";
import { useI18n } from "../../i18n";
import { pushToast } from "../../overlays/ToastContainer";
import "../cells/OutputFileCards.css";
import "./MarkdownMedia.css";

// nAYi.Y uses U5RO.n/gObc.F and this theme-specific five-bar audio artwork.
const audioIcon = createSourceIconFactory({
  "play-sm-fill-light-16": {
    viewBox: "0 0 16 16",
    body: '<path d="M5.05811 4.68954C5.05869 3.97963 5.79615 3.53383 6.4126 3.81942L6.53369 3.88681L11.6587 7.19638C12.2422 7.57321 12.242 8.42688 11.6587 8.8038L6.53369 12.1134C5.8972 12.5241 5.05821 12.0672 5.05811 11.3097V4.68954Z" fill="currentColor"/>',
  },
  "pause-sm-fill-light-16": {
    viewBox: "0 0 16 16",
    body: '<path d="M5.89966 4.14111C6.42893 4.14111 6.85864 4.57082 6.85864 5.1001V10.8999C6.85861 11.4291 6.42891 11.8579 5.89966 11.8579H4.76685C4.23759 11.8579 3.8079 11.4291 3.80786 10.8999V5.1001C3.80786 4.57082 4.23757 4.14111 4.76685 4.14111H5.89966Z" fill="currentColor"/> <path d="M11.2336 4.14111C11.7627 4.14138 12.1926 4.57099 12.1926 5.1001V10.8999C12.1926 11.429 11.7627 11.8576 11.2336 11.8579H10.1008C9.57158 11.8579 9.14188 11.4291 9.14185 10.8999V5.1001C9.14185 4.57082 9.57156 4.14111 10.1008 4.14111H11.2336Z" fill="currentColor"/>',
  },
});
const PlayIcon = audioIcon(["play-sm-fill-light-16"]);
const PauseIcon = audioIcon(["pause-sm-fill-light-16"]);

function AudioArtwork() {
  const paths = [
    "M20 9.178a1 1 0 0 1 1 1v4a1 1 0 1 1-2 0v-4a1 1 0 0 1 1-1Z",
    "M16 5.178a1 1 0 0 1 1 1v12a1 1 0 1 1-2 0v-12a1 1 0 0 1 1-1Z",
    "M12 7.178a1 1 0 0 1 1 1v8a1 1 0 1 1-2 0v-8a1 1 0 0 1 1-1Z",
    "M8 3.178a1 1 0 0 1 1 1v16a1 1 0 1 1-2 0v-16a1 1 0 0 1 1-1Z",
    "M4 9.178a1 1 0 0 1 1 1v4a1 1 0 1 1-2 0v-4a1 1 0 0 1 1-1Z",
  ];
  const light = ["#3C5CD8", "#4C6EE2", "#5D7FEC", "#6D91F5", "#7DA2FF"];
  const dark = ["#4784E1", "#6196E9", "#7BA9F0", "#94BBF8", "#AECDFF"];
  return <span className="assistant-cell-output-file-icon md-audio-artwork" aria-hidden="true">
    {[light, dark].map((colors, theme) => <svg key={theme} width="24" height="24" viewBox="0 0 24 24"
      className={theme ? "md-audio-artwork-dark" : "md-audio-artwork-light"} fill="none">
      {paths.map((d, index) => <path key={d} d={d} fill={colors[index]} />)}
    </svg>)}
  </span>;
}

const positiveDuration = (value: number) => Number.isFinite(value) && value > 0 ? value : 0;
const audioTime = (value: number) => {
  const seconds = Math.floor(positiveDuration(value));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
};

interface MarkdownAudioProps {
  sourcePath: string;
  src?: string;
  loadOriginal?: () => Promise<Blob>;
  label: string;
  title?: string;
}

/** tfu1.ei → nAYi.Y; the caller has already applied workspace/media policy. */
export function MarkdownAudio({ sourcePath, src, loadOriginal, label, title }: MarkdownAudioProps) {
  const { t } = useI18n();
  const audio = useRef<HTMLAudioElement>(null);
  const more = useRef<HTMLButtonElement>(null);
  const mounted = useRef(true);
  const menuId = useId();
  const [status, setStatus] = useState<"loading" | "ready" | "unavailable">(src ? "loading" : "unavailable");
  const [duration, setDuration] = useState(0);
  const [currentTime, setCurrentTime] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const isData = /^data:/i.test(sourcePath);
  let filename = !isData ? sourcePath.split(/[?#]/, 1)[0].split(/[\\/]/).pop() : "";
  try { filename = filename && decodeURIComponent(filename); } catch { /* Keep literal malformed escapes. */ }
  const name = title || filename || label;
  const format = name.match(/\.([a-z0-9]+)$/i)?.[1]?.toUpperCase();
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => {
    setStatus(src ? "loading" : "unavailable");
    setDuration(0);
    setCurrentTime(0);
    setPlaying(false);
    setMenuOpen(false);
  }, [src]);
  const saveCopy = async () => {
    if (!src) return;
    try {
      let blob: Blob;
      if (loadOriginal) blob = await loadOriginal();
      else {
        const response = await fetch(src);
        if (!response.ok) throw new Error("Audio resource unavailable");
        blob = await response.blob();
      }
      const normalizedMime = String(blob.type || "").split(";", 1)[0].trim().toLowerCase();
      const extension = ({
        "audio/aac": "aac",
        "audio/flac": "flac",
        "audio/mp4": "m4a",
        "audio/m4a": "m4a",
        "audio/x-m4a": "m4a",
        "audio/mpeg": "mp3",
        "audio/mp3": "mp3",
        "audio/ogg": "ogg",
        "audio/wav": "wav",
        "audio/x-wav": "wav",
        "audio/webm": "webm",
      } as Record<string, string>)[normalizedMime];
      const saveName = isData && extension && !/\.[a-z0-9]+$/i.test(name) ? `${name}.${extension}` : name;
      if (mounted.current) await saveBlobFile(blob, saveName.replace(/[<>:"/\\|?*]/g, "_"));
    } catch {
      if (mounted.current) pushToast(t("保存副本失败"), "error");
    }
  };
  const items: ContextMenuItem[] = [
    ...(!isData ? [{ label: t("复制路径"), onClick: () => { void copyText(sourcePath, t("路径")); } }] : []),
    ...(status === "ready" && src ? [{ label: t("保存副本…"), onClick: () => { void saveCopy(); } }] : []),
  ];
  const stateLabel = status === "loading" ? t("正在加载音频…") : status === "unavailable" ? t("音频不可用")
    : format ? t("{format} 音频", { format }) : t("音频");
  const togglePlayback = () => {
    const element = audio.current;
    if (!element) return;
    if (element.paused) void element.play().catch(() => { if (mounted.current) setPlaying(false); });
    else element.pause();
  };
  return <span className="assistant-cell-output-files md-audio-player" data-markdown-audio data-status={status}
    data-markdown-copy="exclude">
    <span className="assistant-cell-output-file-row">
      <AudioArtwork />
      <span className="assistant-cell-output-file-copy">
        <span className="assistant-cell-output-file-name" title={name}>{name}</span>
        <span className="assistant-cell-output-file-format">{stateLabel}</span>
      </span>
      <span className="md-audio-actions">
        {status === "loading" ? <LoadingIndicator size={18} className="md-audio-loading animate-spin" aria-hidden="true" />
          : status === "ready" ? <Button className="md-audio-play" variant="secondary"
            aria-label={playing ? t("暂停 {name}", { name }) : t("播放 {name}", { name })} onClick={togglePlayback}>
            {playing ? <PauseIcon size={16} aria-hidden="true" /> : <PlayIcon size={16} aria-hidden="true" />}
          </Button> : null}
        {items.length > 0 && <IconButton ref={more} className="md-audio-more" label={t("{name} 的更多选项", { name })}
          aria-haspopup="menu" aria-controls={menuOpen ? menuId : undefined} aria-expanded={menuOpen}
          onClick={() => setMenuOpen(open => !open)}>
          <MoreHorizontal size={18} aria-hidden="true" />
        </IconButton>}
      </span>
    </span>
    {status === "ready" && <span className="md-audio-progress">
      <input type="range" aria-label={t("调整 {name} 的播放进度", { name })}
        min={0} max={duration > 0 ? duration : 1} step={0.1} disabled={duration <= 0}
        value={Math.min(currentTime, duration > 0 ? duration : 1)} onChange={event => {
          const time = event.currentTarget.valueAsNumber;
          if (audio.current) { audio.current.currentTime = time; setCurrentTime(time); }
        }} />
      <span>{audioTime(currentTime)} / {audioTime(duration)}</span>
    </span>}
    {src && status !== "unavailable" && <audio ref={audio} className="md-audio-element" src={src}
      controls preload="metadata" title={title} aria-label={label} onLoadedMetadata={event => {
        setDuration(positiveDuration(event.currentTarget.duration)); setStatus("ready");
      }} onDurationChange={event => setDuration(positiveDuration(event.currentTarget.duration))}
      onTimeUpdate={event => setCurrentTime(event.currentTarget.currentTime)}
      onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)} onEnded={() => setPlaying(false)}
      onError={() => { setPlaying(false); setStatus("unavailable"); }} />}
    {menuOpen && items.length > 0 && <ContextMenu id={menuId} items={items} ariaLabel={t("{name} 的更多选项", { name })}
      position={{ x: more.current?.getBoundingClientRect().right ?? 0, y: more.current?.getBoundingClientRect().bottom ?? 0 }}
      anchor={more.current ?? undefined} side="bottom" align="end" focusFirst loopTab
      className="md-audio-actions-menu" style={{ minWidth: 160 }} returnFocusTo={more.current ?? undefined}
      onClose={() => setMenuOpen(false)} />}
  </span>;
}

const VIDEO_PLAYBACK_RATES = [0.5, 1, 1.25, 1.5, 2] as const;

interface MarkdownVideoProps {
  sourcePath: string;
  src?: string;
  loadOriginal?: () => Promise<Blob>;
  label: string;
  title?: string;
}

/** Custom inline Markdown video player with seek, volume, playback rate, PiP, fullscreen, save and copy link. */
export function MarkdownVideo({ sourcePath, src, loadOriginal, label, title }: MarkdownVideoProps) {
  const { t } = useI18n();
  const containerRef = useRef<HTMLSpanElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const moreRef = useRef<HTMLButtonElement>(null);
  const mountedRef = useRef(true);
  const menuId = useId();
  const [status, setStatus] = useState<"loading" | "ready" | "unavailable">(src ? "loading" : "unavailable");
  const [duration, setDuration] = useState(0);
  const [currentTime, setCurrentTime] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [muted, setMuted] = useState(false);
  const [volume, setVolume] = useState(1);
  const [playbackRate, setPlaybackRate] = useState<number>(1);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);

  const isData = /^data:/i.test(sourcePath);
  let filename = !isData ? sourcePath.split(/[?#]/, 1)[0].split(/[\\/]/).pop() : "";
  try { filename = filename && decodeURIComponent(filename); } catch { /* Keep literal malformed escapes. */ }
  const name = title || filename || label;

  useEffect(() => {
    mountedRef.current = true;
    const onFullscreenChange = () => {
      if (!mountedRef.current) return;
      const fsEl = document.fullscreenElement;
      setIsFullscreen(Boolean(fsEl && (fsEl === containerRef.current || fsEl === videoRef.current)));
    };
    document.addEventListener("fullscreenchange", onFullscreenChange);
    return () => {
      mountedRef.current = false;
      document.removeEventListener("fullscreenchange", onFullscreenChange);
    };
  }, []);

  const togglePlayback = () => {
    const element = videoRef.current;
    if (!element) return;
    if (element.paused) void element.play().catch(() => { if (mountedRef.current) setPlaying(false); });
    else element.pause();
  };

  const toggleMute = () => {
    const element = videoRef.current;
    const nextMuted = !muted;
    setMuted(nextMuted);
    if (element) element.muted = nextMuted;
  };

  const changeVolume = (nextVolume: number) => {
    const clamped = Math.max(0, Math.min(1, nextVolume));
    setVolume(clamped);
    const nextMuted = clamped === 0;
    setMuted(nextMuted);
    if (videoRef.current) {
      videoRef.current.volume = clamped;
      videoRef.current.muted = nextMuted;
    }
  };

  const cyclePlaybackRate = (nextRate: number) => {
    setPlaybackRate(nextRate);
    if (videoRef.current) videoRef.current.playbackRate = nextRate;
  };

  const togglePip = async () => {
    const element = videoRef.current as (HTMLVideoElement & {
      requestPictureInPicture?: () => Promise<unknown>;
    }) | null;
    if (!element) return;
    try {
      const doc = document as Document & {
        pictureInPictureElement?: Element | null;
        exitPictureInPicture?: () => Promise<void>;
      };
      if (doc.pictureInPictureElement === element && typeof doc.exitPictureInPicture === "function") {
        await doc.exitPictureInPicture();
      } else if (typeof element.requestPictureInPicture === "function") {
        await element.requestPictureInPicture();
      } else {
        pushToast(t("markdownVideo.pipUnsupported"), "warning");
      }
    } catch {
      pushToast(t("markdownVideo.pipUnsupported"), "warning");
    }
  };

  const toggleFullscreen = async () => {
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen?.();
      } else if (typeof containerRef.current?.requestFullscreen === "function") {
        await containerRef.current.requestFullscreen();
      } else if (typeof videoRef.current?.requestFullscreen === "function") {
        await videoRef.current.requestFullscreen();
      }
    } catch {
      // Fullscreen may be blocked by user gesture or iframe sandbox.
    }
  };

  const saveCopy = async () => {
    if (!src) return;
    try {
      let blob: Blob;
      if (loadOriginal) blob = await loadOriginal();
      else {
        const response = await fetch(src);
        if (!response.ok) throw new Error("Video resource unavailable");
        blob = await response.blob();
      }
      const baseVideoType = String(blob.type || "").split(";", 1)[0].trim().toLowerCase();
      const extension = ({ "video/mp4": "mp4", "video/webm": "webm", "video/quicktime": "mov", "video/ogg": "ogv" } as Record<string, string>)[baseVideoType];
      const saveName = isData && extension && !/\.[a-z0-9]+$/i.test(name) ? `${name}.${extension}` : name;
      if (mountedRef.current) await saveBlobFile(blob, saveName.replace(/[<>:"/\\|?*]/g, "_"));
    } catch {
      if (mountedRef.current) pushToast(t("保存副本失败"), "error");
    }
  };

  const menuItems: ContextMenuItem[] = [
    ...(!isData ? [{ label: t("markdownVideo.copyLink"), onClick: () => { void copyText(sourcePath, t("URL")); } }] : []),
    ...(src && status !== "unavailable" ? [{ label: t("保存副本…"), onClick: () => { void saveCopy(); } }] : []),
  ];

  return (
    <span
      ref={containerRef}
      className="md-video-player"
      data-markdown-video=""
      data-status={status}
      data-markdown-copy="exclude"
      aria-label={t("markdownVideo.playerLabel", { name })}
    >
      {status === "unavailable" || !src ? (
        <span className="md-video-unavailable" role="status">
          <span className="md-video-unavailable-meta">
            <span className="md-video-unavailable-name" title={name}>{name}</span>
            <span className="md-video-unavailable-text">{t("markdownVideo.unavailable")}</span>
          </span>
          {!isData && (
            <button
              type="button"
              className="md-video-control-btn"
              onClick={() => { void copyText(sourcePath, t("URL")); }}
            >
              {t("markdownVideo.copyLink")}
            </button>
          )}
        </span>
      ) : (
        <>
          <span className="md-video-stage">
            <video
              ref={videoRef}
              className="md-video-element"
              src={src}
              preload="metadata"
              playsInline
              muted={muted}
              title={title}
              aria-label={label}
              onClick={togglePlayback}
              onLoadedMetadata={(event) => {
                setDuration(positiveDuration(event.currentTarget.duration));
                event.currentTarget.playbackRate = playbackRate;
                setStatus("ready");
              }}
              onDurationChange={(event) => setDuration(positiveDuration(event.currentTarget.duration))}
              onTimeUpdate={(event) => setCurrentTime(event.currentTarget.currentTime)}
              onPlay={() => setPlaying(true)}
              onPause={() => setPlaying(false)}
              onEnded={() => setPlaying(false)}
              onVolumeChange={(event) => {
                setMuted(event.currentTarget.muted || event.currentTarget.volume === 0);
                setVolume(event.currentTarget.volume);
              }}
              onError={() => {
                setPlaying(false);
                setStatus("unavailable");
              }}
            />
          </span>
          <span className="md-video-controls">
            <button
              type="button"
              className="md-video-control-btn"
              aria-label={playing ? t("markdownVideo.pause", { name }) : t("markdownVideo.play", { name })}
              onClick={togglePlayback}
            >
              {playing ? <PauseIcon size={15} aria-hidden="true" /> : <PlayIcon size={15} aria-hidden="true" />}
            </button>
            <input
              type="range"
              className="md-video-scrubber"
              aria-label={t("markdownVideo.seek", { name })}
              min={0}
              max={duration > 0 ? duration : 1}
              step={0.1}
              disabled={duration <= 0}
              value={Math.min(currentTime, duration > 0 ? duration : 1)}
              onChange={(event) => {
                const time = event.currentTarget.valueAsNumber;
                if (videoRef.current) {
                  videoRef.current.currentTime = time;
                  setCurrentTime(time);
                }
              }}
            />
            <span className="md-video-time">{audioTime(currentTime)} / {audioTime(duration)}</span>
            <button
              type="button"
              className="md-video-control-btn"
              aria-label={muted ? t("markdownVideo.unmute") : t("markdownVideo.mute")}
              onClick={toggleMute}
            >
              {muted ? <VolumeX size={15} aria-hidden="true" /> : <Volume2 size={15} aria-hidden="true" />}
            </button>
            <input
              type="range"
              className="md-video-volume"
              aria-label={t("markdownVideo.volume")}
              min={0}
              max={1}
              step={0.05}
              value={muted ? 0 : volume}
              onChange={(event) => changeVolume(event.currentTarget.valueAsNumber)}
            />
            <select
              className="md-video-speed"
              data-testid="md-video-speed"
              aria-label={t("markdownVideo.playbackSpeed")}
              value={playbackRate}
              onChange={(event) => cyclePlaybackRate(Number(event.currentTarget.value))}
            >
              {VIDEO_PLAYBACK_RATES.map((rate) => (
                <option key={rate} value={rate}>{`${rate}×`}</option>
              ))}
            </select>
            <button
              type="button"
              className="md-video-control-btn"
              data-testid="md-video-pip"
              aria-label={t("markdownVideo.pip")}
              title={t("markdownVideo.pip")}
              onClick={() => void togglePip()}
            >
              <PictureInPicture2 size={15} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="md-video-control-btn"
              data-testid="md-video-fullscreen"
              aria-label={isFullscreen ? t("markdownVideo.exitFullscreen") : t("markdownVideo.fullscreen")}
              title={isFullscreen ? t("markdownVideo.exitFullscreen") : t("markdownVideo.fullscreen")}
              onClick={() => void toggleFullscreen()}
            >
              {isFullscreen ? <Minimize2 size={15} aria-hidden="true" /> : <Maximize2 size={15} aria-hidden="true" />}
            </button>
            <IconButton
              ref={moreRef}
              className="md-audio-more"
              label={t("{name} 的更多选项", { name })}
              aria-haspopup="menu"
              aria-controls={menuOpen ? menuId : undefined}
              aria-expanded={menuOpen}
              onClick={() => setMenuOpen((open) => !open)}
            >
              <MoreHorizontal size={16} aria-hidden="true" />
            </IconButton>
          </span>
          {menuOpen && (
            <ContextMenu
              id={menuId}
              items={menuItems}
              ariaLabel={t("{name} 的更多选项", { name })}
              position={{ x: moreRef.current?.getBoundingClientRect().right ?? 0, y: moreRef.current?.getBoundingClientRect().bottom ?? 0 }}
              anchor={moreRef.current ?? undefined}
              side="top"
              align="end"
              focusFirst
              loopTab
              className="md-audio-actions-menu"
              style={{ minWidth: 160 }}
              returnFocusTo={moreRef.current ?? undefined}
              onClose={() => setMenuOpen(false)}
            />
          )}
        </>
      )}
    </span>
  );
}
