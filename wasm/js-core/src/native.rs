//! JavaScript functions for native tests, where they are closures.

use std::io;

/// How Rust called a [`Function`].
pub enum Call<'a> {
    Read { offset: u64, bytes: &'a mut [u8] },
    Bytes(&'a [u8]),
    Text(&'a str, u64),
    Plain,
}

pub struct Function(Box<dyn Fn(Call) -> io::Result<()> + Send>);

impl Function {
    pub fn new(function: impl Fn(Call) -> io::Result<()> + Send + 'static) -> Function {
        Function(Box::new(function))
    }

    pub fn read(&self, offset: u64, bytes: &mut [u8]) -> io::Result<()> {
        (self.0)(Call::Read { offset, bytes })
    }

    pub fn bytes(&self, bytes: &[u8]) -> io::Result<()> {
        (self.0)(Call::Bytes(bytes))
    }

    pub fn text(&self, text: &str, number: u64) -> io::Result<()> {
        (self.0)(Call::Text(text, number))
    }

    pub fn call(&self) -> io::Result<()> {
        (self.0)(Call::Plain)
    }
}
