use std::collections::HashMap;
use std::ops::Range;

use super::super::accessor::read_cli_file;
use crate::core::github::client::{Account, Failure, Result, usage, value};
use crate::core::github::json::Json;
use crate::request::Request;
use crate::utils::path::{parent, resolve_path};

pub(super) struct Document {
    pub(super) name: String,
    pub(super) source: String,
    pub(super) kind: String,
    pub(super) body: String,
    pub(super) warning: String,
}

struct Media<'a> {
    path: &'a str,
    name: &'a str,
    mime: &'static str,
    alt: String,
}

impl<'a> Media<'a> {
    fn parse(arg: &'a str) -> Result<Self> {
        let (path, alt) = arg
            .rsplit_once('#')
            .map_or((arg, None), |(path, alt)| (path, Some(alt)));
        let name = path.rsplit('/').next().unwrap_or("");
        let (stem, ext) = name.rsplit_once('.').unwrap_or((name, ""));
        let mime = match ext.to_ascii_lowercase().as_str() {
            "png" => "image/png",
            "jpg" | "jpeg" => "image/jpeg",
            "gif" => "image/gif",
            "webp" => "image/webp",
            "svg" => "image/svg+xml",
            "mp4" => "video/mp4",
            "mov" => "video/quicktime",
            "webm" => "video/webm",
            _ => {
                return value(format!(
                    "{path} is not a supported file type (supported: png, jpg, jpeg, gif, webp, svg, mp4, mov, webm)"
                ));
            }
        };
        if mime.starts_with("video/") && alt.is_some() {
            return usage("videos do not support alt text");
        }
        let alt = alt
            .unwrap_or(stem)
            .replace('\\', "\\\\")
            .replace('[', "\\[")
            .replace(']', "\\]");
        Ok(Self {
            path,
            name,
            mime,
            alt,
        })
    }

    fn append(&self, body: &mut String, url: &str) {
        body.truncate(body.trim_end().len());
        if !body.is_empty() {
            body.push_str("\n\n");
        }
        if self.mime.starts_with("video/") {
            body.push_str(url);
        } else {
            body.push_str(&format!("![{}]({url})", self.alt));
        }
    }

    async fn upload(&self, account: &Account, repository_id: &str) -> Result<String> {
        let bytes = read_cli_file(account, None, Some(self.path), "--attach").await?;
        let max = if self.mime.starts_with("video/") {
            100
        } else {
            10
        };
        if bytes.len() > max * 1024 * 1024 {
            return value(format!("attachment exceeds the {max} MB limit"));
        }
        let (reply, data) = account
            .host
            .ask(Request::UploadAttachment {
                repository_id: repository_id.to_owned(),
                name: self.name.to_owned(),
                content_type: self.mime.to_owned(),
                bytes,
            })
            .await;
        if let Some(err) = reply.error {
            return value(err);
        }
        String::from_utf8(data).map_err(|_| Failure::Value("invalid attachment URL".to_owned()))
    }
}

fn decode(raw: &str) -> Vec<u8> {
    let mut s = raw.as_bytes();
    let mut path = Vec::with_capacity(s.len());
    while let Some((&c, rest)) = s.split_first() {
        s = rest;
        if let (b'%', [a, b, tail @ ..]) = (c, s)
            && let (Some(hi), Some(lo)) = (char::from(*a).to_digit(16), char::from(*b).to_digit(16))
        {
            path.push((hi * 16 + lo) as u8);
            s = tail;
        } else if let (b'\\', [next, tail @ ..]) = (c, s)
            && next.is_ascii_punctuation()
        {
            path.push(*next);
            s = tail;
        } else {
            path.push(c);
        }
    }
    path
}

