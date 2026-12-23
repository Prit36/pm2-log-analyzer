//! The parts of Win32, COM and WebView2 that the window needs. Names, numbers and method
//! places are those of the Windows SDK and of `WebView2.h`.
#![allow(non_snake_case)]

use std::ffi::{c_void, CStr};
use std::io::{Error, Result};
use std::mem::{transmute, zeroed};
use std::ptr::{null_mut, NonNull};
use std::sync::atomic::{fence, AtomicU32, Ordering};

pub type Raw = *mut c_void;
type Wide = *const u16;

#[repr(C)]
#[derive(Clone, Copy, Default)]
pub struct Rect {
    pub left: i32,
    pub top: i32,
    pub right: i32,
    pub bottom: i32,
}

#[repr(C)]
pub struct WindowClass {
    pub style: u32,
    pub proc: unsafe extern "system" fn(Raw, u32, usize, isize) -> isize,
    pub class_extra: i32,
    pub window_extra: i32,
    pub instance: Raw,
    pub icon: Raw,
    pub cursor: Raw,
    pub background: Raw,
    pub menu: Wide,
    pub name: Wide,
}

#[repr(C)]
pub struct Message {
    window: Raw,
    message: u32,
    wparam: usize,
    lparam: isize,
    time: u32,
    point: [i32; 2],
}

/// `MINMAXINFO`: widths and heights.
#[repr(C)]
pub struct SizeLimits {
    reserved: [i32; 2],
    max_size: [i32; 2],
    max_position: [i32; 2],
    pub min_track_size: [i32; 2],
    max_track_size: [i32; 2],
}

/// `COMDLG_FILTERSPEC`
#[repr(C)]
pub struct FileType {
    pub name: Wide,
    pub pattern: Wide,
}

pub const WM_DESTROY: u32 = 0x2;
pub const WM_MOVE: u32 = 0x3;
pub const WM_SIZE: u32 = 0x5;
pub const WM_SETFOCUS: u32 = 0x7;
pub const WM_SETTINGCHANGE: u32 = 0x1A;
pub const WM_GETMINMAXINFO: u32 = 0x24;
pub const WM_DPICHANGED: u32 = 0x2E0;
pub const WM_APP: u32 = 0x8000;
pub const SIZE_MINIMIZED: usize = 1;
pub const WS_OVERLAPPEDWINDOW: u32 = 0xCF_0000;
pub const CW_USEDEFAULT: i32 = i32::MIN;
pub const SW_SHOWDEFAULT: i32 = 10;
pub const SWP_NOZORDER: u32 = 0x4;
pub const SWP_NOACTIVATE: u32 = 0x10;
pub const IDC_ARROW: Wide = 32512 as Wide;
pub const MB_ICONERROR: u32 = 0x10;
pub const DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2: isize = -4;
pub const DWMWA_USE_IMMERSIVE_DARK_MODE: u32 = 20;
pub const HKEY_CURRENT_USER: isize = 0x8000_0001_u32 as i32 as isize;
const HKEY_LOCAL_MACHINE: isize = 0x8000_0002_u32 as i32 as isize;
pub const RRF_RT_REG_DWORD: u32 = 0x10;
const RRF_RT_REG_SZ: u32 = 0x2;
const RRF_SUBKEY_WOW6432KEY: u32 = 0x2_0000;
pub const COINIT_APARTMENTTHREADED: u32 = 0x2;
const CLSCTX_INPROC_SERVER: u32 = 0x1;
pub const FOS_PICKFOLDERS: u32 = 0x20;
pub const FOS_FORCEFILESYSTEM: u32 = 0x40;
pub const FOS_ALLOWMULTISELECT: u32 = 0x200;
pub const SIGDN_FILESYSPATH: u32 = 0x8005_8000;
const E_NOINTERFACE: i32 = 0x8000_4002_u32 as i32;
const E_POINTER: i32 = 0x8000_4003_u32 as i32;
const E_FAIL: i32 = 0x8000_4005_u32 as i32;

