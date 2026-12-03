use memchr::memmem;

use super::text::escaped;

/// A file format told by its bytes: the description and MIME type. A
/// format with no MIME type of its own leaves the MIME answer to what the
/// content would say without it.
pub(super) struct Found {
    pub(super) words: Vec<u8>,
    pub(super) mime: Option<&'static str>,
}

fn found(words: impl Into<Vec<u8>>, mime: &'static str) -> Option<Found> {
    Some(Found {
        words: words.into(),
        mime: Some(mime),
    })
}

fn untyped(words: impl Into<Vec<u8>>) -> Option<Found> {
    Some(Found {
        words: words.into(),
        mime: None,
    })
}

fn byte(data: &[u8], at: usize) -> u8 {
    data.get(at).copied().unwrap_or(0)
}

fn pair(data: &[u8], at: usize) -> [u8; 2] {
    [byte(data, at), byte(data, at + 1)]
}

fn quad(data: &[u8], at: usize) -> [u8; 4] {
    [
        byte(data, at),
        byte(data, at + 1),
        byte(data, at + 2),
        byte(data, at + 3),
    ]
}

fn u16le(data: &[u8], at: usize) -> u16 {
    u16::from_le_bytes(pair(data, at))
}

fn u16be(data: &[u8], at: usize) -> u16 {
    u16::from_be_bytes(pair(data, at))
}

fn u32le(data: &[u8], at: usize) -> u32 {
    u32::from_le_bytes(quad(data, at))
}

fn u32be(data: &[u8], at: usize) -> u32 {
    u32::from_be_bytes(quad(data, at))
}

/// The format the bytes open with, if `file` names one.
pub(super) fn detect(head: &[u8], size: u64, tail: Option<&[u8]>) -> Option<Found> {
    tar(head)
        .or_else(|| png(head))
        .or_else(|| gif(head))
        .or_else(|| jpeg(head))
        .or_else(|| pdf(head))
        .or_else(|| gzip(head, size, tail))
        .or_else(|| bzip2(head))
        .or_else(|| xz(head))
        .or_else(|| lzma(head))
        .or_else(|| zstd(head))
        .or_else(|| seven_zip(head))
        .or_else(|| rar(head))
        .or_else(|| riff(head))
        .or_else(|| tiff(head).and_then(|words| found(words, "image/tiff")))
        .or_else(|| sqlite(head))
        .or_else(|| wasm(head))
        .or_else(|| java_class(head))
        .or_else(|| parquet(head))
        .or_else(|| ar(head))
        .or_else(|| zip(head, size))
        .or_else(|| elf(head))
        .or_else(|| id3(head))
        .or_else(|| prepended_zip(head, size, tail))
}

fn tar(head: &[u8]) -> Option<Found> {
    let block = head.get(..512)?;
    let words = match &block[257..265] {
        b"ustar  \0" => "POSIX tar archive (GNU)",
        magic if magic.starts_with(b"ustar\0") => "POSIX tar archive",
        _ if checksum_holds(block) => "tar archive",
        _ => return None,
    };
    found(words, "application/x-tar")
}

/// A header block whose stored checksum, octal, is the sum of its bytes
/// with the checksum field counted as blanks.
fn checksum_holds(block: &[u8]) -> bool {
    let field = &block[148..156];
    let digits: Vec<u8> = field
        .iter()
        .copied()
        .skip_while(|&byte| byte == b' ')
        .take_while(|byte| (b'0'..=b'7').contains(byte))
        .collect();
    let Some(stored) = std::str::from_utf8(&digits)
        .ok()
        .and_then(|digits| u32::from_str_radix(digits, 8).ok())
    else {
        return false;
    };
    let sum: u32 = block
        .iter()
        .enumerate()
        .map(|(at, &byte)| {
            if (148..156).contains(&at) {
                u32::from(b' ')
            } else {
                u32::from(byte)
            }
        })
        .sum();
    block[0] != 0 && sum == stored
}

fn png(head: &[u8]) -> Option<Found> {
    if !head.starts_with(b"\x89PNG\r\n\x1a\n") || head.get(12..16) != Some(b"IHDR") {
        return None;
    }
    let color = match byte(head, 25) {
        0 => " grayscale,",
        2 => "/color RGB,",
        3 => " colormap,",
        4 => " gray+alpha,",
        6 => "/color RGBA,",
        _ => "",
    };
    let interlace = match byte(head, 28) {
        0 => "non-interlaced",
        1 => "interlaced",
        _ => "",
    };
    found(
        format!(
            "PNG image data, {} x {}, {}-bit{color} {interlace}",
            u32be(head, 16),
            u32be(head, 20),
            byte(head, 24),
        ),
        "image/png",
    )
}