fn fenced(line: &str, fence: &mut Option<(char, usize)>) -> bool {
    let text = line.trim_start_matches(' ');
    if line.len() - text.len() <= 3
        && let Some(marker @ ('~' | '`')) = text.chars().next()
    {
        let rest = text.trim_start_matches(marker);
        let width = text.len() - rest.len();
        match *fence {
            Some((open, min))
                if marker == open
                    && width >= min
                    && rest.trim_matches([' ', '\t', '\r', '\n']).is_empty() =>
            {
                *fence = None;
                return true;
            }
            None if width >= 3 && (marker != '`' || !rest.contains('`')) => {
                *fence = Some((marker, width));
            }
            _ => {}
        }
    }
    fence.is_some()
}

fn whitespace(s: &str) -> &str {
    let s = s.trim_start_matches([' ', '\t']);
    s.strip_prefix("\r\n")
        .or_else(|| s.strip_prefix('\n'))
        .map_or(s, |rest| rest.trim_start_matches([' ', '\t']))
}

/// Byte span of the destination relative to the opening '(' or ':'.
fn destination(tail: &str) -> Option<Range<usize>> {
    let part = whitespace(tail.get(1..)?);
    let (raw, remaining) = if let Some(inner) = part.strip_prefix('<') {
        let end = inner.find(['>', '\r', '\n'])?;
        (&inner[..end], inner[end..].strip_prefix('>')?)
    } else {
        let mut depth = 0;
        let mut escaped = false;
        let end = part.find(|ch: char| {
            if escaped {
                escaped = false;
                return false;
            }
            match ch {
                '\\' => escaped = true,
                '(' => depth += 1,
                ')' if depth > 0 => depth -= 1,
                ')' => return true,
                _ => return ch.is_whitespace(),
            }
            false
        });
        if depth != 0 {
            return None;
        }
        part.split_at(end.unwrap_or(part.len()))
    };
    if tail.starts_with('(') {
        let suffix = whitespace(remaining);
        if !suffix.starts_with(')')
            && (suffix == remaining || !suffix.starts_with(['"', '\'', '(']))
        {
            return None;
        }
    }
    let start = tail.len() - part.len() + usize::from(part.starts_with('<'));
    Some(start..start + raw.len())
}

/// Pre-index run lengths so an unmatched backtick stays literal without
/// searching the rest of the paragraph repeatedly.
fn last_ticks(mut text: &str) -> HashMap<usize, usize> {
    let mut last = HashMap::new();
    let len = text.len();
    while let Some(i) = text.find('`') {
        let run = &text[i..];
        text = run.trim_start_matches('`');
        last.insert(run.len() - text.len(), len - run.len());
    }
    last
}

fn destinations(text: &str, mut found: impl FnMut(Range<usize>)) {
    let last = last_ticks(text);
    let mut code = None;
    let mut brackets = Vec::new();
    let mut through = 0;
    for (i, ch) in text.char_indices() {
        if i < through {
            continue;
        }
        if ch == '`' {
            let tail = &text[i..];
            let width = tail.len() - tail.trim_start_matches('`').len();
            through = i + width;
            if code == Some(width) {
                code = None;
            } else if code.is_none() && last.get(&width).is_some_and(|&end| end > i) {
                code = Some(width);
            }
            continue;
        }
        if code.is_some() {
            continue;
        }
        match ch {
            '\\' => through = i + 2,
            '[' => brackets.push(i),
            ']' => {
                let Some(open) = brackets.pop() else { continue };
                let tail = &text[i + 1..];
                if !tail.starts_with('(') {
                    if !tail.starts_with(':') || open + 1 == i {
                        continue;
                    }
                    let prefix = text[..open].rsplit('\n').next().unwrap_or("");
                    if prefix.len() > 3 || !prefix.trim_matches(' ').is_empty() {
                        continue;
                    }
                }
                if let Some(span) = destination(tail) {
                    through = i + 1 + span.end;
                    found(i + 1 + span.start..through);
                }
            }
            _ => {}
        }
    }
}

