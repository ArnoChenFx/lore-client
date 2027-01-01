//! TextMate 语法高亮与配色方案解析引擎。
//!
//! 1. 内置与 Tauri `@pierre/theme` / `@shikijs/themes` 同源的 16 套精简 TextMate JSON 主题，
//!    并按需从 `color_schemes` 配置目录加载用户导入的自定义 VS Code / TextMate 主题；
//! 2. 使用 `syntect` + `two-face` 产生标准 TextMate 作用域栈，按 VS Code scope 权重匹配
//!    `tokenColors`，输出紧凑去重颜色表与精确 UTF-16 列号，供 NSH `Editor` / `DiffView` 直接
//!    渲染为 `decorations` 与表面 `styles`。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::UNIX_EPOCH;

use lore_core::color_schemes::{COLOR_SCHEMES_DIR_NAME, load_color_scheme_by_id_in_dir};
use lore_core::reader;
use serde::Serialize;
use serde_json::Value;
use syntect::parsing::{
    ParseState, Scope, ScopeStack, SyntaxDefinition, SyntaxReference, SyntaxSet,
};

const MAX_HIGHLIGHT_LINES: usize = 4_000;
const MAX_HIGHLIGHT_SPANS: usize = 32_000;
const MAX_LINE_BYTES: usize = 8_192;
/// 约束不可信自定义主题注入到全局 `syntect::parsing::SCOPE_REPO` 的规则与原子数量，
/// 防止恶意 2 MiB JSON 耗尽全局 65,533 项 Scope 槽位导致整个进程无法继续编译语法作用域。
const MAX_THEME_TOKEN_RULES: usize = 4_096;
const MAX_THEME_SCOPE_ATOMS: usize = 8_192;
const MAX_THEME_SCOPE_SELECTOR_DEPTH: usize = 16;
const MAX_THEME_SCOPE_LEN: usize = 128;

const STYLE_ITALIC: u32 = 1;
const STYLE_BOLD: u32 = 2;
const STYLE_UNDERLINE: u32 = 4;

/// 传给 NSH 代码/Diff 视图的主题表面色板。
///
/// `is_default` 为真时表示当前使用 Lore 默认主题（`lore-diff-dark` / `lore-diff-light`），
/// 前端应保持应用面板背景色；其余预设和自定义方案则使用主题自身的编辑器底色。
#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThemePalette {
    pub scheme_id: String,
    pub appearance: String,
    pub is_default: bool,
    pub background: Option<String>,
    pub foreground: Option<String>,
    pub gutter_background: Option<String>,
    pub line_number: Option<String>,
    pub line_added: Option<String>,
    pub line_deleted: Option<String>,
    pub word_added: Option<String>,
    pub word_deleted: Option<String>,
    pub indicator_added: Option<String>,
    pub indicator_deleted: Option<String>,
}

/// 紧凑语法高亮结果：颜色去重，每条 span 为 `[side, line, startUtf16, endUtf16, colorIdx, flags]`。
///
/// `side`: `0` 表示单文件或 Diff 旧侧，`1` 表示 Diff 新侧；`line` 为 0-based 文件行号。
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HighlightOutput {
    pub palette: ThemePalette,
    pub colors: Vec<String>,
    pub spans: Vec<[u32; 6]>,
}

#[derive(Clone, Debug)]
struct TokenRule {
    /// 每个选择器在编译期预解析为整数 `Scope` 链，运行时零字符串分配完成前缀匹配。
    selectors: Vec<Vec<Scope>>,
    /// 指向 `CompiledTheme::rule_colors` 的索引（`None` 表示该规则不指定前景色）。
    foreground_idx: Option<u32>,
    font_flags: Option<u32>,
}

struct CompiledTheme {
    palette: ThemePalette,
    /// 主题 `tokenColors` 去重后的颜色表，供跨文件共享的 `style_cache` 以紧凑整数索引引用。
    rule_colors: Vec<String>,
    default_fg: Option<String>,
    rules: Vec<TokenRule>,
    /// 跨文件共享的作用域栈 -> `(rule_color_idx_or_MAX, font_flags)` 缓存，避免每切一个文件重建规则匹配缓存。
    style_cache: Mutex<HashMap<Vec<Scope>, (u32, u32)>>,
}

/// 仅包含 Godot 专有语法（GDScript / GDShader）的轻量级语法集（< 200 KiB）。
/// 与 `two-face` 全量语法集彻底分离，既避免 `.into_builder().build()` 重链接 180+ 种语法带来的
/// 巨额堆峰值与碎片，也让 Godot 项目查看 `.gd`/`.gdshader` 时完全无需解压 `two-face`。
fn godot_syntax_set() -> &'static SyntaxSet {
    static SET: OnceLock<SyntaxSet> = OnceLock::new();
    SET.get_or_init(|| {
        let mut builder = syntect::parsing::SyntaxSetBuilder::new();
        for (label, source) in [
            (
                "GDScript",
                include_str!("../syntaxes/GDScript.sublime-syntax"),
            ),
            (
                "GDShader",
                include_str!("../syntaxes/GDShader.sublime-syntax"),
            ),
        ] {
            let syntax = SyntaxDefinition::load_from_str(source, true, None)
                .unwrap_or_else(|err| panic!("failed to load bundled {label} syntax: {err}"));
            builder.add(syntax);
        }
        builder.build()
    })
}

/// 仅包含 Unreal 专有/着色器语法（HLSL / `.usf` / `.ush` / Verse）的轻量级语法集（< 200 KiB）。
/// 与 `two-face` 全量语法集彻底分离，避免为 `two-face` 缺失的 HLSL 与 Verse 重建全量语法集，
/// 也让查看 `.usf`/`.ush`/`.hlsl`/`.verse` 时无需解压 `two-face`。
fn unreal_syntax_set() -> &'static SyntaxSet {
    static SET: OnceLock<SyntaxSet> = OnceLock::new();
    SET.get_or_init(|| {
        let mut builder = syntect::parsing::SyntaxSetBuilder::new();
        for (label, source) in [
            ("HLSL", include_str!("../syntaxes/HLSL.sublime-syntax")),
            ("Verse", include_str!("../syntaxes/Verse.sublime-syntax")),
        ] {
            let syntax = SyntaxDefinition::load_from_str(source, true, None)
                .unwrap_or_else(|err| panic!("failed to load bundled {label} syntax: {err}"));
            builder.add(syntax);
        }
        builder.build()
    })
}

/// 直接复用 `two-face` 预链接的语法二进制转储，不再调用 `.into_builder().build()` 全量反解与重建。
fn extra_syntax_set() -> &'static SyntaxSet {
    static SET: OnceLock<SyntaxSet> = OnceLock::new();
    SET.get_or_init(two_face::syntax::extra_newlines)
}

