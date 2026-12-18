[CmdletBinding()]
param(
    [switch]$Desktop,
    [switch]$SkipBuild,
    [string]$DataDir,
    [ValidateRange(1, 65535)][int]$Port = 4318
)
$ErrorActionPreference = 'Stop'
& (Join-Path $PSScriptRoot 'start.ps1') -Desktop:$Desktop -SkipBuild:$SkipBuild -DataDir $DataDir -Port $Port -ListenAddress '0.0.0.0'
