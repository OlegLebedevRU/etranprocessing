# Run in a headed Playwright CLI session already logged into the portal.
[CmdletBinding()]
param([ValidatePattern('^[a-zA-Z0-9_-]+$')][string] $Session = 'testtankmedia')
$ErrorActionPreference = 'Stop'
$watchFile = Join-Path $PSScriptRoot 'watch-three.js'
& (Join-Path $PSScriptRoot 'with-tank.ps1') -Seconds 180 -Test {
    $out = @(playwright-cli "-s=$Session" run-code --filename $watchFile)
    $start = [Array]::IndexOf($out, '### Result')
    if ($LASTEXITCODE -ne 0 -or $start -lt 0) {
        $errorLine = [Array]::IndexOf($out, '### Error')
        if ($errorLine -ge 0) { throw $out[$errorLine+1] }
        throw 'Playwright returned no camera results'
    }
    $rows = $out[$start+1] | ConvertFrom-Json
    if ($rows.Count -ne 3 -or ($rows.device_id -join ',') -ne '1000014,1000015,1000016') {
        throw 'Unexpected camera results'
    }
    $rows
}
