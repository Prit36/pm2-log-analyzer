//! Desktop window: one WebView2 control that shows the frontend, runs its
//! commands on Rust threads and sends progress events back to the page.

use std::cell::RefCell;
use std::ffi::c_void;
use std::path::PathBuf;
use std::sync::{mpsc, Arc};

use serde::{de::DeserializeOwned, Deserialize, Serialize};
use webview2_com::{Microsoft::Web::WebView2::Win32::*, *};
use windows::core::{w, Interface, BOOL, HSTRING, PCWSTR, PWSTR};
use windows::Win32::Foundation::{E_POINTER, HWND, LPARAM, LRESULT, RECT, WPARAM};
use windows::Win32::Graphics::Dwm::{DwmSetWindowAttribute, DWMWA_USE_IMMERSIVE_DARK_MODE};
use windows::Win32::System::Com::*;
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::Registry::{RegGetValueW, HKEY_CURRENT_USER, RRF_RT_REG_DWORD};
use windows::Win32::UI::HiDpi::*;
use windows::Win32::UI::Shell::Common::COMDLG_FILTERSPEC;
use windows::Win32::UI::Shell::*;
use windows::Win32::UI::WindowsAndMessaging::*;

use crate::AppState;
use std::result::Result;

// `ASSETS`: (path, unpacked size, deflated bytes) of every file in `dist`.
include!(concat!(env!("OUT_DIR"), "/assets.rs"));

const TITLE: PCWSTR = w!("PM2 & MongoDB Log Analyzer");
const CLASS: PCWSTR = w!("LogAnalyzer");
/// WebView2 keeps saved filters and the theme per origin and profile folder.
/// Both are the ones the earlier Tauri builds used, so users keep their settings.
const EMBEDDED_ORIGIN: &str = "http://tauri.localhost";
const PROFILE: &str = "com.pm2loganalyzer.desktop";
/// Debug builds show the Vite dev server (`pnpm desktop:dev`).
pub(crate) const ORIGIN: &str = if cfg!(debug_assertions) {
    "http://localhost:5173"
} else {
    EMBEDDED_ORIGIN
};
const SIZE: (i32, i32) = (1440, 900);
const MIN_SIZE: (i32, i32) = (1024, 700);
const WM_POST_JSON: u32 = WM_APP + 1;

struct Inner {
    window: isize,
    state: AppState,
}

/// Lets command threads reach the engines and the page.
#[derive(Clone)]
pub struct AppHandle(Arc<Inner>);

/// Sent by `src/services/desktop.ts`.
#[derive(Deserialize)]
struct Request {
    id: u64,
    cmd: String,
    args: serde_json::Value,
}

#[derive(Serialize)]
struct Reply<T> {
    id: u64,
    ok: bool,
    value: T,
}

#[derive(Serialize)]
struct Event<'a, T> {
    event: &'a str,
    payload: T,
}

impl AppHandle {
    pub fn state(&self) -> &AppState {
        &self.0.state
    }

    pub fn emit(&self, event: &str, payload: impl Serialize) {
        self.post(&Event { event, payload });
    }

    fn reply<T: Serialize>(&self, id: u64, result: Result<T, String>) {
        match result {
            Ok(value) => self.post(&Reply {
                id,
                ok: true,
                value,
            }),
            Err(value) => self.post(&Reply {
                id,
                ok: false,
                value,
            }),
        }
    }

    /// WebView2 is single-threaded, so the window's thread delivers the message.
    fn post(&self, message: &impl Serialize) {
        let json = serde_json::to_string(message).expect("serialize page message");
        let json = Box::into_raw(Box::new(HSTRING::from(json)));
        unsafe {
            let window = HWND(self.0.window as _);
            if PostMessageW(Some(window), WM_POST_JSON, WPARAM(0), LPARAM(json as isize)).is_err() {
                drop(Box::from_raw(json));
            }
        }
    }
}

