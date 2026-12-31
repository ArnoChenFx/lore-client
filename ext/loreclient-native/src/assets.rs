//! 文件访问由共享适配器完成。原生预览只接收已经过范围、大小、路径及格式检查的对象。
//! PDF 只画当前页；模型只输出有界场景的渲染结果，绝不把外部材质地址交给网络或文件系统。
use base64::{Engine, engine::general_purpose::STANDARD};
use image::{
    ImageEncoder,
    codecs::png::{CompressionType, FilterType, PngEncoder},
};
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::VecDeque;
use std::io::Cursor;
use std::path::Path;
use std::sync::{Arc, Mutex, OnceLock};

fn encode_data_url(mime: &str, bytes: &[u8]) -> String {
    let encoded_len = bytes.len().div_ceil(3) * 4;
    let mut out = String::with_capacity(5 + mime.len() + 8 + encoded_len);
    out.push_str("data:");
    out.push_str(mime);
    out.push_str(";base64,");
    STANDARD.encode_string(bytes, &mut out);
    out
}

pub(super) fn png(bytes: &[u8]) -> Result<String, String> {
    if bytes.len() > 24 * 1024 * 1024 {
        return Err("native_preview_limit".into());
    }
    // NSH Image 接受内联图片。只有这里栅格化后的有界 PNG 可以成为图片源。
    Ok(encode_data_url("image/png", bytes))
}

fn fast_png_bytes(image: image::DynamicImage) -> Result<Vec<u8>, String> {
    let rgba = image.into_rgba8();
    let mut out = Vec::with_capacity((rgba.width() as usize) * (rgba.height() as usize));
    PngEncoder::new_with_quality(&mut out, CompressionType::Fast, FilterType::Sub)
        .write_image(
            rgba.as_raw(),
            rgba.width(),
            rgba.height(),
            image::ExtendedColorType::Rgba8,
        )
        .map_err(|_| "native_asset_invalid".to_owned())?;
    Ok(out)
}

fn png_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    const SIG: [u8; 8] = [137, 80, 78, 71, 13, 10, 26, 10];
    if bytes.len() < 24 || bytes[..8] != SIG || &bytes[12..16] != b"IHDR" {
        return None;
    }
    let w = u32::from_be_bytes(bytes[16..20].try_into().ok()?);
    let h = u32::from_be_bytes(bytes[20..24].try_into().ok()?);
    Some((w, h))
}

fn raster(bytes: &[u8], mime: &str) -> Result<String, String> {
    // SVG / TGA / TIFF / DDS / EXR 已在共享 asset_preview 边界安全转成 PNG；
    // 尺寸已在合理范围内时直接透传，避免冗余解码与二次重编码。
    if mime == "image/png" {
        if let Some((w, h)) = png_dimensions(bytes) {
            if w > 0 && h > 0 && w.max(h) <= 2048 && bytes.len() <= 24 * 1024 * 1024 {
                return png(bytes);
            }
        }
    }
    let mut decoder = image::ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .map_err(|_| "native_asset_invalid")?;
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(16384);
    limits.max_image_height = Some(16384);
    limits.max_alloc = Some(160 * 1024 * 1024);
    decoder.limits(limits);
    let image = decoder.decode().map_err(|_| "native_asset_invalid")?;
    let image = if image.width().max(image.height()) > 1800 {
        image.thumbnail(1800, 1800)
    } else {
        image
    };
    let raw = fast_png_bytes(image)?;
    png(&raw)
}

fn looks_encrypted_pdf(bytes: &[u8]) -> bool {
    let tail_start = bytes.len().saturating_sub(64 * 1024);
    bytes[tail_start..].windows(8).any(|w| w == b"/Encrypt")
        || bytes[..bytes.len().min(64 * 1024)]
            .windows(8)
            .any(|w| w == b"/Encrypt")
}

/// 进程级有界 PDF 文档 LRU 缓存（2 槽，对应对比视图前后两侧），翻页时直接命中已校验源与已解析文档，
/// 免去每次翻页重新争抢 HEAVY_READ_LOCK、重复读取整份 PDF 文件或二次全量解码。
#[derive(Clone, Debug, PartialEq, Eq)]
enum PdfSourceKey {
    Revision {
        root: String,
        path: String,
        revision: String,
        limit_bits: u64,
    },
    Workspace {
        root: String,
        path: String,
        stamp: lore_core::reader::WorkspaceFileStamp,
        limit_bits: u64,
    },
}

struct CachedPdfEntry {
    source_key: PdfSourceKey,
    size: u64,
    doc: Arc<hayro::hayro_syntax::Pdf>,
}

type PdfCache = Mutex<VecDeque<CachedPdfEntry>>;
const MAX_CACHED_PDFS: usize = 2;

fn pdf_cache() -> &'static PdfCache {
    static CACHE: OnceLock<PdfCache> = OnceLock::new();
    CACHE.get_or_init(Default::default)
}

/// 切换或关闭仓库时清空已缓存的 PDF 文档并收缩容器容量。
pub fn clear_pdf_cache() {
    if let Ok(mut cache) = pdf_cache().lock() {
        cache.clear();
        cache.shrink_to_fit();
    }
}

/// 在阻塞池内查表并复核工作区文件边界（不持锁执行任何文件系统 I/O，不阻塞异步执行器线程）。
fn lookup_cached_pdf_by_source(
    root: &str,
    path: &str,
    revision: Option<&str>,
    limit_bits: u64,
) -> Option<(Arc<hayro::hayro_syntax::Pdf>, u64)> {
    if let Some(req_rev) = revision {
        let mut cache = pdf_cache().lock().unwrap_or_else(|e| e.into_inner());
        let pos = cache.iter().position(|entry| {
            matches!(
                &entry.source_key,
                PdfSourceKey::Revision {
                    root: r,
                    path: p,
                    revision: rev,
                    limit_bits: lb,
                } if r == root && p == path && rev == req_rev && *lb == limit_bits
            )
        })?;
        let entry = cache.remove(pos).expect("index exists");
        let doc = Arc::clone(&entry.doc);
        let size = entry.size;
        cache.push_back(entry);
        return Some((doc, size));
    }

    // 工作区 PDF 先在锁内快照候选，再在锁外复核仓库根目录、相对路径、符号链接归属与 mtime/len。
    let candidate = {
        let cache = pdf_cache().lock().unwrap_or_else(|e| e.into_inner());
        cache.iter().find_map(|entry| match &entry.source_key {
            PdfSourceKey::Workspace {
                root: r,
                path: p,
                stamp,
                limit_bits: lb,
            } if r == root && p == path && *lb == limit_bits => Some((
                entry.source_key.clone(),
                stamp.clone(),
                Arc::clone(&entry.doc),
                entry.size,
            )),
            _ => None,
        })
    }?;
    let (candidate_key, stamp, doc, size) = candidate;
    let valid = lore_core::reader::verify_workspace_file_stamp(root, path, &stamp);
    let mut cache = pdf_cache().lock().unwrap_or_else(|e| e.into_inner());
    if valid {
        if let Some(pos) = cache.iter().position(|e| e.source_key == candidate_key) {
            let entry = cache.remove(pos).expect("index exists");
            cache.push_back(entry);
        }
        Some((doc, size))
    } else {
        // 文件已修改或符号链接越界，立即驱逐过时条目并回退完整读取校验。
        cache.retain(|e| e.source_key != candidate_key);
        None
    }
}

