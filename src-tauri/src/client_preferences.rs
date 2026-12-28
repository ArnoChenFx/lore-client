use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

use crate::asset_preview::{binary_preview_limit_bytes, DEFAULT_BINARY_PREVIEW_LIMIT_MIB};
use crate::atomic_file::write_file_atomically;
use crate::lore_adapter::{
    resolve_existing_repository_path, sync_auth_account_bindings, LoreCommandError,
};

/// 当前偏好文件格式版本；后续调整字段语义时在 Rust 边界执行显式迁移。
const CLIENT_PREFERENCES_VERSION: u32 = 5;
const PREFERENCES_FILE_NAME: &str = "client-preferences.json";

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceLayoutPreference {
    pub sidebar_width: f64,
    pub inspector_width: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub primary_width: Option<f64>,
}

/// 工作区与 Revision Diff 共用的持久化显示参数。
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct DiffPreference {
    pub context_lines: u32,
    /// Diff 视图布局：`unified`（统一视图）或 `split`（左右分栏），与前端枚举保持一致。
    pub diff_style: String,
    /// unified 模式下是否展开全文：开启后按需读取完整前后文件内容并显示所有未变化行。
    pub expand_full_file: bool,
    pub ignore_whitespace_eol: bool,
    pub ignore_whitespace_inline: bool,
    /// 暗色模式下代码与 Diff 使用的配色方案标识（内置名或 `custom:<slug>`）。
    pub dark_color_scheme: String,
    /// 浅色模式下代码与 Diff 使用的配色方案标识（内置名或 `custom:<slug>`）。
    pub light_color_scheme: String,
}

impl Default for DiffPreference {
    fn default() -> Self {
        Self {
            context_lines: 3,
            diff_style: "unified".to_owned(),
            expand_full_file: false,
            ignore_whitespace_eol: false,
            ignore_whitespace_inline: false,
            dark_color_scheme: "lore-diff-dark".to_owned(),
            light_color_scheme: "lore-diff-light".to_owned(),
        }
    }
}

impl Default for WorkspaceLayoutPreference {
    fn default() -> Self {
        Self {
            sidebar_width: 224.0,
            inspector_width: 520.0,
            primary_width: None,
        }
    }
}

/// 外部 Diff 工具及其无 Shell 参数模板。
///
/// 参数数组会逐项传给 `std::process::Command`；偏好层只限制大小，模板完整性在实际
/// 启动时校验，使用户编辑中间态不会导致整个偏好文件保存失败。
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ExternalDiffPreference {
    pub id: String,
    pub kind: String,
    pub name: String,
    pub executable: String,
    pub arguments: Vec<String>,
    pub primary: bool,
}

/// 仓库到账户的脱敏绑定；Token 只由 Lore 凭据存储持有。
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct RepositoryAuthAccountBinding {
    pub repository_path: String,
    pub auth_url: String,
    pub user_id: String,
}

/// 本地项目的客户端名称、Tab 颜色与工作区图标覆盖；不会写入 Lore 仓库配置。
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct RepositoryTabCustomization {
    pub repository_path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
}

/// 单个本地仓库在本地更改树视图中按暂存分区折叠的目录，路径相对仓库根目录。
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct RepositoryCollapsedDirectories {
    pub repository_path: String,
    pub unstaged: Vec<String>,
    pub staged: Vec<String>,
}

impl Default for ExternalDiffPreference {
    fn default() -> Self {
        Self {
            id: "diff-none".to_owned(),
            kind: "none".to_owned(),
            name: String::new(),
            executable: String::new(),
            arguments: vec!["{before}".to_owned(), "{after}".to_owned()],
            primary: false,
        }
    }
}

fn default_external_tools(mode: &str) -> Vec<ExternalDiffPreference> {
    ["beyondCompare", "cursor", "p4merge", "vscode", "meld"]
        .into_iter()
        .map(|kind| {
            let (name, executable) = match kind {
                "beyondCompare" => ("Beyond Compare", "BCompare"),
                "cursor" => ("Cursor", "cursor"),
                "p4merge" => ("P4Merge", "p4merge"),
                "meld" => ("Meld", "meld"),
                _ => ("Visual Studio Code", "code"),
            };
            let arguments = if mode == "diff" {
                match kind {
                    "vscode" | "cursor" => vec!["--wait", "--diff", "{before}", "{after}"],
                    "beyondCompare" => vec![
                        "/lefttitle={beforeLabel}",
                        "/righttitle={afterLabel}",
                        "{before}",
                        "{after}",
                    ],
                    "meld" => vec![
                        "--label={beforeLabel}",
                        "{before}",
                        "--label={afterLabel}",
                        "{after}",
                    ],
                    _ => vec![
                        "-nl",
                        "{beforeLabel}",
                        "-nr",
                        "{afterLabel}",
                        "{before}",
                        "{after}",
                    ],
                }
            } else {
                match kind {
                    "vscode" | "cursor" => {
                        vec![
                            "--wait", "--merge", "{remote}", "{local}", "{base}", "{merged}",
                        ]
                    }
                    "p4merge" => vec!["{base}", "{remote}", "{local}", "{merged}"],
                    "meld" => vec!["{local}", "{base}", "{remote}", "--output={merged}"],
                    _ => vec!["{remote}", "{local}", "{base}", "{merged}"],
                }
            };
            ExternalDiffPreference {
                id: format!("{mode}-{kind}"),
                kind: kind.to_owned(),
                name: name.to_owned(),
                executable: executable.to_owned(),
                arguments: arguments.into_iter().map(str::to_owned).collect(),
                primary: kind == "beyondCompare",
            }
        })
        .collect()
}

