//! 自定义代码配色方案（VS Code / TextMate JSON）的磁盘加载、校验与管理。
//!
//! 方案文件统一存放在应用配置目录下的 `color-schemes` 子目录中，与 `client-preferences.json`
//! 同级；解析层允许标准 JSONC 注释与尾随逗号，兼容常见 VS Code 主题文件，同时限制文件体积
//! 与数量并阻止路径穿越。

use std::collections::HashSet;
use std::fs::{self, OpenOptions};
use std::io;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::atomic_file::write_file_atomically;
use crate::lore_adapter::LoreCommandError;

pub const COLOR_SCHEMES_DIR_NAME: &str = "color-schemes";
const MAX_COLOR_SCHEME_FILE_BYTES: u64 = 2 * 1024 * 1024;
const MAX_COLOR_SCHEME_FILES: usize = 128;
const MAX_UNIQUE_SCHEME_ATTEMPTS: usize = 1000;
const MAX_SCHEME_SLUG_LEN: usize = 80;
const MAX_SCHEME_NAME_LEN: usize = 120;

/// 单个经过校验的自定义配色方案快照，直接携带清洗后的 TextMate JSON 供 Shiki 注册。
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomColorScheme {
    pub id: String,
    pub name: String,
    pub appearance: String,
    pub file_name: String,
    pub revision: String,
    pub theme_json: Value,
}

/// 单个无效方案文件的非致命告警，避免目录中某一份损坏文件阻断其余方案加载。
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ColorSchemeLoadWarning {
    pub file_name: String,
    pub reason: String,
}

/// 列出自定义配色方案时的完整投影，同时返回平台解析后的目录路径供界面展示。
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomColorSchemeListResult {
    pub directory_path: String,
    pub schemes: Vec<CustomColorScheme>,
    pub warnings: Vec<ColorSchemeLoadWarning>,
}

/// 确保指定自定义配色方案目录存在，并使用系统默认文件管理器打开。
pub fn open_color_schemes_dir(directory: &Path) -> Result<(), LoreCommandError> {
    fs::create_dir_all(directory).map_err(|error| {
        LoreCommandError::new(
            "color_schemes_directory_create_failed",
            format!(
                "Failed to create the color schemes directory {}: {error}",
                directory.display()
            ),
        )
    })?;
    open::that(directory).map_err(|error| {
        LoreCommandError::new(
            "color_schemes_directory_open_failed",
            format!(
                "Unable to open the color schemes directory {}: {error}",
                directory.display()
            ),
        )
    })
}

/// 按 `custom:<slug>` ID 精确查找并解析目标方案文件，只扫描目录文件名，不解析无关方案 JSON。
///
/// 匹配规则与 `list_color_schemes_in_dir` 保持一致（大小写敏感匹配磁盘真实 `file_stem`，
/// 并兼容 `.JSON` 等大小写扩展名变体及含 `.` 的安全文件名）。
pub fn load_color_scheme_by_id_in_dir(
    directory: &Path,
    id: &str,
) -> Result<Option<CustomColorScheme>, LoreCommandError> {
    let Some(slug) = id.strip_prefix("custom:") else {
        return Ok(None);
    };
    if !is_safe_scheme_stem(slug) || !directory.exists() {
        return Ok(None);
    }
    let entries = fs::read_dir(directory).map_err(|error| {
        LoreCommandError::new(
            "color_schemes_read_failed",
            format!(
                "Failed to read color schemes directory {}: {error}",
                directory.display()
            ),
        )
    })?;
    let mut matching_paths = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if is_json_scheme_file(&path)
            && path.file_stem().and_then(|stem| stem.to_str()) == Some(slug)
        {
            matching_paths.push(path);
        }
    }
    matching_paths.sort();
    for path in matching_paths {
        if let Ok(scheme) = load_color_scheme_file(&path) {
            if scheme.id == id {
                return Ok(Some(scheme));
            }
        }
    }
    Ok(None)
}

