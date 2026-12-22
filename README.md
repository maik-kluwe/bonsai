# Bonsai

A Git client in a VS Code tab: commit graph, line-by-line staging, side-by-side conflict resolution and interactive rebase in one window, with the layout of [Fork](https://git-fork.com).

![Bonsai showing the commit graph with branches, tags and a stash, and the details of the selected commit](images/graph.png)

## Why Bonsai

- **One tab for the whole workflow.** History, local changes, stashes, fetch, pull and push, merge and rebase sit together instead of being spread over views and the command palette.
- **You see before you act.** Bonsai tells you ahead of time which files would conflict in a merge, cherry-pick or revert, whether a pull or a checkout would be refused because of local changes, and whether they would come back cleanly.
- **No Git editor, no terminal.** Interactive rebase, amend, conflict resolution and hook messages are handled in dialogs.
- **It builds on VS Code's own Git extension.** Bonsai needs it and uses it for repository detection. It does not replace the Source Control view, and the two can stay open side by side.
- **Local and private.** Bonsai talks to nothing but your Git remotes. See [Privacy](#privacy).

## Getting started

1. Open a folder that contains a Git repository.
2. Click **Bonsai** in the status bar at the bottom left. The button at the top of the Source Control view and the command **Bonsai: Open Bonsai** do the same.

With several repositories in the workspace, Bonsai starts with the one of the file you have open, else the one of the first folder. The dropdown at the top left switches between them; until you use it, Bonsai follows the repository you select in the Source Control view. A switch closes the open windows and questions of the old repository, and each repository keeps its own draft of the commit message.

## Features

### Follow the history

The graph shows every branch, remote branch, tag and stash in one view. Click a commit to see its changed files and diffs. Type in the filter box to find a commit by its message, author or hash: older commits load as you search, and Enter jumps to the next match.

- **Sidebar:** branches, remotes, tags and stashes as folders, so `feature/login` sits inside `feature`. The folders on the way to the current branch open by themselves. Right-click almost anything for what you can do with it.
- **Remote logos:** a remote branch carries the logo of its service (GitHub, GitLab, Bitbucket, Gitea or Codeberg, told by the host name), or a cloud.
- **Double-click a commit** that has a branch on it to check that branch out.

### Branches in the Activity Bar

![Showing a branch from the Activity Bar and checking another one out with a double-click](images/demo-refsview.gif)

Click the Bonsai icon in the Activity Bar for the same branch, remote, tag and stash list as a view of its own. A click shows the branch in the Bonsai tab (opening the tab if it is closed), a double-click checks it out, and a right-click offers the menu of the sidebar. While the view can be seen, the Bonsai tab hides its own sidebar and uses the room for the graph. Dragging a branch onto another is not possible in this view; the sidebar of the Bonsai tab allows it. The repository name at the top of the view opens a menu of the open repositories: switch between them, add one from a folder, or close one with the ✕ next to it (the folder stays on disk and in the workspace, as with Close Repository in Source Control).

![Opening the repository menu at the top of the view, switching to another repository and closing it again](images/demo-repos.gif)

The menu in action: pick a repository to switch to it, close one with the ✕. **Add repository…** at the bottom asks for a folder and opens the Git repository in it.

### Details in a tab of their own

![Selecting commits and following them in the details tab](images/demo-details.gif)

The arrow at the right of the details tabs folds that pane down to its tab row and back. The button next to it moves the details into a tab of their own, "Bonsai: Details", which you can drag to another window or monitor. It follows the commit you select in the graph, and "Show here" brings the details back under the graph.

### Stage exactly what you want

![The Local Changes view with unstaged and staged files, a diff with hunk buttons and the commit box](images/changes.png)

![Staging a hunk, then two lines marked by dragging, then committing](images/demo-staging.gif)

Open **Local Changes** to see unstaged and staged files next to the diff. Stage or discard a whole file, one hunk, or only the lines you selected: click a line, or drag over several. Right-click a line to open the file in the editor at that line. Then write your message below and commit, or tick **Amend** to change the last commit. To stash only some files, select them in Local Changes and right-click.

### Resolve conflicts

![The merge dialog with both sides of a conflict at the top and the result at the bottom](images/merge.png)

![Merging a branch that conflicts and resolving the conflict in the merge dialog](images/demo-conflict.gif)

When a merge, cherry-pick, revert, rebase or stash stops on a conflict, a banner tells you how many files are left. The merge dialog shows both sides with the result below: tick the side you want for each conflict, or both, or edit the result by hand. If you prefer VS Code's merge editor, it is one click away.

Before you start a merge, cherry-pick or revert, Bonsai does a dry run and names the files that would conflict.

### Rewrite history

![Squashing, rewording and reordering commits in the interactive rebase window](images/demo-rebase.gif)

- **Interactive rebase:** pick, reword, squash, fix up, drop or reorder commits in a dialog. Git never opens an editor. If a hook refuses a new message, the rebase waits: **Resolve** puts the message into the commit box for Amend, and **Continue** goes on.
- **Rebase, merge, cherry-pick, revert and reset** from the context menu of a commit or branch.
- **Drag a branch** onto another one to merge or rebase. This works when one of the two is the current branch.
- **Stashes:** save, apply, rename and delete them, and look inside before applying.

### Check out without losing work

![Checking out a branch with local changes: stash and reapply](images/demo-checkout.gif)

When you check out a branch with local changes, Bonsai asks first: leave them as they are, stash and reapply them, or discard them. It says beforehand whether Git would refuse or the changes would conflict.

### Stay in sync

![Choosing a remote branch in the pull window and pulling it](images/demo-pull.gif)

Fetch, Pull and Push sit in the toolbar, and each branch shows how far it is ahead of or behind its upstream.

- **Fetch** asks from which remote, or from all of them, and removes the remote branches that are gone on the server.
- **Pull** opens at once and shows what it is about to do, from what your last fetch left (use Fetch first to bring the numbers up to date; the pull itself fetches before it takes anything in). It starts at the upstream of your branch; pick another remote or branch and Bonsai looks again, without changing what your branch tracks. A branch without an upstream starts with no branch chosen. "Pull into" on a remote branch in the sidebar opens the same window with that branch. The boxes **Rebase instead of merge** and **Stash and reapply local changes** start as you left them the last time (the first time, the rebase box follows your Git settings and the stash box is off). Before anything happens, the window says whether Git would refuse the pull because of your local changes, and whether they will come back cleanly or conflict. If they conflict, a window lists the files, the stash stays and the conflict banner takes over.
- **Push** asks first: which branch, where to, whether to track it, push all tags or force (with lease). If the push creates the remote branch and the server has something to say, Bonsai shows it afterwards, so the link GitLab or GitHub prints for a new merge or pull request is one click away.
- **Hooks:** if the repository has a `pre-push` hook, the Output panel opens and shows what the hook prints while it runs. If the hook refuses the push, its message is in the error.

Pushing uses your Git credentials, such as the Git Credential Manager or an SSH key. If Git can't sign in by itself, Bonsai falls back to VS Code's sign-in; the server's answer isn't shown then.

### See what happened

**Activity** in the toolbar lists what Bonsai did in this session, with the Git commands it ran and what they printed. That helps when a step ends differently than you expected.

### Compare pictures

A changed PNG, JPG, GIF, WebP, BMP or ICO file is drawn instead of being listed as a binary file, in the details of a commit and in Local Changes. Choose **Side-by-Side**, **Swipe** (both pictures on top of each other, cut at a line you drag) or **Onion Skin** (the new picture fades over the old one with a slider). A picture that is new or removed is shown alone. Pictures over 8 MB show only their size.

## Settings

| Setting | Default | What it does |
|---|---|---|
| `bonsai.maxCommits` | `1000` | How many commits are loaded at a time. Scrolling to the end of the list loads the next batch. |
| `bonsai.gravatar` | `false` | Shows Gravatar pictures instead of initials. See [Privacy](#privacy). |

Automatic fetching follows VS Code's own `git.autofetch` setting.

## Requirements

- VS Code 1.90 or newer with its built-in Git extension enabled, and Git installed
- A trusted workspace: Bonsai stays off in Restricted Mode

Bonsai speaks English and German and follows the language of VS Code.

## Privacy

Bonsai talks to nothing but your Git remotes. Author pictures are initials on a coloured circle, generated locally.

If you turn on `bonsai.gravatar`, Bonsai sends a SHA-256 hash of each author's email address to gravatar.com, and the page loads pictures from there. This is off by default.

## About the name

The layout follows [Fork](https://git-fork.com), a desktop Git client. Bonsai is an independent project and has no connection to Fork or its authors.

## License

[MIT](LICENSE)

Want to build it yourself? See [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md). Changes per version are in the [changelog](CHANGELOG.md).