fn gif(head: &[u8]) -> Option<Found> {
    if !head.starts_with(b"GIF8") {
        return None;
    }
    let mut words = String::from("GIF image data");
    if let Some(version @ (b"7a" | b"9a")) = head.get(4..6) {
        words.push_str(&format!(", version 8{},", String::from_utf8_lossy(version)));
    }
    if head.len() >= 10 {
        words.push_str(&format!(" {} x {}", u16le(head, 6), u16le(head, 8)));
    }
    found(words, "image/gif")
}

fn jpeg(head: &[u8]) -> Option<Found> {
    if head.len() < 4 || !head.starts_with(b"\xff\xd8\xff") {
        return None;
    }
    let mut words = b"JPEG image data".to_vec();
    if head[3] == 0xe0 && head.get(6..11) == Some(b"JFIF\0") {
        let units = match byte(head, 13) {
            0 => ", aspect ratio",
            1 => ", resolution (DPI)",
            2 => ", resolution (DPCM)",
            _ => "",
        };
        words.extend_from_slice(
            format!(
                ", JFIF standard {}.{:02}{units}, density {}x{}, segment length {}",
                byte(head, 11),
                byte(head, 12),
                u16be(head, 14),
                u16be(head, 16),
                u16be(head, 4),
            )
            .as_bytes(),
        );
    } else if head[3] == 0xe1 && head.get(6..12) == Some(b"Exif\0\0") {
        words.extend_from_slice(b", Exif standard: [");
        words.extend_from_slice(&tiff(&head[12..]).unwrap_or_default());
        words.push(b']');
    }
    let mut at = 2;
    while let (Some(0xff), Some(&marker), Some(length)) = (
        head.get(at),
        head.get(at + 1),
        head.get(at + 2..at + 4)
            .map(|length| usize::from(u16::from_be_bytes([length[0], length[1]]))),
    ) {
        match marker {
            0xfe => {
                let body = head
                    .get(at + 4..(at + 2 + length).min(head.len()))
                    .unwrap_or_default();
                let text = body.split(|&byte| byte == 0).next().unwrap_or_default();
                words.extend_from_slice(b", comment: \"");
                words.extend_from_slice(&escaped(text));
                words.push(b'"');
            }
            0xc0..=0xc2 => {
                let kind =
                    ["baseline", "extended sequential", "progressive"][usize::from(marker - 0xc0)];
                words.extend_from_slice(
                    format!(
                        ", {kind}, precision {}, {}x{}, components {}",
                        byte(head, at + 4),
                        u16be(head, at + 7),
                        u16be(head, at + 5),
                        byte(head, at + 9),
                    )
                    .as_bytes(),
                );
                break;
            }
            0xc3 | 0xc5..=0xc7 | 0xc9..=0xcb | 0xcd..=0xcf | 0xd9 => break,
            _ => {}
        }
        at += 2 + length;
    }
    found(words, "image/jpeg")
}

