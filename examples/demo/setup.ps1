<#
.SYNOPSIS
  One-time demo setup on machine 1 (docs/demo.md): mints the workspace admin token with the
  operator secret, defines the ranked resources and registers the three demo agents, each bound
  to a GitHub login (meta.github) for the merge check.

.DESCRIPTION
  The operator secret (the Worker's API_TOKEN) is read from $env:ALM_API_TOKEN if set, otherwise
  from a hidden prompt. It is passed to the driver through the environment of this process only,
  removed afterwards if this script set it, and never printed or written to a file.
  Tokens the service issues are stored outside the repository, in
  $env:ALM_DEMO_HOME or $env:LOCALAPPDATA\agent-lock-manager-demo\<workspace>\.

.EXAMPLE
  .\examples\demo\setup.ps1 -Url https://agent-lock-manager.<subdomain>.workers.dev
.EXAMPLE
  .\examples\demo\setup.ps1 -Url https://agent-lock-manager.<subdomain>.workers.dev -GitHubLogin some-login -Force
#>
[CmdletBinding()]
param(
    # The Worker's origin, https://agent-lock-manager.<subdomain>.workers.dev. Recorded by setup/join.
    [string]$Url = $env:ALM_URL,
    [string]$Workspace = 'HapkidoNinja.AgentLockManager',
    # The GitHub login that will open the demo pull request (beat 6).
    [string]$GitHubLogin = 'HapkidoNinja',
    # Register three new agents even if this machine already has demo state.
    [switch]$Force
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common.ps1')

Assert-AlmUrl $Url
$nodeVersion = Assert-AlmNode
Write-Host "Node ${nodeVersion}: OK (the CLI needs 22.18 or newer)."

$setHere = Read-AlmOperatorToken
try {
    $driverArgs = @('setup', '--url', $Url, '--workspace', $Workspace, '--github', $GitHubLogin)
    if ($Force) {
        $driverArgs += '--force'
    }
    Invoke-AlmDemo @driverArgs
    if ($LASTEXITCODE -ne 0) {
        throw "Setup failed (exit code $LASTEXITCODE)."
    }
} finally {
    if ($setHere) {
        Remove-Item Env:ALM_API_TOKEN -ErrorAction SilentlyContinue
    }
}
