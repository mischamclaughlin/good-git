# good-git

Native, movable VS Code sections for Git files and their diffs:

- **Unstaged:** tracked edits compared with the index, plus untracked files compared with an empty document.
- **Staged:** index changes compared with HEAD.
- **Branch Changes:** committed files changed between the branch's merge base and HEAD, excluding staged and working edits.
- **PR:** the current branch's open GitHub PR, expandable into files compared with its merge base.
- **Commits:** recent commits, expandable into their changed files. Merge commits compare with their first parent.

Click a file to open only its working file. Committed and PR files open the revision snapshot instead, so the view never confuses current local edits with historical content. Deleted files open their previous content. Untracked files show their entire contents as additions. Conflict diffs compare HEAD with the working file; this is not a three-way merge editor.
The inline file actions are ordered left to right: **Open Comparison** opens only the before/after diff; **Open File and Comparison** opens the file in the first editor group and its diff in the second. File-only opens the working file when available, otherwise the relevant revision snapshot.

Run **good-git: Compare with Base Branch** from the Command Palette, or press **Cmd+K, Cmd+G** on macOS (**Ctrl+K, Ctrl+G** elsewhere) while an editor or good-git view has focus. It immediately compares the active repository file against the configured base (by default `origin/master`, falling back to local `master`), including files opened as revision snapshots and files unchanged on the branch. A committed branch-change picker appears only when there is no active repository file. The comparison uses the merge-base snapshot on the left and the current working file on the right, including staged, unstaged, and unsaved edits. New files compare against empty content; deleted files have an empty right side. Branch Changes remains committed-only. Calling **Open Comparison** without a file-row argument uses the same behavior; row actions still open that row's own comparison.

Inside a branch comparison, use **Change Comparison Target** in the diff editor toolbar to select another base branch. The file stays fixed and the right side remains live, including unsaved edits. The HEAD revision used to resolve the merge base stays fixed. This changes only that comparison, not the saved default base or the PR target on GitHub. The comparison tab title identifies the selected base.

Opening a comparison keeps the source file's preview tab open as a regular tab. **Cmd+W** (**Ctrl+W** elsewhere) closes only the diff, leaving that file open. In a branch comparison, **Cmd+K, Cmd+G** (**Ctrl+K, Ctrl+G** elsewhere) also closes the diff. Use the shortcut from the file again to reopen against the saved default.

## Run

1. Open this project folder in VS Code.
2. Run `npm install` and `npm run build`.
3. Press F5 using **Run good-git**.
4. In the Extension Development Host, open a Git repository and select **good-git** in the Activity Bar.

The sections start in the sidebar with native collapsible headers, matching VS Code's Source Control section style. Each section can be resized, collapsed, reordered, or moved independently. Right-click a section header and use **Move View** to move it to the Panel or Secondary Sidebar, or drag the header to another view container. VS Code persists the layout. Colors and file-type icons follow your active color and file icon themes.

For a single repository, files and commits appear directly beneath their section headers. Multiple repositories appear as expandable rows within each section.

Each section header has Refresh, an independent View as Tree / View as List toggle, and a Filter dropdown that opens directly from the header. The active option has a checkmark; filtering never opens the Command Palette or a quick picker. Unstaged supports tracked, untracked, conflict, and file-status filters. Staged, Branch Changes, and PR support file-status filters. Commits supports pushed, unpushed, and unknown push status. Filters are independent and saved per workspace; choose All Files or All Commits to reset one. An active filter appears beside the section title. Each section's saved layout applies to its file rows, including expanded commits and PRs. Empty file sections remain blank; PR shows lookup status so a missing PR is distinguishable from a failed lookup.

Use **Select Comparison Base** in the Branch Changes header to choose a local or remote-tracking branch. The choice is saved in `goodGit.baseBranch` for this workspace (per folder in multi-root workspaces). The default is **master**, preferring `origin/master` when available and falling back to local `master`. If your repository uses `main` or another base, select it explicitly. Comparisons use the merge base with committed HEAD. This does not change the PR's target branch on GitHub. No fetch is performed; refresh your local references through your normal Git workflow. If no base can be resolved, the header selector remains available. On the base branch itself, this section is normally empty.

