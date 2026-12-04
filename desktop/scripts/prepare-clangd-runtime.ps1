param(
    [string]$ClangdVersion = "23.1.0",
    [string]$ArchiveSha256 = ""
)

$ErrorActionPreference = "Stop"
$taskClangdVersion = $ClangdVersion
$knownClangdArchiveSha256 = @{
    "23.1.0" = "23412a240756a162e7b98a282f36aa2a23a88db5ce16a0cbc4fef7253768c810"
}

function Get-FileSha256([string]$Path) {
    $stream = [IO.File]::OpenRead($Path)
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
        return ([BitConverter]::ToString($sha.ComputeHash($stream))).Replace("-", "").ToLowerInvariant()
    } finally {
        $sha.Dispose()
        $stream.Dispose()
    }
}

$expectedArchiveSha256 = if ($ArchiveSha256) {
    $ArchiveSha256.Trim().ToLowerInvariant()
} elseif ($env:MINICODE_CLANGD_ARCHIVE_SHA256) {
    $env:MINICODE_CLANGD_ARCHIVE_SHA256.Trim().ToLowerInvariant()
} elseif ($knownClangdArchiveSha256.ContainsKey($taskClangdVersion)) {
    $knownClangdArchiveSha256[$taskClangdVersion]
} else {
    ""
}
if ($expectedArchiveSha256 -notmatch '^[0-9a-f]{64}$') {
    throw "Refusing to install clangd $taskClangdVersion without a pinned 64-hex SHA-256 checksum (pass -ArchiveSha256 or set MINICODE_CLANGD_ARCHIVE_SHA256)."
}

$taskDesktopRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot ".."))
$taskRuntimeRoot = Join-Path $taskDesktopRoot "language-services\clangd"
$taskClangdCommand = Join-Path $taskRuntimeRoot "clangd_$taskClangdVersion\bin\clangd.exe"
if (Test-Path -LiteralPath $taskClangdCommand -PathType Leaf) {
    & $taskClangdCommand --version
    if ($LASTEXITCODE -eq 0) { exit 0 }
}
$taskCacheRoot = Join-Path $taskDesktopRoot "..\.tmp\clangd"
$taskArchive = Join-Path $taskCacheRoot "clangd-windows-$taskClangdVersion.zip"
New-Item -ItemType Directory -Force -Path $taskCacheRoot, $taskRuntimeRoot | Out-Null
if (Test-Path -LiteralPath $taskArchive -PathType Leaf) {
    if ((Get-FileSha256 $taskArchive) -ne $expectedArchiveSha256) {
        Remove-Item -LiteralPath $taskArchive -Force
    }
}
if (-not (Test-Path -LiteralPath $taskArchive -PathType Leaf)) {
    curl.exe -L --fail --silent --show-error -o $taskArchive "https://github.com/clangd/clangd/releases/download/$taskClangdVersion/clangd-windows-$taskClangdVersion.zip"
    if ($LASTEXITCODE -ne 0) { throw "Could not download official clangd $taskClangdVersion" }
}
$actualArchiveSha256 = Get-FileSha256 $taskArchive
if ($actualArchiveSha256 -ne $expectedArchiveSha256) {
    Remove-Item -LiteralPath $taskArchive -Force
    throw "Official clangd $taskClangdVersion archive failed SHA-256 verification (expected $expectedArchiveSha256, actual $actualArchiveSha256)"
}
Expand-Archive -LiteralPath $taskArchive -DestinationPath $taskRuntimeRoot -Force
& $taskClangdCommand --version
if ($LASTEXITCODE -ne 0) { throw "Prepared clangd could not start" }
