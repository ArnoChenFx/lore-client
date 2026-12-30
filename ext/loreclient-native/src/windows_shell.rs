//! Windows 任务栏重启属性补齐。
//!
//! 桌面运行时启动时会为进程调用 `SetCurrentProcessExplicitAppUserModelID("com.arnochenfx.loreclient")`，
//! 但默认不会在窗口属性存储上写入 `PKEY_AppUserModel_RelaunchCommand` 等重启元数据。
//! 当用户直接运行便携版 `lore-client.exe`（尚未通过安装程序创建带同一 AppUserModelID 的开始菜单快捷方式）
//! 并从任务栏右键启动、中键/Shift 点击或固定到任务栏时，Windows Explorer 无法将该 AppUserModelID
//! 映射到可执行文件，会弹出“Windows 找不到文件 'com.arnochenfx.loreclient'”错误。
//!
//! 本模块仅在打包后的 Windows 客户端进程内运行（检测到可执行文件同级存在 `nsh/app.json` 且未设置
//! `NSH_APP_DIR`），为当前进程的无父级 `NshWindow` 顶层窗口写入 AppUserModelID、重启命令、
//! 显示名和图标资源，使便携运行与安装运行均可正常固定和重新拉起。

#[cfg(not(target_os = "windows"))]
pub(crate) fn ensure_relaunch_properties() {}

#[cfg(target_os = "windows")]
mod imp {
    use std::collections::HashSet;
    use std::fs;
    use std::mem::ManuallyDrop;
    use std::path::Path;
    use std::sync::Once;
    use std::thread;
    use std::time::Duration;

    use serde::Deserialize;
    use windows::Win32::Foundation::{
        E_OUTOFMEMORY, HWND, LPARAM, PROPERTYKEY, RPC_E_CHANGED_MODE, S_FALSE, S_OK,
    };
    use windows::Win32::System::Com::StructuredStorage::{
        PROPVARIANT, PROPVARIANT_0_0, PROPVARIANT_0_0_0,
    };
    use windows::Win32::System::Com::{
        COINIT_APARTMENTTHREADED, CoInitializeEx, CoTaskMemAlloc, CoUninitialize,
    };
    use windows::Win32::System::Threading::GetCurrentProcessId;
    use windows::Win32::System::Variant::VT_LPWSTR;
    use windows::Win32::UI::Shell::PropertiesSystem::{
        IPropertyStore, SHGetPropertyStoreForWindow,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GW_OWNER, GWL_EXSTYLE, GWL_STYLE, GetClassNameW, GetWindow, GetWindowLongW,
        GetWindowThreadProcessId, IsWindowVisible, WS_CHILD, WS_EX_TOOLWINDOW,
    };
    use windows::core::{BOOL, GUID, PWSTR};

    const TARGET_WINDOW_CLASS: &str = "NshWindow";
    const APP_USER_MODEL_FMTID: GUID = GUID::from_u128(0x9f4c2855_9f79_4b39_a8d0_e1d42de1d5f3);

    const PKEY_APP_USER_MODEL_RELAUNCH_COMMAND: PROPERTYKEY = PROPERTYKEY {
        fmtid: APP_USER_MODEL_FMTID,
        pid: 2,
    };
    const PKEY_APP_USER_MODEL_RELAUNCH_ICON_RESOURCE: PROPERTYKEY = PROPERTYKEY {
        fmtid: APP_USER_MODEL_FMTID,
        pid: 3,
    };
    const PKEY_APP_USER_MODEL_RELAUNCH_DISPLAY_NAME_RESOURCE: PROPERTYKEY = PROPERTYKEY {
        fmtid: APP_USER_MODEL_FMTID,
        pid: 4,
    };
    const PKEY_APP_USER_MODEL_ID: PROPERTYKEY = PROPERTYKEY {
        fmtid: APP_USER_MODEL_FMTID,
        pid: 5,
    };

    #[derive(Deserialize)]
    struct PackagedAppManifest {
        id: Option<String>,
        name: Option<String>,
    }

    #[derive(Clone, Debug, PartialEq, Eq)]
    struct PackagedAppShellMetadata {
        app_id: String,
        display_name: String,
        executable_path: String,
    }

    struct ComApartmentGuard {
        should_uninitialize: bool,
    }

