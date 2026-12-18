[CmdletBinding()]
param(
    [string]$DataDir = $env:OMNIS_DATA_DIR,
    [ValidateRange(1, 65535)][int]$Port = 4318
)
$ErrorActionPreference = 'Stop'
if (-not $DataDir) { $DataDir = Join-Path $env:LOCALAPPDATA 'OmnisAgent' }
$token = $env:OMNIS_ACCESS_TOKEN
if (-not $token) { $token = (Get-Content -LiteralPath (Join-Path $DataDir 'access-token') -Raw).Trim() }
$serviceUrl = "http://127.0.0.1:$Port"
$health = Invoke-RestMethod -Uri "$serviceUrl/api/health" -TimeoutSec 5
if ($health.status -ne 'ok' -or $health.version -ne '4.0.1' -or -not $health.requiresAuth) {
    throw 'This port is not a compatible OmnisAgent service.'
}
$null = Invoke-WebRequest -Uri "$serviceUrl/api/auth" -Method Post -ContentType 'application/json' -UseBasicParsing `
    -Body (@{ token = $token } | ConvertTo-Json -Compress) -Headers @{ Origin = $serviceUrl } -SessionVariable omnisSession -TimeoutSec 5
$null = Invoke-RestMethod -Uri "$serviceUrl/api/shutdown" -Method Post -WebSession $omnisSession `
    -Headers @{ Origin = $serviceUrl } -ContentType 'application/json' -Body '{}' -TimeoutSec 10
Write-Host 'OmnisAgent graceful shutdown requested.'
