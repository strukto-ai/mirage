// Outline text rendering, the run printer and the --debug-query dumps adapted from ast-grep 0.51.3 (MIT). See licenses/third_party/ast-grep.txt.
use std::{borrow::Cow, cell::RefCell, fmt::Write};

use ast_grep_config::{
    CombinedScan, Fixer, GlobalRules, LabelStyle, Rule, RuleCollection, RuleConfig, Severity,
    parse_selector,
};
use ast_grep_core::matcher::DumpPattern;
use ast_grep_core::source::Edit;
use ast_grep_core::{AstGrep, Pattern, tree_sitter::StrDoc};
use ast_grep_language::{LanguageExt, SupportLang};
use ast_grep_outline::{
    DEFAULT_OUTLINE_RULES,
    combined_extractor::CombinedExtractors,
    extractor::parse_outline_rules,
    options::{OutlineExtractorOptions, OutlineFlagFilter, OutlineMemberOptions},
};
use codespan_reporting::{
    diagnostic::{Diagnostic, Label},
    files::SimpleFile,
    term::{self, Config, DisplayStyle},
};
use serde::Deserialize;
use serde_json::{Value, json};
use similar::{ChangeTag, TextDiff};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

/// A capability this build leaves out, which the host words as its own
/// refusal rather than as ast-grep's.
#[derive(Debug)]
struct Unsupported(String);

impl std::fmt::Display for Unsupported {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for Unsupported {}

/// The part of a run's matcher that failed to build, so the host can word
/// it as ast-grep does: a pattern, a selector, or the rewrite.
#[derive(Debug)]
struct Part {
    name: &'static str,
    error: Box<dyn std::error::Error>,
}

impl std::fmt::Display for Part {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        self.error.fmt(f)
    }
}

impl std::error::Error for Part {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        self.error.source()
    }
}

fn part(
    name: &'static str,
    error: impl Into<Box<dyn std::error::Error>>,
) -> Box<dyn std::error::Error> {
    Box::new(Part {
        name,
        error: error.into(),
    })
}

/// An error already rendered as the lines of its cause chain.
#[derive(Debug)]
struct Rendered(Vec<String>);

impl std::fmt::Display for Rendered {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.0.first().map_or("", String::as_str))
    }
}

impl std::error::Error for Rendered {}

