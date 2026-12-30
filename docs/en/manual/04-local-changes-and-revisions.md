# Local Changes and Creating Revisions

## Scan and views

The **Changes** tab shows **Unstaged** content that will not enter the next Revision and **Staged**
content that will. Switch between Flat and Tree views. Expand/Collapse all changes folder
visibility only; it does not clear file or folder selection.

![Lore Client Local Changes, staging areas, lock badges, and Diff in English](../../img/lore-client-changes-en.png)

_Unstaged and Staged content remain separate while the right pane loads the real Diff with overview ruler, hunk navigation, and live collaborative lock badges._

File and directory selections are independent. Selecting a directory does not implicitly
highlight every child file.

## Desktop selection

| Input | Result |
| --- | --- |
| Click | Select one object. |
| Ctrl/Cmd-click | Add or remove one object. |
| Shift-click | Select a contiguous range from the primary item. |
| Ctrl/Cmd+A | Select the current actionable set. |
| Right-click selected item | Preserve the aggregate selection and promote the clicked item as primary context. |

Collapsing a directory does not clear selected descendants.

## Stage and Unstage

Double-click, press Enter, click the hover-only `+`/`−`, use the context menu, or choose
**Stage all/Unstage all**. A directory action expands to explicit repository-relative
paths and does not change directory selection or expansion.

The horizontal splitter between areas supports drag, keyboard adjustment, and reset.

## Real Diff

The right side reads actual workspace and baseline content. Line statistics appear only
after the selected Diff loads; unknown values are not shown as `+0/−0`.

Text Diff supports context lines, whitespace preferences, split/unified layout, full-file expansion, a draggable **Diff overview ruler** (highlighting added/deleted regions across the file), and **Previous / Next change** hunk navigation buttons. Binary and structured previews
include common images, TGA/TIFF/DDS/KTX2/EXR textures, one PDF page at a time, bounded
CSV tables, common 3D formats, WAV/OGG/MP3/FLAC audio, TTF/OTF fonts, read-only
ZIP/PAK/AssetBundle/PCK directories, and bounded Unreal/Unity/Godot/Blender metadata.
Encrypted or version-dependent directories explicitly fall back to trusted container
metadata instead of guessed entries. For text-backed SVG and CSV, enabling binary Diff uses
the image/table preview; disabling it switches to the source text Diff. Other binary and
structured formats stop content reads in both workspace and Revision views when disabled.

## File context menu

Depending on state and selection, the menu includes Open, External Diff/Merge (launches directly without confirmation), Save as
Patch, Show in File Manager, History, collaborative locks (acquire/release directly with real-time lock badges shown on file rows and the Diff header), Stage/Unstage,
Discard, Stage all, Ignore paths/extensions, **Mergeability** (opens a compact dialog and applies directly), and Copy paths.

**Ignore selected paths** applies to the selected locations. Ignoring `trace.log` at the repository root leaves files with that name in subdirectories visible. Use **Ignore selected extensions** to match files by extension in any directory.

Shared rules go into `.loreignore` at the repository root. If the repository has only a legacy `.urcignore`, the client appends rules to that file. Existing comments, blank lines, encoding and line endings are preserved.

**Ignore selected paths/extensions on this instance only** writes to `.lore/ignore` in this working copy, or `.urc/ignore` in a legacy repository. These rules stay out of revisions. Lore skips re-inclusion rules starting with `!` in this file and issues a warning.

Both scopes apply only to files Lore does not yet track.

**Mergeability** sets or clears Lore’s per-file mergeability override for the selected files
and stages the change for the next Revision: **Mark as unmergeable** forces Lore to treat
the file as non-auto-mergeable, **Mark as mergeable** explicitly allows automatic merging,
and **Follow repository rules (Auto)** clears the per-file override so repository rules
apply again.

If Lore has no recoverable file-level Stash, Stash is disabled with a reason. Save as
Patch is a one-way export and is not presented as Stash.

## External Diff and Merge

Local files can be passed directly. Historical or missing sides use controlled temporary
files. Arguments are passed individually without a Shell. Missing programs, invalid
paths, or incomplete templates produce explicit failures.

## Create a Revision

1. Verify the staged count.
2. Enter a message describing intent.
3. Verify repository or client-default identity, and optionally check **Push** to push the current Branch right after committing.
4. Click **Create Revision** (executes directly without an extra confirmation dialog).

Only staged content enters the new immutable Revision. Unstaged work remains.

## Conflict sessions

Merge, Cherry-pick, and Revert compare real before/after state. When a new conflict
session appears, Lore Client opens Local Changes, focuses conflicts, and disables normal
Stage, Unstage, Discard, and Ignore. Unknown conflict types remain read-only.

When unresolved count reaches zero, create the final conflict Revision using the
operation-specific editable message. The session ends only after that succeeds.

- **Restart** discards current resolution work and restores the operation’s initial conflict state.
- **Abort** attempts to restore the pre-operation state.

Both show repository, operation, and overwrite/recovery impact before running.

A Link conflict can appear without any file conflict. In Local Changes, check the
mount path and the two revision IDs. Choose the current or incoming pin for each
mount, then commit the merge. Finish or abort the merge before downgrading Lore.

## Discard risk

Discard writes to local files and generally cannot be undone in Lore Client. Verify the
repository-relative paths, backup untracked work, and confirm the primary item and total
count before a batch action.

[Previous: Workspace](03-workspace-and-navigation.md) · [Next: History, Branches, and Tags](05-history-branches-and-tags.md)
