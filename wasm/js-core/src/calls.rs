//! What the code of [`export!`](crate::export) uses, and JavaScript functions.

use std::fmt::Display;
use std::io;
use std::mem::MaybeUninit;

#[link(wasm_import_module = "js")]
unsafe extern "C" {
    safe fn fail(text: *const u8, length: usize);
    safe fn give_flag(value: bool);
    safe fn give_text(text: *const u8, length: usize);
    safe fn give_bytes(bytes: *const u8, length: usize);
    safe fn give_floats(floats: *const f64, count: usize);

    safe fn call_read(function: u32, offset: f64, bytes: *mut u8, length: usize) -> bool;
    safe fn call_bytes(function: u32, bytes: *const u8, length: usize) -> bool;
    safe fn call_text(function: u32, text: *const u8, length: usize, number: f64) -> bool;
    safe fn call(function: u32) -> bool;
    safe fn release(function: u32);
}

/// A type that JavaScript has pointers to.
pub trait Object {}

/// # Safety
/// `raw` must be what a constructor returned, or null after `free`, and not be in use.
pub unsafe fn object<'a, T: Object>(raw: *mut T) -> &'a mut T {
    // SAFETY: see above.
    unsafe { raw.as_mut() }.expect("the object was freed")
}

pub trait Argument: Sized {
    type Raw;
    /// Owns what the argument refers to.
    type Held;

    /// # Safety
    /// `raw` must come from `core.ts`.
    unsafe fn hold(raw: Self::Raw) -> Self::Held;

    /// # Safety
    /// Must be called once, and `held` must outlive the result.
    unsafe fn get(held: &mut Self::Held) -> Self;
}

pub trait Return {
    type Raw: Default;

    fn give(self) -> Self::Raw;
}

macro_rules! numbers {
    ($($type:ident as $raw:ident),*) => { $(
        impl Argument for $type {
            type Raw = $raw;
            type Held = $type;

            unsafe fn hold(raw: $raw) -> $type {
                raw as $type
            }

            unsafe fn get(held: &mut $type) -> $type {
                *held
            }
        }

        impl Return for $type {
            // An integer result would be signed in JavaScript.
            type Raw = f64;

            fn give(self) -> f64 {
                self as f64
            }
        }
    )* };
}

numbers!(
    u8 as u32,
    u32 as u32,
    usize as usize,
    f32 as f32,
    f64 as f64
);

impl Argument for bool {
    type Raw = u32;
    type Held = bool;

    unsafe fn hold(raw: u32) -> bool {
        raw != 0
    }

    unsafe fn get(held: &mut bool) -> bool {
        *held
    }
}

/// Bytes that JavaScript wrote after `alloc`: how many there are, and from the second word on
/// the bytes.
pub struct Buffer(*mut [MaybeUninit<u64>]);

fn words(size: usize) -> usize {
    1 + size.div_ceil(8)
}

#[unsafe(no_mangle)]
extern "C" fn alloc(size: usize) -> *mut u64 {
    let mut words = Box::new_uninit_slice(words(size));
    words[0].write(size as u64);
    Box::into_raw(words).cast()
}

impl Buffer {
    /// # Safety
    /// `start` must come from `alloc`, and all bytes must be written.
    unsafe fn new(start: *mut u64) -> Buffer {
        // SAFETY: `alloc` wrote the size to the first word.
        let size = unsafe { *start } as usize;
        Buffer(std::ptr::slice_from_raw_parts_mut(
            start.cast(),
            words(size),
        ))
    }

    fn bytes<'a>(&self) -> &'a [u8] {
        // SAFETY: see `new`.
        unsafe {
            let start = self.0.cast::<u64>();
            std::slice::from_raw_parts(start.add(1).cast(), *start as usize)
        }
    }
}

impl Drop for Buffer {
    fn drop(&mut self) {
        // SAFETY: `alloc` made the box, which nothing else owns.
        drop(unsafe { Box::from_raw(self.0) });
    }
}

