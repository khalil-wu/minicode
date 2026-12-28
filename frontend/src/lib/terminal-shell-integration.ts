export type TerminalShellProfileName =
  | "system"
  | "powershell"
  | "pwsh"
  | "cmd"
  | "bash"
  | "zsh"
  | "sh";

export interface TerminalShellProfile {
  id: string;
  label: string;
  shell: TerminalShellProfileName;
}

export type Osc633Event =
  | { type: "promptStart" }
  | { type: "promptEnd" }
  | { type: "executionStart" }
  | { type: "executionEnd"; exitCode?: number }
  | { type: "commandLine"; commandLine: string }
  | { type: "property"; key: string; value: string };

export interface TerminalCommandMarker {
  commandLine?: string;
  promptLine: number;
  executionStartLine?: number;
  executionEndLine?: number;
  exitCode?: number;
  cwd?: string;
}

const MAX_COMMAND_MARKERS = 100;

export function detectTerminalPlatform(): string {
  if (typeof navigator !== "undefined") {
    const p = navigator.platform || "";
    if (p.startsWith("Mac")) return "darwin";
    if (p.startsWith("Win")) return "win32";
  }
  return "linux";
}

export function defaultTerminalShellProfiles(platform: string): TerminalShellProfile[] {
  const normalized = platform.trim().toLowerCase();
  if (normalized === "darwin" || normalized.startsWith("mac")) {
    return [
      { id: "system", label: "默认 Shell", shell: "system" },
      { id: "zsh", label: "zsh", shell: "zsh" },
      { id: "bash", label: "bash", shell: "bash" },
      { id: "sh", label: "sh", shell: "sh" },
    ];
  }
  if (normalized === "win32" || normalized.startsWith("win")) {
    return [
      { id: "system", label: "默认 Shell", shell: "system" },
      { id: "pwsh", label: "PowerShell", shell: "pwsh" },
      { id: "cmd", label: "CMD", shell: "cmd" },
      { id: "bash", label: "Git Bash", shell: "bash" },
    ];
  }
  return [
    { id: "system", label: "默认 Shell", shell: "system" },
    { id: "bash", label: "bash", shell: "bash" },
    { id: "zsh", label: "zsh", shell: "zsh" },
    { id: "sh", label: "sh", shell: "sh" },
  ];
}

function unescapeOsc633Value(raw: string): string {
  return raw
    .replace(/\\x([0-9a-fA-F]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\\\\/g, "\\");
}

export function parseOsc633Payload(data: string): Osc633Event | null {
  if (!data) return null;
  const semi = data.indexOf(";");
  const code = semi >= 0 ? data.slice(0, semi) : data;
  const rest = semi >= 0 ? data.slice(semi + 1) : "";

  switch (code) {
    case "A":
      return { type: "promptStart" };
    case "B":
      return { type: "promptEnd" };
    case "C":
      return { type: "executionStart" };
    case "D": {
      const codeStr = rest.split(";")[0]?.trim() ?? "";
      if (!codeStr) return { type: "executionEnd" };
      const parsed = Number.parseInt(codeStr, 10);
      return Number.isSafeInteger(parsed)
        ? { type: "executionEnd", exitCode: parsed }
        : { type: "executionEnd" };
    }
    case "E": {
      const commandPart = rest.split(";")[0] ?? "";
      return { type: "commandLine", commandLine: unescapeOsc633Value(commandPart) };
    }
    case "P": {
      const eq = rest.indexOf("=");
      if (eq <= 0) return null;
      return {
        type: "property",
        key: rest.slice(0, eq),
        value: unescapeOsc633Value(rest.slice(eq + 1)),
      };
    }
    default:
      return null;
  }
}

export class TerminalCommandTracker {
  private readonly _markers: TerminalCommandMarker[] = [];
  private _active: TerminalCommandMarker | null = null;
  private _cwd: string | undefined;

  handleOsc633(data: string, currentBufferLine: number): boolean {
    const event = parseOsc633Payload(data);
    if (!event) return false;
    const line = Math.max(0, Math.floor(currentBufferLine));

    switch (event.type) {
      case "promptStart": {
        const marker: TerminalCommandMarker = {
          promptLine: line,
          ...(this._cwd ? { cwd: this._cwd } : {}),
        };
        this._active = marker;
        this._markers.push(marker);
        if (this._markers.length > MAX_COMMAND_MARKERS) {
          this._markers.splice(0, this._markers.length - MAX_COMMAND_MARKERS);
        }
        return true;
      }
      case "promptEnd":
        return true;
      case "commandLine":
        if (!this._active) {
          const marker: TerminalCommandMarker = { promptLine: line, ...(this._cwd ? { cwd: this._cwd } : {}) };
          this._active = marker;
          this._markers.push(marker);
          if (this._markers.length > MAX_COMMAND_MARKERS) {
            this._markers.splice(0, this._markers.length - MAX_COMMAND_MARKERS);
          }
        }
        this._active.commandLine = event.commandLine;
        return true;
      case "executionStart":
        if (!this._active) {
          const marker: TerminalCommandMarker = { promptLine: line, ...(this._cwd ? { cwd: this._cwd } : {}) };
          this._active = marker;
          this._markers.push(marker);
          if (this._markers.length > MAX_COMMAND_MARKERS) {
            this._markers.splice(0, this._markers.length - MAX_COMMAND_MARKERS);
          }
        }
        this._active.executionStartLine = line;
        return true;
      case "executionEnd":
        if (this._active) {
          this._active.executionEndLine = line;
          if (event.exitCode !== undefined) this._active.exitCode = event.exitCode;
          this._active = null;
        }
        return true;
      case "property":
        if (event.key === "Cwd" && event.value) {
          this._cwd = event.value;
          if (this._active) this._active.cwd = event.value;
        }
        return true;
    }
  }

  markers(): readonly TerminalCommandMarker[] {
    return this._markers;
  }

  latestCwd(): string | undefined {
    return this._cwd;
  }

  jumpTargetLine(currentLine: number, direction: "prev" | "next"): number | null {
    if (this._markers.length === 0) return null;
    const line = Math.max(0, Math.floor(currentLine));
    if (direction === "prev") {
      for (let i = this._markers.length - 1; i >= 0; i -= 1) {
        const target = this._markers[i].executionStartLine ?? this._markers[i].promptLine;
        if (target < line) return target;
      }
      return null;
    }
    for (let i = 0; i < this._markers.length; i += 1) {
      const target = this._markers[i].executionStartLine ?? this._markers[i].promptLine;
      if (target > line) return target;
    }
    return null;
  }

  reset(): void {
    this._markers.length = 0;
    this._active = null;
  }
}