fn parse_args<T: DeserializeOwned>(args: serde_json::Value) -> Result<T, String> {
    serde_json::from_value(args).map_err(|error| error.to_string())
}

/// Calls the function a request names, passing its JSON arguments by (camelCase) name.
macro_rules! commands {
    ($app:ident, $request:ident; $($name:literal => $command:path { $($arg:ident: $ty:ty),* })*) => {
        match $request.cmd.as_str() {
            $($name => {
                #[derive(Deserialize)]
                #[serde(rename_all = "camelCase")]
                struct Args { $($arg: $ty),* }
                let result = parse_args::<Args>($request.args)
                    .and_then(|_args| $command($(_args.$arg,)* $app.clone()));
                $app.reply($request.id, result)
            })*
            other => $app.reply::<()>($request.id, Err(format!("unknown command: {other}"))),
        }
    };
}

fn dispatch(app: AppHandle, request: Request) {
    use crate::*;
    commands! { app, request;
        "parse_pm2_files" => parse_pm2_files { paths: Vec<String>, options: Pm2ParseOptions }
        "reaggregate_pm2" => reaggregate_pm2 { options: Pm2ParseOptions }
        "pm2_endpoint_timeline" => pm2_endpoint_timeline { options: Pm2ParseOptions, method: String, path: String }
        "pm2_endpoint_detail" => pm2_endpoint_detail { options: Pm2ParseOptions, method: String, path: String }
        "parse_mongo_files" => parse_mongo_files { paths: Vec<String>, options: MongoFilterOptions }
        "reaggregate_mongo" => reaggregate_mongo { options: MongoFilterOptions }
        "mongo_detail" => mongo_detail { options: MongoFilterOptions, kind: String, key: String }
        "mongo_log_line" => mongo_log_line { kind: String, index: u32 }
        "mongo_user_log" => mongo_user_log { options: MongoFilterOptions, query: MongoLogQuery }
        "ingest_native_files" => ingest_native_files {
            paths: Vec<String>,
            pm2_options: Pm2ParseOptions,
            mongo_options: MongoFilterOptions,
            nginx_options: Option<nginx_core::Filters>,
            upload_mode: Option<String>
        }
        "clear_engine" => clear_engine {}
        "reaggregate_nginx" => nginx::reaggregate_nginx { options: nginx_core::Filters }
        "ingest_nginx_text" => nginx::ingest_nginx_text { text: String, options: nginx_core::Filters }
        "clear_nginx" => nginx::clear_nginx {}
        "cancel_nginx" => nginx::cancel_nginx {}
        "nginx_engine_active" => nginx::nginx_engine_active {}
        "pick_paths" => pick_paths { directory: bool, extensions: Vec<String> }
    }
}

/// Native open dialog for one folder or several files; `None` when the user cancels.
fn pick_paths(
    directory: bool,
    extensions: Vec<String>,
    app: AppHandle,
) -> Result<Option<Vec<String>>, String> {
    let patterns: Vec<_> = extensions
        .iter()
        .map(|extension| format!("*.{extension}"))
        .collect();
    let patterns = HSTRING::from(patterns.join(";"));
    let pick = || unsafe {
        CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok()?;
        let dialog: IFileOpenDialog =
            CoCreateInstance(&FileOpenDialog, None, CLSCTX_INPROC_SERVER)?;
        let options = dialog.GetOptions()? | FOS_FORCEFILESYSTEM;
        if directory {
            dialog.SetOptions(options | FOS_PICKFOLDERS)?;
        } else {
            dialog.SetOptions(options | FOS_ALLOWMULTISELECT)?;
            dialog.SetFileTypes(&[COMDLG_FILTERSPEC {
                pszName: w!("Logs & Archives"),
                pszSpec: PCWSTR(patterns.as_ptr()),
            }])?;
        }
        if dialog.Show(Some(HWND(app.0.window as _))).is_err() {
            return Ok(None);
        }
        let items = dialog.GetResults()?;
        (0..items.GetCount()?)
            .map(|index| {
                Ok(take(
                    items.GetItemAt(index)?.GetDisplayName(SIGDN_FILESYSPATH)?,
                ))
            })
            .collect::<windows::core::Result<Vec<_>>>()
            .map(Some)
    };
    pick().map_err(|error: windows::core::Error| error.to_string())
}

