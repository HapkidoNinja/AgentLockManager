<#
.SYNOPSIS
  Copies the demo's workspace admin token to the clipboard, without printing it, and prints the
  dashboard URL. Paste the token into the dashboard page's token field (docs/demo.md).
#>
[CmdletBinding()]
param(
    # The Worker's origin, https://agent-lock-manager.<subdomain>.workers.dev. Recorded by setup/join.
    [string]$Url = $env:ALM_URL,
    [string]$Workspace = 'HapkidoNinja.AgentLockManager'
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common.ps1')

$null = Assert-AlmNode
$urlArgs = Get-AlmUrlArgs $Url
$json = Invoke-AlmDemo paths --workspace $Workspace @urlArgs | Out-String
if ($LASTEXITCODE -ne 0) {
    throw 'Could not read the demo paths.'
}
$info = $json | ConvertFrom-Json
if (-not $info.url) {
    throw 'No Worker URL recorded. Run setup.ps1 with -Url first.'
}
$Url = $info.url
$file = Join-Path $info.stateDir 'admin.token'
if (-not (Test-Path -LiteralPath $file)) {
    throw "No admin token on this machine ($file). It exists only where setup.ps1 ran; on machine 2, paste an agent token instead."
}
(Get-Content -Raw -LiteralPath $file).Trim() | Set-Clipboard
Write-Host "Admin token copied to the clipboard. Open $Url/dashboard/$Workspace and paste it."
Write-Host 'Clear the clipboard afterwards (for example: Set-Clipboard -Value " ").'
