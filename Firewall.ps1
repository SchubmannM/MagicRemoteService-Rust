# Manual, optional firewall configuration. No changes without an explicit action.
[CmdletBinding(SupportsShouldProcess=$true)]
param(
    [Parameter(Mandatory)][ValidateSet("Allow","Remove")][string]$Action,
    [IPAddress]$PcAddress,
    [IPAddress]$TvAddress,
    [string]$Receiver = (Join-Path $PSScriptRoot 'target\release\MagicRemoteService.exe')
)
$ErrorActionPreference = 'Stop'
$name = "CouchRemote-Private-41230"
if ($Action -eq "Remove") {
    if ($PSCmdlet.ShouldProcess($name,"Remove the Couch Remote firewall rule")) {
        Remove-NetFirewallRule -Name $name
    }
    return
}
foreach ($ip in @($PcAddress,$TvAddress)) {
    if (!$ip -or $ip.AddressFamily -ne 'InterNetwork' -or
        $ip.IPAddressToString -notmatch '^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.)') {
        throw 'Two private IPv4 addresses are required.'
    }
}
if ($PcAddress.Equals($TvAddress)) { throw 'PC and TV addresses must differ.' }
$exe = Get-Item -LiteralPath $Receiver
if ($exe.Name -ne 'MagicRemoteService.exe' -or $exe.PSIsContainer) { throw 'Select the built receiver.' }
if ($PSCmdlet.ShouldProcess($exe.FullName,"Allow only $TvAddress to $PcAddress on Private TCP 41230")) {
    if (Get-NetFirewallRule -Name $name -ErrorAction SilentlyContinue) {
        throw 'A rule already exists. Review it and remove it explicitly before replacing it.'
    }
    New-NetFirewallRule -Name $name -DisplayName "Couch Remote (paired TV)" -Profile Private -Direction Inbound `
        -Action Allow -Protocol TCP -LocalPort 41230 -RemoteAddress $TvAddress.IPAddressToString `
        -LocalAddress $PcAddress.IPAddressToString -Program $exe.FullName -EdgeTraversalPolicy Block
}
