//! Embeds the icon, version info and (in release builds) the built frontend.
use std::{env, fs, path::Path, process::Command};

fn main() {
    let out = env::var("OUT_DIR").unwrap();
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed=icons/icon.ico");
    let resources = Path::new(&out).join("app.res");
    fs::write(&resources, resource_file()).unwrap();
    println!("cargo:rustc-link-arg-bins={}", resources.display());

    // Debug builds load the Vite dev server instead, so they embed nothing.
    if env::var("PROFILE").unwrap() == "release" {
        println!("cargo:rerun-if-changed=../dist");
        println!("cargo:rerun-if-changed=../scripts/pack-assets.mjs");
        let packed = Command::new("node")
            .args(["../scripts/pack-assets.mjs", &out])
            .status();
        assert!(
            packed.is_ok_and(|status| status.success()),
            "build the frontend first: pnpm build"
        );
    } else {
        let empty = "static ASSETS: &[(&str, usize, &[u8])] = &[];\n";
        fs::write(Path::new(&out).join("assets.rs"), empty).unwrap();
    }
}

const ICON: u16 = 3;
const ICON_GROUP: u16 = 14;
const VERSION: u16 = 16;

/// What the resource compiler of the Windows SDK would make: a `.res` file, which is the
/// icon and the version info one after the other.
fn resource_file() -> Vec<u8> {
    let mut file = resource(0, 0, &[]);
    // An `.ico` file is a table with 16 bytes for each size of the icon, then the images. The
    // group has the same table, but instead of an image's place (4 bytes) its number (2).
    let icon = fs::read("icons/icon.ico").unwrap();
    let (header, entries) = icon.split_at(6);
    let count = u16::from_le_bytes([header[4], header[5]]);
    let mut group = header.to_vec();
    for (entry, number) in entries.chunks(16).zip(1..=count) {
        let word = |at: usize| u32::from_le_bytes(entry[at..at + 4].try_into().unwrap()) as usize;
        file.extend(resource(ICON, number, &icon[word(12)..][..word(8)]));
        group.extend(&entry[..12]);
        group.extend(number.to_le_bytes());
    }
    file.extend(resource(ICON_GROUP, 1, &group));
    file.extend(resource(VERSION, 1, &version_info()));
    file
}

fn resource(kind: u16, number: u16, data: &[u8]) -> Vec<u8> {
    const HEADER: u32 = 32;
    const ENGLISH: u32 = 0x409;
    let numbered = |number: u16| u32::from(number) << 16 | 0xFFFF;
    let header = [
        data.len() as u32,
        HEADER,
        numbered(kind),
        numbered(number),
        0,
        ENGLISH << 16,
        0,
        0,
    ];
    let mut bytes = header.map(u32::to_le_bytes).concat();
    bytes.extend(data);
    bytes.resize(bytes.len().next_multiple_of(4), 0);
    bytes
}

fn version_info() -> Vec<u8> {
    let version = env::var("CARGO_PKG_VERSION").unwrap();
    let number = |name| env::var(name).unwrap().parse::<u32>().unwrap();
    let [major, minor, patch] = [
        "CARGO_PKG_VERSION_MAJOR",
        "CARGO_PKG_VERSION_MINOR",
        "CARGO_PKG_VERSION_PATCH",
    ]
    .map(number);
    let (high, low) = (major << 16 | minor, patch << 16);
    // `VS_FIXEDFILEINFO`: a mark, its version, those of the file and the product, no flags,
    // Windows, an application, no date.
    let fixed = [
        0xFEEF_04BD,
        0x1_0000,
        high,
        low,
        high,
        low,
        0,
        0,
        0x4_0004,
        1,
        0,
        0,
        0,
    ];
    let text = |name: &str, value: &str| {
        let value = utf16(value);
        version_block(name, 1, value.len() / 2, &value, &[])
    };
    let texts = [
        text("FileDescription", "PM2 & MongoDB Log Analyzer"),
        text("FileVersion", &version),
        text("ProductName", "pm2-log-analyzer"),
        text("ProductVersion", &version),
    ];
    // English, in UTF-16.
    let table = version_block("040904b0", 1, 0, &[], &texts);
    let translation = version_block("Translation", 0, 4, &[0x09, 0x04, 0xB0, 0x04], &[]);
    let children = [
        version_block("StringFileInfo", 1, 0, &[], &[table]),
        version_block("VarFileInfo", 1, 0, &[], &[translation]),
    ];
    let fixed = fixed.map(u32::to_le_bytes).concat();
    version_block("VS_VERSION_INFO", 0, fixed.len(), &fixed, &children)
}

/// `value_len` counts characters if the value is text, and bytes if not.
fn version_block(
    name: &str,
    is_text: u16,
    value_len: usize,
    value: &[u8],
    children: &[Vec<u8>],
) -> Vec<u8> {
    let mut block = vec![0; 6];
    block.extend(utf16(name));
    for part in std::iter::once(value).chain(children.iter().map(Vec::as_slice)) {
        block.resize(block.len().next_multiple_of(4), 0);
        block.extend(part);
    }
    let header = [block.len() as u16, value_len as u16, is_text];
    block[..6].copy_from_slice(&header.map(u16::to_le_bytes).concat());
    block
}

/// With a zero after it.
fn utf16(text: &str) -> Vec<u8> {
    let units = text.encode_utf16().chain([0]);
    units.flat_map(u16::to_le_bytes).collect()
}
