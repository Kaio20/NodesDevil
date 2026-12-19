param(
    [switch]$NoOpen,

    [ValidateSet('Desktop', 'Web')]
    [string]$Mode
)

if (-not $Mode) {
    if ($NoOpen) {
        $Mode = 'Desktop'
    } else {
        [System.Management.Automation.Host.ChoiceDescription[]]$choices = @(
            '&1 Desktop-App bauen und starten'
            '&2 Webansicht mit Live-Reload'
        )
        $selection = $Host.UI.PromptForChoice('NodesDevil', 'Wie soll NodesDevil gestartet werden?', $choices, 1)
        $Mode = @('Desktop', 'Web')[$selection]
    }
}

$npm = Get-Command npm.cmd -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $npm -or -not (Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue)) {
    Write-Error 'Node.js and npm must be available on PATH to start NodesDevil.'
    exit 1
}

Push-Location -LiteralPath $PSScriptRoot
try {
    if (-not (Test-Path -LiteralPath 'node_modules/.bin/vite.cmd' -PathType Leaf)) {
        & $npm.Source ci
        if ($LASTEXITCODE -ne 0) {
            exit $LASTEXITCODE
        }
    }

    if ($Mode -eq 'Web') {
        $npmArgs = @('run', 'dev')
        if (-not $NoOpen) {
            $npmArgs += @('--', '--open')
        }
        & $npm.Source @npmArgs
    } elseif ($NoOpen) {
        & $npm.Source run build:preview
    } else {
        & $npm.Source start
    }
    exit $LASTEXITCODE
} finally {
    Pop-Location
}