    impl ComApartmentGuard {
        fn enter() -> Option<Self> {
            // SAFETY: 当前线程刚启动，按 STA 方式初始化 COM 以访问 Shell 属性存储。
            let hr = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
            if hr == S_OK || hr == S_FALSE {
                Some(Self {
                    should_uninitialize: true,
                })
            } else if hr == RPC_E_CHANGED_MODE {
                // 线程已处于其他 COM 单元模式时仍可继续调用，但不能错误配对释放。
                Some(Self {
                    should_uninitialize: false,
                })
            } else {
                None
            }
        }
    }

    impl Drop for ComApartmentGuard {
        fn drop(&mut self) {
            if self.should_uninitialize {
                // SAFETY: 仅在与本守卫对应的 `CoInitializeEx` 成功时配对调用。
                unsafe { CoUninitialize() };
            }
        }
    }

    fn strip_windows_verbatim_prefix(path: &Path) -> String {
        let display = path.to_string_lossy();
        if let Some(unc) = display.strip_prefix(r"\\?\UNC\") {
            format!(r"\\{unc}")
        } else {
            display
                .strip_prefix(r"\\?\")
                .unwrap_or(display.as_ref())
                .to_owned()
        }
    }

    fn format_relaunch_command(executable_path: &str) -> String {
        format!("\"{executable_path}\"")
    }

    fn format_relaunch_icon_resource(executable_path: &str) -> String {
        format!("{executable_path},0")
    }

    fn resolve_packaged_app_shell_metadata(
        exe_path: &Path,
        dev_app_dir_set: bool,
    ) -> Option<PackagedAppShellMetadata> {
        // 开发宿主（`NSH_APP_DIR` 已设置）与单元测试进程不写入打包重启属性。
        if dev_app_dir_set {
            return None;
        }
        let manifest_path = exe_path.parent()?.join("nsh").join("app.json");
        let raw = fs::read_to_string(manifest_path).ok()?;
        let manifest: PackagedAppManifest = serde_json::from_str(&raw).ok()?;
        let app_id = manifest.id?.trim().to_owned();
        let display_name = manifest.name?.trim().to_owned();
        if app_id.is_empty() || display_name.is_empty() {
            return None;
        }
        let executable_path = strip_windows_verbatim_prefix(exe_path);
        if executable_path.is_empty() {
            return None;
        }
        Some(PackagedAppShellMetadata {
            app_id,
            display_name,
            executable_path,
        })
    }

    fn init_prop_variant_from_str(value: &str) -> windows::core::Result<PROPVARIANT> {
        let wide: Vec<u16> = value.encode_utf16().chain(std::iter::once(0)).collect();
        let byte_len = wide
            .len()
            .checked_mul(std::mem::size_of::<u16>())
            .ok_or_else(|| windows::core::Error::from(E_OUTOFMEMORY))?;
        // SAFETY: 按 Windows SDK `InitPropVariantFromString` 语义使用 COM 任务堆分配
        // NUL 结尾 UTF-16 缓冲区，交由 `PROPVARIANT::drop`（内部调用 `PropVariantClear`）安全释放。
        let ptr = unsafe { CoTaskMemAlloc(byte_len) } as *mut u16;
        if ptr.is_null() {
            return Err(windows::core::Error::from(E_OUTOFMEMORY));
        }
        // SAFETY: `ptr` 指向 `wide.len()` 个 `u16` 的有效可写内存，与 `wide` 不重叠。
        unsafe { std::ptr::copy_nonoverlapping(wide.as_ptr(), ptr, wide.len()) };

        let mut prop = PROPVARIANT::default();
        prop.Anonymous.Anonymous = ManuallyDrop::new(PROPVARIANT_0_0 {
            vt: VT_LPWSTR,
            wReserved1: 0,
            wReserved2: 0,
            wReserved3: 0,
            Anonymous: PROPVARIANT_0_0_0 {
                pwszVal: PWSTR(ptr),
            },
        });
        Ok(prop)
    }

    fn set_string_property(
        store: &IPropertyStore,
        key: &PROPERTYKEY,
        value: &str,
    ) -> windows::core::Result<()> {
        let prop = init_prop_variant_from_str(value)?;
        // SAFETY: `prop` 持有由 COM 任务堆分配的有效 `VT_LPWSTR`，函数返回时由 `Drop` 释放。
        unsafe { store.SetValue(key, &prop) }
    }

    fn apply_window_relaunch_properties(
        hwnd: HWND,
        metadata: &PackagedAppShellMetadata,
    ) -> windows::core::Result<()> {
        // SAFETY: `hwnd` 为当前进程拥有的有效窗口句柄，且当前线程已进入 COM 单元。
        let store: IPropertyStore = unsafe { SHGetPropertyStoreForWindow(hwnd)? };
        let relaunch_command = format_relaunch_command(&metadata.executable_path);
        let relaunch_icon = format_relaunch_icon_resource(&metadata.executable_path);
        // 微软文档要求 RelaunchCommand 与 RelaunchDisplayNameResource 成对写入，
        // 且窗口必须显式带有 PKEY_AppUserModel_ID 才会生效。
        set_string_property(&store, &PKEY_APP_USER_MODEL_ID, &metadata.app_id)?;
        set_string_property(
            &store,
            &PKEY_APP_USER_MODEL_RELAUNCH_COMMAND,
            &relaunch_command,
        )?;
        set_string_property(
            &store,
            &PKEY_APP_USER_MODEL_RELAUNCH_DISPLAY_NAME_RESOURCE,
            &metadata.display_name,
        )?;
        set_string_property(
            &store,
            &PKEY_APP_USER_MODEL_RELAUNCH_ICON_RESOURCE,
            &relaunch_icon,
        )?;
        // SAFETY: 写入完成后提交窗口属性存储。
        let _ = unsafe { store.Commit() };
        Ok(())
    }

    fn window_class_name(hwnd: HWND) -> Option<String> {
        let mut buffer = [0u16; 128];
        // SAFETY: 传入栈缓冲区与其长度，只读取窗口类名。
        let len = unsafe { GetClassNameW(hwnd, &mut buffer) };
        if len <= 0 {
            return None;
        }
        Some(String::from_utf16_lossy(&buffer[..len as usize]))
    }

    fn is_target_nsh_top_level_window(hwnd: HWND, current_pid: u32) -> bool {
        let mut pid = 0u32;
        // SAFETY: 查询窗口所属进程 ID。
        unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };
        if pid != current_pid {
            return false;
        }
        // 只处理顶层无父级、非子控件且非工具窗的宿主/主窗口。
        // SAFETY: 查询窗口所有者与样式位。
        let has_owner = unsafe { GetWindow(hwnd, GW_OWNER) }
            .map(|owner| !owner.is_invalid())
            .unwrap_or(false);
        if has_owner {
            return false;
        }
        // SAFETY: 读取窗口常规与扩展样式。
        let style = unsafe { GetWindowLongW(hwnd, GWL_STYLE) } as u32;
        let ex_style = unsafe { GetWindowLongW(hwnd, GWL_EXSTYLE) } as u32;
        if (style & WS_CHILD.0) != 0 || (ex_style & WS_EX_TOOLWINDOW.0) != 0 {
            return false;
        }
        window_class_name(hwnd).as_deref() == Some(TARGET_WINDOW_CLASS)
    }

