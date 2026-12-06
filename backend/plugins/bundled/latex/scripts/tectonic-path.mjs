import { statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export function getTectonicExecutablePath(
  pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
) {
  for (const envKey of ["MINICODE_TECTONIC_PATH", "CODEX_TECTONIC_PATH"]) {
    const appExecutablePath = process.env[envKey];
    if (
      appExecutablePath &&
      path.isAbsolute(appExecutablePath) &&
      statSync(appExecutablePath, { throwIfNoEntry: false })?.isFile()
    ) {
      return appExecutablePath;
    }
  }
  const executableName = process.platform === "win32" ? "tectonic.exe" : "tectonic";
  const executablePath = path.join(pluginRoot, "bin", executableName);
  if (statSync(executablePath, { throwIfNoEntry: false })?.isFile()) {
    return executablePath;
  }
  for (const directory of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!directory) continue;
    const candidate = path.resolve(directory, executableName);
    if (statSync(candidate, { throwIfNoEntry: false })?.isFile()) return candidate;
  }
  throw new Error("Tectonic executable not found in MiniCode dependencies, the plugin, or PATH.");
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(getTectonicExecutablePath());
}
