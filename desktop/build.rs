//! Embeds the icon, version info and (in release builds) the built frontend.
use std::{
    env, fs,
    path::{Path, PathBuf},
    process::Command,
};

use libdeflater::{CompressionLvl, Compressor};

fn main() {
    let out = PathBuf::from(env::var("OUT_DIR").unwrap());
    compile_resources(&out);
    embed_frontend(&out);
}

/// `rc.exe` ships with the Windows SDK; the linker's environment knows where that is.
fn compile_resources(out: &Path) {
    println!("cargo:rerun-if-changed=app.rc");
    println!("cargo:rerun-if-changed=icons/icon.ico");
    let resources = out.join("app.res");
    let mut rc = Command::new("rc.exe");
    if let Some(linker) = cc::windows_registry::find_tool(&env::var("TARGET").unwrap(), "link.exe")
    {
        let path = linker
            .env()
            .iter()
            .find(|(name, _)| name == "PATH")
            .map(|(_, path)| path);
        for dir in path.iter().flat_map(env::split_paths) {
            if dir.join("rc.exe").exists() {
                rc = Command::new(dir.join("rc.exe"));
                break;
            }
        }
    }
    let status = rc
        .args(["/nologo", "/fo"])
        .arg(&resources)
        .arg("app.rc")
        .status();
    assert!(
        status.is_ok_and(|status| status.success()),
        "rc.exe failed: install the Windows SDK"
    );
    println!("cargo:rustc-link-arg-bins={}", resources.display());
}

/// Debug builds load the Vite dev server instead, so they embed nothing.
fn embed_frontend(out: &Path) {
    let mut table = String::from("static ASSETS: &[(&str, usize, &[u8])] = &[\n");
    if env::var("PROFILE").unwrap() == "release" {
        println!("cargo:rerun-if-changed=../dist");
        let mut files = Vec::new();
        collect(Path::new("../dist"), &mut files);
        let mut compressor = Compressor::new(CompressionLvl::best());
        for (index, file) in files.iter().enumerate() {
            let bytes = fs::read(file).unwrap();
            let mut packed = vec![0; compressor.deflate_compress_bound(bytes.len())];
            let size = compressor.deflate_compress(&bytes, &mut packed).unwrap();
            fs::write(out.join(format!("asset{index}")), &packed[..size]).unwrap();
            let name = file
                .strip_prefix("../dist")
                .unwrap()
                .to_str()
                .unwrap()
                .replace('\\', "/");
            let len = bytes.len();
            table.push_str(&format!(
                "(\"/{name}\", {len}, include_bytes!(\"asset{index}\")),\n"
            ));
        }
    } else {
        println!("cargo:rerun-if-changed=build.rs");
    }
    table.push_str("];\n");
    fs::write(out.join("assets.rs"), table).unwrap();
}

fn collect(dir: &Path, files: &mut Vec<PathBuf>) {
    for entry in fs::read_dir(dir).expect("build the frontend first: pnpm build") {
        let path = entry.unwrap().path();
        if path.is_dir() {
            collect(&path, files);
        } else {
            files.push(path);
        }
    }
}
