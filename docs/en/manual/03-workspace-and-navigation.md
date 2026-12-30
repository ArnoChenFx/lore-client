# Workspace and Navigation

## Repositories and branches

Open **Current repository** and filter by display name or local path. Select a row to switch workspaces. Closing the list hides other repository names and paths. Switching workspaces does not run Sync or Push.

- **Add** opens a local repository or lets you browse and clone remote repositories.
- Drag a row or press `Alt+Up/Down` to reorder repositories. Right-click or press `Shift+F10` to edit the display name, color or icon, or to close one, other or all repositories. Closing a repository leaves its files on disk. Display names are local to the client.
- **Open project directory** opens the current workspace in your file manager. The Sync and Push counters show revisions behind and ahead. Clicking **Sync** syncs directly; clicking **Push** opens a compact branch-selector dialog and pushes immediately on submit.

![Current repository menu showing names, paths, sync counts and the Add button](../../img/lore-client-repo-picker-en.png)

Open **Current branch** to browse branches and tags. A single click locates an active branch tip without switching the workspace. Double-click or choose Checkout to switch directly. Click a tag to select it, double-click to locate its revision or right-click for tag actions.

![Current branch menu with branch groups, tip revisions and the pin button](../../img/lore-client-picker-en.png)

## Pin the branches and tags sidebar

Compact navigation is the default. Choose **View → Show branches and tags sidebar** or use the pin button in the branch dropdown. Pinning replaces the dropdown with the sidebar (separated from the workspace by a vertical border divider). Use the plus beside a heading to create a branch or tag through a compact dedicated dialog. Collapse the sidebar from its header to restore the dropdown. The client remembers visibility and width.

![The checked View menu option and the pinned branches and tags sidebar](../../img/lore-client-sidebar-en.png)

Filter both trees with one input. Folders are sorted at each level and can be collapsed independently. Archived branches have a separate group with actions to locate revisions, create tags and copy information. Hiding and reopening the sidebar preserves the current filter, collapsed folders and selection.

Open **Branch Overview** or **Tag List** from the Branch menu, the current branch dropdown or the list button beside a sidebar heading. The overview compares local and remote branches. The tag table supports filtering by name, branch, revision ID and description.

![Branch overview and revision details](../../img/lore-client-branch-overview-en.png)

## Browse local files

Choose **Browse** to read one directory level at a time. The filter searches loaded entries. If a file is missing, clear the filter and expand its parent directories. Refresh reloads the repository status and expanded directories and checks the current file again.

Click a file to preview it or double-click to open it in its default application. Files with active collaborative locks display an amber lock badge with owner and timestamp tooltips in both the file tree and the preview header. Markdown files provide a compact **Preview / Source** toggle in the preview header. Right-click or press `Shift+F10` for file history, collaborative lock acquire/release, relative paths and other available actions. Entirely deleted folders remain expandable while their removals are pending. Staging, unstaging, discarding and ignoring are disabled throughout a conflict session.

![Sample workspace folders, change indicators, lock badge and preview of the selected file](../../img/lore-client-browse-en.png)

The example shows the newly added `Meridian_Lighting.layer.json` file. Choose **View in Changes** to open its diff directly. This action appears only for files with local changes.

## History and Changes

Use **Changes** to stage files, review diffs, resolve conflicts and create revisions. In **History**, click a revision to inspect it or double-click to check it out. If a target is hidden by a filter or the current history mode, your selection stays unchanged. Choose **Show target revision** to inspect it separately. The desktop client can also request an unloaded target by its exact ID.

Filter the loaded revisions by title, author or ID. **Filter options** include starting revision, branch, cutoff date, result limit and ancestry. **Display options** remember your author and time column visibility and the flat or topology layout.

## Inspector

The header shows the Revision number, ID, author and time. The Markdown message
stays visible above both tabs. Select text to copy it.

- **Changes**: real Diff against a selected parent; Merge Revisions can change baseline.
- **File Tree**: complete immutable tree for the Revision.

The File Tree supports expand/collapse all, desktop-style multi-selection, and locating
files in the workspace. Locating changes view and selection only; it does not Checkout.

## Search and Command Palette

Global Search groups loaded results into Revisions, Branches, and workspace files. A
result is located, not executed as a write action.

Open Command Palette with `Ctrl+P` (`⌘P` on macOS) or from **View → Open Command Palette**. It includes navigation to History, Browse, Changes, Branch Overview, Tag List, New Branch, New Tag, Search, sidebar toggle, Refresh, every Repository Settings section, Open Project Directory, Accounts, Client Settings, and Operation History. Use Arrow keys, Enter, and Escape.

## Operation History

Long work reports `queued`, `running`, `streaming`, `succeeded`, or `failed`. Frequent
successful actions such as refresh and staging may remain quiet, while errors, conflicts,
and long operations keep explicit feedback. **Clear completed records** removes display
history only; it does not undo work.

## Selection and keyboard rules

- `Ctrl/Cmd+P`: Command Palette.
- `Shift+F10`: open the context menu for a focused repository or file row.
- `Escape`: close the active menu, popover, or dialog.
- Arrow keys, Home, End: navigate supported tabs and menus.
- `Ctrl/Cmd+A`: select all in the current file list/tree.
- Enter: stage/unstage the current file or activate a menu item.
- Delete: request Discard for selected Local Changes; disabled during conflicts.
- Splitter Arrow keys: resize; double-click resets the splitter.

[Previous: Understanding Lore](02-understanding-lore.md) · [Next: Local Changes](04-local-changes-and-revisions.md)
