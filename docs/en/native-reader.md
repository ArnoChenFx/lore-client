# Lore Native for Windows

Lore Native is a separate desktop app for browsing repositories, comparing revisions, staging and committing files, managing branches and tags, and syncing with a server. **The native app writes to real repositories.** For a first trial, use a repository you can clone again. Avoid editing the same working copy in two clients at once.

![Branches, tags, revision history and a file comparison in Lore Native](../img/lore-native-history-en.png)

## Start and open a repository

Extract the Windows archive and run `Lore Native.exe`. To build from source, follow the [development guide](DEVELOPMENT.md) to install NSH 0.11.0 and run `bun run dev:native` at the repository root.

- **Open repository** accepts a path or a folder selection. If you choose a subdirectory, Lore searches its ancestors for `.lore` or legacy `.urc` metadata. A directory with existing metadata cannot be initialized again.
- **Initialize repository** keeps the existing files in an unmanaged folder. For **Clone**, choose a parent folder and enter a single directory name. A nonempty destination will not be overwritten.
- **Browse Remote Repositories** lists repositories on the server. Browsing the list does not create or clone anything. Publishing a local repository from **Repository tools** creates the remote, updates the local server URL and pushes the current branch.
- Select **Current repository** in the toolbar to filter, switch or close repositories. Use **Add** to open or clone another one. Drag a row or focus it and press Alt with the up or down arrow to reorder the list. Closing a repository leaves its files on disk.

## Browse and inspect history

**Browse** reads one working directory at a time. Select a file to preview it. Click a directory to expand or collapse it. Collapsing the directory keeps the preview open. Filtering covers loaded entries. Text, images, PDF pages, CSV tables, fonts and supported models open in the window. Some formats provide metadata only.

![Rotating and zooming a 3D model in Lore Native](../img/lore-native-model-en.png)

**History** initially loads up to 100 revisions. You can expand it to the latest 1,000. Filtering matches titles, authors, revision IDs, branches and tags in the loaded rows. Select the author in the top right for the revision overview. **Changes** shows the comparison and **File tree** shows the full revision. Use column options next to the filter to toggle authors, timestamps and flat history. Changes compare against the first parent. File diffs load on selection. Use Ctrl or Shift to select multiple files, then right-click to locate them in the same revision’s file tree.

The branch and tag sidebar starts hidden. Choose **Current branch** in the toolbar to switch between **Branches** and **Tags**. Pin the picker from its upper-right corner or choose **View → Show branches and tags sidebar**. The sidebar stays visible across all three main views and the toolbar hides its branch control. A single click navigates. Double-click a revision or an active local branch to start checkout. Right-click a tag badge to edit or delete it. Branch and tag creation preserve the exact source revision. Archived branches support inspection, copying metadata, locating a revision and tagging it.

Select the overview icon in the sidebar or use the **Branch** menu to open **Branch Overview** or **Tag List**. A fourth tab appears while the overview is open. Returning to Browse, History or Changes restores the three main tabs.

![Filtering and pinning the branch picker](../img/lore-native-picker-en.png)

## Commit and resolve conflicts

1. Open **Changes** to inspect unstaged and staged files. Double-click or press Enter to move a selection between sections. Folder actions expand to a list of individual paths.
2. Enter a message and select **Commit**. Checking **Push** requests a separate confirmation once the local commit succeeds. Check the repository, changes and current branch. The repository identity takes precedence over the client default.
3. If a merge, cherry-pick or revert produces conflicts, the app opens **Changes**. Choose a version for each affected file or edit the resolution. Regular staging, discard and ignore actions stay disabled during a conflict.
4. After resolving every conflict, review the suggested message and commit to finish. Reopening a repository recovers unfinished conflict sessions. Read the overwrite warning before restarting or aborting a session.

![Local changes, staging and the selected file comparison](../img/lore-native-changes-en.png)

## Repository settings

Open **Repository → Settings** and choose a section on the left. In **Configuration**, edit the author name, email address and server root URL for the current repository. Check the destination and changes before saving. Canceling the confirmation keeps your draft.

Preview which files a selective sync view will download or remove before applying it. **Dependencies** supports reverse lookups and filtering by graph node. Layers, links, locks, branch collaboration, revision recovery and metadata have separate sections. **Advanced diagnostics** offers a dry run for instance cloning. Run a read-only check on the same path before repairing a file.

![Commit identity, server address and publishing destination for a repository](../img/lore-native-repository-settings-en.png)

## Client settings

Open the settings icon at the top right. **General** controls the theme, language, branch sidebar and binary preview limit. The default commit identity supplies an author name and email when the repository has no identity of its own. General preferences, identity and external tool settings save automatically.

![General settings in the native app](../img/lore-native-settings-en.png)

### Accounts

The welcome screen and status bar both open **Client Settings → Accounts**. Choose **+** in the left pane, enter a server root URL and sign in through a browser or with a one-time token. The token field clears as soon as the request is sent. You can sign in before opening a repository.

Multiple grants for the same user on one authentication service appear under a single account. Identical user IDs on different services remain separate. Select an account to inspect resources, domains and expiry. On the **Repositories** tab, pick an account for each open repository or restore automatic selection. Signing out affects the selected account. **Clear all** at the bottom removes all local Lore credentials and requires separate confirmation.

![Example accounts and their consolidated resource grants](../img/lore-native-accounts-en.png)

### Integrations

Merge and diff tools have independent lists. Select a preset or add a custom tool. Enter an absolute executable path or a command name, then enter one argument per line. A diff template needs `{before}` and `{after}`. A merge template needs `{base}`, `{local}`, `{remote}` and `{merged}`. The last placeholder points to the workspace file.

Selecting an entry opens its editor. Choose **Set as primary** to change its priority. Detection locates executables without launching them. The screenshot shows sample detection results. Your results depend on the installed programs.

![External tools, executable path and argument template](../img/lore-native-integrations-en.png)

### Storage and maintenance

**Storage** lists shared stores and their disk usage. Request instance details when loading the registry if you need to find linked instances. Creating a store or changing the automatic-use policy requires confirmation. **Maintenance** lets you restore the workspace layout, open the log directory, check the installed version and visit the project releases.

## Keyboard shortcuts

Ctrl+O opens a repository, Ctrl+P opens the command palette, Ctrl+F searches, Ctrl+R refreshes and Ctrl+W closes the current repository. Ctrl+1, Ctrl+2 and Ctrl+3 switch to Browse, History and Changes. Esc closes a dialog.

## Settings and limits

- Theme, language, repository sessions, panel sizes, default identity, external tool settings and nonsecret account bindings are stored in `%APPDATA%\com.arnochenfx.loreclient.native\client-preferences.json`. Lore Native leaves Tauri preferences untouched. One-time tokens stay out of preferences and activity history. Both apps can access the same Lore accounts and repositories on the machine.
- With binary previews disabled, binary assets display size metadata. CSV and SVG can use text diffs. Revision text comparisons allow up to 2 MiB per side and a 4 MiB patch. PDF pages render on demand. Audio starts only when you press Play.
- Solid and wireframe views show static geometry and base colors for up to 8,000 triangles. glTF and GLB previews can display up to four embedded base-color textures. External textures and animations do not load. Some compressed textures have only metadata. Use the existing desktop client for full material inspection.
- The existing desktop client remains the default. The native Windows package is built separately and has no signed automatic update feed yet. Check the project releases for available builds.
