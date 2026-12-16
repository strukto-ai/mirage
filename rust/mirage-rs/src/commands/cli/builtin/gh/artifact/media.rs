use std::borrow::Cow;
use std::collections::HashMap;
use std::ops::Range;

use pulldown_cmark::{CowStr, Event, LinkType, Options, Parser, Tag, TagEnd};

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
        } else {
            path.push(c);
        }
    }
    path
}

/// Match the decoded path against its spelling in the Markdown source.
/// Stop at the end of the path even if the next character is an escaped
/// or entity-encoded query or fragment delimiter.
fn source_path(tail: &str, end: usize, url: &str) -> Option<Range<usize>> {
    let mut text = tail.trim_start_matches([' ', '\t']);
    if text.starts_with(['\r', '\n']) {
        text = text.trim_start_matches(['\r', '\n', ' ', '\t', '>']);
    }
    let mut raw = text.strip_prefix('<').unwrap_or(text);
    let start = end - raw.len();
    let mut path = url.split(['?', '#']).next()?;
    if raw.starts_with(path) {
        return Some(start..start + path.len());
    }
    while !path.is_empty() {
        if let Some(rest) = raw.strip_prefix('\\')
            && rest.starts_with(|ch: char| ch.is_ascii_punctuation())
        {
            raw = rest;
        } else if let Some((entity, rest)) = character_reference(raw)
            && let Some(after) = path.strip_prefix(entity.as_ref())
        {
            path = after;
            raw = rest;
            continue;
        }
        let ch = path.chars().next()?;
        raw = raw.strip_prefix(ch)?;
        path = &path[ch.len_utf8()..];
    }
    Some(start..end - raw.len())
}

/// Use the same entity decoder as the link parser, restricted to a single
/// candidate so a title or later link cannot contribute bytes to the path.
fn character_reference(raw: &str) -> Option<(CowStr<'_>, &str)> {
    let body = raw.strip_prefix('&')?;
    let end = body.find(|c: char| !c.is_ascii_alphanumeric() && c != '#')?;
    let rest = body[end..].strip_prefix(';')?;
    let token = &raw[..end + 2];
    Parser::new(token).find_map(|event| match event {
        Event::Text(value) if value.as_ref() != token => Some((value, rest)),
        _ => None,
    })
}

fn definition_tail(text: &str) -> Option<&str> {
    let mut escaped = false;
    for (i, ch) in text.bytes().enumerate() {
        if ch == b']' && !escaped {
            return text[i + 1..].strip_prefix(':');
        }
        escaped = !escaped && ch == b'\\';
    }
    None
}

/// Pulldown-cmark accepts spaces after a closing fence. Treat trailing
/// tabs there as spaces too, keeping all source byte offsets unchanged.
fn parser_input(text: &str) -> Cow<'_, str> {
    let mut input = Cow::Borrowed(text);
    if text.contains('\t') {
        let mut offset = 0;
        for line in text.split_inclusive('\n') {
            let trimmed = line.trim_end_matches(['\r', '\n']);
            let marker = trimmed.trim_end_matches([' ', '\t']);
            let space = &trimmed[marker.len()..];
            if space.contains('\t') && (marker.ends_with("```") || marker.ends_with("~~~")) {
                input.to_mut().replace_range(
                    offset + marker.len()..offset + trimmed.len(),
                    &" ".repeat(space.len()),
                );
            }
            offset += line.len();
        }
    }
    input
}

