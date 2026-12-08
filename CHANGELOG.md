# Changelog

## 0.7.0 - 2026-12-07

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
