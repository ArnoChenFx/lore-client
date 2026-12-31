//! 在宿主阻塞线程中光栅化静态模型。仅保存经过校验的场景，旋转时不重新读取仓库文件。
//! 帧缓冲区与深度缓冲区只属于一次绘制。NSH 画布收到的是透明 PNG，不持有模型脚本或 URL。
use base64::{Engine, engine::general_purpose::STANDARD};
use image::{
    ImageEncoder, RgbaImage,
    codecs::png::{CompressionType, FilterType, PngEncoder},
};
use std::collections::{HashMap, VecDeque};
use std::sync::{
    Arc, Mutex, OnceLock,
    atomic::{AtomicU64, Ordering},
};

pub type Triangle = [f32; 12];

#[derive(Debug, Default)]
pub struct Materials {
    textures: HashMap<usize, RgbaImage>,
    pub coords: HashMap<usize, (usize, [[f32; 2]; 3])>,
}

impl Materials {
    /// 仅使用嵌入式 PNG/JPEG/WebP 等可解码位图，绝不把外部 URI 交给文件或网络加载器。
    /// 直接对 `gltf::json::Image` 执行显式边界检查，确保跳过上游严苛校验时也绝不越界 panic。
    /// 单个模型最多缓存四张缩略图，无法解码的贴图保留几何体自身的基色。
    pub fn load_json_image(
        &mut self,
        key: usize,
        image: &gltf::json::Image,
        root: &gltf::json::Root,
        buffers: &[Vec<u8>],
    ) -> Option<usize> {
        if self.textures.contains_key(&key) {
            return Some(key);
        }
        if self.textures.len() >= 4 {
            return None;
        }
        let inline;
        let bytes = if let Some(view_index) = image.buffer_view {
            let view = root.buffer_views.get(view_index.value())?;
            let buffer = buffers.get(view.buffer.value())?;
            let start = usize::try_from(view.byte_offset.unwrap_or_default().0).ok()?;
            let length = usize::try_from(view.byte_length.0).ok()?;
            buffer.get(start..start.checked_add(length)?)?
        } else if let Some(uri) = image.uri.as_deref() {
            let (kind, data) = uri.split_once(',')?;
            if !kind.starts_with("data:image/")
                || !kind.ends_with(";base64")
                || data.len() > 12 * 1024 * 1024
            {
                return None;
            }
            inline = STANDARD.decode(data.trim()).ok()?;
            &inline
        } else {
            return None;
        };
        if bytes.len() > 9 * 1024 * 1024 {
            return None;
        }
        let mut reader = image::ImageReader::new(std::io::Cursor::new(bytes))
            .with_guessed_format()
            .ok()?;
        let mut limits = image::Limits::default();
        limits.max_image_width = Some(4096);
        limits.max_image_height = Some(4096);
        limits.max_alloc = Some(48 * 1024 * 1024);
        reader.limits(limits);
        let decoded = reader.decode().ok()?;
        let rgb = if decoded.width().max(decoded.height()) > 768 {
            decoded.thumbnail(768, 768)
        } else {
            decoded
        }
        .into_rgba8();
        if rgb.width() == 0 || rgb.height() == 0 {
            return None;
        }
        self.textures.insert(key, rgb);
        Some(key)
    }
}

struct Scene {
    faces: Vec<Triangle>,
    /// 连续数组存储已解码纹理，渲染循环直接下标寻址，消除每三角形两次 HashMap 查找。
    textures: Vec<RgbaImage>,
    /// 与 `faces` 等长平行数组，记录对应面的 `(texture_slot, uv_triplet)`。
    face_textures: Vec<Option<(usize, [[f32; 2]; 3])>>,
}
type Cache = Mutex<VecDeque<(String, Arc<Scene>)>>;
const MAX_CACHED_SCENES: usize = 4;
fn cache() -> &'static Cache {
    static CACHE: OnceLock<Cache> = OnceLock::new();
    CACHE.get_or_init(Default::default)
}

