# Usage: .\tank.ps1 start --seconds 600 --json
# Pass only simple CLI arguments through the remote login shell.
$ErrorActionPreference = 'Stop'
$config = if ($env:TANK_SSH_CONFIG) { $env:TANK_SSH_CONFIG } else {
    Join-Path $HOME '.ssh/testtankmedia.config'
}
if (!(Test-Path -LiteralPath $config -PathType Leaf)) {
    throw 'Set TANK_SSH_CONFIG to the SSH configuration containing Host tank'
}
foreach ($argument in $args) {
    if ([string]$argument -cnotmatch '^[a-zA-Z0-9_-]+$') {
        throw 'Invalid tank argument'
    }
}
if ($args.Count -eq 0) { $args = @('status') }
& ssh.exe -n -T -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=8 -F $config tank '~/tank' @args
exit $LASTEXITCODE
