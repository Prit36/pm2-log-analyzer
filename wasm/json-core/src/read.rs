//! Reading JSON: a text becomes a [`Value`], and that the type the caller asks for.

/// A JSON value.
#[derive(Debug, PartialEq)]
pub enum Value {
    Null,
    Bool(bool),
    Number(f64),
    String(String),
    Array(Vec<Value>),
    Object(Object),
}

/// The members of an object that were not taken yet.
#[derive(Debug, Default, PartialEq)]
pub struct Object(Vec<(String, Value)>);

impl Object {
    fn remove(&mut self, name: &str) -> Option<Value> {
        let index = self.0.iter().position(|(key, _)| key == name)?;
        Some(self.0.swap_remove(index).1)
    }

    /// The member `name`. One that is missing reads as `null`, which only an `Option` accepts.
    pub fn take<T: FromJson>(&mut self, name: &str) -> Result<T, String> {
        T::from_json(self.remove(name).unwrap_or(Value::Null))
            .map_err(|error| format!("{name}: {error}"))
    }

    /// Puts the member `name`, if there is one, in the place of `target`.
    pub fn replace<T: FromJson>(&mut self, name: &str, target: &mut T) -> Result<(), String> {
        if let Some(value) = self.remove(name) {
            *target = T::from_json(value).map_err(|error| format!("{name}: {error}"))?;
        }
        Ok(())
    }
}

/// A type that can be made from a JSON value.
pub trait FromJson: Sized {
    fn from_json(value: Value) -> Result<Self, String>;
}

/// Reads a JSON text.
pub fn parse<T: FromJson>(text: &str) -> Result<T, String> {
    let mut reader = Reader { text, at: 0 };
    let value = reader.value(0)?;
    reader.skip_space();
    if reader.at < text.len() {
        return Err(reader.unexpected());
    }
    T::from_json(value)
}

impl FromJson for Value {
    fn from_json(value: Value) -> Result<Self, String> {
        Ok(value)
    }
}

macro_rules! from_variant {
    ($($type:ty: $variant:ident, $name:literal;)*) => {
        $(impl FromJson for $type {
            fn from_json(value: Value) -> Result<Self, String> {
                match value {
                    Value::$variant(value) => Ok(value),
                    _ => Err(concat!("expected ", $name).into()),
                }
            }
        })*
    };
}

from_variant! {
    bool: Bool, "a boolean";
    f64: Number, "a number";
    String: String, "a string";
    Object: Object, "an object";
}

impl FromJson for f32 {
    fn from_json(value: Value) -> Result<Self, String> {
        f64::from_json(value).map(|number| number as f32)
    }
}

macro_rules! from_whole {
    ($($type:ty)*) => {
        $(impl FromJson for $type {
            fn from_json(value: Value) -> Result<Self, String> {
                let number = f64::from_json(value)?;
                let whole = number as $type;
                if whole as f64 == number {
                    Ok(whole)
                } else {
                    Err(format!("{number} is out of range"))
                }
            }
        })*
    };
}

from_whole!(u16 u32 u64 usize);

impl<T: FromJson> FromJson for Option<T> {
    fn from_json(value: Value) -> Result<Self, String> {
        match value {
            Value::Null => Ok(None),
            value => T::from_json(value).map(Some),
        }
    }
}

impl<T: FromJson> FromJson for Vec<T> {
    fn from_json(value: Value) -> Result<Self, String> {
        match value {
            Value::Array(values) => values.into_iter().map(T::from_json).collect(),
            _ => Err("expected a list".into()),
        }
    }
}

/// How deep values may nest, to keep hostile input from exhausting the stack.
const DEPTH_LIMIT: usize = 128;

struct Reader<'a> {
    text: &'a str,
    at: usize,
}

