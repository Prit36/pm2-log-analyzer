use std::fmt::Write as _;
use std::io::{self, BufReader, Read, Seek, SeekFrom, Write};
use std::time::UNIX_EPOCH;
use unrar_rs::{
    CompressionMethod, DecodeMode, MemberInfo, RarArchive, SEGMENT_PADDING, SegmentDecoder,
    SplitMember,
};
use wasm_bindgen::prelude::*;

struct BlobReader {
    read: js_sys::Function,
    position: u64,
    length: u64,
}

fn callback_error(value: JsValue) -> io::Error {
    io::Error::other(
        value
            .as_string()
            .unwrap_or_else(|| "RAR I/O callback failed".into()),
    )
}

impl Read for BlobReader {
    fn read(&mut self, output: &mut [u8]) -> io::Result<usize> {
        let count = self
            .length
            .saturating_sub(self.position)
            .min(output.len() as u64) as usize;
        if count == 0 {
            return Ok(0);
        }
        self.read
            .call3(
                &JsValue::NULL,
                &JsValue::from_f64(self.position as f64),
                &JsValue::from_f64(output.as_mut_ptr() as usize as f64),
                &JsValue::from_f64(count as f64),
            )
            .map_err(callback_error)?;
        self.position += count as u64;
        Ok(count)
    }
}

impl Seek for BlobReader {
    fn seek(&mut self, from: SeekFrom) -> io::Result<u64> {
        let position = match from {
            SeekFrom::Start(value) => Some(value),
            SeekFrom::Current(value) => self.position.checked_add_signed(value),
            SeekFrom::End(value) => self.length.checked_add_signed(value),
        }
        .filter(|position| *position <= self.length)
        .ok_or(io::ErrorKind::InvalidInput)?;
        self.position = position;
        Ok(position)
    }
}

fn open(
    source: impl Read + Seek + Send + 'static,
) -> Result<(RarArchive, Vec<MemberInfo>), String> {
    let mut archive = RarArchive::open(source).map_err(|error| error.to_string())?;
    archive.set_decode_mode(DecodeMode::Serial);
    let entries: Vec<_> = archive.entries().collect();
    if archive.more_volumes()
        || entries
            .iter()
            .any(|entry| !archive.is_extractable(&entry.raw_name))
    {
        return Err("Split-volume RAR archives are not supported".into());
    }
    if entries.iter().any(|entry| entry.is_encrypted) {
        return Err("Password-protected archives are not supported".into());
    }
    if entries.iter().any(|entry| entry.unpacked_size.is_none()) {
        return Err("Incomplete RAR archive entry size".into());
    }
    Ok((archive, entries))
}

/// Appends `text` as a JSON string.
fn push_json_string(json: &mut String, text: &str) {
    json.push('"');
    for character in text.chars() {
        match character {
            '"' | '\\' => json.extend(['\\', character]),
            '\0'..='\x1f' => {
                let _ = write!(json, "\\u{:04x}", character as u32);
            }
            _ => json.push(character),
        }
    }
    json.push('"');
}

struct Output<'a> {
    callback: &'a js_sys::Function,
    written: u64,
    size: u64,
}