/// A TIFF header and its first directory, as `file` describes one inside
/// a JPEG's Exif block too: the byte order, the entry count and the tags
/// it knows, in directory order.
fn tiff(data: &[u8]) -> Option<Vec<u8>> {
    let little = match data.get(..4)? {
        b"II*\0" => true,
        b"MM\0*" => false,
        _ => return None,
    };
    let half = |at: usize| {
        if little {
            u16le(data, at)
        } else {
            u16be(data, at)
        }
    };
    let word = |at: usize| {
        if little {
            u32le(data, at)
        } else {
            u32be(data, at)
        }
    };
    let mut words = format!(
        "TIFF image data, {}",
        if little {
            "little-endian"
        } else {
            "big-endian"
        }
    )
    .into_bytes();
    if data.len() < 8 {
        return Some(words);
    }
    let directory = usize::try_from(word(4)).unwrap_or(usize::MAX);
    let count = usize::from(half(directory));
    words.extend_from_slice(format!(", direntries={count}").as_bytes());
    for entry in 0..count {
        let at = directory.saturating_add(2 + 12 * entry);
        if data.len() < at.saturating_add(12) {
            break;
        }
        let value = half(at + 8);
        let text = || {
            let start = usize::try_from(word(at + 8)).ok()?;
            let rest = data.get(start..)?;
            Some(escaped(
                rest.split(|&byte| byte == 0).next().unwrap_or_default(),
            ))
        };
        let said: Option<Vec<u8>> = match half(at) {
            0x100 => Some(format!("width={value}").into_bytes()),
            0x101 => Some(format!("height={value}").into_bytes()),
            0x102 => Some(format!("bps={value}").into_bytes()),
            0x103 => compression(value).map(|name| format!("compression={name}").into_bytes()),
            0x106 => Some(format!("PhotometricInterpretation={}", photometric(value)).into_bytes()),
            0x10e => text().map(|text| [b"description=".as_slice(), &text].concat()),
            0x10f => text().map(|text| [b"manufacturer=".as_slice(), &text].concat()),
            0x110 => text().map(|text| [b"model=".as_slice(), &text].concat()),
            0x112 => Some(format!("orientation={}", orientation(value)).into_bytes()),
            0x11a => Some(format!("xresolution={}", word(at + 8)).into_bytes()),
            0x11b => Some(format!("yresolution={}", word(at + 8)).into_bytes()),
            0x128 => Some(format!("resolutionunit={value}").into_bytes()),
            0x131 => text().map(|text| [b"software=".as_slice(), &text].concat()),
            0x132 => text().map(|text| [b"datetime=".as_slice(), &text].concat()),
            0x8298 => text().map(|text| [b"copyright=".as_slice(), &text].concat()),
            0x8825 => Some(b"GPS-Data".to_vec()),
            _ => None,
        };
        if let Some(said) = said {
            words.extend_from_slice(b", ");
            words.extend_from_slice(&said);
        }
    }
    Some(words)
}

fn orientation(value: u16) -> String {
    match value {
        1 => "upper-left".into(),
        3 => "lower-right".into(),
        6 => "upper-right".into(),
        8 => "lower-left".into(),
        9 => "undefined".into(),
        other => format!("[*{other}*]"),
    }
}

fn compression(value: u16) -> Option<&'static str> {
    Some(match value {
        1 => "none",
        2 => "huffman",
        3 => "bi-level group 3",
        4 => "bi-level group 4",
        5 => "LZW",
        6 => "JPEG (old)",
        7 => "JPEG",
        8 => "deflate",
        32773 => "PackBits (Macintosh RLE)",
        32946 => "Deflate (PKZIP)",
        34712 => "JPEG2000",
        _ => return None,
    })
}

fn photometric(value: u16) -> String {
    match value {
        0 => "WhiteIsZero".into(),
        1 => "BlackIsZero".into(),
        2 => "RGB".into(),
        3 => "RGB Palette".into(),
        4 => "Transparency Mask".into(),
        5 => "CMYK".into(),
        6 => "YCbCr".into(),
        8 => "CIELab".into(),
        other => format!("(unknown=0x{other:x})"),
    }
}

fn pdf(head: &[u8]) -> Option<Found> {
    let rest = head.strip_prefix(b"%PDF-")?;
    let mut words = [
        b"PDF document, version ".as_slice(),
        &escaped(&rest[..rest.len().min(3)]),
    ]
    .concat();
    if let Some(pages) = page_count(head) {
        words.extend_from_slice(b", ");
        words.extend_from_slice(pages);
        words.extend_from_slice(b" page(s)");
    }
    found(words, "application/pdf")
}

/// The digits after the first `/Count` key, past blanks.
fn page_count(head: &[u8]) -> Option<&[u8]> {
    let rest = &head[memmem::find(head, b"/Count")? + 6..];
    let start = rest.iter().position(|byte| !byte.is_ascii_whitespace())?;
    let digits = &rest[start..];
    let end = digits
        .iter()
        .position(|byte| !byte.is_ascii_digit())
        .unwrap_or(digits.len());
    (end > 0).then(|| &digits[..end])
}

const WEEKDAYS: [&str; 7] = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS: [&str; 12] = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

