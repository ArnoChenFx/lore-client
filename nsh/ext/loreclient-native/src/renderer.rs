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
    /// 仅使用嵌入式 PNG/JPEG 等可解码位图，绝不把 URI 交给文件或网络加载器。
    /// 单个模型最多缓存四张缩略图，无法解码的贴图保留几何体自身的基色。
    pub fn load(&mut self, source: gltf::Image<'_>, buffers: &[Vec<u8>]) -> Option<usize> {
        let key = source.index();
        if self.textures.contains_key(&key) {
            return Some(key);
        }
        if self.textures.len() >= 4 {
            return None;
        }
        let inline;
        let bytes = match source.source() {
            gltf::image::Source::View { view, .. } => {
                let start = view.offset();
                buffers
                    .get(view.buffer().index())?
                    .get(start..start.checked_add(view.length())?)?
            }
            gltf::image::Source::Uri { uri, .. } => {
                let (kind, data) = uri.split_once(',')?;
                if !kind.starts_with("data:image/")
                    || !kind.ends_with(";base64")
                    || data.len() > 12 * 1024 * 1024
                {
                    return None;
                }
                inline = STANDARD.decode(data).ok()?;
                &inline
            }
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
        let image = reader.decode().ok()?;
        let rgb = if image.width().max(image.height()) > 768 {
            image.thumbnail(768, 768)
        } else {
            image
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
    materials: Materials,
}
type Cache = Mutex<VecDeque<(String, Arc<Scene>)>>;
fn cache() -> &'static Cache {
    static CACHE: OnceLock<Cache> = OnceLock::new();
    CACHE.get_or_init(Default::default)
}

pub fn store(faces: Vec<Triangle>, materials: Materials) -> String {
    static NEXT: AtomicU64 = AtomicU64::new(1);
    let key = NEXT.fetch_add(1, Ordering::Relaxed).to_string();
    let mut models = cache().lock().unwrap_or_else(|e| e.into_inner());
    // 左右比较各持有一个句柄。快速切换时可能有旧请求刚结束，还没有挂载对应的视图。
    if models.len() >= 4 {
        models.pop_front();
    }
    models.push_back((key.clone(), Arc::new(Scene { faces, materials })));
    key
}

pub fn release(key: &str) {
    cache()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .retain(|(id, _)| id != key)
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

fn pixels(
    scene: &Scene,
    yaw: f32,
    pitch: f32,
    zoom: f32,
    size: usize,
    wire: bool,
) -> Result<Vec<u8>, String> {
    let mut rgba = vec![0; size * size * 4];
    let mut depth = vec![0f32; size * size];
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
            .materials
            .coords
            .get(&index)
            .and_then(|(key, coords)| scene.materials.textures.get(key).map(|img| (img, coords)));
        let margin = |m: Point, n: Point| 0.9 * (m.x - n.x).hypot(m.y - n.y) / area.abs();
        let line = if wire {
            [margin(b, c), margin(c, a), margin(a, b)]
        } else {
            [0.; 3]
        };
        for y in y0..y1 {
            for x in x0..x1 {
                let px = x as f32 + 0.5;
                let py = y as f32 + 0.5;
                let l = edge(b, c, px, py) / area;
                let m = edge(c, a, px, py) / area;
                let n = 1. - l - m;
                if l < -1e-6 || m < -1e-6 || n < -1e-6 {
                    continue;
                }
                if wire && l > line[0] && m > line[1] && n > line[2] {
                    continue;
                }
                // 倒数深度在投影平面上线性插值。每个采样点单独比较，交叠关系与面提交顺序无关。
                let z = l * a.inv + m * b.inv + n * c.inv;
                let i = y * size + x;
                if z <= depth[i] {
                    continue;
                }
                let mut color = rgb;
                if let Some((image, uv)) = texture {
                    let coord = |j: usize, dim: u32| {
                        let f =
                            (l * a.inv * uv[0][j] + m * b.inv * uv[1][j] + n * c.inv * uv[2][j])
                                / z;
                        ((f.rem_euclid(1.) * dim as f32) as u32).min(dim - 1)
                    };
                    let pixel = image
                        .get_pixel(coord(0, image.width()), coord(1, image.height()))
                        .0;
                    if pixel[3] < 128 {
                        continue;
                    }
                    for j in 0..3 {
                        color[j] = (u16::from(rgb[j]) * u16::from(pixel[j]) / 255) as u8
                    }
                }
                depth[i] = z;
                rgba[i * 4..i * 4 + 4].copy_from_slice(&[color[0], color[1], color[2], 255]);
            }
        }
    }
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
    let scene = cache()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .iter()
        .find(|(k, _)| k == key)
        .map(|(_, v)| v.clone())
        .ok_or("native_asset_missing")?;
    if !yaw.is_finite() || !pitch.is_finite() || !(0.15..=8.).contains(&zoom) {
        return Err("native_asset_invalid".into());
    }
    let size = side.clamp(128, 1280);
    let pixels = pixels(
        &scene,
        (yaw % std::f64::consts::TAU) as f32,
        (pitch % std::f64::consts::TAU) as f32,
        zoom as f32,
        size as usize,
        wire,
    )?;
    let mut data = vec![];
    PngEncoder::new_with_quality(&mut data, CompressionType::Fast, FilterType::Sub)
        .write_image(&pixels, size, size, image::ExtendedColorType::Rgba8)
        .map_err(|_| "native_asset_invalid")?;
    super::assets::png(&data)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn resolves_intersections_per_pixel_in_both_draw_orders() {
        let a = [-0.5, -0.4, -0.4, 0.5, -0.4, 0.4, 0., 0.5, 0., 1., 0., 0.];
        let b = [-0.5, -0.4, 0.4, 0.5, -0.4, -0.4, 0., 0.5, 0., 0., 1., 0.];
        for faces in [vec![a, b], vec![b, a]] {
            let out = pixels(
                &Scene {
                    faces,
                    materials: Materials::default(),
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