/// Disk paths of the `File` objects the page posted with its message.
unsafe fn posted_paths(
    args: &ICoreWebView2WebMessageReceivedEventArgs,
) -> windows::core::Result<Vec<String>> {
    let files = args
        .cast::<ICoreWebView2WebMessageReceivedEventArgs2>()?
        .AdditionalObjects()?;
    let mut count = 0;
    files.Count(&mut count)?;
    (0..count)
        .map(|index| {
            let mut path = PWSTR::null();
            files
                .GetValueAtIndex(index)?
                .cast::<ICoreWebView2File>()?
                .Path(&mut path)?;
            Ok(take(path))
        })
        .collect()
}

fn take(text: PWSTR) -> String {
    CoTaskMemPWSTR::from(text).to_string()
}

fn mime(path: &str) -> &'static str {
    match path.rsplit('.').next().unwrap_or("") {
        "html" => "text/html",
        "js" => "text/javascript",
        "css" => "text/css",
        "svg" => "image/svg+xml",
        "woff2" => "font/woff2",
        "wasm" => "application/wasm",
        _ => "text/plain",
    }
}

fn asset(path: &str) -> Option<Vec<u8>> {
    let (_, size, packed) = ASSETS.iter().find(|(name, ..)| *name == path)?;
    let mut bytes = vec![0; *size];
    libdeflater::Decompressor::new()
        .deflate_decompress(packed, &mut bytes)
        .ok()?;
    Some(bytes)
}

struct Page {
    controller: ICoreWebView2Controller,
    webview: ICoreWebView2,
}

thread_local! {
    static PAGE: RefCell<Option<Page>> = const { RefCell::new(None) };
}

fn with_page(action: impl FnOnce(&Page) -> windows::core::Result<()>) {
    PAGE.with_borrow(|page| {
        if let Some(page) = page {
            let _ = action(page);
        }
    });
}

/// The title bar follows the Windows app theme.
unsafe fn apply_system_theme(window: HWND) {
    let (mut light, mut size) = (1u32, size_of::<u32>() as u32);
    let _ = RegGetValueW(
        HKEY_CURRENT_USER,
        w!(r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize"),
        w!("AppsUseLightTheme"),
        RRF_RT_REG_DWORD,
        None,
        Some(&raw mut light as *mut c_void),
        Some(&mut size),
    );
    let dark = BOOL::from(light == 0);
    let _ = DwmSetWindowAttribute(
        window,
        DWMWA_USE_IMMERSIVE_DARK_MODE,
        &raw const dark as *const c_void,
        size_of::<BOOL>() as u32,
    );
}

unsafe extern "system" fn window_proc(
    window: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    match message {
        WM_POST_JSON => {
            let json = Box::from_raw(lparam.0 as *mut HSTRING);
            with_page(|page| page.webview.PostWebMessageAsJson(&*json));
        }
        WM_SIZE => with_page(|page| {
            let mut bounds = RECT::default();
            // A page that is not marked visible stops painting.
            page.controller
                .SetIsVisible(wparam.0 as u32 != SIZE_MINIMIZED)?;
            GetClientRect(window, &mut bounds)?;
            page.controller.SetBounds(bounds)
        }),
        WM_SETFOCUS => with_page(|page| {
            page.controller
                .MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC)
        }),
        WM_MOVE => with_page(|page| page.controller.NotifyParentWindowPositionChanged()),
        WM_SETTINGCHANGE => apply_system_theme(window),
        WM_DPICHANGED => {
            let area = &*(lparam.0 as *const RECT);
            let (width, height) = (area.right - area.left, area.bottom - area.top);
            let _ = SetWindowPos(
                window,
                None,
                area.left,
                area.top,
                width,
                height,
                SWP_NOZORDER | SWP_NOACTIVATE,
            );
        }
        WM_GETMINMAXINFO => {
            let (width, height) = frame_size(MIN_SIZE, GetDpiForWindow(window));
            let info = &mut *(lparam.0 as *mut MINMAXINFO);
            info.ptMinTrackSize.x = width;
            info.ptMinTrackSize.y = height;
        }
        WM_DESTROY => PostQuitMessage(0),
        _ => return DefWindowProcW(window, message, wparam, lparam),
    }
    LRESULT(0)
}

