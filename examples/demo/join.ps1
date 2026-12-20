<#
.SYNOPSIS
  Demo setup on machine 2 (docs/demo.md): mints a fresh token for an agent that setup.ps1
  registered on machine 1, so no secret has to be copied between machines.

.DESCRIPTION
  Copy the exact join.ps1 line that setup.ps1 printed. It carries only agent ids, which are not
  secrets. The operator secret is read from $env:ALM_API_TOKEN or a hidden prompt, used for one
  request, and never printed or stored.

.EXAMPLE
  .\examples\demo\join.ps1 -Agent cloud-charlie -Ids "laptop-alpha=<id>,laptop-bravo=<id>,cloud-charlie=<id>" -Url https://agent-lock-manager.<subdomain>.workers.dev
#>
[CmdletBinding()]
param(
    [ValidateSet('laptop-alpha', 'laptop-bravo', 'cloud-charlie')]
    [string]$Agent = 'cloud-charlie',
    [Parameter(Mandatory = $true)]
    [string]$Ids,
    # The Worker's origin, https://agent-lock-manager.<subdomain>.workers.dev. Recorded by setup/join.
    [string]$Url = $env:ALM_URL,
    [string]$Workspace = 'HapkidoNinja.AgentLockManager',
    [string]$GitHubLogin = 'HapkidoNinja'
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common.ps1')

Assert-AlmUrl $Url
$nodeVersion = Assert-AlmNode
Write-Host "Node ${nodeVersion}: OK (the CLI needs 22.18 or newer)."

$setHere = Read-AlmOperatorToken
try {
    Invoke-AlmDemo join --agent $Agent --ids $Ids --url $Url --workspace $Workspace --github $GitHubLogin
    if ($LASTEXITCODE -ne 0) {
        throw "Join failed (exit code $LASTEXITCODE)."
    }
} finally {
    if ($setHere) {
        Remove-Item Env:ALM_API_TOKEN -ErrorAction SilentlyContinue
    }
}
