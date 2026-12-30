# Lore Client Developer Guide

[中文](../zh/DEVELOPMENT.md) · [User guide](../../README.md)

This guide is the shortest path from a fresh checkout to a validated contribution. For product features, read the user guide.

## Quick start

### Prerequisites

Install:

- Bun 1.5.0 (used for unit tests, formatting, linting, and release scripts; check with `bun --version`).
- The stable Rust toolchain with Cargo and `rustfmt`.
- [Native Shell (NSH)](https://github.com/longbridge/nsh/releases) (`nsh --version`).
  - macOS / Linux: `curl -fsSL https://nsh.dev/install.sh | sh`
  - Windows (PowerShell): `irm https://nsh.dev/install.ps1 | iex`
- Git LFS 3.x.
- On Linux: GTK4 development packages (`libgtk-4-dev`, `libfontconfig1-dev`, `pkg-config`).
- On Windows: Visual Studio Build Tools (MSVC) and Inno Setup 6 (for installer packaging).

Install the locked JS tooling dependencies:

```powershell
git lfs install
git lfs pull
bun install --frozen-lockfile
```

### Run, test, and package

Run all commands from the repository root:

```powershell
bun run dev                  # Launch native desktop app with hot reload (nsh run)
bun run check                # Type-check TSX and Rust extension (nsh check)
bun run test                 # Run Bun pure logic & contract unit tests
bun run test:native          # Run NSH headless UI test suite (tests/*.test.tsx)
bun run test:native:windows  # Run NSH UI suite against the real Windows host
bun run test:rust            # Run crates/lore-core and ext/loreclient-native Rust unit tests
bun run lint                 # Bun type-aware linter (`bun lint`)
bun run format:check         # Bun formatter check (`bun fmt --check`)
```

Package installable native bundles:

```powershell
bun run build:windows        # Windows directory (lore-client.exe), ZIP, and Inno Setup installer in artifacts/native-windows/
bun run build:macos          # macOS app archive in artifacts/native-macos/
bun run build:linux          # Linux bundle in artifacts/native-linux/
```

The first Rust build compiles both embedded Lore (`crates/lore-core`) and the native host extension (`ext/loreclient-native`), which takes extra time and disk space. Subsequent TSX-only rebuilds reuse the cached runner.

## Repository layout

| Area | Location |
| --- | --- |
| App entry point & NSH manifest | `App.tsx`, `nsh.json`, `nsh.lock`, `.cargo/config.toml` |
| App shell, navigation, dialogs, and state desk | `src/app/` |
| Shared native UI primitives and Lucide icon paths | `src/ui/` |
| Workspace views (Browse, History, Changes, Inspector, Previews, Diffs) | `src/views/` |
| Client and repository settings views | `src/settings/` |
| Stable DTO types | `src/types.ts` |
| Native Lore gateway, reader, and command allowlist | `src/services/lore/` |
| Domain models (workspace files, history lane modes, dependency graph, native reader state) | `src/features/` |
| Host-agnostic pure helpers (diff parsing, tree models, commit drafts, accounts, color schemes) | `src/shared/portable/` |
| Simplified Chinese and English localization resources | `src/i18n/locales/` |
| Sample data for test fixtures only | `src/demo/repositoryData.ts` |
| Embedded Rust Lore core adapter library & vendored patches | `crates/lore-core/` |
| NSH Rust extension (syntax highlighting, 3D/PDF/font preview rendering, native bridge) | `ext/loreclient-native/` |
| NSH UI tests and fixtures | `tests/` |
| Version & release validation scripts | `scripts/` |
| Public documentation and images | `README.md`, `docs/en/`, `docs/zh/`, `docs/img/` |

Do not commit generated dependencies, `.nsh/` build cache, Rust `target/` directories, `artifacts/`, or temporary logs.

## Architecture notes

- **Single native host**: `App.tsx` connects the local Rust module (`ext/loreclient-native`) into `nativeReader.ts` and `nativeGateway.ts`. UI components consume stable DTOs from `src/types.ts` and never invoke CLI commands or parse CLI output.
- **Rust adapter boundary**: `crates/lore-core` encapsulates all calls to the pinned Epic Games Lore library (`rev` locked in `crates/lore-core/Cargo.lock`), serializes write operations by canonical repository path, validates paths and symlink boundaries, and keeps one-time auth tokens out of preferences and logs. See [Lore adapter modules](development/lore-adapter-modules.md).
- **Syntax highlighting and asset rendering**: `ext/loreclient-native` bundles TextMate themes (matching the 16 built-in dark/light presets plus custom JSON schemes) and syntaxes (via `syntect` + `two-face`, plus bundled `GDScript.sublime-syntax` and `GDShader.sublime-syntax`), as well as offline PDF (`hayro`), 3D (`ufbx` / `gltf`), and font (`ttf-parser`) renderers.
- **Adding a Lore command**: Update `crates/lore-core/src/lore_adapter/native_calls.rs`, `src/services/lore/nativeCalls.ts`, `src/services/lore/nativeFields.ts`, both locale files under `src/i18n/locales/`, and relevant tests. `src/services/nativeGateway.test.ts` verifies that TypeScript allowlists and argument schemas match Rust.
- **Localization**: All user-visible strings, labels, tooltips, confirmations, and error descriptions must use `src/i18n/locales/zh-CN.*` and `en-US.*` with matching key shapes. Never read translations at module top level.
- **Preferences & logs**: Stored under the platform config directory for `com.arnochenfx.loreclient` (`client-preferences.json`, `color-schemes/`, `revision-author-cache.json`, and `logs/`).
- **Rust Cargo patches**: `.cargo/config.toml` at the repository root provides the vendored `quinn-proto` and `glob-match` path patches and `[profile.runner]` size optimization (`opt-level = "z"` with `opt-level = 3` for hot crates). Run `cargo` commands from the repository root (or `--manifest-path crates/lore-core/Cargo.toml`) so patches apply consistently.

## Release workflow

1. Bump versions across `package.json`, `nsh.json`, `nsh.lock`, `crates/lore-core/Cargo.{toml,lock}`, and `ext/loreclient-native/Cargo.{toml,lock}`:
   ```powershell
   bun run version:set 0.2.25
   ```
2. Verify versions, lint, formatting, and tests:
   ```powershell
   bun run release:prepare --check v0.2.25
   bun run lint && bun run format:check && bun run test && bun run test:rust && bun run check && bun run test:native
   ```
3. Configure the repository secret `NSH_UPDATER_SECRET_KEY` matching `updater.publicKey` in `nsh.json` (generated via `nsh keygen`). Push a signed/annotated `vX.Y.Z` tag. `.github/workflows/release.yml` validates versions and key parity, builds Windows, Linux, and macOS packages via `nsh package`, generates and signs `latest.json` + `latest.json.sig` via `nsh update-manifest`, and publishes the GitHub Release with generated commit notes.