/// An error and each error it was caused by, outermost first, as ast-grep
/// prints them under "Caused by".
fn chain(error: &(dyn std::error::Error + 'static)) -> Vec<String> {
    let mut lines = vec![error.to_string()];
    let mut cause = error.source();
    while let Some(inner) = cause {
        lines.push(inner.to_string());
        cause = inner.source();
    }
    lines
}

#[derive(Deserialize)]
struct Request {
    verb: String,
    language: SupportLang,
    path: String,
    rule_path: Option<String>,
    pattern: Option<String>,
    #[serde(default)]
    selector: Option<String>,
    #[serde(default)]
    strictness: Option<String>,
    #[serde(default)]
    stdin: bool,
    rewrite: Option<String>,
    rules: Option<Vec<RuleSource>>,
    filter: Option<String>,
    symbol: Option<String>,
    view: String,
    items: Option<String>,
    pub_members: bool,
    directory: bool,
    files_only: bool,
    update: bool,
    kind: Option<String>,
    style: Option<String>,
}

/// One stream of rules a scan applies, and the id a rule in it without one
/// takes: its file's stem, none for inline rules.
#[derive(Deserialize)]
struct RuleSource {
    yaml: String,
    id: Option<String>,
}

fn outline(req: &Request, doc: &AstGrep<StrDoc<SupportLang>>) -> Result<String> {
    let lang_line = format!("language: {}", req.language);
    let yaml = DEFAULT_OUTLINE_RULES
        .split("\n---")
        .filter(|rule| rule.lines().any(|s| s == lang_line))
        .collect::<Vec<_>>()
        .join("\n---\n");
    let rules = parse_outline_rules::<SupportLang>(&yaml)?;
    let items = match req.items.as_deref() {
        None | Some("auto") if req.directory => "exports",
        None | Some("auto") => "structure",
        Some(items) => items,
    };
    let (imports, exported) = match items {
        "structure" => (OutlineFlagFilter::No, OutlineFlagFilter::Any),
        "exports" => (OutlineFlagFilter::Any, OutlineFlagFilter::Yes),
        "imports" => (OutlineFlagFilter::Yes, OutlineFlagFilter::Any),
        "all" => (OutlineFlagFilter::Any, OutlineFlagFilter::Any),
        other => return Err(format!("invalid outline items: {other}").into()),
    };
    let options = OutlineExtractorOptions {
        imports,
        exported,
        members: Some(OutlineMemberOptions {
            public: if req.pub_members {
                OutlineFlagFilter::Yes
            } else {
                OutlineFlagFilter::Any
            },
            ..Default::default()
        }),
        item_regex: req.filter.as_deref().map(regex::Regex::new).transpose()?,
        symbol_types: req
            .symbol
            .as_ref()
            .map(|s| {
                s.split(',')
                    .map(|v| serde_json::from_value(json!(v)))
                    .collect()
            })
            .transpose()?,
        ..Default::default()
    };
    let extractors = CombinedExtractors::try_from_rules(rules, options, &GlobalRules::default())?;
    let items: Vec<_> = extractors.extract(doc.root()).collect();
    if req.directory && items.is_empty() {
        return Ok(String::new());
    }
    let mut output = format!("{}\n", req.path);
    if items.is_empty() {
        output.push_str("nothing found\n");
        return Ok(output);
    }
    let view = if req.view == "auto" {
        if req.directory { "names" } else { "digest" }
    } else {
        &req.view
    };
    if view == "names" {
        groups(
            &mut output,
            items
                .iter()
                .map(|i| (i.entry.symbol_type, i.entry.name.as_ref())),
            0,
        )?;
        return Ok(output);
    }
    let width = items
        .iter()
        .flat_map(|i| std::iter::once(&i.entry).chain(i.members.iter().map(|m| &m.entry)))
        .map(|e| e.range.start.line + 1)
        .max()
        .unwrap_or(1)
        .to_string()
        .len();
    for item in items {
        let entry = &item.entry;
        writeln!(
            output,
            "{:>width$}: {}",
            entry.range.start.line + 1,
            entry.signature
        )?;
        if view == "expanded" {
            for m in &item.members {
                writeln!(
                    output,
                    "{:>width$}:   {}",
                    m.entry.range.start.line + 1,
                    m.entry.signature
                )?;
            }
        } else if view == "digest" {
            let members = [true, false]
                .into_iter()
                .flat_map(|public| item.members.iter().filter(move |m| m.is_public == public))
                .map(|m| (m.entry.symbol_type, m.entry.name.as_ref()));
            groups(&mut output, members, width + 4)?;
        }
    }
    Ok(output)
}

fn groups<'a>(
    out: &mut String,
    entries: impl Iterator<Item = (ast_grep_outline::model::SymbolType, &'a str)>,
    indent: usize,
) -> Result<()> {
    use std::collections::BTreeMap;
    let order = "file module namespace package class struct enum interface function method constructor property field enumMember variable constant string number boolean array object key null event operator typeParameter";
    let mut groups = BTreeMap::new();
    for (kind, name) in entries {
        let kind = serde_json::to_value(kind)?;
        let kind = kind.as_str().ok_or("invalid symbol type")?;
        let rank = order
            .split(' ')
            .position(|k| k == kind)
            .unwrap_or(usize::MAX);
        let (_, names, counts) = groups.entry(rank).or_insert_with(|| {
            (
                kind.to_owned(),
                Vec::new(),
                std::collections::HashMap::new(),
            )
        });
        let count = counts.entry(name).or_insert(0);
        if *count == 0 {
            names.push(name);
        }
        *count += 1;
    }
    for (_, (kind, names, counts)) in groups {
        let names = names
            .into_iter()
            .map(|name| {
                if counts[name] == 1 {
                    name.to_owned()
                } else {
                    format!("{name} ×{}", counts[name])
                }
            })
            .collect::<Vec<_>>()
            .join(", ");
        writeln!(out, "{:indent$}{kind}: {names}", "")?;
    }
    Ok(())
}

/// What `--debug-query=FORMAT` prints of a pattern before the search, on
/// stderr: the pattern's own nodes, or the tree tree-sitter parses it into.
/// Empty for a pattern that does not compile, which the search then reports.
fn debug_query(source: &str, language: SupportLang, format: &str) -> Result<String> {
    let mut out = String::new();
    match format {
        "pattern" => {
            let Ok(pattern) = Pattern::try_new(source, language) else {
                return Ok(out);
            };
            let ts = language.get_ts_language();
            let kinds = |id: u16| ts.node_kind_for_id(id).map(|k| Cow::Owned(k.to_owned()));
            match pattern.dump(&kinds) {
                Some(node) => {
                    out.push_str("Debug Pattern:\n");
                    dump_pattern(&mut out, &node, 0)?;
                    out.push('\n');
                }
                None => out.push_str("Pattern has no root node\n"),
            }
        }
        "sexp" => {
            let doc = language.ast_grep(source);
            writeln!(
                out,
                "Debug Sexp:\n{}",
                doc.root().get_inner_node().to_sexp()
            )?;
        }
        "ast" | "cst" => {
            let doc = language.ast_grep(source);
            let mut cursor = doc.root().get_inner_node().walk();
            writeln!(out, "Debug {}:", format.to_ascii_uppercase())?;
            dump_tree(&mut out, &mut cursor, format == "ast", 0)?;
            out.push('\n');
        }
        other => return Err(format!("invalid debug format: {other}").into()),
    }
    Ok(out)
}

fn dump_pattern(out: &mut String, node: &DumpPattern, depth: usize) -> Result<()> {
    let indent = "  ".repeat(depth);
    match (&node.kind, node.is_meta_var) {
        (_, true) => writeln!(out, "{indent}MetaVar {}", node.text)?,
        (Some(kind), _) if node.text.is_empty() => writeln!(out, "{indent}{kind}")?,
        (Some(kind), _) => writeln!(out, "{indent}{kind} {}", node.text)?,
        (None, _) => writeln!(out, "{indent}{}", node.text)?,
    }
    for child in &node.children {
        dump_pattern(out, child, depth + 1)?;
    }
    Ok(())
}

fn dump_tree(
    out: &mut String,
    cursor: &mut tree_sitter::TreeCursor,
    named_only: bool,
    depth: usize,
) -> Result<()> {
    loop {
        let node = cursor.node();
        let shown = !named_only || node.is_named();
        if shown {
            write!(out, "{}", "  ".repeat(depth))?;
            if let Some(field) = cursor.field_name() {
                write!(out, "{field}: ")?;
            }
            let (start, end) = (node.start_position(), node.end_position());
            writeln!(
                out,
                "{}{} ({},{})-({},{})",
                if node.is_missing() { "MISSING " } else { "" },
                node.kind(),
                start.row,
                start.column,
                end.row,
                end.column
            )?;
            if cursor.goto_first_child() {
                dump_tree(out, cursor, named_only, depth + 1)?;
                cursor.goto_parent();
            }
        }
        if depth == 0 || !cursor.goto_next_sibling() {
            return Ok(());
        }
    }
}

fn preview(out: &mut String, original: &str, updated: &str) -> Result<()> {
    let diff = TextDiff::from_lines(original, updated);
    for group in diff.grouped_ops(3) {
        let first = &group[0];
        let last = &group[group.len() - 1];
        let old = first.old_range().start..last.old_range().end;
        let new = first.new_range().start..last.new_range().end;
        writeln!(
            out,
            "@@ -{},{} +{},{} @@",
            old.start,
            old.len(),
            new.start,
            new.len()
        )?;
        let width = old.end.max(new.end).to_string().len();
        for change in group.iter().flat_map(|op| diff.iter_changes(op)) {
            let number = |i: Option<usize>| i.map(|v| (v + 1).to_string()).unwrap_or_default();
            let marker = match change.tag() {
                ChangeTag::Equal => ' ',
                ChangeTag::Delete => '-',
                ChangeTag::Insert => '+',
            };
            writeln!(
                out,
                "{:width$} {:width$}│{marker}{}",
                number(change.old_index()),
                number(change.new_index()),
                change.value().trim_end_matches('\n')
            )?;
        }
    }
    Ok(())
}

fn apply_edits(source: &str, mut edits: Vec<Edit<String>>) -> Result<(String, usize)> {
    edits.sort_by_key(|e| e.position);
    let mut bytes = Vec::with_capacity(source.len());
    let mut last = 0;
    let mut applied = 0;
    for edit in edits {
        if edit.position < last {
            continue;
        }
        bytes.extend_from_slice(&source.as_bytes()[last..edit.position]);
        bytes.extend_from_slice(&edit.inserted_text);
        last = edit.position + edit.deleted_length;
        applied += 1;
    }
    bytes.extend_from_slice(&source.as_bytes()[last..]);
    Ok((String::from_utf8(bytes)?, applied))
}

/// The names, matched without case, of the languages ast-grep 0.51.3 knows
/// (ast-grep-language's registry) that this build has no grammar for.
const UNBUNDLED: &[&str] = &[
    "bash", "c", "cc", "c++", "cpp", "cxx", "cs", "csharp", "css", "dart", "ex", "elixir", "go",
    "golang", "hs", "haskell", "hcl", "html", "java", "json", "kotlin", "kt", "lua", "nix", "php",
    "rb", "ruby", "scala", "sol", "solidity", "swift", "yaml", "yml", "zig",
];

/// The rules a YAML stream holds, parsed as ast-grep's CLI parses a rule
/// file (`from_yaml_string`), so a refusal carries its cause chain. The CLI
/// reads a rule's language as its `SgLang`, an untagged enum of the built-in
/// and custom languages, and serde words a language neither knows as that
/// enum; this build knows only the bundled built-ins, so it replaces their
/// own wording, and a language ast-grep knows without a grammar here is
/// unsupported.
fn parse_rules(yaml: &str) -> Result<Vec<RuleConfig<SupportLang>>> {
    ast_grep_config::from_yaml_string::<SupportLang>(yaml, &GlobalRules::default()).map_err(
        |error| -> Box<dyn std::error::Error> {
            let mut lines = chain(&error);
            let first = lines
                .get(1)
                .and_then(|text| text.lines().next())
                .unwrap_or("");
            let message = first.split_once(": ").map_or("", |(_, m)| m);
            let message = message.split_once(": ").map_or(message, |(_, m)| m);
            if let Some(name) = message.strip_suffix(" is not supported!") {
                if UNBUNDLED
                    .iter()
                    .any(|known| name.eq_ignore_ascii_case(known))
                {
                    return Box::new(Unsupported(format!("unsupported language: {name}")));
                }
                let message = message.to_string();
                for line in &mut lines {
                    *line = line.replace(
                        &message,
                        "data did not match any variant of untagged enum SgLang",
                    );
                }
            }
            Box::new(Rendered(lines))
        },
    )
}

/// The rules of one stream, each without an id named as ast-grep names a
/// rule file's (`read_rule_file`): the file's stem, and its index after a
/// dash when the file holds more than one rule.
fn load_rules(yaml: &str, id: Option<&str>) -> Result<Vec<RuleConfig<SupportLang>>> {
    let mut rules = parse_rules(yaml)?;
    if let Some(id) = id {
        let multiple = rules.len() > 1;
        for (index, rule) in rules.iter_mut().enumerate() {
            if rule.id.is_empty() {
                rule.id = if multiple {
                    format!("{id}-{index}")
                } else {
                    id.to_string()
                };
            }
        }
    }
    Ok(rules)
}

/// A run's matcher, built as ast-grep's `run` builds it: a kind is an
/// ESQuery-style selector, and a pattern may be narrowed by a selector and
/// held to a strictness.
fn matcher(
    language: SupportLang,
    pattern: Option<&str>,
    selector: Option<&str>,
    strictness: Option<&str>,
    kind: Option<&str>,
) -> Result<Rule> {
    if let Some(kind) = kind {
        return parse_selector(kind, language).map_err(|e| part("selector", e));
    }
    let pattern = pattern.ok_or("a pattern or a kind is required")?;
    let built = match selector {
        Some(selector) => Pattern::contextual(pattern, selector, language),
        None => Pattern::try_new(pattern, language),
    }
    .map_err(|e| part("pattern", e))?;
    Ok(Rule::Pattern(match strictness {
        Some(strictness) => built.with_strictness(strictness.parse()?),
        None => built,
    }))
}

/// A project file's fields as ast-grep 0.51.3 reads them: `ruleDirs` is a
/// list, and `utilDirs`, `customLanguages` and `languageGlobs` may be left
/// out or null.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Project {
    #[serde(default)]
    rule_dirs: Vec<String>,
    util_dirs: Option<Vec<String>>,
    custom_languages: Option<Value>,
    language_globs: Option<Value>,
}

