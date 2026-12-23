//! Numbers as the shortest decimal text that reads back as the same number.

/// Where a number is written: at the start, with scratch space after it. Every function here
/// returns how many bytes the number took, which is 24 at most.
pub type Room = [u8; ROOM];
pub const ROOM: usize = 40;

/// Writes the sign, and returns where the digits go.
#[inline(always)]
fn put_sign(room: &mut Room, negative: bool) -> usize {
    room[0] = b'-';
    usize::from(negative)
}

/// Copies `bytes` to `at`. All digits are put together in registers and written once:
/// reading back or moving what was just written would stall.
#[inline(always)]
fn put<const N: usize>(room: &mut Room, at: usize, bytes: [u8; N]) {
    room[at..][..N].copy_from_slice(&bytes);
}

const ASCII: u64 = u64::from_ne_bytes([b'0'; 8]);
const EIGHT_DIGITS: u64 = 100_000_000;

/// The digits of a number below 10^8, one per byte, the first in the lowest.
#[inline(always)]
fn eight_digits(value: u64) -> u64 {
    // Multiplying by a rounded inverse divides exactly in these ranges.
    let fours = (value * 3_518_437_209) >> 45;
    let fours = fours | (value - fours * 10_000) << 32;
    let high = ((fours * 10_486) >> 20) & 0x7F_0000_007F;
    let twos = high | (fours - high * 100) << 16;
    let high = ((twos * 103) >> 10) & 0x000F_000F_000F_000F;
    high | (twos - high * 10) << 8
}

/// The digits of two numbers below 10^8, like [`eight_digits`].
#[cfg(not(target_arch = "x86_64"))]
#[inline(always)]
fn sixteen_digits(high: u64, low: u64) -> [u64; 2] {
    [eight_digits(high), eight_digits(low)]
}

#[cfg(target_arch = "x86_64")]
#[inline(always)]
fn sixteen_digits(high: u64, low: u64) -> [u64; 2] {
    use std::arch::x86_64::*;
    let fours = |value: u64| {
        let fours = (value * 3_518_437_209) >> 45;
        (fours | (value - fours * 10_000) << 32) as i64
    };
    // SAFETY: every x86-64 processor has these instructions, and the types have the same size.
    unsafe {
        let fours = _mm_set_epi64x(fours(low), fours(high));
        let high = _mm_srli_epi16(_mm_mulhi_epu16(fours, _mm_set1_epi16(5243)), 3);
        let low = _mm_sub_epi16(fours, _mm_mullo_epi16(high, _mm_set1_epi16(100)));
        let twos = _mm_or_si128(high, _mm_slli_epi32(low, 16));
        let high = _mm_srli_epi16(_mm_mullo_epi16(twos, _mm_set1_epi16(103)), 10);
        let low = _mm_sub_epi16(twos, _mm_mullo_epi16(high, _mm_set1_epi16(10)));
        std::mem::transmute(_mm_or_si128(high, _mm_slli_epi16(low, 8)))
    }
}

#[inline]
pub fn put_integer(room: &mut Room, value: i64) -> usize {
    let at = put_sign(room, value < 0);
    put_digits(room, at, value.unsigned_abs())
}

#[inline]
pub fn put_unsigned(room: &mut Room, value: u64) -> usize {
    put_digits(room, 0, value)
}

/// Writes `value` at `at` and returns where it ends.
#[inline(always)]
fn put_digits(room: &mut Room, at: usize, value: u64) -> usize {
    if value < EIGHT_DIGITS {
        let digits = eight_digits(value);
        let zeros = (digits | 1 << 56).trailing_zeros() / 8;
        put(room, at, ((digits | ASCII) >> (zeros * 8)).to_le_bytes());
        at + 8 - zeros as usize
    } else {
        put_many_digits(room, at, value)
    }
}

#[inline(never)]
fn put_many_digits(room: &mut Room, at: usize, value: u64) -> usize {
    let at = put_digits(room, at, value / EIGHT_DIGITS);
    let digits = eight_digits(value % EIGHT_DIGITS);
    put(room, at, (digits | ASCII).to_le_bytes());
    at + 8
}

