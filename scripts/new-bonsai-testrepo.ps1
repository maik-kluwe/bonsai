# Builds test repos for trying Bonsai out by hand. Everything goes to the temp folder unless -Path says otherwise.
#
#   .\scripts\new-bonsai-testrepo.ps1 [-Scenario classic|history|conflicts|sync|files|small|all] [-Path <folder>]
#
#   classic    (default) the long-time all-in-one repo: CRLF, hunks, stashes, merge conflicts, 200-commit branch, authors
#   history    a graph with many lanes, merges, tags, authors and 1200 commits on one branch ("load more")
#   conflicts  branches ready for merge, rebase, cherry-pick, revert and a stash that conflicts; nothing is started
#   sync       a bare "server", a colleague who pushed (ahead, behind, diverged, force-pushed), service logos, hooks
#   files      images (PNG/GIF changed, added, deleted), binary, CRLF/LF/mixed, odd file names, mode change
#   small      a tiny repo for interactive rebase, stashes and checking out with local changes
#   all        every scenario, each in its own folder (-Path then names the parent folder)
#
# Default folders: classic -> bonsai-demo, the others -> bonsai-<scenario>. Running again empties the folder first.
# Works in PowerShell 7 and Windows PowerShell 5.1. The file starts with a UTF-8 BOM: without one Windows PowerShell 5.1
# reads it as ANSI, and "Émile" or "ändert" would reach Git as "Ã‰mile" and "Ã¤ndert". Keep the BOM when editing.
param(
  [ValidateSet('classic', 'history', 'conflicts', 'sync', 'files', 'small', 'all')][string]$Scenario = 'classic',
  [string]$Path
)

$ErrorActionPreference = 'Stop'
$tmp = [IO.Path]::GetTempPath()
$names = 'classic', 'history', 'conflicts', 'sync', 'files', 'small'

if ($Scenario -eq 'all') {
  foreach ($n in $names) {
    $p = if ($Path) { Join-Path $Path $n } else { $null }
    if ($p) { & $PSCommandPath -Scenario $n -Path $p } else { & $PSCommandPath -Scenario $n }
  }
  return
}
if (-not $Path) { $Path = Join-Path $tmp $(if ($Scenario -eq 'classic') { 'bonsai-demo' } else { "bonsai-$Scenario" }) }
$Path = [IO.Path]::GetFullPath($Path)
$utf8 = New-Object Text.UTF8Encoding $false

# ---------------------------------------------------------------- helpers

# Runs git and stops at a failure. (Not called "git": PowerShell names are case-insensitive, it would call itself.)
function G { & git @args; if ($LASTEXITCODE -ne 0) { throw "git $($args -join ' ') failed with exit code $LASTEXITCODE" } }

# Empty the folder instead of deleting it: VS Code and Fork may hold it open (a handle on the folder itself)
function Reset-Folder([string]$dir) {
  if (Test-Path -LiteralPath $dir) { Get-ChildItem -LiteralPath $dir -Force | Remove-Item -Recurse -Force } else { New-Item -ItemType Directory $dir | Out-Null }
}
function Remove-Sibling([string]$dir) { if (Test-Path -LiteralPath $dir) { Remove-Item -LiteralPath $dir -Recurse -Force } }

# Every commit gets its own timestamp (5 minutes apart), otherwise the graph order is arbitrary on a tie
$script:clock = [datetime]'2026-11-03T10:00:00'
function Tick {
  $script:clock = $script:clock.AddMinutes(5)
  $env:GIT_AUTHOR_DATE = $env:GIT_COMMITTER_DATE = $script:clock.ToString('s') + '+01:00'
}

$people = @{
  Demo   = @('Demo', 'demo@example.com')
  Ada    = @('Ada Lovelace', 'ada@example.org')
  Emile  = @("$([char]0xC9)mile Zola", 'emile@example.org')
  Grace  = @('grace', 'grace@example.org')
  Linus  = @('Linus Benedict Torvalds', 'linus@example.org')
  Chris  = @('Chris Colleague', 'chris@example.org')
}
function Set-Who([string]$who) {
  $n, $e = $people[$who]
  $env:GIT_AUTHOR_NAME = $env:GIT_COMMITTER_NAME = $n
  $env:GIT_AUTHOR_EMAIL = $env:GIT_COMMITTER_EMAIL = $e
}

function In([string]$dir, [scriptblock]$body) { Push-Location $dir; try { & $body } finally { Pop-Location } }

function Start-Repo([string]$dir, [string]$who = 'Demo') {
  New-Item -ItemType Directory -Force $dir | Out-Null
  Push-Location $dir
  G init -q -b main
  G config user.name $people[$who][0]
  G config user.email $people[$who][1]
  G config core.autocrlf false   # deliberately off, so CRLF files stay as written; set it to true to compare
  Pop-Location
}

# Writes a file (folders are made), UTF-8 without BOM, lines joined with LF. Relative to the current folder.
function Put([string]$rel, [string[]]$lines) {
  $full = Join-Path (Get-Location).Path $rel
  New-Item -ItemType Directory -Force (Split-Path $full) | Out-Null
  [IO.File]::WriteAllText($full, (($lines -join "`n") + "`n"), $utf8)
}
function Put-Raw([string]$rel, [string]$text) {
  $full = Join-Path (Get-Location).Path $rel
  New-Item -ItemType Directory -Force (Split-Path $full) | Out-Null
  [IO.File]::WriteAllText($full, $text, $utf8)
}
function Put-Bytes([string]$rel, [byte[]]$bytes) {
  $full = Join-Path (Get-Location).Path $rel
  New-Item -ItemType Directory -Force (Split-Path $full) | Out-Null
  [IO.File]::WriteAllBytes($full, $bytes)
}
function Get-Lines([string]$rel) { [IO.File]::ReadAllText((Join-Path (Get-Location).Path $rel)).TrimEnd("`n").Split("`n") }
# Replaces line number $n (1-based) of a file
function Set-Line([string]$rel, [int]$n, [string]$text) { $l = Get-Lines $rel; $l[$n - 1] = $text; Put $rel $l }

