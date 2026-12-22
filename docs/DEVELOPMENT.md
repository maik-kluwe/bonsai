# Developing Bonsai

How to build, test and release the extension, and how each feature behaves. The [README](../README.md) is the introduction for users.

- [Getting started](#getting-started): build, Makefile, scripts
- [Code layout](#code-layout)
- [Tests](#tests)
- [Checking the interface in a real VS Code](#checking-the-interface-in-a-real-vs-code)
- [Releasing](#releasing)
- [How Bonsai behaves](#how-bonsai-behaves): what each feature does, what it refuses and what it keeps safe

## Getting started

```bash
npm install
make test
make build
```

All everyday commands go through the Makefile (it needs GNU Make; on Windows `winget install ezwinports.make` works):

| Target | What it does |
|---|---|
| `make test` | Compiles and runs all tests; the integration tests create temporary Git repos. About 2 to 3 minutes on Windows, under 1 minute on Ubuntu (starting Git processes is slow on Windows). Start it in the foreground with a generous timeout (10 minutes) |
| `make test-file FILE=pull` | Compiles and runs one test file, `src/test/pull.test.ts` here |
| `make coverage` | Runs the tests and prints the line coverage per file for `src/` and `media/`, see [Tests](#tests). Takes as long as `make test` |
| `make mutate FILE=... FROM=... TO=... TESTS="a b"` | Checks that tests notice a bug, see [Tests](#tests) |
| `make build` | Runs the tests, then packages the extension into `build/bonsai-git-<version>.vsix`. Install it with *Extensions: Install from VSIX…* |
| `make screenshots` | Retakes the README images in `images/`, see below. Needs a `make build` first |

Without Make: `npm run compile` compiles, `npm test` tests, `npm run package` packages.

To try the extension without installing it, open the folder in VS Code and press **F5** (Extension Development Host). Then click **Bonsai** in the status bar, use the button at the top of the Source Control view, or run **Bonsai: Open Bonsai** from the Command Palette.

### Scripts

| Script | Purpose |
|---|---|
| `scripts/make-icon.py` | Draws `media/icon.png` from the icon shapes, see below |
| `scripts/new-bonsai-testrepo.ps1` | Builds test repos for trying things out by hand: `-Scenario classic` (default), `history`, `conflicts`, `sync`, `files`, `small` or `all`, see below |
| `scripts/reload-vscode.ps1` | Reloads all open VS Code windows, e.g. after installing a fresh `.vsix` |
| `scripts/mutate.mjs` | The tool behind `make mutate` |
| `scripts/screenshots/` | Retakes the README images, see below |
| `scripts/recordings/` | Records the demo GIFs `images/demo-*.gif`, see below |

PowerShell scripts need `-ExecutionPolicy Bypass` on a system that blocks scripts, e.g. `powershell -ExecutionPolicy Bypass -File scripts/reload-vscode.ps1`.

### Test repos

`scripts/new-bonsai-testrepo.ps1 -Scenario <name>` builds a repo in the temp folder and prints where it is and what to try. `history`: many lanes, merges, tags and authors, and 1200 commits on one branch for "load more". `conflicts`: branches ready for merge, rebase, cherry-pick, revert and a stash that conflicts; nothing is started. `sync`: a bare server and a colleague who pushed, so branches are ahead, behind or diverged, Fetch has news, a hook refuses one push, and the remotes show the service logos. `files`: changed, new and deleted pictures, binary files, CRLF, LF and mixed line endings, odd file names. `small`: a tiny repo for interactive rebase, stashes and checking out with local changes. Without `-Scenario` you get the classic all-in-one repo; `all` builds every scenario.

### README images

`scripts/screenshots/new-repo.ps1` builds a demo repo, `scripts/screenshots/take.ps1` starts a separate VS Code with a clean profile (it never touches your own window), drives it with mouse and keyboard and photographs it. Don't use the mouse or keyboard while it runs, that takes about a minute.

`scripts/recordings/record.ps1` (`make recordings`, or `make recordings ONLY=pull,rebase`) records the demo GIFs `images/demo-<name>.gif` in the same kind of separate VS Code, filmed with ffmpeg. Run `npm run package` first, and add `-Fresh` after packaging a new version. It takes over the primary screen for about 10 minutes and stops before any key stroke or click if the separate VS Code is not the window in front. When the interface moves, change the coordinates in the clip and check the result with `ffmpeg -i images/demo-x.gif -vf fps=1,tile=3x4 sheet.png`.

### Icon

`media/icon.svg` is the source and the editor tab icon. `python scripts/make-icon.py` draws the same shapes into `media/icon.png` (needs Pillow), which the extension manifest requires as PNG. `media/activitybar.svg` is the same shapes in one colour for the Activity Bar. Change all three when the shapes change.

## Code layout

`src/extension.ts` is the entry point. The rest of `src/` is in five folders:

| Folder | Holds |
|---|---|
| `src/views` | The VS Code side of what you see: the Bonsai tab, the details tab, the view in the Activity Bar, the rebase window, and their HTML pages |
| `src/window` | What one Bonsai window does: the controller that owns the state, message handling, the flows (pull, checkout, discard …), questions, routing between the views, the activity log |
| `src/git` | Everything that talks to Git: the service, the process runner, parsers, merge, diff, images, rebase, operations, leftovers of a rebase or pull |
| `src/data` | What the views show: the data packet (snapshot), the graph lanes, service logos, avatars |
| `src/shared` | Paths and translations (`package.nls*.json` holds the texts of the manifest) |

`media/` holds the code that runs inside the web pages (plain JavaScript, one file per window or part, plus `main.css`) and the icons. Tests are flat in `src/test/`.

## Tests

`make test` runs three kinds of tests, all in `src/test/`:

- **Unit tests** for logic without Git: parsers, the state of the dialogs (the `media/*.js` files run in Node), menus. Where a test needs a repository it uses `TestRepo`; flows run in `FlowHarness`.
- **Integration tests** with real temporary Git repositories: one flow at a time, from the message of the view to the result in Git.
- **Scenario tests** (`scenario.*.test.ts`, one file per section of the README): the real page runs in jsdom, the test clicks what a user clicks, the real handlers work on a real repository (with a server and a colleague who pushes where needed), and the test reads the page and Git. They see what the view says and does, not how it looks, and they leave out VS Code's own dialogs and the Git extension. The path of a message is the same code the controller runs. They replace small dialog tests: one scenario per behaviour, with several assertions per repository.

The `*.safety.test.ts` files keep edge cases that once went wrong: a stash list that moved, a plan that went stale, a hook that refuses a message, file names that are patterns, bytes that are not UTF-8, a switch of the repository while work for the old one is on its way.

To check that a test notices a bug, break the code on purpose with `make mutate`, for example `make mutate FILE=src/git/diff.ts FROM='old text' TO='new text' TESTS="diff scenario.staging"`. It replaces the text, runs the named compiled tests, reports `KILLED` or `SURVIVED` and restores the file with `git checkout`, so the file must be clean in Git. Check this before deleting a small test that a scenario is meant to replace.

`make coverage` (`scripts/coverage.mjs`) runs all tests, or only some (`make coverage TESTS="out/test/pull.test.js"`; `node scripts/coverage.mjs --lines` also lists the lines that did not run) and prints lines run per file, then the totals for `src/`, `media/` and both. The scripts of `media/` run inside jsdom, where Node's own coverage report does not see them, so `src/test/dom.ts` runs each one under its file name and the script reads V8's raw coverage of all test processes. A line counts as run when any code on it ran, as in Node's report; only files that some test loads show up for `src/`. The target is to keep the total above 95 % and to look at every file that falls clearly below it; what only a real VS Code can show (the look, native dialogs, the Git extension itself) is not in the number, see [Checking the interface in a real VS Code](#checking-the-interface-in-a-real-vs-code).

CI (`.github/workflows/test.yml`) runs on Windows and Ubuntu. Mind path separators, line endings and file modes: hook files in test repos need `chmod 755`. Write test code with the editor tools rather than scripts that put `\n` into TypeScript strings, which turns into real line breaks.

### Git quirks that matter here

- `git merge` and `git rebase` with `--autostash` end with exit code 0 even when bringing the stash back conflicts (only a note on stderr). Bonsai treats unmerged files after such a run as a stop on conflicts.
- `git stash create` together with `git merge-tree --write-tree` predicts conflicts without changing the repository. Pull and checkout use it for their warnings.

## Checking the interface in a real VS Code

- Start an isolated instance with its own `--user-data-dir` and `--extensions-dir` in the temp folder, and install the `.vsix` from `build/` there (delete its `ext` folder after packaging a new one). `scripts/reload-vscode.ps1` and `scripts/screenshots/` show the principle.
- Open Bonsai by clicking **Bonsai** in the status bar; the Command Palette entry proved unreliable there.
- Leave the main window alone while a native dialog is open, or key strokes land in the wrong window.
- Build test repos in the temp folder; do not use real ones.

## Releasing

A release is a tag. `.github/workflows/test.yml` runs the tests on Windows and Linux for every push to `main` and every pull request. `.github/workflows/release.yml` runs when a tag `v*` is pushed, and publishes the version in `package.json` to the Marketplace and attaches the same `.vsix` to a GitHub release. Before it publishes anything it checks that the tag is on `main`, that tag and `package.json` agree (`v0.2.0` against `0.2.0`) and that the tests pass; it publishes the file it has just built and does not build twice.

To release:

1. Write the section for the new version at the top of `CHANGELOG.md`, from the point of view of a user: what they can do now, not which tests were added. `vsce` packs the file and the Marketplace shows it as the *Changelog* tab.
2. Raise the version: `npm version <x.y.z> --no-git-tag-version`, commit (with the changelog).
3. Tag that commit and push both: `git tag v<x.y.z>`, `git push origin main v<x.y.z>`.
4. Approve the run under *Actions* (the job waits for the environment `production`).

Never give `vsce publish` a version argument in CI: `vsce publish minor` changes `package.json`, commits and tags on its own.

A pushed tag stays as it is. A version number that was used is final on the Marketplace: if a release fails before the upload, the next patch version follows.

Watching a release without a browser: `gh run list`, `gh run watch`, `gh run view --log`. The public `extensionquery` API of the Marketplace (filter type 7, the extension name) shows what is published; a new version appears there only after a review of a few minutes.

One-time setup:

- In the repository settings, create the environment `production` and add yourself as a required reviewer.
- On https://marketplace.visualstudio.com/manage, open the publisher, choose *Trusted Publishing* and create a policy: repository owner `maik-kluwe`, repository `bonsai`, workflow `release.yml`, environment `production`. There is no token to store: the workflow trades a short-lived GitHub OIDC token for a Marketplace credential (`vsce publish --oidc`). Personal access tokens of Azure DevOps stop working on 1 December 2026, which is why the workflow does not use one. For a private repository the workflow has to run within 48 hours of creating the policy.

This works: v0.2.2 went to the Marketplace with `--oidc` together with `--packagePath`, for a publisher owned by a person. Should it fail at that step one day, the fallback is to publish straight from the checkout (`vsce publish --oidc`), which the version check in front of it keeps safe.

## How Bonsai behaves

What each feature does from the user's side, including what it refuses, what it asks and what it keeps safe.

### Windows and views

- **Bonsai tab.** One editor tab with the graph, the sidebar, the details pane and the toolbar. It opens from the status bar, from the button in the Source Control view or from the command **Bonsai: Open Bonsai**. It can move to another window and back, and survives a reload of VS Code with its content: the repository, filter, selected commit, scroll position, open tab, folders of the sidebar and the drafts of the commit messages all stay. While the tab is hidden Bonsai does not read the repository on its own; it catches up when the tab shows again.
- **Branches view in the Activity Bar.** The list of branches, remotes, tags and stashes as a view of its own (container "Bonsai"). It shows the repository of the Bonsai tab and has no repository dropdown. A click on a ref shows it in the Bonsai tab (opening or raising the tab, without taking the focus from the list); "Local Changes" and "Commits" at the top switch the tab to that view. A double-click checks out. The right-click menu is the one of the sidebar, without entries that need a window of the tab: "Push…" of a branch is left out, and so is dragging a branch onto another. Questions and dialogs of its actions (a checkout question, a pull window, a name to type) appear in the Bonsai tab, which is brought to the front for that. While the view can be seen, the tab hides its own sidebar and gives the room to the graph. The filter and open folders of the view are kept apart from those of the tab.
- **Details tab.** The button left of the arrow of the details pane moves the details into a tab of their own, "Bonsai: Details", beside the graph (it can go to another window or monitor). It follows the commit or stash selected in the graph; a click on a parent hash there selects that commit in the graph. The pane under the graph then shows only its tab row with a note and "Show here", which closes the tab and brings the details back. Local Changes stay in the graph. The tab shows initials only, no Gravatar pictures. When the Bonsai tab is closed the details tab empties.
- **Details pane.** The tabs "Commit" and "Changes" at the bottom of the graph view. The arrow folds the pane down to its tab row (remembered); clicking a tab of a folded pane opens it. Without a selected commit, the pane shows only the greyed tab row and a short note, and the list gets the whole height.
- **Several repositories.** Bonsai starts with the repository of the file in the active editor, else the first workspace folder that has one, else the one selected in Source Control; it follows that selection until you pick one in the dropdown. Switching (dropdown, Source Control, the shown repository closed) closes every window, question and menu of the old repository and empties the graph, selection and details; nothing started for the old repository can act on the new one, and a message that was already on its way is dropped with a warning. A flow that runs keeps working in the repository it started in. The Activity popup stays, and its entries name their repository. The draft of the commit message (subject, description, Amend) is kept per repository, as in Fork. A message pre-filled by a merge or a refused rebase message starts over with a switch.
- **Repositories in the Activity Bar view.** The name of the repository at the top of the view is a button that opens a menu of all open repositories: the one shown has a check, a click on another one shows it (as the dropdown of the Bonsai tab does; a click on the one shown does nothing). "Add repository…" at the end opens a folder dialog. If the folder is a Git repository, or lies inside one, Bonsai opens it (it also appears in Source Control) and shows it; an already open one is only shown, and one closed earlier opens again. A folder that is in no repository gives a message ("No Git repository found in …") and changes nothing. The ✕ at the end of a repository closes it like "Close Repository" in Source Control: it disappears from Bonsai and from Source Control, while the folder stays on disk and in the workspace. If it has local changes (untracked files included), a rebase under way, a running action or an open question, Bonsai asks first ("Close it anyway?"); otherwise it closes at once. Closing the one shown shows another open one, closing the last leaves the view with "No repository is open." and a button to add one. A repository that was closed can be added again the same way. A very long repository name is cut to one line in the menu (the full path is the tooltip). The Bonsai tab has no such menu; its dropdown switches only.
- **Language.** German when VS Code is set to German, otherwise English. Git terms stay in English.
- **Errors** of the host show in a line at the bottom, above every window, with ✕ to close it. If a read fails (a commit's details, the merge dialog), the error also reaches the pane or dialog waiting for it, so nothing waits forever.
- **Escape** closes one thing at a time, the topmost first: the menu, then a question, a dialog, and last the Activity popup. A switch of the repository closes them all.
- **Menus by keyboard.** In every right-click and dropdown menu (sidebar, graph, details tab, repositories) the arrow keys move the mark, Home and End jump to the first and last entry, Enter or Space chooses, Escape closes; the mark wraps around at both ends. The focus returns to the button that opened the menu (unless the choice opens a window that takes it). A menu opened by keyboard on the repositories button has its first entry marked. A repository can be closed with the ✕ by mouse only.
- **Double click after a window.** If the first click of a double click closes a window or a menu, the second click is ignored instead of landing on the row or file underneath.

### Graph and sidebar

- **Graph** over all refs, with lanes. Dates show as "Today"/"Yesterday", otherwise absolute. How many lanes show depends on the width of the panel (3 to 24); the commit message keeps at least 150 px, and a commit further to the right gets its dot as a dashed ring at the edge. The badges of a commit are cut when they do not fit; the tooltip names every ref.
- **Paging.** `bonsai.maxCommits` (default 1000) is the page size. Scrolling to within 40 rows of the end loads the next page of that size; the order stays stable. While the filter box is used, the rest of the history loads page by page, so the filter also finds old commits. With git/git, 20,000 commits run smoothly; all 85,988 are untested.
- **Filter box.** Finds by message, author or hash. Enter and Shift+Enter jump to the next and previous match (without a selection, Shift+Enter starts at the bottom). From Local Changes, Enter switches to the commit list, as in Fork. ↑/↓ move through the list.
- **Avatars.** Every author gets a round avatar: initials on a colour that depends on the email address, generated locally. With `bonsai.gravatar` (off by default) Gravatar pictures cover the initials; that sends the SHA-256 of each author's email address to gravatar.com. The setting takes effect when Bonsai is reopened.
- **Auto-fetch** follows VS Code's `git.autofetch` and `git.autofetchPeriod`. The view refreshes itself on every change of the repository.
- **Sidebar.** Branches (with ↑/↓ counters; a yellow triangle on the icon, here and in the graph, marks a branch whose remote branch was deleted), remotes, tags and stashes as a folder tree (`origin/feat/fe-13` becomes origin › feat › fe-13), with a filter field. Folders are collapsed and remember their state, except the way to the current branch: it opens when a repository is first shown and whenever the current branch changes (not the "Branches" group itself if you collapsed it). A refresh leaves it alone, so a folder you closed stays closed. A detached HEAD opens nothing. While filtering, folders with matches expand. Remote logos come from the host name of the remote (GitHub, GitLab, Bitbucket, Gitea, Codeberg, else a cloud); the address itself, which may carry a token, is never sent to the page.
- **Click and double-click.** A click jumps to the commit. A double-click checks out; for a remote branch that means a tracking branch (a remote named `up/stream` works). A double-click on a commit in the graph checks out the branch that points at it (local branches first, then remote branches without a local one; never the checked-out branch or `origin/HEAD`); with several candidates a small menu asks which. A commit without a branch, a stash and the Local Changes row do nothing. A detached HEAD is entered through the context menu only.
- **Right-click menu of a ref.** Checkout, create branch or tag (lightweight), merge, rebase, interactive rebase onto it, Push (the push dialog; on a tag a question for the remote), Pull on the checked-out branch, Fast-forward on another branch that is only behind its upstream (no checkout), Pull into on a remote branch (the pull window with that branch), Rename, Tracking (remove the upstream or choose another remote branch), Copy name, Delete. Deleting a local branch asks first, offers to delete its remote branch too and warns when commits would be lost (counted as what no other ref reaches). A remote branch is deleted on the server. A tag can be deleted locally or also on a remote.
- **Right-click menu of a commit.** Checkout (a branch on it, or detached), Create branch or tag, Merge, Rebase onto here, Interactive rebase from here, Cherry-pick, Revert, Reset, Save as patch (not on merge commits), Compare with local changes (a multi-file diff, untracked files included), copy hash, message or commit info. Cherry-pick and Revert are offered only for commits with exactly one parent, and Cherry-pick not on HEAD itself.
- **Drag a branch** (sidebar entry or badge in the graph) onto another one, or onto the row of HEAD. If one of the two is the current branch, a menu offers "Merge 'x' into 'main'…" and "Rebase 'main' onto 'x'…" with the usual dialogs; any other pair is not a drop target. Tags and stashes cannot be dragged.
- **New branches.** A branch created from the toolbar or a menu is marked in the sidebar once it is in the data; its group and the folders above it open, and in the graph its commit is selected.

### Toolbar

Fetch, Pull and Push (each opens a dialog), Branch, Stash and Activity. Ahead/behind shows as a badge. While no repository is open, Fetch, Pull, Push, Branch, Stash, Refresh and the filter fields are greyed out; Activity stays on. In that state the Bonsai tab hides the navigation, the sidebar, the graph and the commit box, and shows "No repository is open." in the middle with an "Add repository…" button (the same folder dialog as in the Activity Bar view); the toolbar, Activity and the repository dropdown stay. With a repository again, everything is back as it was, and a commit message typed before stays. The Stash button has a dropdown: apply one of the recent stashes, or save a snapshot (stash and apply again at once). A snapshot without local changes saves and applies nothing; an information message says so.

### Activity

The "Activity" button opens a popup with what Bonsai did in this session, newest first: one entry per action ("Stage 1 File", "Commit", "Merge" …) with time and result on the left, and on the right the Git commands it ran and what they printed, conflict messages and errors included (links are clickable). Only commands that change something are listed. Steps that go through the VS Code Git API (stage, commit, fetch, pull, push, checkout, stash) show no command line, because the API does not report one; the popup says so. An action that stops on a conflict (a pull that rebases or merges, a merge, a cherry-pick, a revert, a rebase, an interactive rebase, an applied stash) is marked "stopped, waiting for you" in orange, not "succeeded"; resolving and continuing, or aborting, adds an entry of its own. A cancelled dialog leaves no entry; auto-fetch is not logged. The log holds the last 100 entries and lasts until the window reloads.

### Local changes

They appear as a dashed row above HEAD and as an entry at the top of the sidebar. A click opens the Changes view: Unstaged and Staged on the left, the diff of the selected file on the right with hunk actions (stage, unstage, discard), Open, and VS Code diff. Below sits the commit box: subject, description, Amend, Ctrl/Cmd+Enter, and a list icon next to the subject that offers earlier commit messages for reuse.

- **Files.** Multi-select with Ctrl/Cmd, Shift and Ctrl/Cmd+A; arrow keys move through the lists and show each diff. "Stage" and "Unstage" above the list act on the selection; a double-click does the same for that file. Right-click: Stage or Unstage, Discard, Stash, Open file, VS Code diff, Copy path.
- **Lines.** Click a changed line to mark it (Ctrl/Cmd toggles, Shift marks a range within the hunk) or drag from one row to another, then use "Stage lines", "Discard lines" or, in the staged diff, "Unstage lines". Added, deleted and untracked files offer whole hunks only, since a single line has no second state to move to there.
- **New (untracked) files** have one hunk whose "Stage" and "Discard" act on the whole file; Discard asks and uses the trash, as the file menu does. Empty and binary new files have no buttons.
- **Open at a line.** Right-click a line of a hunk for "Open in editor at line n" (in the staged diff "Open in editor at this line", because the line number there counts in the index and may differ in the file). An added or unchanged line opens at its number, a removed one where it stood. Deleted files, conflicts and binary diffs have no such menu.
- **Discard** runs Git itself and takes file names literally, so `[ab].txt` does not also hit `a.txt` and `b.txt`. Tracked files go back to the index (staged changes stay), submodules to their recorded commit, untracked files to the trash. If the trash is switched off (`git.discardUntrackedChangesToTrash`, a remote window), untracked files are deleted and only after a second question when the trash fails. The question names the trash or the deletion when new files are among the paths. Files that are only staged or in conflict are left alone.
- **Exact bytes.** Hunks and lines are applied byte for byte, so a file in Latin-1 or CP1252 keeps its bytes. It works with `diff.noprefix`, an external diff tool or a textconv driver. Where textconv shows other text than the file holds, Bonsai takes the hunk from the real content only if it has the same place and shape; otherwise it refuses and suggests staging the whole file. All file names are taken literally.
- **Stash chosen files.** Right-click marked files, then "Stash n Files…". A dialog lists every changed file with the marked ones ticked, plus an optional message. A stash takes both the staged and the unstaged change of a file, and new files stay untracked. Staged changes of unticked files stay in place but are also part of the stash. The entry is hidden while a merge, cherry-pick, revert, rebase or unresolved conflict is running.

### Merge, cherry-pick, revert and conflicts

- **Dry run.** Before Merge, Cherry-pick or Revert starts, a dry run names the files that would conflict. With expected conflicts they still start and the banner takes over. Two variants are refused then, because Git leaves nothing to show or abort: Squash, and a Cherry-pick that does not commit.
- **Options.** Merge offers Default (fast-forward if possible), No fast-forward, Squash and Don't commit. Cherry-pick offers "Commit the changes" and "Append origin". Revert asks whether to commit.
- **Banner.** While a merge, cherry-pick, revert or rebase waits ("Merging branch 'x' into 'y'", "Cherry-picking commit 'x'", "Reverting commit 'x'", "Rebasing 'x', commit 2 of 5"), a banner shows the number of open conflicts with Resolve and Abort (a rebase also has Continue, once no conflict is left, and Skip). Abort asks first; its buttons say what they do ("Abort merge" / "Back", "Merge abbrechen" / "Zurück"), so that in German the two are not both "Abbrechen". The commit message is pre-filled from the merge, and Commit works only at 0 conflicts.
- **Unresolved conflicts without an operation.** A stash apply with conflicts leaves no marker in Git (a `git stash pop` in a terminal neither). Any unmerged file without a running operation shows as "Unresolved conflicts" with the same cards, the commit box blocked and the stash kept. There is nothing to abort, so the banner offers "Discard all changes" (after a confirmation) instead of Abort.
- **Conflict window.** Whenever an operation stops on conflicts (merge, cherry-pick, revert, rebase, pull, stash apply, checkout with stash), a window lists the files and what Git printed, and "Resolve conflicts" switches to Local Changes.
- **Resolving a file.** A conflicted file shows two cards, theirs on the left, ours on the right. Tick both for **Merge** (Bonsai's dialog) and **Merge in VS Code**. With one side ticked the button reads "Choose <Branch>": the file is resolved with that side and staged, or removed if that side deleted it. The file's context menu offers the same.
- **Merge dialog.** Theirs and ours side by side with the result below. Undisputed changes are merged by Git, so only real conflicts are listed. Jump between conflicts, take one side per block, or edit the result (while markers remain, "Resolve" stays disabled). The window takes the focus, can be closed while it loads, and closing never asks. It is not available for deleted sides, binary files, non-UTF-8 files and files over 5000 lines; those offer "Choose" and "Merge in VS Code". Mixed line endings are normalized in the dialog.

### Checkout

Checking out (double-click, menu, drag) switches at once when there are no tracked local changes, or when files are unmerged (Git then says why it refuses). Otherwise Bonsai asks what to do with the changes, and says beforehand which changed files the other side has differently and which would conflict when reapplied (worked out without touching anything). The question ends without effect if you close it, switch the repository or another question comes.

- **Don't change:** a plain checkout; Git refuses if it would overwrite a change.
- **Stash and reapply:** stashes, checks out, reapplies the stash with its staged part where it fits there, and drops it. If the checkout fails, the changes go straight back. After conflicts the stash is kept and the conflict window opens. This choice is remembered for the next checkout.
- **Discard:** a forced checkout. If it would also overwrite untracked files that the other side tracks, nothing happens. Never remembered; a line warns.

### Fetch and Pull

**Fetch** opens a small dialog: a remote and the box "Fetch all remotes" (ticked, the list is then off). It always prunes, so remote branches that are gone on the server disappear here too. Stored sign-ins work.

**Pull** opens a window at once, without fetching, and shows what Git would do before it does it. What it shows is what Bonsai already knows: the remote branches as your last fetch left them. Fetching is your own step (the Fetch button) or part of the pull itself:

- **What it looks at.** Nothing is fetched to open the window, so it opens at once, also without a network. It shows how many commits are new as of the last fetch (the numbers say so, and "nothing new" is worded as "as of the last fetch", never as "up to date"; Pull stays available then, because the pull asks the server), which files have local changes, which of those the incoming commits touch (Git refuses a merge because of them; a rebase refuses any local change), and whether the changes would conflict when stashed and reapplied. The last one is a good guess, not a promise, when the branches have diverged; with unmerged files or with no common history there is no prediction. Git then refuses the merge ("refusing to merge unrelated histories"), and a rebase replays all commits of the branch.
- **Choosing the source.** Two lists, Remote and Branch, and "Into <branch>". It starts at the upstream; picking another remote or branch looks again at what is known (still no fetch), with Pull off and "Loading…" until then; a second choice made meanwhile is looked at next. The tracking is never changed. Another remote keeps a branch only if it has one with the name of the current branch; otherwise Pull stays off. If the choice cannot be read, the user is told, the dialog stops waiting and Pull stays off. The choice is not kept; every dialog starts at the upstream.
- **Start without an upstream.** A branch without an upstream, or one whose upstream is gone on the server, gets the window with no branch chosen and Pull off, on `origin` else the first remote (an upstream that is gone, as far as the last fetch knows, shows its remote, with a line that says it is gone; one that was deleted on the server since then is found out by the pull, which says the branch no longer exists). A detached HEAD or a repository without a remote gets a message.
- **The two boxes.** "Rebase instead of merge" and "Stash and reapply local changes" start as you left them at your last pull (kept for all repositories). The first time the rebase box follows `branch.<name>.rebase` / `pull.rebase` (a plain `true`; `merges` and `interactive` count as merge) and the stash box is off. A line under the boxes says what to expect: the pull would be refused because of local changes, a conflict is expected on the way back, or the changes come back cleanly. Leaving the stash box off where it is needed only warns.
- **Running it.** Pull fetches the remote first (with prune, as Fork does; every pull asks the server, also right after a Fetch). It refuses if another branch is checked out by now or the remote branch is gone. Then it merges or rebases (with autostash if ticked). Because the window did not know what the fetch brings, Git can still refuse a merge that the window did not warn about; it says why and the local changes stay where they were. When the stash cannot be reapplied, Git exits successfully with only a note, so Bonsai counts unmerged files after an autostash run as a stop on conflicts: the stash stays, the conflict window opens and the "Unresolved conflicts" banner shows the files. Staged files are staged again afterwards, as after a rebase. When a merge with autostash stops on conflicts, Git brings the stash back unstaged once the merge is committed or aborted; Bonsai stages the files again after a commit in its own commit box and after Abort. A merge committed in a terminal gets the stash back unstaged only.
- **Entry points.** The toolbar, "Pull <upstream>" on the checked-out branch, and "Pull into" on a remote branch (the window opens with that branch chosen).

When the Git extension fails, it only says "Failed to execute git"; the error Bonsai shows is what Git printed (stderr, else stdout, the last ten lines).

### Push

The Push button opens a dialog: branch (the current one first; at a detached HEAD the first branch, as in Fork), target ("default" for the upstream, "new" per remote for a branch without one, then the branches already on the remotes), "Create tracking reference" (only without an upstream, ticked), "Push all tags" and "Force push" (`--force-with-lease`). Fork's "Custom…" target is not there yet.

- **Server answer.** The push runs through the Git command line so that Bonsai can show what the server answered. If it created the remote branch and the server printed something, a window shows the whole output with clickable links (the merge request link of GitLab or GitHub). Otherwise nothing opens; the Activity popup keeps the output either way. Pushes of a single ref (delete a remote branch or tag, push a tag) work the same way. Git messages are in English so that a failed sign-in is recognised, and a prompt for a password never blocks.
- **Sign-in.** If Git cannot sign in by itself, the push goes through VS Code's Git extension, which can ask, but then the server's answer is not shown and tags are not pushed. This happens only for a real sign-in failure (Git's or SSH's own wording, never a hook's "Permission denied"), and never when Git printed "failed to push some refs": then a hook or the server refused, and a second push would only run the hook again.
- **Hooks.** If the repository has a `pre-push` hook (also through `core.hooksPath`; off Windows it must be executable), the Output panel opens on "Bonsai: Git hook pre-push" before the push and shows what Git and the hook print while they run. A hook that refuses says why; that text is part of the error, ahead of Git's own line. The hook runs once.

### Stashes

- A click shows the contents, untracked files included. Clicking a file expands or collapses its diff, double-click applies, right-click offers Apply, Rename and Delete (there is no Pop). Rename keeps the order.
- Apply asks, in a window as Fork's, whether to delete the stash afterwards ("Delete stash after applying"); with conflicts the stash is always kept.
- Stashes shift with every new stash (terminal, autostash, another tool). Apply, Rename and Delete act on the stash you chose, not on the one now at that position; a stash that is gone gives a message and nothing happens.
- Stashing chosen files is described under Local changes.

### Commit details and pictures

- **Commit details.** Metadata and changed files, for commits and stashes alike. A click on a file expands or collapses its diff, right-click opens the VS Code diff.
- **Pictures.** A changed PNG, JPG, GIF, WebP, BMP or ICO file is drawn instead of listed as binary, in commits, stashes and Local Changes (staged, unstaged, untracked; a rename reads the old side). SVG keeps its text diff. Modes: Side-by-Side, Swipe and Onion Skin; the chosen mode is kept for the next picture. Both pictures shrink by the same factor to fit the pane, so a size difference stays visible; width, height and size are under each picture. A picture that exists on one side only is shown alone, labelled "created" or "removed" (and has no modes). A side over 8 MB is not loaded; only its size shows. Fork's pixel diff is not built.

### Rebase, reset and the commit box

- **Rebase.** "Rebase 'main' onto here…" in the commit menu (and "Rebase … onto 'x'…" in the branch menu) replays the current branch. The dialog offers `--autostash`, pre-ticked when tracked changes exist. Git brings an autostash back unstaged; Bonsai notes the staged files beforehand and stages them again when the rebase is over (also after a stop on conflicts, and after Abort), but only files the rebase left unchanged in HEAD, so nothing the rebase brought in is staged as a revert. A rebase or merge that Bonsai did not start (one in a terminal, continued in Bonsai) never uses that note. If anything goes wrong, the files simply stay unstaged. There is no dry run, since every replayed commit can conflict. A stopped rebase shows the banner with Resolve, Continue (when no conflict is left), Skip and Abort. The commit box is inactive during a rebase (except at a refused message, below); Continue creates the commit with the message Git proposes.
- **Interactive rebase.** "Interactive rebase from here…" in the commit menu (the commit itself is included, so HEAD can be reworded too) opens a window of its own. It lists the commits up to HEAD, newest on top, with an action each (Pick, Reword, Squash, Fixup, Drop), reordering by drag or arrows, an editable message for every reword and squash group, and the autostash box. A message you wrote takes in the message of a commit that is squashed into its group afterwards, and gives it back when the squash is undone. The window keeps your choices when its tab is hidden or moved, but only for the same commits. Start is blocked while the plan cannot work: nothing left, the oldest commit melting into nothing, an empty message. The window does not block the main view, so Start reads the branch and commits again and refuses, changing nothing, if they differ from what the window was opened with. Git never opens an editor: a squash becomes a fixup, and rewords are written without one. Merge commits in the range are refused; the commit must be on the current branch and have exactly one parent.
- **A hook that refuses a message** (`commit-msg`, say) stops the rebase and the banner stays, with Resolve, Continue and Abort. The refused message goes into the commit box (if it is empty) and Resolve switches to Local Changes with Amend ticked, as in Fork; amend is allowed at this stop only. Continue then goes on with the rest of the plan, later rewords included. If you press Continue while HEAD still has the old message, Bonsai asks first.
- **While a rebase waits** (on conflicts or on a refused message), a new rebase, interactive rebase or pull is refused with a message.
- **Reset.** "Reset 'main' to here…" in the commit menu moves the current branch with Mixed (default), Soft or Hard. Hard asks for confirmation when tracked local changes would be lost (untracked files are not touched). The previous tip stays available as `ORIG_HEAD`.
- **Questions.** Names, choices and confirmations are asked in Bonsai's own windows, not in VS Code's boxes. One question is open at a time. Another question, a page that loads anew or a closed tab cancels it, so nothing waits forever. A list of nine or more entries gets a filter field. The interactive rebase window, the save dialog and plain messages stay with VS Code.
