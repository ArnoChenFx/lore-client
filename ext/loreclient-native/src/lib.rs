//! 两端共用 Rust 适配器。命令在原生层按类型校验，不能向宿主注入任意命令或 SQL。
mod assets;
mod highlight;
mod renderer;
mod windows_shell;
use lore_core::reader;
use nsh_core::prelude::*;

#[native_module("loreclient-native")]
fn register(registry: &mut Registry) {
    windows_shell::ensure_relaunch_properties();
    registry.module::<LoreReader>();
}

/// 原生仓库服务与客户端配置。写操作经过 Rust 白名单、参数和确认检查。
#[module]
pub struct LoreReader;

// 所有业务结果使用同一份 serde DTO。错误保留稳定 code，TSX 层只翻译错误码。
// 编码工作放到宿主线程池中，避免大清单的 JSON 序列化占用 QuickJS 引擎线程。
async fn encode<T: serde::Serialize + Send + 'static>(
    result: Result<T, reader::LoreCommandError>,
) -> Result<String, String> {
    blocking(move || serde_json::to_string(&result))
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| error.to_string())
}

#[module]
impl LoreReader {
    /// 设备级缓存、日志目录和固定项目链接。所有文件 I/O 均在阻塞池完成。
    pub async fn device(command: String, json: String) -> Result<String, String> {
        blocking(move || {
            lore_core::native::device(&command, &json).unwrap_or_else(|e| {
                serde_json::to_string(&Result::<(), _>::Err(e))
                    .expect("command error serialization")
            })
        })
        .await
        .map_err(|_| "native_device_failed".to_owned())
    }

    /// 按单一主要路径读取预览。页码以零开始，关闭正文时只查询元数据。
    pub async fn preview(
        root: String,
        path: String,
        metadata_only: bool,
        limit: f64,
        page: u32,
        revision: Option<String>,
    ) -> Result<String, String> {
        assets::preview(root, path, revision, metadata_only, limit, page).await
    }
    /// 模型只在初次选择时解码。相机变化只使用缓存的三角形，由阻塞线程按帧生成透明 PNG。
    pub async fn model_frame(
        id: String,
        yaw: f64,
        pitch: f64,
        zoom: f64,
        side: u32,
        wire: bool,
    ) -> Result<String, String> {
        blocking(move || renderer::frame(&id, yaw, pitch, zoom, side, wire))
            .await
            .map_err(|_| "native_asset_invalid".to_owned())?
    }

    /// 视图卸载即回收缓存。已经开始的帧持有自己的只读引用，不会在绘制中失效。
    pub fn release_model(id: String) {
        renderer::release(&id)
    }

    /// 切换或关闭仓库标签时释放 Lore keep-alive 上下文、工作区分类缓存与原生 PDF/3D 预览缓存。
    pub async fn release_repository(root: String) -> Result<String, String> {
        assets::clear_pdf_cache();
        renderer::clear_scenes();
        encode(reader::release_repository(root).await).await
    }

    /// 由 Rust 命令白名单完成反序列化、确认校验与同仓库排队。
    pub async fn execute(request: String) -> String {
        lore_core::native::execute_json(request).await
    }

    /// 只从宿主线程取走进度摘要，不传递登录令牌或文件原文。
    pub fn events() -> String {
        lore_core::native::drain_events()
    }

    /// 只探测已有仓库，不能创建、同步或检出。
    pub async fn open(directory: String, limit: u32) -> Result<String, String> {
        encode(reader::open(directory, limit).await).await
    }

    /// 修改可见历史的起点，不改变工作区附着态。
    pub async fn history(root: String, revision: String, limit: u32) -> Result<String, String> {
        encode(reader::history(root, revision, limit).await).await
    }

    /// 根修订没有父节点。参数顺序让可选字段始终位于末尾。
    pub async fn changes(
        root: String,
        target: String,
        source: Option<String>,
    ) -> Result<String, String> {
        encode(reader::changes(root, source, target).await).await
    }

    /// 独立文件树按标签页惰性加载，不读取文件内容。
    pub async fn files(root: String, revision: String) -> Result<String, String> {
        encode(reader::files(root, revision).await).await
    }

    /// 首次启动时没有偏好文件，此时返回空值。
    pub async fn preferences() -> Result<String, String> {
        encode(reader::preferences().await).await
    }

    /// 原子替换原生窗口偏好，不能指定文件路径。
    pub async fn save_preferences(json: String) -> Result<String, String> {
        encode(reader::save_preferences(json).await).await
    }

    /// 只请求当前主要选择的路径，禁止传入代表整仓的空列表。
    pub async fn diff(
        root: String,
        target: String,
        path: String,
        source: Option<String>,
        context_lines: Option<u32>,
        ignore_whitespace_eol: Option<bool>,
        ignore_whitespace_inline: Option<bool>,
    ) -> Result<String, String> {
        encode(
            reader::diff(
                root,
                source,
                target,
                path,
                context_lines,
                ignore_whitespace_eol,
                ignore_whitespace_inline,
            )
            .await,
        )
        .await
    }

    /// 返回配色方案解析后的表面色板，用于主题预览与背景同步。
    pub async fn theme_palette(scheme_id: String, appearance: String) -> Result<String, String> {
        blocking(move || serde_json::to_string(&highlight::theme_palette(&scheme_id, &appearance)))
            .await
            .map_err(|error| error.to_string())?
            .map_err(|error| error.to_string())
    }

    /// 按 TextMate 配色方案高亮单份代码正文（用于工作区代码预览与行内冲突解决视图）。
    pub async fn highlight_code(
        language: String,
        scheme_id: String,
        appearance: String,
        text: String,
    ) -> Result<String, String> {
        blocking(move || {
            serde_json::to_string(&highlight::highlight_code(
                &language,
                &scheme_id,
                &appearance,
                &text,
            ))
        })
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| error.to_string())
    }

    /// 按 TextMate 配色方案高亮 Diff（展开全文时传 oldText/newText，否则传 unified patch）。
    pub async fn highlight_diff(
        language: String,
        scheme_id: String,
        appearance: String,
        old_text: Option<String>,
        new_text: Option<String>,
        patch: Option<String>,
    ) -> Result<String, String> {
        blocking(move || {
            serde_json::to_string(&highlight::highlight_diff(
                &language,
                &scheme_id,
                &appearance,
                old_text.as_deref(),
                new_text.as_deref(),
                patch.as_deref(),
            ))
        })
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| error.to_string())
    }
}
