# good-git

Native, movable VS Code sections for Git files and their diffs:

- **Unstaged:** tracked edits compared with the index, plus untracked files compared with an empty document.
- **Staged:** index changes compared with HEAD.
- **Branch Changes:** committed files changed between the branch's merge base and HEAD, excluding staged and working edits.
- **PR:** the current branch's open GitHub PR, expandable into files compared with its merge base.
- **Commits:** recent commits, expandable into their changed files. Merge commits compare with their first parent.

Click a file to open its working file in the first editor group and its diff in the second. Committed and PR files open the revision snapshot instead, so the view never confuses current local edits with historical content. Deleted files open their previous content. Untracked files show their entire contents as additions. Conflict diffs compare HEAD with the working file; this is not a three-way merge editor.
Use the inline file actions to open only the file or only its before/after comparison. The comparison action opens the side-by-side diff. File-only opens the working file when available, otherwise the relevant revision snapshot.

## Run

1. Open this project folder in VS Code.
2. Run `npm install` and `npm run build`.
3. Press F5 using **Run good-git**.
4. In the Extension Development Host, open a Git repository and select **good-git** in the Activity Bar.

The sections start in the sidebar with native collapsible headers, matching VS Code's Source Control section style. Each section can be resized, collapsed, reordered, or moved independently. Right-click a section header and use **Move View** to move it to the Panel or Secondary Sidebar, or drag the header to another view container. VS Code persists the layout. Colors and file-type icons follow your active color and file icon themes.

For a single repository, files and commits appear directly beneath their section headers. Multiple repositories appear as expandable rows within each section.

Each section header has Refresh, an independent View as Tree / View as List toggle, and a Filter dropdown that opens directly from the header. The active option has a checkmark; filtering never opens the Command Palette or a quick picker. Unstaged supports tracked, untracked, conflict, and file-status filters. Staged, Branch Changes, and PR support file-status filters. Commits supports pushed, unpushed, and unknown push status. Filters are independent and saved per workspace; choose All Files or All Commits to reset one. An active filter appears beside the section title. Each section's saved layout applies to its file rows, including expanded commits and PRs. Empty file sections remain blank; PR shows lookup status so a missing PR is distinguishable from a failed lookup.

Branch Changes uses the merge base with the local `origin/HEAD` reference, falling back to `origin/main`, `origin/master`, `main`, or `master`. Set `goodGit.baseBranch` to choose another base reference. No fetch is performed; refresh your local references through your normal Git workflow. If no base can be resolved, only Branch Changes displays an error. On the base branch itself, this section is normally empty.

## GitHub PRs

Install the GitHub CLI (`brew install gh` on macOS) and authenticate in your own terminal with `gh auth login`. The extension uses your existing CLI authentication and does not store tokens. GitHub Enterprise is supported through the CLI's repository resolution.

Push your branch and create a PR using your normal workflow. A push alone does not create a PR. The view shows the branch's open PR when one exists; local commits not yet pushed remain separate from its published head. PR lookups are cached for 60 seconds and refreshed on Git/file events; the Refresh button bypasses the cache. PR files load when expanded. Revision content is read locally when available, otherwise through GitHub, without fetching or checking out branches.

The lookup explicitly requests an open PR for the current branch. The PR section shows when a lookup is running or no open PR matches. Set `goodGit.github.enabled` to `false` to use local Git only. Local changes remain available if `gh` is missing or unauthenticated; the PR section displays an unavailable row with the error in its tooltip. Check `gh auth status` in that repository's terminal if authentication fails, then use Refresh.

PR file rows have a **Viewed** checkbox. Use the eye button in the PR section header to hide or show viewed files, independently of the file-status filter and tree/list layout. Viewed marks and the visibility setting are saved in this workspace only, not synced to GitHub. Marks apply to the PR's current base and head revisions; a new push or base revision starts with unchecked files. Opening a file does not automatically mark it as viewed.

## Settings

| Setting | Default | Meaning |
| --- | --- | --- |
| `goodGit.historyLimit` | `30` | Recent commits per repository, from 1 to 200. |
| `goodGit.fileLayout` | `list` | Show changed files as a flat `list` or a folder `tree`. |
| `goodGit.baseBranch` | Empty | Base reference for Branch Changes; empty detects the default branch locally. |
| `goodGit.github.enabled` | `true` | Look up GitHub PRs using `gh`. |

Pushed/unpushed labels use the locally cached upstream reference. Fetch using your normal Git workflow to update it. Without an upstream, push status is unknown. Nothing is staged, committed, fetched, pushed, or modified by this extension.

Requires a trusted, local workspace, Git on PATH, and the built-in VS Code Git extension. Text diffs are supported; binary content is represented by a placeholder. Command output is limited to 16 MB and commands time out after 30 seconds. GitHub limits PR file lists to 3,000 files.

## Test and Package

```sh
npm test
npm run test:host
npm run package
```

The host test creates and removes an isolated temporary repository and VS Code profile, then verifies real file/diff editors, revision content, and staged-document refresh. On macOS it uses `/Applications/Visual Studio Code.app`; set `VSCODE_EXECUTABLE_PATH` to test another installation. On other platforms the runner downloads a test version unless an executable path is supplied.

Packaging creates a versioned `good-git-<version>.vsix` file. Install it with **Extensions: Install from VSIX**. The `local` publisher is for local development; set your own publisher before marketplace publication.