fn render_pdf_page(
    doc: &hayro::hayro_syntax::Pdf,
    page_index: u32,
) -> Result<(String, usize), String> {
    let pages = doc.pages();
    let page = pages
        .iter()
        .nth(page_index as usize)
        .ok_or("native_asset_invalid")?;
    let (w, h) = page.render_dimensions();
    if !w.is_finite() || !h.is_finite() || w <= 0.0 || h <= 0.0 {
        return Err("native_asset_invalid".into());
    }
    let scale = (1600.0 / w.max(h)).min(2.0);
    let cfg = hayro::PixmapSettings {
        x_scale: scale,
        y_scale: scale,
        bg_color: hayro::vello_cpu::color::palette::css::WHITE,
    };
    let image = hayro::render(
        page,
        &hayro::RenderCache::new(),
        &Default::default(),
        &Default::default(),
        &cfg,
    );
    // 背景固定为不透明白色（alpha=255），premultiplied RGBA8 与直通 RGBA8 等价，直接用 Fast PNG 编码加速翻页。
    let pw = u32::from(image.width());
    let ph = u32::from(image.height());
    let mut raw = Vec::with_capacity((pw as usize) * (ph as usize));
    PngEncoder::new_with_quality(&mut raw, CompressionType::Fast, FilterType::Sub)
        .write_image(
            image.data_as_u8_slice(),
            pw,
            ph,
            image::ExtendedColorType::Rgba8,
        )
        .map_err(|_| "native_asset_invalid")?;
    Ok((png(&raw)?, pages.len()))
}

fn draw_page(
    bytes: Vec<u8>,
    page_index: u32,
    source_key: Option<PdfSourceKey>,
    file_size: u64,
) -> Result<(String, usize), String> {
    let encrypted_hint = looks_encrypted_pdf(&bytes);
    let parsed = Arc::new(hayro::hayro_syntax::Pdf::new(bytes).map_err(|_| {
        if encrypted_hint {
            "pdf_password_protected"
        } else {
            "native_asset_invalid"
        }
    })?);
    if let Some(key) = source_key {
        let mut cache = pdf_cache().lock().unwrap_or_else(|e| e.into_inner());
        cache.retain(|entry| entry.source_key != key);
        while cache.len() >= MAX_CACHED_PDFS {
            cache.pop_front();
        }
        cache.push_back(CachedPdfEntry {
            source_key: key,
            size: file_size,
            doc: Arc::clone(&parsed),
        });
    }
    render_pdf_page(&parsed, page_index)
}

use crate::renderer::{Materials, Triangle};
const MAX_FACES: usize = 32_000;

/// 三个顶点后跟线性基色，负值代表没有指定材质。忽略单个退化/非有限三角形，避免整模型失败。
fn triangle(faces: &mut Vec<Triangle>, points: [[f32; 3]; 3], color: [f32; 3]) -> bool {
    let [a, b, c] = points;
    let t = [
        a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2], color[0], color[1], color[2],
    ];
    if !t.iter().all(|v| v.is_finite()) {
        return false;
    }
    faces.push(t);
    true
}

type Matrix = [[f32; 4]; 4];
const IDENTITY_MATRIX: Matrix = [
    [1., 0., 0., 0.],
    [0., 1., 0., 0.],
    [0., 0., 1., 0.],
    [0., 0., 0., 1.],
];

fn compose(parent: Matrix, local: Matrix) -> Matrix {
    // glTF 采用列主序。局部矩阵必须先于父变换作用于每个顶点。
    std::array::from_fn(|col| {
        std::array::from_fn(|row| (0..4).map(|i| parent[i][row] * local[col][i]).sum())
    })
}

fn node_local_matrix(node: &gltf::json::Node) -> Matrix {
    if let Some(m) = node.matrix {
        if m.iter().all(|v| v.is_finite()) {
            return [
                [m[0], m[1], m[2], m[3]],
                [m[4], m[5], m[6], m[7]],
                [m[8], m[9], m[10], m[11]],
                [m[12], m[13], m[14], m[15]],
            ];
        }
    }
    let t = node.translation.unwrap_or([0.0, 0.0, 0.0]);
    let s = node.scale.unwrap_or([1.0, 1.0, 1.0]);
    let q = node.rotation.map(|r| r.0).unwrap_or([0.0, 0.0, 0.0, 1.0]);
    let q_len = (q[0] * q[0] + q[1] * q[1] + q[2] * q[2] + q[3] * q[3]).sqrt();
    let [x, y, z, w] = if q_len.is_finite() && q_len > f32::EPSILON {
        [q[0] / q_len, q[1] / q_len, q[2] / q_len, q[3] / q_len]
    } else {
        [0.0, 0.0, 0.0, 1.0]
    };
    let xx = x * x;
    let yy = y * y;
    let zz = z * z;
    let xy = x * y;
    let xz = x * z;
    let yz = y * z;
    let wx = w * x;
    let wy = w * y;
    let wz = w * z;
    [
        [
            (1.0 - 2.0 * (yy + zz)) * s[0],
            (2.0 * (xy + wz)) * s[0],
            (2.0 * (xz - wy)) * s[0],
            0.0,
        ],
        [
            (2.0 * (xy - wz)) * s[1],
            (1.0 - 2.0 * (xx + zz)) * s[1],
            (2.0 * (yz + wx)) * s[1],
            0.0,
        ],
        [
            (2.0 * (xz + wy)) * s[2],
            (2.0 * (yz - wx)) * s[2],
            (1.0 - 2.0 * (xx + yy)) * s[2],
            0.0,
        ],
        [t[0], t[1], t[2], 1.0],
    ]
}

fn gltf_component_size(ct: gltf::json::accessor::ComponentType) -> usize {
    use gltf::json::accessor::ComponentType;
    match ct {
        ComponentType::I8 | ComponentType::U8 => 1,
        ComponentType::I16 | ComponentType::U16 => 2,
        ComponentType::U32 | ComponentType::F32 => 4,
    }
}

fn gltf_type_components(ty: gltf::json::accessor::Type) -> usize {
    use gltf::json::accessor::Type;
    match ty {
        Type::Scalar => 1,
        Type::Vec2 => 2,
        Type::Vec3 => 3,
        Type::Vec4 | Type::Mat2 => 4,
        Type::Mat3 => 9,
        Type::Mat4 => 16,
    }
}

fn read_gltf_component_f32(
    bytes: &[u8],
    offset: usize,
    ct: gltf::json::accessor::ComponentType,
    normalized: bool,
) -> Option<f32> {
    use gltf::json::accessor::ComponentType;
    match ct {
        ComponentType::F32 => Some(f32::from_le_bytes(
            bytes.get(offset..offset + 4)?.try_into().ok()?,
        )),
        ComponentType::I8 => {
            let v = *bytes.get(offset)? as i8 as f32;
            Some(if normalized { (v / 127.0).max(-1.0) } else { v })
        }
        ComponentType::U8 => {
            let v = *bytes.get(offset)? as f32;
            Some(if normalized { v / 255.0 } else { v })
        }
        ComponentType::I16 => {
            let v = i16::from_le_bytes(bytes.get(offset..offset + 2)?.try_into().ok()?) as f32;
            Some(if normalized {
                (v / 32767.0).max(-1.0)
            } else {
                v
            })
        }
        ComponentType::U16 => {
            let v = u16::from_le_bytes(bytes.get(offset..offset + 2)?.try_into().ok()?) as f32;
            Some(if normalized { v / 65535.0 } else { v })
        }
        ComponentType::U32 => {
            let v = u32::from_le_bytes(bytes.get(offset..offset + 4)?.try_into().ok()?) as f32;
            Some(v)
        }
    }
}

fn read_gltf_component_u32(
    bytes: &[u8],
    offset: usize,
    ct: gltf::json::accessor::ComponentType,
) -> Option<u32> {
    use gltf::json::accessor::ComponentType;
    match ct {
        ComponentType::U8 => Some(u32::from(*bytes.get(offset)?)),
        ComponentType::U16 => Some(u32::from(u16::from_le_bytes(
            bytes.get(offset..offset + 2)?.try_into().ok()?,
        ))),
        ComponentType::U32 => Some(u32::from_le_bytes(
            bytes.get(offset..offset + 4)?.try_into().ok()?,
        )),
        _ => None,
    }
}

fn resolve_buffer_view_slice<'a>(
    root: &gltf::json::Root,
    buffers: &'a [Vec<u8>],
    view_index: usize,
) -> Option<(&'a [u8], Option<usize>)> {
    let view = root.buffer_views.get(view_index)?;
    let buffer = buffers.get(view.buffer.value())?;
    let start = usize::try_from(view.byte_offset.unwrap_or_default().0).ok()?;
    let length = usize::try_from(view.byte_length.0).ok()?;
    let end = start.checked_add(length)?;
    // 少数脚本导出的 GLB 末尾缺少 1–3 字节 4 字节对齐填充；截断到实际切片上限保证安全不越界。
    if start > buffer.len() || end > buffer.len().saturating_add(3) {
        return None;
    }
    let slice = buffer.get(start..end.min(buffer.len()))?;
    let stride = view.byte_stride.map(|s| s.0).filter(|&s| s > 0);
    Some((slice, stride))
}