fn dispatch(options: &[u8], data: &[u8]) -> Result<Value> {
    #[derive(Deserialize)]
    struct Operation {
        verb: String,
    }
    let source = std::str::from_utf8(data).map_err(|e| part("source", e))?;
    match serde_json::from_slice::<Operation>(options)?.verb.as_str() {
        "config" => {
            let project: Project = ast_grep_config::from_str(source)?;
            if project.util_dirs.is_some_and(|dirs| !dirs.is_empty())
                || project.custom_languages.is_some()
                || project.language_globs.is_some()
            {
                return Err(Box::new(Unsupported(
                    "this build supports project ruleDirs only".into(),
                )));
            }
            Ok(json!({"values":project.rule_dirs}))
        }
        // A rule stream's languages, the first rule's first (a scan of
        // standard input reads it as the first rule's language), its rules'
        // ids, and why its `files` or `ignores` globs do not build, which
        // ast-grep reports only once every rule of a scan has parsed.
        "rules" => {
            #[derive(Deserialize)]
            struct Rules {
                id: Option<String>,
            }
            let id = serde_json::from_slice::<Rules>(options)?.id;
            let rules = load_rules(source, id.as_deref())?;
            let mut languages = Vec::new();
            for rule in &rules {
                let language = rule.language.to_string();
                if !languages.contains(&language) {
                    languages.push(language);
                }
            }
            let ids: Vec<_> = rules.iter().map(|rule| rule.id.clone()).collect();
            let glob = match RuleCollection::try_new(rules) {
                Ok(_) => None,
                Err(error) => Some(chain(&error)),
            };
            Ok(json!({"values":languages,"ids":ids,"glob":glob}))
        }
        // Build a run's matcher once, for a run whose language is given:
        // ast-grep refuses a bad one before it reads a file, and warns when
        // a pattern that holds an ERROR node matches nothing.
        "check" => {
            #[derive(Deserialize)]
            struct Check {
                language: SupportLang,
                pattern: Option<String>,
                selector: Option<String>,
                strictness: Option<String>,
                kind: Option<String>,
            }
            let check = serde_json::from_slice::<Check>(options)?;
            let rule = matcher(
                check.language,
                check.pattern.as_deref(),
                check.selector.as_deref(),
                check.strictness.as_deref(),
                check.kind.as_deref(),
            )?;
            let error_node = matches!(&rule, Rule::Pattern(pattern) if pattern.has_error());
            Ok(json!({"values":[],"error_node":error_node}))
        }
        // The text every match of a pattern holds, as ast-grep itself rules
        // a file out before parsing it; empty when it knows none.
        "literal" => {
            #[derive(Deserialize)]
            struct Literal {
                language: SupportLang,
            }
            let language = serde_json::from_slice::<Literal>(options)?.language;
            let pattern = Pattern::try_new(source, language)?;
            Ok(json!({"values":[pattern.fixed_string()]}))
        }
        "debug" => {
            #[derive(Deserialize)]
            struct Debug {
                language: SupportLang,
                format: String,
            }
            let debug = serde_json::from_slice::<Debug>(options)?;
            Ok(json!({"values":[debug_query(source, debug.language, &debug.format)?]}))
        }
        _ => execute(serde_json::from_slice(options)?, source),
    }
}