/// The calendar date of a day counted from 1970-01-01.
fn civil(days: i64) -> (i64, usize, i64) {
    let shifted = days + 719_468;
    let era = shifted.div_euclid(146_097);
    let day_of_era = shifted.rem_euclid(146_097);
    let year_of_era =
        (day_of_era - day_of_era / 1460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let month_index = (5 * day_of_year + 2) / 153;
    let day = day_of_year - (153 * month_index + 2) / 5 + 1;
    let month = if month_index < 10 {
        month_index + 3
    } else {
        month_index - 9
    };
    let year = year_of_era + era * 400 + i64::from(month <= 2);
    (year, usize::try_from(month - 1).unwrap_or(0), day)
}

/// Seconds since the epoch as `ctime` writes them in UTC.
fn ctime(seconds: i64) -> String {
    let days = seconds.div_euclid(86_400);
    let clock = seconds.rem_euclid(86_400);
    let (year, month, day) = civil(days);
    let weekday = usize::try_from((days + 4).rem_euclid(7)).unwrap_or(0);
    format!(
        "{} {} {day:2} {:02}:{:02}:{:02} {year}",
        WEEKDAYS[weekday],
        MONTHS[month],
        clock / 3600,
        clock / 60 % 60,
        clock % 60,
    )
}

fn gzip(head: &[u8], size: u64, tail: Option<&[u8]>) -> Option<Found> {
    if !head.starts_with(b"\x1f\x8b") || head.len() < 4 {
        return None;
    }
    let mut words = String::from("gzip compressed data");
    if head.len() < 10 {
        return found(words, "application/gzip");
    }
    let (method, flags, xfl, os) = (head[2], head[3], head[8], head[9]);
    if method != 8 {
        words.push_str(if method < 8 {
            ", reserved method"
        } else {
            ", unknown method"
        });
    }
    for (bit, said) in [(1, ", ASCII"), (2, ", has CRC"), (4, ", extra field")] {
        if flags & bit != 0 {
            words.push_str(said);
        }
    }
    let mut words = words.into_bytes();
    if flags & 8 != 0 && flags & 4 == 0 {
        let name = head[10..]
            .split(|&byte| byte == 0 || byte == b'\n')
            .next()
            .unwrap_or_default();
        words.extend_from_slice(b", was \"");
        words.extend_from_slice(&escaped(name));
        words.push(b'"');
    }
    let mut more = String::new();
    if flags & 16 != 0 {
        more.push_str(", has comment");
    }
    if flags & 32 != 0 {
        more.push_str(", encrypted");
    }
    let modified = u32le(head, 4);
    if modified != 0 && modified <= i32::MAX as u32 {
        more.push_str(&format!(", last modified: {}", ctime(i64::from(modified))));
    }
    match xfl {
        2 => more.push_str(", max compression"),
        4 => more.push_str(", max speed"),
        _ => {}
    }
    if let Some(system) = gzip_system(os) {
        more.push_str(", from ");
        more.push_str(system);
    }
    let end: &[u8] = match usize::try_from(size) {
        Ok(size) if size <= head.len() => &head[..size],
        _ => tail.unwrap_or_default(),
    };
    let original = end
        .len()
        .checked_sub(4)
        .map_or(0, |start| u32le(end, start));
    more.push_str(&format!(", original size modulo 2^32 {original}"));
    words.extend_from_slice(more.as_bytes());
    found(words, "application/gzip")
}

fn gzip_system(os: u8) -> Option<&'static str> {
    Some(match os {
        0 => "FAT filesystem (MS-DOS, OS/2, NT)",
        1 => "Amiga",
        2 => "VMS",
        3 => "Unix",
        4 => "VM/CMS",
        5 => "Atari",
        6 => "HPFS filesystem (OS/2, NT)",
        7 => "MacOS",
        8 => "Z-System",
        9 => "CP/M",
        10 => "TOPS/20",
        11 => "NTFS filesystem (NT)",
        12 => "QDOS",
        13 => "Acorn RISCOS",
        _ => return None,
    })
}

fn bzip2(head: &[u8]) -> Option<Found> {
    let rest = head.strip_prefix(b"BZh")?;
    let mut words = b"bzip2 compressed data".to_vec();
    if let Some(size) = rest.get(..1) {
        words.extend_from_slice(b", block size = ");
        words.extend_from_slice(&escaped(size));
        words.extend_from_slice(b"00k");
    }
    found(words, "application/x-bzip2")
}

fn xz(head: &[u8]) -> Option<Found> {
    if !head.starts_with(b"\xfd7zXZ\0") {
        return None;
    }
    let check = match head.get(7) {
        Some(0) => " NONE",
        Some(1) => " CRC32",
        Some(4) => " CRC64",
        Some(10) => " SHA-256",
        _ => "",
    };
    found(
        format!("XZ compressed data, checksum{check}"),
        "application/x-xz",
    )
}

fn lzma(head: &[u8]) -> Option<Found> {
    if head.len() < 14 || head[0] != 0x5d || head[1] != 0 || head[13] != 0 {
        return None;
    }
    let size = u64::from_le_bytes(head[5..13].try_into().ok()?);
    let words = if size == u64::MAX {
        "LZMA compressed data, streamed".to_string()
    } else {
        format!("LZMA compressed data, non-streamed, size {size}")
    };
    found(words, "application/x-lzma")
}