/// Parser offsets cover entire links. The end of the last child puts us
/// past any nested images or code in the label, before the closing bracket.
fn destinations(text: &str, mut found: impl FnMut(Range<usize>, &str)) {
    let input = parser_input(text);
    let parser = Parser::new_ext(
        &input,
        Options::ENABLE_TABLES | Options::ENABLE_STRIKETHROUGH,
    );
    for (_, def) in parser.reference_definitions().iter() {
        if let Some(tail) = definition_tail(&text[def.span.clone()])
            && let Some(path) = source_path(tail, def.span.end, &def.dest)
        {
            found(path, &def.dest);
        }
    }
    let mut links = Vec::new();
    let mut previous = 0;
    for (event, span) in parser.into_offset_iter() {
        match event {
            Event::Start(
                Tag::Link {
                    link_type,
                    dest_url,
                    ..
                }
                | Tag::Image {
                    link_type,
                    dest_url,
                    ..
                },
            ) => {
                links.push((link_type, dest_url));
                previous = span.start;
                continue;
            }
            Event::End(TagEnd::Link | TagEnd::Image) => {
                if let Some((LinkType::Inline, url)) = links.pop()
                    && let Some(tail) = text.get(previous..span.end)
                    && let Some((_, dest)) = tail.split_once("](")
                    && let Some(path) = source_path(dest, span.end, &url)
                {
                    found(path, &url);
                }
            }
            _ => {}
        }
        previous = span.end;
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
    destinations(&doc.body, |span, url| {
        let path = url.split(['?', '#']).next().unwrap_or("");
        if path.is_empty() || path.contains(':') || path.starts_with("//") {
            return;
        }
        let local = decode(path);
        if let Some(&index) = paths
            .get(&resolve_path(&local, &dir))
            .or_else(|| paths.get(&resolve_path(&local, cwd)))
        {
            refs.push((span, index));
        }
    });
    refs.sort_unstable_by_key(|(span, _)| span.start);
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
            (b"/w/demo(1).png".to_vec(), 4),
        ]);
        for (span, _) in links(&doc, b"/w", &paths).into_iter().rev() {
            doc.body.replace_range(span, "URL");
        }
        doc.body
    }

    #[test]
    fn escaped_and_entity_paths_keep_their_suffixes() {
        assert_eq!(
            rewrite(r"[A](a\.png#view) [B](a&#46;png?x=1) [C](a.png\#panel)"),
            r"[A](URL#view) [B](URL?x=1) [C](URL\#panel)"
        );
    }

    #[test]
    fn escaped_paths_and_suffixes_keep_their_original_markdown() {
        for suffix in [r"\#page", r"\?v=42", "&#35;page", "&#x3f;v=42", "&num;page"] {
            assert_eq!(
                rewrite(&format!(r"[A](demo\(1\).png{suffix})")),
                format!("[A](URL{suffix})")
            );
            assert_eq!(
                rewrite(&format!("[ref]: <demo&#40;1&#41;.png{suffix}>")),
                format!("[ref]: <URL{suffix}>")
            );
        }
    }

    #[test]
    fn reference_definitions_cannot_interrupt_paragraphs() {
        assert_eq!(rewrite("Intro\n[ref]: a.png"), "Intro\n[ref]: a.png");
        assert_eq!(rewrite("Intro\n\n[ref]: a.png"), "Intro\n\n[ref]: URL");
        assert_eq!(rewrite(r"[x\]:y]: a.png"), r"[x\]:y]: URL");
    }

    #[test]
    fn nested_links_leave_the_outer_target_literal_but_images_can_be_links() {
        let plain = "[outer [inner](https://example.com)](a.png)";
        assert_eq!(rewrite(plain), plain);
        assert_eq!(
            rewrite("[![icon](a.png)](chart.svg#panel) [`x](a.png)`](a.png) [](a.png)"),
            "[![icon](URL)](URL#panel) [`x](a.png)`](URL) [](URL)"
        );
    }

    #[test]
    fn quoted_destinations_keep_their_source_offsets() {
        assert_eq!(
            rewrite("> [A](\n> a.png)\n\n> [ref]: a.png\n> [B]:\n> >file.png"),
            "> [A](\n> URL)\n\n> [ref]: URL\n> [B]:\n> >file.png"
        );
        assert_eq!(rewrite("> > [A](\n> > <a.png>)"), "> > [A](\n> > <URL>)");
    }

    #[test]
    fn headings_do_not_extend_code_spans_or_paragraphs() {
        assert_eq!(
            rewrite("# heading `\n![A](a.png) `"),
            "# heading `\n![A](URL) `"
        );
        let code = "> # Heading\n>     ![A](a.png)";
        assert_eq!(rewrite(code), code);
    }

    #[test]
    fn only_complete_links_and_definitions_are_rewritten() {
        for sample in [
            r#"[A](a.png "unterminated"#,
            r#"[A](a.png "title" garbage)"#,
            "[A](a.png 'missing close'",
            "[A](a.png (unfinished)",
            "[ref]: a.png bad title",
            "[ref]: a.png 'title' extra",
        ] {
            assert_eq!(rewrite(sample), sample);
        }
        assert_eq!(
            rewrite(r#"[A](a.png "a \"title\"") [B](<a.png> 'ok') [C](a.png (ok))"#),
            r#"[A](URL "a \"title\"") [B](<URL> 'ok') [C](URL (ok))"#
        );
    }

    #[test]
    fn titles_are_literal_in_links_and_reference_definitions() {
        let examples = "[outer](https://example.com \"[A](a.png)\")\n\n[ref]: a.png '[B](a.png)'\n[ref2]: <a.png>\n  \"[C](a.png)\"\n[D](a.png)";
        assert_eq!(
            rewrite(examples),
            "[outer](https://example.com \"[A](a.png)\")\n\n[ref]: URL '[B](a.png)'\n[ref2]: <URL>\n  \"[C](a.png)\"\n[D](URL)"
        );
    }

    #[test]
    fn malformed_nested_candidates_leave_later_links_intact() {
        let prefix = "[a](".repeat(25_000);
        assert_eq!(
            rewrite(&format!("{prefix}[A](a.png)")),
            format!("{prefix}[A](URL)")
        );
        assert_eq!(
            rewrite(r"[A](a.png?path=(one(two)\))) [B](a.png)"),
            r"[A](URL?path=(one(two)\))) [B](URL)"
        );
    }

    #[test]
    fn keep_queries_and_fragments_but_decode_escaped_hashes_in_names() {
        assert_eq!(
            rewrite(
                "![A](chart.svg#panel) ![B](<img%231.png?v=2#preview>)\n\n[ref]: a.png?t=01:30"
            ),
            "![A](URL#panel) ![B](<URL?v=2#preview>)\n\n[ref]: URL?t=01:30"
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

    #[test]
    fn indented_examples_start_at_block_boundaries() {
        assert_eq!(rewrite("    [A](a.png)"), "    [A](a.png)");
        assert_eq!(
            rewrite("[A](a.png)\n    [B](a.png)\n\n\t[C](a.png)\n\n    [D](a.png)\n[E](a.png)"),
            "[A](URL)\n    [B](URL)\n\n\t[C](a.png)\n\n    [D](a.png)\n[E](URL)"
        );
        assert_eq!(
            rewrite("> start\n>     [B](a.png)\n>\n>     [C](a.png)\n> [D](a.png)"),
            "> start\n>     [B](URL)\n>\n>     [C](a.png)\n> [D](URL)"
        );
    }

    #[test]
    fn quoted_fences_end_with_their_delimiter_or_container() {
        assert_eq!(
            rewrite("[A](a.png)\n> ```md\n> > ```\n> [B](a.png)\n> ```\n> [C](a.png)"),
            "[A](URL)\n> ```md\n> > ```\n> [B](a.png)\n> ```\n> [C](URL)"
        );
        assert_eq!(
            rewrite("  > > ~~~\n  > > [A](a.png)\n> [B](a.png)\n[C](a.png)"),
            "  > > ~~~\n  > > [A](a.png)\n> [B](URL)\n[C](URL)"
        );
    }
}