impl Reader<'_> {
    fn peek(&self) -> Option<u8> {
        self.text.as_bytes().get(self.at).copied()
    }

    fn unexpected(&self) -> String {
        match self.peek() {
            Some(_) => format!("unexpected character at byte {} of the JSON text", self.at),
            None => "the JSON text ends too early".into(),
        }
    }

    fn skip_space(&mut self) {
        while let Some(b' ' | b'\t' | b'\n' | b'\r') = self.peek() {
            self.at += 1;
        }
    }

    /// Passes over `byte` and the space before it, if it is next.
    fn skip(&mut self, byte: u8) -> bool {
        self.skip_space();
        let found = self.peek() == Some(byte);
        self.at += usize::from(found);
        found
    }

    fn expect(&mut self, byte: u8) -> Result<(), String> {
        if self.skip(byte) {
            Ok(())
        } else {
            Err(self.unexpected())
        }
    }

    fn word(&mut self, word: &str, value: Value) -> Result<Value, String> {
        if self.text[self.at..].starts_with(word) {
            self.at += word.len();
            Ok(value)
        } else {
            Err(self.unexpected())
        }
    }

    fn value(&mut self, depth: usize) -> Result<Value, String> {
        if depth > DEPTH_LIMIT {
            return Err("the JSON text nests too deep".into());
        }
        self.skip_space();
        match self.peek() {
            Some(b'n') => self.word("null", Value::Null),
            Some(b't') => self.word("true", Value::Bool(true)),
            Some(b'f') => self.word("false", Value::Bool(false)),
            Some(b'"') => self.string().map(Value::String),
            Some(b'-' | b'0'..=b'9') => self.number(),
            Some(b'[') => {
                let mut values = Vec::new();
                self.list(b']', |reader| {
                    values.push(reader.value(depth + 1)?);
                    Ok(())
                })?;
                Ok(Value::Array(values))
            }
            Some(b'{') => {
                let mut members = Vec::new();
                self.list(b'}', |reader| {
                    reader.skip_space();
                    let name = reader.string()?;
                    reader.expect(b':')?;
                    members.push((name, reader.value(depth + 1)?));
                    Ok(())
                })?;
                Ok(Value::Object(Object(members)))
            }
            _ => Err(self.unexpected()),
        }
    }

    /// Items between commas, from the bracket that is next to the one that closes it.
    fn list(
        &mut self,
        close: u8,
        mut item: impl FnMut(&mut Self) -> Result<(), String>,
    ) -> Result<(), String> {
        self.at += 1;
        if self.skip(close) {
            return Ok(());
        }
        loop {
            item(self)?;
            if !self.skip(b',') {
                return self.expect(close);
            }
        }
    }

    fn number(&mut self) -> Result<Value, String> {
        let rest = &self.text[self.at..];
        let end = rest
            .find(|c: char| !matches!(c, '0'..='9' | '+' | '-' | '.' | 'e' | 'E'))
            .unwrap_or(rest.len());
        // ponytail: also takes `01` and `1.`, which JSON forbids and no writer produces.
        let number = rest[..end].parse().map_err(|_| self.unexpected())?;
        self.at += end;
        Ok(Value::Number(number))
    }

    fn string(&mut self) -> Result<String, String> {
        if self.peek() != Some(b'"') {
            return Err(self.unexpected());
        }
        self.at += 1;
        let mut string = String::new();
        loop {
            let rest = &self.text[self.at..];
            let plain = simd_core::json_plain(rest.as_bytes());
            string.push_str(&rest[..plain]);
            self.at += plain;
            match self.peek() {
                Some(b'"') => {
                    self.at += 1;
                    return Ok(string);
                }
                Some(b'\\') => {
                    self.at += 1;
                    string.push(self.escaped()?);
                }
                _ => return Err(self.unexpected()),
            }
        }
    }

    /// The character that the escape after a backslash stands for.
    fn escaped(&mut self) -> Result<char, String> {
        let character = match self.peek() {
            Some(byte @ (b'"' | b'\\' | b'/')) => char::from(byte),
            Some(b'b') => '\x08',
            Some(b'f') => '\x0C',
            Some(b'n') => '\n',
            Some(b'r') => '\r',
            Some(b't') => '\t',
            Some(b'u') => {
                self.at += 1;
                let mut units = vec![self.hex()?];
                if (0xD800..0xDC00).contains(&units[0]) && self.text[self.at..].starts_with("\\u") {
                    self.at += 2;
                    units.push(self.hex()?);
                }
                // JavaScript strings may hold half a character, which UTF-8 cannot.
                return match char::decode_utf16(units).next() {
                    Some(Ok(character)) => Ok(character),
                    _ => Err(self.unexpected()),
                };
            }
            _ => return Err(self.unexpected()),
        };
        self.at += 1;
        Ok(character)
    }

    fn hex(&mut self) -> Result<u16, String> {
        let digits = self.text.get(self.at..self.at + 4);
        let digits = digits.filter(|digits| digits.bytes().all(|byte| byte.is_ascii_hexdigit()));
        let unit = digits.and_then(|digits| u16::from_str_radix(digits, 16).ok());
        let unit = unit.ok_or_else(|| self.unexpected())?;
        self.at += 4;
        Ok(unit)
    }
}
