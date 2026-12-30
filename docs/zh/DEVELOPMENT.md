# Lore Client 开发者指南

[English](../en/DEVELOPMENT.md) · [用户说明](README-zh.md)

本指南提供从全新检出代码到完成验证提交的最短路径；产品特性请查阅用户说明。

## 快速开始

### 前置依赖

请安装以下工具：

- Bun 1.5.0（用于单元测试、格式化、静态检查与发布脚本；通过 `bun --version` 检查）。
- 稳定版 Rust 工具链（含 Cargo 与 `rustfmt`）。
- [Native Shell (NSH)](https://github.com/longbridge/nsh/releases)（通过 `nsh --version` 检查）。
  - macOS / Linux：`curl -fsSL https://nsh.dev/install.sh | sh`
  - Windows（PowerShell）：`irm https://nsh.dev/install.ps1 | iex`
- Git LFS 3.x。
- Linux 平台额外需要 GTK4 开发依赖（`libgtk-4-dev`、`libfontconfig1-dev`、`pkg-config`）。
- Windows 平台需要 Visual Studio Build Tools（MSVC）以及 Inno Setup 6（用于生成安装程序）。

安装锁定的脚本工具依赖：

```powershell
git lfs install
git lfs pull
bun install --frozen-lockfile
```

### 运行、测试与打包

所有命令均在仓库根目录执行：

```powershell
bun run dev                  # 启动原生桌面客户端并开启热重载（nsh run）
bun run check                # 检查 TSX 类型与 Rust 原生扩展（nsh check）
bun run test                 # 运行 Bun 纯逻辑与契约单元测试
bun run test:native          # 运行 NSH 无头 UI 测试套件（tests/*.test.tsx）
bun run test:native:windows  # 在真实 Windows 窗口中运行 NSH UI 套件
bun run test:rust            # 运行 crates/lore-core 与 ext/loreclient-native 的 Rust 单元测试
bun run lint                 # Bun 类型感知静态检查（`bun lint`）
bun run format:check         # Bun 代码格式检查（`bun fmt --check`）
```

打包可安装的原生客户端产物：

```powershell
bun run build:windows        # 在 artifacts/native-windows/ 生成 Windows 目录（lore-client.exe）、更新 ZIP 与 Inno Setup 安装程序
bun run build:macos          # 在 artifacts/native-macos/ 生成 macOS 应用与归档
bun run build:linux          # 在 artifacts/native-linux/ 生成 Linux 发行包
```

首次 Rust 构建会同时编译嵌入式 Lore（`crates/lore-core`）与原生扩展模块（`ext/loreclient-native`），耗时与磁盘占用较高；后续仅修改 TSX 时会复用已缓存的发布 runner。

## 仓库目录结构

| 职责 | 路径 |
| --- | --- |
| 应用入口与 NSH 清单 | `App.tsx`、`nsh.json`、`nsh.lock`、`.cargo/config.toml` |
| 应用壳层、导航、弹层与工作区状态 | `src/app/` |
| 共享原生 UI 原语与 Lucide 图标路径 | `src/ui/` |
| 主工作区视图（浏览、历史、变更、检查器、预览与 Diff） | `src/views/` |
| 客户端设置与仓库设置页 | `src/settings/` |
| 稳定 DTO 类型定义 | `src/types.ts` |
| 原生 Lore 网关、读取器与命令白名单 | `src/services/lore/` |
| 领域模型（工作区文件、历史轨道模式、依赖图、读取状态） | `src/features/` |
| 宿主无关纯工具函数（Diff 解析、文件树、提交草稿、账户、配色方案） | `src/shared/portable/` |
| 简体中文与英文多语言资源 | `src/i18n/locales/` |
| 仅测试夹具使用的示例数据 | `src/demo/repositoryData.ts` |
| 嵌入式 Rust Lore 核心适配库与上游补丁 | `crates/lore-core/` |
| NSH Rust 扩展（语法高亮、3D/PDF/字体渲染、原生桥接） | `ext/loreclient-native/` |
| NSH 原生 UI 测试与夹具 | `tests/` |
| 版本同步与发布校验脚本 | `scripts/` |
| 对外中英文文档与截图 | `README.md`、`docs/en/`、`docs/zh/`、`docs/img/` |

请勿提交构建产物、`.nsh/` 缓存、Rust `target/`、`artifacts/` 或临时日志。

## 架构要点

- **统一原生宿主**：`App.tsx` 将本地 Rust 扩展（`ext/loreclient-native`）注入 `nativeReader.ts` 与 `nativeGateway.ts`。界面组件只消费 `src/types.ts` 中的稳定 DTO，不在前端拼接 CLI 命令或解析终端文本。
- **Rust 适配层边界**：`crates/lore-core` 封装所有对固定提交版本 Epic Games Lore 的调用（锁文件见 `crates/lore-core/Cargo.lock`），按规范化仓库路径串行执行写操作，校验仓库相对路径与符号链接越界，并保证一次性认证令牌不进入偏好或日志。模块拆分说明见 [Lore 适配层模块说明](development/lore-adapter-modules.md)。
- **语法高亮与资产渲染**：`ext/loreclient-native` 内置 16 套明暗 TextMate 配色方案（支持用户导入自定义 JSON 主题）、`syntect` + `two-face` 语法集（额外内置 `GDScript.sublime-syntax` 与 `GDShader.sublime-syntax`），以及离线 PDF（`hayro`）、三维模型（`ufbx` / `gltf`）与字体（`ttf-parser`）渲染器。
- **新增 Lore 命令**：需同步更新 `crates/lore-core/src/lore_adapter/native_calls.rs`、`src/services/lore/nativeCalls.ts`、`src/services/lore/nativeFields.ts`、中英文多语言资源及对应测试。`src/services/nativeGateway.test.ts` 会自动校验前后端命令白名单与参数签名一致性。
- **多语言规范**：所有用户可见文本、可访问名称、提示、确认框与错误说明必须同时维护 `src/i18n/locales/zh-CN.*` 与 `en-US.*` 并保持键集合一致，禁止在模块顶层缓存翻译结果。
- **偏好与日志目录**：统一保存在平台配置目录 `com.arnochenfx.loreclient` 下（`client-preferences.json`、`color-schemes/`、`revision-author-cache.json`、`logs/`）。
- **Cargo 补丁与体积优化**：根目录 `.cargo/config.toml` 声明了 `quinn-proto` 与 `glob-match` 路径补丁以及 `[profile.runner]` 体积优化（`opt-level = "z"`，热路径保留 `opt-level = 3`）。请在仓库根目录运行 `cargo` 与 `nsh` 命令以自动应用这些配置。

## 发布流程

1. 同步更新 `package.json`、`nsh.json`、`nsh.lock`、`crates/lore-core/Cargo.{toml,lock}` 与 `ext/loreclient-native/Cargo.{toml,lock}` 的版本号：
   ```powershell
   bun run version:set 0.2.25
   ```
2. 运行版本与全量测试校验：
   ```powershell
   bun run release:prepare --check v0.2.25
   bun run lint && bun run format:check && bun run test && bun run test:rust && bun run check && bun run test:native
   ```
3. 在 GitHub 仓库 Secrets 中配置与 `nsh.json` 里 `updater.publicKey` 匹配的 `NSH_UPDATER_SECRET_KEY`（由 `nsh keygen` 生成）。推送 `vX.Y.Z` 标签后，`.github/workflows/release.yml` 会自动校验版本与签名密钥匹配性、构建 Windows、Linux、macOS 三端原生包、调用 `nsh update-manifest` 生成并签名 `latest.json` 与 `latest.json.sig`，最后生成变更日志并发布 GitHub Release。