fn builtin_theme_json(id: &str) -> Option<&'static str> {
    match id {
        "lore-diff-dark" => Some(include_str!("../themes/lore-diff-dark.json")),
        "lore-diff-light" => Some(include_str!("../themes/lore-diff-light.json")),
        "dark-plus" => Some(include_str!("../themes/dark-plus.json")),
        "github-dark-default" => Some(include_str!("../themes/github-dark-default.json")),
        "one-dark-pro" => Some(include_str!("../themes/one-dark-pro.json")),
        "monokai" => Some(include_str!("../themes/monokai.json")),
        "dracula" => Some(include_str!("../themes/dracula.json")),
        "nord" => Some(include_str!("../themes/nord.json")),
        "catppuccin-mocha" => Some(include_str!("../themes/catppuccin-mocha.json")),
        "tokyo-night" => Some(include_str!("../themes/tokyo-night.json")),
        "solarized-dark" => Some(include_str!("../themes/solarized-dark.json")),
        "light-plus" => Some(include_str!("../themes/light-plus.json")),
        "github-light-default" => Some(include_str!("../themes/github-light-default.json")),
        "one-light" => Some(include_str!("../themes/one-light.json")),
        "catppuccin-latte" => Some(include_str!("../themes/catppuccin-latte.json")),
        "solarized-light" => Some(include_str!("../themes/solarized-light.json")),
        _ => None,
    }
}

fn parse_font_flags(value: &str) -> u32 {
    let mut flags = 0;
    for part in value.split_whitespace() {
        match part.to_ascii_lowercase().as_str() {
            "italic" => flags |= STYLE_ITALIC,
            "bold" => flags |= STYLE_BOLD,
            "underline" => flags |= STYLE_UNDERLINE,
            _ => {}
        }
    }
    flags
}

fn sanitize_hex_color(raw: Option<&str>) -> Option<String> {
    let trimmed = raw?.trim();
    if !trimmed.starts_with('#') {
        return None;
    }
    let hex = &trimmed[1..];
    if !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    match hex.len() {
        3 => {
            let b: Vec<char> = hex.chars().collect();
            Some(format!("#{}{}{}{}{}{}", b[0], b[0], b[1], b[1], b[2], b[2]))
        }
        4 => {
            let b: Vec<char> = hex.chars().collect();
            Some(format!(
                "#{}{}{}{}{}{}{}{}",
                b[0], b[0], b[1], b[1], b[2], b[2], b[3], b[3]
            ))
        }
        6 | 8 => Some(trimmed.to_owned()),
        _ => None,
    }
}

fn color_with_alpha(color: &str, alpha_hex: &str) -> String {
    let base = if color.len() >= 7 { &color[..7] } else { color };
    format!("{base}{alpha_hex}")
}

fn compile_theme_value(scheme_id: &str, appearance: &str, root: &Value) -> CompiledTheme {
    let colors = root.get("colors").and_then(Value::as_object);
    let pick = |keys: &[&str]| -> Option<String> {
        let map = colors?;
        for key in keys {
            if let Some(hex) = sanitize_hex_color(map.get(*key).and_then(Value::as_str)) {
                return Some(hex);
            }
        }
        None
    };

    let is_dark = appearance != "light";
    let is_default = scheme_id == "lore-diff-dark" || scheme_id == "lore-diff-light";
    let background = pick(&["editor.background"]);
    let foreground = pick(&["editor.foreground", "foreground"]);
    let gutter_background = pick(&["editorGutter.background"]).or_else(|| background.clone());
    let line_number = pick(&["editorLineNumber.foreground"]);
    let indicator_added = pick(&["gitDecoration.addedResourceForeground"])
        .or_else(|| Some(if is_dark { "#76bd90" } else { "#267b46" }.to_owned()));
    let indicator_deleted = pick(&["gitDecoration.deletedResourceForeground"])
        .or_else(|| Some(if is_dark { "#df7b73" } else { "#b74338" }.to_owned()));
    let line_added = pick(&[
        "diffEditor.insertedLineBackground",
        "diffEditor.insertedTextBackground",
    ])
    .or_else(|| {
        indicator_added
            .as_deref()
            .map(|c| color_with_alpha(c, if is_dark { "22" } else { "20" }))
    });
    let line_deleted = pick(&[
        "diffEditor.removedLineBackground",
        "diffEditor.deletedLineBackground",
        "diffEditor.removedTextBackground",
        "diffEditor.deletedTextBackground",
    ])
    .or_else(|| {
        indicator_deleted
            .as_deref()
            .map(|c| color_with_alpha(c, if is_dark { "24" } else { "22" }))
    });
    let word_added = pick(&["diffEditor.insertedTextBackground"]).or_else(|| {
        indicator_added
            .as_deref()
            .map(|c| color_with_alpha(c, if is_dark { "38" } else { "34" }))
    });
    let word_deleted = pick(&[
        "diffEditor.removedTextBackground",
        "diffEditor.deletedTextBackground",
    ])
    .or_else(|| {
        indicator_deleted
            .as_deref()
            .map(|c| color_with_alpha(c, if is_dark { "38" } else { "34" }))
    });

    let mut rules = Vec::new();
    let mut rule_colors = Vec::new();
    let mut rule_color_index: HashMap<String, u32> = HashMap::new();
    let mut fallback_fg = foreground.clone();
    let mut compiled_scope_atoms = 0usize;
    if let Some(items) = root.get("tokenColors").and_then(Value::as_array) {
        for item in items {
            if rules.len() >= MAX_THEME_TOKEN_RULES || compiled_scope_atoms >= MAX_THEME_SCOPE_ATOMS
            {
                break;
            }
            let Some(settings) = item.get("settings").and_then(Value::as_object) else {
                continue;
            };
            let fg = sanitize_hex_color(settings.get("foreground").and_then(Value::as_str));
            let font_flags = settings
                .get("fontStyle")
                .and_then(Value::as_str)
                .map(parse_font_flags);
            if fg.is_none() && font_flags.is_none() {
                continue;
            }
            let Some(scope_val) = item.get("scope") else {
                // 无 scope 的条目作为全局默认前景色。
                if fallback_fg.is_none() {
                    fallback_fg = fg;
                }
                continue;
            };
            let mut raw_selectors = Vec::new();
            match scope_val {
                Value::String(s) => {
                    for part in s.split(',') {
                        let trimmed = part.trim();
                        if !trimmed.is_empty() {
                            raw_selectors.push(trimmed.to_owned());
                        }
                    }
                }
                Value::Array(arr) => {
                    for entry in arr {
                        if let Some(s) = entry.as_str() {
                            for part in s.split(',') {
                                let trimmed = part.trim();
                                if !trimmed.is_empty() {
                                    raw_selectors.push(trimmed.to_owned());
                                }
                            }
                        }
                    }
                }
                _ => continue,
            }
            let mut selectors: Vec<Vec<Scope>> = Vec::new();
            for s in raw_selectors {
                if compiled_scope_atoms >= MAX_THEME_SCOPE_ATOMS {
                    break;
                }
                let tokens: Vec<&str> = s.split_whitespace().collect();
                if tokens.is_empty() || tokens.len() > MAX_THEME_SCOPE_SELECTOR_DEPTH {
                    continue;
                }
                let selector_atoms: usize = tokens
                    .iter()
                    .map(|tok| tok.split('.').filter(|seg| !seg.is_empty()).count())
                    .sum();
                if selector_atoms == 0
                    || compiled_scope_atoms.saturating_add(selector_atoms) > MAX_THEME_SCOPE_ATOMS
                    || !tokens.iter().all(|tok| {
                        tok.len() <= MAX_THEME_SCOPE_LEN
                            && tok.bytes().all(|b| b.is_ascii_graphic())
                    })
                {
                    continue;
                }
                if let Ok(parsed) = tokens
                    .iter()
                    .map(|tok| Scope::new(tok))
                    .collect::<Result<Vec<_>, _>>()
                {
                    if !parsed.is_empty() {
                        compiled_scope_atoms += selector_atoms;
                        selectors.push(parsed);
                    }
                }
            }
            if !selectors.is_empty() {
                let foreground_idx = fg.map(|hex| {
                    if let Some(&idx) = rule_color_index.get(&hex) {
                        idx
                    } else {
                        let idx = rule_colors.len() as u32;
                        rule_colors.push(hex.clone());
                        rule_color_index.insert(hex, idx);
                        idx
                    }
                });
                rules.push(TokenRule {
                    selectors,
                    foreground_idx,
                    font_flags,
                });
            }
        }
    }

    let default_fg = fallback_fg.as_deref().map(|c| c.to_ascii_lowercase());
    CompiledTheme {
        palette: ThemePalette {
            scheme_id: scheme_id.to_owned(),
            appearance: if is_dark { "dark" } else { "light" }.to_owned(),
            is_default,
            background,
            foreground: fallback_fg,
            gutter_background,
            line_number,
            line_added,
            line_deleted,
            word_added,
            word_deleted,
            indicator_added,
            indicator_deleted,
        },
        rule_colors,
        default_fg,
        rules,
        style_cache: Mutex::new(HashMap::new()),
    }
}