/// Match only local Markdown destinations, preferring an explicit attachment
/// relative to the document over one relative to the shell.
fn links(
    doc: &Document,
    cwd: &[u8],
    paths: &HashMap<Vec<u8>, usize>,
) -> Vec<(Range<usize>, usize)> {
    let dir = if matches!(doc.source.as_str(), "" | "-") {
        cwd.to_vec()
    } else {
        parent(&resolve_path(doc.source.as_bytes(), cwd))
    };
    let mut refs = Vec::new();
    let mut offset = 0;
    let mut start = 0;
    let mut fence = None;
    for line in doc.body.split_inclusive('\n').chain([""]) {
        if fenced(line, &mut fence) || line.trim().is_empty() {
            let block = &doc.body[start..offset];
            destinations(block, |span| {
                let raw = &block[span.clone()];
                let path = raw.split(['?', '#']).next().unwrap_or("");
                if path.is_empty() || path.contains(':') || path.starts_with("//") {
                    return;
                }
                let local = decode(path);
                if let Some(&index) = paths
                    .get(&resolve_path(&local, &dir))
                    .or_else(|| paths.get(&resolve_path(&local, cwd)))
                {
                    let at = start + span.start;
                    refs.push((at..at + path.len(), index));
                }
            });
            start = offset + line.len();
        }
        offset += line.len();
    }
    refs
}

