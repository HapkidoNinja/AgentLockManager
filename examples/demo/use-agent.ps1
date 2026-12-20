<#
.SYNOPSIS
  Makes this PowerShell window act as one demo agent (docs/demo.md).

.DESCRIPTION
  Sets ALM_URL, ALM_WORKSPACE, ALM_DEMO_AGENT and ALM_TOKEN for this window (environment
  variables live in the process, so this works without dot-sourcing), reads the agent's token
  from its file outside the repository without printing it, and defines two commands:
    alm       the real CLI (src/client/bin.ts)
    alm-demo  the demo driver (examples/demo/alm-demo.ts)
  Use one window per agent.

.EXAMPLE
  .\examples\demo\use-agent.ps1 laptop-alpha
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true, Position = 0)]
    [ValidateSet('laptop-alpha', 'laptop-bravo', 'cloud-charlie')]
    [string]$Agent,
    # The Worker's origin, https://agent-lock-manager.<subdomain>.workers.dev. Recorded by setup/join.
    [string]$Url = $env:ALM_URL,
    [string]$Workspace = 'HapkidoNinja.AgentLockManager'
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common.ps1')

$null = Assert-AlmNode
$urlArgs = Get-AlmUrlArgs $Url
$json = Invoke-AlmDemo paths --agent $Agent --workspace $Workspace @urlArgs | Out-String
if ($LASTEXITCODE -ne 0) {
    throw "No demo state for $Workspace on this machine. Run setup.ps1 (machine 1) or join.ps1 (machine 2) first."
}
$info = $json | ConvertFrom-Json
if (-not $info.hasToken) {
    throw "No token for $Agent on this machine ($($info.tokenFile)). Run setup.ps1 (machine 1) or join.ps1 (machine 2) for it."
}

if (-not $info.url) {
    throw 'No Worker URL recorded. Run setup.ps1 or join.ps1 with -Url first.'
}
$Url = $info.url
$env:ALM_URL = $Url
$env:ALM_WORKSPACE = $Workspace
$env:ALM_DEMO_AGENT = $Agent
$env:ALM_TOKEN = (Get-Content -Raw -LiteralPath $info.tokenFile).Trim()

$cli = $script:AlmCliScript.Replace("'", "''")
$driver = $script:AlmDemoScript.Replace("'", "''")
Set-Item -Path function:global:alm -Value ([scriptblock]::Create("& node '$cli' @args"))
Set-Item -Path function:global:alm-demo -Value ([scriptblock]::Create("& node '$driver' @args"))

try {
    $Host.UI.RawUI.WindowTitle = "alm: $Agent"
} catch {
    # Some hosts have no window title.
}
Write-Host "This window is now $Agent ($($info.agent.id)) on $Workspace."
Write-Host "Commands: alm (the CLI), alm-demo (demo helpers). Dashboard: $Url/dashboard/$Workspace"