fn zstd(head: &[u8]) -> Option<Found> {
    if !head.starts_with(b"\x28\xb5\x2f\xfd") {
        return None;
    }
    let descriptor = byte(head, 4);
    let start = if descriptor & 0x20 != 0 { 5 } else { 6 };
    let id = match descriptor & 3 {
        1 => u32::from(byte(head, start)),
        2 => u32::from(u16le(head, start)),
        3 => u32le(head, start),
        _ => 0,
    };
    let id = if id == 0 {
        "None".to_string()
    } else {
        id.to_string()
    };
    found(
        format!("Zstandard compressed data (v0.8+), Dictionary ID: {id}"),
        "application/zstd",
    )
}

fn seven_zip(head: &[u8]) -> Option<Found> {
    if !head.starts_with(b"7z\xbc\xaf\x27\x1c") {
        return None;
    }
    found(
        format!(
            "7-zip archive data, version {}.{}",
            byte(head, 6),
            byte(head, 7)
        ),
        "application/x-7z-compressed",
    )
}

fn rar(head: &[u8]) -> Option<Found> {
    if head.starts_with(b"Rar!\x1a\x07\x01\x00") {
        return found("RAR archive data, v5", "application/vnd.rar");
    }
    if head.starts_with(b"Rar!\x1a\x07\x00") {
        return found("RAR archive data", "application/vnd.rar");
    }
    None
}

fn riff(head: &[u8]) -> Option<Found> {
    let order = match head.get(..4)? {
        b"RIFF" => "little-endian",
        b"RIFX" => "big-endian",
        _ => return None,
    };
    let mut words = format!("RIFF ({order}) data");
    let mime = match head.get(8..12) {
        Some(b"WEBP") => {
            words.push_str(", Web/P image");
            webp(head, &mut words);
            "image/webp"
        }
        Some(b"WAVE") => {
            words.push_str(", WAVE audio");
            if order == "little-endian" && head.get(12..16) == Some(b"fmt ") && u16le(head, 20) == 1
            {
                let channels = match u16le(head, 22) {
                    1 => "mono".to_string(),
                    2 => "stereo".to_string(),
                    other => format!("{other} channels"),
                };
                words.push_str(&format!(
                    ", Microsoft PCM, {} bit, {channels} {} Hz",
                    u16le(head, 34),
                    u32le(head, 24)
                ));
            }
            "audio/x-wav"
        }
        Some(b"AVI ") => {
            words.push_str(", AVI");
            "video/x-msvideo"
        }
        _ => "application/octet-stream",
    };
    found(words, mime)
}

fn webp(head: &[u8], words: &mut String) {
    const SCALES: [&str; 4] = ["none", "5/4", "5/3", "2"];
    match head.get(12..16) {
        Some(b"VP8 ") if head.get(23..26) == Some(b"\x9d\x01\x2a") && head.len() > 29 => {
            let across = byte(head, 27);
            words.push_str(&format!(
                ", VP8 encoding, {}x{}, Scaling: [{}]x[{}], {}, {}",
                u16le(head, 26) & 0x3fff,
                u16le(head, 28) & 0x3fff,
                SCALES[usize::from(across >> 6)],
                SCALES[usize::from(byte(head, 29) >> 6)],
                if across & 0x80 == 0 {
                    "YUV color"
                } else {
                    "bad color specification"
                },
                if across & 0x40 == 0 {
                    "decoders should clamp"
                } else {
                    "no clamping required"
                },
            ));
        }
        Some(b"VP8L") => words.push_str(", lossless"),
        Some(b"VP8X") => {
            let flags = byte(head, 20);
            if flags & 0x02 != 0 {
                words.push_str(", animated");
            }
            if flags & 0x10 != 0 {
                words.push_str(", with alpha");
            }
            let span = |at: usize| {
                u32::from_le_bytes([byte(head, at), byte(head, at + 1), byte(head, at + 2), 0])
            };
            words.push_str(&format!(", {}+1x{}+1", span(24), span(27)));
        }
        _ => {}
    }
}

