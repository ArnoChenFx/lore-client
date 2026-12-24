# Lore Native preview

The standalone Windows reader lets you browse local history and inspect text changes. Use the existing desktop client to commit, switch branches, sync, resolve conflicts and preview assets.

![A repository in the native reader with the branch sidebar and a unified text diff](../img/lore-native-history-en.png)

## Start the reader

Follow the [development guide](DEVELOPMENT.md) to install the dependencies and NSH 0.11.0. Run the following command from the repository root. The first launch compiles the native module. Subsequent launches reuse the build cache.

```powershell
bun run dev:native
```

## Browse revisions

1. Click **Choose folder** or enter a local path and press Enter. Selecting a subdirectory searches its ancestors for an existing `.lore` or `.urc`. The welcome screen remembers the last repository you opened successfully.
2. History initially loads up to 100 entries. Select a row and open **Overview** to see its full revision ID, author, time, message and parents. Follow a parent to continue browsing. Search covers the loaded entries.
3. Click the branch name or **Show branches and tags sidebar** to reveal navigation on the left. This sidebar starts hidden and replaces the branch name in the toolbar when visible. Selecting a branch or tag locates its target revision without changing the working copy. **Current branch history** reloads repository state.
4. **Changes** compares the selected revision with its first parent. The root revision uses an empty tree as its baseline. Select a file to see the text patch. Switching between flat and tree layouts preserves the selected file. Drag the dividers to adjust panel sizes and switch between split and unified diffs.
5. **File Tree** shows the files committed in the selected revision, with paths and sizes. Uncommitted content stays outside this view. Click the repository name in the toolbar to open a different repository.

## Scope and limits

- The reader does not create repositories, check out revisions or modify revisions or tags. It uses Lore storage and remote permissions. Some content may be unavailable offline, with insufficient permissions or when objects are missing from the cache.
- Binary files and specialized assets show metadata only. Each side of a text diff is limited to 2 MiB and the patch to 4 MiB. Use the existing client for asset previews and larger files.
- The native app keeps language, theme, last repository path, sidebar visibility, panel sizes and inspector preferences in its own configuration directory in `client-preferences.json`. The system language and theme apply on first launch. The reader does not copy Tauri account bindings or login tokens.