# Commits everything with the given author. The message goes through a file, so umlauts survive in every PowerShell.
function Commit([string]$msg, [string]$who = 'Demo', [switch]$Staged) {
  Tick; Set-Who $who
  if (-not $Staged) { G add -A }
  $f = [IO.Path]::GetTempFileName()
  try { [IO.File]::WriteAllText($f, $msg, $utf8); G commit -q -F $f } finally { Remove-Item $f -ErrorAction SilentlyContinue }
}
function Merge([string]$branch, [string]$msg, [string]$who = 'Demo') { Tick; Set-Who $who; G merge -q --no-ff $branch -m $msg }

# Feeds a stream to git fast-import (many commits in one process; much faster than commit by commit on Windows)
function Import-Stream([string]$text) {
  $psi = New-Object Diagnostics.ProcessStartInfo 'git', 'fast-import --quiet'
  $psi.WorkingDirectory = (Get-Location).Path
  $psi.RedirectStandardInput = $true
  $psi.UseShellExecute = $false
  $p = [Diagnostics.Process]::Start($psi)
  $bytes = $utf8.GetBytes($text.Replace("`r`n", "`n"))
  $p.StandardInput.BaseStream.Write($bytes, 0, $bytes.Length)
  $p.StandardInput.Close()
  $p.WaitForExit()
  if ($p.ExitCode -ne 0) { throw "git fast-import failed with exit code $($p.ExitCode)" }
}
function Fi-Commit([Text.StringBuilder]$sb, [string]$ref, [string]$ident, [int64]$when, [string]$msg, [string]$from, [string]$file, [string]$body) {
  [void]$sb.Append("commit refs/heads/$ref`nauthor $ident $when +0000`ncommitter $ident $when +0000`ndata $($utf8.GetByteCount($msg))`n$msg`n")
  if ($from) { [void]$sb.Append("from $from`n") }
  [void]$sb.Append("M 100644 inline $file`ndata $($utf8.GetByteCount($body))`n$body`n")
}

# A real PNG (or GIF) is needed so that the image diff has something to draw
if (-not ('PngMaker' -as [type])) {
  Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.IO.Compression;
public static class PngMaker {
  static uint[] table = BuildTable();
  static uint[] BuildTable() {
    uint[] t = new uint[256];
    for (uint n = 0; n < 256; n++) { uint c = n; for (int k = 0; k < 8; k++) c = (c & 1) != 0 ? 0xedb88320u ^ (c >> 1) : c >> 1; t[n] = c; }
    return t;
  }
  static uint Crc(byte[] b) { uint c = 0xffffffffu; foreach (byte x in b) c = table[(c ^ x) & 0xff] ^ (c >> 8); return c ^ 0xffffffffu; }
  static void BE(Stream s, uint v) { s.WriteByte((byte)(v >> 24)); s.WriteByte((byte)(v >> 16)); s.WriteByte((byte)(v >> 8)); s.WriteByte((byte)v); }
  static void Chunk(Stream s, string type, byte[] data) {
    byte[] body = new byte[4 + data.Length];
    for (int i = 0; i < 4; i++) body[i] = (byte)type[i];
    Buffer.BlockCopy(data, 0, body, 4, data.Length);
    BE(s, (uint)data.Length); s.Write(body, 0, body.Length); BE(s, Crc(body));
  }
  // w x h pixels in colour bg with a filled square of colour fg, `size` pixels wide, at (x, y)
  public static byte[] Make(int w, int h, int[] bg, int[] fg, int x, int y, int size) {
    byte[] raw = new byte[(w * 3 + 1) * h];
    for (int row = 0; row < h; row++) {
      int o = row * (w * 3 + 1);
      raw[o] = 0;
      for (int col = 0; col < w; col++) {
        bool inside = col >= x && col < x + size && row >= y && row < y + size;
        int[] c = inside ? fg : bg;
        raw[o + 1 + col * 3] = (byte)c[0]; raw[o + 2 + col * 3] = (byte)c[1]; raw[o + 3 + col * 3] = (byte)c[2];
      }
    }
    uint a = 1, b = 0;
    foreach (byte v in raw) { a = (a + v) % 65521; b = (b + a) % 65521; }
    MemoryStream z = new MemoryStream();
    z.WriteByte(0x78); z.WriteByte(0x9c);
    using (DeflateStream d = new DeflateStream(z, CompressionMode.Compress, true)) { d.Write(raw, 0, raw.Length); }
    BE(z, (b << 16) | a);
    byte[] head = new byte[13];
    head[0] = (byte)(w >> 24); head[1] = (byte)(w >> 16); head[2] = (byte)(w >> 8); head[3] = (byte)w;
    head[4] = (byte)(h >> 24); head[5] = (byte)(h >> 16); head[6] = (byte)(h >> 8); head[7] = (byte)h;
    head[8] = 8; head[9] = 2;
    MemoryStream s = new MemoryStream();
    s.Write(new byte[] { 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a }, 0, 8);
    Chunk(s, "IHDR", head); Chunk(s, "IDAT", z.ToArray()); Chunk(s, "IEND", new byte[0]);
    return s.ToArray();
  }
}
'@
}
function New-Png([int]$w, [int]$h, [int[]]$bg, [int[]]$fg, [int]$x, [int]$y, [int]$size) { , [PngMaker]::Make($w, $h, $bg, $fg, $x, $y, $size) }

# Lines that tell the tester what is in the repo and what to try (printed at the end)
$script:notes = New-Object Collections.Generic.List[string]
function Note([string]$line) { $script:notes.Add($line) }

function Install-Hook([string]$name, [string[]]$lines) {
  $file = Join-Path (Join-Path (Join-Path (Get-Location).Path '.git') 'hooks') $name
  [IO.File]::WriteAllText($file, (($lines -join "`n") + "`n"), $utf8)
  if (Get-Command chmod -ErrorAction SilentlyContinue) { & chmod 755 $file }   # not needed on Windows, required elsewhere
}

# ---------------------------------------------------------------- scenarios