fn builtin_cache() -> &'static Mutex<HashMap<String, Arc<CompiledTheme>>> {
    static CACHE: OnceLock<Mutex<HashMap<String, Arc<CompiledTheme>>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

struct CachedCustomTheme {
    file_path: PathBuf,
    file_len: u64,
    modified_nanos: u128,
    revision: String,
    theme: Arc<CompiledTheme>,
}

fn custom_cache() -> &'static Mutex<HashMap<String, CachedCustomTheme>> {
    static CACHE: OnceLock<Mutex<HashMap<String, CachedCustomTheme>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 缓存缺失或当前不可解析自定义主题的目录及目标文件时间戳，
/// 既避免每次切文件重扫主题目录，又确保原地修改已损坏 JSON 文件后能立即失效重读。
struct MissingCustomTheme {
    dir_mtime: Option<u128>,
    file_stamp: Option<(PathBuf, Option<(u64, u128)>)>,
}

fn missing_custom_cache() -> &'static Mutex<HashMap<String, MissingCustomTheme>> {
    static CACHE: OnceLock<Mutex<HashMap<String, MissingCustomTheme>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn is_safe_custom_slug(slug: &str) -> bool {
    !slug.is_empty()
        && slug.len() <= 80
        && !slug.contains("..")
        && slug
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

fn find_matching_scheme_file_in_dir(schemes_dir: &Path, slug: &str) -> Option<PathBuf> {
    let entries = std::fs::read_dir(schemes_dir).ok()?;
    let mut matches: Vec<PathBuf> = entries
        .flatten()
        .map(|e| e.path())
        .filter(|path| {
            path.is_file()
                && path
                    .extension()
                    .and_then(|ext| ext.to_str())
                    .is_some_and(|ext| ext.eq_ignore_ascii_case("json"))
                && path.file_stem().and_then(|stem| stem.to_str()) == Some(slug)
        })
        .collect();
    matches.sort();
    matches.into_iter().next()
}

fn dir_modified_nanos(path: &Path) -> Option<u128> {
    std::fs::metadata(path)
        .ok()?
        .modified()
        .ok()?
        .duration_since(UNIX_EPOCH)
        .ok()
        .map(|d| d.as_nanos())
}

fn file_stat_key(path: &Path) -> Option<(u64, u128)> {
    let meta = std::fs::metadata(path).ok()?;
    let modified_nanos = meta
        .modified()
        .ok()?
        .duration_since(UNIX_EPOCH)
        .ok()?
        .as_nanos();
    Some((meta.len(), modified_nanos))
}

fn load_builtin_theme(id: &str, appearance: &str) -> Arc<CompiledTheme> {
    let resolved_id = if builtin_theme_json(id).is_some() {
        id
    } else if appearance == "light" {
        "lore-diff-light"
    } else {
        "lore-diff-dark"
    };
    let mut cache = builtin_cache().lock().unwrap_or_else(|e| e.into_inner());
    if let Some(existing) = cache.get(resolved_id) {
        return Arc::clone(existing);
    }
    let raw = builtin_theme_json(resolved_id).expect("builtin theme exists");
    let value: Value = serde_json::from_str(raw).expect("valid bundled theme json");
    let theme_appearance = value
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or(appearance);
    let compiled = Arc::new(compile_theme_value(resolved_id, theme_appearance, &value));
    cache.insert(resolved_id.to_owned(), Arc::clone(&compiled));
    compiled
}

fn resolve_theme(scheme_id: &str, appearance: &str) -> Arc<CompiledTheme> {
    if let Some(id) = scheme_id.strip_prefix("custom:") {
        if !is_safe_custom_slug(id) {
            return load_builtin_theme(scheme_id, appearance);
        }
        let full_id = format!("custom:{id}");
        if let Ok(config_dir) = reader::config_directory() {
            // 先按目标自定义主题的单文件 stat（len + mtime）快速命中缓存，避免每次高亮扫描并解析整个主题目录。
            {
                let cache = custom_cache().lock().unwrap_or_else(|e| e.into_inner());
                if let Some(entry) = cache.get(&full_id) {
                    if file_stat_key(&entry.file_path)
                        == Some((entry.file_len, entry.modified_nanos))
                    {
                        return Arc::clone(&entry.theme);
                    }
                }
            }
            let schemes_dir = config_dir.join(COLOR_SCHEMES_DIR_NAME);
            let dir_mtime = dir_modified_nanos(&schemes_dir);
            {
                let missing = missing_custom_cache()
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                if let Some(entry) = missing.get(&full_id) {
                    let still_missing = entry.dir_mtime == dir_mtime
                        && match &entry.file_stamp {
                            Some((path, stamp)) => file_stat_key(path) == *stamp,
                            None => !schemes_dir.join(format!("{id}.json")).exists(),
                        };
                    if still_missing {
                        return load_builtin_theme(scheme_id, appearance);
                    }
                }
            }
            if let Ok(Some(found)) = load_color_scheme_by_id_in_dir(&schemes_dir, &full_id) {
                missing_custom_cache()
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .remove(&full_id);
                let file_path = schemes_dir.join(&found.file_name);
                let (file_len, modified_nanos) = file_stat_key(&file_path).unwrap_or((0, 0));
                let mut cache = custom_cache().lock().unwrap_or_else(|e| e.into_inner());
                if let Some(entry) = cache.get_mut(&full_id) {
                    if entry.revision == found.revision {
                        entry.file_path = file_path;
                        entry.file_len = file_len;
                        entry.modified_nanos = modified_nanos;
                        return Arc::clone(&entry.theme);
                    }
                }
                let compiled = Arc::new(compile_theme_value(
                    &found.id,
                    &found.appearance,
                    &found.theme_json,
                ));
                cache.insert(
                    full_id,
                    CachedCustomTheme {
                        file_path,
                        file_len,
                        modified_nanos,
                        revision: found.revision,
                        theme: Arc::clone(&compiled),
                    },
                );
                return compiled;
            }
            // 已删除或损坏的自定义主题需从正缓存移除，释放已编译规则与 8,192 项 style_cache。
            custom_cache()
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&full_id);
            let file_stamp = find_matching_scheme_file_in_dir(&schemes_dir, id).map(|path| {
                let stamp = file_stat_key(&path);
                (path, stamp)
            });
            let mut missing = missing_custom_cache()
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if missing.len() >= 64 {
                missing.clear();
            }
            missing.insert(
                full_id,
                MissingCustomTheme {
                    dir_mtime,
                    file_stamp,
                },
            );
        }
    }
    load_builtin_theme(scheme_id, appearance)
}

