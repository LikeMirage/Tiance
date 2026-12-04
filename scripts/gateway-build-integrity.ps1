function Assert-GatewayBuild {
    param([Parameter(Mandatory = $true)] [string]$Root)
    $python = Join-Path $Root "runtime/python/py313/python.exe"
    foreach ($module in @("main", "access", "state", "settings_file", "proxy", "relay")) {
        if (-not (Test-Path -LiteralPath (Join-Path $Root "3_PyWebView/gateway/$module.py") -PathType Leaf)) {
            throw "Gateway module missing: $module"
        }
    }
    if (Test-Path -LiteralPath (Join-Path $Root "runtime/gateway/TianceRemoteGateway.exe")) {
        throw "Gateway snapshot contains the retired self-contained runtime."
    }
    & $python -B (Join-Path $Root "3_PyWebView/gateway/main.py") --check
    if ($LASTEXITCODE -ne 0) { throw "Gateway failed its embedded Python runtime check." }
}
