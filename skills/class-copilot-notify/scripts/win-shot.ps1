param(
  [Parameter(Mandatory = $true)][string]$Out,
  [int]$MaxWidth = 1100,
  [switch]$Full,
  [switch]$Activate
)

# Class Copilot - WeChat window capture helper (Windows)
# Pure .NET (WinForms + UI Automation): no P/Invoke, no C# compilation, to keep security software from flagging it.
# Captures only the WeChat window region, downsamples so that width <= MaxWidth, saves PNG.
# Keep saving through ImageFormat::Png; custom codec/encoder parameter objects trip Defender AMSI here.
#
# Output (first token on stdout):
#   OK <path> <width>x<height>        image cropped to the WeChat window (safe to inspect)
#   OK_FULL <path> <width>x<height>   whole virtual screen (only with -Full, or when the window rect cannot be read)
#   WINDOW_NOT_FOUND                  no WeChat process is running
#   WINDOW_HIDDEN                     WeChat is minimized / in the tray; restore its main window and run again
# Exit codes: 0 ok, 2 not found, 3 hidden, 1 unexpected error.

$ErrorActionPreference = 'Stop'

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$vs = [System.Windows.Forms.SystemInformation]::VirtualScreen

function Get-WeChatWindowRect($proc) {
  $info = @{ Rect = $null; Hidden = $false; El = $null }
  try {
    Add-Type -AssemblyName UIAutomationClient -ErrorAction Stop | Out-Null
    Add-Type -AssemblyName UIAutomationTypes -ErrorAction Stop | Out-Null
  } catch { return $info }

  $el = $null
  try { $el = [System.Windows.Automation.AutomationElement]::FromHandle($proc.MainWindowHandle) } catch { $el = $null }
  if (-not $el) { $info.Hidden = $true; return $info }
  $info.El = $el

  try {
    $b = $el.Current.BoundingRectangle
    if ([double]::IsInfinity($b.Width) -or [double]::IsInfinity($b.Height)) { $info.Hidden = $true; return $info }
    $l = [int]$b.Left; $t = [int]$b.Top; $w = [int]$b.Width; $h = [int]$b.Height
    # Minimized or tray windows report a tiny or far off-screen rectangle (typically -32000,-32000).
    if ($w -lt 100 -or $h -lt 100 -or
        $l -lt ($vs.Left - 50) -or $t -lt ($vs.Top - 50) -or
        $l -ge ($vs.Left + $vs.Width) -or $t -ge ($vs.Top + $vs.Height)) {
      $info.Hidden = $true
      return $info
    }
    $left = [Math]::Max($l, $vs.Left)
    $top = [Math]::Max($t, $vs.Top)
    $right = [Math]::Min($l + $w, $vs.Left + $vs.Width)
    $bottom = [Math]::Min($t + $h, $vs.Top + $vs.Height)
    if (($right - $left) -ge 100 -and ($bottom - $top) -ge 100) {
      $info.Rect = New-Object System.Drawing.Rectangle($left, $top, ($right - $left), ($bottom - $top))
    } else {
      $info.Hidden = $true
    }
  } catch {
    $info.Hidden = $true
  }
  return $info
}

function Restore-WeChatWindow($el) {
  if (-not $el) { return $false }
  try {
    $wp = $el.GetCurrentPattern([System.Windows.Automation.WindowPattern]::Pattern)
    if ($wp -and $wp.Current.CanSetVisualState) {
      $wp.SetWindowVisualState([System.Windows.Automation.WindowVisualState]::Normal)
      Start-Sleep -Milliseconds 600
      return $true
    }
  } catch {}
  return $false
}

$rect = $null
$mode = 'full'

if (-not $Full) {
  $procs = @(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -eq 'Weixin' -or $_.ProcessName -eq 'WeChat' })
  if (-not $procs.Count) { Write-Output 'WINDOW_NOT_FOUND'; exit 2 }
  $proc = $procs | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
  if (-not $proc) { Write-Output 'WINDOW_HIDDEN'; exit 3 }

  if ($Activate) {
    try {
      $ws = New-Object -ComObject WScript.Shell
      [void]$ws.AppActivate($proc.Id)
      Start-Sleep -Milliseconds 400
    } catch {}
  }

  $info = Get-WeChatWindowRect $proc
  if ($info.Hidden -and $Activate -and $info.El) {
    if (Restore-WeChatWindow $info.El) {
      Start-Sleep -Milliseconds 300
      $info = Get-WeChatWindowRect $proc
    }
  }

  if ($info.Rect) {
    $rect = $info.Rect
    $mode = 'window'
  } elseif ($info.Hidden) {
    Write-Output 'WINDOW_HIDDEN'
    exit 3
  }
  # Neither a rect nor a hidden verdict: UI Automation is unavailable, fall through to a full-screen shot.
}

# Full-screen capture (explicit -Full, or fallback when the window rectangle cannot be read)
if (-not $rect) {
  $rect = New-Object System.Drawing.Rectangle($vs.Left, $vs.Top, $vs.Width, $vs.Height)
  $mode = 'full'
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
if ($dir -and -not (Test-Path -LiteralPath $dir)) {
  New-Item -ItemType Directory -Force -Path $dir | Out-Null
}

$final.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)
$final.Dispose()

$tag = 'OK'
if ($mode -ne 'window') { $tag = 'OK_FULL' }
Write-Output ("{0} {1} {2}x{3}" -f $tag, $Out, $outW, $outH)
