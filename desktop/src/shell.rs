//! Desktop window: one WebView2 control that shows the frontend, runs its
//! commands on Rust threads and sends progress events back to the page.

use std::cell::RefCell;
use std::io::{Error, Result as IoResult};
use std::os::windows::ffi::OsStrExt;
use std::path::PathBuf;
use std::ptr::{null, null_mut};
use std::sync::Arc;

use inflate_core::{inflate, Inflater};
use json_core::{camel_case, Json, Object, ToJson};

use crate::win32::{self, *};
use crate::AppState;

// `ASSETS`: (path, unpacked size, deflated bytes) of every file in `dist`.
include!(concat!(env!("OUT_DIR"), "/assets.rs"));

const TITLE: &str = "PM2 & MongoDB Log Analyzer";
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
struct Request {
    id: u64,
    cmd: String,
    args: Object,
}
json_core::from_json!(Request { id, cmd, args });

impl AppHandle {
    pub fn state(&self) -> &AppState {
        &self.0.state
    }

    pub fn emit(&self, event: &str, payload: impl ToJson) {
        self.post(|json| {
            json.key("event").value(event);
            json.key("payload").value(payload);
        });
    }

    fn reply(&self, id: u64, result: Result<impl ToJson, String>) {
        self.post(|json| {
            json.key("id").value(id);
            json.key("ok").value(result.is_ok()).key("value");
            match &result {
                Ok(value) => json.value(value),
                Err(error) => json.value(error),
            };
        });
    }

    /// WebView2 is single-threaded, so the window's thread delivers the message.
    fn post(&self, message: impl FnOnce(&mut Json)) {
        let mut json = Json::default();
        json.object(message);
        let json = Box::into_raw(Box::new(wide(&json.finish())));
        // SAFETY: `window_proc` frees the text, or this does if the window is gone.
        unsafe {
            if PostMessageW(self.0.window as Raw, WM_POST_JSON, 0, json as isize) == 0 {
                drop(Box::from_raw(json));
            }
        }
    }
}

