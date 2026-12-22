# Changelog

## 0.9.0 - 2026-12-22

### Added
- The name of the repository at the top of the Branches view in the Activity Bar is a menu: switch between the open repositories, add one with "Add repository…" (a folder dialog), or close one with ✕ like in Source Control. Bonsai asks first when the repository has changes or something is running.
- Without a repository, the Bonsai tab shows a short notice with a button to add one, as Fork does, instead of buttons that do nothing.
- The menus (right-click, dropdowns, repositories) work with the keyboard: arrow keys, Home, End, Enter, Space and Escape.
- The activity log marks a pull, merge, rebase, cherry-pick or revert that stops at a conflict as "stopped, waiting for you" (orange) instead of "succeeded".

### Changed
- The pull window opens at once and does not fetch. It shows "N new commits since the last fetch"; Pull itself fetches first.
- The question before aborting a merge, rebase, cherry-pick or revert has buttons named after what they do ("Abort rebase" and "Back").
- Long repository names are cut to one line in the menu.

## 0.8.0 - 2026-12-13

### Added
- The list of branches, remotes, tags and stashes is also a view of its own in the Activity Bar. A click shows the branch in the Bonsai tab, a double-click checks it out, and a right-click offers the menu of the sidebar. Dragging a branch onto another does not work in this view yet; the sidebar of the Bonsai tab allows it, but it is hidden while the view is shown.
- The details of a commit or stash can move into a tab of their own, "Bonsai: Details", with the new button next to the arrow of the details pane, so they can go to another window or monitor; the tab follows the selection in the graph, and "Show here" brings them back.
- Right-click a line in the diff of Local Changes to open the file in the editor at that line, as Fork's "Reveal Line in VS Code" does. A removed line opens where it stood, and a line of the staged diff lands in the right place even when the file has further unstaged changes.

### Changed
- The diff of a new (untracked) file shows "Stage" and "Discard" as in Fork. Both act on the whole file like the file menu: Discard asks first and moves the file to the trash.
- The sidebar opens the folders on the way to the current branch when a repository is opened and whenever the current branch changes, as in Fork. A folder you close stays closed on a refresh or fetch, and a collapsed "Branches" group stays collapsed.
- While the view of the branches in the Activity Bar can be seen, the Bonsai tab hides its own sidebar, which shows the same, and brings it back when the view is hidden or closed.

