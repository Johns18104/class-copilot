param(
  [Parameter(Mandatory = $true)][string]$Out,
  [int]$MaxWidth = 1100,
  [int]$Quality = 72,
  [switch]$Full
)

# Class Copilot - WeChat screenshot helper (Windows)
# Captures only the WeChat window (cropped + downscaled to MaxWidth, JPEG) to save image tokens.
# Output: "OK <path> <width>x<height>" or "WINDOW_NOT_FOUND". Exit code 2 when window not found.
# Use -Full to capture the whole virtual screen instead (fallback only).

$ErrorActionPreference = 'Stop'

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class CcWin {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT r);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
}
"@

$proc = Get-Process -ErrorAction SilentlyContinue | Where-Object {
  ($_.ProcessName -eq 'Weixin' -or $_.ProcessName -eq 'WeChat') -and $_.MainWindowHandle -ne 0
} | Select-Object -First 1

$rect = $null
if ($Full) {
  $vs = [System.Windows.Forms.SystemInformation]::VirtualScreen
  $rect = New-Object System.Drawing.Rectangle($vs.Left, $vs.Top, $vs.Width, $vs.Height)
} else {
  if (-not $proc) { Write-Output 'WINDOW_NOT_FOUND'; exit 2 }
  $h = $proc.MainWindowHandle
  if ([CcWin]::IsIconic($h)) { [void][CcWin]::ShowWindow($h, 9) }
  try { $ws = New-Object -ComObject WScript.Shell; [void]$ws.AppActivate($proc.Id) } catch {}
  [void][CcWin]::SetForegroundWindow($h)
  Start-Sleep -Milliseconds 400
  $r = [CcWin+RECT]::new()
  if (-not [CcWin]::GetWindowRect($h, [ref]$r)) { Write-Output 'WINDOW_NOT_FOUND'; exit 2 }
  $vs = [System.Windows.Forms.SystemInformation]::VirtualScreen
  $left = [Math]::Max($r.Left, $vs.Left)
  $top = [Math]::Max($r.Top, $vs.Top)
  $right = [Math]::Min($r.Right, $vs.Right)
  $bottom = [Math]::Min($r.Bottom, $vs.Bottom)
  if (($right - $left) -lt 50 -or ($bottom - $top) -lt 50) { Write-Output 'WINDOW_NOT_FOUND'; exit 2 }
  $rect = New-Object System.Drawing.Rectangle($left, $top, ($right - $left), ($bottom - $top))
}

$bmp = New-Object System.Drawing.Bitmap($rect.Width, $rect.Height)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($rect.Left, $rect.Top, 0, 0, $bmp.Size)
$g.Dispose()

$outW = $rect.Width
$outH = $rect.Height
if ($outW -gt $MaxWidth) {
  $outH = [int][Math]::Round($rect.Height * ($MaxWidth / $rect.Width))
  $outW = $MaxWidth
}
$final = New-Object System.Drawing.Bitmap($outW, $outH)
$g2 = [System.Drawing.Graphics]::FromImage($final)
$g2.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
$g2.DrawImage($bmp, 0, 0, $outW, $outH)
$g2.Dispose()
$bmp.Dispose()

$dir = Split-Path -Parent $Out
if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }

$codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1
$ep = New-Object System.Drawing.Imaging.EncoderParameters(1)
$ep.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, [long]$Quality)
$final.Save($Out, $codec, $ep)
$final.Dispose()

Write-Output ("OK {0} {1}x{2}" -f $Out, $outW, $outH)