# The old all-in-one repo, as it always was (apart from paths that now work on Linux and macOS too)
function Build-Classic {
  $remote = "$Path-remote.git"
  Remove-Sibling $remote
  Start-Repo $Path
  Push-Location $Path
  try {
    function C([string]$msg, [string]$file) { Tick; Add-Content $file $msg; G add -A; G commit -qm $msg }
    # Text with umlauts: UTF-8 without a BOM, lines ending in CRLF as with Set-Content. Set-Content of Windows PowerShell
    # 5.1 writes the ANSI code page, and with -Encoding UTF8 a BOM.
    function Write-Utf8([string]$file, [string[]]$lines) { [IO.File]::WriteAllLines((Join-Path $Path $file), $lines, $utf8) }

    # History: feature branch merged with --no-ff, open hotfix branch, tag
    C 'init' 'f.txt'
    C 'main 1' 'f.txt'
    G checkout -qb feature
    C 'feat 1' 'feat.txt'
    C 'feat 2' 'feat.txt'
    G checkout -q main
    C 'main 2' 'f.txt'
    G checkout -qb hotfix
    C 'fix' 'fix.txt'
    G checkout -q main
    Tick; G merge -q --no-ff feature -m 'Merge feature'
    G tag v1.0

    # Pure rename (the details show "Renamed only")
    Tick; G mv f.txt g.txt
    G commit -qm 'rename'

    # Branches with folders (sidebar tree) + a remote with the same branches
    G branch feat/fe-13
    G branch feat/fe-23
    G init -q --bare $remote
    G remote add origin $remote
    G push -q origin --all
    G fetch -q origin

    # File with 40 lines for hunk tests (two separate hunks)
    1..40 | Set-Content nums.txt
    Tick; G add nums.txt; G commit -qm 'nums'

    # Stashes: one with an untracked file (-u), one plain
    Write-Utf8 nums.txt ((Get-Content nums.txt) -replace '^5$', "f$([char]0xFC)nf")
    'ganz neu' | Set-Content neu.txt
    Tick; G stash push -q -u -m 'mit untracked'
    Add-Content g.txt 'y'
    Tick; G stash push -q -m 'erster'

    # Windows test case: a file with CRLF (for hunk staging with git apply)
    [IO.File]::WriteAllText((Join-Path $Path 'crlf.txt'), ((1..20 | ForEach-Object { "zeile $_" }) -join "`r`n") + "`r`n")
    Tick; G add crlf.txt; G commit -qm 'crlf datei'

    # Merge conflicts: three branches, ready to merge. No merge runs on purpose, the state stays clean.
    #   git checkout merge-a ; git merge merge-b      -> gross.txt: 2 conflicts + 2 undisputed changes, konflikt.txt: 1 conflict
    #   git checkout merge-a ; git merge merge-del    -> konflikt.txt: modify/delete (merge-del deleted the file)
    $ae = [char]0xE4; $oe = [char]0xF6
    $gross = 1..12 | ForEach-Object { "zeile $_" }
    $edit = { param($map) $gross | ForEach-Object { if ($map.ContainsKey($_)) { $map[$_] } else { $_ } } }
    $gross | Set-Content gross.txt
    "basis`nzeile 2`nzeile 3" | Set-Content konflikt.txt
    Tick; G add -A; G commit -qm 'merge-konflikte: basis'
    G checkout -qb merge-a
    & $edit @{ 'zeile 2' = 'A zwei'; 'zeile 6' = 'A sechs'; 'zeile 10' = 'A zehn' } | Set-Content gross.txt
    Write-Utf8 konflikt.txt "basis`nA $($ae)ndert`nzeile 3"
    Tick; G commit -qam "merge-a $($ae)ndert"
    G checkout -q main
    G checkout -qb merge-b
    Write-Utf8 gross.txt (& $edit @{ 'zeile 2' = 'B zwei'; 'zeile 6' = "B sechs`nB sechs b"; 'zeile 12' = "B zw$($oe)lf" })
    Write-Utf8 konflikt.txt "basis`nB $($ae)ndert`nzeile 3"
    Tick; G commit -qam "merge-b $($ae)ndert"
    G checkout -q main
    G checkout -qb merge-del
    G rm -q konflikt.txt
    Tick; G commit -qm "merge-del l$($oe)scht konflikt.txt"
    G checkout -q main

    # Ahead/behind in the sidebar: main and feature are ahead of their upstream, hotfix is behind
    G branch -q --set-upstream-to=origin/main main
    G branch -q --set-upstream-to=origin/feature feature
    G branch -q --set-upstream-to=origin/hotfix hotfix
    G checkout -q feature
    C 'feat lokal 1' 'feat.txt'
    C 'feat lokal 2' 'feat.txt'
    G checkout -q hotfix
    C 'fix 2' 'fix.txt'
    G push -q origin hotfix
    G reset -q --hard HEAD~1
    G checkout -q main

    # Long side branch "archive" (200 commits from init) to test loading more history
    $root = (G rev-list --max-parents=0 main).Trim()
    $t0 = [int64](G log -1 --format=%ct $root)
    $fi = New-Object Text.StringBuilder
    foreach ($k in 1..200) {
      $m = 'archive {0:000}: {1}' -f $k, $(if ($k % 10 -eq 0) { 'milestone' } else { 'step' })
      Fi-Commit $fi 'archive' 'Demo <demo@example.com>' ($t0 + $k * 60) $m $(if ($k -eq 1) { $root }) "archive/f$($k % 7).txt" "content $k`n"
    }
    Import-Stream $fi.ToString()

    # Branch "authors": commits by different authors (initials avatars, Gravatar test with the address from the Gravatar docs)
    $names = @(('Ada Lovelace', 'ada@example.org'), ("$([char]0xC9)mile Zola", 'emile@example.org'), ('grace', 'grace@example.org'),
               ('Linus Benedict Torvalds', 'linus@example.org'), ('Ada Lovelace', 'ADA@example.org'), ('Gravatar Doc', 'myemailaddress@example.com'))
    $fa = New-Object Text.StringBuilder
    for ($i = 0; $i -lt $names.Count; $i++) {
      $n, $e = $names[$i]
      Fi-Commit $fa 'authors' "$n <$e>" ($t0 + 30 * 60 + $i * 60) "authors $($i + 1): $n" $(if ($i -eq 0) { $root }) "authors/a$i.txt" "a$i`n"
    }
    Import-Stream $fa.ToString()

    # Open local changes: two hunks in nums.txt, a CRLF change, an untracked file, a staged file
    Write-Utf8 nums.txt ((Get-Content nums.txt) -replace '^3$', 'drei' -replace '^35$', "f$([char]0xFC)nfunddrei$([char]0xDF)ig")
    $c = [IO.File]::ReadAllText((Join-Path $Path 'crlf.txt')) -replace 'zeile 10', 'zeile ZEHN'
    [IO.File]::WriteAllText((Join-Path $Path 'crlf.txt'), $c)
    'neu und ungetrackt' | Set-Content untracked.txt
    Add-Content feat.txt 'gestagt'
    G add feat.txt

    Note 'Graph: merge, hotfix, feat/fe-13 and feat/fe-23 (sidebar folder), tag v1.0, two stashes, a pure rename (g.txt).'
    Note 'Local Changes: nums.txt with two hunks, crlf.txt (CRLF) with one change, feat.txt staged, untracked.txt.'
    Note 'Sync: main and feature are ahead of origin, hotfix is behind. Branch "archive" has 200 commits, "authors" six authors.'
    Note 'Conflicts: on main, merge merge-b into merge-a (2 conflicts in gross.txt, 1 in konflikt.txt), or merge-del (modify/delete).'
    G log --oneline --graph --all | Out-Host
    G branch -vv | Out-Host
    return $null
  } finally { Pop-Location }
}

