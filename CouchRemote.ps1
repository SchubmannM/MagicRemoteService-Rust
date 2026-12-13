# Startup registration and launch require an explicit button press.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationFramework
$exe = Join-Path $PSScriptRoot 'target\release\MagicRemoteService.exe'
$folder = Join-Path $env:LOCALAPPDATA 'CouchRemote'
$window = [Windows.Markup.XamlReader]::Parse(@"
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        Title="Couch Remote" Width="570" Height="715" MinWidth="530" MinHeight="480"
        WindowStartupLocation="CenterScreen" Background="#111A27" Foreground="#F6FAFF"
        FontFamily="Segoe UI" FontSize="14">
    <Window.Resources>
        <Style TargetType="Button">
            <Setter Property="Padding" Value="14,8"/>
            <Setter Property="Background" Value="#B2ECDD"/>
            <Setter Property="BorderThickness" Value="0"/>
            <Setter Property="Foreground" Value="#142A2C"/>
            <Setter Property="FontWeight" Value="SemiBold"/>
        </Style>
        <Style TargetType="TextBox">
            <Setter Property="Padding" Value="6,5"/>
            <Setter Property="Margin" Value="0,6,12,0"/>
        </Style>
    </Window.Resources>
    <ScrollViewer VerticalScrollBarVisibility="Auto">
        <StackPanel Margin="28">
            <TextBlock Text="Couch Remote" FontSize="30" FontWeight="SemiBold"/>
            <TextBlock Text="One Windows account  /  One TV  /  One HDMI input" Foreground="#B4C7DC" Margin="0,3,0,20"/>
            <Border Background="#1E2C3E" Padding="16" CornerRadius="8">
                <StackPanel>
                    <TextBlock Text="Offline pairing" FontSize="17" FontWeight="SemiBold"/>
                    <UniformGrid Rows="1" Margin="0,14,0,14">
                        <StackPanel><TextBlock Text="PC IPv4"/><TextBox Name="PC" MaxLength="15"/></StackPanel>
                        <StackPanel><TextBlock Text="TV IPv4"/><TextBox Name="TV" MaxLength="15"/></StackPanel>
                        <StackPanel><TextBlock Text="PC input"/><ComboBox Name="HDMI" Padding="6,5" Margin="0,6,0,0">
                            <ComboBoxItem>HDMI 1</ComboBoxItem><ComboBoxItem>HDMI 2</ComboBoxItem>
                            <ComboBoxItem>HDMI 3</ComboBoxItem><ComboBoxItem>HDMI 4</ComboBoxItem>
                        </ComboBox></StackPanel>
                    </UniformGrid>
                    <Button Name="Package" Content="Create private TV package" HorizontalAlignment="Left"/>
                    <TextBlock Text="The package contains a private key. Keep it local. Deployment is manual."
                               TextWrapping="Wrap" Foreground="#C0CFE3" Margin="0,10,0,0"/>
                </StackPanel>
            </Border>
            <TextBlock Text="Automatic HDMI control" FontSize="17" FontWeight="SemiBold" Margin="0,16,0,4"/>
            <TextBlock Text="The paired TV can control your unlocked PC without asking. Enable automatic HDMI on the TV once. Ctrl+Alt+F10 stops the current receiver."
                       Foreground="#B4C7DC" TextWrapping="Wrap"/>
            <StackPanel Orientation="Horizontal" Margin="0,10,0,4">
                <Button Name="Enable" Content="Enable at sign-in" Margin="0,0,8,0"/>
                <Button Name="Disable" Content="Remove from startup" Background="#CEDDEE"/>
            </StackPanel>
            <TextBlock Name="StartupState" Foreground="#B4C7DC" TextWrapping="Wrap"/>
            <StackPanel Orientation="Horizontal" Margin="0,18,0,10">
                <Button Name="Auto" Content="Start automatic" Margin="0,0,10,0"/>
                <Button Name="Run" Content="Start manual" Margin="0,0,10,0"/>
                <Button Name="Files" Content="Open local files" Background="#CEDDEE"/>
            </StackPanel>
            <TextBlock Name="Status" TextWrapping="Wrap" Foreground="#B2ECDD"/>
            <TextBlock Text="Manual mode only uses Ctrl+Alt+F9. Ctrl+Alt+F10 stops it. Press Back on the LG remote for controls."
                       Foreground="#B4C7DC" Margin="0,12,0,0" TextWrapping="Wrap"/>
        </StackPanel>
    </ScrollViewer>
</Window>
"@)
$status = $window.FindName('Status')
$startup = Join-Path ([Environment]::GetFolderPath('Startup')) 'Couch Remote HDMI.lnk'
function Update-CouchRemoteButtons {
    $paired = (Test-Path -LiteralPath (Join-Path $folder 'pair.dpapi')) -and (Test-Path -LiteralPath $exe)
    $present = Test-Path -LiteralPath $startup
    $window.FindName('Enable').IsEnabled = $paired -and !$present
    $window.FindName('Disable').IsEnabled = $present
    $window.FindName('Auto').IsEnabled = $paired
    $window.FindName('StartupState').Text = if ($present) { 'Sign-in shortcut present' } else { 'Sign-in shortcut absent' }
    $window.FindName('Run').IsEnabled = Test-Path -LiteralPath (Join-Path $folder 'pair.dpapi')
    $window.FindName('Files').IsEnabled = Test-Path -LiteralPath $folder
}
Update-CouchRemoteButtons
$status.Text = 'No receiver has been started by this window.'
$window.FindName('Package').Add_Click({
    try {
        $pc = $window.FindName('PC').Text.Trim()
        $tv = $window.FindName('TV').Text.Trim()
        $hdmi = $window.FindName('HDMI').SelectedIndex + 1
        if (!$hdmi -or $pc -notmatch '^[0-9.]+$' -or $tv -notmatch '^[0-9.]+$') {
            throw 'Enter both IPv4 addresses and select the HDMI input.'
        }
        if (Test-Path -LiteralPath (Join-Path $folder 'pair.dpapi')) {
            if ([Windows.MessageBox]::Show('Replace your pairing? The previous TV package will stop working.',
                    'Replace pairing','YesNo','Warning','No') -ne 'Yes') { return }
        }
        $result = & $exe package $pc $tv $hdmi 2>&1
        if ($LASTEXITCODE -ne 0) { throw ($result -join ' ') }
        $status.Text = "Created $folder\CouchRemote.ipk"
        Update-CouchRemoteButtons
    } catch { $status.Text = $_.Exception.Message }
})
$window.FindName('Enable').Add_Click({
    try {
        if ([Windows.MessageBox]::Show('Allow the paired TV to control your unlocked desktop at every sign-in without PC approval? This creates a Startup shortcut for your account. Choose Start automatic for this sign-in.',
                'Enable automatic HDMI','YesNo','Warning','No') -ne 'Yes') { return }
        if (Test-Path -LiteralPath $startup) { throw 'A shortcut already exists at that location.' }
        $link = (New-Object -ComObject WScript.Shell).CreateShortcut($startup)
        $link.TargetPath = $exe
        $link.WorkingDirectory = Split-Path -Parent $exe
        $link.Arguments = 'run-auto'
        $link.WindowStyle = 7
        $link.Description = 'Couch Remote HDMI receiver'
        $link.Save()
        Update-CouchRemoteButtons
        $status.Text = 'Enabled for future sign-ins. Select Start automatic to run now.'
    } catch { $status.Text = $_.Exception.Message }
})
$window.FindName('Disable').Add_Click({
    try {
        $link = (New-Object -ComObject WScript.Shell).CreateShortcut($startup)
        if ($link.Arguments -ne 'run-auto' -or $link.Description -ne 'Couch Remote HDMI receiver' -or
                (Split-Path -Leaf $link.TargetPath) -ne 'MagicRemoteService.exe') {
            throw 'Unexpected shortcut. Left unchanged.'
        }
        Remove-Item -LiteralPath $startup -ErrorAction Stop
        Update-CouchRemoteButtons
        $status.Text = 'Sign-in shortcut removed. Ctrl+Alt+F10 stops any current receiver.'
    } catch { $status.Text = $_.Exception.Message }
})
$window.FindName('Auto').Add_Click({
    try {
        Start-Process -FilePath $exe -ArgumentList 'run-auto' -WindowStyle Minimized
        $status.Text = 'Automatic start requested. Ctrl+Alt+F10 stops this receiver.'
    } catch { $status.Text = $_.Exception.Message }
})
$window.FindName('Run').Add_Click({
    try {
        Start-Process -FilePath $exe -ArgumentList 'run' -WindowStyle Normal
        $status.Text = 'Start locked. Arm on the PC, then open Couch Remote on the TV within 60 seconds.'
    } catch { $status.Text = $_.Exception.Message }
})
$window.FindName('Files').Add_Click({ Invoke-Item -LiteralPath $folder })
if (!(Test-Path -LiteralPath $exe)) {
    $window.FindName('Run').IsEnabled = $false
    $window.FindName('Package').IsEnabled = $false
    $status.Text = 'Build the release executable first. See README.md.'
}
$null = $window.ShowDialog()
