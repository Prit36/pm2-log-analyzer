//! Files as memory.

use std::ffi::c_void;
use std::fs::File;
use std::io;
use std::ops::Deref;
use std::os::windows::io::AsRawHandle;
use std::ptr;

const PAGE_READONLY: u32 = 2;
const FILE_MAP_READ: u32 = 4;

#[link(name = "kernel32")]
unsafe extern "system" {
    fn CreateFileMappingW(
        file: *mut c_void,
        attributes: *const c_void,
        protection: u32,
        size_high: u32,
        size_low: u32,
        name: *const u16,
    ) -> *mut c_void;
    fn MapViewOfFile(
        mapping: *mut c_void,
        access: u32,
        offset_high: u32,
        offset_low: u32,
        length: usize,
    ) -> *mut c_void;
    fn UnmapViewOfFile(address: *const c_void) -> i32;
    fn CloseHandle(handle: *mut c_void) -> i32;
}

/// The bytes a file has when it is opened. Windows keeps others from truncating it meanwhile,
/// but not from writing to it.
pub struct FileMap {
    start: *const u8,
    length: usize,
}

// SAFETY: the memory is only read, and stays until the map is dropped.
unsafe impl Send for FileMap {}
unsafe impl Sync for FileMap {}

impl FileMap {
    pub fn new(file: &File) -> io::Result<Self> {
        let length = usize::try_from(file.metadata()?.len()).map_err(io::Error::other)?;
        if length == 0 {
            // Windows maps no empty file.
            return Ok(Self {
                start: ptr::null(),
                length,
            });
        }
        unsafe {
            let mapping = CreateFileMappingW(
                file.as_raw_handle(),
                ptr::null(),
                PAGE_READONLY,
                0,
                0,
                ptr::null(),
            );
            if mapping.is_null() {
                return Err(io::Error::last_os_error());
            }
            let start = MapViewOfFile(mapping, FILE_MAP_READ, 0, 0, length);
            let error = io::Error::last_os_error();
            // The view keeps the mapping.
            CloseHandle(mapping);
            if start.is_null() {
                return Err(error);
            }
            Ok(Self {
                start: start.cast(),
                length,
            })
        }
    }
}

impl Deref for FileMap {
    type Target = [u8];

    fn deref(&self) -> &[u8] {
        if self.length == 0 {
            return &[];
        }
        unsafe { std::slice::from_raw_parts(self.start, self.length) }
    }
}

/// Unmapping takes a few ms per 100 MB that were read, so nobody waits for more than this.
const QUICK: usize = 1 << 20;

impl Drop for FileMap {
    fn drop(&mut self) {
        if self.length == 0 {
            return;
        }
        let start = self.start as usize;
        // SAFETY: this is the only owner of the view.
        let unmap = move || unsafe { UnmapViewOfFile(start as *const c_void) };
        if self.length <= QUICK || std::thread::Builder::new().spawn(unmap).is_err() {
            unmap();
        }
    }
}
