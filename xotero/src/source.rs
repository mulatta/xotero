use std::fs;
use std::io;
use std::path::Path;

fn files(root: &Path, at: &str, found: &mut Vec<String>) -> io::Result<()> {
    if !root.join(at).is_dir() {
        found.push(at.to_owned());
        return Ok(());
    }
    for entry in fs::read_dir(root.join(at))? {
        let name = entry?.file_name();
        files(root, &format!("{at}/{}", name.to_string_lossy()), found)?;
    }
    Ok(())
}

pub fn digest(root: &Path, parts: &[&str]) -> io::Result<String> {
    let mut found = Vec::new();
    for part in parts {
        files(root, part, &mut found)?;
    }
    found.sort();
    let mut digest = 0xcbf2_9ce4_8422_2325_u64;
    for name in found {
        let text = fs::read(root.join(&name))?;
        let length = (text.len() as u64).to_le_bytes();
        for byte in name.bytes().chain([0]).chain(length).chain(text) {
            digest = (digest ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3);
        }
    }
    Ok(format!("{digest:016x}"))
}

#[cfg(test)]
mod tests {
    use super::digest;
    use std::fs;
    use std::path::PathBuf;

    const PARTS: &[&str] = &["Cargo.toml", "src"];

    fn tree(name: &str, files: &[(&str, &str)]) -> PathBuf {
        let root =
            std::env::temp_dir().join(format!("xotero-source-{}-{name}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        for (file, text) in files {
            let path = root.join(file);
            fs::create_dir_all(path.parent().expect("a folder")).expect("a folder");
            fs::write(path, text).expect("a file");
        }
        root
    }

    fn of(name: &str, files: &[(&str, &str)]) -> String {
        let root = tree(name, files);
        let digest = digest(&root, PARTS).expect("a digest");
        fs::remove_dir_all(root).expect("the folder goes");
        digest
    }

    const SOURCE: &[(&str, &str)] = &[
        ("Cargo.toml", "[package]"),
        ("src/main.rs", "fn main() {}"),
        ("src/sync/model.rs", "struct Number;"),
    ];

    #[test]
    fn the_same_source_has_the_same_digest_of_16_hex_digits() {
        let digest = of("same", SOURCE);
        assert_eq!(digest, of("same-again", SOURCE));
        assert_eq!(digest.len(), 16);
        assert!(digest
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f')));
    }

    #[test]
    fn a_file_outside_the_parts_changes_nothing() {
        let mut more = SOURCE.to_vec();
        more.push(("target/debug/xotero", "program"));
        assert_eq!(of("outside", &more), of("outside-without", SOURCE));
    }

    #[test]
    fn another_text_name_or_file_has_another_digest() {
        let base = of("base", SOURCE);
        let other: [&[(&str, &str)]; 5] = [
            &[
                SOURCE[0],
                SOURCE[1],
                ("src/sync/model.rs", "struct Member;"),
            ],
            &[
                SOURCE[0],
                SOURCE[1],
                ("src/sync/moved.rs", "struct Number;"),
            ],
            &[SOURCE[0], SOURCE[1]],
            &[("Cargo.toml", "[workspace]"), SOURCE[1], SOURCE[2]],
            &[
                SOURCE[0],
                (
                    "src/main.rs",
                    "fn main() {}src/sync/model.rs\0struct Number;",
                ),
            ],
        ];
        for (at, files) in other.iter().enumerate() {
            assert_ne!(of(&format!("other-{at}"), files), base, "{files:?}");
        }
    }
}
