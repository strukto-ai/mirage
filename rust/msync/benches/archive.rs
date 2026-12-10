use std::time::Instant;

use msync::{Control, Decoder, Digest, Directory, Encoder, Entry, Event, File, Purpose};

const DIRECTORIES: usize = 200;
const FILES_PER_DIRECTORY: usize = 100;
const RUNS: usize = 5;

/// A hydrate of 200 directories holding 100 files each, sized from 1 byte to
/// 19.5 KB so the archive is about 195 MB.
fn tree() -> Vec<(Entry, Vec<u8>)> {
    let mut entries = Vec::new();
    for directory in 0..DIRECTORIES {
        let parent = format!("d{directory:04}");
        entries.push((
            Entry::Directory(Directory {
                path: parent.clone(),
                mode: 0o755,
                mtime_ns: 1_700_000_000_000_000_000,
            }),
            Vec::new(),
        ));
        for file in 0..FILES_PER_DIRECTORY {
            let index = directory * FILES_PER_DIRECTORY + file;
            let size = (index * 7919) % 19_500 + 1;
            let body: Vec<u8> = (0..size).map(|at| (at ^ index) as u8).collect();
            entries.push((
                Entry::File(File {
                    path: format!("{parent}/f{file:03}"),
                    mode: 0o644,
                    mtime_ns: 1_700_000_000_000_000_000,
                    size: size as u64,
                    sha256: Digest::of(&body),
                }),
                body,
            ));
        }
    }
    entries
}

fn encode(control: &Control, entries: &[(Entry, Vec<u8>)], capacity: usize) -> Vec<u8> {
    let mut out = Vec::with_capacity(capacity);
    let mut encoder = Encoder::new(control, &mut out).unwrap();
    for (entry, body) in entries {
        encoder.entry(entry, &mut out).unwrap();
        encoder.body(body).unwrap();
        out.extend_from_slice(body);
    }
    encoder.finish(&mut out).unwrap();
    out
}

fn decode(archive: &[u8]) -> u64 {
    let mut decoder = Decoder::new();
    let mut bytes = 0;
    for mut chunk in archive.chunks(96 * 1024) {
        while let Some(event) = decoder.next(&mut chunk).unwrap() {
            if let Event::Body(body) = event {
                bytes += body.len() as u64;
            }
        }
    }
    decoder.finish().unwrap();
    bytes
}

fn median(mut seconds: Vec<f64>) -> f64 {
    seconds.sort_by(f64::total_cmp);
    seconds[seconds.len() / 2]
}

fn main() {
    let control = Control {
        purpose: Purpose::Hydrate,
        root: "main".to_owned(),
        incarnation: "0".repeat(32),
        epoch: None,
        attempt: None,
        base: None,
        target: Some(1),
    };
    let entries = tree();
    let archive = encode(&control, &entries, 0);
    let body_bytes: u64 = entries.iter().map(|(_, body)| body.len() as u64).sum();
    let mb = archive.len() as f64 / 1e6;
    println!(
        "archive: {mb:.1} MB, {} entries, {:.1} MB of bodies",
        entries.len(),
        body_bytes as f64 / 1e6
    );
    let mut encodes = Vec::new();
    let mut decodes = Vec::new();
    for _ in 0..RUNS {
        let started = Instant::now();
        let again = encode(&control, &entries, archive.len());
        encodes.push(started.elapsed().as_secs_f64());
        assert_eq!(again, archive);
        let started = Instant::now();
        assert_eq!(decode(&archive), body_bytes);
        decodes.push(started.elapsed().as_secs_f64());
    }
    let (encode, decode) = (median(encodes), median(decodes));
    println!(
        "encode: {:.3} s, {:.0} MB/s (median of {RUNS})",
        encode,
        mb / encode
    );
    println!(
        "decode: {:.3} s, {:.0} MB/s (median of {RUNS})",
        decode,
        mb / decode
    );
}