### Fixed
- The question before discarding changes mentions new files only when some of the files are new. For files that are only changed it no longer says that new files go to the trash.
- After "Developer: Reload Window" or a restart of VS Code, the Bonsai tab and the details tab come back with their content instead of staying empty.
- The pull window no longer jumps when "Loading…" or "Already up to date." appears or goes.
- The tips of the buttons above a diff in Local Changes show beside the button and no longer cover "Stage hunk" and "Discard".
- A commit with many branches and tags keeps part of its message in the graph; the badges that do not fit are cut, and the tooltip of the badges names them all.
- In the staged diff, the context menu says "Open in editor at this line" instead of a line number that may differ in the working copy.
- "Pull into", "Pull" and "Fast-forward" in the menu of a branch name the branch in quotes, as the other menu entries do.
- The bar above a diff wraps its buttons in a narrow pane instead of running out of it.
- The note "Shown in the tab "Bonsai: Details"" stays on one line in a narrow graph, and "Show here" stays visible.
- A question from the view of the branches no longer gets lost or cancelled when the Bonsai tab is still loading; it shows once the tab is ready.
- Closing the Bonsai tab empties the details tab instead of leaving the last commit there.
- The question before discarding names the trash or the deletion for new files also when VS Code lists them among the changes (VS Code's default), and discarding runs one `git status` less.

## 0.7.0 - 2026-12-08

### Changed
- The pull window lets you choose the remote and the branch to pull from, as in Fork; it starts at the upstream and leaves the tracking alone. A branch without an upstream, or one whose upstream was deleted on the server, gets the window with no branch chosen instead of an error. "Pull into" on a remote branch opens the same window with that branch.
- Each repository keeps its own draft of the commit message. Switching the repository closes the windows and questions of the old one, so nothing meant for it can act on the new one.

### Fixed
- Apply, Delete and Rename act on the stash you chose, even when another stash was added since the list was drawn. Checking out with "Stash and reapply" brings back its own stash.
- A snapshot without local changes saves nothing and no longer applies an older stash.
- If a hook refuses a new message during an interactive rebase, the rebase stays visible in the banner: Resolve puts the refused message into the commit box for Amend, and Continue asks before it goes on without it.
- The interactive rebase does not rewrite commits made after its window opened, and while a rebase is running, a new rebase or pull is refused with a message.
- An edited squash message takes in the messages of commits squashed into it later, and the rebase window keeps your choices when its tab is hidden or moved.
- File names such as `[ab].txt` are taken literally: discarding, diffing or choosing a side no longer touches `a.txt` or `b.txt`.
- Staging, unstaging and discarding hunks or lines keeps the bytes of files that are not UTF-8, and works with `diff.noprefix`, an external diff tool or a textconv driver set.
- A pull that merges with "Stash and reapply" and stops on conflicts gives staged files back as staged after the commit or Abort.
- A `pre-push` hook that refuses the push runs once, not twice. Deleting a remote branch or pushing a tag never waits for a password prompt, and Git's messages stay in English, so a failed sign-in is still recognised.
- The graph updates when a remote is added or moves to another service.
- Shift+Enter in the filter finds a match without a selection, and Enter in Local Changes switches to the commit list.
- The merge window takes the focus and can be closed while it loads; a failed read no longer leaves the details pane or the window waiting.
- The error line can be closed, and Escape closes one window at a time.
- A double-click on a branch of a remote named with a slash (`up/stream`) checks it out.
- With a detached HEAD the push window offers the first branch, as Fork does, and Push works for it.
- A diff is loaded once per click or arrow key, and the details follow the diff options set in Local Changes.

## 0.6.0 - 2026-11-25

### Added
- Checking out with local changes asks what to do with them: leave them, stash and reapply, or discard. It says beforehand whether Git would refuse or conflict.
- Remote branches carry the logo of GitHub, GitLab, Bitbucket, Gitea or Codeberg.
- Dragging over lines of a diff marks them for "Stage lines", "Discard lines" and "Unstage lines".

### Changed
- Questions (names, choices, confirmations, apply stash) are asked in Bonsai's own windows instead of VS Code's boxes.
- With several repositories, Bonsai starts with the one of the open file, else the one of the first workspace folder.

### Fixed
- Long file names no longer stick out of the hint in the pull window.
- Two initials fit into the avatar circle.
- The counters at Local Changes, Pull and Push are readable in every theme.
- All buttons at the bottom of a window are the same size.
- A double-click on a button that closes a window or menu no longer checks out or stages what lies under it.

## 0.5.0 - 2026-11-21

### Added
- A double-click on a commit in the graph checks out the branch that points at it. With several branches on one commit a small menu asks which one.
- A `pre-push` hook is noticed: the Output panel opens and shows what the hook prints while it runs. When the hook refuses the push, its message is part of the error.

### Changed
- Pull skips the fetch when the remote was fetched in the last 20 seconds. The Fetch button always fetches.

### Fixed
- Links in the Activity popup are clickable, as in the push window.
- Moving the Bonsai tab to another window (or back) no longer resets the view. The chosen repository stays, and so do the filter, the selected commit, the scroll position, the tab (Commits or Local Changes) and the draft of the commit message.

## 0.4.0 - 2026-11-14

### Added
- Arrow keys move through the Unstaged and Staged lists and show each file's diff. Shift extends the selection.

### Changed
- File rows in the Commit and Changes tabs are as tall as in the Unstaged and Staged lists.

## 0.3.0 - 2026-11-11

### Added
- Changed pictures show in the diff instead of the note "binary file". PNG, JPG, GIF, WebP, BMP and ICO work in commits, stashes, merge commits and Local Changes (unstaged, staged and new files), also after a rename.
- Three ways to compare the old and the new picture: **Side by side**, **Swipe** (drag the line across the picture) and **Onion skin** (fade between the two with a slider). The mode you pick stays for the next picture.
- Both pictures shrink by the same factor to fit the pane, so a size difference stays visible. Under each picture: width, height and file size.
- A picture that exists on one side only is shown alone, labelled "created" or "removed".

### Notes
- Pictures over 8 MB are not loaded; the diff shows their size instead.
- SVG files keep their text diff.

## 0.2.2 - 2026-11-10

Release pipeline fix, no changes for users.
