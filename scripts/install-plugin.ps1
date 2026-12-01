param(
    [string]$PluginsDir = "$env:LOCALAPPDATA\Roblox\Plugins"
)

# Builds the plugin from plugin/src, backs up the installed copy, removes it,
# and installs the new build into Roblox Studio's local plugins folder.

$ErrorActionPreference = 'Stop'
$taskRoot = Split-Path -Parent $PSScriptRoot
$taskName = 'SutzStudioSyncerPlugin'
$taskBuilt = Join-Path $taskRoot "dist\$taskName.rbxmx"

if (-not (Test-Path -LiteralPath $PluginsDir)) {
    throw "Roblox plugins folder not found: $PluginsDir"
}

# Find every installed copy: any .rbxmx whose top-level plugin Script is named
# SutzStudioSyncerPlugin, whatever the file is called. Other plugins are left alone.
$taskMarker = "<string name=`"Name`">$taskName</string>"
$taskInstalled = @(Get-ChildItem -LiteralPath $PluginsDir -File -Filter '*.rbxmx' | Where-Object {
    [IO.File]::ReadAllText($_.FullName).Contains($taskMarker)
})

if ($taskInstalled.Count -eq 0) {
    throw "No installed $taskName found in $PluginsDir. The build needs it as a template (Fusion library and assets). Install the plugin once by hand, then rerun."
}

$taskTemplate = $taskInstalled | Where-Object { $_.Name -eq "$taskName.rbxmx" } | Select-Object -First 1
if ($null -eq $taskTemplate) { $taskTemplate = $taskInstalled[0] }

if (Get-Process -Name 'RobloxStudioBeta' -ErrorAction SilentlyContinue) {
    Write-Warning 'Roblox Studio is running. The new plugin loads after you restart Studio.'
}

# 1. Build. If this fails, nothing installed has been touched yet.
& (Join-Path $PSScriptRoot 'build-plugin.ps1') -TemplatePath $taskTemplate.FullName

# 2. Back up every installed copy.
$taskBackupDir = Join-Path $taskRoot ("dist\plugin-backups\" + (Get-Date -Format 'yyyyMMdd-HHmmss'))
[IO.Directory]::CreateDirectory($taskBackupDir) | Out-Null
foreach ($taskFile in $taskInstalled) {
    Copy-Item -LiteralPath $taskFile.FullName -Destination $taskBackupDir
}

# 3. Remove the old copies and install the new build.
foreach ($taskFile in $taskInstalled) {
    Remove-Item -LiteralPath $taskFile.FullName
    Write-Output "Removed old plugin: $($taskFile.FullName)"
}
$taskTarget = Join-Path $PluginsDir "$taskName.rbxmx"
Copy-Item -LiteralPath $taskBuilt -Destination $taskTarget
Write-Output "Installed new plugin: $taskTarget"
Write-Output "Backup of the old plugin: $taskBackupDir"
Write-Output 'Restart Roblox Studio to load it.'