# Many lanes, merges of every kind, tags, authors; a clean working tree
function Build-History {
  Start-Repo $Path
  Push-Location $Path
  try {
    Put 'README.md' '# History demo'; Commit 'Start the project' 'Ada'
    Put 'src/app.txt' 'app 1'; Commit 'Add the app skeleton' 'Ada'
    Put 'src/lib.txt' 'lib 1'; Commit 'Add a library' 'Emile'
    G tag -a v0.1 -m 'First preview' | Out-Null; G tag early   # annotated and lightweight tag

    # Three feature lanes, merged in a different order than they were started
    G checkout -qb feature/login
    Put 'login.txt' 'login 1'; Commit 'Add the login form' 'Grace'
    G checkout -q main; G checkout -qb feature/search
    Put 'search.txt' 'search 1'; Commit 'Add search' 'Linus'
    Put 'search.txt' 'search 1', 'search 2'; Commit 'Search: highlight matches' 'Linus'
    G checkout -q feature/login
    Put 'login.txt' 'login 1', 'login 2'; Commit 'Login: remember the user' 'Grace'
    G checkout -q main; G checkout -qb feature/export
    Put 'export.txt' 'export 1'; Commit 'Add CSV export' 'Emile'
    G checkout -q main
    Put 'src/app.txt' 'app 1', 'app 2'; Commit 'Handle empty input' 'Ada'
    Merge 'feature/search' "Merge branch 'feature/search'" 'Ada'
    Merge 'feature/login' "Merge branch 'feature/login'" 'Ada'
    G tag v1.0

    # A release branch with its own hotfixes, a cherry-pick with -x, and a revert
    G checkout -q -b release/1.0 v1.0
    Put 'src/lib.txt' 'lib 1', 'hotfix'; Commit 'Hotfix: crash in the library' 'Grace'
    G checkout -q main
    Put 'src/app.txt' 'app 1', 'app 2', 'app 3'; Commit 'Speed up startup' 'Linus'
    Tick; Set-Who 'Ada'; G cherry-pick -x release/1.0 | Out-Null
    Put 'notes.txt' 'try a cache'; Commit 'Try a cache' 'Emile'
    Tick; Set-Who 'Ada'; G revert --no-edit HEAD | Out-Null

    # Octopus merge of two more branches
    G checkout -q -b topic/one v1.0; Put 'one.txt' 'one'; Commit 'Topic one' 'Grace'
    G checkout -q -b topic/two v1.0; Put 'two.txt' 'two'; Commit 'Topic two' 'Linus'
    G checkout -q main
    Tick; Set-Who 'Ada'; G merge -q topic/one topic/two -m 'Merge topics one and two (octopus)'

    # Message shapes: a long subject, a body with paragraphs, umlauts and CJK, a different committer
    Put 'docs/messages.txt' 'm1'
    Commit ("Refactor the command line parser so that long options with values, short option clusters and repeated flags are all handled in one place" ) 'Emile'
    Put 'docs/messages.txt' 'm1', 'm2'
    Commit "Explain the cache`n`nThe cache keeps the last 100 results. It is flushed when the file changes`non disk, and never across two runs.`n`n- keeps the memory flat`n- see issue #42" 'Ada'
    Put 'docs/messages.txt' 'm1', 'm2', 'm3'
    Commit "Pr$([char]0xFC)fe Umlaute: $([char]0xE4)$([char]0xF6)$([char]0xFC)$([char]0xDF) und $([char]0x65E5)$([char]0x672C)$([char]0x8A9E)" 'Emile'
    Put 'docs/messages.txt' 'm1', 'm2', 'm3', 'm4'
    Tick; Set-Who 'Linus'; $env:GIT_COMMITTER_NAME = 'Release Bot'; $env:GIT_COMMITTER_EMAIL = 'bot@example.org'
    G add -A; G commit -q -m 'Author and committer differ'
    G tag -a v2.0-rc.1 -m 'Release candidate'

    # An unmerged lane that stays open, and an unrelated root (like gh-pages)
    G checkout -q -b old-work v1.0
    Put 'old.txt' 'old 1'; Commit 'Old work: start' 'Grace'
    Put 'old.txt' 'old 1', 'old 2'; Commit 'Old work: continue' 'Grace'
    G checkout -q --orphan gh-pages
    G rm -rf -q . | Out-Null
    Put 'index.html' '<h1>pages</h1>'; Commit 'Pages: first commit (unrelated history)' 'Demo'
    G checkout -q main

    # 1200 commits on "archive", one second apart (the other lanes stay on the first page): more than bonsai.maxCommits (1000), so "load more" shows up
    $root = (G rev-list --max-parents=0 main).Trim()
    $t0 = [int64](G log -1 --format=%ct $root)
    $fi = New-Object Text.StringBuilder
    foreach ($k in 1..1200) {
      $m = 'archive {0:0000}: {1}' -f $k, $(if ($k % 100 -eq 0) { 'milestone' } else { 'step' })
      Fi-Commit $fi 'archive' 'Demo <demo@example.com>' ($t0 + $k) $m $(if ($k -eq 1) { $root }) "archive/f$($k % 11).txt" "content $k`n"
    }
    Import-Stream $fi.ToString()
    G tag archive-1200 archive

    Note 'Graph: seven lanes, two --no-ff merges, an octopus merge, a cherry-pick (-x), a revert, an unrelated root (gh-pages).'
    Note 'Tags: v0.1 and v2.0-rc.1 annotated, v1.0, early and archive-1200 lightweight. Branch folders: feature/, release/, topic/.'
    Note 'Authors: Ada, Emile (accent), grace, Linus: initials avatars; one commit has another committer; messages with a long subject, body, umlauts, CJK.'
    Note 'Load more: branch "archive" has 1200 commits, over the default bonsai.maxCommits of 1000; scroll down, or search for "milestone".'
    G log --oneline --graph --all -n 40 | Out-Host
    return $null
  } finally { Pop-Location }
}

