# Windows / PowerShell 7. The test mailbox is hosted by https://www.duckmail.sbs/
[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidateSet('New','Check','Fill','Confirm','Login','Guide')][string]$Action,
    [Parameter(Mandatory)][ValidatePattern('^[a-z0-9_-]{1,48}$')][string]$Run,
    [ValidatePattern('^[a-zA-Z0-9_-]+$')][string]$Session = 'registration',
    [string]$Portal = $env:FRONTEND_BASE_URL
)
$ErrorActionPreference = 'Stop'
if (-not $IsWindows) { throw 'Use PowerShell 7 on Windows with the same Windows account.' }
$root = Join-Path $env:LOCALAPPDATA 'Platerra\RegistrationTests'
$null = New-Item -ItemType Directory -Force -Path $root
$file = Join-Path $root "$Run.xml"
$api = 'https://api.duckmail.sbs'
function New-RegistrationPassword {
    [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(24))
}
function Invoke-TestMailbox([string]$Endpoint, [hashtable]$Payload, [string]$Bearer) {
    $options = @{ Uri = "$api/$Endpoint"; TimeoutSec = 20; MaximumRedirection = 0 }
    if ($Payload) {
        $options.Method = 'Post'
        $options.ContentType = 'application/json'
        $options.Body = ConvertTo-Json $Payload -Compress
    }
    if ($Bearer) { $options.Headers = @{ Authorization = "Bearer $Bearer" } }
    try { Invoke-RestMethod @options }
    catch { throw "Mailbox $Endpoint failed. HTTP $([int]$_.Exception.Response.StatusCode)" }
}
if ($Action -eq 'New') {
    if (Test-Path -LiteralPath $file) { throw 'Run already exists. Choose a new run name.' }
    $domain = (Invoke-TestMailbox domains).'hydra:member' |
        Where-Object { $_.isVerified -and $_.domain -match '^[a-z0-9.-]+$' } |
        Select-Object -First 1 -ExpandProperty domain
    if (-not $domain) { throw 'No verified domain.' }
    $address = "reg-$([guid]::NewGuid().ToString('N').Substring(0,20))@$domain"
    $mailPassword = New-RegistrationPassword
    $record = [pscustomobject]@{
        Mailbox = [pscredential]::new($address,(ConvertTo-SecureString $mailPassword -AsPlainText -Force))
        Portal = [pscredential]::new($address,(ConvertTo-SecureString (New-RegistrationPassword) -AsPlainText -Force))
    }
    $record | Export-Clixml -LiteralPath $file -NoClobber
    $created = Invoke-TestMailbox accounts @{address=$address;password=$mailPassword;expiresIn=0}
    if ($created.address -ne $address) { throw 'Unexpected mailbox address.' }
}
$record = Import-Clixml -LiteralPath $file
$address = $record.Mailbox.UserName
if ($Action -in 'New','Check','Confirm','Guide') {
    $auth = Invoke-TestMailbox token @{address=$address;password=$record.Mailbox.GetNetworkCredential().Password}
    if (-not $auth.token) { throw 'Cannot authenticate mailbox.' }
    $messages = (Invoke-TestMailbox messages $null $auth.token).'hydra:member'
    Write-Output "DuckMail $address | messages: $(@($messages).Count) | DPAPI: $file"
    if ($Action -in 'New','Check') { return }
}
if ($Portal -notmatch '^https://[a-zA-Z0-9.-]+(:[0-9]+)?$') { throw 'Set the trusted HTTPS portal origin without a trailing slash.' }
$originJson = ConvertTo-Json $Portal -Compress
if ($Action -eq 'Guide') {
    $welcome = @($messages | Where-Object { $_.subject -eq 'L4Desk — как подключить первый компьютер с Windows' })
    if ($welcome.Count -ne 1 -or $welcome[0].id -notmatch '^[a-zA-Z0-9_-]+$') {
        throw "Expected one welcome message, found $($welcome.Count)"
    }
    $body = (Invoke-TestMailbox "messages/$($welcome[0].id)" $null $auth.token).text
    foreach ($item in @("$Portal/terminals","$Portal/leo4-signing-root.cer",'Leo4 Software Code Signing','Журнал защиты','l4pin')) {
        if (!$body.Contains($item)) { throw "Missing guide content: $item" }
    }
    if ($body -notmatch '(?m)^https://[^\s?]+/l4setup\.exe\s*$' -or $body.Contains('/register/confirm')) {
        throw 'Check installer URL or unexpected confirmation link in guide'
    }
    Write-Output 'Guide OK'
    return
}
if ($Action -eq 'Confirm') {
    $msg = $messages | Where-Object { $_.subject -eq 'Подтверждение регистрации в L4Desk' } |
        Sort-Object createdAt -Descending | Select-Object -First 1
    if (-not $msg -or $msg.id -notmatch '^[a-zA-Z0-9_-]+$') { throw 'No confirmation message yet.' }
    $message = Invoke-TestMailbox "messages/$($msg.id)" $null $auth.token
    $link = [regex]::Match($message.text, '(?m)^https://[^\s]+/register/confirm\?[^\s]+').Value
    if ($link -and [uri]::IsWellFormedUriString($link, [UriKind]::Absolute)) {
        $uri = [uri]$link
        Write-Output "Confirmation origin $($uri.Scheme)://$($uri.Authority)"
    }
    if (-not $link.StartsWith("$Portal/register/confirm?token=", [StringComparison]::Ordinal)) {
        throw 'Confirmation link does not match expected portal.'
    }
    $urlJson = ConvertTo-Json $link -Compress
    $code = @"
async page => {
    const confirmed = page.waitForResponse(r =>
        r.url() === $originJson + '/api/auth/register/confirm' && r.request().method() === 'POST'
    );
    await page.goto($urlJson);
    const response = await confirmed;
    const data = await response.json();
    if (!response.ok() || !['confirmed', 'already_confirmed'].includes(data.status) ||
        data.email !== $(ConvertTo-Json $address -Compress) || !data.tenant_id || !data.user_id)
        throw new Error('Confirmation failed');
    return 'registration-action-ok';
}
"@
} else {
    $path = if ($Action -eq 'Fill') { '/register' } else { '/login' }
    $name = if ($Action -eq 'Fill') { 'email' } else { 'username' }
    $emailJson = ConvertTo-Json $address -Compress
    $passJson = ConvertTo-Json $record.Portal.GetNetworkCredential().Password -Compress
    $code = @"
async page => {
    const target = $originJson + '$path';
    await page.goto(target);
    if (page.url() !== target) throw new Error('Unexpected portal');
    await page.locator('input[id$="$name"]').fill($emailJson);
    await page.locator('input[id$="password"]').fill($passJson);
    if ('$Action' === 'Fill') await page.locator('input[id$="confirmPassword"]').fill($passJson);
    return 'registration-action-ok';
}
"@
}
# Pass Playwright source in memory. Do not write plaintext credentials or URLs to disk.
$pipeName = "reg-$([guid]::NewGuid().ToString('N'))"
$pipe = [IO.Pipes.NamedPipeServerStream]::new(
    $pipeName,[IO.Pipes.PipeDirection]::Out,1,[IO.Pipes.PipeTransmissionMode]::Byte,
    [IO.Pipes.PipeOptions]::Asynchronous -bor [IO.Pipes.PipeOptions]::CurrentUserOnly)
try {
    $task = $pipe.WaitForConnectionAsync()
    $process = Start-ThreadJob -ArgumentList $Session,$pipeName -ScriptBlock {
        param($name,$channel)
        $result = & playwright-cli "-s=$name" run-code --filename "\\.\pipe\$channel" 2>&1
        return [bool]($LASTEXITCODE -eq 0 -and ($result -match '^"registration-action-ok"$'))
    }
    if (-not $task.Wait(15000)) { throw 'Playwright CLI did not read the pipe. Check the browser session.' }
    $bytes = [Text.Encoding]::UTF8.GetBytes($code)
    $pipe.Write($bytes,0,$bytes.Length)
    $pipe.Dispose()
    if (-not (Wait-Job $process -Timeout 45) -or -not (Receive-Job $process)) {
        throw 'Playwright action failed. Check the page and session.'
    }
    Write-Output "$Action OK"
} finally {
    $pipe.Dispose()
    if ($process) { Remove-Job $process -Force }
}