/// 计算一条预编译选择器链在给定整数 `Scope` 栈上的匹配分值；零字符串分配，越大越精确，0 表示不匹配。
#[inline]
fn score_selector(selector: &[Scope], stack: &[Scope]) -> u64 {
    let Some((&target, ancestors)) = selector.split_last() else {
        return 0;
    };
    for depth in (0..stack.len()).rev() {
        if !target.is_prefix_of(stack[depth]) {
            continue;
        }
        // 检查祖先选择器按顺序出现在更浅层。
        let mut cursor = depth;
        let mut matched_ancestors = true;
        for &ancestor in ancestors.iter().rev() {
            let mut found = false;
            while cursor > 0 {
                cursor -= 1;
                if ancestor.is_prefix_of(stack[cursor]) {
                    found = true;
                    break;
                }
            }
            if !found {
                matched_ancestors = false;
                break;
            }
        }
        if !matched_ancestors {
            continue;
        }
        // 深度权重 > 目标前缀段数 > 祖先数量，对齐 TextMate 规范。
        let target_segments = u64::from(target.len());
        return ((depth as u64 + 1) << 24)
            | (target_segments << 12)
            | ((ancestors.len() as u64 + 1) << 4);
    }
    0
}

impl CompiledTheme {
    fn resolve_scope_style_uncached(&self, slice: &[Scope]) -> (u32, u32) {
        if slice.is_empty() {
            return (u32::MAX, 0);
        }
        let mut best_fg_score = 0u64;
        let mut best_fg: Option<u32> = None;
        let mut best_font_score = 0u64;
        let mut best_font = 0u32;

        for rule in &self.rules {
            let mut rule_score = 0u64;
            for selector in &rule.selectors {
                let score = score_selector(selector, slice);
                if score > rule_score {
                    rule_score = score;
                }
            }
            if rule_score == 0 {
                continue;
            }
            if let Some(fg_idx) = rule.foreground_idx {
                if rule_score >= best_fg_score {
                    best_fg_score = rule_score;
                    best_fg = Some(fg_idx);
                }
            }
            if let Some(flags) = rule.font_flags {
                if rule_score >= best_font_score {
                    best_font_score = rule_score;
                    best_font = flags;
                }
            }
        }

        let effective_fg = best_fg.filter(|&idx| {
            let color = &self.rule_colors[idx as usize];
            self.default_fg
                .as_deref()
                .is_none_or(|def| !def.eq_ignore_ascii_case(color))
        });
        (effective_fg.unwrap_or(u32::MAX), best_font)
    }

    fn resolve_cached(&self, slice: &[Scope]) -> (u32, u32) {
        if slice.is_empty() {
            return (u32::MAX, 0);
        }
        if let Ok(cache) = self.style_cache.lock() {
            if let Some(&hit) = cache.get(slice) {
                return hit;
            }
        }
        let resolved = self.resolve_scope_style_uncached(slice);
        if let Ok(mut cache) = self.style_cache.lock() {
            if cache.len() < 8_192 {
                cache.insert(slice.to_vec(), resolved);
            }
        }
        resolved
    }
}

fn resolve_syntax(
    language_or_path: &str,
) -> Option<(&'static SyntaxSet, &'static SyntaxReference)> {
    let trimmed = language_or_path.trim();
    if trimmed.is_empty() {
        return None;
    }
    let normalized = trimmed.replace('\\', "/");
    let stripped = normalized
        .strip_prefix("a/")
        .or_else(|| normalized.strip_prefix("b/"))
        .unwrap_or(&normalized);
    // 剥离 Lore `@<revision>` 标签后缀。
    let clean = match stripped.rsplit_once('@') {
        Some((head, tail)) if !tail.is_empty() && tail.bytes().all(|b| b.is_ascii_digit()) => head,
        _ => stripped,
    };
    let path = Path::new(clean);
    let lower_token = clean.to_ascii_lowercase();
    if matches!(
        lower_token.as_str(),
        "gd" | "gdscript" | "gdshader" | "gdshaderinc"
    ) {
        let godot = godot_syntax_set();
        let ext = if lower_token.starts_with("gdshader") {
            "gdshader"
        } else {
            "gd"
        };
        if let Some(found) = godot
            .find_syntax_by_extension(ext)
            .or_else(|| godot.find_syntax_by_token(ext))
        {
            return Some((godot, found));
        }
    }
    if matches!(
        lower_token.as_str(),
        "hlsl" | "hlsli" | "fx" | "fxh" | "usf" | "ush" | "cginc" | "compute" | "verse"
    ) {
        let unreal = unreal_syntax_set();
        let ext = if lower_token == "verse" {
            "verse"
        } else {
            "hlsl"
        };
        if let Some(found) = unreal
            .find_syntax_by_extension(ext)
            .or_else(|| unreal.find_syntax_by_token(ext))
        {
            return Some((unreal, found));
        }
    }
    if let Some(ext) = path.extension().and_then(|s| s.to_str()) {
        let ext_lower = ext.to_ascii_lowercase();
        // 纯文本/无语法文件直接跳过，不触发全量 two-face 语法集解压。
        if matches!(ext_lower.as_str(), "txt" | "log" | "csv" | "tsv" | "uid") {
            return None;
        }
        if matches!(
            ext_lower.as_str(),
            "gd" | "gdscript" | "gdshader" | "gdshaderinc"
        ) {
            let godot = godot_syntax_set();
            let mapped = if ext_lower.starts_with("gdshader") {
                "gdshader"
            } else {
                "gd"
            };
            if let Some(found) = godot
                .find_syntax_by_extension(mapped)
                .or_else(|| godot.find_syntax_by_token(mapped))
            {
                return Some((godot, found));
            }
        }
        if matches!(
            ext_lower.as_str(),
            "hlsl" | "hlsli" | "fx" | "fxh" | "usf" | "ush" | "cginc" | "compute" | "verse"
        ) {
            let unreal = unreal_syntax_set();
            let mapped = if ext_lower == "verse" {
                "verse"
            } else {
                "hlsl"
            };
            if let Some(found) = unreal
                .find_syntax_by_extension(mapped)
                .or_else(|| unreal.find_syntax_by_token(mapped))
            {
                return Some((unreal, found));
            }
        }
    }

    let set = extra_syntax_set();
    if let Some(file_name) = path.file_name().and_then(|s| s.to_str()) {
        if let Some(found) = set.find_syntax_by_token(file_name) {
            return Some((set, found));
        }
    }
    if let Some(ext) = path.extension().and_then(|s| s.to_str()) {
        let mapped = match ext.to_ascii_lowercase().as_str() {
            "jsonc" | "jsonl" => "json",
            "mts" | "cts" => "ts",
            "mjs" | "cjs" => "js",
            "inl" | "ipp" => "cpp",
            "glsl" | "vert" | "frag" | "comp" => "glsl",
            "uproject" | "uplugin" | "upluginmanifest" | "uhtmanifest" | "uclasses" | "modules"
            | "target" | "version" => "json",
            "natvis" | "props" | "targets" | "dotsettings" => "xml",
            "meta" | "asset" | "prefab" | "unity" | "mat" => "yaml",
            "tscn" | "tres" | "cfg" | "ini" => "ini",
            _ => ext,
        };
        if let Some(found) = set.find_syntax_by_extension(mapped) {
            return Some((set, found));
        }
        if let Some(found) = set.find_syntax_by_token(mapped) {
            return Some((set, found));
        }
    }
    set.find_syntax_by_token(clean).map(|found| (set, found))
}

