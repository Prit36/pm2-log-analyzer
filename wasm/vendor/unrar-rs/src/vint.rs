//! Variable-length integer (vint) decoder for RAR5.
//!
//! RAR5 uses vints to encode integers up to 64 bits. Each byte contributes
//! 7 data bits (bits 0-6); bit 7 is a continuation flag (1 = more bytes follow).
//! Maximum encoding length is 10 bytes.

use std::io::Read;

use crate::error::{RarError, RarResult};

/// Maximum number of bytes a vint can occupy.
const VINT_MAX_BYTES: usize = 10;

/// Read a vint from a byte slice, returning (value, bytes_consumed).
pub fn read_vint(data: &[u8]) -> RarResult<(u64, usize)> {
    let mut result: u64 = 0;
    let mut shift: u32 = 0;

    for (i, &byte) in data.iter().enumerate().take(VINT_MAX_BYTES) {
        let value_bits = (byte & 0x7F) as u64;
        result |= value_bits << shift;
        shift += 7;

        if byte & 0x80 == 0 {
            // No continuation bit - done
            return Ok((result, i + 1));
        }

        if i == VINT_MAX_BYTES - 1 {
            // We've consumed the maximum bytes and still have continuation
            return Err(RarError::InvalidVint { offset: 0 });
        }
    }

    // Not enough data
    Err(RarError::TruncatedHeader { offset: 0 })
}

/// Read a vint from a reader, returning (value, bytes_consumed).
pub fn read_vint_from<R: Read>(reader: &mut R) -> RarResult<(u64, usize)> {
    let mut result: u64 = 0;
    let mut shift: u32 = 0;
    let mut buf = [0u8; 1];

    for i in 0..VINT_MAX_BYTES {
        reader.read_exact(&mut buf).map_err(|e| {
            if e.kind() == std::io::ErrorKind::UnexpectedEof {
                RarError::TruncatedHeader { offset: 0 }
            } else {
                RarError::Io(e)
            }
        })?;

        let byte = buf[0];
        let value_bits = (byte & 0x7F) as u64;
        result |= value_bits << shift;
        shift += 7;

        if byte & 0x80 == 0 {
            return Ok((result, i + 1));
        }

        if i == VINT_MAX_BYTES - 1 {
            return Err(RarError::InvalidVint { offset: 0 });
        }
    }

    Err(RarError::TruncatedHeader { offset: 0 })
}

/// Read a vint whose damage must not fail the header: a value that is cut off
/// or too long reads as 0. Returns the bytes looked at.
pub fn read_vint_lossy(data: &[u8]) -> (u64, usize) {
    let mut result = 0u64;
    let mut read = 0usize;
    for shift in (0..64).step_by(7) {
        let Some(&byte) = data.get(read) else {
            return (0, read);
        };
        read += 1;
        result += u64::from(byte & 0x7f) << shift;
        if byte & 0x80 == 0 {
            return (result, read);
        }
    }
    (0, read)
}