#[link(name = "user32")]
extern "system" {
    pub fn AdjustWindowRectExForDpi(
        area: *mut Rect,
        style: u32,
        menu: i32,
        extended_style: u32,
        dpi: u32,
    ) -> i32;
    pub fn CreateWindowExW(
        extended_style: u32,
        class: Wide,
        title: Wide,
        style: u32,
        x: i32,
        y: i32,
        width: i32,
        height: i32,
        parent: Raw,
        menu: Raw,
        instance: Raw,
        param: Raw,
    ) -> Raw;
    pub fn DefWindowProcW(window: Raw, message: u32, wparam: usize, lparam: isize) -> isize;
    pub fn DispatchMessageW(message: *const Message) -> isize;
    pub fn GetClientRect(window: Raw, area: *mut Rect) -> i32;
    pub fn GetDpiForSystem() -> u32;
    pub fn GetDpiForWindow(window: Raw) -> u32;
    pub fn GetMessageW(message: *mut Message, window: Raw, first: u32, last: u32) -> i32;
    pub fn LoadCursorW(instance: Raw, name: Wide) -> Raw;
    pub fn LoadIconW(instance: Raw, name: Wide) -> Raw;
    pub fn MessageBoxW(window: Raw, text: Wide, title: Wide, style: u32) -> i32;
    pub fn PostMessageW(window: Raw, message: u32, wparam: usize, lparam: isize) -> i32;
    pub fn PostQuitMessage(code: i32);
    pub fn RegisterClassW(class: *const WindowClass) -> u16;
    pub fn SendMessageW(window: Raw, message: u32, wparam: usize, lparam: isize) -> isize;
    pub fn SetProcessDpiAwarenessContext(context: isize) -> i32;
    pub fn SetWindowPos(
        window: Raw,
        after: Raw,
        x: i32,
        y: i32,
        width: i32,
        height: i32,
        flags: u32,
    ) -> i32;
    pub fn ShowWindow(window: Raw, how: i32) -> i32;
    pub fn TranslateMessage(message: *const Message) -> i32;
}

#[link(name = "kernel32")]
extern "system" {
    pub fn GetModuleHandleW(name: Wide) -> Raw;
    fn GetProcAddress(library: Raw, name: *const i8) -> Raw;
    fn LoadLibraryW(path: Wide) -> Raw;
}

#[link(name = "advapi32")]
extern "system" {
    pub fn RegGetValueW(
        root: isize,
        key: Wide,
        name: Wide,
        flags: u32,
        kind: *mut u32,
        value: Raw,
        size: *mut u32,
    ) -> i32;
}

#[link(name = "dwmapi")]
extern "system" {
    pub fn DwmSetWindowAttribute(window: Raw, name: u32, value: *const c_void, size: u32) -> i32;
}

#[link(name = "ole32")]
extern "system" {
    fn CoCreateInstance(
        class: *const Guid,
        outer: Raw,
        context: u32,
        interface: *const Guid,
        object: *mut Raw,
    ) -> i32;
    pub fn CoInitializeEx(reserved: Raw, apartment: u32) -> i32;
    fn CoTaskMemFree(memory: *mut u16);
}

#[link(name = "shlwapi")]
extern "system" {
    fn SHCreateMemStream(bytes: *const u8, len: u32) -> Raw;
}

pub fn check(code: i32) -> Result<()> {
    if code < 0 {
        return Err(Error::from_raw_os_error(code));
    }
    Ok(())
}

/// For functions that return zero when they fail.
pub fn found(handle: Raw) -> Result<Raw> {
    if handle.is_null() {
        return Err(Error::last_os_error());
    }
    Ok(handle)
}

/// UTF-16 with a zero after it, which is how Windows takes text.
pub fn wide(mut text: &str) -> Vec<u16> {
    let mut wide = Vec::with_capacity(text.len() + 1);
    while let Some(next) = text.chars().next() {
        // Results are megabytes of mostly ASCII.
        let block = text.as_bytes().first_chunk::<32>();
        if let Some(block) = block.filter(|block| block.is_ascii()) {
            wide.extend(block.map(u16::from));
            text = &text[block.len()..];
        } else {
            wide.extend_from_slice(next.encode_utf16(&mut [0; 2]));
            text = &text[next.len_utf8()..];
        }
    }
    wide.push(0);
    wide
}

/// Copies text that a COM method allocated, and frees it.
unsafe fn take_text(text: *mut u16) -> String {
    if text.is_null() {
        return String::new();
    }
    let len = (0..).take_while(|&at| *text.add(at) != 0).count();
    let copy = String::from_utf16_lossy(std::slice::from_raw_parts(text, len));
    CoTaskMemFree(text);
    copy
}

#[repr(C, align(4))]
#[derive(Clone, Copy, PartialEq)]
pub struct Guid([u8; 16]);

const fn guid(id: u128) -> Guid {
    let [a, b, c, d, e, f, g, h, rest @ ..] = id.to_be_bytes();
    let [i, j, k, l, m, n, o, p] = rest;
    Guid([d, c, b, a, f, e, h, g, i, j, k, l, m, n, o, p])
}