struct SpanBuilder<'a> {
    theme: &'a CompiledTheme,
    colors: Vec<String>,
    /// O(1) 映射 `theme.rule_colors` 索引到本次输出的紧凑颜色表索引。
    color_remap: Vec<u32>,
    /// 单次高亮内的无锁快表，命中时无需接触 `theme.style_cache` 互斥锁。
    style_cache: HashMap<Vec<Scope>, (u32, u32)>,
    spans: Vec<[u32; 6]>,
}

impl<'a> SpanBuilder<'a> {
    fn new(theme: &'a CompiledTheme) -> Self {
        Self {
            theme,
            colors: Vec::new(),
            color_remap: vec![u32::MAX; theme.rule_colors.len()],
            style_cache: HashMap::new(),
            spans: Vec::new(),
        }
    }

    #[inline]
    fn intern_theme_color(&mut self, theme_color_idx: u32) -> u32 {
        if theme_color_idx == u32::MAX {
            return u32::MAX;
        }
        let slot = &mut self.color_remap[theme_color_idx as usize];
        if *slot != u32::MAX {
            return *slot;
        }
        let out_idx = self.colors.len() as u32;
        self.colors
            .push(self.theme.rule_colors[theme_color_idx as usize].clone());
        *slot = out_idx;
        out_idx
    }

    /// 查找或计算当前作用域栈对应的 `(color_idx, flags)`；`u32::MAX` 表示沿用默认前景色。
    fn resolve_cached_style(&mut self, stack: &ScopeStack) -> (u32, u32) {
        let slice = stack.as_slice();
        if slice.is_empty() {
            return (u32::MAX, 0);
        }
        if let Some(&cached) = self.style_cache.get(slice) {
            return cached;
        }
        let (theme_color_idx, flags) = self.theme.resolve_cached(slice);
        let color_idx = self.intern_theme_color(theme_color_idx);
        let resolved = (color_idx, flags);
        if self.style_cache.len() < 4_096 {
            self.style_cache.insert(slice.to_vec(), resolved);
        }
        resolved
    }

    fn push_span(
        &mut self,
        side: u32,
        line_index: u32,
        start_u16: u32,
        end_u16: u32,
        color_idx: u32,
        flags: u32,
        span_limit: usize,
    ) {
        if self.spans.len() >= span_limit || start_u16 >= end_u16 {
            return;
        }
        if color_idx == u32::MAX && flags == 0 {
            return;
        }
        self.spans
            .push([side, line_index, start_u16, end_u16, color_idx, flags]);
    }
}

fn tokenize_line_into(
    set: &SyntaxSet,
    state: &mut ParseState,
    stack: &mut ScopeStack,
    builder: &mut SpanBuilder<'_>,
    side: u32,
    line_index: u32,
    line_with_newline: &str,
    span_limit: usize,
) {
    if line_with_newline.is_empty()
        || line_with_newline.len() > MAX_LINE_BYTES
        || builder.spans.len() >= span_limit
    {
        return;
    }
    let Ok(ops) = state.parse_line(line_with_newline, set) else {
        return;
    };
    let visible = line_with_newline.trim_end_matches(['\r', '\n']);
    let visible_len = visible.len();
    let is_ascii = visible.is_ascii();
    let mut byte_cursor = 0usize;
    let mut utf16_cursor = 0u32;

    for (offset, op) in ops {
        if builder.spans.len() >= span_limit {
            let _ = stack.apply(&op);
            continue;
        }
        let clamped = offset.min(visible_len);
        if clamped > byte_cursor {
            let slice = &visible[byte_cursor..clamped];
            let delta_u16 = if is_ascii {
                (clamped - byte_cursor) as u32
            } else {
                slice.encode_utf16().count() as u32
            };
            let has_visible = if is_ascii {
                slice.bytes().any(|b| !b.is_ascii_whitespace())
            } else {
                !slice.trim().is_empty()
            };
            if has_visible {
                let (color_idx, flags) = builder.resolve_cached_style(stack);
                builder.push_span(
                    side,
                    line_index,
                    utf16_cursor,
                    utf16_cursor + delta_u16,
                    color_idx,
                    flags,
                    span_limit,
                );
            }
            byte_cursor = clamped;
            utf16_cursor += delta_u16;
        }
        let _ = stack.apply(&op);
    }
    if visible_len > byte_cursor && builder.spans.len() < span_limit {
        let slice = &visible[byte_cursor..visible_len];
        let delta_u16 = if is_ascii {
            (visible_len - byte_cursor) as u32
        } else {
            slice.encode_utf16().count() as u32
        };
        let has_visible = if is_ascii {
            slice.bytes().any(|b| !b.is_ascii_whitespace())
        } else {
            !slice.trim().is_empty()
        };
        if has_visible {
            let (color_idx, flags) = builder.resolve_cached_style(stack);
            builder.push_span(
                side,
                line_index,
                utf16_cursor,
                utf16_cursor + delta_u16,
                color_idx,
                flags,
                span_limit,
            );
        }
    }
}

/// 仅返回指定配色方案的表面色板（无需语法分词）。
pub fn theme_palette(scheme_id: &str, appearance: &str) -> ThemePalette {
    resolve_theme(scheme_id, appearance).palette.clone()
}

/// 高亮单份代码正文（用于工作区代码预览或行内冲突视图）。
pub fn highlight_code(
    language_or_path: &str,
    scheme_id: &str,
    appearance: &str,
    text: &str,
) -> HighlightOutput {
    let theme = resolve_theme(scheme_id, appearance);
    if text.is_empty() {
        return HighlightOutput {
            palette: theme.palette.clone(),
            colors: Vec::new(),
            spans: Vec::new(),
        };
    }
    let Some((set, syntax)) = resolve_syntax(language_or_path) else {
        return HighlightOutput {
            palette: theme.palette.clone(),
            colors: Vec::new(),
            spans: Vec::new(),
        };
    };
    let mut builder = SpanBuilder::new(&theme);

    let mut state = ParseState::new(syntax);
    let mut stack = ScopeStack::new();
    for (line_idx, raw_line) in text
        .split_inclusive('\n')
        .take(MAX_HIGHLIGHT_LINES)
        .enumerate()
    {
        tokenize_line_into(
            set,
            &mut state,
            &mut stack,
            &mut builder,
            0,
            line_idx as u32,
            raw_line,
            MAX_HIGHLIGHT_SPANS,
        );
        if builder.spans.len() >= MAX_HIGHLIGHT_SPANS {
            break;
        }
    }

    HighlightOutput {
        palette: theme.palette.clone(),
        colors: builder.colors,
        spans: builder.spans,
    }
}

fn parse_hunk_range(part: &str) -> Option<(u32, u32)> {
    let (start_str, count_str) = match part.split_once(',') {
        Some((s, c)) => (s, Some(c)),
        None => (part, None),
    };
    let start = start_str.parse::<u32>().ok()?;
    let count = match count_str {
        Some(c) => c.parse::<u32>().ok()?,
        None => 1,
    };
    Some((start.saturating_sub(1), count))
}