fn default_external_diff_tools() -> Vec<ExternalDiffPreference> {
    default_external_tools("diff")
}

fn default_external_merge_tools() -> Vec<ExternalDiffPreference> {
    default_external_tools("merge")
}

/// Lore Client 的单一磁盘偏好格式。
///
/// 所有字段都有默认值，使旧版本缺少新字段时仍能安全加载；路径列表和活动路径
/// 作为同一个会话整体保存，避免重启后只恢复最后一个项目。
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ClientPreferences {
    pub version: u32,
    pub theme: String,
    /// 界面语言使用稳定 BCP 47 标签；旧偏好缺失字段时回退简体中文，
    /// 真正的首次启动默认值由前端按操作系统语言解析后再写入。
    pub language: String,
    /// 启动时是否自动检查更新；设置对话框可切换，必须随偏好文件往返，否则关闭选择会在重启后丢失。
    pub automatically_check_for_updates: bool,
    /// 仓库没有配置身份时用于单次提交的客户端默认值；空字符串表示未配置。
    pub default_identity: String,
    /// 老版本未保存固定侧栏状态，使用结构体默认值保持紧凑导航。
    pub branch_sidebar_visible: bool,
    pub workspace_layout: WorkspaceLayoutPreference,
    pub inspector_tab: String,
    pub local_changes_view: String,
    pub local_changes_staged_view: String,
    pub local_changes_stage_split: f64,
    pub local_changes_commit_message_height: f64,
    pub local_changes_collapsed_directories: Vec<RepositoryCollapsedDirectories>,
    /// 本地更改工作区最右侧 Diff 面板是否显示。
    pub local_changes_diff_visible: bool,
    pub revision_changes_view: String,
    pub revision_changes_browser_width: f64,
    /// Revision“变更”页签内右侧 Diff 面板是否显示。
    pub revision_changes_diff_visible: bool,
    /// 工作区与 Revision 是否读取并显示可预览的二进制 Diff。
    pub binary_diff_visible: bool,
    /// 单个二进制文件允许进入完整内嵌预览链路的最大原始体积，单位为 MiB；允许小数。
    pub binary_preview_limit_mib: f64,
    /// Revision History 左侧轨道使用完整多道拓扑或当前 Branch 单道投影。
    pub revision_history_lane_mode: String,
    /// Revision History 列表是否显示作者列。
    pub revision_history_show_author: bool,
    /// Revision History 列表是否显示时间列。
    pub revision_history_show_time: bool,
    pub diff: DiffPreference,
    #[serde(default = "default_external_diff_tools")]
    pub external_diff_tools: Vec<ExternalDiffPreference>,
    #[serde(default = "default_external_merge_tools")]
    pub external_merge_tools: Vec<ExternalDiffPreference>,
    pub auth_account_bindings: Vec<RepositoryAuthAccountBinding>,
    pub repository_tab_customizations: Vec<RepositoryTabCustomization>,
    pub repository_paths: Vec<String>,
    pub active_repository_path: Option<String>,
}

impl Default for ClientPreferences {
    fn default() -> Self {
        Self {
            version: CLIENT_PREFERENCES_VERSION,
            theme: "system".to_owned(),
            language: "zh-CN".to_owned(),
            automatically_check_for_updates: true,
            default_identity: String::new(),
            branch_sidebar_visible: false,
            workspace_layout: WorkspaceLayoutPreference::default(),
            inspector_tab: "changes".to_owned(),
            local_changes_view: "tree".to_owned(),
            local_changes_staged_view: "tree".to_owned(),
            local_changes_stage_split: 0.58,
            local_changes_commit_message_height: 48.0,
            local_changes_collapsed_directories: Vec::new(),
            local_changes_diff_visible: true,
            revision_changes_view: "tree".to_owned(),
            revision_changes_browser_width: 220.0,
            revision_changes_diff_visible: true,
            binary_diff_visible: true,
            binary_preview_limit_mib: DEFAULT_BINARY_PREVIEW_LIMIT_MIB,
            revision_history_lane_mode: "flat".to_owned(),
            revision_history_show_author: true,
            revision_history_show_time: true,
            diff: DiffPreference::default(),
            external_diff_tools: default_external_diff_tools(),
            external_merge_tools: default_external_merge_tools(),
            auth_account_bindings: Vec::new(),
            repository_tab_customizations: Vec::new(),
            repository_paths: Vec::new(),
            active_repository_path: None,
        }
    }
}

/// 返回 `None` 表示偏好文件尚未创建，前端可在这一时机执行一次旧数据迁移。
#[tauri::command]
pub fn lore_client_preferences_load(
    app: AppHandle,
) -> Result<Option<ClientPreferences>, LoreCommandError> {
    let path = preferences_file_path(&app)?;
    let preferences = read_preferences_file(&path)?;
    sync_auth_account_bindings(
        preferences
            .as_ref()
            .map(|value| value.auth_account_bindings.as_slice())
            .unwrap_or_default(),
    )?;
    Ok(preferences)
}

