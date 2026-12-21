# Shared helpers for the demo scripts (docs/demo.md). Dot-sourced by the other scripts.
# Defines functions only. Stop conditions throw; nothing here relies on a top-level return.

$script:AlmRepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$script:AlmDemoScript = Join-Path $script:AlmRepoRoot 'examples\demo\alm-demo.ts'
$script:AlmCliScript = Join-Path $script:AlmRepoRoot 'src\client\bin.ts'

# The CLI runs its TypeScript sources directly, which needs Node 22.18 or newer.
function Assert-AlmNode {
    $node = Get-Command node -ErrorAction SilentlyContinue
    if (-not $node) {
        throw 'Node.js is not on PATH. The demo needs Node 22.18 or newer (https://nodejs.org).'
    }
    $version = (& node --version | Out-String).Trim()
    if ($version -notmatch '^v(\d+)\.(\d+)\.') {
        throw "Cannot read the Node version from '$version'."
    }
    $major = [int]$Matches[1]
    $minor = [int]$Matches[2]
    if ($major -lt 22 -or ($major -eq 22 -and $minor -lt 18)) {
        throw "Node $version is too old. The demo runs TypeScript directly and needs Node 22.18 or newer."
    }
    $version
}

# The --url arguments for the driver: none when no URL was given (the driver then uses the one
# setup or join recorded).
function Get-AlmUrlArgs([string]$Url) {
    if ($Url) {
        @('--url', $Url)
    } else {
        @()
    }
}

# Setup and join need the URL; everything later reads it from the demo state.
function Assert-AlmUrl([string]$Url) {
    if (-not $Url) {
        throw 'Give the Worker URL: -Url https://agent-lock-manager.<subdomain>.workers.dev (or set $env:ALM_URL).'
    }
}

# Runs the demo driver with the arguments given. Check $LASTEXITCODE afterwards.
function Invoke-AlmDemo {
    & node $script:AlmDemoScript @args
}

# Makes sure ALM_API_TOKEN holds the operator secret, prompting for it (hidden) if it is not set.
# Returns $true when it set the variable itself, so the caller can remove it afterwards.
# The secret is never written to a file or printed.
function Read-AlmOperatorToken {
    $setHere = $false
    if (-not $env:ALM_API_TOKEN) {
        $secure = Read-Host -AsSecureString -Prompt 'Operator API_TOKEN (input hidden)'
        $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
        try {
            $env:ALM_API_TOKEN = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
        } finally {
            [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
        }
        $setHere = $true
        if (-not $env:ALM_API_TOKEN) {
            throw 'No operator token entered.'
        }
    }
    $setHere
}