pub fn list_color_schemes_in_dir(
    directory: &Path,
) -> Result<CustomColorSchemeListResult, LoreCommandError> {
    let directory_path = directory.to_string_lossy().into_owned();
    if !directory.exists() {
        return Ok(CustomColorSchemeListResult {
            directory_path,
            schemes: Vec::new(),
            warnings: Vec::new(),
        });
    }

    let entries = fs::read_dir(directory).map_err(|error| {
        LoreCommandError::new(
            "color_schemes_read_failed",
            format!(
                "Failed to read color schemes directory {}: {error}",
                directory.display()
            ),
        )
    })?;

    let mut json_paths = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if is_json_scheme_file(&path) {
            json_paths.push(path);
        }
    }
    json_paths.sort();
    let total_json_files = json_paths.len();

    let mut schemes = Vec::new();
    let mut warnings = Vec::new();
    for path in json_paths.into_iter().take(MAX_COLOR_SCHEME_FILES) {
        let file_name = path
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or_default()
            .to_owned();
        match load_color_scheme_file(&path) {
            Ok(scheme) => schemes.push(scheme),
            Err(error) => warnings.push(ColorSchemeLoadWarning {
                file_name,
                reason: error.message,
            }),
        }
    }
    if total_json_files > MAX_COLOR_SCHEME_FILES {
        warnings.push(ColorSchemeLoadWarning {
            file_name: COLOR_SCHEMES_DIR_NAME.to_owned(),
            reason: format!(
                "The color schemes folder holds {total_json_files} JSON files, but only the first {MAX_COLOR_SCHEME_FILES} are loaded; {} were skipped. Remove unused color schemes to load the rest.",
                total_json_files - MAX_COLOR_SCHEME_FILES
            ),
        });
    }
    schemes.sort_by(|left, right| {
        left.name
            .to_ascii_lowercase()
            .cmp(&right.name.to_ascii_lowercase())
            .then_with(|| left.id.cmp(&right.id))
    });

    Ok(CustomColorSchemeListResult {
        directory_path,
        schemes,
        warnings,
    })
}

pub fn import_color_scheme_to_dir(
    directory: &Path,
    source_path: &Path,
) -> Result<CustomColorScheme, LoreCommandError> {
    let raw = read_bounded_scheme_text(source_path)?;
    let source_stem = source_path
        .file_stem()
        .and_then(|stem| stem.to_str())
        .unwrap_or("theme");
    let slug = sanitize_scheme_slug(source_stem);
    let parsed = parse_color_scheme_document(&raw, &slug, &format!("{slug}.json"))?;

    fs::create_dir_all(directory).map_err(|error| {
        LoreCommandError::new(
            "color_schemes_directory_create_failed",
            format!(
                "Failed to create the color schemes directory {}: {error}",
                directory.display()
            ),
        )
    })?;

    // 落盘写入清洗后的标准 JSON，保证再次读取与外部工具编辑都不受非标准语法影响。
    let serialized = serde_json::to_string_pretty(&parsed.theme_json).map_err(|error| {
        LoreCommandError::new(
            "color_scheme_serialize_failed",
            format!("Failed to serialize color scheme: {error}"),
        )
    })?;
    let destination = claim_unique_scheme_file(directory, &slug)?;
    let imported = write_file_atomically(&destination, format!("{serialized}\n").as_bytes())
        .map_err(|error| {
            LoreCommandError::new(
                "color_scheme_write_failed",
                format!(
                    "Failed to write color scheme to {}: {error}",
                    destination.display()
                ),
            )
        })
        .and_then(|()| load_color_scheme_file(&destination));
    if imported.is_err() {
        let _ = fs::remove_file(&destination);
    }
    imported
}

fn is_json_scheme_file(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("json"))
        && path.is_file()
}

fn existing_scheme_stems(directory: &Path) -> HashSet<String> {
    fs::read_dir(directory)
        .into_iter()
        .flatten()
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| is_json_scheme_file(path))
        .filter_map(|path| {
            path.file_stem()
                .and_then(|stem| stem.to_str())
                .map(str::to_owned)
        })
        .collect()
}

/// 先尝试原始 slug，冲突时依次使用 `slug-2`、`slug-3`……。占用判断同时覆盖扩展名大小写不同的同名文件，
/// 并以 `create_new` 原子占位，避免并发导入抢到同一个文件名、也避免覆盖已有方案。
fn claim_unique_scheme_file(directory: &Path, slug: &str) -> Result<PathBuf, LoreCommandError> {
    let taken_stems = existing_scheme_stems(directory);
    for ordinal in 1..=MAX_UNIQUE_SCHEME_ATTEMPTS {
        let stem = unique_scheme_stem(slug, ordinal);
        if taken_stems.contains(&stem) {
            continue;
        }
        let path = directory.join(format!("{stem}.json"));
        match OpenOptions::new().write(true).create_new(true).open(&path) {
            Ok(_) => return Ok(path),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(error) => {
                return Err(LoreCommandError::new(
                    "color_scheme_write_failed",
                    format!(
                        "Failed to create color scheme file {}: {error}",
                        path.display()
                    ),
                ));
            }
        }
    }
    Err(LoreCommandError::new(
        "color_scheme_name_exhausted",
        format!("No free file name is available for the color scheme {slug}"),
    ))
}