# Everything needed to start a merge, rebase, cherry-pick, revert or stash apply that stops on a conflict
function Build-Conflicts {
  Start-Repo $Path
  Push-Location $Path
  try {
    Put 'big.txt' (1..12 | ForEach-Object { "line $_" })
    Put 'small.txt' 'base', 'line 2', 'line 3'
    Put 'gone.txt' 'will be deleted on one side'
    Put 'rename-me.txt' 'a', 'b', 'c'
    Put 'app.js' (1..10 | ForEach-Object { "code $_" })
    Put-Bytes 'logo.png' (New-Png 32 32 @(255, 255, 255) @(200, 0, 0) 4 4 12)
    Commit 'Base: the files every branch starts from'

    # Merge: git checkout merge-a ; git merge merge-b | merge-del | merge-rename
    G checkout -q -b merge-a
    $l = Get-Lines 'big.txt'; $l[1] = 'A two'; $l[5] = 'A six'; $l[9] = 'A ten'; Put 'big.txt' $l
    Set-Line 'small.txt' 2 'A line 2'
    Put 'gone.txt' 'edited on A'
    Put 'rename-me.txt' 'a', 'b edited on A', 'c'
    Put 'both.txt' 'added on A'
    Put-Bytes 'logo.png' (New-Png 32 32 @(255, 255, 255) @(0, 0, 200) 4 4 12)
    Commit 'A edits big, small, gone, rename-me and logo, adds both.txt'
    G checkout -q main; G checkout -qb merge-b
    $l = Get-Lines 'big.txt'; $l[1] = 'B two'; $l[5] = 'B six'; $l = $l[0..5] + 'B six b' + $l[6..11]; $l[-1] = 'B twelve'; Put 'big.txt' $l
    Set-Line 'small.txt' 2 'B line 2'
    Put 'both.txt' 'added on B'
    Put-Bytes 'logo.png' (New-Png 32 32 @(255, 255, 255) @(0, 160, 0) 16 16 12)
    Commit 'B edits big, small and logo, adds both.txt'
    G checkout -q main; G checkout -qb merge-del
    G rm -q gone.txt
    Commit 'Delete gone.txt'
    G checkout -q main; G checkout -qb merge-rename
    G mv rename-me.txt renamed.txt
    Commit 'Rename rename-me.txt (merges cleanly into A)'

    # Rebase: git checkout topic ; git rebase trunk  -> stops at "Topic edits line 3", the next commit applies
    G checkout -q main; G checkout -qb trunk
    Set-Line 'app.js' 3 'trunk 3'; Put 'trunk.txt' 'trunk'; Commit 'Trunk edits line 3'
    G checkout -q main; G checkout -qb topic
    Put 'topic.txt' 'topic'; Commit 'Topic adds topic.txt'
    Set-Line 'app.js' 3 'topic 3'; Commit 'Topic edits line 3'
    Set-Line 'app.js' 8 'topic 8'; Commit 'Topic edits line 8'

    # Cherry-pick: git checkout merge-a ; git cherry-pick pick-me~1 (conflicts in small.txt) and pick-me (clean)
    G checkout -q main; G checkout -qb pick-me
    Set-Line 'small.txt' 2 'picked line 2'; Commit 'Pick: edit small.txt line 2'
    Put 'pick.txt' 'picked'; Commit 'Pick: add pick.txt'

    # Revert: git checkout revert-me ; git revert revert-me~1 (a later commit changed the same line)
    G checkout -q main; G checkout -qb revert-me
    Set-Line 'app.js' 5 'feature'; Commit 'Add the feature in line 5'
    Set-Line 'app.js' 5 'feature v2'; Commit 'Improve the feature in line 5'

    # Stash: git checkout stash-conflict ; apply the second stash (conflicts), the first applies cleanly
    G checkout -q main; G checkout -qb stash-conflict
    Set-Line 'app.js' 10 'stashed 10'
    Tick; G stash push -q -m 'applies cleanly'
    Set-Line 'small.txt' 3 'stashed 3'
    Tick; G stash push -q -m 'conflicts when applied'
    Set-Line 'small.txt' 3 'committed 3'; Commit 'Edit small.txt line 3 after the stashes'

    G checkout -q merge-a

    Note 'Merge (on merge-a): merge-b -> 2 conflicts and 2 clean changes in big.txt, small.txt, add/add both.txt, binary logo.png.'
    Note '                    merge-del -> modify/delete gone.txt.  merge-rename -> merges cleanly (follows the rename).'
    Note 'Rebase: check out topic, rebase onto trunk -> conflict in app.js at the second commit, then Continue; the third applies.'
    Note 'Cherry-pick (on merge-a): pick-me~1 conflicts in small.txt, pick-me is clean.  Revert: on revert-me, revert revert-me~1.'
    Note 'Stash: on stash-conflict, apply "conflicts when applied" (small.txt) and "applies cleanly" (app.js).'
    Note 'Nothing is started: the tree is clean and every operation can be tried from the graph. "Dry run" names the files first.'
    G log --oneline --graph --all -n 30 | Out-Host
    return $null
  } finally { Pop-Location }
}

