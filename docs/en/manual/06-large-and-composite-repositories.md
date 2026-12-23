# Large and Composite Repositories

Lore Client’s large-project features control what appears in this workspace, what is
retrieved through explicit dependencies, what composition enters shared history, and
what remains a private local overlay.

## Reduce the workspace with a View

1. Open **Repository Settings → Selective Sync View**.
2. Enter ordered path rules.
3. Click **Preview impact**.
4. Review included files, materialize/dematerialize counts, estimated size, and paths.
5. Click **Apply View** only while the preview remains current and valid.

Example:

```text
# Exclude everything
**
# Include the current map subtree
!Content/Maps/
```

Applying a View can remove historical files from local disk, but never deletes them from
the Revision. Local changes, staging, or conflicts block application.

## Use file dependencies for a task closure

A dependency edge states that a source file requires a target file. Tags can distinguish
purposes such as `runtime` or `high-resolution`.

Enter root files, optional tags, recursion, a depth (`0` means unlimited), and optionally
reverse direction to ask “what depends on this?” The result graph supports left-button
panning, pointer-centered wheel zoom, zoom buttons, and Fit. Selecting a node can fill
the edge editor; selecting an edge shows exact paths/tags and enables deletion.

**Dependency-driven Sync** materializes the selected closure after confirmation. It
cannot discover unregistered dependencies by guessing file contents.

## Layer: a private local overlay

Layer creation uses Mount path, Source repository, Source path, and optional Metadata.
Removing one can either keep untracked Layer files or **Purge Layer files**, which is a
destructive local-disk action.

If a Layer still carries uncommitted staged work or local modifications, Lore refuses
the removal and explains why; commit or discard those changes first, then retry.

A Layer never enters the parent history. Use it for private tools, assets, or CI overlays;
use a Link when every collaborator must reproduce the same composition.

## Link: a pinned dependency in parent history

Link creation uses Repository URL, Mount path, Source path, optional Pin, and **Disable
automatic Link branching**. Add, pin update, and removal are staged for the next parent
Revision.

A Pin fixes an exact source Revision; a moving source Branch cannot silently upgrade the
parent. The linked repository remains a separate permission boundary.

The **Details** action on a Link row reads the full state of one link: mount and source
paths, the follow mode (following the parent branch or pinned to an explicit branch),
the pinned Revision, the remote latest of the pinned branch (shown as unavailable when
the remote was not consulted), and the link's own staged state plus its staged file
count.

Lore refuses a Link removal that would destroy uncommitted local edits inside the link,
and explains why.

## Shared Store: reuse content across Instances

Create a Shared Store under **Client Settings → Storage** and optionally enable automatic
use. Future Clones locate a Store by remote. Automatic mode cannot be overridden off for
one Clone in the current supported Lore version.

Shared Store reuses Fragments and cache, not View, Branch, staging, or local changes. A
missing directory is reported even if its configuration still exists.

## Binary and structured Diff

| Type | Preview |
| --- | --- |
| Images, TGA, TIFF, DDS, EXR | In-app image preview; non-browser formats are converted at the Rust boundary, with HDR tone mapping for EXR. |
| SVG | Rasterized to a bounded PNG at the Rust boundary; scripts, links, and external/data image resources are not passed to the WebView. |
| KTX2 | WebGL Canvas using the app-bundled Basis transcoder, without a CDN. |
| PDF | In-app parser drawing the current page only. |
| CSV | Bounded, read-only table when Binary Diff is enabled; source text Diff when disabled. |
| OBJ, FBX, GLTF, GLB | In-app Canvas without external resource loading. |
| WAV, OGG, MP3, FLAC | Non-autoplay in-app audio controls; the underlying codec must still be available to the system media pipeline. |
| TTF, OTF | Lifecycle-bound in-memory font specimen, unloaded when the preview closes. |
| ZIP, Quake PAK | Read-only directory and size information without extracting entry bodies. |
| Unity AssetBundle, Godot PCK | Bounded directories; LZMA, legacy, or encrypted directories explicitly fall back to container information. |
| Unreal PAK | Reliable footer and index metadata; versioned indexes are not guessed as directory entries. |
| Unreal `.uasset`, `.umap` | Validated editor thumbnails from the package thumbnail table and stable Summary fields, including large workspace packages; asset-body images are not guessed when no thumbnail exists. |
| Blender `.blend` | Editor thumbnails from the `TEST` block, including large workspace files, plus versions, block counts, and safely countable object types. |
| Unity `.assets`, Godot `.res` | Stable headers, versions, sizes, and safely countable object types. |
| Other binary | Metadata/comparison or an explicit unsupported reason. |

Content is read on demand for the primary selection. Text-backed SVG and CSV switch to source
text Diff when Binary Diff is disabled; other preview formats stop content reads in both workspace
and Revision changes.

Container directories are entry-limited, and texture decoding has separate dimension and memory
budgets. Full source payloads use a 20 MiB embedded-preview limit by default. Change the per-file
limit from **Client Settings → General → Binary Preview** to any value of at least 0.01 MiB
(fractions allowed); the setting has no product-level maximum and applies immediately to current
and future previews. Higher limits increase memory use and IPC traffic.

Large workspace and Revision `.blend`, `.uasset`, and `.umap` files are the narrow exception:
Lore Client first reads only bounded headers, thumbnail tables, and the referenced image through
content-addressed range reads instead of loading or transferring the complete asset. When the
range read fails or the asset has no embedded thumbnail, files within the configured limit fall
back to a full read to keep complete parsing (for example GLB model previews), while oversized
files stay in metadata-only mode and are never fully downloaded just to extract a thumbnail.
Other oversized content uses the same file-size fallback. Previewing never extracts archives,
executes scripts, follows symlinks, or reads resources outside the container.

## Choosing the mechanism

| Need | Use |
| --- | --- |
| Only selected paths on this machine | View |
| Root assets and explicit dependencies | Dependency-driven Clone/Sync |
| Private local overlay | Layer |
| Reproducible pinned external component | Link |
| Reuse storage across directories | Shared Store |
| Independent work states for one repository | Multiple Instances |

[Previous: History](05-history-branches-and-tags.md) · [Next: Clone Page Reference](07-clone-page-reference.md)