fn sqlite(head: &[u8]) -> Option<Found> {
    if !head.starts_with(b"SQLite format 3\0") || head.len() < 100 || !matches!(head[18], 1 | 2) {
        return None;
    }
    let mut words = String::from("SQLite 3.x database");
    let application = u32be(head, 68);
    if application != 0 {
        words.push_str(&format!(", application id {application}"));
    }
    let user = u32be(head, 60);
    if user != 0 {
        words.push_str(&format!(", user version {user} (0x{user:x})"));
    }
    words.push_str(&format!(
        ", last written using SQLite version {}",
        u32be(head, 96)
    ));
    if head[18] == 2 || head[19] == 2 {
        words.push_str(&format!(
            ", writer version {}, read version {}",
            head[18], head[19]
        ));
    }
    let encoding = match u32be(head, 56) {
        2 => "UTF-16 little endian",
        3 => "UTF-16 big endian",
        _ => "UTF-8",
    };
    words.push_str(&format!(
        ", file counter {}, database pages {}, cookie 0x{:x}, schema {}, {encoding}, version-valid-for {}",
        u32be(head, 24),
        u32be(head, 28),
        u32be(head, 40),
        u32be(head, 44),
        u32be(head, 92),
    ));
    found(words, "application/vnd.sqlite3")
}

fn wasm(head: &[u8]) -> Option<Found> {
    if !head.starts_with(b"\0asm") {
        return None;
    }
    let mut words = String::from("WebAssembly (wasm) binary module");
    if head.len() >= 8 {
        let version = u32le(head, 4);
        words.push_str(&format!(" version 0x{version:x}"));
        if version == 1 {
            words.push_str(" (MVP)");
        }
    }
    found(words, "application/wasm")
}

fn java_class(head: &[u8]) -> Option<Found> {
    if !head.starts_with(b"\xca\xfe\xba\xbe") || head.len() < 8 {
        return None;
    }
    let major = u16be(head, 6);
    if major < 44 {
        return None;
    }
    let release = match major {
        46..=52 => format!(" (Java 1.{})", major - 44),
        53.. => format!(" (Java SE {})", major - 44),
        _ => String::new(),
    };
    found(
        format!(
            "compiled Java class data, version {major}.{}{release}",
            u16be(head, 4)
        ),
        "application/x-java-applet",
    )
}

fn parquet(head: &[u8]) -> Option<Found> {
    if head.starts_with(b"PAR1") {
        return untyped("Apache Parquet");
    }
    None
}

fn ar(head: &[u8]) -> Option<Found> {
    if head.starts_with(b"!<arch>\n") {
        return found("current ar archive", "application/x-archive");
    }
    None
}

fn id3(head: &[u8]) -> Option<Found> {
    let rest = head.strip_prefix(b"ID3")?;
    let mut words = String::from("Audio file with ID3 version 2");
    for part in rest.iter().take(2) {
        words.push_str(&format!(".{part}"));
    }
    untyped(words)
}

/// A file that ends in a zip end record but opens with something else,
/// as a self-extracting archive does.
fn prepended_zip(head: &[u8], size: u64, tail: Option<&[u8]>) -> Option<Found> {
    let end: &[u8] = match usize::try_from(size) {
        Ok(size) if size <= head.len() => &head[..size],
        _ => tail?,
    };
    let record = end.get(end.len().checked_sub(22)?..)?;
    if record.starts_with(b"PK\x05\x06") {
        return found("Zip archive, with extra data prepended", ZIP);
    }
    None
}

const ZIP: &str = "application/zip";

fn zip(head: &[u8], size: u64) -> Option<Found> {
    if head.starts_with(b"PK\x05\x06") {
        return found("Zip archive data (empty)", ZIP);
    }
    if !head.starts_with(b"PK\x03\x04") {
        return None;
    }
    if let Some(packaged) = packaged(head) {
        return Some(packaged);
    }
    if let Some(words) = central(head, size) {
        return found(words, ZIP);
    }
    if head.len() < 50 {
        return None;
    }
    let needed = u16le(head, 4);
    found(
        format!(
            "Zip archive data, at least v{}.{} to extract, compression method={}",
            needed / 10,
            needed % 10,
            zip_method(u16le(head, 8)),
        ),
        ZIP,
    )
}