pub(super) async fn attach(
    account: &Account,
    pull: &Json,
    docs: &mut [Document],
    args: &[String],
) -> Result<()> {
    if args.len() > 50 {
        return usage("at most 50 attachments are allowed");
    }
    let cwd = account.cwd.as_bytes();
    let mut paths = HashMap::new();
    let mut files = Vec::new();
    for arg in args {
        let file = Media::parse(arg)?;
        let key = resolve_path(file.path.as_bytes(), cwd);
        if paths.insert(key, files.len()).is_some() {
            return usage(format!("duplicate attachment: {}", file.path));
        }
        files.push(file);
    }
    let mut markdown: Vec<_> = docs
        .iter_mut()
        .filter(|doc| doc.kind == "generic")
        .collect();
    let refs: Vec<_> = markdown.iter().map(|doc| links(doc, cwd, &paths)).collect();
    let mut used = vec![false; files.len()];
    for (_, i) in refs.iter().flatten() {
        used[*i] = true;
    }
    if markdown.len() > 1
        && let Some(i) = used.iter().position(|v| !v)
    {
        return value(format!(
            "no file references {}; reference it in a file, or attach it when publishing a single artifact",
            files[i].path
        ));
    }
    let repository = pull
        .get("base")
        .get("repo")
        .get("id")
        .as_int()
        .filter(|n| *n > 0)
        .ok_or_else(|| Failure::Value("missing base repository ID".to_owned()))?
        .to_string();
    let mut uploads = Vec::new();
    for file in &files {
        let uploaded = file
            .upload(account, &repository)
            .await
            .map_err(|err| format!("could not upload {}: {}", file.path, err.text()));
        uploads.push(uploaded);
    }
    for (doc, refs) in markdown.iter_mut().zip(refs) {
        let mut relevant = vec![false; files.len()];
        for (span, i) in refs.into_iter().rev() {
            relevant[i] = true;
            if let Ok(url) = &uploads[i] {
                doc.body.replace_range(span, url);
            }
        }
        let mut saved = false;
        let mut errors = Vec::new();
        for (i, upload) in uploads.iter().enumerate() {
            if !relevant[i] && used[i] {
                continue;
            }
            match upload {
                Ok(url) => {
                    saved = true;
                    if !used[i] {
                        files[i].append(&mut doc.body, url);
                    }
                }
                Err(err) => errors.push(err.as_str()),
            }
        }
        doc.warning = errors.join("; ");
        if !saved && !errors.is_empty() {
            doc.body.clear();
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn media_paths_resolve_against_the_report_before_the_shell() {
        let doc = Document {
            source: "reports/review.md".to_owned(),
            body: "![A](./a%20b.png) ![B](<demo (1).png>)\n`![no](demo.png)`\n~~~\n![no](demo.png)\n~~~\n[ref]: demo.png\n".to_owned(),
            kind: "generic".to_owned(), name: String::new(), warning: String::new(),
        };
        let files = HashMap::from([
            (b"/w/reports/a b.png".to_vec(), 1),
            (b"/w/a b.png".to_vec(), 2),
            (b"/w/demo (1).png".to_vec(), 3),
            (b"/w/demo.png".to_vec(), 4),
        ]);
        let found = links(&doc, b"/w", &files);
        assert_eq!(
            found
                .into_iter()
                .map(|(span, id)| (&doc.body[span], id))
                .collect::<Vec<_>>(),
            [("./a%20b.png", 1), ("demo (1).png", 3), ("demo.png", 4)]
        );
    }

    fn rewrite(body: &str) -> String {
        let mut doc = Document {
            source: "report.md".to_owned(),
            body: body.to_owned(),
            kind: "generic".to_owned(),
            name: String::new(),
            warning: String::new(),
        };
        let paths = HashMap::from([
            (b"/w/a.png".to_vec(), 1),
            (b"/w/chart.svg".to_vec(), 2),
            (b"/w/img#1.png".to_vec(), 3),
        ]);
        for (span, _) in links(&doc, b"/w", &paths).into_iter().rev() {
            doc.body.replace_range(span, "URL");
        }
        doc.body
    }

    #[test]
    fn keep_queries_and_fragments_but_decode_escaped_hashes_in_names() {
        assert_eq!(
            rewrite("![A](chart.svg#panel) ![B](<img%231.png?v=2#preview>)\n[ref]: a.png?t=01:30"),
            "![A](URL#panel) ![B](<URL?v=2#preview>)\n[ref]: URL?t=01:30"
        );
    }

    #[test]
    fn destinations_after_a_line_break_keep_their_byte_offsets() {
        assert_eq!(
            rewrite("![π](\n  a.png \"image\")\n\n[ref]: \r\n\t<a.png>\n[A](a.png\n)"),
            "![π](\n  URL \"image\")\n\n[ref]: \r\n\t<URL>\n[A](URL\n)"
        );
        assert_eq!(rewrite("[A](\n\na.png)"), "[A](\n\na.png)");
    }

    #[test]
    fn fences_require_the_same_marker_sufficient_width_and_a_clean_end() {
        for (opening, closing) in [("````md", " `````\t"), ("~~~~", "~~~~")] {
            let example = format!(
                "{opening}\n```\n~~~\n````extra\n~~~~extra\n    {closing}\n[A](a.png)\n{closing}\n"
            );
            assert_eq!(
                rewrite(&format!("{example}[B](a.png)")),
                format!("{example}[B](URL)")
            );
        }
    }

    #[test]
    fn inline_code_closes_only_with_a_matching_run_even_across_lines() {
        assert_eq!(
            rewrite("```x``` [A](a.png) ```\n\n`````\n"),
            "```x``` [A](URL) ```\n\n`````\n"
        );
        assert_eq!(
            rewrite("``x `[A](a.png)\n[B](a.png)`` `[C](a.png)` [D](a.png)"),
            "``x `[A](a.png)\n[B](a.png)`` `[C](a.png)` [D](URL)"
        );
        assert_eq!(rewrite("unpaired ` [A](a.png)"), "unpaired ` [A](URL)");
    }

    #[test]
    fn escaped_or_missing_brackets_are_not_links() {
        assert_eq!(
            rewrite(r"\[A](a.png) x](a.png) [C\](a.png) \\[D](a.png) [E](a.png"),
            r"\[A](a.png) x](a.png) [C\](a.png) \\[D](URL) [E](a.png"
        );
        assert_eq!(rewrite(r"\[a]: a.png"), r"\[a]: a.png");
    }

    #[test]
    fn appended_images_and_videos_differ() {
        let mut text = String::from("# Demo\n");
        Media::parse("img.jpg#View")
            .unwrap()
            .append(&mut text, "URL");
        Media::parse("clip.MOV").unwrap().append(&mut text, "MOV");
        assert_eq!(text, "# Demo\n\n![View](URL)\n\nMOV");
        assert!(Media::parse("video.mp4#invalid").is_err());
        assert!(Media::parse("data.txt").is_err());
    }
}
