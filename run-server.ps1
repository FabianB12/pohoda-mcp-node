$ErrorActionPreference = 'Stop'
# stdout carries the MCP protocol: everything this launcher prints goes to stderr.
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$envFile = Join-Path $root '.env'
if (Test-Path $envFile) {
    foreach ($line in Get-Content $envFile) {
        $trimmed = $line.Trim()
        if ($trimmed -eq '' -or $trimmed.StartsWith('#')) { continue }
        $parts = $line -split '=', 2
        if ($parts.Count -ne 2) { continue }
        [Environment]::SetEnvironmentVariable($parts[0].Trim(), $parts[1].Trim(), 'Process')
    }
}
$node = if ($env:NODE_PATH) { $env:NODE_PATH } else { 'node' }
$server = Join-Path $root 'dist/index.js'
# Written only after a successful build; a failed or partial build never leaves it behind.
$stamp = Join-Path $root 'dist/.build-stamp'

function Write-Launcher([string]$message) {
    [Console]::Error.WriteLine("run-server: $message")
}

function Get-NewestInputUtc {
    $inputs = @(Get-ChildItem -Path (Join-Path $root 'src') -Recurse -File -ErrorAction SilentlyContinue)
    foreach ($name in @('package.json', 'package-lock.json', 'tsconfig.json')) {
        $path = Join-Path $root $name
        if (Test-Path $path) { $inputs += Get-Item $path }
    }
    if ($inputs.Count -eq 0) { return [DateTime]::MinValue }
    return ($inputs | Measure-Object -Property LastWriteTimeUtc -Maximum).Maximum
}

$reason = $null
if (-not (Test-Path $server)) {
    $reason = 'dist/index.js is missing'
} elseif (-not (Test-Path $stamp)) {
    $reason = 'no successful build is recorded'
} elseif ((Get-NewestInputUtc) -gt (Get-Item $stamp).LastWriteTimeUtc) {
    $reason = 'sources or package files changed since the last build'
}

if ($reason) {
    $tsc = Join-Path $root 'node_modules/typescript/bin/tsc'
    if (-not (Test-Path $tsc)) {
        Write-Launcher "cannot build ($reason): TypeScript is not installed. Run 'npm ci' in $root."
        exit 1
    }
    Write-Launcher "building ($reason)"
    if (Test-Path $stamp) { Remove-Item $stamp -Force }
    $buildExit = 1
    $buildStarted = [DateTime]::UtcNow
    $global:LASTEXITCODE = $null
    $previousPreference = $ErrorActionPreference
    # Native stderr must not become a terminating error; the exit code decides.
    $ErrorActionPreference = 'Continue'
    Push-Location $root
    try {
        & $node $tsc -p (Join-Path $root 'tsconfig.json') 2>&1 | ForEach-Object { [Console]::Error.WriteLine("$_") }
        $buildExit = $global:LASTEXITCODE
    } finally {
        Pop-Location
        $ErrorActionPreference = $previousPreference
    }
    if ($null -eq $buildExit -or $buildExit -ne 0 -or -not (Test-Path $server)) {
        Write-Launcher "build failed (exit code $buildExit); not starting a stale server. Fix the errors above or run 'npm run build'."
        exit 1
    }
    Set-Content -Path $stamp -Value $buildStarted.ToString('o') -Encoding ascii
    # Edits made while tsc was running stay newer than the stamp and trigger the next build.
    (Get-Item $stamp).LastWriteTimeUtc = $buildStarted
}

& $node $server
exit $LASTEXITCODE
