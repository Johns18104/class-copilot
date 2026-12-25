param(
  [Parameter(Mandatory = $true)][string]$Out,
  [int]$MaxWidth = 1100,
  [int]$Quality = 72,
  [switch]$Full,
  [switch]$Activate
)

# Class Copilot - WeChat window capture helper (Windows)
# Pure .NET (WinForms + UI Automation): no P/Invoke, no C# compilation, to keep security software from flagging it.
# Captures only the WeChat window region, downsamples so that width <= MaxWidth, saves JPEG.
# Output: "OK <path> <width>x<height>" or "WINDOW_NOT_FOUND".

$ErrorActionPreference = 'Stop'

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$vs = [System.Windows.Forms.SystemInformation]::VirtualScreen
$rect = $null

if (-not $Full) {
  $proc = Get-Process -ErrorAction SilentlyContinue | Where-Object {
    ($_.ProcessName -eq 'Weixin' -or $_.ProcessName -eq 'WeChat') -and $_.MainWindowHandle -ne 0
  } | Select-Object -First 1
  if (-not $proc) { Write-Output 'WINDOW_NOT_FOUND'; exit 2 }

  if ($Activate) {
    try {
      $ws = New-Object -ComObject WScript.Shell
      [void]$ws.AppActivate($proc.Id)
      Start-Sleep -Milliseconds 400
    } catch {}
  }

  try {
    Add-Type -AssemblyName UIAutomationClient -ErrorAction Stop
    Add-Type -AssemblyName UIAutomationTypes -ErrorAction Stop
    $el = [System.Windows.Automation.AutomationElement]::FromHandle($proc.MainWindowHandle)
    if ($el) {
      $b = $el.Current.BoundingRectangle
      if (-not [double]::IsInfinity($b.Width) -and $b.Width -ge 50 -and $b.Height -ge 50) {
        $left = [Math]::Max([int]$b.Left, $vs.Left)
        $top = [Math]::Max([int]$b.Top, $vs.Top)
        $right = [Math]::Min([int]$b.Left + [int]$b.Width, $vs.Left + $vs.Width)
        $bottom = [Math]::Min([int]$b.Top + [int]$b.Height, $vs.Top + $vs.Height)
        if (($right - $left) -ge 50 -and ($bottom - $top) -ge 50) {
          $rect = New-Object System.Drawing.Rectangle($left, $top, ($right - $left), ($bottom - $top))
        }
      }
    }
  } catch {}
}

# Fallback: capture the whole virtual screen (still downscaled to MaxWidth)
if (-not $rect) {
  $rect = New-Object System.Drawing.Rectangle($vs.Left, $vs.Top, $vs.Width, $vs.Height)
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

$codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1
$ep = New-Object System.Drawing.Imaging.EncoderParameters(1)
$ep.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, [long]$Quality)
$final.Save($Out, $codec, $ep)
$final.Dispose()

Write-Output ("OK {0} {1}x{2}" -f $Out, $outW, $outH)