/// `value` must be finite.
#[inline]
pub fn put_float(room: &mut Room, value: f64) -> usize {
    let bits = value.to_bits();
    let at = put_sign(room, bits >> 63 != 0);
    let fraction = bits & ((1 << 52) - 1);
    put_decimal(room, at, fraction, (bits >> 52 & 0x7FF) as i32, 52)
}

/// `value` must be finite. Has fewer digits than the same number as an `f64`.
#[inline]
pub fn put_float32(room: &mut Room, value: f32) -> usize {
    let bits = value.to_bits();
    let at = put_sign(room, bits >> 31 != 0);
    let fraction = u64::from(bits & ((1 << 23) - 1));
    put_decimal(room, at, fraction, (bits >> 23 & 0xFF) as i32, 23)
}

/// Writes the number whose IEEE 754 fields these are at `at`, and returns where it ends.
#[inline(always)]
fn put_decimal(
    room: &mut Room,
    at: usize,
    fraction: u64,
    biased: i32,
    fraction_bits: i32,
) -> usize {
    // The number is `significand * 2^exponent`.
    let bias = if fraction_bits == 52 { 1075 } else { 150 };
    let (significand, exponent) = match biased {
        0 => (fraction, 1 - bias),
        _ => (fraction | 1 << fraction_bits, biased - bias),
    };
    if significand == 0 {
        return put_digits(room, at, 0);
    }
    // All digits of a whole number below 2^53 are as good as its shortest form.
    if (-fraction_bits..=0).contains(&exponent) && significand & ((1 << -exponent) - 1) == 0 {
        return put_digits(room, at, significand >> -exponent);
    }
    let (digits, power) = shortest(significand, exponent, fraction == 0 && biased > 1);

    // Shift the digits up until there are 17, and split off the first. Only an `f32` or a
    // number next to zero has fewer than 16.
    let (digits, missing) = if digits >= TENS[15] {
        let missing = digits < TENS[16];
        let more = std::hint::select_unpredictable(missing, digits * 10, digits);
        (more, u32::from(missing))
    } else {
        let missing = 16 - digits.ilog10();
        (digits * TENS[missing as usize], missing)
    };
    let nine = digits / EIGHT_DIGITS;
    let (first, middle) = (nine / EIGHT_DIGITS, nine % EIGHT_DIGITS);
    let [middle, last] = sixteen_digits(middle, digits - nine * EIGHT_DIGITS);
    let count = match last {
        0 => 9 - middle.leading_zeros() as usize / 8,
        _ => 17 - last.leading_zeros() as usize / 8,
    };
    let first = b'0' + first as u8;
    let (middle, last) = (middle | ASCII, last | ASCII);

    // How many digits belong before the point. Far from 1, an exponent says where it is.
    let whole = 17 - missing as i32 + power;
    match whole {
        1..=16 => {
            let whole = whole as usize;
            room[at] = first;
            if whole <= 8 {
                put_with_point(room, at + 1, middle, whole - 1);
                put(room, at + 10, last.to_le_bytes());
            } else {
                put(room, at + 1, middle.to_le_bytes());
                put_with_point(room, at + 9, last, whole - 9);
            }
            if count <= whole {
                at + whole
            } else {
                at + count + 1
            }
        }
        -4..=0 => {
            put(room, at, *b"0.000000");
            let at = at + 2 + whole.unsigned_abs() as usize;
            room[at] = first;
            put(room, at + 1, middle.to_le_bytes());
            put(room, at + 9, last.to_le_bytes());
            at + count
        }
        _ => {
            room[at] = first;
            room[at + 1] = b'.';
            put(room, at + 2, middle.to_le_bytes());
            put(room, at + 10, last.to_le_bytes());
            let at = if count > 1 { at + count + 1 } else { at + 1 };
            room[at] = b'e';
            room[at + 1] = b'-';
            let at = at + 1 + usize::from(whole < 1);
            put_digits(room, at, u64::from((whole - 1).unsigned_abs()))
        }
    }
}