pub fn store(faces: Vec<Triangle>, materials: Materials) -> String {
    static NEXT: AtomicU64 = AtomicU64::new(1);
    let key = NEXT.fetch_add(1, Ordering::Relaxed).to_string();
    let mut texture_slots = HashMap::with_capacity(materials.textures.len());
    let mut textures = Vec::with_capacity(materials.textures.len());
    for (tex_key, img) in materials.textures {
        let slot = textures.len();
        texture_slots.insert(tex_key, slot);
        textures.push(img);
    }
    let mut face_textures = vec![None; faces.len()];
    for (face_idx, (tex_key, uv)) in materials.coords {
        if let (Some(target), Some(&slot)) =
            (face_textures.get_mut(face_idx), texture_slots.get(&tex_key))
        {
            *target = Some((slot, uv));
        }
    }
    let scene = Arc::new(Scene {
        faces,
        textures,
        face_textures,
    });
    let mut models = cache().lock().unwrap_or_else(|e| e.into_inner());
    // 采用 LRU 队列管理模型缓存，活跃渲染中的模型在 `frame()` 命中时会移到队尾，避免被淘汰。
    while models.len() >= MAX_CACHED_SCENES {
        models.pop_front();
    }
    models.push_back((key.clone(), scene));
    key
}

#[derive(Default)]
struct RenderScratch {
    rgba: Vec<u8>,
    depth: Vec<f32>,
    png_buf: Vec<u8>,
}

const MAX_SCRATCH_BUFFERS: usize = 2;

/// 进程级有界光栅化缓冲池（最多 2 份，支持 Before/After 并排并行渲染）。
/// 渲染期间不持锁，避免 `release()` / `clear_scenes()` 在 UI 线程阻塞等待在途帧渲染。
fn scratch_pool() -> &'static Mutex<Vec<RenderScratch>> {
    static POOL: OnceLock<Mutex<Vec<RenderScratch>>> = OnceLock::new();
    POOL.get_or_init(|| Mutex::new(Vec::new()))
}

fn take_scratch() -> RenderScratch {
    scratch_pool()
        .lock()
        .ok()
        .and_then(|mut pool| pool.pop())
        .unwrap_or_default()
}

fn return_scratch(buf: RenderScratch) {
    let has_scenes = cache().lock().is_ok_and(|models| !models.is_empty());
    if !has_scenes {
        return;
    }
    if let Ok(mut pool) = scratch_pool().lock() {
        if pool.len() < MAX_SCRATCH_BUFFERS {
            pool.push(buf);
        }
    }
}

fn shrink_scratch() {
    if let Ok(mut pool) = scratch_pool().lock() {
        pool.clear();
        pool.shrink_to_fit();
    }
}

pub fn release(key: &str) {
    let empty = {
        let mut models = cache().lock().unwrap_or_else(|e| e.into_inner());
        models.retain(|(id, _)| id != key);
        models.is_empty()
    };
    if empty {
        shrink_scratch();
    }
}

/// 切换或关闭仓库时释放已缓存的 3D 模型场景（含解码贴图）与光栅化缓冲，避免切换项目后继续占满内存。
pub fn clear_scenes() {
    if let Ok(mut models) = cache().lock() {
        models.clear();
        models.shrink_to_fit();
    }
    shrink_scratch();
}

#[derive(Clone, Copy)]
struct Point {
    x: f32,
    y: f32,
    inv: f32,
}
fn edge(a: Point, b: Point, x: f32, y: f32) -> f32 {
    (b.x - a.x) * (y - a.y) - (b.y - a.y) * (x - a.x)
}

