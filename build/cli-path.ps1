# Adds or removes the genstudio launcher folder on the Windows PATH.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File cli-path.ps1 add|remove user|machine "<bin dir>"
#
# Run by the NSIS installer (build/installer.nsh): install adds, a real
# uninstall removes (an update leaves it alone). Shipped as
# <install>\resources\cli-path.ps1, outside bin\ so it is not on PATH itself.
#
# WHY POWERSHELL AND NOT NSIS
# ---------------------------
# The NSIS that electron-builder ships caps strings at NSIS_MAX_STRLEN (1024 in
# the standard build), and the classic NSIS "append to PATH" reads the value
# into such a string and writes it back: a longer PATH comes back TRUNCATED,
# silently deleting the user's other entries. Here the value goes through the
# registry API with no length limit, keeps its type (REG_EXPAND_SZ stays
# expandable) and is read with DoNotExpandEnvironmentNames, so entries such as
# %USERPROFILE%\bin are written back exactly as they were.
#
# Only our own entry is ever touched: every other entry, including empty ones,
# keeps its text and its position. Exit code 0 = done or nothing to do.
param(
  [Parameter(Mandatory = $true)][ValidateSet('add', 'remove')][string]$Action,
  [Parameter(Mandatory = $true)][ValidateSet('user', 'machine')][string]$Scope,
  [Parameter(Mandatory = $true)][string]$BinDir,
  # Test hooks: a scratch HKCU key instead of Environment, and no broadcast.
  [string]$UserKey = 'Environment',
  [switch]$NoBroadcast
)
$ErrorActionPreference = 'Stop'

$bin = $BinDir.Trim().TrimEnd('\')
if (-not $bin) { throw 'BinDir is empty' }

if ($Scope -eq 'machine') {
  $key = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey(
    'SYSTEM\CurrentControlSet\Control\Session Manager\Environment', $true)
} else {
  $key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey($UserKey)
}
if (-not $key) { throw "Cannot open the $Scope environment key for writing" }

$changed = $false
try {
  $exists = $key.GetValueNames() -contains 'Path'
  $current = ''
  $kind = [Microsoft.Win32.RegistryValueKind]::ExpandString
  if ($exists) {
    $current = [string]$key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
    $kind = $key.GetValueKind('Path')
  }

  $entries = [System.Collections.Generic.List[string]]::new()
  if ($current -ne '') { foreach ($entry in $current.Split(';')) { $entries.Add($entry) } }
  $isOurs = { param($entry) $entry.Trim().TrimEnd('\') -ieq $bin }
  $present = @($entries | Where-Object { & $isOurs $_ }).Count -gt 0

  if ($Action -eq 'add' -and -not $present) {
    # 'a;b;' + bin must give 'a;b;bin', not 'a;b;;bin'.
    if ($entries.Count -gt 0 -and $entries[$entries.Count - 1] -eq '') { $entries.RemoveAt($entries.Count - 1) }
    $entries.Add($bin)
    $changed = $true
  } elseif ($Action -eq 'remove' -and $present) {
    $entries = [System.Collections.Generic.List[string]]@($entries | Where-Object { -not (& $isOurs $_) })
    $changed = $true
  }

  if ($changed) {
    $value = [string]::Join(';', $entries)
    if ($value -eq '') { $key.DeleteValue('Path') } else { $key.SetValue('Path', $value, $kind) }
  }
} finally {
  $key.Close()
}

# Running programs cache their environment. WM_SETTINGCHANGE("Environment")
# tells Explorer to reload it, so a terminal opened from now on sees the change.
if ($changed -and -not $NoBroadcast) {
  Add-Type -Namespace GenStudio -Name Native -MemberDefinition @'
[DllImport("user32.dll", CharSet = CharSet.Unicode)]
public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint msg, UIntPtr wParam, string lParam, uint flags, uint timeout, out UIntPtr result);
'@
  $result = [UIntPtr]::Zero
  # HWND_BROADCAST, WM_SETTINGCHANGE, SMTO_ABORTIFHUNG, 5 s
  [void][GenStudio.Native]::SendMessageTimeout([IntPtr]0xffff, 0x1A, [UIntPtr]::Zero, 'Environment', 2, 5000, [ref]$result)
}
exit 0
