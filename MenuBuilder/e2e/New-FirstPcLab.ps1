# Windows 11 Enterprise LTSC 2024 Evaluation, en-US, 26100.1742, Oracle VirtualBox 7.2.
#Requires -Version 7.2
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Lab,
    [ValidatePattern('^[a-zA-Z0-9-]+$')][string]$Name = 'L4Desk-W11-Eval',
    [ValidateRange(4096,8192)][int]$Memory = 4096
)
$ErrorActionPreference = 'Stop'
$VBox = Join-Path $env:ProgramFiles 'Oracle\VirtualBox\VBoxManage.exe'
$iso = Join-Path $Lab 'media\Win11-Enterprise-LTSC-Eval-x64-en-us.iso'
$base = Join-Path $Lab 'machines'
$folder = Join-Path $base $Name
$credential = Join-Path $env:LOCALAPPDATA "Platerra\RegistrationTests\$Name.xml"
function Invoke-LabVBox {
    & $VBox @args
    if ($LASTEXITCODE) { throw "VBoxManage $($args[0]) failed ($LASTEXITCODE)" }
}
if (Test-Path -LiteralPath $folder) { throw 'Existing VM directory. Do not overwrite.' }
if (Test-Path -LiteralPath $credential) { throw 'Guest credential already exists.' }
if ((Get-FileHash -LiteralPath $iso).Hash -ne '67CEC5865EAA037A72DDC633A717A10A2BED50778862267223DDB9C60EF5DA68') {
    throw 'Unexpected installation media'
}
if ((Invoke-LabVBox list vms) -match ('^"' + $Name + '"')) { throw 'VM already registered.' }
$null = New-Item -ItemType Directory -Force -Path $base,(Split-Path $credential)
Invoke-LabVBox createvm --name $Name --ostype Windows11_64 --basefolder $base --register --platform-architecture x86
# Unattended media include a temporary guest password. Restrict the entire VM directory.
$acl = Get-Acl -LiteralPath $folder
$acl.SetAccessRuleProtection($true,$false)
foreach ($sid in @([Security.Principal.WindowsIdentity]::GetCurrent().User.Value,'S-1-5-18','S-1-5-32-544')) {
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
        [Security.Principal.SecurityIdentifier]::new($sid),'FullControl','ContainerInherit,ObjectInherit','None','Allow'))
}
Set-Acl -LiteralPath $folder -AclObject $acl
# Two vCPUs can stall at DXE_AP on Windows hosts with the Microsoft hypervisor.
Invoke-LabVBox modifyvm $Name --memory $Memory --cpus 3 --vram 128 --graphicscontroller vboxsvga --ioapic on --firmware efi --tpm-type 2.0 --nic1 nat --nic-type1 82540EM --nat-localhostreachable1 off --cable-connected1 off --clipboard-mode disabled --drag-and-drop disabled --audio-enabled off --boot1 dvd --boot2 disk --boot3 none --boot4 none
Invoke-LabVBox modifynvram $Name inituefivarstore
Invoke-LabVBox modifynvram $Name enrollmssignatures
Invoke-LabVBox modifynvram $Name enrollorclpk
Invoke-LabVBox modifynvram $Name secureboot --enable
$disk = Join-Path $folder "$Name.vdi"
Invoke-LabVBox createmedium disk --filename $disk --size 81920 --format VDI --variant Standard
Invoke-LabVBox storagectl $Name --name SATA --add sata --controller IntelAhci --portcount 5 --bootable on
Invoke-LabVBox storageattach $Name --storagectl SATA --port 0 --device 0 --type hdd --medium $disk
Invoke-LabVBox storageattach $Name --storagectl SATA --port 1 --device 0 --type dvddrive --medium emptydrive
$template = Join-Path $folder 'win11-template.xml'
$xml = Get-Content -Raw (Join-Path (Split-Path $VBox) 'UnattendedTemplates\win_nt6_unattended.xml')
$xml = $xml -replace '(?s)<RunAsynchronous>.*?</RunAsynchronous>', ''
$xml = $xml.Replace('<NetworkLocation>Home</NetworkLocation>','<NetworkLocation>Other</NetworkLocation>')
if ($xml -match 'LabConfig') { throw 'Unexpected Windows template' }
Set-Content -LiteralPath $template -Value $xml -Encoding utf8NoBOM
$pw = [Convert]::ToBase64String([Security.Cryptography.RandomNumberGenerator]::GetBytes(24)) + '9a!'
[pscredential]::new('LabOwner',(ConvertTo-SecureString $pw -AsPlainText -Force)) | Export-Clixml -LiteralPath $credential -NoClobber
$pw | & $VBox unattended install $Name "--iso=$iso" --user=LabOwner --user-password-file=stdin --hostname=firstpc.example.test --image-index=1 --locale=en_US --language=en-US --time-zone=Europe/Moscow --install-additions --no-install-txs "--script-template=$template" --post-install-command="shutdown.exe /s /t 20" | Out-Null
if ($LASTEXITCODE) { throw 'Cannot prepare Windows setup' }
# Unattended mode may reset NAT options while attaching the installer.
Invoke-LabVBox setextradata $Name 'VBoxInternal/Devices/e1000/0/LUN#0/Config/LocalhostReachable' 0
Invoke-LabVBox setextradata $Name 'VBoxInternal/Devices/e1000/0/LUN#0/Config/DNSProxy' 1
Invoke-LabVBox modifyvm $Name --nat-localhostreachable1 off --cable-connected1 off
Write-Output 'Installation media prepared. Start the new VM and wait for guest shutdown.'
