#Requires -Version 7.2
[CmdletBinding(SupportsShouldProcess)]
param(
    [Parameter(Mandatory)][string]$Lab,
    [ValidatePattern('^[a-zA-Z0-9-]+$')][string]$Name = 'L4Desk-W11-Eval',
    [Parameter(Mandatory)][ValidateSet('Status','Detach','Boot','Prepare','Baseline','Restore','Connect','Dns','Inspect','TrustRoot','Result')]
    [string]$Action,
    [switch]$NoActiveDevice
)
$ErrorActionPreference = 'Stop'
$VBox = Join-Path $env:ProgramFiles 'Oracle\VirtualBox\VBoxManage.exe'
$credential = Join-Path $env:LOCALAPPDATA "Platerra\RegistrationTests\$Name.xml"
$folder = (Resolve-Path -LiteralPath (Join-Path $Lab "machines\$Name")).Path
$baseline = 'clean-w11-offline'
function Invoke-LabVBox {
    & $VBox @args
    if ($LASTEXITCODE) { throw "VBoxManage $($args[0]) failed ($LASTEXITCODE)" }
}
$info = Invoke-LabVBox showvminfo $Name --machinereadable
$config = ([string]($info -match '^CfgFile=' -replace '^CfgFile="|"$','')).Replace('\\','\')
if ($config -ne (Join-Path $folder "$Name.vbox") -or $info -notcontains 'nic1="nat"' -or
    $info -notcontains 'clipboard="disabled"' -or $info -notcontains 'draganddrop="disabled"' -or
    ($info -match '^SharedFolderName|^Forwarding\(|^nic[2-9]="(?!none)')) {
    throw 'Unexpected VM or isolation settings'
}
$off = $info -contains 'VMState="poweroff"'
$offline = $info -contains 'cableconnected1="off"'
function Invoke-LabGuest([string]$Body, [switch]$Elevated) {
    $cred = Import-Clixml -LiteralPath $credential
    if ($cred.UserName -ne 'LabOwner') { throw 'Unexpected guest user' }
    $exe = 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe'
    $guard = @'
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
if ($env:COMPUTERNAME -ne 'FIRSTPC' -or (Get-CimInstance Win32_ComputerSystem).Model -notlike '*VirtualBox*') {
    throw 'Expected only FIRSTPC in VirtualBox'
}
'@
    $script = $guard + [Environment]::NewLine + $Body
    if ($Elevated) {
        # Show a normal UAC prompt in the interactive guest session. No password on the command line.
        $script = $guard + [Environment]::NewLine + '$task = {' + [Environment]::NewLine + $script + @'

}
if ((Get-Process -Id $PID).SessionId -notin (Get-Process explorer).SessionId) { throw 'Sign into the test desktop first' }
$arg = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($task.ToString()))
$admin = Start-Process -FilePath "$PSHOME\powershell.exe" -Verb RunAs -ArgumentList "-NoProfile -EncodedCommand $arg" -Wait -PassThru
if ($admin.ExitCode) { throw "Guest administrator check failed: $($admin.ExitCode)" }
Write-Output 'Guest administrator task passed'
'@
    }
    $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($script))
    $cred.GetNetworkCredential().Password | & $VBox guestcontrol $Name run --username=LabOwner --passwordfile=stdin --timeout=420000 "--exe=$exe" -- -NoProfile -NonInteractive -OutputFormat Text -EncodedCommand $encoded
    if ($LASTEXITCODE) { throw "Guest check failed ($LASTEXITCODE)" }
}
$checkClean = @'
$root = '47614A31BA32CDA8E389ADE576DB2878C4A7CB8E09AC4F4D1E8774D629AA9D25'
if ((Test-Path C:\l4tools) -or (Test-Path "$env:ProgramFiles\Leo4\Tools") -or (Test-Path "$env:ProgramData\Leo4\Tools")) { throw 'Agent already present' }
if (Get-ChildItem Cert:\LocalMachine\Root,Cert:\CurrentUser\Root | Where-Object { $_.GetCertHashString([Security.Cryptography.HashAlgorithmName]::SHA256) -eq $root }) { throw 'Root already present' }
if (Get-ChildItem Cert:\LocalMachine\My | Where-Object { $_.Issuer -match 'Terminal Issuing CA|iot\.leo4\.ru|SubCA' }) { throw 'Existing terminal certificate' }
if ((Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\SecureBoot\State').UEFISecureBootEnabled -ne 1 -or !(Get-MpComputerStatus).RealTimeProtectionEnabled) { throw 'Check Secure Boot and Defender' }
if ((Get-NetFirewallProfile | Where-Object { !$_.Enabled })) { throw 'Check guest firewall' }
'@
$checkInstaller = @'
$dir = Join-Path $env:USERPROFILE 'Downloads'
$setup = Join-Path $dir 'l4setup.exe'
if (!(Test-Path -LiteralPath $setup)) {
    # Edge may keep a complete but unconfirmed rare download. Inspect in place only.
    $pending = @(Get-ChildItem -LiteralPath $dir -Filter '*.crdownload' -File | Where-Object Length -eq 31033400)
    if ($pending.Count -ne 1) { throw 'Expected one setup download' }
    $setup = $pending[0].FullName
}
$ca = Join-Path $dir 'leo4-signing-root.cer'
if ((Get-FileHash -LiteralPath $setup).Hash -ne 'F90337AA5675E2023DC439F4F360E90176FB579039A931D89AA89DFEB65940B0') { throw 'Unexpected setup release' }
$signature = Get-AuthenticodeSignature -LiteralPath $setup
$leaf = $signature.SignerCertificate
if (!$leaf -or $leaf.GetNameInfo('SimpleName',$false) -ne 'Leo4 Software Code Signing' -or !$signature.TimeStamperCertificate) { throw 'Check publisher or timestamp' }
Write-Output ("Publisher OK, SHA256 OK, signature status " + $signature.Status)
'@
$dns = @'
$nic = @(Get-NetAdapter -Physical)
if ($nic.Count -ne 1 -or $nic[0].InterfaceDescription -notmatch 'Intel.*PRO/1000') { throw 'Expected one Intel PRO/1000 adapter' }
Set-DnsClientServerAddress -InterfaceIndex $nic[0].ifIndex -ServerAddresses '10.0.2.3'
Clear-DnsClientCache
'@
switch ($Action) {
    Status { $info -match '^VMState=|^cableconnected1=|^CurrentSnapshotName=|^GuestAdditionsRunLevel=' }
    Detach {
        if (!$off -or !$offline) { throw 'Wait for offline guest shutdown' }
        if (!$PSCmdlet.ShouldProcess($folder,'Detach setup DVD and remove temporary unattended media')) { return }
        Invoke-LabVBox storageattach $Name --storagectl SATA --port 1 --device 0 --type dvddrive --medium emptydrive
        Invoke-LabVBox modifyvm $Name --boot1 disk --boot2 none --nat-dns-pass-domain1 off --nat-localhostreachable1 off
        Get-ChildItem -LiteralPath $folder -File | Where-Object {
            $_.Name -match '^Unattended-[0-9a-f-]{36}-(autounattend\.xml|aux-iso\.viso|VBOXPOST\.CMD)$'
        } | ForEach-Object { Remove-Item -LiteralPath $_.FullName }
    }
    Boot {
        if (!$off -or !$offline) { throw 'Boot requires powered-off, disconnected VM' }
        if ($PSCmdlet.ShouldProcess($Name,'Boot test VM')) {
            # VirtualBox #894 can restore localhost access when reloading NAT settings.
            Invoke-LabVBox setextradata $Name 'VBoxInternal/Devices/e1000/0/LUN#0/Config/LocalhostReachable' 0
            # Keep LAN resolvers behind the NAT DNS proxy. The guest can only use the NAT DNS endpoint.
            Invoke-LabVBox setextradata $Name 'VBoxInternal/Devices/e1000/0/LUN#0/Config/DNSProxy' 1
            Invoke-LabVBox modifyvm $Name --nat-localhostreachable1 off
            Invoke-LabVBox startvm $Name --type gui
        }
    }
    Prepare {
        if (!$offline) { throw 'Disconnect guest first' }
        if (!$PSCmdlet.ShouldProcess($Name,'Check clean OS and restrict outbound guest traffic')) { return }
        Invoke-LabGuest -Elevated -Body ($checkClean + [Environment]::NewLine + $dns + [Environment]::NewLine + @'
if (!(Confirm-SecureBootUEFI) -or !(Get-Tpm).TpmReady) { throw 'Check Secure Boot and TPM' }
$rule = 'L4DeskLabBlockPrivate'
if (!(Get-NetFirewallRule -Name $rule -ErrorAction SilentlyContinue)) {
    New-NetFirewallRule -Name $rule -DisplayName $rule -Enabled True -Profile Any -Direction Outbound -Action Block -RemoteAddress '10.0.0.0-10.0.2.2','10.0.2.4-10.255.255.255','172.16.0.0/12','192.168.0.0/16','169.254.0.0/16','100.64.0.0/10','fc00::/7','fe80::/10' | Out-Null
}
Write-Output 'Clean Windows, TPM, Secure Boot and Defender verified'
'@)
    }
    Baseline {
        if (!$off -or !$offline -or ($info -match '^SnapshotName') -or (Get-ChildItem -LiteralPath $folder -Filter 'Unattended-*')) { throw 'Expected prepared, offline, powered-off VM without snapshots or setup files' }
        if ($PSCmdlet.ShouldProcess($Name,'Take clean snapshot after Prepare and shutdown')) { Invoke-LabVBox snapshot $Name take $baseline }
    }
    Restore {
        if (!$off -or !$NoActiveDevice) { throw 'Power off and confirm there is no active device before reverting' }
        if ($PSCmdlet.ShouldProcess($Name,'Discard guest changes since clean snapshot')) { Invoke-LabVBox snapshot $Name restore $baseline }
    }
    Connect {
        if (!$offline -or $info -notcontains "CurrentSnapshotName=""$baseline""") { throw 'Expected clean offline baseline' }
        if (!$PSCmdlet.ShouldProcess($Name,'Enable guest NAT after clean checks')) { return }
        $effective = @(Select-String -LiteralPath (Join-Path $folder 'Logs\VBox.log') -Pattern 'LocalhostReachable\s+<integer>')
        if (!$effective -or $effective[-1].Line -notmatch '0x0+ \(0\)' -or !((Invoke-LabVBox showvminfo $Name) -match 'LocalhostReachable: 0')) {
            throw 'Host access possible. Shut down and use Boot to reapply isolation.'
        }
        Invoke-LabGuest ($checkClean + [Environment]::NewLine + @'
$r = Get-NetFirewallRule -Name L4DeskLabBlockPrivate
if ($r.Action -ne 'Block' -or $r.Direction -ne 'Outbound' -or $r.Enabled -ne 'True') { throw 'Network guard missing' }
'@)
        if (!((Invoke-LabVBox showvminfo $Name) -match 'LocalhostReachable: 0')) {
            throw 'Refusing NAT access to host'
        }
        Invoke-LabVBox controlvm $Name setlinkstate1 on
    }
    Dns {
        if ($PSCmdlet.ShouldProcess($Name,'Set guest DNS to the VirtualBox NAT resolver')) {
            Invoke-LabGuest -Elevated -Body $dns
        }
    }
    Inspect { Invoke-LabGuest $checkInstaller }
    TrustRoot {
        if (!$PSCmdlet.ShouldProcess($Name,'Trust pinned public CA only in the verified guest')) { return }
        Invoke-LabGuest -Elevated -Body ($checkInstaller + [Environment]::NewLine + @'
if ($signature.Status -ne 'NotTrusted' -and !($signature.Status -eq 'UnknownError' -and $signature.StatusMessage -eq 'A certificate chain could not be built to a trusted root authority')) { throw 'Only an untrusted chain warrants this step' }
$expected = '47614A31BA32CDA8E389ADE576DB2878C4A7CB8E09AC4F4D1E8774D629AA9D25'
if ((Get-FileHash -LiteralPath $ca).Hash -ne $expected) { throw 'Unexpected root file' }
$root = New-Object Security.Cryptography.X509Certificates.X509Certificate2($ca)
if ($root.GetCertHashString([Security.Cryptography.HashAlgorithmName]::SHA256) -ne $expected -or $root.Subject -ne $leaf.Issuer -or $root.Subject -ne $root.Issuer) { throw 'Issuer mismatch' }
$chain = New-Object Security.Cryptography.X509Certificates.X509Chain
$null = $chain.ChainPolicy.ExtraStore.Add($root)
$null = $chain.Build($leaf)
if ($chain.ChainElements.Count -ne 2 -or $chain.ChainElements[1].Certificate.Thumbprint -ne $root.Thumbprint -or $chain.ChainStatus.Status -notcontains 'UntrustedRoot') { throw 'Wrong chain' }
if ($chain.ChainStatus | Where-Object { $_.Status -notin 'UntrustedRoot','RevocationStatusUnknown','OfflineRevocation' }) { throw 'Unexpected chain failure' }
$store = New-Object Security.Cryptography.X509Certificates.X509Store('Root','LocalMachine')
$store.Open('ReadWrite')
try {
    if ($store.Certificates.Contains($root)) { throw 'Root is already present' }
    $store.Add($root)
    try {
        if ((Get-AuthenticodeSignature -LiteralPath $setup).Status -ne 'Valid') { throw 'Setup still untrusted' }
    } catch { $store.Remove($root); throw }
} finally { $store.Close() }
Write-Output 'Verified installer signature after guest-only trust change'
'@)
    }
    Result {
        Invoke-LabGuest @'
$s = Get-Content -LiteralPath "$env:ProgramData\Leo4\Tools\state\state.json" -Raw | ConvertFrom-Json
if ($s.status -ne 'active' -or $s.last_cert_state -ne 'valid') { throw 'Agent or certificate not ready' }
if ($s.thumbprint -notmatch '^[A-F0-9]{40}$') { throw 'Missing certificate thumbprint' }
$client = Get-Item -LiteralPath ("Cert:\LocalMachine\My\" + $s.thumbprint)
if (!$client.HasPrivateKey -or $client.GetNameInfo('SimpleName',$false) -ne $s.sn -or $client.NotBefore -gt (Get-Date) -or $client.NotAfter -le (Get-Date)) { throw 'Unexpected client certificate' }
$services = @(Get-Service -Name L4Superv,L4Con,mosquitto,Leo4Proxy)
if ($services.Count -ne 4 -or ($services | Where-Object Status -ne 'Running')) { throw 'Check agent services' }
if (!(Get-Process l4desk | Where-Object SessionId -gt 0)) { throw 'No interactive desktop agent' }
Write-Output ("Machine certificate matches local state, serial " + $client.SerialNumber)
Write-Output ("Four services running, desktop agent present, state version " + $s.installed_version)
'@
    }
}