fn render_into(
    scene: &Scene,
    yaw: f32,
    pitch: f32,
    zoom: f32,
    size: usize,
    wire: bool,
    rgba: &mut Vec<u8>,
    depth: &mut Vec<f32>,
) -> Result<(), String> {
    let pixel_count = size * size;
    rgba.clear();
    rgba.resize(pixel_count * 4, 0);
    depth.clear();
    depth.resize(pixel_count, 0.0);
    let (sy, cy) = yaw.sin_cos();
    let (sx, cx) = pitch.sin_cos();
    let mid = size as f32 / 2.;
    let scale = 2.19 * zoom * size as f32;
    let rotate = |p: &[f32]| {
        let h = p[0] * cy - p[2] * sy;
        let z = p[0] * sy + p[2] * cy;
        [h, p[1] * cx - z * sx, p[1] * sx + z * cx]
    };
    let project = |v: [f32; 3]| {
        let inv = 1. / (3. - v[2]);
        Point {
            x: mid + v[0] * scale * inv,
            y: mid - v[1] * scale * inv,
            inv,
        }
    };
    // 极端重叠面和放大后的巨型三角形同样有开销上限。越界直接中止，不能把半帧当成正常结果。
    let mut budget = 128_000_000usize;
    for (index, t) in scene.faces.iter().enumerate() {
        let [p, q, r] = [rotate(t), rotate(&t[3..]), rotate(&t[6..])];
        let [a, b, c] = [project(p), project(q), project(r)];
        let area = edge(a, b, c.x, c.y);
        if area.abs() < 1e-5 {
            continue;
        }
        let x0 = (a.x.min(b.x).min(c.x).floor() as usize).min(size);
        let x1 = (a.x.max(b.x).max(c.x).ceil() as usize).min(size);
        let y0 = (a.y.min(b.y).min(c.y).floor() as usize).min(size);
        let y1 = (a.y.max(b.y).max(c.y).ceil() as usize).min(size);
        budget = budget
            .checked_sub((x1 - x0) * (y1 - y0))
            .ok_or("native_preview_limit")?;
        let u = q[0] - p[0];
        let v = q[1] - p[1];
        let w = q[2] - p[2];
        let s = r[0] - p[0];
        let h = r[1] - p[1];
        let k = r[2] - p[2];
        let (nx, ny, nz) = (v * k - w * h, w * s - u * k, u * h - v * s);
        let norm = (nx * nx + ny * ny + nz * nz).sqrt().max(f32::EPSILON);
        let light = 0.30 + 0.70 * ((nx * 0.42 + ny * 0.75 + nz * 0.51) / norm).abs();
        let base = if t[9] < 0. {
            [0.55, 0.60, 0.66]
        } else {
            [t[9], t[10], t[11]]
        };
        let rgb = base.map(|c| (255. * (c * light).clamp(0., 1.).powf(1. / 2.2)).round() as u8);
        let texture = scene
            .face_textures
            .get(index)
            .and_then(|entry| *entry)
            .and_then(|(slot, coords)| scene.textures.get(slot).map(|img| (img, coords)));
        let inv_area = 1.0 / area;
        let abs_inv_area = inv_area.abs();
        let margin = |m: Point, n: Point| 0.9 * (m.x - n.x).hypot(m.y - n.y) * abs_inv_area;
        let line = if wire {
            [margin(b, c), margin(c, a), margin(a, b)]
        } else {
            [0.; 3]
        };
        // 预计算重心坐标线性增量，内层逐像素循环零除法。
        let dl_dx = -(c.y - b.y) * inv_area;
        let dl_dy = (c.x - b.x) * inv_area;
        let dm_dx = -(a.y - c.y) * inv_area;
        let dm_dy = (a.x - c.x) * inv_area;
        let start_x = x0 as f32 + 0.5;
        let start_y = y0 as f32 + 0.5;
        let mut row_l = edge(b, c, start_x, start_y) * inv_area;
        let mut row_m = edge(c, a, start_x, start_y) * inv_area;
        // 若该面带贴图，预乘透视校正 UV（uv * inv），每像素仅做一次 `1.0 / z`。
        let tex_prep = texture.map(|(img, uv)| {
            let u0 = a.inv * uv[0][0];
            let v0 = a.inv * uv[0][1];
            let u1 = b.inv * uv[1][0];
            let v1 = b.inv * uv[1][1];
            let u2 = c.inv * uv[2][0];
            let v2 = c.inv * uv[2][1];
            (img, img.width(), img.height(), u0, v0, u1, v1, u2, v2)
        });
        for y in y0..y1 {
            let mut l = row_l;
            let mut m = row_m;
            let row_offset = y * size;
            for x in x0..x1 {
                let n = 1. - l - m;
                if l >= -1e-6 && m >= -1e-6 && n >= -1e-6 {
                    if !wire || l <= line[0] || m <= line[1] || n <= line[2] {
                        // 倒数深度在投影平面上线性插值。每个采样点单独比较，交叠关系与面提交顺序无关。
                        let z = l * a.inv + m * b.inv + n * c.inv;
                        let i = row_offset + x;
                        if z > depth[i] {
                            let mut color = rgb;
                            let mut opaque = true;
                            if let Some((image, img_w, img_h, u0, v0, u1, v1, u2, v2)) = tex_prep {
                                let inv_z = 1.0 / z;
                                let fu = (l * u0 + m * u1 + n * u2) * inv_z;
                                let fv = (l * v0 + m * v1 + n * v2) * inv_z;
                                let tx = ((fu.rem_euclid(1.) * img_w as f32) as u32).min(img_w - 1);
                                let ty = ((fv.rem_euclid(1.) * img_h as f32) as u32).min(img_h - 1);
                                let pixel = image.get_pixel(tx, ty).0;
                                if pixel[3] < 128 {
                                    opaque = false;
                                } else {
                                    color = [
                                        (u16::from(rgb[0]) * u16::from(pixel[0]) / 255) as u8,
                                        (u16::from(rgb[1]) * u16::from(pixel[1]) / 255) as u8,
                                        (u16::from(rgb[2]) * u16::from(pixel[2]) / 255) as u8,
                                    ];
                                }
                            }
                            if opaque {
                                depth[i] = z;
                                rgba[i * 4..i * 4 + 4]
                                    .copy_from_slice(&[color[0], color[1], color[2], 255]);
                            }
                        }
                    }
                }
                l += dl_dx;
                m += dm_dx;
            }
            row_l += dl_dy;
            row_m += dm_dy;
        }
    }
    Ok(())
}