/// The lines `run` prints for a match and the ones it took in: from the
/// first one's line start through the last one's text, as ast-grep merges a
/// match that starts by the line where the block's first ends.
struct Block {
    first_line: usize,
    end_line: usize,
    end: usize,
    text: String,
}

impl Block {
    /// Print the block with the rest of its last line, one `path:line:`
    /// row per line.
    fn print(mut self, output: &mut String, path: &str, source: &str) -> Result<()> {
        self.text
            .push_str(&source[self.end..line_end(source, self.end)]);
        for (n, line) in self.text.lines().enumerate() {
            writeln!(output, "{path}:{}:{line}", self.first_line + n)?;
        }
        Ok(())
    }
}

/// A match's own lines joined back with `\n`, its last line ending dropped.
fn push_matched(text: &mut String, matched: &str) {
    for (n, line) in matched.lines().enumerate() {
        if n > 0 {
            text.push('\n');
        }
        text.push_str(line);
    }
}

fn line_start(source: &str, at: usize) -> usize {
    source[..at].rfind('\n').map_or(0, |i| i + 1)
}

fn line_end(source: &str, at: usize) -> usize {
    let at = at.min(source.len());
    source[at..].find('\n').map_or(source.len(), |i| at + i)
}

fn execute(req: Request, source: &str) -> Result<Value> {
    let doc = req.language.ast_grep(source);
    let root = doc.root();
    let mut output = String::new();
    let mut count = 0;
    let mut errors = 0;
    let mut applied = 0;
    let mut updated = None;
    match req.verb.as_str() {
        "outline" => output = outline(&req, &doc)?,
        "run" => {
            let matcher = matcher(
                req.language,
                req.pattern.as_deref(),
                req.selector.as_deref(),
                req.strictness.as_deref(),
                req.kind.as_deref(),
            )?;
            let fixer = match &req.rewrite {
                Some(rewrite) if !req.files_only => Some(Fixer::from_str(rewrite, &req.language)?),
                _ => None,
            };
            if let Some(fixer) = &fixer {
                let edits = root.replace_all(&matcher, fixer);
                count = edits.len();
                if count > 0 {
                    let (new, n) = apply_edits(source, edits)?;
                    if req.update {
                        updated = Some(new);
                        applied = n;
                    } else {
                        writeln!(output, "{}", req.path)?;
                        preview(&mut output, source, &new)?;
                    }
                }
            } else {
                let mut block: Option<Block> = None;
                for found in root.find_all(&matcher) {
                    count += 1;
                    if req.files_only {
                        writeln!(output, "{}", req.path)?;
                        break;
                    }
                    let range = found.range();
                    let start_line = found.start_pos().line();
                    if let Some(open) = block.as_mut() {
                        if range.start < open.end {
                            continue;
                        }
                        if start_line <= open.end_line {
                            open.text.push_str(&source[open.end..range.start]);
                            push_matched(&mut open.text, &found.text());
                            open.end = range.end;
                            continue;
                        }
                    }
                    if let Some(done) = block.take() {
                        done.print(&mut output, &req.path, source)?;
                    }
                    let mut text = source[line_start(source, range.start)..range.start].to_string();
                    push_matched(&mut text, &found.text());
                    block = Some(Block {
                        first_line: start_line + 1,
                        end_line: found.end_pos().line() + 1,
                        end: range.end,
                        text,
                    });
                }
                if let Some(done) = block {
                    done.print(&mut output, &req.path, source)?;
                }
            }
        }
        "scan" => {
            let mut configs = Vec::new();
            for source in req.rules.as_deref().ok_or("a rule is required")? {
                configs.extend(load_rules(&source.yaml, source.id.as_deref())?);
            }
            let file = SimpleFile::new(req.path.as_str(), source);
            let config = Config {
                display_style: match req.style.as_deref() {
                    Some("short") => DisplayStyle::Short,
                    Some("medium") => DisplayStyle::Medium,
                    _ => DisplayStyle::Rich,
                },
                ..Config::default()
            };
            let path = std::path::Path::new(req.rule_path.as_deref().unwrap_or(&req.path));
            // Standard input has no path for a rule's files to select by:
            // ast-grep scans it with every rule, read as the first rule's
            // language.
            let collection;
            let selected = if req.stdin {
                configs.iter().collect()
            } else {
                collection = RuleCollection::try_new(configs)?;
                collection.get_rule_from_lang(path, req.language)
            };
            let scan = CombinedScan::new(selected);
            let mut findings = scan.scan(&doc, false);
            let mut edits = Vec::new();
            findings
                .matches
                .sort_unstable_by(|(a, _), (b, _)| a.id.cmp(&b.id));
            for (rule, matches) in findings.matches {
                for found in matches {
                    count += 1;
                    if matches!(rule.severity, Severity::Error)
                        && (!req.update || rule.fixer.is_empty())
                    {
                        errors += 1;
                    }
                    let severity = match rule.severity {
                        Severity::Hint => codespan_reporting::diagnostic::Severity::Help,
                        Severity::Info => codespan_reporting::diagnostic::Severity::Note,
                        Severity::Warning => codespan_reporting::diagnostic::Severity::Warning,
                        Severity::Error => codespan_reporting::diagnostic::Severity::Error,
                        Severity::Off => continue,
                    };
                    if let Some(fix) = rule.fixer.first() {
                        let edit = found.make_edit(&rule.matcher, fix);
                        if req.update {
                            edits.push(edit);
                            continue;
                        }
                        if matches!(config.display_style, DisplayStyle::Rich) {
                            writeln!(
                                output,
                                "{}\n{}[{}]: {}",
                                req.path,
                                format!("{severity:?}").to_ascii_lowercase(),
                                rule.id,
                                rule.get_message(&found)
                            )?;
                            preview(&mut output, source, &apply_edits(source, vec![edit])?.0)?;
                            continue;
                        }
                    }
                    let labels = rule.get_labels(&found).into_iter().map(|label| {
                        let l = match label.style {
                            LabelStyle::Primary => Label::primary((), label.range()),
                            LabelStyle::Secondary => Label::secondary((), label.range()),
                        };
                        l.with_message(label.message.unwrap_or_default())
                    });
                    let diagnostic = Diagnostic::new(severity)
                        .with_code(&rule.id)
                        .with_message(rule.get_message(&found))
                        .with_labels_iter(labels)
                        .with_notes_iter(rule.note.iter().cloned());
                    term::emit_to_string(&mut output, &config, &file, &diagnostic)?;
                }
            }
            if !edits.is_empty() {
                let (new, n) = apply_edits(source, edits)?;
                updated = Some(new);
                applied = n;
            }
        }
        _ => return Err("unknown command".into()),
    }
    Ok(json!({
        "output":output,
        "updated":updated,
        "count":count,
        "errors":errors,
        "applied":applied,
    }))
}