/// Writes eight digits, with a point after the first ones of them.
#[inline(always)]
fn put_with_point(room: &mut Room, at: usize, digits: u64, before: usize) {
    let shift = before as u32 * 8;
    let front = (1 << shift) - 1;
    let after = (digits & !front) << 8;
    let eight = digits & front | u64::from(b'.') << shift | after;
    put(room, at, eight.to_le_bytes());
    room[at + 8] = (digits >> 56) as u8;
}

const TENS: [u64; 18] = {
    let mut tens = [1; 18];
    let mut power = 1;
    while power < tens.len() {
        tens[power] = tens[power - 1] * 10;
        power += 1;
    }
    tens
};

/// The digits and power of ten of the shortest decimal that reads back as
/// `significand * 2^exponent`, and the nearest one of that length. `narrow` when the next
/// number down is only half as far as the next one up. There are at most 17 digits, which may
/// end in zeros.
///
/// The number is scaled so that the space around it that reads back as it, one unit wide, is
/// between 0.1 and 1. Where a whole number lies in it, that is the shortest, and otherwise it
/// takes one more digit. (Raffaello Giulietti, "The Schubfach way to render doubles", and
/// Victor Zverovich, "Zmij")
#[inline]
fn shortest(significand: u64, exponent: i32, narrow: bool) -> (u64, i32) {
    // Bits before the point of `scaled`.
    const EXTRA: i32 = 9;
    // Floor of the logarithm of the distance between the neighbours, plus one.
    let power = ((exponent * 1_262_611 - if narrow { 524_031 } else { 0 }) >> 22) + 1;
    let shift = exponent + ((-power * 1_741_647) >> 19) + 1 + EXTRA;
    let factor = POWERS[(-power - LOWEST_POWER) as usize];
    let (factor, factor_low) = ((factor >> 64) as u64, factor as u64);
    let shifted = significand << shift;
    let low = wide_product(factor_low, shifted) >> 64;
    let scaled = wide_product(factor, shifted) + low;
    let whole = (scaled >> (64 + EXTRA)) as u64;
    let fraction = (scaled >> EXTRA) as u64;

    // Half a unit; both ends of the space belong to it if the significand is even.
    let even = 1 - (significand & 1);
    let above = (factor >> (EXTRA + 1 - shift)) + even;
    let under = if narrow { above >> 1 } else { above };
    let up = fraction.overflowing_add(above).1;
    let down = fraction < under;
    let tenths =
        |fraction: u64, round: u64| ((wide_product(fraction, 10) + u128::from(round)) >> 64) as u64;
    let mut digit = tenths(fraction, (1 << 63) + 6);
    if fraction == 1 << 62 {
        // 2.5 is as close to 2, which is even.
        digit = 2;
    }
    if narrow && !down {
        digit = digit.max(tenths(fraction - under, u64::MAX));
    }
    // Which one it is cannot be predicted, so both are worked out instead of jumping.
    let digit = std::hint::select_unpredictable(up | down, u64::from(up) * 10, digit);
    (whole * 10 + digit, power - 1)
}

#[inline(always)]
fn wide_product(a: u64, b: u64) -> u128 {
    if !cfg!(target_arch = "wasm32") {
        return u128::from(a) * u128::from(b);
    }
    // Wasm has no such multiplication, and the compiler would call a slower function.
    const LOW: u64 = u32::MAX as u64;
    let (a_high, a_low, b_high, b_low) = (a >> 32, a & LOW, b >> 32, b & LOW);
    let low = a_low * b_low;
    let middle = a_high * b_low + (low >> 32);
    let other = a_low * b_high + (middle & LOW);
    let high = a_high * b_high + (middle >> 32) + (other >> 32);
    u128::from(high) << 64 | u128::from(other << 32 | low & LOW)
}