# A bare "server" (Path-server.git), this clone (Path), and a colleague (Path-colleague) who pushes to the server
function Build-Sync {
  $server = "$Path-server.git"; $colleague = "$Path-colleague"
  Remove-Sibling $server; Remove-Sibling $colleague
  G init -q --bare -b main $server

  # The colleague seeds the server
  Start-Repo $colleague 'Chris'
  Push-Location $colleague
  try {
    G remote add origin $server
    Put 'shared.txt' (1..10 | ForEach-Object { "shared $_" }); Put 'app.txt' 'app 1'
    Commit 'Start the project' 'Chris'
    Put 'app.txt' 'app 1', 'app 2'; Commit 'Second commit' 'Chris'
    G tag v1.0
    foreach ($b in 'feature/ahead', 'feature/behind', 'feature/clean', 'feature/rewritten', 'feature/old') {
      G checkout -q -b $b main
      $f = ($b -replace '/', '-') + '.txt'
      Put $f $b; Commit "Start $b" 'Chris'
    }
    G checkout -q main
    G push -q origin --all
    G push -q origin --tags
  } finally { Pop-Location }

  # This clone follows every branch
  G clone -q $server $Path
  Push-Location $Path
  try {
    G config user.name Demo; G config user.email demo@example.com; G config core.autocrlf false
    foreach ($b in 'feature/ahead', 'feature/behind', 'feature/clean', 'feature/rewritten', 'feature/old') { G branch -q --track $b "origin/$b" }

    # Local work: main +1, feature/ahead +2, a branch without upstream, a protected branch, an unpushed tag
    Put 'local.txt' 'local'; Commit 'Local commit on main (not pushed)'
    G checkout -q feature/ahead
    Put 'ahead.txt' 'a1'; Commit 'Ahead 1'
    Put 'ahead.txt' 'a1', 'a2'; Commit 'Ahead 2'
    G checkout -q main; G checkout -q -b local-only
    Put 'only.txt' 'only'; Commit 'A branch the server does not know'
    G checkout -q main; G checkout -q -b protected/release
    Put 'protected.txt' 'p'; Commit 'Commit on a branch the pre-push hook refuses'
    G checkout -q main
    G tag -a local-tag -m 'Only here'
    Install-Hook 'pre-push' @('#!/bin/sh', 'while read local_ref local_sha remote_ref remote_sha; do', '  case "$remote_ref" in', '    *protected*) echo "pre-push hook: pushing $remote_ref is not allowed" >&2; exit 1 ;;', '  esac', 'done', 'exit 0')
  } finally { Pop-Location }

  # Stage A: the colleague pushes, this clone fetches (so ahead/behind shows)
  Push-Location $colleague
  try {
    G checkout -q main
    Set-Line 'shared.txt' 5 'colleague 5'; Commit 'Colleague edits shared line 5' 'Chris'
    Put 'colleague.txt' 'hello'; Commit 'Colleague adds a file' 'Chris'
    G checkout -q feature/behind
    foreach ($i in 1..3) { Put 'behind.txt' (1..$i | ForEach-Object { "b$_" }); Commit "Behind $i" 'Chris' }
    G checkout -q feature/rewritten
    Tick; Set-Who 'Chris'; G commit -q --amend -m 'Start feature/rewritten (amended)'
    G push -q --force origin main feature/behind feature/rewritten
  } finally { Pop-Location }
  Push-Location $Path
  try { G fetch -q origin } finally { Pop-Location }

  # Stage B: the colleague pushes again, this clone does NOT fetch: Fetch has news (new branch, new tag, a deleted branch)
  Push-Location $colleague
  try {
    G checkout -q -b colleague/new-thing main
    Put 'new.txt' 'n1'; Commit 'New thing 1' 'Chris'
    Put 'new.txt' 'n1', 'n2'; Commit 'New thing 2' 'Chris'
    G checkout -q feature/clean
    Put 'clean.txt' 'later'; Commit 'More on feature/clean' 'Chris'
    G tag -a v1.1 -m 'Release 1.1'
    G push -q origin colleague/new-thing feature/clean v1.1
    G push -q origin --delete feature/old
  } finally { Pop-Location }

  Push-Location $Path
  try {
    # Service logos: remotes named by host. The host names end in .invalid: they fail at once, never ask for a password. Their branches are placed by hand.
    $fake = [ordered]@{ github = 'https://github.invalid/example/bonsai-demo.git'; gitlab = 'git@gitlab.invalid:team/bonsai-demo.git'
      bitbucket = 'https://bitbucket.invalid/example/bonsai-demo.git'; gitea = 'https://gitea.invalid/team/bonsai-demo.git'; codeberg = 'https://codeberg.invalid/example/bonsai-demo.git' }
    foreach ($name in $fake.Keys) {
      G remote add $name $fake[$name]
      G update-ref "refs/remotes/$name/main" main
      G update-ref "refs/remotes/$name/feature" feature/ahead
    }
    # Uncommitted: a change to the line the colleague also changed (pull with "stash and reapply" would conflict)
    Set-Line 'shared.txt' 5 'my own 5'
    Put 'scratch.txt' 'untracked'

    Note "Folders: this repo = $Path   server (bare) = $server   colleague's clone = $colleague"
    Note 'main: ahead 1, behind 2 (diverged). Pull shows the plan; a push is refused (non-fast-forward).'
    Note 'feature/ahead: ahead 2.  feature/behind: behind 3 (fast-forward).  feature/rewritten: ahead 1 / behind 1, the colleague amended and force-pushed.'
    Note 'feature/clean: looks in sync until you Fetch (the colleague pushed once more). Fetch also brings colleague/new-thing and tag v1.1, and with "remove gone branches" drops feature/old.'
    Note 'local-only has no upstream (Push asks where to). local-tag exists only here (push tags).'
    Note 'protected/release: Push is refused by a pre-push hook (the error message of a rejected push).'
    Note 'Local change in shared.txt line 5 and scratch.txt: Pull with "Stash and reapply" predicts a conflict, without it Git refuses.'
    Note 'Logos: origin is a local path (cloud); github, gitlab, bitbucket, gitea, codeberg show their marks. Those five are not reachable (.invalid): Fetch of "all remotes" reports them as failed, fetch origin only.'
    G branch -vv | Out-Host
    return $null
  } finally { Pop-Location }
}

