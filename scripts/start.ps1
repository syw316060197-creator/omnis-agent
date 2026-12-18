[CmdletBinding()]
param(
    [switch]$Desktop,
    [switch]$SkipBuild,
    [string]$DataDir,
    [ValidateRange(1, 65535)][int]$Port = 4318,
    [ValidateSet('127.0.0.1', '0.0.0.0')][string]$ListenAddress = '127.0.0.1'
)
$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
$previousEnvironment = @{}
foreach ($name in @('OMNIS_HOST', 'OMNIS_PORT', 'OMNIS_DATA_DIR')) {
    $previousEnvironment[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
}
Push-Location -LiteralPath $projectRoot
try {
    $nodeCommand = (Get-Command node.exe -ErrorAction Stop).Source
    $npmCommand = (Get-Command npm.cmd -ErrorAction Stop).Source
    & $nodeCommand -e 'const [major,minor]=process.versions.node.split(/\./).map(Number);if(major<22||(major===22&&minor<13))process.exit(1)'
    if ($LASTEXITCODE -ne 0) { throw 'Node.js 22.13 or newer is required.' }
    if (-not (Test-Path -LiteralPath (Join-Path $projectRoot 'node_modules'))) {
        & $npmCommand ci --no-audit --no-fund
        if ($LASTEXITCODE -ne 0) { throw 'Dependency installation failed.' }
    }
    if (-not $SkipBuild -or -not (Test-Path -LiteralPath (Join-Path $projectRoot 'dist/server/main.js'))) {
        & $npmCommand run build
        if ($LASTEXITCODE -ne 0) { throw 'Build failed.' }
    }
    $env:OMNIS_HOST = $ListenAddress
    $env:OMNIS_PORT = [string]$Port
    if ($DataDir) { $env:OMNIS_DATA_DIR = [IO.Path]::GetFullPath($DataDir) }
    Write-Host "OmnisAgent: http://127.0.0.1:$Port"
    if ($ListenAddress -eq '0.0.0.0') {
        Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
            Where-Object { $_.IPAddress -ne '127.0.0.1' -and $_.IPAddress -notlike '169.254.*' } |
            ForEach-Object { Write-Host "LAN: http://$($_.IPAddress):$Port" }
    }
    if ($Desktop) {
        & $npmCommand run desktop
    } else {
        Write-Host 'Keep this window open. Ctrl+C stops the service. Pairing token: data directory/access-token.'
        & $nodeCommand (Join-Path $projectRoot 'dist/server/main.js')
    }
    if ($LASTEXITCODE -ne 0) { throw "OmnisAgent exited with code $LASTEXITCODE." }
} finally {
    foreach ($name in $previousEnvironment.Keys) {
        [Environment]::SetEnvironmentVariable($name, $previousEnvironment[$name], 'Process')
    }
    Pop-Location
}