/// 统一且带完整边界校验的 glTF Accessor 浮点向量读取器。
///
/// 支持 `F32` 以及 `KHR_mesh_quantization` 的 `I8`/`U8`/`I16`/`U16`（含归一化与交错步长）、
/// 以及 `sparse` 稀疏覆盖，确保跳过 `gltf` 严苛 spec 校验时仍绝对内存安全。
fn read_gltf_vec_f32<const N: usize>(
    root: &gltf::json::Root,
    buffers: &[Vec<u8>],
    accessor_index: usize,
    max_count: usize,
) -> Option<Vec<[f32; N]>> {
    let accessor = root.accessors.get(accessor_index)?;
    let count = usize::try_from(accessor.count.0).ok()?;
    if count == 0 || count > max_count {
        return None;
    }
    let ct = match accessor.component_type {
        gltf::json::validation::Checked::Valid(g) => g.0,
        gltf::json::validation::Checked::Invalid => return None,
    };
    let ty = match accessor.type_ {
        gltf::json::validation::Checked::Valid(t) => t,
        gltf::json::validation::Checked::Invalid => return None,
    };
    let components = gltf_type_components(ty);
    if components < N {
        return None;
    }
    let comp_size = gltf_component_size(ct);
    let elem_size = comp_size.checked_mul(components)?;
    let mut out = vec![[0.0f32; N]; count];

    if let Some(view_idx) = accessor.buffer_view {
        let (view_bytes, view_stride) = resolve_buffer_view_slice(root, buffers, view_idx.value())?;
        let base_offset = usize::try_from(accessor.byte_offset.unwrap_or_default().0).ok()?;
        let stride = view_stride.unwrap_or(elem_size);
        if stride < elem_size {
            return None;
        }
        let last_end = base_offset
            .checked_add(stride.checked_mul(count - 1)?)?
            .checked_add(elem_size)?;
        if last_end > view_bytes.len() {
            return None;
        }
        for (i, slot) in out.iter_mut().enumerate() {
            let start = base_offset + i * stride;
            for (c, dst) in slot.iter_mut().enumerate() {
                *dst = read_gltf_component_f32(
                    view_bytes,
                    start + c * comp_size,
                    ct,
                    accessor.normalized,
                )?;
            }
        }
    } else if accessor.sparse.is_none() {
        return None;
    }

    if let Some(sparse) = &accessor.sparse {
        let sparse_count = usize::try_from(sparse.count.0).ok()?;
        if sparse_count > count {
            return None;
        }
        let idx_ct = match sparse.indices.component_type {
            gltf::json::validation::Checked::Valid(ic) => ic.0,
            gltf::json::validation::Checked::Invalid => return None,
        };
        let idx_size = gltf_component_size(idx_ct);
        let (idx_bytes, _) =
            resolve_buffer_view_slice(root, buffers, sparse.indices.buffer_view.value())?;
        let idx_base = usize::try_from(sparse.indices.byte_offset.0).ok()?;
        let (val_bytes, _) =
            resolve_buffer_view_slice(root, buffers, sparse.values.buffer_view.value())?;
        let val_base = usize::try_from(sparse.values.byte_offset.0).ok()?;
        for s in 0..sparse_count {
            let target =
                read_gltf_component_u32(idx_bytes, idx_base + s * idx_size, idx_ct)? as usize;
            let dst = out.get_mut(target)?;
            let val_start = val_base + s * elem_size;
            for (c, field) in dst.iter_mut().enumerate() {
                *field = read_gltf_component_f32(
                    val_bytes,
                    val_start + c * comp_size,
                    ct,
                    accessor.normalized,
                )?;
            }
        }
    }

    Some(out)
}

fn read_gltf_indices(
    root: &gltf::json::Root,
    buffers: &[Vec<u8>],
    accessor_index: usize,
    limit: usize,
) -> Option<Vec<u32>> {
    let accessor = root.accessors.get(accessor_index)?;
    let count = usize::try_from(accessor.count.0).ok()?.min(limit);
    if count == 0 {
        return Some(Vec::new());
    }
    let ct = match accessor.component_type {
        gltf::json::validation::Checked::Valid(g) => g.0,
        gltf::json::validation::Checked::Invalid => return None,
    };
    let elem_size = gltf_component_size(ct);
    let view_idx = accessor.buffer_view?;
    let (view_bytes, view_stride) = resolve_buffer_view_slice(root, buffers, view_idx.value())?;
    let base_offset = usize::try_from(accessor.byte_offset.unwrap_or_default().0).ok()?;
    let stride = view_stride.unwrap_or(elem_size);
    if stride < elem_size {
        return None;
    }
    let last_end = base_offset
        .checked_add(stride.checked_mul(count - 1)?)?
        .checked_add(elem_size)?;
    if last_end > view_bytes.len() {
        return None;
    }
    let mut out = Vec::with_capacity(count);
    for i in 0..count {
        out.push(read_gltf_component_u32(
            view_bytes,
            base_offset + i * stride,
            ct,
        )?);
    }
    Some(out)
}

fn resolve_texture_image_index(root: &gltf::json::Root, texture_index: usize) -> Option<usize> {
    let texture = root.textures.get(texture_index)?;
    let direct = texture.source.value();
    if direct < root.images.len() {
        return Some(direct);
    }
    // 支持 Godot / Blender 常见的 EXT_texture_webp（无顶层 source，图像索引写在扩展内）。
    let webp_idx = texture
        .extensions
        .as_ref()
        .and_then(|ext| ext.others.get("EXT_texture_webp"))
        .and_then(|v| v.get("source"))
        .and_then(Value::as_u64)
        .and_then(|idx| usize::try_from(idx).ok())?;
    (webp_idx < root.images.len()).then_some(webp_idx)
}

fn apply_texture_transform(
    uv: [f32; 2],
    transform: Option<&gltf::json::extensions::texture::TextureTransform>,
) -> [f32; 2] {
    let Some(t) = transform else {
        return uv;
    };
    let [sx, sy] = t.scale.0;
    let [ox, oy] = t.offset.0;
    let rot = t.rotation.0;
    let (sin, cos) = rot.sin_cos();
    let u = uv[0] * sx;
    let v = uv[1] * sy;
    [u * cos + v * sin + ox, -u * sin + v * cos + oy]
}

fn decode_gltf_data_uri(uri: &str) -> Result<Vec<u8>, String> {
    let (prefix, body) = uri.split_once(',').ok_or("native_asset_external")?;
    if !prefix.starts_with("data:") || !prefix.ends_with(";base64") {
        return Err("native_asset_external".into());
    }
    let trimmed = body.trim();
    if trimmed.bytes().any(|b| b.is_ascii_whitespace()) {
        let compact: String = trimmed
            .chars()
            .filter(|c| !c.is_ascii_whitespace())
            .collect();
        STANDARD
            .decode(compact)
            .map_err(|_| "native_asset_invalid".into())
    } else {
        STANDARD
            .decode(trimmed)
            .map_err(|_| "native_asset_invalid".into())
    }
}

fn uses_unsupported_mesh_compression(root: &gltf::json::Root) -> bool {
    let has_ext = |list: &[String]| {
        list.iter()
            .any(|ext| ext == "KHR_draco_mesh_compression" || ext == "EXT_meshopt_compression")
    };
    if has_ext(&root.extensions_required) || has_ext(&root.extensions_used) {
        return true;
    }
    root.meshes.iter().any(|mesh| {
        mesh.primitives.iter().any(|prim| {
            prim.extensions.as_ref().is_some_and(|ext| {
                ext.others.contains_key("KHR_draco_mesh_compression")
                    || ext.others.contains_key("EXT_meshopt_compression")
            })
        })
    })
}