/// A refusal as the host reads it: the error and its causes, which part of
/// a matcher failed, and whether it is a capability this build leaves out.
fn failure(error: &(dyn std::error::Error + 'static)) -> Value {
    let lines = match error.downcast_ref::<Rendered>() {
        Some(rendered) => rendered.0.clone(),
        None => chain(error),
    };
    let part = error.downcast_ref::<Part>().map(|p| p.name);
    json!({
        "error":lines.first().cloned().unwrap_or_default(),
        "causes":lines.get(1..).unwrap_or_default(),
        "part":part,
        "unsupported":error.is::<Unsupported>(),
    })
}

thread_local! { static BUFFER: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) }; }

#[unsafe(no_mangle)]
pub extern "C" fn input(len: usize) -> *mut u8 {
    BUFFER.with_borrow_mut(|b| {
        b.resize(len, 0);
        b.as_mut_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn process(header: usize) -> usize {
    BUFFER.with_borrow_mut(|b| {
        let run = || -> Result<Value> {
            let (options, source) = b.split_at_checked(header).ok_or("invalid request")?;
            dispatch(options, source)
        };
        let reply = run().unwrap_or_else(|e| failure(&*e));
        *b = serde_json::to_vec(&reply).expect("serializable reply");
        b.len()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn output() -> *const u8 {
    BUFFER.with_borrow(|b| b.as_ptr())
}