fn parse_hunk_start(line: &str) -> Option<(u32, u32, u32, u32)> {
    // @@ -oldStart[,oldCount] +newStart[,newCount] @@
    let rest = line.strip_prefix("@@ ")?;
    let mut parts = rest.split_whitespace();
    let old_part = parts.next()?.strip_prefix('-')?;
    let new_part = parts.next()?.strip_prefix('+')?;
    let (old_start, old_count) = parse_hunk_range(old_part)?;
    let (new_start, new_count) = parse_hunk_range(new_part)?;
    Some((old_start, new_start, old_count, new_count))
}

/// 高亮 Diff：
/// - 若传入 `old_text` / `new_text`（展开全文模式），两侧各自享有独立 span 预算，避免旧侧耗尽预算导致新侧无高亮；
/// - 否则高亮 unified `patch`，按 hunk 剩余行数精确追踪边界，避免将正文中的 `--- ` / `+++ ` 误判为文件头。
pub fn highlight_diff(
    language_or_path: &str,
    scheme_id: &str,
    appearance: &str,
    old_text: Option<&str>,
    new_text: Option<&str>,
    patch: Option<&str>,
) -> HighlightOutput {
    let theme = resolve_theme(scheme_id, appearance);
    let has_content = old_text.is_some_and(|s| !s.is_empty())
        || new_text.is_some_and(|s| !s.is_empty())
        || patch.is_some_and(|s| !s.is_empty());
    if !has_content {
        return HighlightOutput {
            palette: theme.palette.clone(),
            colors: Vec::new(),
            spans: Vec::new(),
        };
    }
    let Some((set, syntax)) = resolve_syntax(language_or_path) else {
        return HighlightOutput {
            palette: theme.palette.clone(),
            colors: Vec::new(),
            spans: Vec::new(),
        };
    };
    let mut builder = SpanBuilder::new(&theme);

    if old_text.is_some() || new_text.is_some() {
        for (side, content) in [
            (0u32, old_text.unwrap_or("")),
            (1u32, new_text.unwrap_or("")),
        ] {
            let side_limit = builder.spans.len() + MAX_HIGHLIGHT_SPANS;
            let mut state = ParseState::new(syntax);
            let mut stack = ScopeStack::new();
            for (line_idx, raw_line) in content
                .split_inclusive('\n')
                .take(MAX_HIGHLIGHT_LINES)
                .enumerate()
            {
                tokenize_line_into(
                    set,
                    &mut state,
                    &mut stack,
                    &mut builder,
                    side,
                    line_idx as u32,
                    raw_line,
                    side_limit,
                );
                if builder.spans.len() >= side_limit {
                    break;
                }
            }
        }
    } else if let Some(patch_text) = patch {
        let mut old_state = ParseState::new(syntax);
        let mut old_stack = ScopeStack::new();
        let mut new_state = ParseState::new(syntax);
        let mut new_stack = ScopeStack::new();
        let mut old_line = 0u32;
        let mut new_line = 0u32;
        let mut old_remaining = 0u32;
        let mut new_remaining = 0u32;
        let mut in_hunk = false;
        let mut processed = 0usize;

        for raw_line in patch_text.split_inclusive('\n') {
            if processed >= MAX_HIGHLIGHT_LINES || builder.spans.len() >= MAX_HIGHLIGHT_SPANS {
                break;
            }
            if !in_hunk || (old_remaining == 0 && new_remaining == 0) {
                if raw_line.starts_with("@@ ") {
                    if let Some((o, n, oc, nc)) = parse_hunk_start(raw_line) {
                        old_line = o;
                        new_line = n;
                        old_remaining = oc;
                        new_remaining = nc;
                        in_hunk = oc > 0 || nc > 0;
                        // 每个不连续 hunk 重置解析态，避免前一个截断块的未闭合状态污染后续 hunk。
                        old_state = ParseState::new(syntax);
                        old_stack = ScopeStack::new();
                        new_state = ParseState::new(syntax);
                        new_stack = ScopeStack::new();
                    }
                    continue;
                }
                if !in_hunk {
                    continue;
                }
                if raw_line.starts_with("diff ")
                    || raw_line.starts_with("--- ")
                    || raw_line.starts_with("+++ ")
                {
                    in_hunk = false;
                    continue;
                }
            }
            if raw_line.starts_with('\\') {
                continue;
            }
            processed += 1;
            if let Some(body) = raw_line.strip_prefix('-') {
                tokenize_line_into(
                    set,
                    &mut old_state,
                    &mut old_stack,
                    &mut builder,
                    0,
                    old_line,
                    body,
                    MAX_HIGHLIGHT_SPANS,
                );
                old_line += 1;
                old_remaining = old_remaining.saturating_sub(1);
            } else if let Some(body) = raw_line.strip_prefix('+') {
                tokenize_line_into(
                    set,
                    &mut new_state,
                    &mut new_stack,
                    &mut builder,
                    1,
                    new_line,
                    body,
                    MAX_HIGHLIGHT_SPANS,
                );
                new_line += 1;
                new_remaining = new_remaining.saturating_sub(1);
            } else if let Some(body) = raw_line.strip_prefix(' ') {
                // 上下文行当新旧两侧解析器状态一致时只分词一次并镜像复制到新侧，省去一半 syntect 解析开销。
                if old_state == new_state && old_stack == new_stack {
                    let span_start = builder.spans.len();
                    tokenize_line_into(
                        set,
                        &mut old_state,
                        &mut old_stack,
                        &mut builder,
                        0,
                        old_line,
                        body,
                        MAX_HIGHLIGHT_SPANS,
                    );
                    new_state = old_state.clone();
                    new_stack = old_stack.clone();
                    let span_end = builder.spans.len();
                    for idx in span_start..span_end {
                        if builder.spans.len() >= MAX_HIGHLIGHT_SPANS {
                            break;
                        }
                        let mut mirrored = builder.spans[idx];
                        mirrored[0] = 1;
                        mirrored[1] = new_line;
                        builder.spans.push(mirrored);
                    }
                } else {
                    tokenize_line_into(
                        set,
                        &mut old_state,
                        &mut old_stack,
                        &mut builder,
                        0,
                        old_line,
                        body,
                        MAX_HIGHLIGHT_SPANS,
                    );
                    tokenize_line_into(
                        set,
                        &mut new_state,
                        &mut new_stack,
                        &mut builder,
                        1,
                        new_line,
                        body,
                        MAX_HIGHLIGHT_SPANS,
                    );
                }
                old_line += 1;
                new_line += 1;
                old_remaining = old_remaining.saturating_sub(1);
                new_remaining = new_remaining.saturating_sub(1);
            }
        }
    }

    HighlightOutput {
        palette: theme.palette.clone(),
        colors: builder.colors,
        spans: builder.spans,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loads_all_sixteen_builtin_themes_and_marks_lore_defaults() {
        let all = [
            ("lore-diff-dark", "dark", true),
            ("lore-diff-light", "light", true),
            ("dark-plus", "dark", false),
            ("github-dark-default", "dark", false),
            ("one-dark-pro", "dark", false),
            ("monokai", "dark", false),
            ("dracula", "dark", false),
            ("nord", "dark", false),
            ("catppuccin-mocha", "dark", false),
            ("tokyo-night", "dark", false),
            ("solarized-dark", "dark", false),
            ("light-plus", "light", false),
            ("github-light-default", "light", false),
            ("one-light", "light", false),
            ("catppuccin-latte", "light", false),
            ("solarized-light", "light", false),
        ];
        for (id, appearance, expected_default) in all {
            let palette = theme_palette(id, appearance);
            assert_eq!(palette.scheme_id, id);
            assert_eq!(palette.is_default, expected_default);
            assert!(palette.foreground.is_some(), "{id} should have foreground");
        }
    }

    #[test]
    fn highlights_rust_code_with_utf16_columns_and_lore_revision_suffix() {
        let code = "let 标题 = \"hello\";\nfn main() { println!(\"{标题}\"); }\n";
        let output = highlight_code("b/src/main.rs@42", "dracula", "dark", code);
        assert_eq!(output.palette.scheme_id, "dracula");
        assert!(!output.palette.is_default);
        assert!(
            !output.spans.is_empty(),
            "expected syntax tokens for Rust code"
        );
        // 第一行 `let` 在 UTF-16 [0..3]
        assert!(
            output
                .spans
                .iter()
                .any(|s| s[1] == 0 && s[2] == 0 && s[3] == 3)
        );
    }

    #[test]
    fn highlights_unified_patch_with_real_file_line_numbers() {
        let patch = "--- a/src/app.ts@1\n+++ b/src/app.ts@2\n@@ -10,2 +10,2 @@\n-const a = 1;\n+const a = 2;\n export default a;\n";
        let output = highlight_diff(
            "src/app.ts@2",
            "one-dark-pro",
            "dark",
            None,
            None,
            Some(patch),
        );
        // 第 10 行（0-based = 9）旧侧和新侧都应有高亮 span
        assert!(output.spans.iter().any(|s| s[0] == 0 && s[1] == 9));
        assert!(output.spans.iter().any(|s| s[0] == 1 && s[1] == 9));
        // 上下文行第 11 行（0-based = 10）两侧都应有高亮
        assert!(output.spans.iter().any(|s| s[0] == 0 && s[1] == 10));
        assert!(output.spans.iter().any(|s| s[0] == 1 && s[1] == 10));
    }

    #[test]
    fn highlights_gdscript_files_and_diffs() {
        let code = "extends CharacterBody2D\n@export var speed: float = 120.0\nfunc _physics_process(delta: float) -> void:\n\t# Move player\n\tvar name := \"hero\"\n\tmove_and_slide()\n";
        let output = highlight_code("b/scripts/player.gd@18", "lore-diff-dark", "dark", code);
        assert!(
            output.colors.len() >= 4,
            "expected multi-color GDScript tokens, got {:?}",
            output.colors
        );
        // 第 1 行 `extends` 在 [0..7]，第 2 行 `@export` 在 [0..7]，第 3 行 `func` 在 [0..4]
        assert!(
            output
                .spans
                .iter()
                .any(|s| s[1] == 0 && s[2] == 0 && s[3] == 7)
        );
        assert!(output.spans.iter().any(|s| s[1] == 1 && s[2] == 0));
        assert!(
            output
                .spans
                .iter()
                .any(|s| s[1] == 2 && s[2] == 0 && s[3] == 4)
        );
        // 支持直接传语言名
        let by_name = highlight_code("gdscript", "dark-plus", "dark", code);
        assert!(!by_name.spans.is_empty());
    }

    #[test]
    fn highlights_gdshader_and_gdshaderinc_files_and_diffs() {
        let shader = "shader_type canvas_item;\nrender_mode unshaded;\nuniform vec4 tint : source_color = vec4(1.0);\nvoid fragment() {\n\t// Apply tint\n\tCOLOR = texture(TEXTURE, UV) * tint;\n}\n";
        let output = highlight_code("shaders/water.gdshader@7", "lore-diff-dark", "dark", shader);
        assert!(
            output.colors.len() >= 4,
            "expected multi-color GDShader tokens, got {:?}",
            output.colors
        );
        // 第 1 行 `shader_type` 在 [0..11]
        assert!(
            output
                .spans
                .iter()
                .any(|s| s[1] == 0 && s[2] == 0 && s[3] == 11)
        );
        // Godot 4 的 .gdshaderinc 头文件也应命中 GDShader 语法
        let include_code = "#include \"res://shaders/common.gdshaderinc\"\nfloat wave(float x) { return sin(x * PI); }\n";
        let inc_output = highlight_code(
            "shaders/common.gdshaderinc",
            "dark-plus",
            "dark",
            include_code,
        );
        assert!(
            !inc_output.spans.is_empty(),
            "expected syntax tokens for .gdshaderinc"
        );
        // Diff 模式同样高亮
        let patch = "--- a/shaders/water.gdshader@1\n+++ b/shaders/water.gdshader@2\n@@ -3,2 +3,2 @@\n-uniform vec4 tint : source_color = vec4(1.0);\n+uniform vec4 tint : source_color = vec4(0.5);\n void fragment() {\n";
        let diff_output = highlight_diff(
            "shaders/water.gdshader@2",
            "one-dark-pro",
            "dark",
            None,
            None,
            Some(patch),
        );
        assert!(diff_output.spans.iter().any(|s| s[0] == 0 && s[1] == 2));
        assert!(diff_output.spans.iter().any(|s| s[0] == 1 && s[1] == 2));
    }

    #[test]
    fn highlights_hlsl_and_unreal_shader_files_and_diffs() {
        let shader = "#include \"/Engine/Private/Common.ush\"\nTexture2D SceneTex;\nSamplerState SceneSampler;\n[numthreads(8, 8, 1)]\nvoid MainPS(float2 UV : TEXCOORD0, out float4 OutColor : SV_Target0) {\n\t// Sample tint\n\tOutColor = saturate(SceneTex.Sample(SceneSampler, UV) * 0.5f);\n}\n";
        let output = highlight_code(
            "Shaders/PostProcess.usf@12",
            "lore-diff-dark",
            "dark",
            shader,
        );
        assert!(
            output.colors.len() >= 4,
            "expected multi-color HLSL tokens, got {:?}",
            output.colors
        );
        // .ush 头文件与 .hlsl 也应命中 HLSL 语法
        let ush_output = highlight_code(
            "Shaders/Common.ush",
            "dark-plus",
            "dark",
            "float3 CalcNormal(float3 N) { return normalize(N); }\n",
        );
        assert!(
            !ush_output.spans.is_empty(),
            "expected syntax tokens for .ush"
        );
        let by_name = highlight_code("hlsl", "dark-plus", "dark", shader);
        assert!(!by_name.spans.is_empty());

        let patch = "--- a/Shaders/PostProcess.usf@1\n+++ b/Shaders/PostProcess.usf@2\n@@ -6,2 +6,2 @@\n-\tOutColor = saturate(SceneTex.Sample(SceneSampler, UV) * 0.5f);\n+\tOutColor = saturate(SceneTex.Sample(SceneSampler, UV) * 1.0f);\n }\n";
        let diff_output = highlight_diff(
            "Shaders/PostProcess.usf@2",
            "one-dark-pro",
            "dark",
            None,
            None,
            Some(patch),
        );
        assert!(diff_output.spans.iter().any(|s| s[0] == 0 && s[1] == 5));
        assert!(diff_output.spans.iter().any(|s| s[0] == 1 && s[1] == 5));
    }

    #[test]
    fn highlights_verse_files_and_diffs() {
        let code = "using { /Fortnite.com/Devices }\n<# Nested <# block #> comment #>\nmy_device := class(creative_device):\n    @editable\n    Count:int = 3\n    OnBegin<override>()<suspends>:void =\n        # Line comment\n        Print(\"Count = {Count}\")\n";
        let output = highlight_code("Content/my_device.verse@4", "lore-diff-dark", "dark", code);
        assert!(
            output.colors.len() >= 4,
            "expected multi-color Verse tokens, got {:?}",
            output.colors
        );
        let by_name = highlight_code("verse", "dark-plus", "dark", code);
        assert!(!by_name.spans.is_empty());

        let patch = "--- a/Content/my_device.verse@1\n+++ b/Content/my_device.verse@2\n@@ -4,2 +4,2 @@\n-    Count:int = 3\n+    Count:int = 5\n     OnBegin<override>()<suspends>:void =\n";
        let diff_output = highlight_diff(
            "Content/my_device.verse@2",
            "one-dark-pro",
            "dark",
            None,
            None,
            Some(patch),
        );
        assert!(diff_output.spans.iter().any(|s| s[0] == 0 && s[1] == 3));
        assert!(diff_output.spans.iter().any(|s| s[0] == 1 && s[1] == 3));

        // 嵌套花括号插值（如 map{1 => 2}）不得提前闭合插值上下文：
        // 内层 `}` 后、外层 `}` 之前的表达式/括号仍位于插值内，且尾随文本仍为字符串色。
        let nested = "Print(\"Map = {map{1 => 2} + 3} tail\")\n";
        let nested_out = highlight_code("Content/nested.verse", "dark-plus", "dark", nested);
        let tail_start = nested.find(" tail").unwrap() as u32;
        let string_start = nested.find("\"Map").unwrap() as u32;
        let trailing_expr = nested.find("+ 3").unwrap() as u32 + 2;
        let color_at = |col: u32| {
            nested_out
                .spans
                .iter()
                .find(|s| s[0] == 0 && s[1] == 0 && s[2] <= col && col < s[3])
                .map(|s| s[4])
        };
        assert_eq!(color_at(string_start), color_at(tail_start));
        assert_ne!(
            color_at(trailing_expr),
            color_at(tail_start),
            "expected numeric token after inner brace to stay in interpolation, spans={:?} colors={:?}",
            nested_out.spans,
            nested_out.colors
        );
    }

    #[test]
    fn highlights_unreal_metadata_json_and_xml_files() {
        let json = "{\n  \"BuildId\": \"12345678\",\n  \"Modules\": { \"MyGame\": \"UnrealEditor-MyGame.dll\" }\n}\n";
        for path in [
            "Binaries/Win64/UnrealEditor.modules",
            "Binaries/Win64/MyGameEditor.target",
            "Engine/Build/Build.version",
            "Plugins/Demo/Demo.upluginmanifest",
            "Intermediate/Build/MyGame.uhtmanifest",
            "Binaries/Win64/MyGame.uclasses",
        ] {
            let output = highlight_code(path, "dark-plus", "dark", json);
            assert!(
                !output.spans.is_empty(),
                "expected JSON syntax tokens for {path}"
            );
        }

        let xml = "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n<AutoVisualizer>\n  <Type Name=\"FVector\" />\n</AutoVisualizer>\n";
        for path in [
            "Engine/Extras/VisualStudioDebugging/UE5.natvis",
            "Source/Directory.Build.props",
            "Source/Directory.Build.targets",
            "MyGame.sln.DotSettings",
        ] {
            let output = highlight_code(path, "dark-plus", "dark", xml);
            assert!(
                !output.spans.is_empty(),
                "expected XML syntax tokens for {path}"
            );
        }
    }

    #[test]
    fn keeps_highlighting_hunk_lines_starting_with_triple_minus_or_plus() {
        let patch = "--- a/query.lua@1\n+++ b/query.lua@2\n@@ -1,2 +1,2 @@\n--- old comment\n+++ new_val\n local answer = 42\n";
        let output = highlight_diff(
            "query.lua@2",
            "one-dark-pro",
            "dark",
            None,
            None,
            Some(patch),
        );
        // 第 2 行（0-based = 1）`local answer = 42` 不能因为前两行的 `--- ` / `+++ ` 被误截断
        assert!(
            output.spans.iter().any(|s| s[0] == 0 && s[1] == 1)
                && output.spans.iter().any(|s| s[0] == 1 && s[1] == 1),
            "hunk should continue past deleted `-- ` / added `++ ` body lines"
        );
    }

    #[test]
    fn skips_syntax_parsing_for_plain_text_and_empty_inputs() {
        let plain = highlight_code("docs/notes.txt", "lore-diff-dark", "dark", "hello world\n");
        assert!(plain.spans.is_empty());
        assert_eq!(plain.palette.scheme_id, "lore-diff-dark");

        let empty = highlight_diff("src/main.rs", "dracula", "dark", None, None, Some(""));
        assert!(empty.spans.is_empty());
        assert_eq!(empty.palette.scheme_id, "dracula");
    }

    #[test]
    fn mirrors_identical_context_lines_and_separates_diverged_multiline_states() {
        // 第 1 行在新侧开启多行注释 `/*`，第 2 行上下文 `let x = 1;` 在旧侧为代码、在新侧为注释，
        // 必须识别出解析器状态已分叉并分别高亮两侧。
        let patch = "--- a/src/lib.rs@1\n+++ b/src/lib.rs@2\n@@ -1,3 +1,3 @@\n-fn demo() {\n+/* fn demo() {\n let x = 1;\n+*/\n";
        let output = highlight_diff(
            "src/lib.rs",
            "one-dark-pro",
            "dark",
            None,
            None,
            Some(patch),
        );
        let old_line1: Vec<[u32; 6]> = output
            .spans
            .iter()
            .copied()
            .filter(|s| s[0] == 0 && s[1] == 1)
            .collect();
        let new_line1: Vec<[u32; 6]> = output
            .spans
            .iter()
            .copied()
            .filter(|s| s[0] == 1 && s[1] == 1)
            .collect();
        assert!(!old_line1.is_empty());
        assert!(!new_line1.is_empty());
        // 旧侧为关键字/数字多段着色，新侧整行处于块注释内，颜色集合不同。
        assert_ne!(
            old_line1.iter().map(|s| s[4]).collect::<Vec<_>>(),
            new_line1.iter().map(|s| s[4]).collect::<Vec<_>>()
        );
    }

    #[test]
    fn bounds_untrusted_custom_theme_rule_and_scope_atom_counts() {
        let mut token_colors = Vec::with_capacity(MAX_THEME_TOKEN_RULES + 256);
        for i in 0..(MAX_THEME_TOKEN_RULES + 256) {
            token_colors.push(serde_json::json!({
                "scope": format!("source.custom.atom{i}.leaf{i}"),
                "settings": { "foreground": "#aabbcc" }
            }));
        }
        let value = serde_json::json!({
            "type": "dark",
            "tokenColors": token_colors
        });
        let compiled = compile_theme_value("custom:huge", "dark", &value);
        assert!(compiled.rules.len() <= MAX_THEME_TOKEN_RULES);
        assert!(compiled.rules.len() <= MAX_THEME_SCOPE_ATOMS / 4);
    }
}
