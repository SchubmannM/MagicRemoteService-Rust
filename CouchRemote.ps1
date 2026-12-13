# Optional user interface. Only the two explicit buttons can package or start a receiver.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationFramework
$exe = Join-Path $PSScriptRoot 'target\release\MagicRemoteService.exe'
$folder = Join-Path $env:LOCALAPPDATA 'CouchRemote'
$window = [Windows.Markup.XamlReader]::Parse(@"
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        Title="Couch Remote" Width="570" Height="525" MinWidth="530" MinHeight="480"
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
            <StackPanel Orientation="Horizontal" Margin="0,18,0,10">
                <Button Name="Run" Content="Start locked" Margin="0,0,10,0"/>
                <Button Name="Files" Content="Open local files" Background="#CEDDEE"/>
            </StackPanel>
            <TextBlock Name="Status" TextWrapping="Wrap" Foreground="#B2ECDD"/>
            <TextBlock Text="Ctrl+Alt+F9 allows one session. Ctrl+Alt+F10 stops it. Press Back on the LG remote for controls."
                       Foreground="#B4C7DC" Margin="0,12,0,0" TextWrapping="Wrap"/>
        </StackPanel>
    </ScrollViewer>
</Window>
"@)
$status = $window.FindName('Status')
function Update-CouchRemoteButtons {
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
