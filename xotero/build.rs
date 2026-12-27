use std::env;
use std::path::PathBuf;

#[path = "src/source.rs"]
mod source;

const PARTS: &[&str] = &["Cargo.toml", "../Cargo.lock", "migrations", "src"];

fn main() {
    let root = env::var_os("CARGO_MANIFEST_DIR").expect("cargo names the folder of the package");
    for part in PARTS {
        println!("cargo:rerun-if-changed={part}");
    }
    let digest = source::digest(&PathBuf::from(root), PARTS).expect("the source can be read");
    println!("cargo:rustc-env=XOTERO_BUILD={digest}");
}