/// Outer window size whose page area is `size` CSS pixels.
fn frame_size(size: (i32, i32), dpi: u32) -> (i32, i32) {
    let dpi = if dpi == 0 { 96 } else { dpi };
    let mut area = RECT {
        left: 0,
        top: 0,
        right: size.0 * dpi as i32 / 96,
        bottom: size.1 * dpi as i32 / 96,
    };
    let _ = unsafe {
        AdjustWindowRectExForDpi(
            &mut area,
            WS_OVERLAPPEDWINDOW,
            false,
            WINDOW_EX_STYLE(0),
            dpi,
        )
    };
    (area.right - area.left, area.bottom - area.top)
}

unsafe fn create_window() -> windows::core::Result<HWND> {
    let instance = GetModuleHandleW(None)?.into();
    RegisterClassW(&WNDCLASSW {
        lpfnWndProc: Some(window_proc),
        hInstance: instance,
        // Resource 1 of `app.rc`.
        hIcon: LoadIconW(Some(instance), PCWSTR(1 as _))?,
        hCursor: LoadCursorW(None, IDC_ARROW)?,
        lpszClassName: CLASS,
        ..Default::default()
    });
    let (width, height) = frame_size(SIZE, GetDpiForSystem());
    let window = CreateWindowExW(
        WINDOW_EX_STYLE(0),
        CLASS,
        TITLE,
        WS_OVERLAPPEDWINDOW,
        CW_USEDEFAULT,
        CW_USEDEFAULT,
        width,
        height,
        None,
        None,
        Some(instance),
        None,
    )?;
    apply_system_theme(window);
    Ok(window)
}

fn create_page(window: HWND) -> Result<(ICoreWebView2Environment, Page), Error> {
    let data = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_default();
    let profile = HSTRING::from(data.join(PROFILE).as_path());
    let (tx, rx) = mpsc::channel();
    CreateCoreWebView2EnvironmentCompletedHandler::wait_for_async_operation(
        Box::new(move |handler| unsafe {
            CreateCoreWebView2EnvironmentWithOptions(None, &profile, None, &handler)
                .map_err(Error::WindowsError)
        }),
        Box::new(move |code, environment| {
            code?;
            let _ = tx.send(environment);
            Ok(())
        }),
    )?;
    let environment = rx
        .recv()
        .ok()
        .flatten()
        .ok_or(windows::core::Error::from(E_POINTER))?;
    let (tx, rx) = mpsc::channel();
    let host = environment.clone();
    CreateCoreWebView2ControllerCompletedHandler::wait_for_async_operation(
        Box::new(move |handler| unsafe {
            host.CreateCoreWebView2Controller(window, &handler)
                .map_err(Error::WindowsError)
        }),
        Box::new(move |code, controller| {
            code?;
            let _ = tx.send(controller);
            Ok(())
        }),
    )?;
    let controller = rx
        .recv()
        .ok()
        .flatten()
        .ok_or(windows::core::Error::from(E_POINTER))?;
    let webview = unsafe { controller.CoreWebView2()? };
    Ok((
        environment,
        Page {
            controller,
            webview,
        },
    ))
}

