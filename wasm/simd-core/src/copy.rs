//! Repeating earlier output, as every LZ decoder does.

/// Per distance in bytes: which of the last 16 bytes the next 16 repeat.
static REPEATED: [[u8; 16]; 16] = {
    let mut table = [[0; 16]; 16];
    let mut dist = 1;
    while dist < 16 {
        let mut at = 0;
        while at < 16 {
            table[dist][at] = (16 - dist + at % dist) as u8;
            at += 1;
        }
        dist += 1;
    }
    table
};

/// The bytes at `indexes`, which are below 16.
#[inline(always)]
pub fn shuffle(bytes: [u8; 16], indexes: &[u8; 16]) -> [u8; 16] {
    #[cfg(all(target_arch = "x86_64", target_feature = "ssse3"))]
    // SAFETY: the build targets the instruction, and the types have the same size.
    unsafe {
        use std::arch::x86_64::{__m128i, _mm_shuffle_epi8};
        let vector = |bytes| std::mem::transmute::<[u8; 16], __m128i>(bytes);
        std::mem::transmute(_mm_shuffle_epi8(vector(bytes), vector(*indexes)))
    }
    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    // SAFETY: the types have the same size.
    unsafe {
        use std::arch::wasm32::{u8x16_swizzle, v128};
        let vector = |bytes| std::mem::transmute::<[u8; 16], v128>(bytes);
        std::mem::transmute(u8x16_swizzle(vector(bytes), vector(*indexes)))
    }
    #[cfg(not(any(
        all(target_arch = "x86_64", target_feature = "ssse3"),
        all(target_arch = "wasm32", target_feature = "simd128")
    )))]
    indexes.map(|index| bytes[usize::from(index)])
}

/// How many symbols [`copy_match`] may write past the end of a copy.
pub const COPY_SLACK: usize = 64;

/// Copies `len` symbols of one or two bytes from `dist` back to `dst`, which `before` symbols
/// precede. The ranges may overlap, so that the last `dist` symbols repeat.
///
/// # Safety
/// `dist` must be from 1 to `before`, and there must be room for the copy and [`COPY_SLACK`]
/// symbols.
#[inline(always)]
pub unsafe fn copy_match<T: Copy>(dst: *mut T, before: usize, dist: usize, len: usize) {
    // SAFETY: see above; each load reads only symbols written before it.
    unsafe {
        let wide = 32 / size_of::<T>();
        if dist >= wide {
            let copy = |at: usize| {
                let to = dst.add(at);
                std::ptr::copy_nonoverlapping(to.sub(dist), to, wide);
            };
            // Most matches are no longer than this. Always copying it all is faster than
            // mispredicting how much of it one needs.
            let mut at = 0;
            while at < COPY_SLACK {
                copy(at);
                at += wide;
            }
            while at < len {
                copy(at);
                at += wide;
            }
            return;
        }
        let half = wide / 2;
        if dist >= half {
            let mut at = 0;
            while at < len {
                let to = dst.add(at);
                std::ptr::copy_nonoverlapping(to.sub(dist), to, half);
                at += half;
            }
        } else if before >= half {
            let last = dst.sub(half).cast::<[u8; 16]>().read_unaligned();
            let next = shuffle(last, &REPEATED[dist * size_of::<T>()]);
            // As many as fit of the whole runs.
            let step = half - half % dist;
            let mut at = 0;
            while at < len {
                dst.add(at).cast::<[u8; 16]>().write_unaligned(next);
                at += step;
            }
        } else {
            for at in 0..len {
                *dst.add(at) = *dst.add(at).sub(dist);
            }
        }
    }
}