# Pictures, binary, line endings and file names that are hard on tools
function Build-Files {
  Start-Repo $Path
  Push-Location $Path
  try {
    $white = @(255, 255, 255)
    Put-Bytes 'img/logo.png' (New-Png 64 48 $white @(200, 0, 0) 8 8 16)
    Put-Bytes 'img/changes-in-commit.png' (New-Png 64 48 $white @(0, 0, 200) 4 4 20)
    Put-Bytes 'img/to-delete.png' (New-Png 40 40 @(240, 240, 100) @(0, 0, 0) 10 10 10)
    Put-Bytes 'img/dot.gif' ([Convert]::FromBase64String('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'))
    $rnd = New-Object Random 42; $blob = New-Object byte[] 4096; $rnd.NextBytes($blob)
    Put-Bytes 'data/blob.bin' $blob
    Commit 'Add pictures and a binary file'

    Put-Bytes 'img/changes-in-commit.png' (New-Png 64 48 $white @(0, 160, 0) 30 20 20)
    Put-Bytes 'img/new-in-commit.png' (New-Png 96 24 @(20, 20, 60) @(255, 200, 0) 70 4 16)
    Remove-Item 'img/to-delete.png'
    $blob[0] = 255; $blob[100] = 7; Put-Bytes 'data/blob.bin' $blob
    Commit 'Change one picture, add one, delete one, change the binary'

    # Line endings: CRLF, LF, mixed, and no newline at the end
    Put-Raw 'eol/crlf.txt' (((1..30 | ForEach-Object { "crlf $_" }) -join "`r`n") + "`r`n")
    Put-Raw 'eol/lf.txt' (((1..30 | ForEach-Object { "lf $_" }) -join "`n") + "`n")
    Put-Raw 'eol/mixed.txt' "one`r`ntwo`nthree`r`nfour`nfive`r`n"
    Put-Raw 'eol/no-newline.txt' 'last line has no newline'
    Put-Raw 'eol/long-line.txt' ((('word ' * 600) + "`n") + "short`n")
    Put-Raw 'eol/empty.txt' ''
    Put 'script.sh' '#!/bin/sh', 'echo hi'
    Commit 'Add files with different line endings'
    G update-index --chmod=+x script.sh
    Commit 'Make script.sh executable (mode change only)' -Staged

    # Odd names: spaces, umlauts, CJK, characters that are patterns or options for Git and the shell
    $odd = @('with space.txt', "$([char]0xFC)ml$([char]0xE4)ut $([char]0xDF).txt", "$([char]0x65E5)$([char]0x672C)$([char]0x8A9E).txt", '[brackets].txt', '#hash.txt', 'a&b.txt', '100%.txt',
             "'quotes'.txt", '-dash.txt', '!bang.txt', '{braces}.txt', '$dollar.txt', '@at.txt', 'a,b;c.txt', '.hidden', 'deep/er/folder with space/file.txt', "caf$([char]0xE9)/cr$([char]0xE8)me.txt")
    if ($env:OS -ne 'Windows_NT') { $odd += '*star*.txt', 'what?.txt', 'back\slash.txt' }   # not allowed in Windows file names
    foreach ($o in $odd) { Put $o "content of $o" }
    Commit 'Add files with odd names'
    G mv 'with space.txt' 'renamed with space.txt'
    Put 'renamed with space.txt' 'content of with space.txt', 'edited after the rename'
    Commit 'Rename and edit a file with a space'

    # Open changes: one of each kind
    Put-Bytes 'img/logo.png' (New-Png 64 48 $white @(200, 0, 0) 36 20 16)     # modified picture
    Put-Bytes 'img/staged-new.png' (New-Png 32 32 @(0, 0, 0) @(255, 255, 255) 8 8 16)   # new picture, staged below
    G add img/staged-new.png
    Remove-Item 'img/dot.gif'                                                  # deleted picture
    $blob[5] = 99; Put-Bytes 'data/blob.bin' $blob                              # modified binary
    Put-Raw 'eol/crlf.txt' ((Get-Content -Raw 'eol/crlf.txt') -replace 'crlf 10', 'crlf TEN' -replace 'crlf 25', 'crlf 25 changed')
    Put-Raw 'eol/lf.txt' ((Get-Content -Raw 'eol/lf.txt') -replace '(?m)^lf 3\r?$', 'lf THREE' -replace 'lf 28', 'lf 28 changed')
    Put-Raw 'eol/mixed.txt' "one`r`nTWO`nthree`r`nfour`nFIVE`r`n"
    Put-Raw 'eol/no-newline.txt' "last line has no newline, now with more text`n"
    Put-Raw 'eol/empty.txt' "not empty any more`n"
    Put-Bytes 'new-binary.dat' ([byte[]](0, 1, 2, 0, 255))                       # untracked binary
    Put 'untracked folder/new file.txt' 'untracked, with a space'
    Put "$([char]0xFC)ntracked.txt" 'untracked with an umlaut'

    Note 'Images: Local Changes has logo.png (modified), staged-new.png (new, staged), dot.gif (deleted); commit "Change one picture..." shows changed, new and deleted pictures (Side-by-Side, Swipe, Onion Skin).'
    Note 'Binary: data/blob.bin changed in a commit and locally, new-binary.dat untracked: "binary file" without hunks.'
    Note 'Line endings: eol/crlf.txt, lf.txt, mixed.txt, no-newline.txt, long-line.txt (3000 chars), empty.txt: stage single hunks and lines (git apply with CRLF).'
    Note 'Names: umlauts, CJK, spaces, [brackets], -dash.txt, quotes, $dollar and more (git quotes non-ASCII paths: they must show up readable). Rename + edit with a space in the commit list.'
    Note 'Mode: the commit "Make script.sh executable" changes only the file mode.'
    G log --oneline --graph --all | Out-Host
    G status --short | Out-Host
    return $null
  } finally { Pop-Location }
}