/// 后缀会占用 slug 的长度预算，因此基础名需要截断，保证生成的 stem 仍能通过 `is_safe_scheme_stem`。
fn unique_scheme_stem(slug: &str, ordinal: usize) -> String {
    if ordinal == 1 {
        return slug.to_owned();
    }
    let suffix = format!("-{ordinal}");
    let base_len = slug.len().min(MAX_SCHEME_SLUG_LEN - suffix.len());
    format!("{}{suffix}", slug[..base_len].trim_end_matches('-'))
}

pub fn delete_color_scheme_in_dir(directory: &Path, id: &str) -> Result<(), LoreCommandError> {
    let slug = id.strip_prefix("custom:").ok_or_else(|| {
        LoreCommandError::new(
            "color_scheme_id_invalid",
            "Only custom color schemes can be removed",
        )
    })?;
    if !is_safe_scheme_stem(slug) {
        return Err(LoreCommandError::new(
            "color_scheme_id_invalid",
            "The color scheme identifier is invalid",
        ));
    }
    // 大小写敏感文件系统上目录可能包含 `.JSON` 等变体，删除需与列表使用同一匹配规则。
    let target = fs::read_dir(directory)
        .ok()
        .and_then(|entries| {
            entries.flatten().map(|entry| entry.path()).find(|path| {
                is_json_scheme_file(path)
                    && path.file_stem().and_then(|value| value.to_str()) == Some(slug)
            })
        })
        .ok_or_else(|| {
            LoreCommandError::new(
                "color_scheme_not_found",
                format!(
                    "Color scheme file {} does not exist",
                    directory.join(format!("{slug}.json")).display()
                ),
            )
        })?;
    fs::remove_file(&target).map_err(|error| {
        LoreCommandError::new(
            "color_scheme_delete_failed",
            format!(
                "Failed to remove color scheme file {}: {error}",
                target.display()
            ),
        )
    })
}

fn load_color_scheme_file(path: &Path) -> Result<CustomColorScheme, LoreCommandError> {
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| {
            LoreCommandError::new(
                "color_scheme_name_invalid",
                "Color scheme file name is not valid UTF-8",
            )
        })?;
    let stem = path
        .file_stem()
        .and_then(|value| value.to_str())
        .ok_or_else(|| {
            LoreCommandError::new(
                "color_scheme_name_invalid",
                "Color scheme file name is missing",
            )
        })?;
    if !is_safe_scheme_stem(stem) {
        return Err(LoreCommandError::new(
            "color_scheme_name_invalid",
            "Color scheme file name contains unsupported characters",
        ));
    }
    let raw = read_bounded_scheme_text(path)?;
    parse_color_scheme_document(&raw, stem, file_name)
}

fn read_bounded_scheme_text(path: &Path) -> Result<String, LoreCommandError> {
    let metadata = fs::metadata(path).map_err(|error| {
        LoreCommandError::new(
            "color_scheme_read_failed",
            format!("Failed to inspect color scheme {}: {error}", path.display()),
        )
    })?;
    if !metadata.is_file() {
        return Err(LoreCommandError::new(
            "color_scheme_read_failed",
            "The selected path is not a regular file",
        ));
    }
    if metadata.len() > MAX_COLOR_SCHEME_FILE_BYTES {
        return Err(LoreCommandError::new(
            "color_scheme_too_large",
            "Color scheme file exceeds the 2 MiB size limit",
        ));
    }
    fs::read_to_string(path).map_err(|error| {
        LoreCommandError::new(
            "color_scheme_read_failed",
            format!("Failed to read color scheme {}: {error}", path.display()),
        )
    })
}

