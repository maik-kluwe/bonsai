# Helpers for record.ps1: a separate VS Code, smooth mouse, typing, and screen recording of the window with ffmpeg.
# Builds on ../screenshots/lib.ps1 (finding the window of the isolated instance, Get-Frame, Set-Frame, Click-At, ...).
. "$PSScriptRoot\..\screenshots\lib.ps1"

$script:profileDir = "$env:TEMP\bonsai-shots-vscode"   # the same isolated profile as the screenshots: nothing of your own VS Code is touched
$script:ffmpeg = if (Get-Command ffmpeg -ErrorAction SilentlyContinue) { 'ffmpeg' } else {
  (Get-ChildItem "$env:LOCALAPPDATA\Microsoft\WinGet\Packages\Gyan.FFmpeg*\ffmpeg-*\bin\ffmpeg.exe" -ErrorAction SilentlyContinue | Select-Object -First 1).FullName }
if (-not $script:ffmpeg) { throw 'ffmpeg not found (winget install Gyan.FFmpeg)' }

# Window size and zoom of the clips: a smaller window with zoom 1 (x1.2) keeps the text readable once the GIF is scaled to 800 px.
# Both sizes divide by 1.2 without remainder, otherwise VS Code leaves an unpainted strip at the edge.
$script:winX = 200; $script:winY = 100; $script:winW = 1320; $script:winH = 780

Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class Fg {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr h, uint flags);
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint from, uint to, bool attach);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, IntPtr pid);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  // Brings a window to the front even when another program has the focus: attach to the input queue of the foreground thread
  public static void Force(IntPtr h) {
    uint cur = GetCurrentThreadId();
    uint fg = GetWindowThreadProcessId(GetForegroundWindow(), IntPtr.Zero);
    if (fg != cur) AttachThreadInput(cur, fg, true);
    BringWindowToTop(h);
    keybd_event(0x12, 0, 0, UIntPtr.Zero); keybd_event(0x12, 0, 2, UIntPtr.Zero);
    SetForegroundWindow(h);
    if (fg != cur) AttachThreadInput(cur, fg, false);
  }
}
'@

# Safety: keys and mouse clicks go to whatever window is in front. Before EVERY key stroke and click the foreground window
# must belong to the isolated VS Code. If it does not, try to bring it forward; if that fails, stop (throw) without typing.
function Test-Focus {
  $h = [Fg]::GetAncestor([Fg]::GetForegroundWindow(), 2)   # GA_ROOT
  if ($h -eq $script:hwnd) { return $true }
  $fgPid = [uint32]0; [Win]::GetWindowThreadProcessId($h, [ref]$fgPid) | Out-Null
  $mine = @(Get-CimInstance Win32_Process -Filter "Name='Code.exe'" | Where-Object { $_.CommandLine -like '*bonsai-shots-vscode*' } | ForEach-Object { $_.ProcessId })
  return ($mine -contains $fgPid)
}
function Assert-Focus {
  for ($i = 0; $i -lt 4; $i++) {
    if (Test-Focus) { return }
    [Win]::ShowWindow($script:hwnd, 9) | Out-Null
    [Fg]::Force($script:hwnd)
    Start-Sleep -Milliseconds 400
  }
  if (-not (Test-Focus)) { throw 'The isolated VS Code is not in front and cannot be brought there: stopped before typing or clicking anything' }
}
function Send-Keys([string]$keys) { Assert-Focus; [Windows.Forms.SendKeys]::SendWait($keys) }
function Mouse-Down([switch]$Right) { Assert-Focus; [Win]::mouse_event($(if ($Right) { 0x08 } else { 0x02 }), 0, 0, 0, [UIntPtr]::Zero) }
function Mouse-Up([switch]$Right) { [Win]::mouse_event($(if ($Right) { 0x10 } else { 0x04 }), 0, 0, 0, [UIntPtr]::Zero) }

# Same as the one in screenshots/lib.ps1, with the focus check
function Run-Command([string]$text) {
  Assert-Focus
  Send-Keys '^+p'
  Start-Sleep -Milliseconds 600
  Send-Keys $text
  Start-Sleep -Milliseconds 700
  Send-Keys '{ENTER}'
  Start-Sleep -Seconds 2
}

