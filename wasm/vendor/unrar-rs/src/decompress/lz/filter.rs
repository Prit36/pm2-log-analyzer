//! RAR5 post-decompression filters.
//!
//! RAR5 uses fixed filter types (no VM) applied to specific byte ranges
//! of the decompressed output. Filters reverse transformations that were applied
//! during compression to improve redundancy for specific data patterns.

use memchr::{memchr, memchr2};

/// RAR5 filter types.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FilterType {
    Delta,
    E8,
    E8E9,
    Arm,
    /// Unknown filter types consume the covered block without writing
    /// transformed bytes and let the final CRC report corruption.
    Unsupported(u8),
}

impl FilterType {
    /// Parse a filter type from its 3-bit code.
    pub fn from_code(code: u8) -> Self {
        match code {
            0 => FilterType::Delta,
            1 => FilterType::E8,
            2 => FilterType::E8E9,
            3 => FilterType::Arm,
            _ => FilterType::Unsupported(code),
        }
    }

    pub fn emits_output(self) -> bool {
        !matches!(self, FilterType::Unsupported(_))
    }
}

/// A filter that is pending application to a range of output bytes.
#[derive(Debug, Clone)]
pub struct PendingFilter {
    /// The type of filter to apply.
    pub filter_type: FilterType,
    /// Absolute byte offset in the output where this filter's block starts.
    pub block_start: u64,
    /// Length of the filter block in bytes.
    pub block_length: usize,
    /// Number of channels for DELTA filter (1-32).
    pub channels: u8,
}

/// Add a pending RAR5 filter, keeping the queue ordered by `block_start`.
///
/// Descriptors arrive in near-monotonic order — a filter's start is the current
/// output position plus a non-negative delta — so the common case is a plain
/// append and the fix-up walk stops after one comparison. Keeping the queue
/// sorted here means the flush path never has to sort it.
pub(crate) fn push_pending_filter(filters: &mut Vec<PendingFilter>, filter: PendingFilter) {
    let position = filters
        .iter()
        .rposition(|pending| pending.block_start <= filter.block_start)
        .map_or(0, |index| index + 1);
    if position == filters.len() {
        filters.push(filter);
    } else {
        filters.insert(position, filter);
    }
}

/// Apply the DELTA filter in-place.
///
/// RAR5 stores bytes from the same channel in contiguous groups, so decoding
/// must both reverse the subtractive delta and de-interleave the channels.
pub fn apply_delta(data: &mut [u8], channels: u8) {
    let ch = channels as usize;
    if ch == 0 {
        return;
    }

    let src = data.to_vec();
    let mut src_pos = 0usize;
    for channel in 0..ch {
        let mut prev = 0u8;
        let mut dest = channel;
        // The channels partition 0..len by residue class, so the writes consume
        // exactly `src.len()` source bytes; only the dest bound can terminate.
        while dest < data.len() {
            prev = prev.wrapping_sub(src[src_pos]);
            data[dest] = prev;
            src_pos += 1;
            dest += ch;
        }
    }
}

/// Apply the E8 filter in-place (x86 CALL instruction fixup).
///
/// Scans for 0xE8 bytes and converts absolute addresses back to relative.
/// `file_offset` is the absolute position in the output stream where this
/// block starts.
pub fn apply_e8(data: &mut [u8], file_offset: u64) {
    apply_e8e9_inner(data, X86FilterOffsetMode::Rar5 { file_offset }, false);
}

/// Apply the E8E9 filter in-place (x86 CALL + JMP instruction fixup).
///
/// Same as E8 but also processes 0xE9 (JMP) instructions.
pub fn apply_e8e9(data: &mut [u8], file_offset: u64) {
    apply_e8e9_inner(data, X86FilterOffsetMode::Rar5 { file_offset }, true);
}

pub(crate) fn apply_rar4_e8(data: &mut [u8], file_offset: u32) {
    apply_e8e9_inner(data, X86FilterOffsetMode::Rar4 { file_offset }, false);
}

pub(crate) fn apply_rar4_e8e9(data: &mut [u8], file_offset: u32) {
    apply_e8e9_inner(data, X86FilterOffsetMode::Rar4 { file_offset }, true);
}

#[derive(Clone, Copy)]
enum X86FilterOffsetMode {
    Rar5 { file_offset: u64 },
    Rar4 { file_offset: u32 },
}

impl X86FilterOffsetMode {
    #[inline]
    fn address_offset(self, address_start: usize) -> u32 {
        const FILE_SIZE: u32 = 0x01_00_00_00;

        match self {
            Self::Rar5 { file_offset } => (address_start as u64 + file_offset) as u32 % FILE_SIZE,
            Self::Rar4 { file_offset } => file_offset.wrapping_add(address_start as u32),
        }
    }
}

/// Shared implementation for E8 and E8E9 filters.
///
/// Uses `memchr`'s portable safe API for candidate search. Any SIMD dispatch
/// happens inside `memchr` behind its runtime CPU feature checks and fallback.
fn apply_e8e9_inner(data: &mut [u8], offset_mode: X86FilterOffsetMode, include_e9: bool) {
    const FILE_SIZE: u32 = 0x01_00_00_00;
    if data.len() < 5 {
        return;
    }

    let last_start = data.len() - 4;
    let mut i = 0usize;
    while i < last_start {
        let rel = if include_e9 {
            memchr2(0xE8, 0xE9, &data[i..last_start])
        } else {
            memchr(0xE8, &data[i..last_start])
        };
        let Some(found) = rel else {
            break;
        };

        i += found;

        let addr = u32::from_le_bytes([data[i + 1], data[i + 2], data[i + 3], data[i + 4]]);
        let offset = offset_mode.address_offset(i + 1);

        if addr & 0x8000_0000 != 0 {
            if addr.wrapping_add(offset) & 0x8000_0000 == 0 {
                let bytes = addr.wrapping_add(FILE_SIZE).to_le_bytes();
                data[i + 1..i + 5].copy_from_slice(&bytes);
            }
        } else if addr.wrapping_sub(FILE_SIZE) & 0x8000_0000 != 0 {
            let bytes = addr.wrapping_sub(offset).to_le_bytes();
            data[i + 1..i + 5].copy_from_slice(&bytes);
        }

        i += 5;
    }
}

/// Apply the ARM filter in-place (ARM BL instruction fixup).
///
/// Scans for ARM BL instructions at 4-byte aligned positions and converts
/// absolute branch targets back to relative offsets.
pub fn apply_arm(data: &mut [u8], file_offset: u64) {
    if data.len() < 4 {
        return;
    }

    let mut i = 0usize;
    while i + 3 < data.len() {
        if data[i + 3] == 0xEB {
            // Extract 24-bit signed offset from bytes [i..i+3].
            let b0 = data[i] as u32;
            let b1 = data[i + 1] as u32;
            let b2 = data[i + 2] as u32;
            let offset = b0 | (b1 << 8) | (b2 << 16);

            // RAR truncates WrittenFileSize to uint and relies on wraparound
            // (unpack50.cpp:477); a checked add would panic in debug builds
            // for outputs crossing 4 GiB.
            let cur_pos = (file_offset as u32).wrapping_add(i as u32) / 4;
            let relative = offset.wrapping_sub(cur_pos) & 0x00FF_FFFF;

            data[i] = relative as u8;
            data[i + 1] = (relative >> 8) as u8;
            data[i + 2] = (relative >> 16) as u8;
        }
        i += 4;
    }
}