To compare specifically with master, set `"goodGit.baseBranch": "origin/master"`. Branch Changes can include more files than PR even with identical local and published heads: a stale local base reference can include changes already present in GitHub's base branch. `gh pr checkout` does not guarantee that the base reference is refreshed. Run `git fetch origin` in that repository and refresh good-git. Also confirm the PR targets master, both sections use All Files, and viewed files are shown. The extension's Refresh button rereads references but does not fetch them.

## GitHub PRs

Install the GitHub CLI (`brew install gh` on macOS) and authenticate in your own terminal with `gh auth login`. The extension uses your existing CLI authentication and does not store tokens. GitHub Enterprise is supported through the CLI's repository resolution.

Push your branch and create a PR using your normal workflow. A push alone does not create a PR. The view shows the branch's open PR when one exists; local commits not yet pushed remain separate from its published head. PR lookups are cached for 60 seconds and refreshed on Git/file events; the Refresh button bypasses the cache. PR files load when expanded. Revision content is read locally when available, otherwise through GitHub, without fetching or checking out branches.

The lookup explicitly requests an open PR for the current branch. The PR section shows when a lookup is running or no open PR matches. Set `goodGit.github.enabled` to `false` to use local Git only. Local changes remain available if `gh` is missing or unauthenticated; the PR section displays an unavailable row with the error in its tooltip. Check `gh auth status` in that repository's terminal if authentication fails, then use Refresh.

PR file rows have a **Viewed** checkbox synced with your signed-in GitHub user's PR review state through `gh`. Checking or unchecking a file updates GitHub; opening the PR loads marks from GitHub. Review state is cached for up to 60 seconds when loading files; use **Refresh** to immediately reload marks changed in the browser or another client. GitHub determines whether marks remain valid after new commits; dismissed marks appear unchecked. Failed updates report an error and restore the previous checkbox state. Old workspace-only marks are not automatically uploaded to GitHub. Opening a file does not automatically mark it as viewed.

Use the eye button in the PR section header to hide or show viewed files, independently of the file-status filter and tree/list layout. Only this visibility preference is saved locally. Viewed is GitHub review metadata, not data stored in Git commits.

## Settings

| Setting | Default | Meaning |
| --- | --- | --- |
| `goodGit.historyLimit` | `30` | Recent commits per repository, from 1 to 200. |
| `goodGit.fileLayout` | `list` | Show changed files as a flat `list` or a folder `tree`. |
| `goodGit.baseBranch` | `master` | Base reference for Branch Changes; master prefers `origin/master`, then local `master`. Use Select Comparison Base in the section header to select another branch. |
| `goodGit.github.enabled` | `true` | Look up GitHub PRs using `gh`. |

Pushed/unpushed labels use the locally cached upstream reference. Fetch using your normal Git workflow to update it. Without an upstream, push status is unknown. This extension never stages, commits, fetches, pushes, or modifies repository files. Viewed checkboxes update GitHub review metadata, and the base selector saves workspace settings.

Requires a trusted, local workspace, Git on PATH, and the built-in VS Code Git extension. Text diffs are supported; binary content is represented by a placeholder. Command output is limited to 16 MB and commands time out after 30 seconds. GitHub limits PR file lists to 3,000 files.

## Test and Package

```sh
npm test
npm run test:host
npm run package
```

The host test creates and removes an isolated temporary repository and VS Code profile, then verifies real file/diff editors, revision content, and staged-document refresh. On macOS it uses `/Applications/Visual Studio Code.app`; set `VSCODE_EXECUTABLE_PATH` to test another installation. On other platforms the runner downloads a test version unless an executable path is supplied.

Packaging creates a versioned `good-git-<version>.vsix` file. Install it with **Extensions: Install from VSIX**. The `local` publisher is for local development; set your own publisher before marketplace publication.