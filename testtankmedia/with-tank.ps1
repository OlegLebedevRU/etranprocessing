# Run a test exclusively against a fresh group. Each script block receives the run metadata.
[CmdletBinding()]
param(
    [Parameter(Mandatory, Position=0)]
    [scriptblock] $Test,
    [ValidateRange(10,3600)]
    [int] $Seconds = 600,
    [ValidateSet("camera", "screen", "both")]
    [string] $Mode = "camera"
)
$ErrorActionPreference = 'Stop'
$tankCommand = Join-Path $PSScriptRoot 'tank.ps1'
$run = & $tankCommand start --mode $Mode --seconds $Seconds --json | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or !$run.run_id) { throw 'tank start failed' }
if (!$run.created) { throw "tank already in use ($($run.run_id)). Existing run left unchanged." }
$owned = $run.run_id
try {
    & $Test $run
    if ($LASTEXITCODE -ne 0) { throw "Test command failed with exit code $LASTEXITCODE" }
    $status = & $tankCommand status --run-id $owned --json | ConvertFrom-Json
    if ($LASTEXITCODE -ne 0 -or $status.online -ne 3) { throw 'tank stopped during test' }
} finally {
    $result = & $tankCommand stop --run-id $owned --json | ConvertFrom-Json
    if ($LASTEXITCODE -ne 0 -or $result.state -ne 'stopped') {
        Write-Warning "Check cleanup for tank run $owned"
        if (!$result) { throw "Could not stop tank run $owned" }
        throw "Unclean shutdown for tank run $owned"
    }
}
