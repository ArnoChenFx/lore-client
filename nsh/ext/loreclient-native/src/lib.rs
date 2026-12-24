//! NSH 只导出仓库读操作和独立的本地偏好。拒绝通用 invoke 或命令字符串，防止原生界面
//! 在尚未具备完整的写入队列和冲突确认时绕过 Tauri 的写操作门禁。
use lore_client_lib::reader;
use nsh_core::prelude::*;

#[native_module("loreclient-native")]
fn register(registry: &mut Registry) {
    registry.module::<LoreReader>();
}

/// 本地仓库只读浏览器和原生窗口的非敏感偏好。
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
    ) -> Result<String, String> {
        encode(reader::diff(root, source, target, path).await).await
    }
}
