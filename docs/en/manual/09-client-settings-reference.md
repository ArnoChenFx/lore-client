# Client Settings Reference

Client Settings includes **General**, **Accounts**, **Integrations**, **Storage**, and
**Maintenance**. Each section is organized into clear cards, and changes apply and persist immediately without a Save button.

![Lore Client General settings page in English](../../img/lore-client-settings-en.png)

_Choose a category on the left; General combines appearance, language, code & diff color schemes, default commit identity, and binary diff preview limits._

## 1. General

### Appearance & Interface Language

Choose **Use System Setting**, **Dark**, or **Light**. Theme does not affect repository content.

Choose **Simplified Chinese (`zh-CN`)** or **English (`en-US`)**. Language changes immediately. With
no saved preference, an operating-system language beginning with `zh` selects Chinese;
other recognized languages select English.

### Code & Diff Color Schemes

Choose independent dark and light syntax highlighting color schemes from the built-in presets, or use **Import .json…**, **Reload**, and **Open folder** to manage custom VS Code / TextMate JSON themes.

### Default Commit Identity

Enter Author name (up to 240 characters) and Email (up to 254), or **Clear**. It is
encoded as a Lore identity and used only when the repository has no identity.

Priority is repository identity, client default, then structured failure. The default is
not written back into a repository and never replaces historical authors. Gravatar is
requested transiently from email; text and local initials remain when unavailable.

### Binary Diff & Preview Limit

Toggle binary previews globally and configure the per-file preview size limit (MiB).

## 2. Accounts

![Account management and sign-in options in Client Settings](../../img/lore-client-accounts-en.png)

Accounts are device-level resources and remain available in **Client Settings → Accounts** without an open
repository. The left pane lists stored accounts; the right pane switches between Account
details and repository assignments. Raw JWTs remain inside the Rust/Lore credential store.

| Parameter | Exact effect |
| --- | --- |
| **Remote server** | Temporary server root for this sign-in; it does not edit repository configuration. |
| **Token type** | Authentication-service type identifier; not a display label. |
| **Auth service URL** | Optional override only when authentication lives at another endpoint; blank uses Lore default. |
| **Access Token** | Required one-time secret in a password field, cleared immediately after submission. |

**Sign in with browser** opens system authentication. Token is not returned, persisted,
toasted, or stored in account data.

- **Refresh** lists identities, auth URLs, resource/domains, and expiration.
- The display name comes from the locally stored credential issued by the Auth service and falls back to the stable User ID when the credential has no usable name. Empty authorized domains do not mean full access.
- **Sign out** targets an exact auth URL and user ID, not a fuzzy display name.
- **Clear all** is a confirmed dangerous credential removal.

Under the **Repositories** tab, each open local repository can select a specific account or
return to **Automatic selection**. The preference file stores only repository path, Auth URL,
and User ID; it never stores a token or rewrites `.lore/config.toml`.

The fixed Lore 0.x API uses the same identity to select a JWT and to record the Revision
creator for protected operations. An assigned account therefore affects that identity;
removing the assignment leaves the repository's original commit identity configuration intact.

## 3. Integrations

![External merge and diff tool integrations in Client Settings](../../img/lore-client-integrations-en.png)

Configure separate **External Merge Tools** and **External Diff Tools**. Add Visual Studio
Code, Cursor, Beyond Compare, P4Merge, Meld, or Custom. Each group supports several tools.

### List actions

Select a row to edit. **Add external tool** creates a preset/custom entry. **Set as
primary** controls the default context-menu tool. **Remove** deletes it, promoting the
next entry when needed. Availability shows whether the command resolves on this system.

### Tool name and executable

Name is user-facing and limited to 128 characters. Executable accepts an absolute path
or a command resolved from system `PATH`; **Choose** opens a file picker. Do not put
arguments in this field.

### Argument template

Each line is one independent argument and never passes through a Shell.

Diff requires:

- `{before}` and `{after}`;
- optional `{beforeLabel}` and `{afterLabel}`.

Merge requires:

- `{base}`, `{local}`, `{remote}`, and `{merged}`;
- optional corresponding `*Label` title placeholders.

An empty name/command or missing required placeholder marks the configuration incomplete
and prevents a silent incorrect launch.

## 4. Storage

### Use Shared Store automatically

Lore reuses one Fragment Store by remote for future Clones. Existing repositories are not
silently migrated, and the current supported Lore version cannot turn it off per Clone.

### Refresh

Rescans configured Stores, size, file count, directory existence, and scan errors.

### Create Shared Store

| Parameter                         | Meaning                                                               |
| --------------------------------- | --------------------------------------------------------------------- |
| **Target server**                 | Required, e.g. `lore://127.0.0.1:41337`; used only for this creation. |
| **Device-level parent directory** | Optional; blank uses Lore’s default location.                         |
| **Choose/Clear**                  | Select or reset the parent.                                           |
| **Size and fragment limits** | Optional. Defaults are 10,240 MiB and 2,000,000 fragments. |
| **Create Shared Store**           | Create, then reload status; disabled with no target server.           |

This server does not edit repository configuration or the server browser’s temporary
address.

The summary shows Store count and current unique Fragment usage. Lore Client does not
display invented savings without a reliable non-deduplicated baseline. Each row reports
remote, local path, size/file count, missing directory, and scan errors.

### Read registry

Lore keeps its own registry of Shared Stores, separate from the size scan above. **Read
registry** lists every registered store with its remote and local path.

**Also list the repositories using each store** is off by default: Lore has to load every
store to search for the instances using it, so the query slows down as stores accumulate.
Leave it off for a quick registry read, or turn it on to see which repositories back each
store (each row then lists instance paths, or states that none are using it).

## 5. Maintenance

### Application Logs

The desktop app writes startup events, operation names and outcomes, and unhandled errors to `lore-native.log` and `app.log`. **Open Log Directory** opens the platform log directory under `com.arnochenfx.loreclient` in your system file manager:

- Windows: `%APPDATA%\com.arnochenfx.loreclient\logs`;
- macOS: `~/Library/Application Support/com.arnochenfx.loreclient/logs`;
- Linux: `$XDG_CONFIG_HOME/com.arnochenfx.loreclient/logs`, or `~/.config/com.arnochenfx.loreclient/logs`.

Lore Client does not log sensitive command arguments and redacts common Token, JWT, password, and URL credential patterns. Logs can still contain local repository paths or error details, so review them before sharing.

(To reset sidebar and Inspector pane widths, use **View → Restore default pane widths** from the main window menu bar.)

### Application Updates

**Automatically check for updates** is enabled by default. When disabled, release desktop builds do not query GitHub
Releases after startup;

The section reports current version, checking, up-to-date, available, check failure,
install failure, or an unsupported runtime. **Check for updates** is available in a
desktop release with no update task running. **Download, install, and restart** exits the
current application, so finish or save active work first.

## Scope boundaries

| Setting                                                          | Scope                                   |
| ---------------------------------------------------------------- | --------------------------------------- |
| Theme, language, layout, external tools, automatic update checks | This device/client                      |
| Default identity                                                 | This device; fallback only              |
| Shared Store automatic policy                                    | This device                             |
| Repository identity and remote URL                               | Current repository, in Repository Settings |
| Server browsing address                                          | Current dialog only                     |
| Clone advanced parameters                                        | One Clone only                          |

[Previous: Repository Settings](08-repository-tools-reference.md) · [Next: Troubleshooting](10-troubleshooting-and-safety.md)