/// A zip that holds a document format: one whose first member is
/// `mimetype` (EPUB, OpenDocument), or an Office Open XML package told by
/// the names of its second and third members.
fn packaged(head: &[u8]) -> Option<Found> {
    let name_end = 30 + usize::from(u16le(head, 26));
    let name = head.get(30..name_end)?;
    if name == b"mimetype" {
        let start = name_end + usize::from(u16le(head, 28));
        let length = usize::try_from(u32le(head, 18)).unwrap_or(usize::MAX);
        let rest = head.get(start..).unwrap_or_default();
        return Some(open_document(&rest[..rest.len().min(length)]));
    }
    if name != b"[Content_Types].xml" && name != b"_rels/.rels" {
        return None;
    }
    let skip = |at: usize| at + 49 + usize::try_from(u32le(head, at + 18)).unwrap_or(0);
    let second = member_from(head, skip(0), 2000)?;
    if let Some(office) = office_part(head, second) {
        return Some(office);
    }
    let third = member_from(head, skip(second), 1000)?;
    office_part(head, third).or_else(|| found("Microsoft OOXML", "application/octet-stream"))
}

/// The next local header that starts within `reach` bytes of `from`.
fn member_from(head: &[u8], from: usize, reach: usize) -> Option<usize> {
    let window = head.get(from..(from + reach + 3).min(head.len()))?;
    memmem::find(window, b"PK\x03\x04").map(|at| from + at)
}

fn office_part(head: &[u8], at: usize) -> Option<Found> {
    const PARTS: &[(&[u8], &str, &str)] = &[
        (
            b"word/",
            "Microsoft Word 2007+",
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        ),
        (
            b"ppt/",
            "Microsoft PowerPoint 2007+",
            "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        ),
        (
            b"xl/",
            "Microsoft Excel 2007+",
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        ),
        (
            b"visio/",
            "Microsoft Visio 2013+",
            "application/vnd.ms-visio.drawing.main+xml",
        ),
    ];
    let name = head.get(at + 30..).unwrap_or_default();
    PARTS
        .iter()
        .find(|(prefix, _, _)| name.starts_with(prefix))
        .and_then(|(_, words, mime)| found(*words, mime))
}

fn open_document(mimetype: &[u8]) -> Found {
    const TYPES: &[(&str, &str)] = &[
        (
            "application/vnd.oasis.opendocument.text",
            "OpenDocument Text",
        ),
        (
            "application/vnd.oasis.opendocument.text-template",
            "OpenDocument Text Template",
        ),
        (
            "application/vnd.oasis.opendocument.text-master",
            "OpenDocument Master Document",
        ),
        (
            "application/vnd.oasis.opendocument.text-web",
            "OpenDocument HTML Document Template",
        ),
        (
            "application/vnd.oasis.opendocument.spreadsheet",
            "OpenDocument Spreadsheet",
        ),
        (
            "application/vnd.oasis.opendocument.spreadsheet-template",
            "OpenDocument Spreadsheet Template",
        ),
        (
            "application/vnd.oasis.opendocument.presentation",
            "OpenDocument Presentation",
        ),
        (
            "application/vnd.oasis.opendocument.presentation-template",
            "OpenDocument Presentation Template",
        ),
        (
            "application/vnd.oasis.opendocument.graphics",
            "OpenDocument Drawing",
        ),
        (
            "application/vnd.oasis.opendocument.graphics-template",
            "OpenDocument Drawing Template",
        ),
        (
            "application/vnd.oasis.opendocument.chart",
            "OpenDocument Chart",
        ),
        (
            "application/vnd.oasis.opendocument.chart-template",
            "OpenDocument Chart Template",
        ),
        (
            "application/vnd.oasis.opendocument.formula",
            "OpenDocument Formula",
        ),
        (
            "application/vnd.oasis.opendocument.formula-template",
            "OpenDocument Formula Template",
        ),
        (
            "application/vnd.oasis.opendocument.image",
            "OpenDocument Image",
        ),
        (
            "application/vnd.oasis.opendocument.image-template",
            "OpenDocument Image Template",
        ),
        (
            "application/vnd.oasis.opendocument.database",
            "OpenDocument Database",
        ),
        (
            "application/vnd.sun.xml.writer",
            "OpenOffice.org 1.x Writer document",
        ),
    ];
    if mimetype.starts_with(b"application/epub+zip") {
        return Found {
            words: b"EPUB document".to_vec(),
            mime: Some("application/epub+zip"),
        };
    }
    match TYPES.iter().find(|(mime, _)| mime.as_bytes() == mimetype) {
        Some((mime, words)) => Found {
            words: words.as_bytes().to_vec(),
            mime: Some(mime),
        },
        None => Found {
            words: [
                b"Zip data (MIME type \"".as_slice(),
                &escaped(mimetype),
                b"\"?)",
            ]
            .concat(),
            mime: Some(ZIP),
        },
    }
}

/// The first central directory entry of a whole zip whose end record
/// closes the file, described as `file` does when it can reach it.
fn central(head: &[u8], size: u64) -> Option<String> {
    let size = usize::try_from(size)
        .ok()
        .filter(|&size| size <= head.len())?;
    let end = head.get(size.checked_sub(22)?..size)?;
    if !end.starts_with(b"PK\x05\x06") {
        return None;
    }
    let start = usize::try_from(u32le(end, 16)).ok()?;
    let entry = head.get(start..start.checked_add(46)?)?;
    if !entry.starts_with(b"PK\x01\x02") {
        return None;
    }
    let made = u16le(entry, 4);
    let version = made & 0xff;
    let system = zip_system((made >> 8) as u8)
        .map(|name| format!(" {name}"))
        .unwrap_or_default();
    let needed = u16le(entry, 6);
    Some(format!(
        "Zip archive data, made by v{}.{}{system}, extract using at least v{}.{}, last modified {}, uncompressed size {}, method={}",
        version / 10,
        version % 10,
        needed / 10,
        needed % 10,
        dos_time(u16le(entry, 14), u16le(entry, 12)),
        u32le(entry, 24),
        zip_method(u16le(entry, 10)),
    ))
}

fn dos_time(date: u16, time: u16) -> String {
    let month = usize::from((date >> 5) & 15);
    format!(
        "{} {:02} {} {:02}:{:02}:{:02}",
        MONTHS.get(month.wrapping_sub(1)).copied().unwrap_or("?"),
        date & 31,
        1980 + (date >> 9),
        time >> 11,
        (time >> 5) & 63,
        (time & 31) * 2,
    )
}

fn zip_system(system: u8) -> Option<&'static str> {
    Some(match system {
        1 => "Amiga",
        2 => "OpenVMS",
        3 => "UNIX",
        4 => "VM/CMS",
        5 => "Atari ST",
        6 => "OS/2",
        7 => "Macintosh",
        8 => "Z-System",
        9 => "CP/M",
        10 => "Windows NTFS",
        11 => "MVS",
        12 => "VSE",
        13 => "Acorn Risc",
        14 => "VFAT",
        15 => "alternate MVS",
        16 => "BeOS",
        17 => "Tandem",
        18 => "OS/400",
        19 => "OS X",
        _ => return None,
    })
}

