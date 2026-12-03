use crate::run;

/// What `file -b` and `file -bi` say of a whole file of these bytes.
fn said(bytes: &[u8]) -> (String, String) {
    let words = run("file", &format!(r#"{{"size":{}}}"#, bytes.len()), &[bytes]);
    let mime = run(
        "file",
        &format!(r#"{{"size":{},"mime":true}}"#, bytes.len()),
        &[bytes],
    );
    assert_eq!(words.1, None);
    assert_eq!(mime.1, None);
    (
        String::from_utf8_lossy(&words.0).into_owned(),
        String::from_utf8_lossy(&mime.0).into_owned(),
    )
}

/// `file` 5.46's answers on debian:stable-slim, file by file.
const PINNED: &[(&[u8], &str, &str)] = &[
    (b"hello\n", "ASCII text", "text/plain; charset=us-ascii"),
    (
        b"h\xc3\xa9llo\n",
        "Unicode text, UTF-8 text",
        "text/plain; charset=utf-8",
    ),
    (
        b"a\r\nb\r\n",
        "ASCII text, with CRLF line terminators",
        "text/plain; charset=us-ascii",
    ),
    (b"a\rb\r", "ASCII text, with CR line terminators", "text/plain; charset=us-ascii"),
    (
        b"a\r\nb\rc\n\x85",
        "ASCII text, with CRLF, CR, LF, NEL line terminators",
        "text/plain; charset=us-ascii",
    ),
    (b"a\r", "ASCII text, with no line terminators", "text/plain; charset=us-ascii"),
    (
        b"\x1b\x1b",
        "ASCII text, with no line terminators, with escape sequences",
        "text/plain; charset=us-ascii",
    ),
    (
        b"a\x1bx\x08q\n",
        "ASCII text, with escape sequences, with overstriking",
        "text/plain; charset=us-ascii",
    ),
    (b"ab\0", "ASCII text, with no line terminators", "text/plain; charset=binary"),
    (b"ab\0\0", "ASCII text, with no line terminators", "text/plain; charset=binary"),
    (b"caf\xe9\0", "ISO-8859 text, with no line terminators", "text/plain; charset=binary"),
    (b"h\xc3\xa9\0", "data", "application/octet-stream; charset=binary"),
    (b"II*\0", "TIFF image data, little-endian", "image/tiff; charset=binary"),
    (b"hi\0there\n", "data", "application/octet-stream; charset=binary"),
    (b"\0\0", "data", "application/octet-stream; charset=binary"),
    (b"a", "very short file (no magic)", "application/octet-stream; charset=binary"),
    (b"caf\xe9\n", "ISO-8859 text", "text/plain; charset=iso-8859-1"),
    (
        b"x\x80y\n",
        "Non-ISO extended-ASCII text",
        "text/plain; charset=unknown-8bit",
    ),
    (b"\xed\xa0\x80\n", "Non-ISO extended-ASCII text", "text/plain; charset=unknown-8bit"),
    (
        b"\xef\xbb\xbfhi\n",
        "Unicode text, UTF-8 (with BOM) text",
        "text/plain; charset=utf-8",
    ),
    (
        b"\xef\xbb\xbf",
        "Unicode text, UTF-8 text, with no line terminators",
        "text/plain; charset=utf-8",
    ),
    (
        b"\xff\xfeh\0i\0\n\0",
        "Unicode text, UTF-16, little-endian text",
        "text/plain; charset=utf-16le",
    ),
    (
        b"\xfe\xff\0h\0\0",
        "Unicode text, UTF-16, big-endian text, with no line terminators",
        "text/plain; charset=utf-16be",
    ),
    (b"\xfe\xff\0h\0\0\0i", "data", "application/octet-stream; charset=binary"),
    (
        b"\xff\xfe\0\0h\0\0\0\n\0\0\0",
        "Unicode text, UTF-32, little-endian",
        "text/plain; charset=utf-32le",
    ),
    (
        b"{\"a\": 1}\n",
        "JSON text data",
        "application/json; charset=us-ascii",
    ),
    (b"{\"a\":1,}", "JSON text data", "application/json; charset=us-ascii"),
    (b"{\"a\":.5}", "JSON text data", "application/json; charset=us-ascii"),
    (b"{\"a\":1e}", "ASCII text, with no line terminators", "text/plain; charset=us-ascii"),
    (b"{\"a\":1}\n2\n", "ASCII text", "text/plain; charset=us-ascii"),
    (b"1\n", "ASCII text", "text/plain; charset=us-ascii"),
    (
        b"{\"a\":1}{\"b\":2}",
        "New Line Delimited JSON text data",
        "application/x-ndjson; charset=us-ascii",
    ),
    (
        b"{\"a\":\"\xe9\"}\n",
        "JSON text data",
        "application/json; charset=iso-8859-1",
    ),
    (b"a,b,c\n1,2,3\n", "CSV ASCII text", "text/csv; charset=us-ascii"),
    (b"a,b,c\r\n1,2,3\r\n4,5,6\r\n", "CSV ASCII text", "text/csv; charset=us-ascii"),
    (b"a,b\n1,2\n3,4\n", "ASCII text", "text/plain; charset=us-ascii"),
    (b"a,b,c\r\n1,2,3", "ASCII text, with CRLF line terminators", "text/plain; charset=us-ascii"),
    (b"\"a\nb\",c,d\n1,2,3\n", "CSV ASCII text", "text/csv; charset=us-ascii"),
    (b"a,b\"c,d\n1,2,3\n", "ASCII text", "text/plain; charset=us-ascii"),
    (
        b"a,b,\xc3\xa9\n1,2,3\n4,5,6\n",
        "CSV Unicode text, UTF-8 text",
        "text/csv; charset=utf-8",
    ),
    (
        b"#!/bin/sh\necho hi\n",
        "POSIX shell script, ASCII text executable",
        "text/x-shellscript; charset=us-ascii",
    ),
    (
        b"#!/usr/bin/sh\nx\n",
        "a /usr/bin/sh script, ASCII text executable",
        "text/plain; charset=us-ascii",
    ),
    (
        b"#!/usr/bin/env python3\nprint(1)\n",
        "Python script, ASCII text executable",
        "text/x-script.python; charset=us-ascii",
    ),
    (
        b"#!/usr/bin/env  bash\nx\n",
        "Bourne-Again shell script, ASCII text executable",
        "text/x-shellscript; charset=us-ascii",
    ),
    (
        b"#!/bin/env sh\nx\n",
        "a /bin/env sh script, ASCII text executable",
        "text/plain; charset=us-ascii",
    ),
    (
        b"#!/usr/bin/env node\nx\r\n",
        "Node.js script executable, ASCII text, with CRLF, LF line terminators",
        "application/javascript; charset=us-ascii",
    ),
    (
        b" #!/bin/sh\n",
        "ASCII text",
        "text/plain; charset=us-ascii",
    ),
    (
        b"#!/opt/x/bin/perl\nx\n",
        "Perl script text executable",
        "text/x-perl; charset=us-ascii",
    ),
    (
        b"#!/usr/bin/tclsh\nx\n",
        "Tcl/Tk script, ASCII text executable",
        "text/x-tcl; charset=us-ascii",
    ),
    (
        b"#!/usr/bin/tclsh8.6\nx\n",
        "Tcl script, ASCII text executable",
        "text/x-tcl; charset=us-ascii",
    ),
    (
        b"#!/bin/sh",
        "a /bin/sh script, ASCII text executable, with no line terminators",
        "text/plain; charset=us-ascii",
    ),
    (
        b"#!/usr/bin/env\nx\n",
        "a x script, ASCII text executable",
        "text/plain; charset=us-ascii",
    ),
    (
        b"#!/opt/thing\t-x\nx\n",
        "a /opt/thing\\011-x script, ASCII text executable",
        "text/plain; charset=us-ascii",
    ),
    (
        b"#!/opt/x\n<html>\n",
        "HTML document, ASCII text",
        "text/html; charset=us-ascii",
    ),
    (
        b"\xef\xbb\xbf#!/bin/sh\n",
        "POSIX shell script, Unicode text, UTF-8 (with BOM) text executable",
        "text/x-shellscript; charset=utf-8",
    ),
    (
        b"\xff\xfe#\0!\0/\0b\0i\0n\0/\0s\0h\0\n\0",
        "POSIX shell script, Unicode text, UTF-16, little-endian text executable",
        "text/x-shellscript; charset=utf-16le",
    ),
    (
        b"<?xml version=\"1.0\"?>\n<a/>\n",
        "XML 1.0 document, ASCII text",
        "text/xml; charset=us-ascii",
    ),
    (b"<?XML version=\"1.0\"?>\n", "XML document, ASCII text", "text/xml; charset=us-ascii"),
    (
        b"<?xml version=\"1.0\"?>\n<!DOCTYPE html>\n",
        "XHTML document text (version 1.0), ASCII text",
        "application/xhtml+xml; charset=us-ascii",
    ),
    (
        b"<svg width=\"1\"/>\n",
        "SVG Scalable Vector Graphics image, ASCII text",
        "image/svg+xml; charset=us-ascii",
    ),
    (b"<!DOCTYPE svg>\n", "SVG XML document", "image/svg+xml; charset=us-ascii"),
    (
        b"<!DOCTYPE note>\n",
        "exported SGML document, ASCII text",
        "text/plain; charset=us-ascii",
    ),
    (b"<?php\necho 1;\n", "PHP script, ASCII text", "text/x-php; charset=us-ascii"),
    (b"hello <html>\n", "HTML document, ASCII text", "text/html; charset=us-ascii"),
    (b"<htmlx>\n", "ASCII text", "text/plain; charset=us-ascii"),
    (b"<body>x</body>\n", "ASCII text", "text/plain; charset=us-ascii"),
    (b"#include <x>\n", "C source, ASCII text", "text/x-c; charset=us-ascii"),
    (b" #include <x>\n", "ASCII text", "text/plain; charset=us-ascii"),
    (b"#ifndef X\n#endif\n", "C source, ASCII text", "text/x-c; charset=us-ascii"),
    (b"#if X\n#endif\n", "ASCII text", "text/plain; charset=us-ascii"),
    (b"int main()\n{\n", "C source, ASCII text", "text/x-c; charset=us-ascii"),
    (b"main () {\n", "ASCII text", "text/plain; charset=us-ascii"),
    (b"char* s;\n", "C source, ASCII text", "text/x-c; charset=us-ascii"),
    (b"const char *s;\n", "ASCII text", "text/plain; charset=us-ascii"),
    (b"struct x;\n", "C source, ASCII text", "text/x-c; charset=us-ascii"),
    (b"class X {};\n", "C++ source, ASCII text", "text/x-c++; charset=us-ascii"),
    (b"class X {\n", "ASCII text", "text/plain; charset=us-ascii"),
    (b"using std::cout;\n", "C++ source, ASCII text", "text/x-c++; charset=us-ascii"),
    (b"public:\n<html>\n", "C++ source, ASCII text", "text/x-c++; charset=us-ascii"),
    (b"#include <x>\nclass X {};\n", "C source, ASCII text", "text/x-c; charset=us-ascii"),
    (b"#pragma once\nclass X {};\n", "C++ source, ASCII text", "text/x-c++; charset=us-ascii"),
    (
        b"def f(x, y):\n  pass\n",
        "Python script, ASCII text executable",
        "text/x-script.python; charset=us-ascii",
    ),
    (b"def f():  \n", "ASCII text", "text/plain; charset=us-ascii"),
    (
        b"class X(object): pass\n",
        "Python script, ASCII text executable",
        "text/x-script.python; charset=us-ascii",
    ),
    (b"  class X:\n", "ASCII text", "text/plain; charset=us-ascii"),
    (
        b"if __name__ == '__main__':\n",
        "Python script, ASCII text executable",
        "text/plain; charset=us-ascii",
    ),
    (
        b"if __name__ == \"__main__\":\n#include <x>\n",
        "Python script, ASCII text executable",
        "text/x-script.python; charset=us-ascii",
    ),
    (
        b"try:\nexcept:\n",
        "Python script, ASCII text executable",
        "text/x-script.python; charset=us-ascii",
    ),
    (b"import os\n", "ASCII text", "text/plain; charset=us-ascii"),
    (
        b"from . import x\n",
        "Python script, ASCII text executable",
        "text/x-script.python; charset=us-ascii",
    ),
    (b"def f():\n#include <x>\n", "C source, ASCII text", "text/x-c; charset=us-ascii"),
    (
        b"from x import y\nclass X {};\n",
        "C++ source, ASCII text",
        "text/x-c++; charset=us-ascii",
    ),
    (b"all: x\n", "makefile script, ASCII text", "text/x-makefile; charset=us-ascii"),
    (b"CC=gcc\n", "ASCII text", "text/plain; charset=us-ascii"),
    (b"all:\nchar *s;\n", "makefile script, ASCII text", "text/x-makefile; charset=us-ascii"),
    (b"x\n.TH X\n", "troff or preprocessor input, ASCII text", "text/troff; charset=us-ascii"),
    (b".B x\n", "ASCII text", "text/plain; charset=us-ascii"),
    (b".TH X\n#pragma once\n", "troff or preprocessor input, ASCII text", "text/troff; charset=us-ascii"),
    (
        b"\\documentclass{article}\n",
        "LaTeX 2e document, ASCII text",
        "text/x-tex; charset=us-ascii",
    ),
    (b"\\section{x}\nclass X:\n", "LaTeX document, ASCII text", "text/x-tex; charset=us-ascii"),
    (b"\\begin{x}\n#include <x>\n", "C source, ASCII text", "text/x-c; charset=us-ascii"),
    (b"\\input{x}\n", "TeX document, ASCII text", "text/x-tex; charset=us-ascii"),
    (b"\\relax\n", "LaTeX auxiliary file, ASCII text", "text/x-tex; charset=us-ascii"),
    (
        b"--- a\n+++ b\n@@ -1 +1 @@\n-x\n+y\n",
        "unified diff output, ASCII text",
        "text/x-diff; charset=us-ascii",
    ),
    (b"--- a\n+++ b\n\n@@\n", "ASCII text", "text/plain; charset=us-ascii"),
    (
        b"diff -u a b\n--- a\n+++ b\n@@ -1 +1 @@\n",
        "unified diff output text, 1st line \"diff -u a b\", 2nd line \"--- a\", 3rd line \"+++ b\", ASCII text",
        "text/x-diff; charset=us-ascii",
    ),
    (b"diff a b\n<html>\n", "HTML document, ASCII text", "text/html; charset=us-ascii"),
    (b"diff a b\nchar *s;\n", "diff output, ASCII text", "text/x-diff; charset=us-ascii"),
    (b"Index: x\n", "RCS/CVS diff output, ASCII text", "text/x-diff; charset=us-ascii"),
    (b"***  a\n--- b\n", "context diff output, ASCII text", "text/x-diff; charset=us-ascii"),
    (
        b"Common subdirectories: a and b\n",
        "diff output, ASCII text",
        "text/x-diff; charset=us-ascii",
    ),
    (
        b"-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n",
        "PEM certificate",
        "application/x-pem-file; charset=us-ascii",
    ),
    (
        b"-----BEGIN NEW CERTIFICATE REQUEST-----\nAAAA\n",
        "RFC1421 Security Certificate Signing Request, ASCII text",
        "text/plain; charset=us-ascii",
    ),
    (b"-----BEGIN X509 CRL-----\nAAAA\n", "ASCII text", "text/plain; charset=us-ascii"),
    (
        b"ssh-ed25519 AAAA x@y\n",
        "OpenSSH ED25519 public key",
        "text/x-ssh-public-key; charset=us-ascii",
    ),
    (b"ssh-rsa\tAAAA x\n", "ASCII text", "text/plain; charset=us-ascii"),
    (
        b"%!PS-Adobe-3.0 EPSF-3.0\n",
        "PostScript document text conforming DSC level 3.0, type EPS",
        "application/postscript; charset=us-ascii",
    ),
    (
        b"%!PS-Adobe-\n",
        "PostScript document text conforming DSC level ",
        "application/postscript; charset=us-ascii",
    ),
    (
        b"{\\rtf1\\pca\n",
        "Rich Text Format data, version 1, IBM PS/2, code page 850",
        "text/rtf; charset=us-ascii",
    ),
    (
        b"{\\rtf\n",
        "Rich Text Format data, version \\012",
        "text/rtf; charset=us-ascii",
    ),
    (
        b"From a@b Mon Jan  1 00:00:00 2024\nSubject: x\n",
        "Mailbox text, 1st line \"From a@b Mon Jan  1 00:00:00 2024\"",
        "application/mbox; charset=us-ascii",
    ),
    (
        b"From: a@b\n\n<html>\n",
        "news or mail, ASCII text",
        "message/rfc822; charset=us-ascii",
    ),
    (
        b"Content-Type: text/html\n",
        "text/html, ASCII text",
        "text/plain; charset=us-ascii",
    ),
    (b"Article 1 of x\n", "saved news, ASCII text", "message/news; charset=us-ascii"),
    (
        b"xx\n%PDF-1.4\n<html>\n",
        "PDF document, version 1.4, ASCII text",
        "application/pdf; charset=us-ascii",
    ),
    (
        b"%PDF-1.4\n<</Type /Pages\n/Count 12\n>>\n",
        "PDF document, version 1.4, 12 page(s)",
        "application/pdf; charset=us-ascii",
    ),
    (b"%PDF-1.\n", "PDF document, version 1.\\012", "application/pdf; charset=us-ascii"),
    (b"%PDF", "ASCII text, with no line terminators", "text/plain; charset=us-ascii"),
    (b"%PDF-1.4\n\0\x01", "PDF document, version 1.4", "application/pdf; charset=binary"),
    (
        b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\0\x10\0\0\0\x20\x08\x03\0\0\x01",
        "PNG image data, 16 x 32, 8-bit colormap, interlaced",
        "image/png; charset=binary",
    ),
    (
        b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\0\x10\0\0\0\x20\x08\x07\0\0\0",
        "PNG image data, 16 x 32, 8-bit non-interlaced",
        "image/png; charset=binary",
    ),
    (b"\x89PNG\r\n\x1a\n", "data", "application/octet-stream; charset=binary"),
    (
        b"GIF89a\x01\x02\x03\x04\xf7\0\0",
        "GIF image data, version 89a, 513 x 1027",
        "image/gif; charset=binary",
    ),
    (b"GIF88a\x01\0\x02\0", "GIF image data 1 x 2", "image/gif; charset=binary"),
    (b"GIF89a", "GIF image data, version 89a,", "image/gif; charset=us-ascii"),
    (
        b"\xff\xd8\xff\xe0\0\x10JFIF\0\x01\x02\x01\0\x48\0\x48\0\0",
        "JPEG image data, JFIF standard 1.02, resolution (DPI), density 72x72, segment length 16",
        "image/jpeg; charset=binary",
    ),
    (
        b"\xff\xd8\xff\xe0\0\x10JFIF\0\x01\x01\0\0\x01\0\x01\0\0\xff\xfe\0\x07hello\xff\xc0\0\x11\x08\0\x02\0\x03\x03\x01\x22\0",
        "JPEG image data, JFIF standard 1.01, aspect ratio, density 1x1, segment length 16, comment: \"hello\", baseline, precision 8, 3x2, components 3",
        "image/jpeg; charset=binary",
    ),
    (
        b"\xff\xd8\xff\xdb\0\x04\0\0\xff\xc0\0\x11\x08\0\x02\0\x03\x03\x01\x22\0",
        "JPEG image data, baseline, precision 8, 3x2, components 3",
        "image/jpeg; charset=binary",
    ),
    (b"\xff\xd8\xff", "ISO-8859 text, with no line terminators", "text/plain; charset=iso-8859-1"),
    (
        b"\xff\xd8\xff\xe1\0\x70Exif\0\0II*\0\x08\0\0\0\x05\0\x0f\x01\x02\0\x05\0\0\0\x4a\0\0\0\x10\x01\x02\0\x04\0\0\0\x4f\0\0\0\x1a\x01\x05\0\x01\0\0\0\x53\0\0\0\x28\x01\x03\0\x01\0\0\0\x02\0\0\0\x32\x01\x02\0\x14\0\0\0\x5b\0\0\0\0\0\0\0Acme\0Cam\0\x48\0\0\0\x01\0\0\x002020:01:02 03:04:05\0",
        "JPEG image data, Exif standard: [TIFF image data, little-endian, direntries=5, manufacturer=Acme, model=Cam, xresolution=83, resolutionunit=2, datetime=2020:01:02 03:04:05]",
        "image/jpeg; charset=binary",
    ),
    (
        b"MM\0*\0\0\0\x08\0\x01\x01\0\0\x04\0\0\0\x01\0\x01\0\x20\0\0\0\0",
        "TIFF image data, big-endian, direntries=1, width=1",
        "image/tiff; charset=binary",
    ),
    (
        b"II*\0\x08\0\0\0\x01\0\x12\x01\x03\0\x01\0\0\0\x05\0\0\0\0\0\0\0",
        "TIFF image data, little-endian, direntries=1, orientation=[*5*]",
        "image/tiff; charset=binary",
    ),
    (
        b"\x1f\x8b\x08\x08\0\0\0\0\0\x03n\xc3\xa9\0xx\x05\0\0\0",
        "gzip compressed data, was \"n\\303\\251\", from Unix, original size modulo 2^32 5",
        "application/gzip; charset=binary",
    ),
    (
        b"\x1f\x8b\x08\0\x40\xe2\x01\0\0\x03abcdefgh\x05\0\0\0",
        "gzip compressed data, last modified: Fri Jan  2 10:17:36 1970, from Unix, original size modulo 2^32 5",
        "application/gzip; charset=binary",
    ),
    (
        b"\x1f\x8b\x08\0\0\0\0\0\x02\x03",
        "gzip compressed data, max compression, from Unix, original size modulo 2^32 50462720",
        "application/gzip; charset=binary",
    ),
    (
        b"\x1f\x8b\x07\0\0\0\0\0\0\x03xxxx\x05\0\0\0",
        "gzip compressed data, reserved method, from Unix, original size modulo 2^32 5",
        "application/gzip; charset=binary",
    ),
    (
        b"\x1f\x8b\x08\0\0\0\0\0\0\x0exxxx\x05\0\0\0",
        "gzip compressed data, original size modulo 2^32 5",
        "application/gzip; charset=binary",
    ),
    (b"\x1f\x8b\x08", "data", "application/octet-stream; charset=binary"),
    (b"BZhx", "bzip2 compressed data, block size = x00k", "application/x-bzip2; charset=us-ascii"),
    (b"\xfd7zXZ\0\0\x0a", "XZ compressed data, checksum SHA-256", "application/x-xz; charset=binary"),
    (
        b"]\0\0\x80\0\x05\0\0\0\0\0\0\0\0\x01",
        "LZMA compressed data, non-streamed, size 5",
        "application/x-lzma; charset=binary",
    ),
    (
        b"(\xb5/\xfd\x23\x01\0\0\0",
        "Zstandard compressed data (v0.8+), Dictionary ID: 1",
        "application/zstd; charset=binary",
    ),
    (
        b"7z\xbc\xaf\x27\x1c\0\x04",
        "7-zip archive data, version 0.4",
        "application/x-7z-compressed; charset=binary",
    ),
    (b"Rar!\x1a\x07\x01\0", "RAR archive data, v5", "application/vnd.rar; charset=binary"),
    (
        b"RIFF\x24\0\0\0WEBPVP8 \x18\0\0\0\x30\x01\0\x9d\x01\x2a\x01\xc0\x02\0\0",
        "RIFF (little-endian) data, Web/P image, VP8 encoding, 1x2, Scaling: [2]x[none], bad color specification, no clamping required",
        "image/webp; charset=binary",
    ),
    (
        b"RIFF\x24\0\0\0WEBPVP8X\x0a\0\0\0\x12\0\0\0\x02\0\0\x03\0\0",
        "RIFF (little-endian) data, Web/P image, animated, with alpha, 2+1x3+1",
        "image/webp; charset=binary",
    ),
    (
        b"RIFF\x24\0\0\0WAVEfmt \x10\0\0\0\x01\0\x02\0\x44\xac\0\0\x10\xb1\x02\0\x04\0\x10\0",
        "RIFF (little-endian) data, WAVE audio, Microsoft PCM, 16 bit, stereo 44100 Hz",
        "audio/x-wav; charset=binary",
    ),
    (b"RIFF\x24\0\0\0XXXX", "RIFF (little-endian) data", "application/octet-stream; charset=binary"),
    (
        b"\0asm\x01\0\0\0",
        "WebAssembly (wasm) binary module version 0x1 (MVP)",
        "application/wasm; charset=binary",
    ),
    (
        b"\xca\xfe\xba\xbe\0\0\0\x34",
        "compiled Java class data, version 52.0 (Java 1.8)",
        "application/x-java-applet; charset=binary",
    ),
    (
        b"\xca\xfe\xba\xbe\0\0\0\x45",
        "compiled Java class data, version 69.0 (Java SE 25)",
        "application/x-java-applet; charset=binary",
    ),
    (b"PAR1\x15\x04", "Apache Parquet", "application/octet-stream; charset=binary"),
    (b"PAR1x", "Apache Parquet", "text/plain; charset=us-ascii"),
    (
        b"ID3\x03\0\0",
        "Audio file with ID3 version 2.3.0",
        "application/octet-stream; charset=binary",
    ),
    (
        b"RIFF\x24\0\0\0AVI LIST",
        "RIFF (little-endian) data, AVI",
        "video/x-msvideo; charset=binary",
    ),
    (
        b"xxxxPK\x05\x06\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0",
        "Zip archive, with extra data prepended",
        "application/zip; charset=binary",
    ),
    (
        b"#!/bin/sh\n\x01\n",
        "POSIX shell script executable (binary data)",
        "text/x-shellscript; charset=binary",
    ),
    (
        b"#!/usr/bin/python3\n\x01\n",
        "a /usr/bin/python3 script executable (binary data)",
        "application/octet-stream; charset=binary",
    ),
    (
        b"#!/usr/bin/perl\n\x01\n",
        "Perl script text executable",
        "text/x-perl; charset=binary",
    ),
    (b"\xef\xbb\xbf#!/bin/sh\n\x01\n", "data", "application/octet-stream; charset=binary"),
    (
        b"BEGIN:VCARD\r\nVERSION:3.0\r\n",
        "vCard visiting card, version 3.0",
        "text/vcard; charset=us-ascii",
    ),
    (
        b"BEGIN:VCALENDAR\r\nVERSION:2.0\r\n",
        "iCalendar calendar file",
        "text/calendar; charset=us-ascii",
    ),
    (b"!<arch>\n", "current ar archive", "application/x-archive; charset=us-ascii"),
    (
        b"PK\x05\x06\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0",
        "Zip archive data (empty)",
        "application/zip; charset=binary",
    ),
    (b"PK\x03\x04", "data", "application/octet-stream; charset=binary"),
    (
        b"{\"a\":\"x\x01y\"}\n",
        "JSON text data",
        "application/json; charset=binary",
    ),
    (b"abcdefghi\0", "data", "application/octet-stream; charset=binary"),
    (b"a,b,c\n1,2,3\n\0", "ASCII text", "text/plain; charset=binary"),
    (b"a,b,c\n1,\x01,3\n", "data", "application/octet-stream; charset=binary"),
    (
        b"\x7fELF\x01\x01\x01\x03\0\0\0\0\0\0\0\0\x02\0\x28\0\x01\0\0\0",
        "ELF 32-bit LSB executable, ARM, version 1 (GNU/Linux)",
        "application/x-executable; charset=binary",
    ),
];

#[test]
fn says_what_file_says_of_each_pinned_file() {
    for (bytes, words, mime) in PINNED {
        assert_eq!(
            said(bytes),
            (words.to_string(), mime.to_string()),
            "{}",
            String::from_utf8_lossy(bytes)
        );
    }
}

#[test]
fn every_input_boundary_gives_one_answer() {
    for (bytes, _, _) in PINNED {
        let whole = said(bytes);
        for cut in 0..=bytes.len() {
            let config = format!(r#"{{"size":{}}}"#, bytes.len());
            let (output, error) = run("file", &config, &[&bytes[..cut], &bytes[cut..]]);
            assert_eq!(error, None);
            assert_eq!(String::from_utf8_lossy(&output), whole.0);
        }
    }
}

fn line_of(length: usize, end: &[u8]) -> Vec<u8> {
    let mut bytes = vec![b'a'; length];
    bytes.extend_from_slice(end);
    bytes
}

#[test]
fn a_line_is_very_long_past_three_hundred_characters() {
    assert_eq!(said(&line_of(300, b"\n")).0, "ASCII text");
    assert_eq!(
        said(&line_of(301, b"\n")).0,
        "ASCII text, with very long lines (301)"
    );
    assert_eq!(
        said(&line_of(400, b"\r\nb\n\x1bx\x08q\n")).0,
        "ASCII text, with very long lines (400), with CRLF, LF line terminators, with escape sequences, with overstriking"
    );
    let wide = "é".repeat(302) + "\n";
    assert_eq!(
        said(wide.as_bytes()).0,
        "Unicode text, UTF-8 text, with very long lines (302)"
    );
}

#[test]
fn the_text_checks_read_the_first_sixty_four_kibibytes() {
    assert_eq!(
        said(&line_of(65_535, b"\xc3\xa9\n")).0,
        "ISO-8859 text, with very long lines (65536), with no line terminators"
    );
    assert_eq!(
        said(&line_of(65_536, b"\xc3\xa9\n")).0,
        "ASCII text, with very long lines (65536), with no line terminators"
    );
    assert_eq!(
        said(&line_of(65_535, b"\r\n")).0,
        "ASCII text, with very long lines (65535), with no line terminators"
    );
    let mut include = line_of(100_000, b"\n#include <x>\n");
    assert_eq!(
        said(&include).0,
        "ASCII text, with very long lines (65536), with no line terminators"
    );
    include.truncate(4000);
    include.extend_from_slice(b"\n<html>\n");
    assert_eq!(
        said(&include).0,
        "HTML document, ASCII text, with very long lines (4000)"
    );
}

#[test]
fn the_format_and_json_checks_read_seven_mebibytes() {
    let mut array = vec![b'['];
    array.extend(std::iter::repeat_n(b' ', 7_340_000));
    array.push(b']');
    assert_eq!(said(&array).0, "JSON text data");
    array.splice(1..1, std::iter::repeat_n(b' ', 40));
    assert_eq!(
        said(&array).0,
        "ASCII text, with very long lines (65536), with no line terminators"
    );
    let mut pdf = b"%PDF-1.4\n".to_vec();
    pdf.extend(std::iter::repeat_n(b'x', 70_000));
    pdf.extend_from_slice(b"\n<< /Type /Pages /Count 3 >>\n");
    assert_eq!(said(&pdf).0, "PDF document, version 1.4, 3 page(s)");
}

#[test]
fn json_nests_two_hundred_fifty_one_deep() {
    let nested = |depth: usize| format!("{}{}\n", "[".repeat(depth), "]".repeat(depth));
    assert_eq!(said(nested(251).as_bytes()).0, "JSON text data");
    assert_eq!(
        said(nested(252).as_bytes()).0,
        "ASCII text, with very long lines (504)"
    );
}

#[test]
fn csv_reads_its_first_ten_lines() {
    let rows = |count: usize, last: &str| {
        let mut text = "a,b,c\n".repeat(count);
        text.push_str(last);
        text
    };
    assert_eq!(said(rows(10, "4\n").as_bytes()).0, "CSV ASCII text");
    assert_eq!(said(rows(9, "4\n").as_bytes()).0, "ASCII text");
}

#[test]
fn a_gzip_file_longer_than_the_window_takes_its_size_from_the_tail() {
    let head = b"\x1f\x8b\x08\0\0\0\0\0\0\x03".as_slice();
    let config = r#"{"size":8000014,"tail":"\u0001\u0002\u0003\u0004"}"#;
    assert_eq!(
        run("file", config, &[head]).0,
        b"gzip compressed data, from Unix, original size modulo 2^32 67305985"
    );
}

/// The fields a local header and a central directory entry share: the
/// version needed (1.0), no flags, stored, Dec 01 2026 22:40:24, a CRC
/// left zero, and the sizes.
fn shared(data: &[u8]) -> Vec<u8> {
    let mut fields = 10u16.to_le_bytes().to_vec();
    fields.extend_from_slice(&[0; 4]);
    fields.extend_from_slice(&0xb50cu16.to_le_bytes());
    fields.extend_from_slice(&0x5d81u16.to_le_bytes());
    fields.extend_from_slice(&[0; 4]);
    fields.extend_from_slice(&(data.len() as u32).to_le_bytes());
    fields.extend_from_slice(&(data.len() as u32).to_le_bytes());
    fields
}

/// A local header for a stored member and its data.
fn local(name: &[u8], data: &[u8]) -> Vec<u8> {
    let mut member = b"PK\x03\x04".to_vec();
    member.extend_from_slice(&shared(data));
    member.extend_from_slice(&(name.len() as u16).to_le_bytes());
    member.extend_from_slice(&[0; 2]);
    member.extend_from_slice(name);
    member.extend_from_slice(data);
    member
}

/// A stored member, its central directory entry (made by Info-ZIP 3.0 on
/// Unix) and the end record.
fn zipped() -> Vec<u8> {
    let mut zip = local(b"f", b"hi");
    let central = zip.len() as u32;
    zip.extend_from_slice(b"PK\x01\x02\x1e\x03");
    zip.extend_from_slice(&shared(b"hi"));
    zip.extend_from_slice(&1u16.to_le_bytes());
    zip.extend_from_slice(&[0; 8]);
    zip.extend_from_slice(&0x81a4_0000u32.to_le_bytes());
    zip.extend_from_slice(&[0; 4]);
    zip.push(b'f');
    let length = zip.len() as u32 - central;
    zip.extend_from_slice(b"PK\x05\x06\0\0\0\0\x01\0\x01\0");
    zip.extend_from_slice(&length.to_le_bytes());
    zip.extend_from_slice(&central.to_le_bytes());
    zip.extend_from_slice(b"\0\0");
    zip
}

#[test]
fn a_whole_zip_is_described_from_its_central_directory() {
    assert_eq!(
        said(&zipped()),
        (
            "Zip archive data, made by v3.0 UNIX, extract using at least v1.0, last modified Dec 01 2026 22:40:24, uncompressed size 2, method=store".to_string(),
            "application/zip; charset=binary".to_string()
        )
    );
    let mut trailing = zipped();
    trailing.push(b'x');
    assert_eq!(
        said(&trailing).0,
        "Zip archive data, at least v1.0 to extract, compression method=store"
    );
}

/// A zip of stored one-byte members with these names, central directory
/// left out.
fn members(names: &[&[u8]]) -> Vec<u8> {
    let mut zip = Vec::new();
    for name in names {
        zip.extend_from_slice(&local(name, b"x"));
    }
    zip.extend_from_slice(b"PK\x01\x02");
    zip
}

#[test]
fn an_office_package_is_named_by_its_second_or_third_member() {
    let types = b"[Content_Types].xml".as_slice();
    let rels = b"_rels/.rels".as_slice();
    for (names, words) in [
        (vec![types, b"word/document.xml"], "Microsoft Word 2007+"),
        (vec![types, b"xl/workbook.xml"], "Microsoft Excel 2007+"),
        (
            vec![
                types,
                rels,
                b"word/_rels/document.xml.rels",
                b"word/document.xml",
            ],
            "Microsoft Word 2007+",
        ),
        (
            vec![rels, types, b"word/document.xml"],
            "Microsoft Word 2007+",
        ),
        (
            vec![types, rels, b"foo/a.xml", b"foo/b.xml"],
            "Microsoft OOXML",
        ),
        (
            vec![types, rels, b"word/document.xml"],
            "Zip archive data, at least v1.0 to extract, compression method=store",
        ),
    ] {
        assert_eq!(said(&members(&names)).0, words, "{names:?}");
    }
}

#[test]
fn a_zip_cut_short_names_its_first_member_from_fifty_bytes() {
    let mut member = local(b"f", b"");
    member.resize(49, b'x');
    assert_eq!(said(&member).0, "data");
    member.push(b'x');
    assert_eq!(
        said(&member).0,
        "Zip archive data, at least v1.0 to extract, compression method=store"
    );
}

#[test]
fn a_mimetype_member_names_the_document() {
    let stored = |content: &[u8]| local(b"mimetype", content);
    assert_eq!(
        said(&stored(b"application/vnd.oasis.opendocument.text-web")),
        (
            "OpenDocument HTML Document Template".to_string(),
            "application/vnd.oasis.opendocument.text-web; charset=binary".to_string()
        )
    );
    assert_eq!(said(&stored(b"application/epub+zipx")).0, "EPUB document");
    assert_eq!(
        said(&stored(b"application/x-krita")),
        (
            "Zip data (MIME type \"application/x-krita\"?)".to_string(),
            "application/zip; charset=binary".to_string()
        )
    );
}

#[test]
fn a_tar_header_is_told_by_its_magic_or_its_checksum() {
    let mut block = vec![0u8; 512];
    block[..1].copy_from_slice(b"f");
    block[100..108].copy_from_slice(b"0000644\0");
    block[257..265].copy_from_slice(b"ustar  \0");
    assert_eq!(said(&block).0, "POSIX tar archive (GNU)");
    block[257..265].copy_from_slice(b"ustar\x0000");
    assert_eq!(said(&block).0, "POSIX tar archive");
    block[257..265].fill(0);
    block[148..156].fill(b' ');
    let sum: u32 = block.iter().map(|&byte| u32::from(byte)).sum();
    block[148..155].copy_from_slice(format!("{sum:06o}\0").as_bytes());
    assert_eq!(said(&block).0, "tar archive");
    block[0] = b'g';
    assert_eq!(said(&block).0, "data");
}

#[test]
fn a_card_says_what_is_amiss_in_its_first_lines() {
    for (bytes, words) in [
        (
            b"BEGIN:VCARD\nVERSION:4.0\nFN:x\nEND:VCARD\n".as_slice(),
            "vCard visiting card, version 4.0, 2nd line does not start with VERSION:, lines not separated by CRLF",
        ),
        (b"BEGIN:VCARD\r\nFN:x\r\n", "vCard visiting card"),
        (
            b"BEGIN:VCALENDAR\n",
            "vCalendar calendar file, without VERSION, without CRLF",
        ),
        (
            b"BEGIN:VCALENDAR\r\nVERSION:1.0\r\n",
            "vCalendar calendar file",
        ),
        (
            b"BEGIN:VCALENDAR\nVERSION:2.0\n",
            "iCalendar calendar file, without CRLF",
        ),
    ] {
        assert_eq!(said(bytes).0, words);
    }
}

#[test]
fn an_id3_tag_names_the_version_it_holds() {
    assert_eq!(said(b"ID3").0, "Audio file with ID3 version 2");
    assert_eq!(said(b"ID3\x02").0, "Audio file with ID3 version 2.2");
}

#[test]
fn an_elf_header_cut_short_says_what_it_holds() {
    for (bytes, words) in [
        (b"\x7fELF".as_slice(), "ELF"),
        (b"\x7fELF\x01", "ELF 32-bit"),
        (b"\x7fELF\x01\x02", "ELF 32-bit MSB"),
    ] {
        assert_eq!(said(bytes).0, words);
    }
}

#[test]
fn a_known_answer_has_its_own_mime_type() {
    for (kind, mime) in [
        ("directory", "inode/directory; charset=binary"),
        ("empty", "inode/x-empty; charset=binary"),
        ("symbolic link to x", "symbolic link to x"),
    ] {
        let config = format!(r#"{{"kind":"{kind}","mime":true}}"#);
        assert_eq!(run("file", &config, &[]).0, mime.as_bytes());
        let config = format!(r#"{{"kind":"{kind}"}}"#);
        assert_eq!(run("file", &config, &[b"ignored"]).0, kind.as_bytes());
    }
    assert_eq!(
        run("file", r#"{"kind":"\u00ff","mime":true}"#, &[]).0,
        b"\xff"
    );
}

#[test]
fn an_input_read_and_found_empty_is_no_inode_type() {
    // file 5.46 `file -i - < /dev/null`; a file whose stat says it is empty
    // is never read, so it is `inode/x-empty`.
    assert_eq!(run("file", "{}", &[]).0, b"empty");
    assert_eq!(
        run("file", r#"{"mime":true}"#, &[]).0,
        b"application/x-empty; charset=binary"
    );
}
