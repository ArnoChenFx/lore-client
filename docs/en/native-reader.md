# Lore Native for Windows

Lore Native is a separate desktop app for browsing repositories, comparing revisions, staging and committing files, managing branches and tags, and syncing with a server. **The native app writes to real repositories.** For a first trial, use a repository you can clone again. Avoid editing the same working copy in two clients at once.

![Branches, tags, revision history and a file comparison in Lore Native](../img/lore-native-history-en.png)

## Start and open a repository

Extract the Windows archive and run `Lore Native.exe`. To build from source, follow the [development guide](DEVELOPMENT.md) to install NSH 0.11.0 and run `bun run dev:native` at the repository root.

- **Open repository** accepts a path or a folder selection. If you choose a subdirectory, Lore searches its ancestors for `.lore` or legacy `.urc` metadata. A directory with existing metadata cannot be initialized again.
- **Initialize repository** keeps the existing files in an unmanaged folder. For **Clone**, choose a parent folder and enter a single directory name. A nonempty destination will not be overwritten.
- **Server** lists remote repositories. Browsing the list does not create or clone anything. Publishing a local repository from **Repository tools** creates the remote, updates the local server URL and pushes the current branch.
- Use **＋** to open another repository. Drag repository tabs to reorder them or focus a tab and press Alt with the left or right arrow. Closing a tab leaves its files on disk.

## Browse and inspect history

**Browse** reads one working directory at a time. Select a file to preview it or double-click a directory to enter it. Filtering covers the directory already loaded. Text, images, PDF pages, CSV tables, fonts and supported models open in the window. Some formats provide metadata only.

![Rotating and zooming a 3D model in Lore Native](../img/lore-native-model-en.png)

**History** initially loads up to 100 revisions. You can expand it to the latest 1,000. Filtering matches titles, authors, revision IDs, branches and tags in the loaded rows. Use **Overview**, **Changes** and **File tree** to inspect the selected revision. Changes compare against the first parent. File diffs load on selection. Use Ctrl or Shift to select multiple files, then right-click to locate them in the same revision’s file tree.

The branch and tag sidebar starts hidden. Select the current branch in the toolbar or use **Show branches and tags sidebar** to open it. The toolbar hides the duplicate branch control while the sidebar is visible. A single click navigates. Double-click a revision or an active local branch to start checkout. Right-click a tag badge to edit or delete it. Branch and tag creation preserve the exact source revision. Archived branches support inspection, copying metadata, locating a revision and tagging it.

## Commit and resolve conflicts

1. Open **Local changes** to inspect unstaged and staged files. Double-click or press Enter to move a selection between sections. Folder actions expand to a list of individual paths.
2. Enter a message and select **Commit**. Check the repository, changes and current branch. The repository identity takes precedence over the client default.
3. If a merge, cherry-pick or revert produces conflicts, the app opens **Local changes**. Choose a version for each affected file or edit the resolution. Regular staging, discard and ignore actions stay disabled during a conflict.
4. After resolving every conflict, review the suggested message and commit to finish. Reopening a repository recovers unfinished conflict sessions. Read the overwrite warning before restarting or aborting a session.

## Workspace and tools

**Repository tools** includes configuration, view rules, branch and revision queries, locks, dependencies, layers and links, instances, shared storage, diagnostics and accounts. Trace reverse dependencies or select a graph node to filter direct connections. Preview the files a view change will materialize or remove before applying it. Instance cloning supports a dry run.

In **Settings**, choose **Detect external tools** to look for supported editors on your system path. Select separate tools for comparing and merging, or enter executable paths. Detection does not launch any program.

Ctrl+O opens a repository, Ctrl+P opens the command palette, Ctrl+F searches, Ctrl+R refreshes and Ctrl+W closes the current repository. Ctrl+1, Ctrl+2 and Ctrl+3 switch to Browse, History and Local changes. Esc closes a dialog.

## Settings and limits

- Theme, language, repository sessions, panel sizes, default identity, tool paths and nonsecret account bindings are stored in `%APPDATA%\com.arnochenfx.loreclient.native\client-preferences.json`. Lore Native leaves Tauri preferences untouched. One-time tokens stay out of preferences and activity history. Both apps can access the same Lore accounts and repositories on the machine.
- With binary previews disabled, binary assets display size metadata. CSV and SVG can use text diffs. Revision text comparisons allow up to 2 MiB per side and a 4 MiB patch. PDF pages render on demand. Audio starts only when you press Play.
- Solid and wireframe views show static geometry and base colors for up to 8,000 triangles. glTF and GLB previews can display up to four embedded base-color textures. External textures and animations do not load. Some compressed textures have only metadata. Use the existing desktop client for full material inspection.
- The existing desktop client remains the default. The native Windows package is built separately and has no signed automatic update feed yet. Check the project releases for available builds.
