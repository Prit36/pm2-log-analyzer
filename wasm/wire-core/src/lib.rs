//! How the Wasm workers of one kind of log hand Rust values to each other.
//!
//! Both sides are always the same build, so the bytes carry no names or versions: a value is
//! its fields in order. [`wire!`] lists them once for both directions.

use std::borrow::Cow;
use std::hash::Hash;

use simd_core::{HashMap, HashSet};

/// The bytes that are left to read.
pub struct Reader<'a> {
    data: &'a [u8],
}

impl<'a> Reader<'a> {
    pub fn take(&mut self, length: usize) -> Option<&'a [u8]> {
        let (taken, rest) = self.data.split_at_checked(length)?;
        self.data = rest;
        Some(taken)
    }

    /// The length of what comes next. No item is without bytes, so there cannot be more.
    pub fn length(&mut self) -> Option<usize> {
        let length = u32::read(self)? as usize;
        (length <= self.data.len()).then_some(length)
    }
}

/// A value that writes itself and reads itself back.
pub trait Wire: Sized {
    fn write(&self, out: &mut Vec<u8>);
    fn read(reader: &mut Reader) -> Option<Self>;

    fn write_all(values: &[Self], out: &mut Vec<u8>) {
        for value in values {
            value.write(out);
        }
    }

    fn read_all(reader: &mut Reader, count: usize) -> Option<Vec<Self>> {
        let mut values = Vec::with_capacity(count);
        for _ in 0..count {
            values.push(Self::read(reader)?);
        }
        Some(values)
    }
}

pub fn encode(value: &impl Wire) -> Vec<u8> {
    let mut out = Vec::new();
    value.write(&mut out);
    out
}

/// Reads what [`encode`] wrote.
pub fn decode<T: Wire>(bytes: &[u8]) -> Result<T, &'static str> {
    let mut reader = Reader { data: bytes };
    T::read(&mut reader)
        .filter(|_| reader.data.is_empty())
        .ok_or("a worker sent damaged data")
}

/// Writes and reads structs by the names of their fields.
#[macro_export]
macro_rules! wire {
    ($($type:ident { $($field:ident),* $(,)? })*) => {
        $(impl $crate::Wire for $type {
            fn write(&self, out: &mut Vec<u8>) {
                $($crate::Wire::write(&self.$field, out);)*
            }
            fn read(reader: &mut $crate::Reader) -> Option<Self> {
                $(let $field = $crate::Wire::read(reader)?;)*
                Some(Self { $($field),* })
            }
        })*
    };
}

macro_rules! numbers {
    ($($type:ty)*) => {
        $(impl Wire for $type {
            #[inline]
            fn write(&self, out: &mut Vec<u8>) {
                out.extend_from_slice(&self.to_le_bytes());
            }
            #[inline]
            fn read(reader: &mut Reader) -> Option<Self> {
                Some(Self::from_le_bytes(*reader.take(size_of::<Self>())?.first_chunk()?))
            }
        })*
    };
}

numbers!(i8 u16 u32 u64 i16 i32 i64 f32 f64);

impl Wire for u8 {
    #[inline]
    fn write(&self, out: &mut Vec<u8>) {
        out.push(*self);
    }
    #[inline]
    fn read(reader: &mut Reader) -> Option<Self> {
        reader.take(1).map(|bytes| bytes[0])
    }
    fn write_all(values: &[Self], out: &mut Vec<u8>) {
        out.extend_from_slice(values);
    }
    fn read_all(reader: &mut Reader, count: usize) -> Option<Vec<Self>> {
        reader.take(count).map(<[u8]>::to_vec)
    }
}

impl Wire for bool {
    fn write(&self, out: &mut Vec<u8>) {
        out.push(u8::from(*self));
    }
    fn read(reader: &mut Reader) -> Option<Self> {
        u8::read(reader).map(|value| value != 0)
    }
}

impl Wire for usize {
    fn write(&self, out: &mut Vec<u8>) {
        (*self as u64).write(out);
    }
    fn read(reader: &mut Reader) -> Option<Self> {
        u64::read(reader)?.try_into().ok()
    }
}

impl Wire for String {
    fn write(&self, out: &mut Vec<u8>) {
        (self.len() as u32).write(out);
        out.extend_from_slice(self.as_bytes());
    }
    fn read(reader: &mut Reader) -> Option<Self> {
        String::from_utf8(Wire::read(reader)?).ok()
    }
}