/// 保存完整偏好快照，避免多个组件分别修改文件时发生字段覆盖。
#[tauri::command]
pub fn lore_client_preferences_save(
    app: AppHandle,
    mut preferences: ClientPreferences,
) -> Result<(), LoreCommandError> {
    preferences.version = CLIENT_PREFERENCES_VERSION;
    validate_preferences(&preferences)?;
    sync_auth_account_bindings(&preferences.auth_account_bindings)?;
    let path = preferences_file_path(&app)?;
    write_preferences_file(&path, &preferences)
}

fn preferences_file_path(app: &AppHandle) -> Result<PathBuf, LoreCommandError> {
    let directory = app.path().app_config_dir().map_err(|error| {
        LoreCommandError::new(
            "preferences_directory_unavailable",
            format!("Failed to locate the Lore Client configuration directory: {error}"),
        )
    })?;
    Ok(directory.join(PREFERENCES_FILE_NAME))
}

fn read_preferences_file(path: &Path) -> Result<Option<ClientPreferences>, LoreCommandError> {
    if !path.exists() {
        return Ok(None);
    }
    let content = fs::read_to_string(path).map_err(|error| {
        LoreCommandError::new(
            "preferences_read_failed",
            format!(
                "Failed to read client preferences from {}: {error}",
                path.display()
            ),
        )
    })?;
    let mut preferences = serde_json::from_str::<ClientPreferences>(&content).map_err(|error| {
        LoreCommandError::new(
            "preferences_invalid",
            format!(
                "Client preferences at {} are invalid: {error}",
                path.display()
            ),
        )
    })?;
    validate_preferences(&preferences)?;
    resolve_saved_workspace_identities(&mut preferences);
    Ok(Some(preferences))
}

/// Paths are resolved once while loading the saved snapshot, before either UI or
/// native authentication observes it. Unavailable paths survive unchanged. A
/// canonical spelling wins conflicts; otherwise the first saved entry wins.
/// Tab fields are merged independently so alias-only colors/icons are retained.
fn resolve_saved_workspace_identities(preferences: &mut ClientPreferences) {
    let mut resolved = HashMap::<String, String>::new();
    let mut resolve = |path: &str| {
        resolved
            .entry(path.to_owned())
            .or_insert_with(|| {
                resolve_existing_repository_path(path).unwrap_or_else(|| path.to_owned())
            })
            .clone()
    };
    let mut paths = HashSet::new();
    preferences.repository_paths = std::mem::take(&mut preferences.repository_paths)
        .into_iter()
        .map(|path| resolve(&path))
        .filter(|path| paths.insert(path.clone()))
        .collect();
    preferences.active_repository_path = preferences
        .active_repository_path
        .take()
        .map(|path| resolve(&path));

    let mut accounts = HashMap::<String, (usize, bool)>::new();
    let mut bindings: Vec<RepositoryAuthAccountBinding> = Vec::new();
    for mut binding in std::mem::take(&mut preferences.auth_account_bindings) {
        let path = resolve(&binding.repository_path);
        let canonical = binding.repository_path == path;
        binding.repository_path = path.clone();
        if let Some((index, existing_canonical)) = accounts.get_mut(&path) {
            if canonical && !*existing_canonical {
                bindings[*index] = binding;
                *existing_canonical = true;
            }
        } else {
            accounts.insert(path, (bindings.len(), canonical));
            bindings.push(binding);
        }
    }
    preferences.auth_account_bindings = bindings;

    let mut collapsed = HashMap::<String, (usize, bool)>::new();
    let mut collapsed_directories: Vec<RepositoryCollapsedDirectories> = Vec::new();
    for mut entry in std::mem::take(&mut preferences.local_changes_collapsed_directories) {
        let path = resolve(&entry.repository_path);
        let canonical = entry.repository_path == path;
        entry.repository_path = path.clone();
        if let Some((index, existing_canonical)) = collapsed.get_mut(&path) {
            if canonical && !*existing_canonical {
                collapsed_directories[*index] = entry;
                *existing_canonical = true;
            }
        } else {
            collapsed.insert(path, (collapsed_directories.len(), canonical));
            collapsed_directories.push(entry);
        }
    }
    preferences.local_changes_collapsed_directories = collapsed_directories;

    let mut customized = HashMap::<String, (usize, bool)>::new();
    let mut customizations: Vec<RepositoryTabCustomization> = Vec::new();
    for mut customization in std::mem::take(&mut preferences.repository_tab_customizations) {
        let path = resolve(&customization.repository_path);
        let canonical = customization.repository_path == path;
        customization.repository_path = path.clone();
        if let Some((index, existing_canonical)) = customized.get_mut(&path) {
            let existing = &mut customizations[*index];
            if canonical && !*existing_canonical {
                existing.name = customization.name.or(existing.name.take());
                existing.color = customization.color.or(existing.color.take());
                existing.icon = customization.icon.or(existing.icon.take());
                *existing_canonical = true;
            } else {
                existing.name = existing.name.take().or(customization.name);
                existing.color = existing.color.take().or(customization.color);
                existing.icon = existing.icon.take().or(customization.icon);
            }
        } else {
            customized.insert(path, (customizations.len(), canonical));
            customizations.push(customization);
        }
    }
    preferences.repository_tab_customizations = customizations;
}