fn parse_color_scheme_document(
    raw: &str,
    stem: &str,
    file_name: &str,
) -> Result<CustomColorScheme, LoreCommandError> {
    // 兼容 UTF-8 BOM、行注释、块注释与尾随逗号（VS Code 主题文件常见格式）。
    let trimmed = raw.strip_prefix('\u{feff}').unwrap_or(raw);
    let cleaned = strip_jsonc(trimmed);
    let value = serde_json::from_str::<Value>(&cleaned).map_err(|error| {
        LoreCommandError::new(
            "color_scheme_invalid_json",
            format!("Color scheme JSON could not be parsed: {error}"),
        )
    })?;
    let object = value.as_object().ok_or_else(|| {
        LoreCommandError::new(
            "color_scheme_invalid_shape",
            "Color scheme root must be a JSON object",
        )
    })?;

    if !object.get("tokenColors").is_some_and(Value::is_array)
        && !object.get("colors").is_some_and(Value::is_object)
    {
        return Err(LoreCommandError::new(
            "color_scheme_invalid_shape",
            "Color scheme must define a tokenColors array or a colors object",
        ));
    }

    let appearance = infer_scheme_appearance(object);
    let display_name = object
        .get("name")
        .and_then(Value::as_str)
        .map(|value| value.replace(['\r', '\n'], " ").trim().to_owned())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| stem.to_owned())
        .chars()
        .take(MAX_SCHEME_NAME_LEN)
        .collect::<String>();

    Ok(CustomColorScheme {
        id: format!("custom:{stem}"),
        name: display_name,
        appearance: appearance.to_owned(),
        file_name: file_name.to_owned(),
        revision: fnv1a_hex(cleaned.as_bytes()),
        theme_json: value,
    })
}

/// 根据显式 `type` 或编辑器背景亮度推断方案属于暗色还是浅色。
fn infer_scheme_appearance(object: &serde_json::Map<String, Value>) -> &'static str {
    if let Some(kind) = object.get("type").and_then(Value::as_str) {
        let lower = kind.trim().to_ascii_lowercase();
        if lower == "light" || lower == "hclight" || lower == "hc-light" {
            return "light";
        }
        if lower == "dark" || lower == "hc" || lower == "hcdark" || lower == "hc-dark" {
            return "dark";
        }
    }
    if let Some(bg) = object
        .get("colors")
        .and_then(Value::as_object)
        .and_then(|colors| colors.get("editor.background"))
        .and_then(Value::as_str)
    {
        if is_light_hex_color(bg) {
            return "light";
        }
    }
    "dark"
}

fn is_light_hex_color(value: &str) -> bool {
    let hex = value.trim().strip_prefix('#').unwrap_or("");
    let bytes = hex.as_bytes();
    let (r, g, b) = match bytes.len() {
        3 | 4 => {
            let Some(r) = hex_nibble(bytes[0]) else {
                return false;
            };
            let Some(g) = hex_nibble(bytes[1]) else {
                return false;
            };
            let Some(b) = hex_nibble(bytes[2]) else {
                return false;
            };
            (r * 17, g * 17, b * 17)
        }
        6 | 8 => {
            let Some(r) = hex_byte(bytes[0], bytes[1]) else {
                return false;
            };
            let Some(g) = hex_byte(bytes[2], bytes[3]) else {
                return false;
            };
            let Some(b) = hex_byte(bytes[4], bytes[5]) else {
                return false;
            };
            (r, g, b)
        }
        _ => return false,
    };
    let luminance = 0.2126 * f64::from(r) + 0.7152 * f64::from(g) + 0.0722 * f64::from(b);
    luminance >= 145.0
}

fn hex_nibble(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn hex_byte(high: u8, low: u8) -> Option<u8> {
    Some((hex_nibble(high)? << 4) | hex_nibble(low)?)
}

fn is_safe_scheme_stem(stem: &str) -> bool {
    !stem.is_empty()
        && stem.len() <= MAX_SCHEME_SLUG_LEN
        && !stem.contains("..")
        && stem
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
}

fn sanitize_scheme_slug(raw: &str) -> String {
    let mut slug = String::new();
    let mut previous_dash = false;
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() {
            slug.push(ch.to_ascii_lowercase());
            previous_dash = false;
        } else if matches!(ch, '-' | '_' | ' ' | '.') && !slug.is_empty() && !previous_dash {
            slug.push('-');
            previous_dash = true;
        }
        if slug.len() >= MAX_SCHEME_SLUG_LEN {
            break;
        }
    }
    let trimmed = slug.trim_matches('-').to_owned();
    if trimmed.is_empty() {
        "custom-theme".to_owned()
    } else {
        trimmed
    }
}

fn fnv1a_hex(bytes: &[u8]) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for &byte in bytes {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    format!("{hash:016x}")
}