    struct EnumContext {
        pid: u32,
        windows: Vec<(HWND, bool)>,
    }

    unsafe extern "system" fn collect_windows(hwnd: HWND, lparam: LPARAM) -> BOOL {
        // SAFETY: `lparam` 指向 `enumerate_target_windows` 栈上存活的 `EnumContext`。
        let context = unsafe { &mut *(lparam.0 as *mut EnumContext) };
        if is_target_nsh_top_level_window(hwnd, context.pid) {
            // SAFETY: 查询窗口可见性。
            let visible = unsafe { IsWindowVisible(hwnd).as_bool() };
            context.windows.push((hwnd, visible));
        }
        BOOL(1)
    }

    fn enumerate_target_windows(current_pid: u32) -> Vec<(HWND, bool)> {
        let mut context = EnumContext {
            pid: current_pid,
            windows: Vec::new(),
        };
        // SAFETY: 回调函数只同步访问当前栈帧中的 `context`。
        let _ = unsafe {
            EnumWindows(
                Some(collect_windows),
                LPARAM((&mut context as *mut EnumContext) as isize),
            )
        };
        context.windows
    }

    fn stamp_windows_loop(metadata: PackagedAppShellMetadata) {
        let Some(_com) = ComApartmentGuard::enter() else {
            return;
        };
        // SAFETY: 返回当前进程 ID。
        let current_pid = unsafe { GetCurrentProcessId() };
        let mut stamped: HashSet<isize> = HashSet::new();
        let mut visible_stamped_ticks = 0u32;

        // 在启动初期高频轮询，确保宿主隐藏窗口与 `<Window id="main">` 可见窗口一经创建即写入属性，
        // 写入可见主窗口后再额外复检一次即可退出，不长期驻留后台线程。
        for attempt in 0..230 {
            let candidates = enumerate_target_windows(current_pid);
            let mut has_visible_stamped = false;
            for (hwnd, visible) in candidates {
                let raw = hwnd.0 as isize;
                if stamped.contains(&raw) {
                    if visible {
                        has_visible_stamped = true;
                    }
                    continue;
                }
                if apply_window_relaunch_properties(hwnd, &metadata).is_ok() {
                    stamped.insert(raw);
                    if visible {
                        has_visible_stamped = true;
                    }
                }
            }
            if has_visible_stamped {
                visible_stamped_ticks += 1;
                if visible_stamped_ticks >= 2 {
                    break;
                }
            }
            let sleep_ms = if attempt < 100 { 20 } else { 100 };
            thread::sleep(Duration::from_millis(sleep_ms));
        }
    }

