//! 文件访问由共享适配器完成。原生预览只接收已经过范围、大小、路径及格式检查的对象。
//! PDF 只画当前页；模型只输出有界场景的渲染结果，绝不把外部材质地址交给网络或文件系统。
use base64::{Engine, engine::general_purpose::STANDARD};
use image::{
    ImageEncoder,
    codecs::png::{CompressionType, FilterType, PngEncoder},
};
use serde_json::{Value, json};
use std::collections::VecDeque;
use std::io::Cursor;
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

/// 进程级有界 PDF 文档 LRU 缓存（4 槽），翻页时直接复用已解析文档，避免每次翻页重复解析整份 PDF。
type PdfCache = Mutex<VecDeque<(u64, Arc<hayro::hayro_syntax::Pdf>)>>;
const MAX_CACHED_PDFS: usize = 4;

fn pdf_cache() -> &'static PdfCache {
    static CACHE: OnceLock<PdfCache> = OnceLock::new();
    CACHE.get_or_init(Default::default)
}

fn fnv1a_bytes_key(bytes: &[u8]) -> u64 {
    let mut hash = 0xcbf29ce484222325u64;
    for &b in &(bytes.len() as u64).to_le_bytes() {
        hash ^= u64::from(b);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    // 对头部、中部、尾部采样结合总长度做快速指纹（避免为每页翻页计算全量 SHA-256）。
    let len = bytes.len();
    let slices: [&[u8]; 3] = [
        &bytes[..len.min(4096)],
        &bytes[len / 2..(len / 2 + 4096).min(len)],
        &bytes[len.saturating_sub(4096)..],
    ];
    for slice in slices {
        for &b in slice {
            hash ^= u64::from(b);
            hash = hash.wrapping_mul(0x100000001b3);
        }
    }
    hash
}

fn draw_page(bytes: Vec<u8>, page_index: u32) -> Result<(String, usize), String> {
    let cache_key = fnv1a_bytes_key(&bytes);
    let doc = {
        let mut cache = pdf_cache().lock().unwrap_or_else(|e| e.into_inner());
        if let Some(pos) = cache.iter().position(|(k, _)| *k == cache_key) {
            let entry = cache.remove(pos).expect("index exists");
            let doc = Arc::clone(&entry.1);
            cache.push_back(entry);
            Some(doc)
        } else {
            None
        }
    };
    let doc = match doc {
        Some(existing) => existing,
        None => {
            let encrypted_hint = looks_encrypted_pdf(&bytes);
            let parsed = Arc::new(hayro::hayro_syntax::Pdf::new(bytes).map_err(|_| {
                if encrypted_hint {
                    "pdf_password_protected"
                } else {
                    "native_asset_invalid"
                }
            })?);
            let mut cache = pdf_cache().lock().unwrap_or_else(|e| e.into_inner());
            while cache.len() >= MAX_CACHED_PDFS {
                cache.pop_front();
            }
            cache.push_back((cache_key, Arc::clone(&parsed)));
            parsed
        }
    };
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
    let raw = image.into_png().map_err(|_| "native_asset_invalid")?;
    Ok((png(&raw)?, pages.len()))
}

use crate::renderer::{Materials, Triangle};
const MAX_FACES: usize = 32_000;

/// 三个顶点后跟线性基色，负值代表没有指定材质。只把有限数值交给光栅化器。
fn triangle(
    faces: &mut Vec<Triangle>,
    points: [[f32; 3]; 3],
    color: [f32; 3],
) -> Result<(), String> {
    let [a, b, c] = points;
    let t = [
        a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2], color[0], color[1], color[2],
    ];
    if !t.iter().all(|v| v.is_finite()) {
        return Err("native_asset_invalid".into());
    }
    faces.push(t);
    Ok(())
}

type Matrix = [[f32; 4]; 4];
fn compose(parent: Matrix, local: Matrix) -> Matrix {
    // glTF 采用列主序。局部矩阵必须先于父变换作用于每个顶点。
    std::array::from_fn(|col| {
        std::array::from_fn(|row| (0..4).map(|i| parent[i][row] * local[col][i]).sum())
    })
}

