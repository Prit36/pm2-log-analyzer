//! JSON writing and reading, and number formatting, shared by all cores.

mod columns;
mod number;
mod read;

pub use columns::Columns;
pub use number::{ROOM, Room, put_float, put_float32, put_integer, put_unsigned};
pub use read::{FromJson, Object, Value, parse};

/// A JSON text under construction. Commas are placed by looking at what was written last.
#[derive(Default)]
pub struct Json(String);

impl Json {
    pub fn with_capacity(capacity: usize) -> Self {
        Self(String::with_capacity(capacity))
    }

    pub fn finish(self) -> String {
        self.0
    }

    #[inline(always)]
    fn separate(&mut self) {
        if !matches!(self.0.as_bytes().last(), None | Some(b'{' | b'[' | b':')) {
            self.0.push(',');
        }
    }

    #[inline(always)]
    fn number(&mut self, put: impl FnOnce(&mut Room) -> usize) {
        // SAFETY: what stays of the room is a number, which is ASCII.
        let text = unsafe { self.0.as_mut_vec() };
        let start = text.len();
        text.extend_from_slice(&[0; ROOM]);
        let length = put(text.last_chunk_mut().unwrap());
        text.truncate(start + length);
    }

    /// The name of the member that is written next. It must not need escapes.
    pub fn key(&mut self, name: &str) -> &mut Self {
        self.separate();
        self.0.push('"');
        self.0.push_str(name);
        self.0.push_str("\":");
        self
    }

    #[inline]
    pub fn member(&mut self, name: &Name, value: &impl ToJson) {
        self.separate();
        self.0.push_str(name.quoted());
        value.write(self);
    }

    #[inline]
    pub fn value(&mut self, value: impl ToJson) -> &mut Self {
        self.separate();
        value.write(self);
        self
    }

    pub fn object(&mut self, body: impl FnOnce(&mut Self)) -> &mut Self {
        self.separate();
        self.members(body);
        self
    }

    /// An object where a comma was already placed if one belongs there.
    #[inline]
    pub fn members(&mut self, body: impl FnOnce(&mut Self)) {
        self.0.push('{');
        body(self);
        self.0.push('}');
    }

    pub fn array<T>(
        &mut self,
        items: impl IntoIterator<Item = T>,
        mut item: impl FnMut(&mut Self, T),
    ) -> &mut Self {
        self.separate();
        self.0.push('[');
        for value in items {
            item(self, value);
        }
        self.0.push(']');
        self
    }
}

pub fn to_string(value: &impl ToJson) -> String {
    let mut json = Json::with_capacity(256);
    value.write(&mut json);
    json.finish()
}

/// A value that appends itself to a JSON text, after a comma if one belongs there.
pub trait ToJson {
    fn write(&self, json: &mut Json);
}

macro_rules! numbers {
    ($($put:ident as $as:ty: $($type:ty)*;)*) => {
        $($(impl ToJson for $type {
            #[inline]
            fn write(&self, json: &mut Json) {
                json.number(|room| $put(room, *self as $as));
            }
        })*)*
    };
}

numbers! {
    put_unsigned as u64: u8 u16 u32 u64 usize;
    put_integer as i64: i8 i16 i32 i64 isize;
}

macro_rules! floats {
    ($($put:ident: $type:ty;)*) => {
        $(impl ToJson for $type {
            #[inline]
            fn write(&self, json: &mut Json) {
                if self.is_finite() {
                    json.number(|room| $put(room, *self));
                } else {
                    json.0.push_str("null");
                }
            }
        })*
    };
}

floats! {
    put_float: f64;
    put_float32: f32;
}

impl ToJson for bool {
    fn write(&self, json: &mut Json) {
        json.0.push_str(if *self { "true" } else { "false" });
    }
}

/// `null`
impl ToJson for () {
    fn write(&self, json: &mut Json) {
        json.0.push_str("null");
    }
}