const UNKNOWN: Guid = guid(0x00000000_0000_0000_c000_000000000046);
const FILE_DIALOG_CLASS: Guid = guid(0xdc1c5a9c_e88a_4dde_a5a1_60f82a20aef7);
const FILE_DIALOG: Guid = guid(0xd57c7288_d4ad_4768_be02_9d969532d960);
const MESSAGE_WITH_FILES: Guid = guid(0x06fc7ab7_c90c_4297_9389_33ca01cf6d5e);
const FILE: Guid = guid(0xf2c19559_6bc1_4583_a757_90021be9afec);
pub const ENVIRONMENT_CREATED: Guid = guid(0x4e8a3389_c9d8_4bd2_b6b5_124fee6cc14d);
pub const CONTROLLER_CREATED: Guid = guid(0x6c4819f3_c9b7_4260_8127_c9f5bde7f68c);
pub const RESOURCE_REQUESTED: Guid = guid(0xab00b74c_15f1_4646_80e8_e76341d25d71);
pub const MESSAGE_RECEIVED: Guid = guid(0x57213f19_00e6_49fa_8e07_898ea01ecbd2);

/// A counted reference to a COM object, which starts with a pointer to its methods.
#[derive(Debug)]
pub struct Object(NonNull<*const *const c_void>);

impl Object {
    pub fn raw(&self) -> Raw {
        self.0.as_ptr().cast()
    }

    unsafe fn method(&self, place: usize) -> *const c_void {
        *(*self.0.as_ptr()).add(place)
    }

    /// `QueryInterface`: the same object with other methods.
    unsafe fn cast(&self, interface: &Guid) -> Result<Object> {
        let query: unsafe extern "system" fn(Raw, *const Guid, *mut Raw) -> i32 =
            transmute(self.method(0));
        let mut object = null_mut();
        check(query(self.raw(), interface, &mut object))?;
        Object::take(object)
    }
}

impl Clone for Object {
    fn clone(&self) -> Self {
        // SAFETY: every COM object counts its references with its second and third method.
        unsafe {
            let add: unsafe extern "system" fn(Raw) -> u32 = transmute(self.method(1));
            add(self.raw());
        }
        Object(self.0)
    }
}

impl Drop for Object {
    fn drop(&mut self) {
        // SAFETY: as in `clone`. This reference is not used again.
        unsafe {
            let release: unsafe extern "system" fn(Raw) -> u32 = transmute(self.method(2));
            release(self.raw());
        }
    }
}

/// What a method hands out through a pointer.
pub trait Output: Sized {
    type Raw;
    unsafe fn take(raw: Self::Raw) -> Result<Self>;
}

impl Output for u32 {
    type Raw = u32;
    unsafe fn take(raw: u32) -> Result<u32> {
        Ok(raw)
    }
}

impl Output for String {
    type Raw = *mut u16;
    unsafe fn take(raw: *mut u16) -> Result<String> {
        Ok(take_text(raw))
    }
}

impl Output for Object {
    type Raw = Raw;
    unsafe fn take(raw: Raw) -> Result<Object> {
        let object = NonNull::new(raw.cast()).ok_or(Error::from_raw_os_error(E_POINTER))?;
        Ok(Object(object))
    }
}