    /// 仅在打包后的 Windows 客户端启动时触发一次，补齐窗口任务栏重启元数据。
    pub(crate) fn ensure_relaunch_properties() {
        static STARTED: Once = Once::new();
        STARTED.call_once(|| {
            let Ok(exe_path) = std::env::current_exe() else {
                return;
            };
            let dev_app_dir_set = std::env::var_os("NSH_APP_DIR").is_some();
            let Some(metadata) = resolve_packaged_app_shell_metadata(&exe_path, dev_app_dir_set)
            else {
                return;
            };
            let _ = thread::Builder::new()
                .name("lore-win-shell".to_owned())
                .spawn(move || stamp_windows_loop(metadata));
        });
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use std::path::PathBuf;
        use std::sync::mpsc;
        use std::time::{SystemTime, UNIX_EPOCH};
        use windows::Win32::System::Com::StructuredStorage::PropVariantToString;
        use windows::Win32::UI::WindowsAndMessaging::{
            CreateWindowExW, DestroyWindow, WINDOW_EX_STYLE, WS_OVERLAPPEDWINDOW,
        };
        use windows::core::w;

        fn temp_dir(label: &str) -> PathBuf {
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos();
            let dir = std::env::temp_dir().join(format!(
                "lore-client-win-shell-{label}-{}-{nanos}",
                std::process::id()
            ));
            fs::create_dir_all(&dir).expect("create temp directory");
            dir
        }

        fn read_string_property(
            store: &IPropertyStore,
            key: &PROPERTYKEY,
        ) -> windows::core::Result<String> {
            // SAFETY: 读取刚写入的属性，`PROPVARIANT::drop` 在函数返回时自动释放。
            let prop = unsafe { store.GetValue(key)? };
            let mut buffer = [0u16; 1024];
            unsafe { PropVariantToString(&prop, &mut buffer)? };
            let len = buffer
                .iter()
                .position(|unit| *unit == 0)
                .unwrap_or(buffer.len());
            Ok(String::from_utf16_lossy(&buffer[..len]))
        }

        fn clear_window_relaunch_properties(hwnd: HWND) {
            // SAFETY: 清理测试窗口属性，避免系统属性存储残留。
            let Ok(store) = (unsafe { SHGetPropertyStoreForWindow::<IPropertyStore>(hwnd) }) else {
                return;
            };
            let empty = PROPVARIANT::default();
            for key in [
                &PKEY_APP_USER_MODEL_RELAUNCH_COMMAND,
                &PKEY_APP_USER_MODEL_RELAUNCH_DISPLAY_NAME_RESOURCE,
                &PKEY_APP_USER_MODEL_RELAUNCH_ICON_RESOURCE,
                &PKEY_APP_USER_MODEL_ID,
            ] {
                let _ = unsafe { store.SetValue(key, &empty) };
            }
            let _ = unsafe { store.Commit() };
        }

        #[test]
        fn resolves_packaged_manifest_and_strips_verbatim_prefix() {
            let dir = temp_dir("manifest");
            fs::create_dir_all(dir.join("nsh")).expect("create nsh dir");
            fs::write(
                dir.join("nsh").join("app.json"),
                r#"{"name":"Lore Client","id":"com.arnochenfx.loreclient","version":"0.2.24"}"#,
            )
            .expect("write app.json");
            let exe = dir.join("lore-client.exe");

            let resolved = resolve_packaged_app_shell_metadata(&exe, false)
                .expect("packaged manifest should resolve");
            assert_eq!(resolved.app_id, "com.arnochenfx.loreclient");
            assert_eq!(resolved.display_name, "Lore Client");
            assert!(!resolved.executable_path.starts_with(r"\\?\"));
            assert_eq!(
                format_relaunch_command(&resolved.executable_path),
                format!("\"{}\"", resolved.executable_path)
            );
            assert_eq!(
                format_relaunch_icon_resource(&resolved.executable_path),
                format!("{},0", resolved.executable_path)
            );

            // 开发模式下（NSH_APP_DIR 已设置）必须跳过。
            assert!(resolve_packaged_app_shell_metadata(&exe, true).is_none());

            let _ = fs::remove_dir_all(&dir);
        }

        #[test]
        fn strips_windows_verbatim_and_unc_prefixes() {
            assert_eq!(
                strip_windows_verbatim_prefix(Path::new(r"\\?\E:\Lore Client\lore-client.exe")),
                r"E:\Lore Client\lore-client.exe"
            );
            assert_eq!(
                strip_windows_verbatim_prefix(Path::new(
                    r"\\?\UNC\fileserver\apps\Lore Client\lore-client.exe"
                )),
                r"\\fileserver\apps\Lore Client\lore-client.exe"
            );
        }

        #[test]
        fn applies_app_user_model_relaunch_properties_cross_thread() {
            let metadata = PackagedAppShellMetadata {
                app_id: "com.arnochenfx.loreclient".to_owned(),
                display_name: "Lore Client".to_owned(),
                executable_path: r"E:\Lore Client\lore-client.exe".to_owned(),
            };

            let (tx, rx) = mpsc::channel::<isize>();
            let (done_tx, done_rx) = mpsc::channel::<()>();

            // 在独立窗口线程创建隐藏顶层窗口，验证后台线程也能安全写入并读回四个 Shell 属性。
            let owner_thread = thread::spawn(move || {
                let _com = ComApartmentGuard::enter().expect("enter COM on owner thread");
                // SAFETY: 使用系统内置 STATIC 类创建隐藏顶层测试窗口，测试结束后立即销毁。
                let hwnd = unsafe {
                    CreateWindowExW(
                        WINDOW_EX_STYLE(0),
                        w!("STATIC"),
                        w!("Lore Client Test"),
                        WS_OVERLAPPEDWINDOW,
                        0,
                        0,
                        100,
                        100,
                        None,
                        None,
                        None,
                        None,
                    )
                }
                .expect("create hidden test window");

                tx.send(hwnd.0 as isize).expect("send hwnd");
                let _ = done_rx.recv();

                clear_window_relaunch_properties(hwnd);
                // SAFETY: 销毁当前线程创建的测试窗口。
                let _ = unsafe { DestroyWindow(hwnd) };
            });

            let raw_hwnd = rx.recv().expect("receive hwnd");

            let worker_meta = metadata.clone();
            let result = thread::spawn(
                move || -> windows::core::Result<(String, String, String, String)> {
                    let hwnd = HWND(raw_hwnd as *mut core::ffi::c_void);
                    let _com = ComApartmentGuard::enter().expect("enter COM on worker thread");
                    apply_window_relaunch_properties(hwnd, &worker_meta)?;
                    // SAFETY: 读取刚写入当前进程窗口的属性存储。
                    let store: IPropertyStore = unsafe { SHGetPropertyStoreForWindow(hwnd)? };
                    Ok((
                        read_string_property(&store, &PKEY_APP_USER_MODEL_ID)?,
                        read_string_property(&store, &PKEY_APP_USER_MODEL_RELAUNCH_COMMAND)?,
                        read_string_property(
                            &store,
                            &PKEY_APP_USER_MODEL_RELAUNCH_DISPLAY_NAME_RESOURCE,
                        )?,
                        read_string_property(&store, &PKEY_APP_USER_MODEL_RELAUNCH_ICON_RESOURCE)?,
                    ))
                },
            )
            .join()
            .expect("worker thread should not panic");

            let _ = done_tx.send(());
            owner_thread
                .join()
                .expect("owner thread should exit cleanly");

            let (app_id, cmd, display_name, icon) =
                result.expect("relaunch properties should apply and read back");
            assert_eq!(app_id, "com.arnochenfx.loreclient");
            assert_eq!(cmd, r#""E:\Lore Client\lore-client.exe""#);
            assert_eq!(display_name, "Lore Client");
            assert_eq!(icon, r"E:\Lore Client\lore-client.exe,0");
        }
    }
}

#[cfg(target_os = "windows")]
pub(crate) use imp::ensure_relaunch_properties;