/// Answer requests for the embedded frontend from `ASSETS`.
unsafe fn serve_assets(
    webview: &ICoreWebView2,
    environment: ICoreWebView2Environment,
) -> windows::core::Result<()> {
    let filter = HSTRING::from(format!("{EMBEDDED_ORIGIN}/*"));
    webview.AddWebResourceRequestedFilter(&filter, COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL)?;
    let handler = WebResourceRequestedEventHandler::create(Box::new(move |_, args| {
        let args = args.ok_or(E_POINTER)?;
        let mut uri = PWSTR::null();
        args.Request()?.Uri(&mut uri)?;
        let uri = take(uri);
        let path = uri[EMBEDDED_ORIGIN.len()..]
            .split(['?', '#'])
            .next()
            .unwrap_or("/");
        let path = if path == "/" { "/index.html" } else { path };
        let response = match asset(path) {
            Some(bytes) => environment.CreateWebResourceResponse(
                SHCreateMemStream(Some(&bytes)).as_ref(),
                200,
                w!("OK"),
                &HSTRING::from(format!("Content-Type: {}", mime(path))),
            )?,
            None => environment.CreateWebResourceResponse(None, 404, w!("Not Found"), w!(""))?,
        };
        args.SetResponse(&response)
    }));
    webview.add_WebResourceRequested(&handler, &mut 0)
}

/// Run each command the page posts on its own thread: they parse whole files,
/// and the window must keep repainting and delivering progress meanwhile.
unsafe fn handle_commands(webview: &ICoreWebView2, app: AppHandle) -> windows::core::Result<()> {
    let handler = WebMessageReceivedEventHandler::create(Box::new(move |_, args| {
        let args = args.ok_or(E_POINTER)?;
        let (mut source, mut json) = (PWSTR::null(), PWSTR::null());
        args.Source(&mut source)?;
        args.WebMessageAsJson(&mut json)?;
        let (source, json) = (take(source), take(json));
        // Commands read local files, so only the app's own page may call them.
        if !source
            .strip_prefix(ORIGIN)
            .is_some_and(|path| path.starts_with('/'))
        {
            return Ok(());
        }
        let Ok(request) = serde_json::from_str::<Request>(&json) else {
            return Ok(());
        };
        if request.cmd == "dropped_paths" {
            app.reply(
                request.id,
                posted_paths(&args).map_err(|error| error.to_string()),
            );
            return Ok(());
        }
        let app = app.clone();
        std::thread::spawn(move || dispatch(app, request));
        Ok(())
    }));
    webview.add_WebMessageReceived(&handler, &mut 0)
}

unsafe fn run_window(state: AppState) -> Result<(), Error> {
    CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok()?;
    let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    let window = create_window()?;
    let (environment, page) = create_page(window)?;
    let webview = page.webview.clone();

    let settings = webview.Settings()?;
    settings.SetAreDevToolsEnabled(cfg!(debug_assertions))?;
    settings.SetIsStatusBarEnabled(false)?;
    settings.SetIsZoomControlEnabled(false)?;
    serve_assets(&webview, environment)?;
    handle_commands(
        &webview,
        AppHandle(Arc::new(Inner {
            window: window.0 as isize,
            state,
        })),
    )?;

    PAGE.set(Some(page));
    let _ = ShowWindow(window, SW_SHOWDEFAULT);
    SendMessageW(window, WM_SIZE, None, None);
    webview.Navigate(&HSTRING::from(format!("{ORIGIN}/")))?;

    let mut message = MSG::default();
    while GetMessageW(&mut message, None, 0, 0).0 > 0 {
        let _ = TranslateMessage(&message);
        DispatchMessageW(&message);
    }
    PAGE.take();
    Ok(())
}

/// Show the window and block until it closes.
pub fn run(state: AppState) {
    if let Err(error) = unsafe { run_window(state) } {
        let text = format!(
            "The app could not start. It needs the Microsoft Edge WebView2 Runtime.\n\n{error:?}"
        );
        unsafe { MessageBoxW(None, &HSTRING::from(text), TITLE, MB_ICONERROR) };
    }
}
