# Records the short demo GIFs for the README: images/demo-<name>.gif.
# For every clip it builds a fresh test repo in the temp folder, starts a separate VS Code with a clean profile and the newest
# build/*.vsix (it never touches your own window), plays a scripted sequence of mouse and keyboard and films the window with ffmpeg.
# Do not use the mouse or keyboard meanwhile, the screen belongs to the script (about 1 minute per clip).
# Needs: npm run package has run (build/bonsai-*.vsix) and ffmpeg. Add -Fresh after packaging a new version (reinstalls the extension).
# Usage: powershell -ExecutionPolicy Bypass -File scripts/recordings/record.ps1 [-Only refsview,details] [-Fresh] [-Keep]
param(
  [string[]]$Only = @('refsview', 'repos', 'details', 'staging', 'conflict', 'rebase', 'checkout', 'pull'),
  [switch]$Fresh,   # delete the extension folder of the isolated profile first
  [switch]$Keep     # leave the window open at the end
)

$Only = $Only | ForEach-Object { $_ -split ',' }   # powershell -File passes a,b as one string
$ErrorActionPreference = 'Stop'
$root = Split-Path (Split-Path $PSScriptRoot)
$images = Join-Path $root 'images'
$repo = "$env:TEMP\bonsai-rec"
. "$PSScriptRoot\lib.ps1"

# ---- repos

# The demo repo of the screenshots; -Clean drops the open changes (staged, unstaged and the untracked note)
function New-DemoRepo([switch]$Clean, [switch]$MergeReady) {
  & "$root\scripts\screenshots\new-repo.ps1" -Path $repo -Conflict:$MergeReady | Out-Null
  if ($MergeReady) { git -C $repo merge --abort }   # -MergeReady: a clean main and feature/tile-settings, which conflicts with it in src/map.ts
  if ($Clean) { git -C $repo reset -q --hard; git -C $repo clean -fdq }
}

# One of the test repos of new-bonsai-testrepo.ps1 (-Scenario small, sync, ...); returns its folder
function New-ScenarioRepo([string]$scenario) {
  & "$root\scripts\new-bonsai-testrepo.ps1" -Scenario $scenario -Path $repo | Out-Null
}

# ---- one clip: start VS Code on the repo, open Bonsai, hide the Explorer, run the steps while filming

# $steps gets the window ready: all clips start with Bonsai open. -SideBar keeps the Explorer (for the Activity Bar clips)
function Record-Clip([string]$name, [scriptblock]$steps, [scriptblock]$prepare, [double]$trim = 1.0, [double]$speed = 1, [switch]$SideBar, [string]$open = $repo) {
  try {
    Start-RecCode $open -Fresh:($Fresh -and $script:first)
    $script:first = $false
    Run-Command 'Bonsai: Open Bonsai'        # checks the focus before every key; stops the script when VS Code is not in front
    Start-Sleep -Seconds 4
    if (-not $SideBar) { Press '^b' 1500 }   # hide the Explorer so that Bonsai sits right next to the Activity Bar
    if ($prepare) { & $prepare }             # unfilmed preparation
    Move-Away
    Start-Capture $name
    try { Start-Sleep -Milliseconds 300; & $steps } finally { Stop-Capture }
    ConvertTo-Gif "$images\demo-$name.gif" -trim $trim -speed $speed
  } finally { if (-not $Keep) { Stop-RecCode } }
}
$script:first = $true

# ---- the clips

if ($Only -contains 'refsview') {
  New-DemoRepo -Clean
  Record-Clip 'refsview' -SideBar {
    Click-Smooth 32 327 -after 1000 -ms 350            # the Bonsai icon in the Activity Bar: branches, tags and stashes move into the sidebar
    Click-Smooth 154 327 -after 700 -ms 350            # unfold the folder feature
    Click-Smooth 190 358 -after 1400 -ms 350           # feature/elevation: the graph jumps to it
    Click-Smooth 190 388 -Double -after 1800 -ms 350   # double-click feature/sharing: checkout
  }
}

if ($Only -contains 'repos') {
  New-DemoRepo -Clean
  # a second repository, clean (so that closing it asks nothing), and a workspace with both folders
  $docs = "$env:TEMP\bonsai-rec-extra\docs"
  Remove-Item "$env:TEMP\bonsai-rec-extra" -Recurse -Force -ErrorAction SilentlyContinue
  New-Item -ItemType Directory -Force "$env:TEMP\bonsai-rec-extra" | Out-Null
  & "$root\scripts\new-bonsai-testrepo.ps1" -Scenario small -Path $docs | Out-Null
  git -C $docs reset -q --hard; git -C $docs clean -fdq
  $ws = "$env:TEMP\bonsai-rec-extra\rec.code-workspace"
  (@{ folders = @(@{ path = $repo }, @{ path = $docs }) } | ConvertTo-Json -Depth 3) | Set-Content $ws -Encoding utf8
  Record-Clip 'repos' -SideBar -open $ws {
    Click-Smooth 32 327 -after 1000 -ms 350            # the Bonsai icon in the Activity Bar
    Click-Smooth 222 97 -after 1200 -ms 350            # the repository name at the top of the view: the menu lists the open repositories
    Click-Smooth 130 135 -after 1800 -ms 300           # docs (the list is alphabetical): Bonsai switches to it
    Click-Smooth 222 97 -after 1200 -ms 350            # the menu again
    Click-Smooth 278 135 -after 1800 -ms 300           # the cross next to docs closes it (the folder stays on disk and in the workspace)
  }
}