const LOWEST_POWER: i32 = -293;
const HIGHEST_POWER: i32 = 324;
/// Powers of ten, shifted to fill 128 bits and rounded up where that is not exact.
static POWERS: [u128; (HIGHEST_POWER - LOWEST_POWER + 1) as usize] = {
    /// 256 bits, the lowest first, so that rounding all steps never reaches the upper half.
    type Wide = [u64; 4];
    const fn upper(wide: Wide) -> u128 {
        (wide[3] as u128) << 64 | wide[2] as u128
    }
    /// Times 5, over the power of two that fills 256 bits again.
    const fn times_five(mut wide: Wide) -> Wide {
        let (mut carry, mut limb) = (0, 0);
        while limb < 4 {
            let product = wide[limb] as u128 * 5 + carry;
            wide[limb] = product as u64;
            carry = product >> 64;
            limb += 1;
        }
        let shift = 64 - (carry as u64).leading_zeros();
        while limb > 0 {
            limb -= 1;
            let whole = carry << 64 | wide[limb] as u128;
            carry = wide[limb] as u128;
            wide[limb] = (whole >> shift) as u64;
        }
        wide
    }
    /// Over 5, times the power of two that fills 256 bits again.
    const fn over_five(mut wide: Wide) -> Wide {
        let shift = if wide[3] >> 61 < 5 { 3 } else { 2 };
        let mut rest = (wide[3] >> (64 - shift)) as u128;
        let mut limb = 4;
        while limb > 0 {
            limb -= 1;
            let next = if limb > 0 { wide[limb - 1] } else { 0 };
            let shifted = wide[limb] << shift | next >> (64 - shift);
            let part = rest << 64 | shifted as u128;
            wide[limb] = (part / 5) as u64;
            rest = part % 5;
        }
        wide
    }
    const ONE: Wide = [0, 0, 0, 1 << 63];
    let mut powers = [0; (HIGHEST_POWER - LOWEST_POWER + 1) as usize];
    let mut wide = ONE;
    let mut power = 0;
    while power <= HIGHEST_POWER {
        // 5^55 is the last to fit in 128 bits.
        powers[(power - LOWEST_POWER) as usize] = upper(wide) + (power > 55) as u128;
        wide = times_five(wide);
        power += 1;
    }
    wide = ONE;
    power = 0;
    while power > LOWEST_POWER {
        wide = over_five(wide);
        power -= 1;
        powers[(power - LOWEST_POWER) as usize] = upper(wide) + 1;
    }
    powers
};

#[cfg(test)]
mod tests {
    use super::*;

    fn text(put: impl FnOnce(&mut Room) -> usize) -> String {
        let mut room = [0; ROOM];
        let length = put(&mut room);
        String::from_utf8(room[..length].into()).unwrap()
    }

    #[test]
    fn floats_read_back_and_are_shortest() {
        let mut state = 1u64;
        for round in 0..2_000_000 {
            state = state.wrapping_mul(0x5851_F42D_4C95_7F2D).wrapping_add(1);
            let random = state ^ state >> 29;
            let value = match round % 4 {
                0 => f64::from_bits(random),
                1 => (random >> 40) as f64 / 1000.0,
                2 => f64::from_bits(random & 0xFFF0_0000_0000_0000),
                _ => (random >> 11) as f64 / 3.0,
            };
            if !value.is_finite() {
                continue;
            }
            let written = text(|room| put_float(room, value));
            assert_eq!(written.parse(), Ok(value));
            let digits = |text: &str| {
                let mantissa = text.split('e').next().unwrap();
                let digits = mantissa
                    .trim_start_matches(['-', '0', '.'])
                    .replace('.', "");
                digits.trim_end_matches('0').len()
            };
            assert_eq!(digits(&written), digits(&format!("{value:e}")));

            let value = f32::from_bits(random as u32);
            if value.is_finite() {
                let written = text(|room| put_float32(room, value));
                assert_eq!(written.parse(), Ok(value));
                assert_eq!(digits(&written), digits(&format!("{value:e}")));
            }
            for whole in [random as i64, random as i64 >> (random & 63)] {
                assert_eq!(text(|room| put_integer(room, whole)), whole.to_string());
            }
        }
    }
}