impl<T: Wire> Wire for Option<T> {
    fn write(&self, out: &mut Vec<u8>) {
        self.is_some().write(out);
        if let Some(value) = self {
            value.write(out);
        }
    }
    fn read(reader: &mut Reader) -> Option<Self> {
        if bool::read(reader)? {
            T::read(reader).map(Some)
        } else {
            Some(None)
        }
    }
}

impl<T: Wire> Wire for Vec<T> {
    fn write(&self, out: &mut Vec<u8>) {
        (self.len() as u32).write(out);
        T::write_all(self, out);
    }
    fn read(reader: &mut Reader) -> Option<Self> {
        let count = reader.length()?;
        T::read_all(reader, count)
    }
}

impl<T: Wire> Wire for Box<[T]> {
    fn write(&self, out: &mut Vec<u8>) {
        (self.len() as u32).write(out);
        T::write_all(self, out);
    }
    fn read(reader: &mut Reader) -> Option<Self> {
        Vec::read(reader).map(Vec::into_boxed_slice)
    }
}

/// Reads as an owned value.
impl<T: Wire + Clone> Wire for Cow<'_, [T]> {
    fn write(&self, out: &mut Vec<u8>) {
        (self.len() as u32).write(out);
        T::write_all(self, out);
    }
    fn read(reader: &mut Reader) -> Option<Self> {
        Vec::read(reader).map(Cow::Owned)
    }
}

impl<T: Wire, const N: usize> Wire for [T; N] {
    fn write(&self, out: &mut Vec<u8>) {
        T::write_all(self, out);
    }
    fn read(reader: &mut Reader) -> Option<Self> {
        T::read_all(reader, N)?.try_into().ok()
    }
}

macro_rules! tuples {
    ($(($($type:ident $index:tt),*))*) => {
        $(impl<$($type: Wire),*> Wire for ($($type,)*) {
            fn write(&self, out: &mut Vec<u8>) {
                $(self.$index.write(out);)*
            }
            fn read(reader: &mut Reader) -> Option<Self> {
                Some(($($type::read(reader)?,)*))
            }
        })*
    };
}

tuples!((A 0, B 1) (A 0, B 1, C 2));

impl<K: Wire + Eq + Hash, V: Wire> Wire for HashMap<K, V> {
    fn write(&self, out: &mut Vec<u8>) {
        (self.len() as u32).write(out);
        for (key, value) in self {
            key.write(out);
            value.write(out);
        }
    }
    fn read(reader: &mut Reader) -> Option<Self> {
        let count = reader.length()?;
        let mut map = Self::with_capacity_and_hasher(count, Default::default());
        for _ in 0..count {
            map.insert(K::read(reader)?, V::read(reader)?);
        }
        Some(map)
    }
}

impl<K: Wire + Eq + Hash> Wire for HashSet<K> {
    fn write(&self, out: &mut Vec<u8>) {
        (self.len() as u32).write(out);
        for key in self {
            key.write(out);
        }
    }
    fn read(reader: &mut Reader) -> Option<Self> {
        let count = reader.length()?;
        let mut set = Self::with_capacity_and_hasher(count, Default::default());
        for _ in 0..count {
            set.insert(K::read(reader)?);
        }
        Some(set)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Debug, PartialEq)]
    struct Row {
        id: u32,
        name: String,
        times: Vec<(i64, f32)>,
        note: Option<String>,
        date: [u8; 3],
    }
    wire!(Row {
        id,
        name,
        times,
        note,
        date
    });

    fn row() -> Row {
        Row {
            id: 7,
            name: "löschen".into(),
            times: vec![(-1, 0.5), (2, 1.5)],
            note: None,
            date: *b"abc",
        }
    }

    #[test]
    fn reads_what_it_wrote() {
        let mut map = HashMap::default();
        map.insert(3u32, vec![row()]);
        map.insert(4, Vec::new());
        assert_eq!(decode(&encode(&map)), Ok(map));
    }

    #[test]
    fn rejects_damaged_data() {
        let bytes = encode(&row());
        for length in 0..bytes.len() {
            assert!(decode::<Row>(&bytes[..length]).is_err());
        }
        assert!(decode::<Row>(&[&bytes[..], &[0]].concat()).is_err());
        // A length far beyond the data allocates nothing.
        assert!(decode::<Vec<u64>>(&u32::MAX.to_le_bytes()).is_err());
    }
}