#[cfg(test)]
fn pixels(
    scene: &Scene,
    yaw: f32,
    pitch: f32,
    zoom: f32,
    size: usize,
    wire: bool,
) -> Result<Vec<u8>, String> {
    let mut rgba = Vec::new();
    let mut depth = Vec::new();
    render_into(scene, yaw, pitch, zoom, size, wire, &mut rgba, &mut depth)?;
    Ok(rgba)
}

pub fn frame(
    key: &str,
    yaw: f64,
    pitch: f64,
    zoom: f64,
    side: u32,
    wire: bool,
) -> Result<String, String> {
    let scene = {
        let mut models = cache().lock().unwrap_or_else(|e| e.into_inner());
        let pos = models
            .iter()
            .position(|(k, _)| k == key)
            .ok_or("native_asset_missing")?;
        let entry = models.remove(pos).expect("index exists");
        let scene = Arc::clone(&entry.1);
        models.push_back(entry);
        scene
    };
    if !yaw.is_finite() || !pitch.is_finite() || !(0.15..=8.).contains(&zoom) {
        return Err("native_asset_invalid".into());
    }
    let size = side.clamp(128, 1280);
    let mut buf = take_scratch();
    let result = (|| {
        render_into(
            &scene,
            (yaw % std::f64::consts::TAU) as f32,
            (pitch % std::f64::consts::TAU) as f32,
            zoom as f32,
            size as usize,
            wire,
            &mut buf.rgba,
            &mut buf.depth,
        )?;
        buf.png_buf.clear();
        let target_cap = (size as usize) * (size as usize);
        if buf.png_buf.capacity() < target_cap {
            buf.png_buf.reserve(target_cap);
        }
        PngEncoder::new_with_quality(&mut buf.png_buf, CompressionType::Fast, FilterType::Sub)
            .write_image(&buf.rgba, size, size, image::ExtendedColorType::Rgba8)
            .map_err(|_| "native_asset_invalid")?;
        super::assets::png(&buf.png_buf)
    })();
    return_scratch(buf);
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn resolves_intersections_per_pixel_in_both_draw_orders() {
        let a = [-0.5, -0.4, -0.4, 0.5, -0.4, 0.4, 0., 0.5, 0., 1., 0., 0.];
        let b = [-0.5, -0.4, 0.4, 0.5, -0.4, -0.4, 0., 0.5, 0., 0., 1., 0.];
        for faces in [vec![a, b], vec![b, a]] {
            let face_textures = vec![None; faces.len()];
            let out = pixels(
                &Scene {
                    faces,
                    textures: Vec::new(),
                    face_textures,
                },
                0.,
                0.,
                1.,
                128,
                false,
            )
            .unwrap();
            let left = (78 * 128 + 45) * 4;
            let right = (78 * 128 + 83) * 4;
            assert!(out[left + 1] > out[left]);
            assert!(out[right] > out[right + 1]);
        }
    }
    #[test]
    fn releases_cached_models_and_refuses_invalid_cameras() {
        let id = store(vec![], Materials::default());
        assert!(frame(&id, 0., 0., f64::NAN, 320, false).is_err());
        release(&id);
        assert!(frame(&id, 0., 0., 1., 320, false).is_err());
    }
}