impl ToJson for str {
    fn write(&self, json: &mut Json) {
        json.0.push('"');
        let mut rest = self;
        loop {
            let (plain, special) = rest.split_at(simd_core::json_plain(rest.as_bytes()));
            json.0.push_str(plain);
            let Some(&byte) = special.as_bytes().first() else {
                break;
            };
            let escape = match byte {
                b'"' => "\\\"",
                b'\\' => "\\\\",
                b'\n' => "\\n",
                b'\r' => "\\r",
                b'\t' => "\\t",
                _ => {
                    const HEX: &[u8; 16] = b"0123456789abcdef";
                    json.0.push_str("\\u00");
                    json.0.push(char::from(HEX[usize::from(byte >> 4)]));
                    json.0.push(char::from(HEX[usize::from(byte & 15)]));
                    ""
                }
            };
            json.0.push_str(escape);
            rest = &special[1..];
        }
        json.0.push('"');
    }
}

impl ToJson for String {
    fn write(&self, json: &mut Json) {
        self.as_str().write(json);
    }
}

impl<T: ToJson> ToJson for Option<T> {
    fn write(&self, json: &mut Json) {
        match self {
            Some(value) => value.write(json),
            None => ().write(json),
        }
    }
}

impl<T: ToJson> ToJson for [T] {
    fn write(&self, json: &mut Json) {
        json.0.push('[');
        for (index, value) in self.iter().enumerate() {
            if index > 0 {
                json.0.push(',');
            }
            value.write(json);
        }
        json.0.push(']');
    }
}

impl<T: ToJson> ToJson for Vec<T> {
    fn write(&self, json: &mut Json) {
        self.as_slice().write(json);
    }
}

impl<T: ToJson, const N: usize> ToJson for [T; N] {
    fn write(&self, json: &mut Json) {
        self.as_slice().write(json);
    }
}

impl<T: ToJson + ?Sized> ToJson for &T {
    fn write(&self, json: &mut Json) {
        (**self).write(json);
    }
}

/// The name of a field as JSON has it, in quotes and with a colon.
pub struct Name {
    bytes: [u8; 40],
    length: usize,
}

impl Name {
    pub const fn snake_case(field: &str) -> Self {
        Self::new(field, false)
    }

    #[expect(non_snake_case)]
    pub const fn camelCase(field: &str) -> Self {
        Self::new(field, true)
    }

    const fn new(field: &str, camel: bool) -> Self {
        let field = field.as_bytes();
        let mut bytes = [b'"'; 40];
        let mut length = 1;
        let mut index = 0;
        while index < field.len() {
            if camel && field[index] == b'_' {
                index += 1;
                bytes[length] = field[index].to_ascii_uppercase();
            } else {
                bytes[length] = field[index];
            }
            length += 1;
            index += 1;
        }
        bytes[length + 1] = b':';
        length += 2;
        Self { bytes, length }
    }

    #[inline(always)]
    pub const fn quoted(&self) -> &str {
        // SAFETY: made of a `str` whose ASCII bytes alone may have changed.
        unsafe { str::from_utf8_unchecked(self.bytes.split_at(self.length).0) }
    }

    /// Without the quotes.
    pub const fn plain(&self) -> &str {
        self.quoted().split_at(self.length - 2).0.split_at(1).1
    }
}