function Stop-RecCode {
  Get-CimInstance Win32_Process -Filter "Name='Code.exe'" | Where-Object { $_.CommandLine -like '*bonsai-shots-vscode*' } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Seconds 2
}

# Fresh VS Code with an empty profile and the newest build/*.vsix, opened on $repo, window sized and Bonsai ready to open.
# -Fresh deletes the extension folder first (do this after packaging a new .vsix).
function Start-RecCode([string]$repo, [switch]$Fresh) {
  $root = Split-Path (Split-Path $PSScriptRoot)
  $vsix = Get-ChildItem "$root\build\*.vsix" | Sort-Object LastWriteTime | Select-Object -Last 1
  if (-not $vsix) { throw 'No build/*.vsix found, run npm run package first' }
  Stop-RecCode
  Remove-Item "$profileDir\data" -Recurse -Force -ErrorAction SilentlyContinue
  if ($Fresh) { Remove-Item "$profileDir\ext" -Recurse -Force -ErrorAction SilentlyContinue }
  New-Item -ItemType Directory -Force "$profileDir\data\User" | Out-Null
  @'
{
  "workbench.startupEditor": "none",
  "workbench.layoutControl.enabled": false,
  "workbench.secondarySideBar.defaultVisibility": "hidden",
  "security.workspace.trust.enabled": false,
  "update.mode": "none",
  "telemetry.telemetryLevel": "off",
  "window.commandCenter": false,
  "window.zoomLevel": 1,
  "workbench.tips.enabled": false,
  "chat.disableAIFeatures": true,
  "workbench.enableExperiments": false,
  "extensions.autoUpdate": false,
  "extensions.autoCheckUpdates": false,
  "git.autofetch": false,
  "git.openRepositoryInParentFolders": "never"
}
'@ | Set-Content "$profileDir\data\User\settings.json" -Encoding utf8
  if (-not (Test-Path "$profileDir\ext")) {
    $old = $ErrorActionPreference; $ErrorActionPreference = 'Continue'   # code prints deprecation warnings on stderr
    code --user-data-dir "$profileDir\data" --extensions-dir "$profileDir\ext" --install-extension $vsix.FullName 2>&1 | Out-Null
    $ErrorActionPreference = $old
  }
  Start-Process code -ArgumentList @('-n', '--user-data-dir', "$profileDir\data", '--extensions-dir', "$profileDir\ext", $repo) -WindowStyle Hidden
  Wait-Window
  Set-Frame $winX $winY $winW $winH
  Start-Sleep -Seconds 12   # the extension host and Git detection need time
  Assert-Focus              # the new window must be in front (a hidden start can leave the focus elsewhere), otherwise stop here
}

# Smooth cursor movement to a position relative to the window (eased, about $ms milliseconds)
function Move-To([int]$x, [int]$y, [int]$ms = 400) {
  $f = Get-Frame
  $pt = [Windows.Forms.Cursor]::Position
  $tx = $f.L + $x; $ty = $f.T + $y
  $sw = [Diagnostics.Stopwatch]::StartNew()   # time-based: Start-Sleep is coarse (15 to 30 ms), so the duration is measured, not counted
  while ($sw.ElapsedMilliseconds -lt $ms) {
    $t = $sw.ElapsedMilliseconds / $ms; $e = $t * $t * (3 - 2 * $t)   # smoothstep
    [Win]::SetCursorPos([int]($pt.X + ($tx - $pt.X) * $e), [int]($pt.Y + ($ty - $pt.Y) * $e)) | Out-Null
    Start-Sleep -Milliseconds 8
  }
  [Win]::SetCursorPos($tx, $ty) | Out-Null
}