macro_rules! buffers {
    ($($type:ty: |$bytes:ident| $value:expr),*) => { $(
        impl<'a> Argument for &'a $type {
            type Raw = *mut u64;
            type Held = Buffer;

            unsafe fn hold(raw: *mut u64) -> Buffer {
                unsafe { Buffer::new(raw) }
            }

            unsafe fn get(held: &mut Buffer) -> &'a $type {
                let $bytes = held.bytes();
                // SAFETY: JavaScript passes what this type expects: UTF-8, or numbers that the
                // buffer is aligned for.
                unsafe { $value }
            }
        }
    )* };
}

buffers!(
    [u8]: |bytes| std::slice::from_raw_parts(bytes.as_ptr(), bytes.len()),
    [u32]: |bytes| std::slice::from_raw_parts(bytes.as_ptr().cast(), bytes.len() / 4),
    str: |bytes| std::str::from_utf8_unchecked(bytes)
);

/// JavaScript gives the object away.
impl<T: Object> Argument for T {
    type Raw = *mut T;
    type Held = *mut T;

    unsafe fn hold(raw: *mut T) -> *mut T {
        assert!(!raw.is_null(), "the object was freed");
        raw
    }

    unsafe fn get(held: &mut *mut T) -> T {
        // SAFETY: a constructor returned it, and JavaScript does not use it again.
        unsafe { *Box::from_raw(*held) }
    }
}

impl<T: Object> Return for T {
    type Raw = usize;

    fn give(self) -> usize {
        Box::into_raw(Box::new(self)) as usize
    }
}

impl Return for () {
    type Raw = ();

    fn give(self) {}
}

impl Return for bool {
    type Raw = ();

    fn give(self) {
        give_flag(self);
    }
}

impl Return for String {
    type Raw = ();

    fn give(self) {
        give_text(self.as_ptr(), self.len());
    }
}

impl Return for &str {
    type Raw = ();

    fn give(self) {
        give_text(self.as_ptr(), self.len());
    }
}

impl Return for Vec<u8> {
    type Raw = ();

    fn give(self) {
        give_bytes(self.as_ptr(), self.len());
    }
}

impl Return for Vec<f64> {
    type Raw = ();

    fn give(self) {
        give_floats(self.as_ptr(), self.len());
    }
}

/// `None` is `undefined`.
impl<T: Return<Raw = ()>> Return for Option<T> {
    type Raw = ();

    fn give(self) {
        if let Some(value) = self {
            value.give();
        }
    }
}

/// An error is thrown.
impl<T: Return, E: Display> Return for Result<T, E> {
    type Raw = T::Raw;

    fn give(self) -> T::Raw {
        match self {
            Ok(value) => value.give(),
            Err(error) => {
                let text = error.to_string();
                fail(text.as_ptr(), text.len());
                T::Raw::default()
            }
        }
    }
}

/// A JavaScript function. An exception from it becomes an error here, and the exported function
/// that is running throws it again when it returns.
pub struct Function(u32);

impl Argument for Function {
    type Raw = u32;
    type Held = u32;

    unsafe fn hold(raw: u32) -> u32 {
        raw
    }

    unsafe fn get(held: &mut u32) -> Function {
        Function(*held)
    }
}

impl Drop for Function {
    fn drop(&mut self) {
        release(self.0);
    }
}

fn outcome(is_done: bool) -> io::Result<()> {
    match is_done {
        true => Ok(()),
        false => Err(io::Error::other("A callback failed")),
    }
}

impl Function {
    /// Calls it with an offset and the bytes that it has to fill.
    pub fn read(&self, offset: u64, bytes: &mut [u8]) -> io::Result<()> {
        let (start, length) = (bytes.as_mut_ptr(), bytes.len());
        outcome(call_read(self.0, offset as f64, start, length))
    }

    /// Calls it with bytes that it can only use until it returns.
    pub fn bytes(&self, bytes: &[u8]) -> io::Result<()> {
        outcome(call_bytes(self.0, bytes.as_ptr(), bytes.len()))
    }

    pub fn text(&self, text: &str, number: u64) -> io::Result<()> {
        outcome(call_text(self.0, text.as_ptr(), text.len(), number as f64))
    }

    pub fn call(&self) -> io::Result<()> {
        outcome(call(self.0))
    }
}
