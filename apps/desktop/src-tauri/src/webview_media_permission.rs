//! WebView 媒体权限（麦克风）的宿主侧自动放行。
//!
//! 背景：桌面端复用 Web 输入端。浏览器里「点地址栏站点图标改权限」的指引
//! 在 Tauri WebView 里没有对应物（根本没有地址栏）；而且各平台 WebView
//! 默认行为并不一致——WebKitGTK 默认拒绝一切媒体请求（`getUserMedia` 恒
//! `NotAllowedError`），WebView2 会弹自己的授权框。要让桌面端语音输入
//! 「点一下就能用」，只能在宿主层接管 permission request，并对**应用自身
//! 来源**自动放行。
//!
//! 安全边界：
//! - 只给主窗口（应用自己的前端）注册；内置浏览器等外部页面创建的 webview
//!   不注册，保持默认拒绝/提示；
//! - 请求来源还必须通过 [`is_trusted_app_origin`]（`tauri://` /
//!   `tauri.localhost`，开发构建额外允许本机 dev server）；
//! - 只放行麦克风（音频采集），摄像头与屏幕采集保持默认行为。
//!
//! 平台差异：
//! - Linux（WebKitGTK）：wry 0.55 未连接 `permission-request` 信号，默认直接
//!   拒绝；这里连接该信号并对 `UserMediaPermissionRequest` 调 `allow()`。
//! - Windows（WebView2）：`PermissionRequested` 默认弹授权框；这里对麦克风
//!   调 `SetState(ALLOW)`，其余权限类型不接管（保持 WebView2 默认）。
//! - macOS（WKWebView）：wry 0.55.1 的 `WryWebViewUIDelegate` 已经对
//!   `requestMediaCapturePermissionForOrigin` 返回 Grant，宿主侧无需再接管；
//!   系统级 TCC 仍要求 `Info.plist` 的 `NSMicrophoneUsageDescription` 与
//!   hardened runtime 的 `com.apple.security.device.audio-input` entitlement
//!   （见 `src-tauri/Info.plist`、`src-tauri/Entitlements.plist`）。

use tauri::WebviewWindow;

/// 给应用自有窗口装上媒体权限处理器。每个窗口只应调用一次。
pub fn allow_microphone_for_window(window: &WebviewWindow) {
    #[cfg(any(target_os = "linux", windows))]
    {
        if let Err(error) = window.with_webview(platform::attach) {
            eprintln!("[desktop] 注册 WebView 麦克风权限处理器失败: {error}");
        }
    }

    #[cfg(not(any(target_os = "linux", windows)))]
    {
        let _ = window;
    }
}

/// WebView 请求媒体权限的页面是否来自应用自身前端。
///
/// 与 Tauri 内部 `is_local_url` 同口径：打包后是 `tauri://...`（macOS / Linux）
/// 或 `http(s)://tauri.localhost`（Windows）；开发构建由 Vite dev server 提供，
/// 允许本机 localhost / 127.0.0.1。其它任何外部来源一律不自动授权。
pub fn is_trusted_app_origin(uri: &str) -> bool {
    let Ok(url) = tauri::Url::parse(uri) else {
        return false;
    };

    if url.scheme() == "tauri" {
        return true;
    }

    if matches!(url.host_str(), Some("tauri.localhost")) {
        return matches!(url.scheme(), "http" | "https");
    }

    // 开发构建：前端跑在 Vite dev server（tauri.conf.json 的 devUrl）。
    if cfg!(debug_assertions)
        && matches!(url.scheme(), "http" | "https")
        && matches!(url.host_str(), Some("localhost" | "127.0.0.1"))
    {
        return true;
    }

    false
}

#[cfg(target_os = "linux")]
mod platform {
    use super::is_trusted_app_origin;
    use tauri::webview::PlatformWebview;
    use webkit2gtk::glib::prelude::Cast;
    use webkit2gtk::{
        PermissionRequestExt, UserMediaPermissionRequest, UserMediaPermissionRequestExt, WebViewExt,
    };

    pub fn attach(webview: PlatformWebview) {
        // `inner()` 返回 webkit2gtk::WebView 的克隆（引用计数对象）；信号连接挂在
        // 对象上，闭包由 glib 信号系统持有，`SignalHandlerId` 可直接丢弃。
        let webview = webview.inner();
        webview.connect_permission_request(|webview, request| {
            let Some(media) = request.downcast_ref::<UserMediaPermissionRequest>() else {
                return false;
            };

            // 只放行「只要麦克风」的请求；带摄像头的组合请求不自动授予。
            if !media.is_for_audio_device() || media.is_for_video_device() {
                return false;
            }

            let Some(uri) = webview.uri() else {
                return false;
            };
            if !is_trusted_app_origin(uri.as_str()) {
                return false;
            }

            media.allow();
            true
        });
    }
}

#[cfg(windows)]
mod platform {
    use super::is_trusted_app_origin;
    use tauri::webview::PlatformWebview;
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_PERMISSION_KIND_MICROPHONE, COREWEBVIEW2_PERMISSION_STATE_ALLOW,
    };
    use webview2_com::PermissionRequestedEventHandler;
    use windows_core::PWSTR;

    pub fn attach(webview: PlatformWebview) {
        let controller = webview.controller();
        let Ok(core) = (unsafe { controller.CoreWebView2() }) else {
            return;
        };

        let handler = PermissionRequestedEventHandler::create(Box::new(|_, args| {
            let Some(args) = args else {
                return Ok(());
            };

            let mut kind = Default::default();
            unsafe { args.PermissionKind(&mut kind)? };
            if kind != COREWEBVIEW2_PERMISSION_KIND_MICROPHONE {
                // 非麦克风请求不接管：保持 WebView2 默认行为。
                return Ok(());
            }

            let mut uri = PWSTR::null();
            unsafe { args.Uri(&mut uri)? };
            // take_pwstr 会同时把 COM 分配的缓冲区 CoTaskMemFree 掉。
            let uri = webview2_com::take_pwstr(uri);
            if is_trusted_app_origin(&uri) {
                unsafe { args.SetState(COREWEBVIEW2_PERMISSION_STATE_ALLOW)? };
            }

            Ok(())
        }));

        let mut token = 0;
        let _ = unsafe { core.add_PermissionRequested(&handler, &mut token) };
    }
}

#[cfg(test)]
mod tests {
    use super::is_trusted_app_origin;

    #[test]
    fn trusts_bundled_app_origins() {
        assert!(is_trusted_app_origin("tauri://localhost/index.html"));
        assert!(is_trusted_app_origin("http://tauri.localhost/"));
        assert!(is_trusted_app_origin("https://tauri.localhost/chat"));
    }

    #[test]
    fn trusts_local_dev_server_only_in_debug_builds() {
        let dev = is_trusted_app_origin("http://localhost:5173/");
        assert_eq!(dev, cfg!(debug_assertions));
    }

    #[test]
    fn rejects_external_and_malformed_origins() {
        assert!(!is_trusted_app_origin("https://example.com/"));
        assert!(!is_trusted_app_origin("http://localhost.evil.example/"));
        assert!(!is_trusted_app_origin(
            "https://tauri.localhost.evil.example/"
        ));
        assert!(!is_trusted_app_origin("file:///etc/passwd"));
        assert!(!is_trusted_app_origin("not a url"));
        assert!(!is_trusted_app_origin(""));
    }
}