# Moves the cursor there, rests briefly, clicks (twice with -Double, right button with -Right), then waits $after ms so that the result can be seen
function Click-Smooth([int]$x, [int]$y, [switch]$Double, [switch]$Right, [int]$after = 900, [int]$ms = 450) {
  Move-To $x $y $ms
  Start-Sleep -Milliseconds 150
  foreach ($n in 1..$(if ($Double) { 2 } else { 1 })) {
    Mouse-Down -Right:$Right; Mouse-Up -Right:$Right
    Start-Sleep -Milliseconds 80
  }
  Start-Sleep -Milliseconds $after
}

# Drags from one point to another with the left button held (select lines by dragging)
function Drag-Smooth([int]$x1, [int]$y1, [int]$x2, [int]$y2, [int]$ms = 600, [int]$after = 900) {
  Move-To $x1 $y1 450
  Start-Sleep -Milliseconds 250
  Mouse-Down
  Start-Sleep -Milliseconds 120
  Move-To $x2 $y2 $ms
  Start-Sleep -Milliseconds 150
  Mouse-Up
  Start-Sleep -Milliseconds $after
}

# Types text key by key (SendKeys metacharacters are escaped)
function Type-Text([string]$text, [int]$delay = 70) {
  foreach ($c in $text.ToCharArray()) {
    $s = if ('+^%~(){}[]'.Contains($c)) { "{$c}" } else { [string]$c }
    Send-Keys $s
    Start-Sleep -Milliseconds $delay
  }
}

function Press([string]$keys, [int]$after = 600) { Send-Keys $keys; Start-Sleep -Milliseconds $after }

# ---- recording

$script:rec = $null
$script:recFile = $null

# Starts ffmpeg on exactly the window frame (gdigrab, 15 fps, with the mouse pointer) and writes a lossless-ish intermediate file
function Start-Capture([string]$name) {
  $f = Get-Frame
  # 4 px less on every side: the frame includes the rounded corners and a thin edge through which the desktop behind would show
  $inset = 4
  $w = ($f.R - $f.L - 2 * $inset) -band -2; $h = ($f.B - $f.T - 2 * $inset) -band -2   # even size for the encoder
  $script:recFile = "$env:TEMP\bonsai-rec-$name.mkv"
  Remove-Item $script:recFile -ErrorAction SilentlyContinue
  $psi = New-Object Diagnostics.ProcessStartInfo $script:ffmpeg
  $psi.Arguments = "-y -loglevel error -f gdigrab -framerate 15 -draw_mouse 1 -offset_x $($f.L + $inset) -offset_y $($f.T + $inset) -video_size ${w}x${h} -i desktop -c:v libx264 -preset ultrafast -crf 14 -pix_fmt yuv420p `"$($script:recFile)`""
  $psi.UseShellExecute = $false
  $psi.RedirectStandardInput = $true
  $script:rec = [Diagnostics.Process]::Start($psi)
  Start-Sleep -Milliseconds 700
}

# A 'q' on stdin makes ffmpeg finish the file cleanly
function Stop-Capture {
  Start-Sleep -Milliseconds 700   # let the last state stay on screen
  $script:rec.StandardInput.WriteLine('q'); $script:rec.StandardInput.Flush()
  if (-not $script:rec.WaitForExit(15000)) { $script:rec.Kill() }
  $script:rec = $null
}

# Two-pass GIF: own palette per clip, 800 px wide, 12 fps, looping forever. $trim cuts that many seconds off the start, $speed > 1 speeds the clip up.
function ConvertTo-Gif([string]$out, [double]$trim = 0, [int]$width = 800, [int]$fps = 12, [double]$speed = 1) {
  $pal = "$env:TEMP\bonsai-rec-palette.png"
  $scale = "setpts=PTS/$speed,fps=$fps,scale=${width}:-1:flags=lanczos"   # -speed 1.3 plays long clips faster
  & $script:ffmpeg -y -loglevel error -ss $trim -i $script:recFile -vf "$scale,palettegen=max_colors=128:stats_mode=diff" $pal
  & $script:ffmpeg -y -loglevel error -ss $trim -i $script:recFile -i $pal -lavfi "$scale [x]; [x][1:v] paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle" -loop 0 $out
  $kb = [int]((Get-Item $out).Length / 1KB)
  Write-Host "Saved $out ($kb KB)"
}