fn write_preferences_file(
    path: &Path,
    preferences: &ClientPreferences,
) -> Result<(), LoreCommandError> {
    let parent = path.parent().ok_or_else(|| {
        LoreCommandError::new(
            "preferences_path_invalid",
            "The client preferences path is invalid",
        )
    })?;
    fs::create_dir_all(parent).map_err(|error| {
        LoreCommandError::new(
            "preferences_directory_create_failed",
            format!(
                "Failed to create the client configuration directory {}: {error}",
                parent.display()
            ),
        )
    })?;
    let content = serde_json::to_string_pretty(preferences).map_err(|error| {
        LoreCommandError::new(
            "preferences_serialize_failed",
            format!("Failed to serialize client preferences: {error}"),
        )
    })?;
    write_file_atomically(path, format!("{content}\n").as_bytes()).map_err(|error| {
        LoreCommandError::new(
            "preferences_write_failed",
            format!(
                "Failed to write client preferences to {}: {error}",
                path.display()
            ),
        )
    })
}

/**
 * Rust 偏好层只验证跨边界颜色的稳定传输格式，不复制前端产品色板。
 *
 * 具体可选颜色由前端单一来源维护并在读取偏好时再次收敛；这里保留 `#RRGGBB`
 * 语法检查，可拒绝超长字符串、CSS 函数和其它不应进入偏好文件的任意样式值，
 * 同时允许未来调整色板而无需同步修改 Rust 常量。
 */
fn is_rgb_hex_color(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() == 7 && bytes[0] == b'#' && bytes[1..].iter().all(|byte| byte.is_ascii_hexdigit())
}

/// 限制持久化配色方案标识只包含安全字符，防止异常或路径穿越值写入偏好文件。
fn is_valid_color_scheme_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && !value.contains("..")
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b':'))
}