/// Calls the function a request names, passing its JSON arguments by (camelCase) name.
macro_rules! commands {
    ($app:ident, $request:ident; $($name:literal => $command:path { $($arg:ident: $ty:ty),* })*) => {
        let mut args = $request.args;
        match $request.cmd.as_str() {
            $($name => {
                let run = |_args: &mut Object| $command($(_args.take::<$ty>(camel_case!($arg))?,)* $app.clone());
                $app.reply($request.id, run(&mut args))
            })*
            other => $app.reply($request.id, Err::<(), _>(format!("unknown command: {other}"))),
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
    let (name, pattern) = (wide("Logs & Archives"), wide(&patterns.join(";")));
    let pick = || unsafe {
        check(CoInitializeEx(null_mut(), COINIT_APARTMENTTHREADED))?;
        let dialog = FileDialog::new()?;
        let options = dialog.options()? | FOS_FORCEFILESYSTEM;
        if directory {
            dialog.set_options(options | FOS_PICKFOLDERS)?;
        } else {
            dialog.set_options(options | FOS_ALLOWMULTISELECT)?;
            let types = FileType {
                name: name.as_ptr(),
                pattern: pattern.as_ptr(),
            };
            dialog.set_types(1, &types)?;
        }
        if dialog.show(app.0.window as Raw).is_err() {
            return Ok(None);
        }
        let items = dialog.results()?;
        (0..items.count()?)
            .map(|index| items.at(index)?.name(SIGDN_FILESYSPATH))
            .collect::<IoResult<Vec<_>>>()
            .map(Some)
    };
    pick().map_err(|error| error.to_string())
}

fn mime(path: &str) -> &'static str {
    match path.rsplit('.').next().unwrap_or("") {
        "html" => "text/html",
        "js" => "text/javascript",
        "css" => "text/css",
        "svg" => "image/svg+xml",
        "webp" => "image/webp",
        "woff2" => "font/woff2",
        "wasm" => "application/wasm",
        _ => "text/plain",
    }
}

fn asset(path: &str) -> Option<Vec<u8>> {
    let (_, size, packed) = ASSETS.iter().find(|(name, ..)| *name == path)?;
    let mut bytes = vec![0; *size];
    inflate(&mut Inflater::new(), packed, &mut bytes)?;
    Some(bytes)
}

thread_local! {
    static PAGE: RefCell<Option<(Controller, Page)>> = const { RefCell::new(None) };
}

fn with_page(action: impl FnOnce(&Controller, &Page) -> IoResult<()>) {
    PAGE.with_borrow(|page| {
        if let Some((controller, page)) = page {
            let _ = action(controller, page);
        }
    });
}

/// The title bar follows the Windows app theme.
unsafe fn apply_system_theme(window: Raw) {
    let key = wide(r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize");
    let name = wide("AppsUseLightTheme");
    let (mut light, mut size) = (1u32, size_of::<u32>() as u32);
    RegGetValueW(
        HKEY_CURRENT_USER,
        key.as_ptr(),
        name.as_ptr(),
        RRF_RT_REG_DWORD,
        null_mut(),
        (&raw mut light).cast(),
        &mut size,
    );
    let dark = i32::from(light == 0);
    let size = size_of::<i32>() as u32;
    DwmSetWindowAttribute(
        window,
        DWMWA_USE_IMMERSIVE_DARK_MODE,
        (&raw const dark).cast(),
        size,
    );
}

unsafe extern "system" fn window_proc(
    window: Raw,
    message: u32,
    wparam: usize,
    lparam: isize,
) -> isize {
    match message {
        WM_POST_JSON => {
            let json = Box::from_raw(lparam as *mut Vec<u16>);
            with_page(|_, page| page.post_json(json.as_ptr()));
        }
        WM_SIZE => with_page(|controller, _| {
            // A page that is not marked visible stops painting.
            controller.set_visible(i32::from(wparam != SIZE_MINIMIZED))?;
            let mut bounds = Rect::default();
            GetClientRect(window, &mut bounds);
            controller.set_bounds(bounds)
        }),
        WM_SETFOCUS => with_page(|controller, _| controller.move_focus(0)),
        WM_MOVE => with_page(|controller, _| controller.window_moved()),
        WM_SETTINGCHANGE => apply_system_theme(window),
        WM_DPICHANGED => {
            let area = &*(lparam as *const Rect);
            let (width, height) = (area.right - area.left, area.bottom - area.top);
            let flags = SWP_NOZORDER | SWP_NOACTIVATE;
            SetWindowPos(
                window,
                null_mut(),
                area.left,
                area.top,
                width,
                height,
                flags,
            );
        }
        WM_GETMINMAXINFO => {
            let (width, height) = frame_size(MIN_SIZE, GetDpiForWindow(window));
            (*(lparam as *mut SizeLimits)).min_track_size = [width, height];
        }
        WM_DESTROY => PostQuitMessage(0),
        _ => return DefWindowProcW(window, message, wparam, lparam),
    }
    0
}

/// Outer window size whose page area is `size` CSS pixels.
fn frame_size(size: (i32, i32), dpi: u32) -> (i32, i32) {
    let dpi = if dpi == 0 { 96 } else { dpi };
    let mut area = Rect {
        left: 0,
        top: 0,
        right: size.0 * dpi as i32 / 96,
        bottom: size.1 * dpi as i32 / 96,
    };
    // SAFETY: the function only changes `area`.
    unsafe { AdjustWindowRectExForDpi(&mut area, WS_OVERLAPPEDWINDOW, 0, 0, dpi) };
    (area.right - area.left, area.bottom - area.top)
}

unsafe fn create_window() -> IoResult<Raw> {
    let instance = GetModuleHandleW(null());
    let class = wide("LogAnalyzer");
    RegisterClassW(&WindowClass {
        style: 0,
        proc: window_proc,
        class_extra: 0,
        window_extra: 0,
        instance,
        // The icon group of `build.rs`.
        icon: found(LoadIconW(instance, 1 as _))?,
        cursor: found(LoadCursorW(null_mut(), IDC_ARROW))?,
        background: null_mut(),
        menu: null(),
        name: class.as_ptr(),
    });
    let (width, height) = frame_size(SIZE, GetDpiForSystem());
    let window = found(CreateWindowExW(
        0,
        class.as_ptr(),
        wide(TITLE).as_ptr(),
        WS_OVERLAPPEDWINDOW,
        CW_USEDEFAULT,
        CW_USEDEFAULT,
        width,
        height,
        null_mut(),
        null_mut(),
        instance,
        null_mut(),
    ))?;
    apply_system_theme(window);
    Ok(window)
}

/// Starts WebView2, which calls back from the message loop, and then shows the page.
unsafe fn open_page(app: AppHandle) -> IoResult<()> {
    // Benchmarks keep their data apart with the variable that WebView2 documents for it.
    let folder = std::env::var_os("WEBVIEW2_USER_DATA_FOLDER").map(PathBuf::from);
    let folder = folder.unwrap_or_else(|| {
        let data = std::env::var_os("LOCALAPPDATA").unwrap_or_default();
        PathBuf::from(data).join(PROFILE)
    });
    let mut profile: Vec<_> = folder.as_os_str().encode_wide().collect();
    profile.push(0);
    let created = when_ready(ENVIRONMENT_CREATED, move |environment: Environment| {
        let (app, window) = (app.clone(), app.0.window as Raw);
        let host = environment.clone();
        let created = when_ready(CONTROLLER_CREATED, move |controller| {
            show_page(app.clone(), &environment, controller)
        });
        host.create_controller(window, created.raw())
    });
    create_environment(profile.as_ptr(), &created)
}

/// Without the object that a step of the start waits for, there is nothing to show.
fn when_ready<T: Output<Raw = Raw> + Clone>(
    interface: Guid,
    step: impl Fn(T) -> IoResult<()> + 'static,
) -> win32::Object {
    handler(interface, move |code, object| {
        // SAFETY: WebView2 passes a result code and the object it created.
        let ready = check(code as i32).and_then(|()| step(unsafe { borrow(object) }?));
        ready.inspect_err(|error| {
            show_error(error);
            // SAFETY: this ends the message loop of this thread.
            unsafe { PostQuitMessage(1) };
        })
    })
}

unsafe fn show_page(
    app: AppHandle,
    environment: &Environment,
    controller: Controller,
) -> IoResult<()> {
    let window = app.0.window as Raw;
    let page = controller.page()?;
    let settings = page.settings()?;
    settings.allow_dev_tools(cfg!(debug_assertions).into())?;
    settings.allow_status_bar(0)?;
    settings.allow_zoom(0)?;
    serve_assets(&page, environment.clone())?;
    handle_commands(&page, app)?;

    PAGE.set(Some((controller, page.clone())));
    ShowWindow(window, SW_SHOWDEFAULT);
    SendMessageW(window, WM_SIZE, 0, 0);
    page.navigate(wide(&format!("{ORIGIN}/")).as_ptr())
}

/// Answer requests for the embedded frontend from `ASSETS`.
unsafe fn serve_assets(page: &Page, environment: Environment) -> IoResult<()> {
    let filter = wide(&format!("{EMBEDDED_ORIGIN}/*"));
    page.filter_requests(filter.as_ptr(), 0)?;
    let respond = handler(RESOURCE_REQUESTED, move |_, request| {
        let request: PageRequest = borrow(request)?;
        let address = request.request()?.address()?;
        let path = address[EMBEDDED_ORIGIN.len()..]
            .split(['?', '#'])
            .next()
            .unwrap_or("/");
        let path = if path == "/" { "/index.html" } else { path };
        let response = match asset(path) {
            Some(bytes) => environment.create_response(
                stream(&bytes)?.raw(),
                200,
                wide("OK").as_ptr(),
                wide(&format!("Content-Type: {}", mime(path))).as_ptr(),
            )?,
            None => environment.create_response(
                null_mut(),
                404,
                wide("Not Found").as_ptr(),
                wide("").as_ptr(),
            )?,
        };
        request.respond(response.raw())
    });
    page.on_request(respond.raw(), &mut 0)
}

/// Run each command the page posts on its own thread: they parse whole files,
/// and the window must keep repainting and delivering progress meanwhile.
unsafe fn handle_commands(page: &Page, app: AppHandle) -> IoResult<()> {
    let run = handler(MESSAGE_RECEIVED, move |_, message| {
        let message: PageMessage = borrow(message)?;
        // Commands read local files, so only the app's own page may call them.
        if !message
            .source()?
            .strip_prefix(ORIGIN)
            .is_some_and(|path| path.starts_with('/'))
        {
            return Ok(());
        }
        let Ok(request) = json_core::parse::<Request>(&message.json()?) else {
            return Ok(());
        };
        if request.cmd == "dropped_paths" {
            let paths = message.paths().map_err(|error| error.to_string());
            app.reply(request.id, paths);
            return Ok(());
        }
        let app = app.clone();
        std::thread::spawn(move || dispatch(app, request));
        Ok(())
    });
    page.on_message(run.raw(), &mut 0)
}

unsafe fn run_window(state: AppState) -> IoResult<()> {
    check(CoInitializeEx(null_mut(), COINIT_APARTMENTTHREADED))?;
    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    let window = create_window()? as isize;
    open_page(AppHandle(Arc::new(Inner { window, state })))?;

    let mut message = std::mem::zeroed();
    while GetMessageW(&mut message, null_mut(), 0, 0) > 0 {
        TranslateMessage(&message);
        DispatchMessageW(&message);
    }
    PAGE.take();
    Ok(())
}

fn show_error(error: &Error) {
    let text = format!(
        "The app could not start. It needs the Microsoft Edge WebView2 Runtime.\n\n{error}"
    );
    let (text, title) = (wide(&text), wide(TITLE));
    // SAFETY: both texts outlive the call.
    unsafe { MessageBoxW(null_mut(), text.as_ptr(), title.as_ptr(), MB_ICONERROR) };
}

/// Show the window and block until it closes.
pub fn run(state: AppState) {
    if let Err(error) = unsafe { run_window(state) } {
        show_error(&error);
    }
}