fn collect_gltf_root_nodes(root: &gltf::json::Root) -> Vec<usize> {
    let from_scene = root
        .scene
        .and_then(|idx| root.scenes.get(idx.value()))
        .or_else(|| root.scenes.first())
        .map(|scene| {
            scene
                .nodes
                .iter()
                .map(|n| n.value())
                .filter(|&idx| idx < root.nodes.len())
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    if !from_scene.is_empty() {
        return from_scene;
    }
    // 兼容省略 `scenes` 或 `scene.nodes` 为空的程序化 GLB：收集所有非子节点作为根。
    let mut is_child = vec![false; root.nodes.len()];
    for node in &root.nodes {
        if let Some(children) = &node.children {
            for child in children {
                if let Some(flag) = is_child.get_mut(child.value()) {
                    *flag = true;
                }
            }
        }
    }
    (0..root.nodes.len()).filter(|&i| !is_child[i]).collect()
}

fn append_gltf_mesh(
    root: &gltf::json::Root,
    buffers: &[Vec<u8>],
    mesh: &gltf::json::Mesh,
    world: Matrix,
    faces: &mut Vec<Triangle>,
    materials: &mut Materials,
    vertex_budget: &mut usize,
    truncated: &mut bool,
) -> Result<(), String> {
    use gltf::json::mesh::{Mode, Semantic};
    use gltf::json::validation::Checked;

    for primitive in &mesh.primitives {
        let mode = match primitive.mode {
            Checked::Valid(mode) => mode,
            Checked::Invalid => continue,
        };
        if !matches!(
            mode,
            Mode::Triangles | Mode::TriangleStrip | Mode::TriangleFan
        ) {
            continue;
        }
        let Some(pos_accessor_idx) = primitive
            .attributes
            .get(&Checked::Valid(Semantic::Positions))
            .map(|idx| idx.value())
        else {
            continue;
        };
        let Some(points) = read_gltf_vec_f32::<3>(root, buffers, pos_accessor_idx, *vertex_budget)
        else {
            continue;
        };
        *vertex_budget = vertex_budget
            .checked_sub(points.len())
            .ok_or("native_preview_limit")?;

        let max_indices = MAX_FACES * 3 + 3;
        let indices = match primitive.indices {
            Some(idx) => match read_gltf_indices(root, buffers, idx.value(), max_indices) {
                Some(items) => items,
                None => continue,
            },
            None => (0..points.len().min(max_indices) as u32).collect(),
        };
        if indices.len() < 3 {
            continue;
        }

        let material = primitive
            .material
            .and_then(|idx| root.materials.get(idx.value()));
        let spec_gloss = material
            .and_then(|m| m.extensions.as_ref())
            .and_then(|ext| ext.pbr_specular_glossiness.as_ref());
        let base_color = if let Some(m) = material {
            let pbr = m.pbr_metallic_roughness.base_color_factor.0;
            if pbr == [1.0, 1.0, 1.0, 1.0] {
                spec_gloss.map(|sg| sg.diffuse_factor.0).unwrap_or(pbr)
            } else {
                pbr
            }
        } else {
            [1.0, 1.0, 1.0, 1.0]
        };

        let tex_info = material
            .and_then(|m| m.pbr_metallic_roughness.base_color_texture.as_ref())
            .or_else(|| spec_gloss.and_then(|sg| sg.diffuse_texture.as_ref()));
        let tex = tex_info.and_then(|info| {
            let transform = info
                .extensions
                .as_ref()
                .and_then(|ext| ext.texture_transform.as_ref());
            let tex_coord_set = transform
                .and_then(|t| t.tex_coord)
                .unwrap_or(info.tex_coord);
            let uv_accessor_idx = primitive
                .attributes
                .get(&Checked::Valid(Semantic::TexCoords(tex_coord_set)))
                .map(|idx| idx.value())?;
            let mut coords = read_gltf_vec_f32::<2>(root, buffers, uv_accessor_idx, points.len())?;
            if coords.len() != points.len() {
                return None;
            }
            if transform.is_some() {
                for uv in &mut coords {
                    *uv = apply_texture_transform(*uv, transform);
                }
            }
            let image_index = resolve_texture_image_index(root, info.index.value())?;
            let image = root.images.get(image_index)?;
            let key = materials.load_json_image(image_index, image, root, buffers)?;
            Some((key, coords))
        });

        let vertex_colors = primitive
            .attributes
            .get(&Checked::Valid(Semantic::Colors(0)))
            .and_then(|idx| read_gltf_vec_f32::<3>(root, buffers, idx.value(), points.len()))
            .filter(|colors| colors.len() == points.len());

        let transform_point = |idx: u32| -> Option<[f32; 3]> {
            let p = points.get(idx as usize)?;
            Some(std::array::from_fn(|i| {
                world[0][i] * p[0] + world[1][i] * p[1] + world[2][i] * p[2] + world[3][i]
            }))
        };

        let step = if mode == Mode::Triangles { 3 } else { 1 };
        for n in (2..indices.len()).step_by(step) {
            if faces.len() >= MAX_FACES {
                *truncated = true;
                return Ok(());
            }
            let (a, b) = match mode {
                Mode::TriangleFan => (0, n - 1),
                Mode::TriangleStrip if n % 2 == 1 => (n - 1, n - 2),
                _ => (n - 2, n - 1),
            };
            let (ia, ib, ic) = (indices[a], indices[b], indices[n]);
            let (Some(pa), Some(pb), Some(pc)) = (
                transform_point(ia),
                transform_point(ib),
                transform_point(ic),
            ) else {
                continue;
            };
            let face_color = if let Some(colors) = &vertex_colors {
                if let (Some(ca), Some(cb), Some(cc)) = (
                    colors.get(ia as usize),
                    colors.get(ib as usize),
                    colors.get(ic as usize),
                ) {
                    [
                        ((ca[0] + cb[0] + cc[0]) / 3.0) * base_color[0],
                        ((ca[1] + cb[1] + cc[1]) / 3.0) * base_color[1],
                        ((ca[2] + cb[2] + cc[2]) / 3.0) * base_color[2],
                    ]
                } else {
                    [base_color[0], base_color[1], base_color[2]]
                }
            } else {
                [base_color[0], base_color[1], base_color[2]]
            };

            let face_index = faces.len();
            if triangle(faces, [pa, pb, pc], face_color) {
                if let Some((key, coords)) = &tex {
                    if let (Some(&ua), Some(&ub), Some(&uc)) = (
                        coords.get(ia as usize),
                        coords.get(ib as usize),
                        coords.get(ic as usize),
                    ) {
                        let triplet = [ua, ub, uc];
                        if triplet.iter().flatten().all(|v| v.is_finite()) {
                            materials.coords.insert(face_index, (*key, triplet));
                        }
                    }
                }
            }
        }
    }
    Ok(())
}

fn geometry(bytes: &[u8], mime: &str) -> Result<(Vec<Triangle>, Materials, bool), String> {
    let mut faces = vec![];
    let mut materials = Materials::default();
    let mut truncated = false;
    if mime.contains("gltf") {
        // 手动解包 GLB 并跳过上游严苛 spec 校验，兼容真实引擎/脚本导出的 GLB（如缺少 POSITION min/max、
        // 含未启用 KHR/EXT 扩展、WebP 贴图，或 JSON chunk 使用 NUL 字节/BOM 填充）；
        // 所有数组索引、字节范围与循环深度由下方显式校验保证内存安全。
        let (document, mut blob) = if bytes.starts_with(b"glTF") {
            let declared_len = bytes
                .get(8..12)
                .and_then(|s| s.try_into().ok())
                .map(u32::from_le_bytes)
                .unwrap_or(0);
            if bytes.len() < 12 || declared_len < 12 {
                return Err("native_asset_invalid".into());
            }
            let mut glb = gltf::Glb::from_slice(bytes).map_err(|err| {
                log::warn!("Failed to parse GLB header/chunks ({mime}): {err}");
                "native_asset_invalid"
            })?;
            let json_slice = glb.json.as_ref();
            let json_slice = json_slice
                .strip_prefix(&[0xEF, 0xBB, 0xBF])
                .unwrap_or(json_slice);
            let trimmed_end = json_slice
                .iter()
                .rposition(|&b| b != 0 && !b.is_ascii_whitespace())
                .map_or(0, |pos| pos + 1);
            let root =
                gltf::json::deserialize::from_slice(&json_slice[..trimmed_end]).map_err(|err| {
                    log::warn!("Failed to deserialize GLB JSON chunk ({mime}): {err}");
                    "native_asset_invalid"
                })?;
            (
                gltf::Document::from_json_without_validation(root),
                glb.bin.take().map(|b| b.into_owned()),
            )
        } else {
            let json_slice = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(bytes);
            let root = gltf::json::deserialize::from_slice(json_slice).map_err(|err| {
                log::warn!("Failed to deserialize glTF JSON ({mime}): {err}");
                "native_asset_invalid"
            })?;
            (gltf::Document::from_json_without_validation(root), None)
        };
        let root = document.as_json();
        let bin_count = root.buffers.iter().filter(|b| b.uri.is_none()).count();
        let mut buffers = vec![];
        let mut total = 0usize;
        for buffer in &root.buffers {
            let data = match buffer.uri.as_deref() {
                None => {
                    if bin_count == 1 {
                        blob.take().ok_or("native_asset_invalid")?
                    } else {
                        blob.as_ref().ok_or("native_asset_invalid")?.clone()
                    }
                }
                Some(uri) => decode_gltf_data_uri(uri)?,
            };
            let declared = usize::try_from(buffer.byte_length.0).unwrap_or(usize::MAX);
            total = total.saturating_add(data.len());
            if total > 32 * 1024 * 1024 || data.len().saturating_add(3) < declared {
                return Err("native_preview_limit".into());
            }
            buffers.push(data);
        }

        let mut vertex_budget = 2_000_000usize;
        let root_nodes = collect_gltf_root_nodes(root);
        if !root_nodes.is_empty() {
            // 共享单条 DFS 祖先栈检测环，消除每个子节点 Vec::clone() 堆分配，同时兼容合法复用子节点。
            enum WalkStep {
                Enter(usize, Matrix),
                Exit,
            }
            let mut work: Vec<WalkStep> = root_nodes
                .into_iter()
                .rev()
                .map(|node_index| WalkStep::Enter(node_index, IDENTITY_MATRIX))
                .collect();
            let mut ancestors: Vec<usize> = Vec::with_capacity(32);
            let mut instance_count = 0usize;
            while let Some(step) = work.pop() {
                match step {
                    WalkStep::Exit => {
                        ancestors.pop();
                    }
                    WalkStep::Enter(node_index, parent) => {
                        if ancestors.len() >= 128 || ancestors.contains(&node_index) {
                            return Err("native_asset_invalid".into());
                        }
                        instance_count += 1;
                        if instance_count > 100_000 {
                            return Err("native_preview_limit".into());
                        }
                        let Some(node) = root.nodes.get(node_index) else {
                            continue;
                        };
                        let world = compose(parent, node_local_matrix(node));
                        if let Some(children) = &node.children {
                            ancestors.push(node_index);
                            work.push(WalkStep::Exit);
                            for child in children.iter().rev() {
                                if child.value() < root.nodes.len() {
                                    work.push(WalkStep::Enter(child.value(), world));
                                }
                            }
                        }
                        if let Some(mesh_idx) = node.mesh {
                            if let Some(mesh) = root.meshes.get(mesh_idx.value()) {
                                append_gltf_mesh(
                                    root,
                                    &buffers,
                                    mesh,
                                    world,
                                    &mut faces,
                                    &mut materials,
                                    &mut vertex_budget,
                                    &mut truncated,
                                )?;
                                if truncated {
                                    break;
                                }
                            }
                        }
                    }
                }
            }
        } else {
            for mesh in &root.meshes {
                append_gltf_mesh(
                    root,
                    &buffers,
                    mesh,
                    IDENTITY_MATRIX,
                    &mut faces,
                    &mut materials,
                    &mut vertex_budget,
                    &mut truncated,
                )?;
                if truncated {
                    break;
                }
            }
        }

        if faces.is_empty() && uses_unsupported_mesh_compression(root) {
            log::warn!(
                "GLB/glTF preview skipped: mesh uses unsupported compression extension (Draco/Meshopt)"
            );
            return Err("native_asset_unsupported_compression".into());
        }
    } else {
        // FBX 和 OBJ 由内存解析器处理。关闭外部文件、动画及嵌入材质，并限定层级和分配量。
        let mut options = ufbx::LoadOpts {
            file_format: if mime == "model/obj" {
                ufbx::FileFormat::Obj
            } else {
                ufbx::FileFormat::Fbx
            },
            load_external_files: false,
            ignore_animation: true,
            ignore_embedded: true,
            node_depth_limit: 128,
            obj_search_mtl_by_filename: false,
            ..Default::default()
        };
        options.temp_allocator.memory_limit = 128 * 1024 * 1024;
        options.result_allocator.memory_limit = 128 * 1024 * 1024;
        let scene = ufbx::load_memory(bytes, options).map_err(|_| "native_asset_invalid")?;
        let mut indices = vec![];
        'nodes: for node in &scene.nodes {
            let Some(mesh) = node.mesh.as_ref() else {
                continue;
            };
            // 同一网格可在多个节点复用，逐实例应用变换，不能把各部件叠在原点。
            let point = |i: u32| -> Result<[f32; 3], String> {
                let index = *mesh
                    .vertex_indices
                    .get(i as usize)
                    .ok_or("native_asset_invalid")?;
                let position = mesh
                    .vertices
                    .get(index as usize)
                    .ok_or("native_asset_invalid")?;
                let v = ufbx::transform_position(&node.geometry_to_world, *position);
                Ok([v.x as f32, v.y as f32, v.z as f32])
            };
            for (i, face) in mesh.faces.iter().enumerate() {
                if face.num_indices < 3 {
                    continue;
                }
                if face.num_indices > 32_768 {
                    return Err("native_preview_limit".into());
                }
                let color = mesh
                    .face_material
                    .get(i)
                    .and_then(|m| node.materials.get(*m as usize))
                    .and_then(|material| {
                        let map = if material.pbr.base_color.has_value {
                            &material.pbr.base_color
                        } else {
                            &material.fbx.diffuse_color
                        };
                        let c = map.value_vec4;
                        map.has_value
                            .then_some([c.x as f32, c.y as f32, c.z as f32])
                    })
                    .unwrap_or([-1.; 3]);
                let count = ufbx::triangulate_face_vec(&mut indices, mesh, *face) as usize;
                for t in indices.chunks_exact(3).take(count) {
                    if faces.len() >= MAX_FACES {
                        truncated = true;
                        break 'nodes;
                    }
                    triangle(
                        &mut faces,
                        [point(t[0])?, point(t[1])?, point(t[2])?],
                        color,
                    );
                }
            }
        }
    }
    if faces.is_empty() {
        return Err("native_asset_invalid".into());
    }
    // 只归一化坐标，保留材质。极端输入的跨度可能溢出，不能把非有限值编码成 JSON null。
    let mut low = [f32::MAX; 3];
    let mut high = [f32::MIN; 3];
    for t in &faces {
        for (i, &x) in t[..9].iter().enumerate() {
            low[i % 3] = low[i % 3].min(x);
            high[i % 3] = high[i % 3].max(x);
        }
    }
    let side = (0..3)
        .map(|i| high[i] - low[i])
        .fold(f32::EPSILON, f32::max);
    if !side.is_finite() {
        return Err("native_asset_invalid".into());
    }
    for t in &mut faces {
        for (i, x) in t[..9].iter_mut().enumerate() {
            *x = ((*x - low[i % 3]) - (high[i % 3] - low[i % 3]) * 0.5) / side;
        }
    }
    Ok((faces, materials, truncated))
}

/// 只绘制轮廓，不安装、不持久化仓库内的字体。每个字形使用单独的路径，
/// 极端坐标由矢量后端裁到固定尺寸的画布。
fn font_sample(bytes: &[u8]) -> Result<String, String> {
    struct Glyph(tiny_skia::PathBuilder);
    impl ttf_parser::OutlineBuilder for Glyph {
        fn move_to(&mut self, x: f32, y: f32) {
            self.0.move_to(x, y);
        }
        fn line_to(&mut self, x: f32, y: f32) {
            self.0.line_to(x, y);
        }
        fn quad_to(&mut self, x1: f32, y1: f32, x: f32, y: f32) {
            self.0.quad_to(x1, y1, x, y);
        }
        fn curve_to(&mut self, x1: f32, y1: f32, x2: f32, y2: f32, x: f32, y: f32) {
            self.0.cubic_to(x1, y1, x2, y2, x, y);
        }
        fn close(&mut self) {
            self.0.close();
        }
    }
    let face = ttf_parser::Face::parse(bytes, 0).map_err(|_| "native_asset_invalid")?;
    let mut image = tiny_skia::Pixmap::new(1280, 560).ok_or("native_preview_limit")?;
    image.fill(tiny_skia::Color::from_rgba8(249, 249, 247, 255));
    let mut paint = tiny_skia::Paint::default();
    paint.set_color_rgba8(35, 35, 35, 255);
    let has_cjk = ['永', '和', '九', '年', '岁']
        .iter()
        .any(|&ch| face.glyph_index(ch).is_some());
    let lines: &[(&str, f32, f32)] = if has_cjk {
        &[
            ("永和九年 岁在癸丑 Aa 0123", 148., 92.),
            ("山川风月 日暮星河 字体预览", 268., 72.),
            ("ABCDEFGHIJKLMNOPQRSTUVWXYZ", 374., 54.),
            ("abcdefghijklmnopqrstuvwxyz 0123456789", 472., 52.),
        ]
    } else {
        &[
            ("Aa Bb Cc 0123", 156., 140.),
            ("ABCDEFGHIJKLMNOPQRSTUVWXYZ", 288., 59.),
            ("abcdefghijklmnopqrstuvwxyz", 374., 64.),
            ("0123456789  ! ? + - @ # %", 470., 62.),
        ]
    };
    let mut drawn = 0;
    for &(sample, base, points) in lines {
        let scale = points / face.units_per_em() as f32;
        let mut cursor = 48.;
        for ch in sample.chars() {
            let Some(index) = face.glyph_index(ch) else {
                continue;
            };
            let mut builder = Glyph(tiny_skia::PathBuilder::new());
            face.outline_glyph(index, &mut builder);
            if let Some(path) = builder.0.finish() {
                let transform = tiny_skia::Transform::from_row(scale, 0., 0., -scale, cursor, base);
                image.fill_path(&path, &paint, tiny_skia::FillRule::Winding, transform, None);
                drawn += 1;
            }
            cursor += face.glyph_hor_advance(index).unwrap_or_default() as f32 * scale;
            if cursor > 1240. {
                break;
            }
        }
    }
    if drawn == 0 {
        return Err("native_asset_invalid".into());
    }
    png(&image.encode_png().map_err(|_| "native_asset_invalid")?)
}

/// KTX2 的未压缩单层 RGBA8 或 BGRA8 可直接显示。压缩变体保留已校验的容器信息。
fn texture(bytes: &[u8]) -> Option<String> {
    fn u32_at(bytes: &[u8], offset: usize) -> Option<u32> {
        Some(u32::from_le_bytes(
            bytes.get(offset..offset + 4)?.try_into().ok()?,
        ))
    }
    let format = u32_at(bytes, 12)?;
    if !matches!(format, 37 | 43 | 44 | 50)
        || u32_at(bytes, 44)? != 0
        || u32_at(bytes, 28)? > 1
        || u32_at(bytes, 32)? > 1
        || u32_at(bytes, 36)? != 1
    {
        return None;
    }
    let w = u32_at(bytes, 20)?;
    let h = u32_at(bytes, 24)?;
    if w == 0 || h == 0 || w > 4096 || h > 4096 {
        return None;
    }
    let offset = usize::try_from(u64::from_le_bytes(bytes.get(80..88)?.try_into().ok()?)).ok()?;
    let length = usize::try_from(u64::from_le_bytes(bytes.get(88..96)?.try_into().ok()?)).ok()?;
    if length != w as usize * h as usize * 4 {
        return None;
    }
    let mut data = bytes.get(offset..offset.checked_add(length)?)?.to_vec();
    if matches!(format, 44 | 50) {
        for pixel in data.as_chunks_mut::<4>().0 {
            pixel.swap(0, 2);
        }
    }
    let bitmap = image::RgbaImage::from_raw(w, h, data)?;
    let img = image::DynamicImage::ImageRgba8(bitmap);
    let img = if w.max(h) > 1500 {
        img.thumbnail(1500, 1500)
    } else {
        img
    };
    let raw = fast_png_bytes(img).ok()?;
    png(&raw).ok()
}

#[derive(Serialize)]
struct PreviewPayload<'a, D: Serialize = ()> {
    size: u64,
    kind: &'a str,
    mime: &'a str,
    state: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    details: Option<D>,
    #[serde(skip_serializing_if = "Option::is_none")]
    audio: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    image: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pages: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    truncated: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    csv: Option<String>,
}