fn zip_method(method: u16) -> String {
    match method {
        0 => "store",
        1 => "Shrinking",
        6 => "Imploding",
        8 => "deflate",
        9 => "deflate64",
        12 => "bzip2",
        14 => "lzma",
        19 => "IBM LZ77 (z/Architecture)",
        93 => "Zstd",
        95 => "xz",
        96 => "Jpeg",
        97 => "WavPack",
        98 => "PPMd",
        99 => "AES Encrypted",
        other => return format!("[0x{other:x}]"),
    }
    .to_string()
}

fn elf(head: &[u8]) -> Option<Found> {
    if !head.starts_with(b"\x7fELF") {
        return None;
    }
    let mut words = String::from("ELF");
    match head.get(4) {
        Some(1) => words.push_str(" 32-bit"),
        Some(2) => words.push_str(" 64-bit"),
        _ => {}
    }
    let little = match head.get(5) {
        Some(1) => {
            words.push_str(" LSB");
            true
        }
        Some(2) => {
            words.push_str(" MSB");
            false
        }
        _ => return found(words, "application/octet-stream"),
    };
    if head.len() < 20 {
        return found(words, "application/octet-stream");
    }
    let half = |at| {
        if little {
            u16le(head, at)
        } else {
            u16be(head, at)
        }
    };
    let (kind, mime) = match half(16) {
        1 => (" relocatable", "application/x-object"),
        2 => (" executable", "application/x-executable"),
        3 => (" shared object", "application/x-sharedlib"),
        4 => (" core file", "application/x-coredump"),
        _ => ("", "application/octet-stream"),
    };
    words.push_str(kind);
    let machine = match half(18) {
        3 => "Intel i386",
        0x28 => "ARM",
        0x3e => "x86-64",
        0xb7 => "ARM aarch64",
        0xf3 => "UCB RISC-V",
        _ => "",
    };
    words.push_str(&format!(", {machine}"));
    let version = if little {
        u32le(head, 20)
    } else {
        u32be(head, 20)
    };
    let abi = match byte(head, 7) {
        3 => "GNU/Linux",
        9 => "FreeBSD",
        _ => "SYSV",
    };
    if version == 1 {
        words.push_str(&format!(", version 1 ({abi})"));
    } else {
        words.push_str(&format!(", ({abi})"));
    }
    found(words, mime)
}