# A tiny repo: interactive rebase, stashes, checkout with local changes
function Build-Small {
  Start-Repo $Path
  Push-Location $Path
  try {
    Put 'notes.txt' 'notes'; Commit 'Add notes' 'Ada'
    Put 'todo.txt' 'todo 1'; Commit 'Add todo lsit' 'Ada'
    Put 'readme.txt' 'readme'; Commit 'Add the readme' 'Emile'
    Put 'todo.txt' 'todo 1', 'todo 2'; Commit 'Fill the todo list' 'Ada'
    Put 'readme.txt' 'readme', 'more'; Commit 'Extend the readme' 'Emile'
    Put 'notes.txt' 'notes', 'more notes'; Commit 'More notes' 'Ada'
    Put 'todo.txt' 'todo 1', 'todo 2', 'todo 3'; Commit 'Third todo' 'Ada'
    Put 'notes.txt' 'notes', 'more notes', 'even more'; Commit 'Even more notes' 'Ada'

    # topic: six commits to squash, fix up, reword, drop and reorder (c3 builds on c2: swapping them conflicts)
    G checkout -q -b topic main~3
    Put 'a.txt' 'a1'; Commit 'c1: add a.txt' 'Grace'
    Put 'a.txt' 'a1', 'a2'; Commit 'c2: extend a.txt' 'Grace'
    Put 'a.txt' 'a1', 'a2', 'a3'; Commit 'c3: extend a.txt again (depends on c2)' 'Grace'
    Put 'b.txt' 'b1'; Commit 'c4: add b.txt' 'Grace'
    Put 'scratch.txt' 'wip'; Commit 'WIP try something' 'Grace'
    Put 'b.txt' 'b1', 'b2'; Commit 'c6: fix typo in b.txt' 'Grace'

    # Stashes of different kinds
    G checkout -q main
    Put 'notes.txt' 'notes', 'more notes', 'even more', 'stashed line'
    Tick; G stash push -q -m 'tracked change'
    Put 'draft.txt' 'new file'; Put 'todo.txt' 'todo 1', 'todo 2', 'todo 3', 'todo 4 (stashed)'
    Tick; G stash push -q -u -m 'with an untracked file'
    Put 'readme.txt' 'readme', 'more', 'staged edit'; G add readme.txt; Put 'notes.txt' 'notes', 'more notes', 'even more', 'unstaged edit'
    Tick; G stash push -q -m 'staged and unstaged'
    G checkout -q topic
    Put 'b.txt' 'b1', 'b2', 'stashed on topic'
    Tick; G stash push -q -m 'made on topic'

    # other: a branch whose a.txt differs, to check out with local changes
    G checkout -q -b other
    Put 'a.txt' 'OTHER a1', 'a2', 'a3'; Commit 'other: change the first line of a.txt'
    G checkout -q topic
    Put 'a.txt' 'a1', 'a2', 'a3', 'local edit'           # conflicts when applied on other
    Put 'b.txt' 'b1', 'b2', 'local edit in b'             # harmless
    Put 'scratch2.txt' 'untracked'

    Install-Hook 'commit-msg' @('#!/bin/sh', 'if head -n 1 "$1" | grep -qi "^wip"; then', '  echo "commit-msg hook: messages starting with WIP are not allowed" >&2', '  exit 1', 'fi')

    Note 'Interactive rebase: on topic, rebase interactively onto main: squash c2 into c1, fix up c6 into c4, drop "WIP try something", reword, reorder.'
    Note '  Swap c2 and c3 -> conflict. Reword a commit to start with "WIP": the commit-msg hook refuses and the rebase waits (Resolve, then Continue).'
    Note '  Also on main: "Add todo lsit" has a typo to reword; commits touch three files.'
    Note 'Stashes (4): "tracked change", "with an untracked file", "staged and unstaged" (made on main), "made on topic".'
    Note 'Checkout with local changes (on topic, a.txt and b.txt edited, scratch2.txt untracked): check out other -> the question says a.txt would conflict;'
    Note '  check out main -> Git would refuse (a.txt is deleted there). Choose leave, stash and reapply, or discard.'
    G log --oneline --graph --all | Out-Host
    G status --short | Out-Host
    G stash list | Out-Host
    return $null
  } finally { Pop-Location }
}

# ---------------------------------------------------------------- run

if (Test-Path -LiteralPath $Path) { Reset-Folder $Path } else { New-Item -ItemType Directory -Force $Path | Out-Null }
Remove-Sibling "$Path-remote.git"
try {
  $null = switch ($Scenario) {
    'classic'   { Build-Classic }
    'history'   { Build-History }
    'conflicts' { Build-Conflicts }
    'sync'      { Build-Sync }
    'files'     { Build-Files }
    'small'     { Build-Small }
  }
} finally {
  Remove-Item Env:GIT_AUTHOR_NAME, Env:GIT_AUTHOR_EMAIL, Env:GIT_COMMITTER_NAME, Env:GIT_COMMITTER_EMAIL, Env:GIT_AUTHOR_DATE, Env:GIT_COMMITTER_DATE -ErrorAction SilentlyContinue
}

Write-Host ''
Write-Host "Scenario '$Scenario' ready. Open this folder in VS Code and click Bonsai in the status bar:"
Write-Host "  $Path"
foreach ($n in $script:notes) { Write-Host "  $n" }