if ($Only -contains 'details') {
  New-DemoRepo -Clean
  Record-Clip 'details' {
    Click-Smooth 600 321 -after 900 -ms 350     # select a commit
    Click-Smooth 1257 466 -after 1700 -ms 400   # the button at the right of the details: they open in their own tab
    Click-Smooth 600 379 -after 1500 -ms 400    # another commit: the details tab follows
    Click-Smooth 600 437 -after 1500 -ms 350    # and once more
  }
}

if ($Only -contains 'staging') {
  New-DemoRepo
  Record-Clip 'staging' {
    Click-Smooth 130 158 -after 400 -ms 300                 # Local Changes
    Click-Smooth 398 223 -after 800 -ms 300                 # map.ts: its two hunks
    Click-Smooth 1168 423 -after 900 -ms 350                # Stage hunk (the second one)
    Drag-Smooth 880 279 1100 302 -ms 350 -after 600         # mark two lines of the first hunk: the old and the new CACHE_LIMIT
    Click-Smooth 937 210 -after 800 -ms 250                 # Stage lines (2)
    Click-Smooth 1030 569 -after 200 -ms 350                # the commit subject
    Type-Text 'Raise the cache limit' 20
    Start-Sleep -Milliseconds 400
    Click-Smooth 1239 715 -after 1300 -ms 300               # Commit
  }
}

if ($Only -contains 'conflict') {
  New-DemoRepo -MergeReady
  Record-Clip 'conflict' -speed 1.4 {
    Click-Smooth 155 341 -after 300 -ms 300                 # unfold the folder feature
    Click-Smooth 190 435 -Right -after 500 -ms 350          # right-click feature/tile-settings
    Click-Smooth 258 508 -after 1700 -ms 300                # Merge into 'main': the dry run names src/map.ts
    Click-Smooth 876 521 -after 1300 -ms 350                # Merge: it stops, the banner and the Conflicts dialog appear
    Click-Smooth 851 484 -after 500 -ms 350                 # Resolve conflicts: Local Changes with the file
    Click-Smooth 400 225 -after 500 -ms 350                 # map.ts: the conflict card
    Click-Smooth 1052 431 -after 900 -ms 350                # Merge: the three-way dialog
    Click-Smooth 142 172 -after 1000 -ms 350                # take everything from feature/tile-settings
    Click-Smooth 1122 680 -after 1500 -ms 350               # Resolve
    Click-Smooth 1250 715 -after 1200 -ms 400               # Commit (the merge message is ready)
    Click-Smooth 140 194 -after 1300 -ms 350                # Commits: the merge is in the graph
  }
}

if ($Only -contains 'rebase') {
  New-ScenarioRepo 'small'
  git -C $repo reset -q --hard; git -C $repo clean -fdq   # on topic, without the local changes of the scenario
  Record-Clip 'rebase' -speed 1.4 {
    Click-Smooth 145 311 -Right -after 500 -ms 350          # right-click main
    Click-Smooth 300 538 -after 1400 -ms 300                # Interactively rebase 'topic' onto 'main': the window opens
    Click-Smooth 190 344 -after 300 -ms 400                 # the action of c2 ...
    Click-Smooth 170 432 -after 800 -ms 250                 # ... Squash
    Click-Smooth 1229 263 -after 800 -ms 350                # move c4 above the WIP commit
    Click-Smooth 190 263 -after 300 -ms 350                 # the action of the WIP commit ...
    Click-Smooth 172 322 -after 600 -ms 250                 # ... Reword
    Click-Smooth 700 312 -after 200 -ms 350                 # the message field
    Press '^a' 200
    Type-Text 'Try a scratch file' 25
    Start-Sleep -Milliseconds 500
    Click-Smooth 1229 704 -after 3000 -ms 450               # Start rebase: back in the graph
  }
}

if ($Only -contains 'checkout') {
  New-DemoRepo -Clean
  # one local change in a file that differs on the other branch too (tiles.ts), but in another place: stash and reapply works
  $tiles = "$repo\src\tiles.ts"
  [IO.File]::WriteAllText($tiles, "// TODO: retry tiles that failed to load`n" + [IO.File]::ReadAllText($tiles), [Text.UTF8Encoding]::new($false))
  Record-Clip 'checkout' {
    Click-Smooth 155 341 -after 400 -ms 350                 # unfold the folder feature
    Click-Smooth 165 404 -Double -after 1700 -ms 400        # double-click feature/sharing: the question about the local changes
    Click-Smooth 487 400 -after 900 -ms 350                 # Stash and reapply
    Click-Smooth 866 531 -after 2200 -ms 350                # Checkout
  }
}

if ($Only -contains 'pull') {
  New-ScenarioRepo 'sync'   # main is ahead 1 and behind 2, a change in shared.txt is open
  Record-Clip 'pull' -prepare {
    # The Pull window does not fetch, but the pull itself does, and the first fetch makes VS Code ask whether it should fetch
    # periodically. Fetch origin once beforehand (not filmed) and answer No: the numbers in the window then stand for the last fetch.
    Click-Smooth 290 100 -after 1500 -ms 300                # Fetch
    Click-Smooth 442 445 -after 500 -ms 300                 # untick "Fetch all remotes" (the demo remotes besides origin are unreachable)
    Click-Smooth 879 491 -after 3500 -ms 300                # Fetch
    Click-Smooth 1172 713 -after 1500 -ms 300               # No
  } {
    Click-Smooth 350 100 -after 2200 -ms 400                # Pull: the window shows what would happen, from the last fetch (local change in the way)
    Click-Smooth 718 323 -after 500 -ms 350                 # the branch ...
    Click-Smooth 516 412 -after 1800 -ms 250                # ... origin/feature/behind (the fourth entry after the fetch): 4 new commits, nothing in the way
    Click-Smooth 885 487 -after 3000 -ms 350                # Pull: it fetches, then merges
  }
}