/// 剥离 JSONC 中的注释与尾随逗号，同时原样保留双引号字符串内部的内容。
fn strip_jsonc(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut without_comments = String::with_capacity(input.len());
    let mut index = 0;
    let mut in_string = false;

    while index < bytes.len() {
        let current = bytes[index];
        if in_string {
            if current == b'\\' && index + 1 < bytes.len() {
                without_comments.push('\\');
                let next_char = input[index + 1..].chars().next().unwrap();
                without_comments.push(next_char);
                index += 1 + next_char.len_utf8();
                continue;
            }
            if current == b'"' {
                in_string = false;
                without_comments.push('"');
                index += 1;
                continue;
            }
            let ch = input[index..].chars().next().unwrap();
            without_comments.push(ch);
            index += ch.len_utf8();
            continue;
        }

        if current == b'"' {
            in_string = true;
            without_comments.push('"');
            index += 1;
            continue;
        }
        if current == b'/' && index + 1 < bytes.len() && bytes[index + 1] == b'/' {
            index += 2;
            while index < bytes.len() && bytes[index] != b'\n' {
                index += 1;
            }
            continue;
        }
        if current == b'/' && index + 1 < bytes.len() && bytes[index + 1] == b'*' {
            index += 2;
            while index + 1 < bytes.len() && !(bytes[index] == b'*' && bytes[index + 1] == b'/') {
                if bytes[index] == b'\n' {
                    without_comments.push('\n');
                }
                index += 1;
            }
            index = (index + 2).min(bytes.len());
            continue;
        }

        let ch = input[index..].chars().next().unwrap();
        without_comments.push(ch);
        index += ch.len_utf8();
    }

    // 在注释全部剥离后再扫描第二遍，确保逗号与右括号之间原本夹有注释的尾随逗号也能被识别移除。
    let clean_bytes = without_comments.as_bytes();
    let mut result = String::with_capacity(without_comments.len());
    let mut idx = 0;
    in_string = false;

    while idx < clean_bytes.len() {
        let current = clean_bytes[idx];
        if in_string {
            if current == b'\\' && idx + 1 < clean_bytes.len() {
                result.push('\\');
                let next_char = without_comments[idx + 1..].chars().next().unwrap();
                result.push(next_char);
                idx += 1 + next_char.len_utf8();
                continue;
            }
            if current == b'"' {
                in_string = false;
                result.push('"');
                idx += 1;
                continue;
            }
            let ch = without_comments[idx..].chars().next().unwrap();
            result.push(ch);
            idx += ch.len_utf8();
            continue;
        }
        if current == b'"' {
            in_string = true;
            result.push('"');
            idx += 1;
            continue;
        }
        if current == b',' {
            let mut lookahead = idx + 1;
            while lookahead < clean_bytes.len() && clean_bytes[lookahead].is_ascii_whitespace() {
                lookahead += 1;
            }
            if lookahead < clean_bytes.len() && matches!(clean_bytes[lookahead], b'}' | b']') {
                idx += 1;
                continue;
            }
        }
        let ch = without_comments[idx..].chars().next().unwrap();
        result.push(ch);
        idx += ch.len_utf8();
    }

    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_jsonc_comments_and_trailing_commas_while_preserving_strings() {
        let raw = r##"{
            // Line comment
            "name": "My // Theme /* test */",
            /* Block comment */
            "colors": {
                "editor.background": "#1e1f22",
            },
            "tokenColors": [
                { "scope": "keyword", "settings": { "foreground": "#cf8e6d", }, },
            ],
        }"##;
        let parsed = parse_color_scheme_document(raw, "my-theme", "my-theme.json").unwrap();
        assert_eq!(parsed.id, "custom:my-theme");
        assert_eq!(parsed.name, "My // Theme /* test */");
        assert_eq!(parsed.appearance, "dark");
    }

    #[test]
    fn infers_light_appearance_from_background_when_type_is_omitted() {
        let raw = r##"{
            "name": "Paper Light",
            "colors": { "editor.background": "#fafafa" },
            "tokenColors": []
        }"##;
        let parsed = parse_color_scheme_document(raw, "paper", "paper.json").unwrap();
        assert_eq!(parsed.appearance, "light");
    }

    #[test]
    fn rejects_unrelated_json_documents() {
        let error =
            parse_color_scheme_document(r#"{"hello": "world"}"#, "bad", "bad.json").unwrap_err();
        assert_eq!(error.code, "color_scheme_invalid_shape");
    }

    #[test]
    fn import_list_and_delete_round_trip_and_report_invalid_files() {
        let source_dir = tempfile::tempdir().unwrap();
        let store_dir = tempfile::tempdir().unwrap();
        let source_file = source_dir.path().join("Zen Dark (Custom).json");
        fs::write(
            &source_file,
            r##"{
                "name": "Zen Dark",
                "type": "dark",
                "colors": { "editor.background": "#1c1e22" },
                "tokenColors": [{ "scope": "keyword", "settings": { "foreground": "#d08770" } }]
            }"##,
        )
        .unwrap();

        let imported = import_color_scheme_to_dir(store_dir.path(), &source_file).unwrap();
        assert_eq!(imported.id, "custom:zen-dark-custom");
        assert_eq!(imported.name, "Zen Dark");
        assert_eq!(imported.appearance, "dark");

        fs::write(store_dir.path().join("broken.json"), "{ invalid json").unwrap();

        let listed = list_color_schemes_in_dir(store_dir.path()).unwrap();
        assert_eq!(listed.schemes.len(), 1);
        assert_eq!(listed.schemes[0].id, "custom:zen-dark-custom");
        assert_eq!(listed.warnings.len(), 1);
        assert_eq!(listed.warnings[0].file_name, "broken.json");

        delete_color_scheme_in_dir(store_dir.path(), &imported.id).unwrap();
        let after_delete = list_color_schemes_in_dir(store_dir.path()).unwrap();
        assert!(after_delete.schemes.is_empty());
    }

    #[test]
    fn delete_rejects_path_traversal_and_non_custom_ids() {
        let store_dir = tempfile::tempdir().unwrap();
        assert_eq!(
            delete_color_scheme_in_dir(store_dir.path(), "dark-plus")
                .unwrap_err()
                .code,
            "color_scheme_id_invalid"
        );
        assert_eq!(
            delete_color_scheme_in_dir(store_dir.path(), "custom:../client-preferences")
                .unwrap_err()
                .code,
            "color_scheme_id_invalid"
        );
    }

    fn theme_json(background: &str) -> String {
        format!(
            r##"{{ "name": "Zen Dark", "colors": {{ "editor.background": "{background}" }}, "tokenColors": [] }}"##
        )
    }

    #[test]
    fn import_never_overwrites_an_existing_scheme_and_numbers_the_new_one() {
        let source_dir = tempfile::tempdir().unwrap();
        let store_dir = tempfile::tempdir().unwrap();
        let source = source_dir.path().join("Zen Dark.json");

        fs::write(&source, theme_json("#1c1e22")).unwrap();
        let first = import_color_scheme_to_dir(store_dir.path(), &source).unwrap();
        let original_bytes = fs::read(store_dir.path().join("zen-dark.json")).unwrap();

        fs::write(&source, theme_json("#252526")).unwrap();
        let second = import_color_scheme_to_dir(store_dir.path(), &source).unwrap();
        let third = import_color_scheme_to_dir(store_dir.path(), &source).unwrap();

        assert_eq!(first.id, "custom:zen-dark");
        assert_eq!(second.id, "custom:zen-dark-2");
        assert_eq!(second.file_name, "zen-dark-2.json");
        assert_eq!(third.id, "custom:zen-dark-3");
        assert_eq!(
            fs::read(store_dir.path().join("zen-dark.json")).unwrap(),
            original_bytes
        );

        let listed = list_color_schemes_in_dir(store_dir.path()).unwrap();
        assert_eq!(listed.schemes.len(), 3);
        assert!(listed.warnings.is_empty());

        delete_color_scheme_in_dir(store_dir.path(), &second.id).unwrap();
        assert_eq!(
            fs::read(store_dir.path().join("zen-dark.json")).unwrap(),
            original_bytes
        );
        assert_eq!(
            list_color_schemes_in_dir(store_dir.path())
                .unwrap()
                .schemes
                .len(),
            2
        );
    }

    #[test]
    fn import_avoids_a_stem_already_used_by_a_differently_cased_extension() {
        let source_dir = tempfile::tempdir().unwrap();
        let store_dir = tempfile::tempdir().unwrap();
        fs::write(
            store_dir.path().join("zen-dark.JSON"),
            theme_json("#1c1e22"),
        )
        .unwrap();
        let source = source_dir.path().join("Zen Dark.json");
        fs::write(&source, theme_json("#1c1e22")).unwrap();

        let imported = import_color_scheme_to_dir(store_dir.path(), &source).unwrap();

        assert_eq!(imported.id, "custom:zen-dark-2");
        let listed = list_color_schemes_in_dir(store_dir.path()).unwrap();
        let mut ids: Vec<&str> = listed
            .schemes
            .iter()
            .map(|scheme| scheme.id.as_str())
            .collect();
        ids.sort_unstable();
        assert_eq!(ids, ["custom:zen-dark", "custom:zen-dark-2"]);
        assert!(listed.warnings.is_empty());
    }

    #[test]
    fn numbered_import_names_stay_within_the_slug_limit() {
        let source_dir = tempfile::tempdir().unwrap();
        let store_dir = tempfile::tempdir().unwrap();
        let source = source_dir
            .path()
            .join(format!("{}.json", "a".repeat(MAX_SCHEME_SLUG_LEN + 40)));
        fs::write(&source, theme_json("#1c1e22")).unwrap();

        let first = import_color_scheme_to_dir(store_dir.path(), &source).unwrap();
        let second = import_color_scheme_to_dir(store_dir.path(), &source).unwrap();

        assert_eq!(
            first.id,
            format!("custom:{}", "a".repeat(MAX_SCHEME_SLUG_LEN))
        );
        assert_eq!(
            second.id,
            format!("custom:{}-2", "a".repeat(MAX_SCHEME_SLUG_LEN - 2))
        );
        let listed = list_color_schemes_in_dir(store_dir.path()).unwrap();
        assert_eq!(listed.schemes.len(), 2);
        assert!(listed.warnings.is_empty());
    }

    fn write_minimal_schemes(directory: &Path, count: usize) {
        for index in 0..count {
            fs::write(
                directory.join(format!("theme-{index:03}.json")),
                r#"{ "tokenColors": [] }"#,
            )
            .unwrap();
        }
    }

    #[test]
    fn listing_warns_about_json_files_beyond_the_scheme_limit() {
        let store_dir = tempfile::tempdir().unwrap();
        write_minimal_schemes(store_dir.path(), MAX_COLOR_SCHEME_FILES + 2);

        let listed = list_color_schemes_in_dir(store_dir.path()).unwrap();

        assert_eq!(listed.schemes.len(), MAX_COLOR_SCHEME_FILES);
        assert_eq!(listed.warnings.len(), 1);
        assert_eq!(listed.warnings[0].file_name, COLOR_SCHEMES_DIR_NAME);
        assert!(listed.warnings[0].reason.contains("130 JSON files"));
        assert!(listed.warnings[0].reason.contains("2 were skipped"));
    }

    #[test]
    fn listing_does_not_warn_when_the_folder_is_exactly_at_the_scheme_limit() {
        let store_dir = tempfile::tempdir().unwrap();
        write_minimal_schemes(store_dir.path(), MAX_COLOR_SCHEME_FILES);

        let listed = list_color_schemes_in_dir(store_dir.path()).unwrap();

        assert_eq!(listed.schemes.len(), MAX_COLOR_SCHEME_FILES);
        assert!(listed.warnings.is_empty());
    }

    #[test]
    fn lookup_by_id_supports_dotted_stems_and_case_exact_matching() {
        let store_dir = tempfile::tempdir().unwrap();
        fs::write(
            store_dir.path().join("tokyo.night.json"),
            theme_json("#1a1b26"),
        )
        .unwrap();
        fs::write(
            store_dir.path().join("MixedCase.JSON"),
            theme_json("#22242a"),
        )
        .unwrap();

        let dotted = load_color_scheme_by_id_in_dir(store_dir.path(), "custom:tokyo.night")
            .unwrap()
            .expect("dotted custom scheme stem should resolve");
        assert_eq!(dotted.id, "custom:tokyo.night");

        let exact = load_color_scheme_by_id_in_dir(store_dir.path(), "custom:MixedCase")
            .unwrap()
            .expect("exact stem with uppercase extension should resolve");
        assert_eq!(exact.id, "custom:MixedCase");

        // 与 list_color_schemes_in_dir 保持一致：不同大小写的 stem 不得在大小写不敏感文件系统上误命中。
        let wrong_case =
            load_color_scheme_by_id_in_dir(store_dir.path(), "custom:mixedcase").unwrap();
        assert!(wrong_case.is_none());
    }
}