impl Write for Output<'_> {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        if bytes.len() as u64 > self.size - self.written {
            return Err(io::Error::other("RAR entry exceeds its declared size"));
        }
        self.callback
            .call2(
                &JsValue::NULL,
                &JsValue::from_f64(bytes.as_ptr() as usize as f64),
                &JsValue::from_f64(bytes.len() as f64),
            )
            .map_err(callback_error)?;
        self.written += bytes.len() as u64;
        Ok(bytes.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

#[wasm_bindgen]
pub struct RarExtractor {
    archive: RarArchive,
    entries: Vec<MemberInfo>,
    /// The member decoding in segments, with its bytes written so far and size.
    split: Option<(SplitMember, u64, u64)>,
}

fn rar_error(error: unrar_rs::RarError) -> JsValue {
    JsValue::from_str(&error.to_string())
}

#[wasm_bindgen]
impl RarExtractor {
    #[wasm_bindgen(constructor)]
    pub fn new(length: f64, read: js_sys::Function) -> Result<RarExtractor, JsValue> {
        // Members decode from their own 4 MiB stage, which larger reads fill directly, so
        // this buffer only serves the headers.
        let source = BufReader::with_capacity(
            256 * 1024,
            BlobReader {
                read,
                position: 0,
                length: length as u64,
            },
        );
        let (archive, entries) = open(source).map_err(|error| JsValue::from_str(&error))?;
        Ok(Self {
            archive,
            entries,
            split: None,
        })
    }

    /// JSON list of the members, the `RarManifestEntry[]` of `archiveExtractWorker.ts`.
    /// `packed` and `stored` (method 0, only copied) balance decoders; `crc32` is of the
    /// unpacked bytes, and archives made with BLAKE2 checksums have none.
    pub fn manifest(&self) -> String {
        let mut json = String::from("[");
        for entry in &self.entries {
            if json.len() > 1 {
                json.push(',');
            }
            json.push_str("{\"name\":");
            push_json_string(&mut json, &entry.name);
            let directory = entry.is_directory
                || entry.is_symlink
                || entry.is_hardlink
                || entry.is_file_copy;
            let _ = write!(
                json,
                ",\"size\":{},\"packed\":{},\"stored\":{},\"directory\":{directory},\"crc32\":{},\"modifiedMs\":{}}}",
                entry.unpacked_size.unwrap(),
                entry.compressed_size,
                entry.compression.method == CompressionMethod::Store,
                entry.crc32.map_or("null".into(), |crc| crc.to_string()),
                entry
                    .mtime
                    .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
                    .map_or("null".into(), |time| time.as_millis().to_string()),
            );
        }
        json.push(']');
        json
    }

    /// Whether members continue an earlier member's dictionary and must decode in order.
    pub fn solid(&self) -> bool {
        self.archive.is_solid() || self.entries.iter().any(|entry| entry.compression.solid)
    }

    pub fn skip(&mut self, index: usize) -> Result<(), JsValue> {
        self.archive
            .by_index(index)
            .and_then(|entry| entry.skip())
            .map(|_| ())
            .map_err(|error| JsValue::from_str(&error.to_string()))
    }

    pub fn extract(&mut self, index: usize, callback: &js_sys::Function) -> Result<f64, JsValue> {
        let info = self
            .entries
            .get(index)
            .ok_or_else(|| JsValue::from_str("Invalid RAR entry index"))?;
        let size = info.unpacked_size.unwrap();
        if size > 0x7fffffff {
            return Err(JsValue::from_str(
                "RAR entry exceeds the browser size limit",
            ));
        }
        let mut output = Output {
            callback,
            written: 0,
            size,
        };
        self.archive
            .by_index(index)
            .and_then(|entry| entry.copy_to(&mut output))
            .map_err(|error| JsValue::from_str(&error.to_string()))?;
        if output.written != size {
            return Err(JsValue::from_str("Incomplete RAR entry"));
        }
        Ok(size as f64)
    }

    /// `[offset, length, version]` of a member's packed data when other workers can
    /// decode its blocks (`RarSegmentDecoder`), else nothing.
    pub fn split_range(&self, index: usize) -> Vec<f64> {
        self.archive
            .split_range(index)
            .map_or_else(Vec::new, |range| {
                vec![range.offset as f64, range.len as f64, range.version.into()]
            })
    }

    /// Starts a member from `split_range`: its segments follow in order through
    /// `split_apply` or `split_decode`, then `split_end`.
    pub fn split_begin(&mut self, index: usize) -> Result<(), JsValue> {
        let size = self
            .entries
            .get(index)
            .and_then(|info| info.unpacked_size)
            .ok_or_else(|| JsValue::from_str("Invalid RAR entry index"))?;
        if size > 0x7fffffff {
            return Err(JsValue::from_str(
                "RAR entry exceeds the browser size limit",
            ));
        }
        let member = self.archive.split_member(index).map_err(rar_error)?;
        self.split = Some((member, 0, size));
        Ok(())
    }

    /// Applies the next segment's tape from `RarSegmentDecoder`.
    pub fn split_apply(
        &mut self,
        words: &[u32],
        literals: &[u8],
        callback: &js_sys::Function,
    ) -> Result<(), JsValue> {
        let (member, written, size) = self.split.as_mut().ok_or("No RAR member in segments")?;
        let mut output = Output {
            callback,
            written: *written,
            size: *size,
        };
        let result = member.apply(words, literals, &mut output);
        *written = output.written;
        result.map_err(rar_error)
    }

    /// Decodes the next segment here: whole blocks `input[..length]`, then padding.
    pub fn split_decode(
        &mut self,
        input: &[u8],
        length: usize,
        callback: &js_sys::Function,
    ) -> Result<(), JsValue> {
        let (member, written, size) = self.split.as_mut().ok_or("No RAR member in segments")?;
        let mut output = Output {
            callback,
            written: *written,
            size: *size,
        };
        let result = member.decode(input, length, &mut output);
        *written = output.written;
        result.map_err(rar_error)
    }

    /// Writes the rest of the member and checks its size and checksum.
    pub fn split_end(&mut self, callback: &js_sys::Function) -> Result<f64, JsValue> {
        let (member, written, size) = self.split.take().ok_or("No RAR member in segments")?;
        let mut output = Output {
            callback,
            written,
            size,
        };
        self.archive
            .finish_split(member, &mut output)
            .map_err(rar_error)?;
        if output.written != size {
            return Err(JsValue::from_str("Incomplete RAR entry"));
        }
        Ok(size as f64)
    }
}

/// Bytes of any value that follow a segment's blocks in its buffer.
#[wasm_bindgen]
pub fn rar_segment_padding() -> usize {
    SEGMENT_PADDING
}

/// Turns segments of a member into tapes for `RarExtractor.split_apply`.
#[wasm_bindgen]
#[derive(Default)]
pub struct RarSegmentDecoder {
    decoder: SegmentDecoder,
}

#[wasm_bindgen]
impl RarSegmentDecoder {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self::default()
    }

    /// Decodes whole blocks `input[..length]`, then padding; `version` is from `split_range`.
    /// The tape stays readable at `words_ptr` and `literals_ptr` until the next call.
    pub fn decode(&mut self, input: &[u8], length: usize, version: u8) -> Result<(), JsValue> {
        self.decoder
            .decode(input, length, version)
            .map_err(rar_error)
    }

    pub fn words_ptr(&self) -> usize {
        self.decoder.words().as_ptr() as usize
    }

    pub fn words_len(&self) -> usize {
        self.decoder.words().len()
    }

    pub fn literals_ptr(&self) -> usize {
        self.decoder.literals().as_ptr() as usize
    }

    pub fn literals_len(&self) -> usize {
        self.decoder.literals().len()
    }
}
