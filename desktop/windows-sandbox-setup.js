"use strict";

const { execFile } = require("node:child_process");

let setupInFlight = false;

function powershellLiteral(value) {
  return `'${value.replace(/'/g, "''")}'`;
}

function isChineseLocale(locale) {
  if (!locale) return true;
  return /^zh(?:[-_]|$)/i.test(String(locale).trim());
}

function quoteWindowsArgumentPath(value) {
  const text = String(value ?? "");
  if (!text || /["\r\n\0]/.test(text)) {
    return null;
  }
  return `"${text.replace(/(\\+)$/, "$1$1")}"`;
}

async function setupWindowsSandbox({ scriptPath, apiBaseUrl, runtimeToken, shellProcessId,
  powershellCommand, locale = "zh-CN", platform = process.platform, execFileProcess = execFile, fetchStatus = fetch }) {
  const zh = isChineseLocale(locale);
  const msg = (zhText, enText) => (zh ? zhText : enText);
  if (platform !== "win32") return { ok: false, error: msg("Windows 执行环境初始化仅适用于 Windows 桌面端。", "Windows sandbox initialization is only available on Windows desktop.") };
  if (setupInFlight) return { ok: false, error: msg("Windows 执行环境正在初始化，请等待当前操作完成。", "Windows sandbox initialization is already in progress. Please wait for it to finish.") };
  setupInFlight = true;
  try {
    let status;
    try {
      const response = await fetchStatus(`${apiBaseUrl}/api/sandbox/status`, {
        headers: { "x-minicode-token": runtimeToken }, cache: "no-store",
      });
      if (!response.ok) return { ok: false, error: msg(`无法读取 Windows 执行环境配置（HTTP ${response.status}），请检查后端连接。`, `Failed to read Windows sandbox configuration (HTTP ${response.status}). Please check the backend connection.`) };
      status = await response.json();
    } catch (error) { return { ok: false, error: msg(`无法读取 Windows 执行环境配置：${error.message}`, `Failed to read Windows sandbox configuration: ${error.message}`) }; }
    const network = status.network_provisioning;
    const authority = network?.required === true ? network : status;
    if (typeof authority.sandbox_executable !== "string" || !authority.sandbox_executable) {
      return { ok: false, error: msg("后端配置的 Windows 隔离组件尚未安装，无法开始初始化。", "The configured Windows sandbox component is not installed on the backend.") };
    }
    if (typeof authority.sandbox_home !== "string" || !authority.sandbox_home) {
      return { ok: false, error: msg("后端尚未提供 Windows 隔离环境目录，无法开始初始化。", "The backend has not provided a Windows sandbox home directory.") };
    }
    let settingsBase64;
    if (network?.required === true) {
      const settings = network.settings;
      if (!settings || Object.keys(settings).sort().join(",") !== "allow_local_binding,proxy_ports"
        || !Array.isArray(settings.proxy_ports)
        || settings.proxy_ports.some((port) => !Number.isInteger(port) || port < 1 || port > 65535)
        || typeof settings.allow_local_binding !== "boolean") {
        return { ok: false, error: msg("后端提供的 Windows 网络隔离设置无效，无法开始初始化。", "The backend provided invalid Windows network sandbox provisioning settings.") };
      }
      settingsBase64 = Buffer.from(JSON.stringify({ proxy_ports: settings.proxy_ports,
        allow_local_binding: settings.allow_local_binding }), "utf8").toString("base64");
    }
    const quotedScript = quoteWindowsArgumentPath(scriptPath);
    const quotedHome = quoteWindowsArgumentPath(authority.sandbox_home);
    const quotedRuntime = quoteWindowsArgumentPath(authority.sandbox_executable);
    if (!quotedScript || !quotedHome || !quotedRuntime) {
      return { ok: false, error: msg("Windows 隔离环境路径包含非法引号或控制字符，无法开始初始化。", "Windows sandbox path contains disallowed quotes or control characters.") };
    }
    const scriptArguments = ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", quotedScript,
      "-ShellProcessId", String(shellProcessId), "-SandboxHome", quotedHome,
      "-RuntimePath", quotedRuntime];
    if (settingsBase64 !== undefined) scriptArguments.push("-ProvisioningSettingsBase64", settingsBase64);
    const argumentsList = scriptArguments.map(powershellLiteral).join(", ");
    const command = `$ErrorActionPreference = 'Stop'
$arguments = @(${argumentsList})
try {
  $setup = Start-Process -FilePath (Join-Path $PSHOME 'powershell.exe') -Verb RunAs -WindowStyle Hidden -Wait -PassThru -ArgumentList $arguments
  exit $setup.ExitCode
} catch {
  $cause = $_.Exception.GetBaseException()
  if ($cause -is [System.ComponentModel.Win32Exception] -and $cause.NativeErrorCode -eq 1223) { exit 1223 }
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
}`;
    return await new Promise((resolve) => {
      execFileProcess(powershellCommand, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
        "-EncodedCommand", Buffer.from(command, "utf16le").toString("base64")], { windowsHide: true }, (error, _stdout, stderr) => {
        if (!error) resolve({ ok: true });
        else if (error.code === 1223) resolve({ ok: false, cancelled: true });
        else resolve({ ok: false, error: stderr.trim() || (typeof error.code === "number"
          ? msg(`Windows 执行环境初始化未完成（退出码 ${error.code}）。`, `Windows sandbox initialization did not complete (exit code ${error.code}).`)
          : msg("Windows 执行环境初始化程序无法启动，请检查桌面运行组件。", "Windows sandbox initializer could not start. Please verify desktop runtime components.")) });
      });
    });
  } finally { setupInFlight = false; }
}

module.exports = { setupWindowsSandbox };
