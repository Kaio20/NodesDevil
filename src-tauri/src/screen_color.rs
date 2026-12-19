use tauri::WebviewWindow;

#[tauri::command]
pub async fn pick_screen_color(window: WebviewWindow) -> Result<Option<String>, String> {
    if window.label() != "main" {
        return Err("The screen picker is only available in the main window.".into());
    }

    #[cfg(any(windows, target_os = "macos"))]
    {
        use tauri::async_runtime::Mutex;

        static PICKING: Mutex<()> = Mutex::const_new(());
        let _active = PICKING
            .try_lock()
            .map_err(|_| "The screen picker is already open.")?;

        #[cfg(windows)]
        return tauri::async_runtime::spawn_blocking(windows::pick)
            .await
            .map_err(|error| error.to_string())?;

        #[cfg(target_os = "macos")]
        return pick_with_appkit(window).await;
    }

    #[cfg(not(any(windows, target_os = "macos")))]
    Err("Screen color picking is unavailable on this platform.".into())
}

#[cfg(target_os = "macos")]
async fn pick_with_appkit(window: WebviewWindow) -> Result<Option<String>, String> {
    use block2::RcBlock;
    use objc2_app_kit::{NSColor, NSColorSampler, NSColorSpace};

    let (sender, mut receiver) = tauri::async_runtime::channel(1);
    window
        .run_on_main_thread(move || {
            let sampler = NSColorSampler::new();
            let handler = RcBlock::new(move |color: *mut NSColor| {
                let result = match unsafe { color.as_ref() } {
                    None => Ok(None),
                    Some(color) => color
                        .colorUsingColorSpace(&NSColorSpace::sRGBColorSpace())
                        .map(|rgb| {
                            let byte =
                                |component: f64| (component.clamp(0.0, 1.0) * 255.0).round() as u8;
                            Some(format!(
                                "#{:02x}{:02x}{:02x}",
                                byte(rgb.redComponent()),
                                byte(rgb.greenComponent()),
                                byte(rgb.blueComponent()),
                            ))
                        })
                        .ok_or_else(|| "Could not convert the sampled color to sRGB.".into()),
                };
                let _ = sender.try_send(result);
            });
            // AppKit retains the sampler and handler until selection or cancellation.
            unsafe { sampler.showSamplerWithSelectionHandler(&handler) };
        })
        .map_err(|error| error.to_string())?;
    receiver
        .recv()
        .await
        .ok_or_else(|| "The screen picker closed unexpectedly.".to_string())?
}

#[cfg(windows)]
mod windows {
    use std::{
        cell::Cell,
        ptr::null_mut,
        thread,
        time::{Duration, Instant},
    };
    use windows_sys::Win32::{
        Foundation::{LPARAM, LRESULT, POINT, WPARAM},
        Graphics::Gdi::{GetDC, GetPixel, ReleaseDC},
        System::LibraryLoader::GetModuleHandleW,
        UI::{
            Input::KeyboardAndMouse::{GetAsyncKeyState, VK_ESCAPE},
            WindowsAndMessaging::{
                CallNextHookEx, PeekMessageW, SetWindowsHookExW, UnhookWindowsHookEx, HHOOK, MSG,
                MSLLHOOKSTRUCT, PM_REMOVE, WH_MOUSE_LL, WM_LBUTTONDOWN, WM_LBUTTONUP,
            },
        },
    };

    #[derive(Clone, Copy)]
    enum Selection {
        Waiting,
        Pressed,
        Selected(POINT),
    }

    thread_local! {
        static SELECTION: Cell<Selection> = const { Cell::new(Selection::Waiting) };
    }

    struct MouseHook(HHOOK);

    impl Drop for MouseHook {
        fn drop(&mut self) {
            unsafe { UnhookWindowsHookEx(self.0) };
        }
    }

    unsafe extern "system" fn mouse_event(code: i32, message: WPARAM, data: LPARAM) -> LRESULT {
        if code >= 0 {
            match (message as u32, SELECTION.get()) {
                (WM_LBUTTONDOWN, Selection::Waiting | Selection::Pressed) => {
                    SELECTION.set(Selection::Pressed);
                    return 1;
                }
                (WM_LBUTTONUP, Selection::Pressed) => {
                    let event = unsafe { &*(data as *const MSLLHOOKSTRUCT) };
                    SELECTION.set(Selection::Selected(event.pt));
                    return 1;
                }
                _ => {}
            }
        }
        unsafe { CallNextHookEx(null_mut(), code, message, data) }
    }

    pub fn pick() -> Result<Option<String>, String> {
        SELECTION.set(Selection::Waiting);
        let hook = unsafe {
            SetWindowsHookExW(
                WH_MOUSE_LL,
                Some(mouse_event),
                GetModuleHandleW(null_mut()),
                0,
            )
        };
        if hook.is_null() {
            return Err("Could not start the screen picker.".into());
        }
        let _hook = MouseHook(hook);
        let deadline = Instant::now() + Duration::from_secs(30);
        let mut message = MSG::default();
        loop {
            // Windows dispatches low-level mouse callbacks on the thread that installed the hook.
            unsafe { PeekMessageW(&mut message, null_mut(), 0, 0, PM_REMOVE) };
            if let Selection::Selected(point) = SELECTION.get() {
                return sample(point).map(Some);
            }
            if unsafe { GetAsyncKeyState(i32::from(VK_ESCAPE)) } < 0 || Instant::now() >= deadline {
                return Ok(None);
            }
            thread::sleep(Duration::from_millis(8));
        }
    }

    fn sample(point: POINT) -> Result<String, String> {
        let screen = unsafe { GetDC(null_mut()) };
        if screen.is_null() {
            return Err("Could not open the screen for color sampling.".into());
        }
        let pixel = unsafe { GetPixel(screen, point.x, point.y) };
        unsafe { ReleaseDC(null_mut(), screen) };
        if pixel == u32::MAX {
            return Err("Could not read the selected pixel.".into());
        }
        let [red, green, blue, _] = pixel.to_le_bytes();
        Ok(format!("#{red:02x}{green:02x}{blue:02x}"))
    }
}
