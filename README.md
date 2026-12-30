<div align="center">
  <img src="assets/app-icon.svg" alt="Lore Client app icon" width="112" height="112">
  <h1>Lore Client</h1>
  <p><strong>A native visual desktop workspace for <a href="https://github.com/EpicGames/lore">Epic Games Lore</a>.</strong></p>
  <p>Explore revisions, prepare changes, and manage large game projects and binary assets in one focused native workspace.</p>
  <p>
    <img src="https://img.shields.io/badge/status-preview-d99a2b" alt="Project status: Preview">
    <img src="https://img.shields.io/github/package-json/v/ArnoChenFx/lore-client?color=78a4ff&amp;label=version" alt="Version from package.json">
    <img src="https://img.shields.io/badge/desktop-Native%20Shell%20(NSH)-78a4ff" alt="Desktop framework: Native Shell (NSH)">
    <img src="https://img.shields.io/badge/platforms-Windows%20%7C%20Linux%20%7C%20macOS-59636e" alt="Platforms: Windows, Linux, and macOS">
    <a href="LICENSE.txt"><img src="https://img.shields.io/badge/license-MIT-3f8f6b" alt="License: MIT"></a>
  </p>
  <p>English · <a href="docs/zh/README-zh.md">简体中文</a></p>
</div>

---

![History in the default compact workspace](docs/img/lore-client-history-en.png)

## Get started

1. Download [Lore Client for Windows, Linux or macOS](https://github.com/ArnoChenFx/lore-client/releases). The native desktop app embeds Lore directly.
2. Open a local repository, initialize an existing folder, or connect to a Lore server to browse and clone a project.
3. Choose **Browse** to inspect local files, **History** to review revisions, or **Changes** to prepare your next commit.

## Find your way around

Switch repositories by name or local path from **Current repository**. Right-click the repository picker or any item in the list to rename, choose an accent color or icon, or close tabs. Drag entries to keep your most-used projects together. Sync and Push show how many revisions are waiting in each direction.

The workspace starts with two panes. Open **Current branch** to find branches and tags, or pin both trees on the left from **View → Show branches and tags sidebar**. Pinning hides the branch dropdown. Collapse the sidebar to bring it back. The app remembers your layout, column choices, language, theme and syntax color scheme.

[See the repository picker and sidebar controls](docs/en/manual/03-workspace-and-navigation.md)

## Browse files and preview assets

Browse the local folder tree with clear status indicators showing tracked, modified, and local-only files, plus live collaborative lock badges. Preview source code with syntax highlighting (including Godot GDScript and GDShader) and toggle Markdown files between rendered and source views. Check file history, open in the default application, or jump from a modified file directly to its diff in **Changes**.

![Rotating and zooming a 3D model in Lore Client](docs/img/lore-client-model-en.png)

Preview textures, 3D models, audio, fonts, PDFs, CSV tables and archive contents. Inspect supported Unreal, Unity, Godot and Blender assets without launching their editors. Explore file dependencies, choose a selective sync view and manage layers and linked repositories.

## Review and commit changes

Stage files or folders, jump across changes with the diff overview ruler and hunk navigation, compare in unified or split view (with full-file expansion) or launch an external tool directly, and create a revision (with optional immediate push). See collaborative lock badges directly on files and acquire or release locks in one click. Resolve conflicts directly in the app or use a configured merge tool.

![Staged and unstaged files alongside the selected diff](docs/img/lore-client-changes-en.png)

## Explore history and manage branches

Follow the current branch in flat mode or switch to the topology graph to trace merges. Inspect authors, Markdown commit descriptions, changed files and complete revision trees. Compare branches, cherry-pick or revert revisions, and tag important milestones.

![Filtering and pinning the branch picker](docs/img/lore-client-picker-en.png)

## Work with your team

Browse remote projects, publish a local repository, and follow long operations in one place. Manage signed-in identities in **Client Settings → Accounts** and choose a different account for each repository. **Repository → Settings** contains the current project's server, sync rules, collaboration tools and maintenance actions.

Lore Client is in preview. Verify important workflows before using it with production repositories.

## Documentation

- [User manual](docs/en/manual/README.md)
- [Developer guide](docs/en/DEVELOPMENT.md)
- [中文说明](docs/zh/README-zh.md)
- [中文使用手册](docs/zh/manual/README.md)
- [中文开发者指南](docs/zh/DEVELOPMENT.md)