/// Writes a struct as an object of the listed fields, their names in camel case, or as they
/// are after `snake_case`. `optional` ones are left out when they are `None`, `flat` ones are
/// structs whose members join the others, and `skipped` ones are never written.
#[macro_export]
macro_rules! to_json {
    (snake_case $type:ident $($rest:tt)*) => {
        $crate::to_json!(@snake_case $type $($rest)*);
    };
    ($type:ident $($rest:tt)*) => {
        $crate::to_json!(@camelCase $type $($rest)*);
    };
    (
        @$case:ident $type:ident { $($field:ident),* $(,)? }
        $(optional { $($optional:ident),* $(,)? })?
        $(flat { $($flat:ident),* $(,)? })?
        $(skipped { $($skipped:ident),* $(,)? })?
    ) => {
        impl $type {
            fn write_members(&self, json: &mut $crate::Json) {
                let Self {
                    $($field,)* $($($optional,)*)? $($($flat,)*)? $($($skipped: _,)*)?
                } = self;
                $(json.member(const { &$crate::Name::$case(stringify!($field)) }, $field);)*
                $($(if $optional.is_some() {
                    json.member(const { &$crate::Name::$case(stringify!($optional)) }, $optional);
                })*)?
                $($($flat.write_members(json);)*)?
            }
        }

        impl $crate::ToJson for $type {
            fn write(&self, json: &mut $crate::Json) {
                json.members(|json| self.write_members(json));
            }
        }
    };
}

/// Reads a struct from an object with members named like the fields, in camel case. After
/// `default`, those that are missing keep the value from the struct's `Default`.
#[macro_export]
macro_rules! from_json {
    ($type:ident { $($field:ident),* $(,)? }) => {
        impl $crate::FromJson for $type {
            fn from_json(value: $crate::Value) -> Result<Self, String> {
                let mut object = $crate::Object::from_json(value)?;
                Ok(Self { $($field: object.take($crate::camel_case!($field))?),* })
            }
        }
    };
    (default $type:ident { $($field:ident),* $(,)? }) => {
        impl $crate::FromJson for $type {
            fn from_json(value: $crate::Value) -> Result<Self, String> {
                let mut object = $crate::Object::from_json(value)?;
                let mut result = Self::default();
                $(object.replace($crate::camel_case!($field), &mut result.$field)?;)*
                Ok(result)
            }
        }
    };
}

/// The name of a field in camel case.
#[macro_export]
macro_rules! camel_case {
    ($field:ident) => {
        const { &$crate::Name::camelCase(stringify!($field)) }.plain()
    };
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Debug, Default, PartialEq)]
    struct Sample {
        file_name: String,
        size_bytes: Vec<u32>,
        ratio: Option<f64>,
    }
    to_json!(Sample { file_name, size_bytes } optional { ratio });
    from_json!(Sample {
        file_name,
        size_bytes,
        ratio
    });

    #[test]
    fn reads_what_it_writes() {
        let sample = |ratio| Sample {
            file_name: "a\"\\\n\u{1}é😀".into(),
            size_bytes: vec![0, 42, u32::MAX],
            ratio,
        };
        let json = to_string(&sample(None));
        assert_eq!(
            json,
            r#"{"fileName":"a\"\\\n\u0001é😀","sizeBytes":[0,42,4294967295]}"#
        );
        assert_eq!(parse(&json), Ok(sample(None)));
        assert_eq!(
            parse(&to_string(&sample(Some(-0.25)))),
            Ok(sample(Some(-0.25)))
        );

        let text =
            r#" { "sizeBytes" : [ ] , "other" : {"x":[true,null]}, "fileName":"\ud83d\ude00\/" } "#;
        let read: Sample = parse(text).unwrap();
        assert_eq!((read.file_name.as_str(), read.size_bytes.len()), ("😀/", 0));
        for end in 1..text.len() - 1 {
            assert!(parse::<Value>(&text[..end]).is_err());
        }
        for bad in [
            "[1,]",
            "{\"a\"}",
            "\"\\ud800\"",
            "1 2",
            "nul",
            "\"\n\"",
            &"[".repeat(1000),
        ] {
            assert!(parse::<Value>(bad).is_err(), "{bad}");
        }
        assert!(parse::<Sample>(r#"{"fileName":"","sizeBytes":[1.5]}"#).is_err());
        assert!(parse::<Sample>(r#"{"sizeBytes":[1]}"#).is_err());
    }
}