fn geometry(bytes: &[u8], mime: &str) -> Result<(Vec<Triangle>, Materials, bool), String> {
    let mut faces = vec![];
    let mut materials = Materials::default();
    let mut truncated = false;
    if mime.contains("gltf") {
        let gltf::Gltf { document, mut blob } =
            gltf::Gltf::from_slice(bytes).map_err(|_| "native_asset_invalid")?;
        // 只允许 GLB 的 BIN 或 glTF 本身嵌入的 data。外部图像也不得触发请求。
        let bin_count = document
            .buffers()
            .filter(|b| matches!(b.source(), gltf::buffer::Source::Bin))
            .count();
        let mut buffers = vec![];
        let mut total = 0usize;
        for buffer in document.buffers() {
            let data = match buffer.source() {
                gltf::buffer::Source::Bin => {
                    if bin_count == 1 {
                        blob.take().ok_or("native_asset_invalid")?
                    } else {
                        blob.as_ref().ok_or("native_asset_invalid")?.clone()
                    }
                }
                gltf::buffer::Source::Uri(uri) => {
                    let (prefix, body) = uri.split_once(',').ok_or("native_asset_external")?;
                    if !prefix.starts_with("data:") || !prefix.ends_with(";base64") {
                        return Err("native_asset_external".into());
                    }
                    STANDARD.decode(body).map_err(|_| "native_asset_invalid")?
                }
            };
            total = total.saturating_add(data.len());
            if total > 32 * 1024 * 1024 || data.len() < buffer.length() {
                return Err("native_preview_limit".into());
            }
            buffers.push(data);
        }
        for image in document.images() {
            if let gltf::image::Source::Uri { uri, .. } = image.source() {
                if !uri.starts_with("data:") {
                    return Err("native_asset_external".into());
                }
            }
        }
        let identity = [
            [1., 0., 0., 0.],
            [0., 1., 0., 0.],
            [0., 0., 1., 0.],
            [0., 0., 0., 1.],
        ];
        let roots = document
            .default_scene()
            .or_else(|| document.scenes().next())
            .ok_or("native_asset_invalid")?;
        let mut work: Vec<_> = roots.nodes().map(|n| (n, identity)).collect();
        let mut visited = std::collections::HashSet::new();
        let mut vertex_budget = 2_000_000usize;
        'nodes: while let Some((node, parent)) = work.pop() {
            if !visited.insert(node.index()) || visited.len() > 100_000 {
                return Err("native_asset_invalid".into());
            }
            let world = compose(parent, node.transform().matrix());
            work.extend(node.children().map(|child| (child, world)));
            let Some(mesh) = node.mesh() else { continue };
            for primitive in mesh.primitives() {
                let mode = primitive.mode();
                use gltf::mesh::Mode;
                if !matches!(
                    mode,
                    Mode::Triangles | Mode::TriangleStrip | Mode::TriangleFan
                ) {
                    continue;
                }
                let reader =
                    primitive.reader(|buffer| buffers.get(buffer.index()).map(Vec::as_slice));
                let positions = reader.read_positions().ok_or("native_asset_invalid")?;
                vertex_budget = vertex_budget
                    .checked_sub(positions.len())
                    .ok_or("native_preview_limit")?;
                let points: Vec<_> = positions.collect();
                let indices = match reader.read_indices() {
                    Some(items) => items.into_u32().take(MAX_FACES * 3 + 3).collect::<Vec<_>>(),
                    None => (0..points.len().min(MAX_FACES * 3 + 3) as u32).collect(),
                };
                let color = primitive
                    .material()
                    .pbr_metallic_roughness()
                    .base_color_factor();
                // 对可见材质只解码内嵌的基色贴图，不解析文件路径或外部 URL。
                let tex = primitive
                    .material()
                    .pbr_metallic_roughness()
                    .base_color_texture()
                    .and_then(|info| {
                        let coords = reader.read_tex_coords(info.tex_coord())?.into_f32();
                        if coords.len() != points.len() {
                            return None;
                        }
                        let key = materials.load(info.texture().source(), &buffers)?;
                        Some((key, coords.collect::<Vec<_>>()))
                    });
                let point = |n: usize| -> Result<[f32; 3], String> {
                    let p = points
                        .get(indices[n] as usize)
                        .ok_or("native_asset_invalid")?;
                    Ok(std::array::from_fn(|i| {
                        world[0][i] * p[0] + world[1][i] * p[1] + world[2][i] * p[2] + world[3][i]
                    }))
                };
                let step = if mode == Mode::Triangles { 3 } else { 1 };
                for n in (2..indices.len()).step_by(step) {
                    if faces.len() >= MAX_FACES {
                        truncated = true;
                        break 'nodes;
                    }
                    let (a, b) = match mode {
                        Mode::TriangleFan => (0, n - 1),
                        Mode::TriangleStrip if n % 2 == 1 => (n - 1, n - 2),
                        _ => (n - 2, n - 1),
                    };
                    if let Some((key, coords)) = &tex {
                        let uv = |i: usize| {
                            coords
                                .get(indices[i] as usize)
                                .copied()
                                .ok_or("native_asset_invalid")
                        };
                        let triplet = [uv(a)?, uv(b)?, uv(n)?];
                        if triplet.iter().flatten().all(|v| v.is_finite()) {
                            materials.coords.insert(faces.len(), (*key, triplet));
                        }
                    }
                    triangle(
                        &mut faces,
                        [point(a)?, point(b)?, point(n)?],
                        [color[0], color[1], color[2]],
                    )?;
                }
            }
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
                    )?;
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

pub async fn preview(
    root: String,
    path: String,
    revision: Option<String>,
    metadata_only: bool,
    limit: f64,
    page: u32,
) -> Result<String, String> {
    let result = lore_core::reader::asset(root, path, revision, metadata_only, limit).await;
    let file = match result {
        Ok(value) => value,
        Err(e) => return Ok(json!({"Err":{"code":e.code}}).to_string()),
    };
    // 所有解码及 JSON 序列化在阻塞池中完成。空正文与拒绝预览保留原始大小。
    nsh_core::prelude::blocking(move||{
        let mut response=json!({"size":file.size,"kind":file.kind,"mime":file.mime_type,"state":file.content_state,"details":file.structured_preview});
        let decode=||->Result<Value,String>{
            if response["state"]=="available"&&!file.data.is_empty(){
                match file.kind{
                    "audio" if file.data.len()<=64*1024*1024=>{
                        response["audio"]=json!(encode_data_url(file.mime_type, &file.data));
                    }
                    "audio"=>response["state"]=json!("tooLarge"),
                    "font"=>response["image"]=json!(font_sample(&file.data)?),
                    "texture"=>response["image"]=json!(texture(&file.data)),
                    "pdf"=>{let(src,pages)=draw_page(file.data,page)?;response["image"]=json!(src);response["pages"]=json!(pages);}
                    "model"=>{
                        let (faces,materials,truncated)=geometry(&file.data,file.mime_type)?;
                        response["model"]=json!(crate::renderer::store(faces,materials));
                        response["truncated"]=json!(truncated);
                    }
                    "csv"=>{
                        let text=std::str::from_utf8(&file.data).map_err(|_|"native_asset_invalid")?;
                        let clipped = text
                            .char_indices()
                            .nth(256 * 1024)
                            .map(|(i, _)| &text[..i])
                            .unwrap_or(text);
                        response["csv"]=json!(clipped);
                    }
                    _ if file.mime_type.starts_with("image/")=>{response["image"]=json!(raster(&file.data,file.mime_type)?);}
                    _=>{}
                }
            }
            Ok(response)
        };
        match decode(){Ok(data)=>json!({"Ok":data}).to_string(),Err(code)=>json!({"Err":{"code":code}}).to_string()}
    }).await.map_err(|_|"native_asset_invalid".to_owned())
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
}
