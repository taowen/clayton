[CmdletBinding(DefaultParameterSetName = 'Local')]
param(
    [Parameter(ParameterSetName = 'Production')]
    [switch]$Production,

    [Parameter(ParameterSetName = 'NewLink')]
    [switch]$NewLink,

    # Kept for callers that explicitly selected manual testing before it became the local default.
    [Parameter(ParameterSetName = 'Local')]
    [switch]$ManualTest
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

Push-Location -LiteralPath $PSScriptRoot
$devServer = $null
$stopLocalHost = $false
$previousStateDirectory = $env:CLAYTON_STATE_DIRECTORY
try {
    if ($Production) {
        node .\packages\cli\dist\cli.js start --relay https://clayton.connect-screen.com --term 1h
        exit $LASTEXITCODE
    }

    if ($PSVersionTable.PSVersion.Major -lt 7) {
        throw 'Run local development with PowerShell 7 (pwsh.exe).'
    }

    $relay = 'http://localhost:5173'
    $cli = Join-Path $PSScriptRoot 'packages/cli/src/cli/entrypoint.ts'
    $node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
    $workspace = Join-Path $PSScriptRoot '.wrangler/clayton-manual-workspace'
    $manualHostDirectory = Join-Path $PSScriptRoot '.wrangler/clayton-manual-host'

    if ($NewLink) {
        $env:CLAYTON_STATE_DIRECTORY = $manualHostDirectory
        $status = & $node $cli status --json | ConvertFrom-Json
        if ($LASTEXITCODE -ne 0 -or $status.managing -ne $true) {
            throw 'Start the local manual test environment with .\Start-Clayton.ps1 first.'
        }
        Set-Location -LiteralPath $workspace
        & $node $cli start --relay $relay --term 1h
        exit $LASTEXITCODE
    }

    if (!(Test-Path -LiteralPath 'node_modules/vite/bin/vite.js' -PathType Leaf)) {
        throw 'Install the workspace dependencies with pnpm install --frozen-lockfile.'
    }
    if (Get-NetTCPConnection -LocalPort 5173 -State Listen -ErrorAction SilentlyContinue) {
        throw 'Port 5173 is already in use. Stop the existing dev server before starting Clayton.'
    }

    $serverStart = [System.Diagnostics.ProcessStartInfo]::new()
    $serverStart.FileName = $node
    $serverStart.Arguments = 'node_modules/vite/bin/vite.js'
    $serverStart.WorkingDirectory = $PSScriptRoot
    $serverStart.UseShellExecute = $false
    $serverStart.EnvironmentVariables['CLAYTON_WORKER_CONFIG'] = Join-Path $PSScriptRoot 'wrangler.jsonc'
    $serverStart.EnvironmentVariables.Remove('CLOUDFLARE_ENV')
    Write-Host 'Starting the local web app and Worker at http://localhost:5173...'
    $devServer = [System.Diagnostics.Process]::Start($serverStart)

    $startup = [System.Diagnostics.Stopwatch]::StartNew()
    $ready = $false
    while (!$ready -and !$devServer.HasExited -and $startup.Elapsed.TotalSeconds -lt 90) {
        try {
            $response = Invoke-WebRequest -Uri "$relay/doc/setup.md" -TimeoutSec 2
            $ready = $response.StatusCode -eq 200 -and $response.Content.Contains($relay)
        } catch [System.Net.Http.HttpRequestException], [System.Threading.Tasks.TaskCanceledException] {
            # Vite may still be starting its local Worker.
        }
        if (!$ready) {
            Start-Sleep -Milliseconds 300
        }
    }
    if (!$ready -or $devServer.HasExited) {
        throw 'The local relay failed to start. Check the Vite output above.'
    }

    $null = New-Item -ItemType Directory -Path $workspace -Force
    $sample = Join-Path $workspace 'sample.txt'
    if (!(Test-Path -LiteralPath $sample)) {
        $null = New-Item -ItemType File -Path $sample -Value "Clayton manual test sample.`n"
    }
    $env:CLAYTON_STATE_DIRECTORY = $manualHostDirectory
    Set-Location -LiteralPath $workspace
    Write-Host "Manual test workspace: $workspace"

    # The CLI may start a host even if opening browser access subsequently fails.
    $stopLocalHost = $true
    & $node $cli start --relay $relay --term 1h
    if ($LASTEXITCODE -ne 0) {
        throw "Clayton could not start browser terminal management (exit $LASTEXITCODE)."
    }

    Write-Host 'Open the link above, choose New terminal, then select Command Prompt. The checklist is in docs/TESTING.md.'
    Write-Host 'Press Ctrl+C here to stop Clayton and Vite.'
    Wait-Process -InputObject $devServer
    exit $devServer.ExitCode
} finally {
    try {
        if ($stopLocalHost) {
            & $node $cli stop
        }
    } finally {
        if ($null -ne $devServer) {
            if (!$devServer.HasExited) {
                $devServer.Kill($true)
            }
            $devServer.Dispose()
        }
        $env:CLAYTON_STATE_DIRECTORY = $previousStateDirectory
        Pop-Location
    }
}