fn validate_preferences(preferences: &ClientPreferences) -> Result<(), LoreCommandError> {
    let valid_theme = matches!(preferences.theme.as_str(), "system" | "dark" | "light");
    let valid_language = matches!(preferences.language.as_str(), "zh-CN" | "en-US");
    // 允许读取旧版 overview，前端在加载偏好时将它迁移到 changes。
    let valid_inspector = matches!(
        preferences.inspector_tab.as_str(),
        "overview" | "changes" | "tree"
    );
    let valid_view = |value: &str| matches!(value, "flat" | "tree");
    let valid_history_lane_mode = matches!(
        preferences.revision_history_lane_mode.as_str(),
        "topology" | "flat"
    );
    let finite_layout = preferences.workspace_layout.sidebar_width.is_finite()
        && preferences.workspace_layout.inspector_width.is_finite()
        && preferences
            .workspace_layout
            .primary_width
            .is_none_or(f64::is_finite)
        && preferences.local_changes_stage_split.is_finite()
        && preferences.local_changes_commit_message_height.is_finite()
        && preferences.revision_changes_browser_width.is_finite();
    let valid_layout = preferences.workspace_layout.sidebar_width >= 120.0
        && preferences.workspace_layout.inspector_width >= 240.0
        && preferences
            .workspace_layout
            .primary_width
            .is_none_or(|width| width >= 240.0)
        && (0.15..=0.85).contains(&preferences.local_changes_stage_split)
        && preferences.local_changes_commit_message_height > 0.0
        && preferences.revision_changes_browser_width >= 100.0;
    // 布局与配色方案标识受 Rust 边界约束；未知布局或非法标识让加载失败，由前端回退默认并修复。
    let valid_diff = preferences.diff.context_lines <= 100
        && matches!(preferences.diff.diff_style.as_str(), "unified" | "split")
        && is_valid_color_scheme_id(&preferences.diff.dark_color_scheme)
        && is_valid_color_scheme_id(&preferences.diff.light_color_scheme);
    let valid_binary_preview_limit =
        binary_preview_limit_bytes(preferences.binary_preview_limit_mib).is_ok();
    let valid_external_tool = |tool: &ExternalDiffPreference| {
        matches!(
            tool.kind.as_str(),
            "none" | "vscode" | "cursor" | "beyondCompare" | "p4merge" | "meld" | "custom"
        ) && !tool.id.is_empty()
            && tool.id.len() <= 128
            && tool.name.len() <= 128
            && tool.executable.len() <= 4096
            && tool.arguments.len() <= 64
            && tool
                .arguments
                .iter()
                .all(|argument| argument.len() <= 4096 && !argument.contains('\0'))
    };
    let valid_external_diff = preferences.external_diff_tools.len() <= 32
        && preferences.external_merge_tools.len() <= 32
        && preferences
            .external_diff_tools
            .iter()
            .all(valid_external_tool)
        && preferences
            .external_merge_tools
            .iter()
            .all(valid_external_tool)
        && preferences
            .external_diff_tools
            .iter()
            .filter(|tool| tool.primary)
            .count()
            <= 1
        && preferences
            .external_merge_tools
            .iter()
            .filter(|tool| tool.primary)
            .count()
            <= 1;
    let valid_identity = preferences.default_identity.len() <= 512
        && !preferences.default_identity.contains(['\r', '\n']);
    let valid_auth_bindings = preferences.auth_account_bindings.len() <= 256
        && preferences.auth_account_bindings.iter().all(|binding| {
            !binding.repository_path.trim().is_empty()
                && binding.repository_path.len() <= 4096
                && !binding.auth_url.trim().is_empty()
                && binding.auth_url.len() <= 2048
                && !binding.user_id.trim().is_empty()
                && binding.user_id.len() <= 512
                && !binding.repository_path.contains('\0')
                && !binding.auth_url.contains('\0')
                && !binding.user_id.contains('\0')
        });
    let valid_collapsed_paths = |paths: &[String]| {
        paths.len() <= 4096
            && paths
                .iter()
                .all(|path| !path.is_empty() && path.len() <= 4096 && !path.contains('\0'))
    };
    let valid_collapsed_directories = preferences.local_changes_collapsed_directories.len() <= 256
        && preferences
            .local_changes_collapsed_directories
            .iter()
            .all(|entry| {
                !entry.repository_path.trim().is_empty()
                    && entry.repository_path.len() <= 4096
                    && !entry.repository_path.contains('\0')
                    && valid_collapsed_paths(&entry.unstaged)
                    && valid_collapsed_paths(&entry.staged)
            });
    let valid_repository_tab_customizations = preferences.repository_tab_customizations.len()
        <= 256
        && preferences
            .repository_tab_customizations
            .iter()
            .all(|customization| {
                let valid_name = customization.name.as_ref().is_none_or(|name| {
                    !name.trim().is_empty()
                        && name.len() <= 80
                        && !name.contains(['\r', '\n', '\0'])
                });
                let valid_color = customization
                    .color
                    .as_ref()
                    .is_none_or(|color| is_rgb_hex_color(color));
                let valid_icon = customization.icon.as_ref().is_none_or(|icon| {
                    matches!(
                        icon.as_str(),
                        "boxes"
                            | "folder-git"
                            | "code"
                            | "gamepad"
                            | "globe"
                            | "database"
                            | "package"
                            | "book"
                            | "palette"
                            | "image"
                            | "music"
                            | "film"
                            | "flask"
                            | "cpu"
                            | "terminal"
                            | "rocket"
                    )
                });
                !customization.repository_path.trim().is_empty()
                    && customization.repository_path.len() <= 4096
                    && !customization.repository_path.contains('\0')
                    && (customization.name.is_some()
                        || customization.color.is_some()
                        || customization.icon.is_some())
                    && valid_name
                    && valid_color
                    && valid_icon
            });
    if !valid_theme
        || !valid_language
        || !valid_inspector
        || !valid_view(&preferences.local_changes_view)
        || !valid_view(&preferences.local_changes_staged_view)
        || !valid_view(&preferences.revision_changes_view)
        || !valid_history_lane_mode
        || !finite_layout
        || !valid_layout
        || !valid_diff
        || !valid_binary_preview_limit
        || !valid_external_diff
        || !valid_identity
        || !valid_auth_bindings
        || !valid_collapsed_directories
        || !valid_repository_tab_customizations
    {
        return Err(LoreCommandError::new(
            "preferences_value_invalid",
            "Client preferences contain unsupported or non-finite values",
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn workspace_path(directory: &Path, name: &str) -> String {
        let root = directory.join(name);
        fs::create_dir_all(root.join(".lore")).unwrap();
        let path = fs::canonicalize(root)
            .unwrap()
            .to_string_lossy()
            .into_owned();
        if let Some(unc) = path.strip_prefix("\\\\?\\UNC\\") {
            format!(r"\\{unc}")
        } else {
            path.strip_prefix("\\\\?\\").unwrap_or(&path).to_owned()
        }
    }

    #[test]
    fn pinned_sidebar_preferences_round_trip_and_default_to_hidden() {
        let mut preferences: ClientPreferences = serde_json::from_str("{}").unwrap();
        assert!(!preferences.branch_sidebar_visible);
        preferences.branch_sidebar_visible = true;
        preferences.workspace_layout.sidebar_width = 273.0;
        preferences.workspace_layout.primary_width = Some(501.0);
        let stored = serde_json::to_string(&preferences).unwrap();
        let loaded: ClientPreferences = serde_json::from_str(&stored).unwrap();
        assert!(loaded.branch_sidebar_visible);
        assert_eq!(loaded.workspace_layout.sidebar_width, 273.0);
        assert_eq!(loaded.workspace_layout.primary_width, Some(501.0));
        validate_preferences(&loaded).unwrap();
    }

    #[test]
    fn loaded_workspace_aliases_share_one_identity_and_preserve_preferred_fields() {
        let directory = tempfile::tempdir().unwrap();
        let canonical = workspace_path(directory.path(), "Repo");
        let alias = Path::new(&canonical)
            .join(".")
            .to_string_lossy()
            .into_owned();
        let missing = directory
            .path()
            .join("Unavailable ")
            .to_string_lossy()
            .into_owned();
        let path = directory.path().join(PREFERENCES_FILE_NAME);
        let preferences = ClientPreferences {
            repository_paths: vec![alias.clone(), canonical.clone(), missing.clone()],
            active_repository_path: Some(alias.clone()),
            auth_account_bindings: vec![
                RepositoryAuthAccountBinding {
                    repository_path: alias.clone(),
                    auth_url: "https://alias.example".to_owned(),
                    user_id: "alias-user".to_owned(),
                },
                RepositoryAuthAccountBinding {
                    repository_path: canonical.clone(),
                    auth_url: "https://canonical.example".to_owned(),
                    user_id: "canonical-user".to_owned(),
                },
                RepositoryAuthAccountBinding {
                    repository_path: missing.clone(),
                    auth_url: "https://offline.example".to_owned(),
                    user_id: "offline-user".to_owned(),
                },
            ],
            repository_tab_customizations: vec![
                RepositoryTabCustomization {
                    repository_path: alias,
                    name: Some("Alias name".to_owned()),
                    color: Some("#e47a3f".to_owned()),
                    icon: None,
                },
                RepositoryTabCustomization {
                    repository_path: canonical.clone(),
                    name: Some("Canonical name".to_owned()),
                    color: None,
                    icon: Some("gamepad".to_owned()),
                },
                RepositoryTabCustomization {
                    repository_path: missing.clone(),
                    name: Some("Offline name".to_owned()),
                    color: None,
                    icon: None,
                },
            ],
            ..Default::default()
        };
        for canonical_first in [false, true] {
            let mut preferences = preferences.clone();
            if canonical_first {
                preferences.auth_account_bindings.swap(0, 1);
                preferences.repository_tab_customizations.swap(0, 1);
            }
            write_preferences_file(&path, &preferences).unwrap();
            let restored = read_preferences_file(&path).unwrap().unwrap();
            assert_eq!(
                restored.repository_paths,
                vec![canonical.clone(), missing.clone()]
            );
            assert_eq!(restored.active_repository_path, Some(canonical.clone()));
            assert_eq!(restored.auth_account_bindings.len(), 2);
            assert_eq!(restored.auth_account_bindings[0].repository_path, canonical);
            assert_eq!(restored.auth_account_bindings[0].user_id, "canonical-user");
            assert_eq!(
                restored.auth_account_bindings[0].auth_url,
                "https://canonical.example"
            );
            assert_eq!(restored.auth_account_bindings[1].repository_path, missing);
            assert_eq!(restored.repository_tab_customizations.len(), 2);
            let customization = &restored.repository_tab_customizations[0];
            assert_eq!(customization.name.as_deref(), Some("Canonical name"));
            assert_eq!(customization.color.as_deref(), Some("#e47a3f"));
            assert_eq!(customization.icon.as_deref(), Some("gamepad"));
            // Loading normalizes only the returned snapshot, never silently overwrites disk.
            assert!(fs::read_to_string(&path).unwrap().contains("Alias name"));
        }
    }

    #[cfg(unix)]
    #[test]
    fn loaded_workspace_paths_preserve_real_case_space_and_backslash_names() {
        let directory = tempfile::tempdir().unwrap();
        let paths = ["Repo", "repo", "Repo ", r"A\B", "A/B"]
            .iter()
            .map(|name| workspace_path(directory.path(), name))
            .collect::<Vec<_>>();
        let alias = directory.path().join("linked-repo");
        std::os::unix::fs::symlink(&paths[0], &alias).unwrap();
        let mut saved_paths = paths.clone();
        saved_paths.push(alias.to_string_lossy().into_owned());
        let path = directory.path().join(PREFERENCES_FILE_NAME);
        let preferences = ClientPreferences {
            repository_paths: saved_paths,
            active_repository_path: Some(paths[2].clone()),
            auth_account_bindings: paths
                .iter()
                .enumerate()
                .map(|(index, repository_path)| RepositoryAuthAccountBinding {
                    repository_path: repository_path.clone(),
                    auth_url: "https://auth.example".to_owned(),
                    user_id: format!("user-{index}"),
                })
                .collect(),
            ..Default::default()
        };
        write_preferences_file(&path, &preferences).unwrap();
        let restored = read_preferences_file(&path).unwrap().unwrap();
        // Case-insensitive volumes may resolve both case variants to the same native path.
        let expected = paths.iter().fold(Vec::new(), |mut unique, path| {
            if !unique.contains(path) {
                unique.push(path.clone());
            }
            unique
        });
        assert_eq!(restored.repository_paths, expected);
        assert_eq!(restored.active_repository_path, Some(paths[2].clone()));
        assert_eq!(
            restored
                .auth_account_bindings
                .iter()
                .map(|binding| &binding.repository_path)
                .collect::<Vec<_>>(),
            expected.iter().collect::<Vec<_>>()
        );
        assert!(restored
            .repository_paths
            .iter()
            .any(|path| path.ends_with(r"A\B")));
        assert!(restored
            .repository_paths
            .iter()
            .any(|path| path.ends_with("Repo ")));
    }

    #[cfg(windows)]
    #[test]
    fn loaded_workspace_windows_aliases_use_the_native_filesystem_resolution() {
        let directory = tempfile::tempdir().unwrap();
        let canonical = workspace_path(directory.path(), "CasePreserved");
        let differently_cased = canonical.to_uppercase();
        let extended = fs::canonicalize(&canonical)
            .unwrap()
            .to_string_lossy()
            .into_owned();
        let mut paths = vec![canonical.clone(), extended];
        // A case-sensitive directory need not accept this spelling at all.
        if Path::new(&differently_cased).exists() {
            paths.push(differently_cased);
        }
        let path = directory.path().join(PREFERENCES_FILE_NAME);
        write_preferences_file(
            &path,
            &ClientPreferences {
                repository_paths: paths,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(
            read_preferences_file(&path)
                .unwrap()
                .unwrap()
                .repository_paths,
            vec![canonical]
        );
    }

    #[test]
    fn missing_preferences_file_returns_none_instead_of_fake_saved_state() {
        // TempDir 在正常结束和 panic 展开时都会清理测试专属目录。
        let directory = tempfile::tempdir().expect("The temporary directory should be created");
        let path = directory.path().join(PREFERENCES_FILE_NAME);
        assert!(read_preferences_file(&path).unwrap().is_none());
    }

    #[test]
    fn preferences_round_trip_preserves_repository_tabs_and_active_repository() {
        // 避免断言失败时把偏好文件遗留在系统临时目录中。
        let directory = tempfile::tempdir().expect("The temporary directory should be created");
        let path = directory.path().join(PREFERENCES_FILE_NAME);
        let preferences = ClientPreferences {
            automatically_check_for_updates: false,
            repository_paths: vec!["E:\\A".to_owned(), "E:\\B".to_owned()],
            active_repository_path: Some("E:\\A".to_owned()),
            repository_tab_customizations: vec![RepositoryTabCustomization {
                repository_path: "E:\\A".to_owned(),
                name: Some("Environment".to_owned()),
                color: Some("#4aa7ad".to_owned()),
                icon: Some("gamepad".to_owned()),
            }],
            local_changes_view: "flat".to_owned(),
            local_changes_staged_view: "tree".to_owned(),
            local_changes_commit_message_height: 548.0,
            local_changes_collapsed_directories: vec![RepositoryCollapsedDirectories {
                repository_path: "E:\\A".to_owned(),
                unstaged: vec!["Content/Maps".to_owned()],
                staged: vec!["Content/Textures".to_owned()],
            }],
            binary_preview_limit_mib: 64.0,
            diff: DiffPreference {
                diff_style: "split".to_owned(),
                expand_full_file: true,
                ..Default::default()
            },
            external_diff_tools: vec![ExternalDiffPreference {
                id: "diff-custom".to_owned(),
                kind: "custom".to_owned(),
                name: "Studio Diff".to_owned(),
                executable: "E:\\Tools\\Studio Diff.exe".to_owned(),
                arguments: vec!["{before}".to_owned(), "{after}".to_owned()],
                primary: true,
            }],
            ..Default::default()
        };

        write_preferences_file(&path, &preferences).unwrap();
        let serialized = std::fs::read_to_string(&path)
            .expect("The serialized preferences should remain readable");
        // MiB 的缩写必须与 TypeScript DTO 完全同名；普通 camelCase 会产生 Mib，
        // 这条断言防止前端再次写入一个被 serde 静默忽略的 MiB 变体。
        assert!(serialized.contains("\"binaryPreviewLimitMib\": 64"));
        assert!(!serialized.contains("binaryPreviewLimitMiB"));
        let restored = read_preferences_file(&path).unwrap().unwrap();
        assert_eq!(restored.repository_paths, preferences.repository_paths);
        assert_eq!(
            restored.active_repository_path,
            preferences.active_repository_path
        );
        assert_eq!(restored.language, "zh-CN");
        // 关闭自动更新的选择必须随偏好文件往返，否则重启后会被前端默认值覆盖。
        assert!(!restored.automatically_check_for_updates);
        assert_eq!(restored.external_diff_tools[0].kind, "custom");
        assert_eq!(restored.external_diff_tools[0].name, "Studio Diff");
        assert_eq!(restored.binary_preview_limit_mib, 64.0);
        assert_eq!(restored.local_changes_view, "flat");
        assert_eq!(restored.local_changes_staged_view, "tree");
        assert_eq!(restored.local_changes_commit_message_height, 548.0);
        let collapsed = &restored.local_changes_collapsed_directories;
        assert_eq!(collapsed.len(), 1);
        assert_eq!(collapsed[0].repository_path, "E:\\A");
        assert_eq!(collapsed[0].unstaged, vec!["Content/Maps"]);
        assert_eq!(collapsed[0].staged, vec!["Content/Textures"]);

        // 前端新增的 Diff 参数必须随偏好文件往返，否则重启后会静默丢失布局选择。
        assert_eq!(restored.diff.diff_style, "split");
        assert!(restored.diff.expand_full_file);
        assert_eq!(restored.repository_tab_customizations.len(), 1);
        assert_eq!(
            restored.repository_tab_customizations[0].name.as_deref(),
            Some("Environment")
        );
        assert_eq!(
            restored.repository_tab_customizations[0].icon.as_deref(),
            Some("gamepad")
        );
        assert_eq!(
            restored.external_diff_tools[0].executable,
            "E:\\Tools\\Studio Diff.exe"
        );
    }

    #[test]
    fn preferences_file_rejects_unknown_application_language() {
        let preferences = ClientPreferences {
            language: "fr-FR".to_owned(),
            ..Default::default()
        };

        let error = validate_preferences(&preferences).unwrap_err();
        assert_eq!(error.code, "preferences_value_invalid");
    }

    #[test]
    fn older_preferences_default_new_display_fields() {
        /*
         * 旧版偏好文件没有新增显示字段。Rust 边界必须补齐两个 Diff 面板为显示，
         * 并按新的产品默认值进入平铺模式。
         */
        let preferences: ClientPreferences = serde_json::from_str(
            r#"{
                "version": 1,
                "theme": "system",
                "language": "zh-CN",
                "defaultIdentity": "",
                "workspaceLayout": {
                    "sidebarWidth": 244.0,
                    "inspectorWidth": 520.0
                },
                "inspectorTab": "overview",
                "localChangesView": "tree",
                "localChangesStageSplit": 0.58,
                "revisionChangesView": "tree",
                "revisionChangesBrowserWidth": 220.0,
                "diff": {
                    "contextLines": 3,
                    "ignoreWhitespaceEol": false,
                    "ignoreWhitespaceInline": false
                },
                "repositoryPaths": [],
                "activeRepositoryPath": null
            }"#,
        )
        .unwrap();

        assert!(preferences.local_changes_diff_visible);
        assert!(preferences.revision_changes_diff_visible);
        assert!(preferences.binary_diff_visible);
        assert_eq!(preferences.binary_preview_limit_mib, 20.0);
        assert_eq!(preferences.revision_history_lane_mode, "flat");
        assert_eq!(preferences.local_changes_commit_message_height, 48.0);
        assert_eq!(preferences.local_changes_staged_view, "tree");
        // 旧文件缺省启动检查字段时保持既有行为，不因升级静默关闭自动更新。
        assert!(preferences.automatically_check_for_updates);
        // 旧文件缺少前端新增的 Diff 布局与配色方案字段时按升级前行为回退默认。
        assert_eq!(preferences.diff.diff_style, "unified");
        assert!(!preferences.diff.expand_full_file);
        assert_eq!(preferences.diff.dark_color_scheme, "lore-diff-dark");
        assert_eq!(preferences.diff.light_color_scheme, "lore-diff-light");
        assert_eq!(preferences.external_diff_tools.len(), 5);
        assert_eq!(preferences.external_merge_tools.len(), 5);
        assert!(preferences.repository_tab_customizations.is_empty());
        assert!(preferences.local_changes_collapsed_directories.is_empty());
    }

    #[test]
    fn preferences_reject_unknown_revision_history_lane_mode() {
        let preferences = ClientPreferences {
            revision_history_lane_mode: "diagonal".to_owned(),
            ..Default::default()
        };

        let error = validate_preferences(&preferences).unwrap_err();
        assert_eq!(error.code, "preferences_value_invalid");
    }

    #[test]
    fn preferences_reject_unknown_diff_style() {
        let preferences = ClientPreferences {
            diff: DiffPreference {
                diff_style: "side-by-side".to_owned(),
                ..Default::default()
            },
            ..Default::default()
        };

        let error = validate_preferences(&preferences).unwrap_err();
        assert_eq!(error.code, "preferences_value_invalid");
    }

    #[test]
    fn preferences_validate_color_scheme_ids() {
        let valid = ClientPreferences {
            diff: DiffPreference {
                dark_color_scheme: "custom:zen-dark".to_owned(),
                light_color_scheme: "light-plus".to_owned(),
                ..Default::default()
            },
            ..Default::default()
        };
        assert!(validate_preferences(&valid).is_ok());

        let invalid = ClientPreferences {
            diff: DiffPreference {
                dark_color_scheme: "custom:../secret".to_owned(),
                ..Default::default()
            },
            ..Default::default()
        };
        assert_eq!(
            validate_preferences(&invalid).unwrap_err().code,
            "preferences_value_invalid"
        );
    }

    #[test]
    fn preferences_reject_zero_binary_preview_limit() {
        let preferences = ClientPreferences {
            binary_preview_limit_mib: 0.0,
            ..Default::default()
        };

        let error = validate_preferences(&preferences).unwrap_err();
        assert_eq!(error.code, "preferences_value_invalid");
    }

    #[test]
    fn preferences_reject_repository_tab_customization_with_invalid_color_syntax() {
        let preferences = ClientPreferences {
            repository_tab_customizations: vec![RepositoryTabCustomization {
                repository_path: "E:\\A".to_owned(),
                name: None,
                color: Some("hotpink".to_owned()),
                icon: None,
            }],
            ..Default::default()
        };

        let error = validate_preferences(&preferences).unwrap_err();
        assert_eq!(error.code, "preferences_value_invalid");
    }

    #[test]
    fn preferences_accept_repository_tab_color_without_backend_palette_knowledge() {
        let preferences = ClientPreferences {
            repository_tab_customizations: vec![RepositoryTabCustomization {
                repository_path: "E:\\A".to_owned(),
                name: None,
                color: Some("#123456".to_owned()),
                icon: None,
            }],
            ..Default::default()
        };

        assert!(validate_preferences(&preferences).is_ok());
    }

    #[test]
    fn preferences_reject_unknown_repository_icon() {
        let preferences = ClientPreferences {
            repository_tab_customizations: vec![RepositoryTabCustomization {
                repository_path: "E:\\A".to_owned(),
                name: None,
                color: None,
                icon: Some("arbitrary-svg".to_owned()),
            }],
            ..Default::default()
        };

        let error = validate_preferences(&preferences).unwrap_err();
        assert_eq!(error.code, "preferences_value_invalid");
    }
}
