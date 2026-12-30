[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidatePattern('^[a-zA-Z0-9._-]+@[a-zA-Z0-9.-]+$')][string]$Target,
    [Parameter(Mandatory)][string]$Identity,
    [datetime]$Day = [datetime]::UtcNow.Date
)
$ErrorActionPreference = 'Stop'
$date = $Day.ToString('dd/MMM/yyyy', [Globalization.CultureInfo]::InvariantCulture)
# Only aggregates leave the server. Query strings, user agents, IPs and referrers stay there.
$command = @'
sudo -n docker exec nginx-default awk -v day=DAY_VALUE '
index($4,"[" day ":")==1 && $5=="+0000]" {
    h=substr($4,14,2)
    if ($6=="\"GET" && $7=="/registration-view.txt" && $9==200) views[h]++
    if ($6=="\"POST" && $9==200) {
        if ($7=="/api/auth/register") forms[h]++
        if ($7=="/api/auth/register/resend") resends[h]++
        if ($7=="/api/auth/register/confirm" || $7=="/api/auth/confirm-email") confirms[h]++
    }
    rows++
}
END {
    if (!rows) { print "No log coverage for " day; exit 1 }
    print "UTC,views,register_200,resend_200,confirm_200"
    for (i=0;i<24;i++) {
        h=sprintf("%02d",i)
        if (views[h]+forms[h]+resends[h]+confirms[h])
            printf "%s,%d,%d,%d,%d\n",h,views[h],forms[h],resends[h],confirms[h]
        v+=views[h]; f+=forms[h]; r+=resends[h]; c+=confirms[h]
    }
    printf "total,%d,%d,%d,%d\n",v,f,r,c
}' /var/log/nginx/access.log
'@
$command = $command.Replace('DAY_VALUE',$date).Replace([string][char]13,'')
ssh -n -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=10 -i $Identity $Target $command
if ($LASTEXITCODE) { throw 'Registration report unavailable.' }