/// COM interfaces: the place of each method in the object's table, what it takes, and what it
/// hands out through a pointer after that.
macro_rules! interfaces {
    ($($(#[$doc:meta])* $name:ident {
        $($place:literal $method:ident($($argument:ident: $type:ty),*) $(-> $output:ty)?;)*
    })*) => { $(
        $(#[$doc])*
        #[derive(Clone)]
        pub struct $name(Object);

        impl Output for $name {
            type Raw = Raw;
            unsafe fn take(raw: Raw) -> Result<Self> {
                Object::take(raw).map(Self)
            }
        }

        impl $name {
            $(interfaces!(@method $place $method($($argument: $type),*) $(-> $output)?);)*
        }
    )* };
    (@method $place:literal $method:ident($($argument:ident: $type:ty),*)) => {
        pub unsafe fn $method(&self, $($argument: $type),*) -> Result<()> {
            let method: unsafe extern "system" fn(Raw, $($type),*) -> i32 =
                transmute(self.0.method($place));
            check(method(self.0.raw(), $($argument),*))
        }
    };
    (@method $place:literal $method:ident($($argument:ident: $type:ty),*) -> $output:ty) => {
        pub unsafe fn $method(&self, $($argument: $type),*) -> Result<$output> {
            let method: unsafe extern "system" fn(
                Raw, $($type,)* *mut <$output as Output>::Raw
            ) -> i32 = transmute(self.0.method($place));
            let mut output = zeroed();
            check(method(self.0.raw(), $($argument,)* &mut output))?;
            <$output>::take(output)
        }
    };
}

interfaces! {
    Environment {
        3 create_controller(window: Raw, created: Raw);
        4 create_response(body: Raw, status: i32, reason: Wide, headers: Wide) -> Object;
    }
    /// The page's place in the window.
    Controller {
        4 set_visible(visible: i32);
        6 set_bounds(bounds: Rect);
        // The reason 0 is "by the program".
        12 move_focus(reason: i32);
        23 window_moved();
        25 page() -> Page;
    }
    /// `ICoreWebView2`
    Page {
        3 settings() -> Settings;
        5 navigate(address: Wide);
        32 post_json(message: Wide);
        // The number that comes back could end the calls.
        34 on_message(handler: Raw, id: *mut i64);
        55 on_request(handler: Raw, id: *mut i64);
        // The context 0 is "all kinds of requests".
        57 filter_requests(address: Wide, context: i32);
    }
    Settings {
        10 allow_status_bar(allow: i32);
        12 allow_dev_tools(allow: i32);
        18 allow_zoom(allow: i32);
    }
    /// A request of the page for an address, before it is sent.
    PageRequest {
        3 request() -> Request;
        5 respond(response: Raw);
    }
    Request {
        3 address() -> String;
    }
    /// What the page posted.
    PageMessage {
        3 source() -> String;
        4 json() -> String;
    }
    MessageWithFiles {
        6 objects() -> Objects;
    }
    Objects {
        3 count() -> u32;
        4 at(index: u32) -> Object;
    }
    File {
        3 path() -> String;
    }
    /// `IFileOpenDialog`
    FileDialog {
        3 show(parent: Raw);
        4 set_types(count: u32, types: *const FileType);
        9 set_options(options: u32);
        10 options() -> u32;
        27 results() -> Items;
    }
    /// `IShellItemArray`
    Items {
        7 count() -> u32;
        8 at(index: u32) -> Item;
    }
    Item {
        5 name(kind: u32) -> String;
    }
}

impl FileDialog {
    pub unsafe fn new() -> Result<Self> {
        let mut dialog = null_mut();
        check(CoCreateInstance(
            &FILE_DIALOG_CLASS,
            null_mut(),
            CLSCTX_INPROC_SERVER,
            &FILE_DIALOG,
            &mut dialog,
        ))?;
        Self::take(dialog)
    }
}

impl PageMessage {
    /// Disk paths of the `File` objects posted with the message.
    pub unsafe fn paths(&self) -> Result<Vec<String>> {
        let files = MessageWithFiles(self.0.cast(&MESSAGE_WITH_FILES)?).objects()?;
        (0..files.count()?)
            .map(|index| File(files.at(index)?.cast(&FILE)?).path())
            .collect()
    }
}

/// An `IStream` over a copy of `bytes`.
pub fn stream(bytes: &[u8]) -> Result<Object> {
    // SAFETY: the function copies the bytes and returns a new object.
    unsafe { Object::take(SHCreateMemStream(bytes.as_ptr(), bytes.len() as u32)) }
}

/// A COM object with one method, which WebView2 calls when something has happened.
#[repr(C)]
struct Handler<F> {
    methods: *const HandlerMethods,
    references: AtomicU32,
    interface: Guid,
    run: F,
}

#[repr(C)]
struct HandlerMethods {
    query: unsafe extern "system" fn(Raw, *const Guid, *mut Raw) -> i32,
    add: unsafe extern "system" fn(Raw) -> u32,
    release: unsafe extern "system" fn(Raw) -> u32,
    invoke: unsafe extern "system" fn(Raw, Raw, Raw) -> i32,
}

/// Turns `run` into the handler `interface`. It gets a result code or the sender, and the
/// object that the event is about, which the caller keeps.
pub fn handler<F>(interface: Guid, run: F) -> Object
where
    F: Fn(Raw, Raw) -> Result<()> + 'static,
{
    let handler = Box::new(Handler {
        methods: &Handler::<F>::METHODS,
        references: AtomicU32::new(1),
        interface,
        run,
    });
    Object(NonNull::from(Box::leak(handler)).cast())
}

impl<F: Fn(Raw, Raw) -> Result<()>> Handler<F> {
    const METHODS: HandlerMethods = HandlerMethods {
        query: Self::query,
        add: Self::add,
        release: Self::release,
        invoke: Self::invoke,
    };

    unsafe extern "system" fn query(this: Raw, wanted: *const Guid, object: *mut Raw) -> i32 {
        let known = *wanted == UNKNOWN || *wanted == (*this.cast::<Self>()).interface;
        if known {
            Self::add(this);
        }
        *object = if known { this } else { null_mut() };
        if known {
            0
        } else {
            E_NOINTERFACE
        }
    }

    unsafe extern "system" fn add(this: Raw) -> u32 {
        let this = &*this.cast::<Self>();
        this.references.fetch_add(1, Ordering::Relaxed) + 1
    }

    unsafe extern "system" fn release(this: Raw) -> u32 {
        let this = this.cast::<Self>();
        let left = (*this).references.fetch_sub(1, Ordering::Release) - 1;
        if left == 0 {
            fence(Ordering::Acquire);
            drop(Box::from_raw(this));
        }
        left
    }

    unsafe extern "system" fn invoke(this: Raw, first: Raw, second: Raw) -> i32 {
        match ((*this.cast::<Self>()).run)(first, second) {
            Ok(()) => 0,
            Err(error) => error.raw_os_error().unwrap_or(E_FAIL),
        }
    }
}

/// The object that a handler was called with.
pub unsafe fn borrow<T: Output<Raw = Raw> + Clone>(object: Raw) -> Result<T> {
    let object = T::take(object)?;
    // The caller keeps its reference, so this one has to be counted as well.
    std::mem::forget(object.clone());
    Ok(object)
}

/// Starts WebView2 with its data in the folder `profile`, as Microsoft's loader library does:
/// the registry says where the runtime is, and its DLL creates the environment.
pub unsafe fn create_environment(profile: Wide, created: &Object) -> Result<()> {
    type Create = unsafe extern "system" fn(bool, i32, Wide, Raw, Raw) -> i32;
    const CREATE: &CStr = c"CreateWebViewEnvironmentWithOptionsInternal";
    const DLL: &str = if cfg!(target_arch = "aarch64") {
        r"\EBWebView\arm64\EmbeddedBrowserWebView.dll"
    } else {
        r"\EBWebView\x64\EmbeddedBrowserWebView.dll"
    };
    // ponytail: only the installed runtime, which Edge's updater keeps this key for. The loader
    // also takes a folder with another one; pass that here if the app should ship its own.
    let key =
        wide(r"SOFTWARE\Microsoft\EdgeUpdate\ClientState\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}");
    let name = wide("EBWebView");
    let mut folder = [0u16; 1024];
    let mut read = |root| {
        let mut size = size_of_val(&folder) as u32;
        let flags = RRF_RT_REG_SZ | RRF_SUBKEY_WOW6432KEY;
        let folder = folder.as_mut_ptr().cast();
        let (key, name) = (key.as_ptr(), name.as_ptr());
        RegGetValueW(root, key, name, flags, null_mut(), folder, &mut size)
    };
    // It is installed for everyone, or else for this user.
    if read(HKEY_LOCAL_MACHINE) != 0 {
        let code = read(HKEY_CURRENT_USER);
        if code != 0 {
            return Err(Error::from_raw_os_error(code));
        }
    }
    let mut path = folder
        .split(|&unit| unit == 0)
        .next()
        .unwrap_or_default()
        .to_vec();
    path.extend(wide(DLL));
    let library = found(LoadLibraryW(path.as_ptr()))?;
    let create = found(GetProcAddress(library, CREATE.as_ptr().cast()))?;
    let create = transmute::<Raw, Create>(create);
    check(create(true, 0, profile, null_mut(), created.raw()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::rc::Rc;

    #[test]
    fn text_is_widened() {
        for text in ["", "short", &"a".repeat(100), &"é".repeat(40), "日本😀"] {
            for before in 0..33 {
                let text = "x".repeat(before) + text;
                let expected: Vec<_> = text.encode_utf16().chain([0]).collect();
                assert_eq!(wide(&text), expected);
            }
        }
    }

    #[test]
    fn handlers_live_as_long_as_their_references() {
        let alive = Rc::new(());
        let inside = alive.clone();
        let object = handler(MESSAGE_RECEIVED, move |_, _| {
            assert_eq!(Rc::strong_count(&inside), 2);
            Err(Error::from_raw_os_error(E_POINTER))
        });
        // SAFETY: the object is a handler until its last reference goes.
        unsafe {
            assert!(object.cast(&FILE).is_err());
            let same = object.cast(&MESSAGE_RECEIVED).unwrap();
            let borrowed: Object = borrow(same.raw()).unwrap();
            drop((object, same));
            let invoke: unsafe extern "system" fn(Raw, Raw, Raw) -> i32 =
                transmute(borrowed.method(3));
            assert_eq!(invoke(borrowed.raw(), null_mut(), null_mut()), E_POINTER);
        }
        assert_eq!(Rc::strong_count(&alive), 1);
    }
}