#[derive(Serialize)]
struct PreviewOk<'a, D: Serialize = ()> {
    #[serde(rename = "Ok")]
    ok: PreviewPayload<'a, D>,
}

#[derive(Serialize)]
struct PreviewErr<'a> {
    #[serde(rename = "Err")]
    err: PreviewErrCode<'a>,
}

#[derive(Serialize)]
struct PreviewErrCode<'a> {
    code: &'a str,
}

pub async fn preview(
    root: String,
    path: String,
    revision: Option<String>,
    metadata_only: bool,
    limit: f64,
    page: u32,
) -> Result<String, String> {
    let limit_bits = limit.to_bits();
    // PDF 翻页直接命中已校验源的进程缓存，所有工作区复核与栅格化都在阻塞池内完成，
    // 无需再次争抢 HEAVY_READ_LOCK 或重读数十 MiB 文件，也不在异步执行器线程上阻塞 I/O。
    if !metadata_only
        && Path::new(&path)
            .extension()
            .and_then(|s| s.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("pdf"))
    {
        let lookup_root = root.clone();
        let lookup_path = path.clone();
        let lookup_rev = revision.clone();
        if let Some(cached_json) = nsh_core::prelude::blocking(move || {
            let (doc, size) = lookup_cached_pdf_by_source(
                &lookup_root,
                &lookup_path,
                lookup_rev.as_deref(),
                limit_bits,
            )?;
            let rendered = match render_pdf_page(&doc, page) {
                Ok((src, pages)) => serde_json::to_string(&PreviewOk {
                    ok: PreviewPayload::<()> {
                        size,
                        kind: "pdf",
                        mime: "application/pdf",
                        state: "available",
                        details: None,
                        audio: None,
                        image: Some(src),
                        pages: Some(pages),
                        model: None,
                        truncated: None,
                        csv: None,
                    },
                })
                .unwrap_or_else(|_| json!({"Err":{"code":"native_asset_invalid"}}).to_string()),
                Err(code) => serde_json::to_string(&PreviewErr {
                    err: PreviewErrCode { code: &code },
                })
                .unwrap_or_else(|_| json!({"Err":{"code":"native_asset_invalid"}}).to_string()),
            };
            Some(rendered)
        })
        .await
        .map_err(|_| "native_asset_invalid".to_owned())?
        {
            return Ok(cached_json);
        }
    }

    let pdf_root = root.clone();
    let pdf_path = path.clone();
    let pdf_rev = revision.clone();
    let result = lore_core::reader::asset(root, path, revision, metadata_only, limit).await;
    let file = match result {
        Ok(value) => value,
        Err(e) => {
            return Ok(serde_json::to_string(&PreviewErr {
                err: PreviewErrCode { code: e.code },
            })
            .unwrap_or_else(|_| json!({"Err":{"code":"native_asset_invalid"}}).to_string()));
        }
    };
    // 所有解码及类型化 JSON 序列化在阻塞池中完成；解码完成后立即释放 file.data，避免与结果字符串同时驻留内存。
    nsh_core::prelude::blocking(move || {
        let size = file.size;
        let kind = file.kind;
        let mime_type = file.mime_type;
        let content_state = file.content_state;
        let structured_preview = file.structured_preview;
        let workspace_stamp = file.workspace_stamp;
        let data = file.data;
        let mut payload = PreviewPayload {
            size,
            kind,
            mime: mime_type,
            state: content_state.as_str(),
            details: structured_preview,
            audio: None,
            image: None,
            pages: None,
            model: None,
            truncated: None,
            csv: None,
        };
        let decode = || -> Result<(), String> {
            if payload.state == "available" && !data.is_empty() {
                match kind {
                    "audio" if data.len() <= 64 * 1024 * 1024 => {
                        payload.audio = Some(encode_data_url(mime_type, &data));
                        drop(data);
                    }
                    "audio" => {
                        drop(data);
                        payload.state = "tooLarge";
                    }
                    "font" => {
                        let src = font_sample(&data)?;
                        drop(data);
                        payload.image = Some(src);
                    }
                    "texture" => {
                        let src = texture(&data);
                        drop(data);
                        payload.image = src;
                    }
                    "pdf" => {
                        let source_key = match pdf_rev {
                            Some(rev) => Some(PdfSourceKey::Revision {
                                root: pdf_root,
                                path: pdf_path,
                                revision: rev,
                                limit_bits,
                            }),
                            None => workspace_stamp.map(|stamp| PdfSourceKey::Workspace {
                                root: pdf_root,
                                path: pdf_path,
                                stamp,
                                limit_bits,
                            }),
                        };
                        let (src, pages) = draw_page(data, page, source_key, size)?;
                        payload.image = Some(src);
                        payload.pages = Some(pages);
                    }
                    "model" => match geometry(&data, mime_type) {
                        Ok((faces, materials, truncated)) => {
                            drop(data);
                            payload.model = Some(crate::renderer::store(faces, materials));
                            payload.truncated = Some(truncated);
                        }
                        Err(code) if code == "native_asset_unsupported_compression" => {
                            drop(data);
                            payload.state = "unsupported";
                        }
                        Err(code) => {
                            log::warn!("Failed to decode 3D model preview ({mime_type}): {code}");
                            return Err(code);
                        }
                    },
                    "csv" => {
                        let text =
                            std::str::from_utf8(&data).map_err(|_| "native_asset_invalid")?;
                        let clipped = text
                            .char_indices()
                            .nth(256 * 1024)
                            .map(|(i, _)| text[..i].to_owned())
                            .unwrap_or_else(|| text.to_owned());
                        drop(data);
                        payload.csv = Some(clipped);
                    }
                    _ if mime_type.starts_with("image/") => {
                        let src = raster(&data, mime_type)?;
                        drop(data);
                        payload.image = Some(src);
                    }
                    _ => drop(data),
                }
            } else {
                drop(data);
            }
            Ok(())
        };
        match decode() {
            Ok(()) => serde_json::to_string(&PreviewOk { ok: payload })
                .unwrap_or_else(|_| json!({"Err":{"code":"native_asset_invalid"}}).to_string()),
            Err(code) => serde_json::to_string(&PreviewErr {
                err: PreviewErrCode { code: &code },
            })
            .unwrap_or_else(|_| json!({"Err":{"code":"native_asset_invalid"}}).to_string()),
        }
    })
    .await
    .map_err(|_| "native_asset_invalid".to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn triangulates_an_obj_quad_without_opening_the_material_library() {
        let obj = b"mtllib ignored.mtl\nv 0 0 0\nv 0 1 0\nv 1 1 0\nv 1 0 0\nf 1 2 3 4\n";
        let (faces, _, truncated) = geometry(obj, "model/obj").unwrap();
        assert_eq!(faces.len(), 2);
        assert!(!truncated);
        assert!(faces.iter().flatten().all(|v| v.is_finite()));
    }

    #[test]
    fn places_two_instances_and_rejects_external_gltf_buffers() {
        let points: [f32; 9] = [0., 0., 0., 1., 0., 0., 0., 1., 0.];
        let bytes = points
            .into_iter()
            .flat_map(f32::to_le_bytes)
            .collect::<Vec<_>>();
        let mut scene = json!({
            "asset":{"version":"2.0"},"scene":0,
            "buffers":[{"byteLength":36,"uri":format!("data:application/octet-stream;base64,{}",STANDARD.encode(bytes))}],
            "bufferViews":[{"buffer":0,"byteLength":36}],
            "accessors":[{"bufferView":0,"componentType":5126,"count":3,"type":"VEC3","min":[0,0,0],"max":[1,1,0]}],
            "meshes":[{"primitives":[{"attributes":{"POSITION":0}}]}],
            "nodes":[{"mesh":0},{"translation":[1,0,0],"children":[2]},{"mesh":0,"translation":[2,0,0]}],
            "scenes":[{"nodes":[0,1]}]
        });
        let parse =
            |value: &Value| geometry(&serde_json::to_vec(value).unwrap(), "model/gltf+json");
        let (faces, _, _) = parse(&scene).unwrap();
        assert_eq!(faces.len(), 2);
        assert!(((faces[0][0] - faces[1][0]).abs() - 0.75).abs() < 1e-5);
        scene["buffers"][0]["uri"] = json!("../external.bin");
        assert_eq!(parse(&scene).unwrap_err(), "native_asset_external");
    }

    fn build_test_glb(scene: &Value, bin: &[u8]) -> Vec<u8> {
        let mut json_bytes = serde_json::to_vec(scene).unwrap();
        while json_bytes.len() % 4 != 0 {
            json_bytes.push(b' ');
        }
        let mut bin_bytes = bin.to_vec();
        while bin_bytes.len() % 4 != 0 {
            bin_bytes.push(0);
        }
        let total_len = 12
            + 8
            + json_bytes.len()
            + if bin_bytes.is_empty() {
                0
            } else {
                8 + bin_bytes.len()
            };
        let mut out = Vec::with_capacity(total_len);
        out.extend_from_slice(b"glTF");
        out.extend_from_slice(&2u32.to_le_bytes());
        out.extend_from_slice(&(total_len as u32).to_le_bytes());
        out.extend_from_slice(&(json_bytes.len() as u32).to_le_bytes());
        out.extend_from_slice(b"JSON");
        out.extend_from_slice(&json_bytes);
        if !bin_bytes.is_empty() {
            out.extend_from_slice(&(bin_bytes.len() as u32).to_le_bytes());
            out.extend_from_slice(b"BIN\0");
            out.extend_from_slice(&bin_bytes);
        }
        out
    }

    #[test]
    fn loads_binary_glb_with_extensions_required_and_missing_position_bounds() {
        let points: [f32; 9] = [0., 0., 0., 1., 0., 0., 0., 1., 0.];
        let bin: Vec<u8> = points.into_iter().flat_map(f32::to_le_bytes).collect();
        let scene = json!({
            "asset": {"version": "2.0"},
            "extensionsUsed": ["KHR_materials_unlit", "KHR_materials_ior"],
            "extensionsRequired": ["KHR_materials_unlit", "KHR_materials_ior"],
            "scene": 0,
            "buffers": [{"byteLength": bin.len()}],
            "bufferViews": [{"buffer": 0, "byteLength": bin.len()}],
            "accessors": [{"bufferView": 0, "componentType": 5126, "count": 3, "type": "VEC3"}],
            "meshes": [{"primitives": [{"attributes": {"POSITION": 0}}]}],
            "nodes": [{"mesh": 0}],
            "scenes": [{"nodes": [0]}]
        });
        let glb = build_test_glb(&scene, &bin);
        let (faces, _, truncated) = geometry(&glb, "model/gltf-binary").unwrap();
        assert_eq!(faces.len(), 1);
        assert!(!truncated);
    }

    #[test]
    fn loads_quantized_i16_positions_vertex_colors_and_mesh_only_glb() {
        let quantized: [i16; 9] = [0, 0, 0, 32767, 0, 0, 0, 32767, 0];
        let colors: [u8; 9] = [255, 0, 0, 255, 0, 0, 255, 0, 0];
        let mut bin: Vec<u8> = quantized.into_iter().flat_map(i16::to_le_bytes).collect();
        let color_offset = bin.len();
        bin.extend_from_slice(&colors);
        let scene = json!({
            "asset": {"version": "2.0"},
            "extensionsRequired": ["KHR_mesh_quantization"],
            "buffers": [{"byteLength": bin.len()}],
            "bufferViews": [
                {"buffer": 0, "byteOffset": 0, "byteLength": 18},
                {"buffer": 0, "byteOffset": color_offset, "byteLength": 9}
            ],
            "accessors": [
                {"bufferView": 0, "componentType": 5122, "normalized": true, "count": 3, "type": "VEC3"},
                {"bufferView": 1, "componentType": 5121, "normalized": true, "count": 3, "type": "VEC3"}
            ],
            "meshes": [{"primitives": [{"attributes": {"POSITION": 0, "COLOR_0": 1}}]}]
        });
        let glb = build_test_glb(&scene, &bin);
        let (faces, _, _) = geometry(&glb, "model/gltf-binary").unwrap();
        assert_eq!(faces.len(), 1);
        assert!(faces[0][9] > 0.99 && faces[0][10] < 0.01 && faces[0][11] < 0.01);
    }

    #[test]
    fn skips_external_image_uri_without_aborting_embedded_glb_geometry() {
        let points: [f32; 9] = [0., 0., 0., 1., 0., 0., 0., 1., 0.];
        let uvs: [f32; 6] = [0., 0., 1., 0., 0., 1.];
        let mut bin: Vec<u8> = points.into_iter().flat_map(f32::to_le_bytes).collect();
        let uv_offset = bin.len();
        bin.extend(uvs.into_iter().flat_map(f32::to_le_bytes));
        let scene = json!({
            "asset": {"version": "2.0"},
            "buffers": [{"byteLength": bin.len()}],
            "bufferViews": [
                {"buffer": 0, "byteOffset": 0, "byteLength": 36},
                {"buffer": 0, "byteOffset": uv_offset, "byteLength": 24}
            ],
            "accessors": [
                {"bufferView": 0, "componentType": 5126, "count": 3, "type": "VEC3"},
                {"bufferView": 1, "componentType": 5126, "count": 3, "type": "VEC2"}
            ],
            "images": [{"uri": "../external_albedo.png"}],
            "textures": [{"source": 0}],
            "materials": [{"pbrMetallicRoughness": {"baseColorTexture": {"index": 0}}}],
            "meshes": [{"primitives": [{"attributes": {"POSITION": 0, "TEXCOORD_0": 1}, "material": 0}]}]
        });
        let glb = build_test_glb(&scene, &bin);
        let (faces, materials, _) = geometry(&glb, "model/gltf-binary").unwrap();
        assert_eq!(faces.len(), 1);
        assert!(materials.coords.is_empty());
    }

    #[test]
    fn loads_embedded_texture_via_ext_texture_webp_without_top_level_source() {
        let points: [f32; 9] = [0., 0., 0., 1., 0., 0., 0., 1., 0.];
        let uvs: [f32; 6] = [0., 0., 1., 0., 0., 1.];
        let mut png_bytes = Vec::new();
        let pixel = image::RgbaImage::from_pixel(2, 2, image::Rgba([20, 120, 220, 255]));
        PngEncoder::new(&mut png_bytes)
            .write_image(pixel.as_raw(), 2, 2, image::ExtendedColorType::Rgba8)
            .unwrap();
        let mut bin: Vec<u8> = points.into_iter().flat_map(f32::to_le_bytes).collect();
        let uv_offset = bin.len();
        bin.extend(uvs.into_iter().flat_map(f32::to_le_bytes));
        let img_offset = bin.len();
        bin.extend_from_slice(&png_bytes);
        let scene = json!({
            "asset": {"version": "2.0"},
            "extensionsUsed": ["EXT_texture_webp"],
            "extensionsRequired": ["EXT_texture_webp"],
            "buffers": [{"byteLength": bin.len()}],
            "bufferViews": [
                {"buffer": 0, "byteOffset": 0, "byteLength": 36},
                {"buffer": 0, "byteOffset": uv_offset, "byteLength": 24},
                {"buffer": 0, "byteOffset": img_offset, "byteLength": png_bytes.len()}
            ],
            "accessors": [
                {"bufferView": 0, "componentType": 5126, "count": 3, "type": "VEC3"},
                {"bufferView": 1, "componentType": 5126, "count": 3, "type": "VEC2"}
            ],
            "images": [{"bufferView": 2, "mimeType": "image/png"}],
            "textures": [{"extensions": {"EXT_texture_webp": {"source": 0}}}],
            "materials": [{"pbrMetallicRoughness": {"baseColorTexture": {"index": 0}}}],
            "meshes": [{"primitives": [{"attributes": {"POSITION": 0, "TEXCOORD_0": 1}, "material": 0}]}]
        });
        let glb = build_test_glb(&scene, &bin);
        let (faces, materials, _) = geometry(&glb, "model/gltf-binary").unwrap();
        assert_eq!(faces.len(), 1);
        assert_eq!(materials.coords.len(), 1);
    }

    #[test]
    fn reports_unsupported_compression_for_draco_only_glb() {
        let scene = json!({
            "asset": {"version": "2.0"},
            "extensionsUsed": ["KHR_draco_mesh_compression"],
            "extensionsRequired": ["KHR_draco_mesh_compression"],
            "buffers": [{"byteLength": 4}],
            "bufferViews": [{"buffer": 0, "byteLength": 4}],
            "accessors": [{"componentType": 5126, "count": 3, "type": "VEC3"}],
            "meshes": [{"primitives": [{
                "attributes": {"POSITION": 0},
                "extensions": {"KHR_draco_mesh_compression": {"bufferView": 0, "attributes": {"POSITION": 0}}}
            }]}]
        });
        let glb = build_test_glb(&scene, &[0, 0, 0, 0]);
        assert_eq!(
            geometry(&glb, "model/gltf-binary").unwrap_err(),
            "native_asset_unsupported_compression"
        );
    }

    #[test]
    fn loads_nul_padded_glb_json_chunk() {
        let points: [f32; 9] = [0., 0., 0., 1., 0., 0., 0., 1., 0.];
        let bin: Vec<u8> = points.into_iter().flat_map(f32::to_le_bytes).collect();
        let scene = json!({
            "asset": {"version": "2.0"},
            "buffers": [{"byteLength": bin.len()}],
            "bufferViews": [{"buffer": 0, "byteLength": bin.len()}],
            "accessors": [{"bufferView": 0, "componentType": 5126, "count": 3, "type": "VEC3"}],
            "meshes": [{"primitives": [{"attributes": {"POSITION": 0}}]}]
        });
        let mut json_bytes = serde_json::to_vec(&scene).unwrap();
        // 刻意用 0x00（NUL）做 4 字节对齐填充，覆盖非标准脚本导出器。
        json_bytes.push(0);
        while json_bytes.len() % 4 != 0 {
            json_bytes.push(0);
        }
        let total_len = 12 + 8 + json_bytes.len() + 8 + bin.len();
        let mut glb = Vec::with_capacity(total_len);
        glb.extend_from_slice(b"glTF");
        glb.extend_from_slice(&2u32.to_le_bytes());
        glb.extend_from_slice(&(total_len as u32).to_le_bytes());
        glb.extend_from_slice(&(json_bytes.len() as u32).to_le_bytes());
        glb.extend_from_slice(b"JSON");
        glb.extend_from_slice(&json_bytes);
        glb.extend_from_slice(&(bin.len() as u32).to_le_bytes());
        glb.extend_from_slice(b"BIN\0");
        glb.extend_from_slice(&bin);

        let (faces, _, _) = geometry(&glb, "model/gltf-binary").unwrap();
        assert_eq!(faces.len(), 1);
    }
}
