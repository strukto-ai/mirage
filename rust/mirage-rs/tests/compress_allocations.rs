mod common;

use common::{LIVE, PEAK};
use std::sync::atomic::Ordering;

/// The most bytes an encode of `size` bytes holds at once.
fn held(format: &str, level: i32, size: usize) -> usize {
    let config = serde_json::json!({"operation": "encode", "format": format, "level": level});
    let text: Vec<u8> = (0..size)
        .map(|at| b'a' + (at * at / 7 % 26) as u8)
        .collect();
    let mut out = Vec::new();
    let before = LIVE.load(Ordering::Relaxed);
    PEAK.store(before, Ordering::Relaxed);
    let mut stream = mirage_rs::open("compress", &serde_json::to_vec(&config).unwrap()).unwrap();
    for chunk in text.chunks(16 * 1024) {
        stream.feed(chunk, &mut out).unwrap();
        while stream.busy() {
            stream.drain(&mut out).unwrap();
        }
    }
    stream.finish(&mut out).unwrap();
    while stream.busy() {
        stream.drain(&mut out).unwrap();
    }
    assert!(!out.is_empty());
    PEAK.load(Ordering::Relaxed) - before
}

#[test]
fn an_xz_encoder_holds_what_its_input_needs_of_a_preset() {
    // A preset's hash table is whole from the start: 16 MB at -6, 64 at
    // -9. Its tree, 64 MB and 512, comes with the input, 8 bytes for each.
    for format in ["xz", "lzma"] {
        for (level, size, mebibytes) in [
            (6, 9, 18),
            (6, 256 << 10, 20),
            (9, 9, 66),
            (9, 256 << 10, 68),
        ] {
            let held = held(format, level, size);
            assert!(
                held < mebibytes << 20,
                "{format} -{level} held {held} bytes for {size}"
            );
        }
    }
}
