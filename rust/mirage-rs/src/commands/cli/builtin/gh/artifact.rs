mod media;

use std::collections::HashSet;
use std::fmt::Write;

use self::media::Document;
use super::accessor::{
    Flags, Out, camel, check_host, export_out, json_fields, one_line, read_cli_file, repo_for,
    select, web_host,
};
use super::api::next_path;
use super::constants::INVALID_LIMIT;
use crate::core::github::client::{
    Account, Failure, Result, github_request, github_request_response, quote, usage, value,
};
use crate::core::github::json::{Json, Obj, quoted};
use crate::core::github::repo::urlsplit;
use crate::utils::generated::unicode_classes::MARK;
use crate::utils::width::in_ranges;

const FIELDS: &[&str] = &[
    "body",
    "commitOid",
    "createdAt",
    "creator",
    "id",
    "name",
    "number",
    "type",
    "updatedAt",
    "updatedByActor",
    "url",
    "versions",
];

struct Pull {
    path: String,
    url: String,
}

fn number(s: &str) -> Option<u64> {
    s.bytes()
        .all(|b| b.is_ascii_digit())
        .then(|| s.parse().ok())
        .flatten()
        .filter(|n| *n > 0)
}

impl Pull {
    fn new(host: &str, owner: &str, repo: &str, n: u64) -> Result<Self> {
        if [owner, repo].iter().any(|s| {
            s.is_empty() || matches!(*s, "." | "..") || s.contains(['/', '?', '#', '\\', '%'])
        }) {
            return usage("invalid repository");
        }
        let full = format!("{}/{}", quote(owner), quote(repo));
        Ok(Self {
            path: format!("/repos/{full}/pulls/{n}"),
            url: format!("https://{host}/{full}/pull/{n}"),
        })
    }

    fn parse(account: &Account, flags: &Flags, raw: &str) -> Result<Self> {
        if let Some(n) = number(raw) {
            let repo = repo_for(account, flags)?;
            return Self::new(&web_host(account)?, &repo.owner, &repo.repo, n);
        }
        if let Some(url) = urlsplit(raw)
            && matches!(url.scheme.as_str(), "http" | "https")
        {
            let parts: Vec<_> = url.path.trim_matches('/').split('/').collect();
            if let [owner, repo, "pull", id] = parts.as_slice()
                && let Some(n) = number(id)
                && let Some(host) = url.hostname()
            {
                check_host(account, Some(&host))?;
                return Self::new(&host, owner, repo, n);
            }
            return usage(format!("invalid pull request URL: {}", quoted(raw)));
        }
        usage(format!(
            "invalid pull request number or URL: {}",
            quoted(raw)
        ))
    }

    fn artifact(&self, id: &str) -> String {
        format!("{}/artifacts/{}", self.path, quote(id))
    }

    fn row(&self, raw: &Json) -> Result<Obj> {
        let Json::Obj(mut row) = camel(raw) else {
            return value("invalid pull request artifact response");
        };
        let id = row.get("number").show();
        row.set("url", format!("{}/artifacts/{id}", self.url));
        Ok(row)
    }
}

/// A single PR followed by identifiers, or a group of URLs on the same PR.
/// Resolve the whole selection before sending even the first deletion.
fn targets(
    account: &Account,
    flags: &Flags,
    texts: &[String],
    names: bool,
    many: bool,
) -> Result<(Pull, Vec<String>)> {
    let Some((first, rest)) = texts.split_first() else {
        return usage("artifact number or URL is required");
    };
    let mut ids = Vec::new();
    let mut seen = HashSet::new();
    let mut add = |raw: &str, by_name: bool| -> Result<()> {
        let (label, id) = if let Some(n) = number(raw) {
            ("number", n.to_string())
        } else if raw.trim().is_empty() {
            return usage("artifact name cannot be blank");
        } else if !by_name || raw.bytes().all(|b| b.is_ascii_digit()) {
            return usage(format!("invalid artifact number: {}", quoted(raw)));
        } else if raw.contains('/') || matches!(raw, "." | "..") {
            return usage(format!("invalid artifact number or name: {}", quoted(raw)));
        } else {
            ("name", raw.to_owned())
        };
        if !seen.insert(id.clone()) {
            let display = if label == "name" { quoted(raw) } else { id };
            return usage(format!("duplicate artifact {label}: {display}"));
        }
        ids.push(id);
        Ok(())
    };
    let pr = if artifact_url(first).is_some() {
        let mut target: Option<Pull> = None;
        for arg in texts {
            let invalid = || Failure::Usage(format!("invalid artifact URL: {}", quoted(arg)), 1);
            let (base, id) = artifact_url(arg).ok_or_else(invalid)?;
            if !base.contains("://") || number(id).is_none() {
                return Err(invalid());
            }
            let next = Pull::parse(account, flags, base)?;
            if let Some(pr) = &target {
                if !pr.url.eq_ignore_ascii_case(&next.url) {
                    return usage("artifact URLs must all be on the same pull request");
                }
            } else {
                target = Some(next);
            }
            add(id, false)?;
        }
        target.expect("nonempty selector list")
    } else {
        if rest.is_empty() {
            if first.contains("://") && Pull::parse(account, flags, first).is_err() {
                return usage(format!("invalid artifact URL: {}", quoted(first)));
            }
            return usage("artifact number or URL is required");
        }
        let pr = Pull::parse(account, flags, first)?;
        for arg in rest {
            add(arg, names)?;
        }
        pr
    };
    if !many && ids.len() > 1 {
        return usage("too many arguments");
    }
    Ok((pr, ids))
}

fn artifact_url(raw: &str) -> Option<(&str, &str)> {
    raw.split(['?', '#'])
        .next()?
        .trim_end_matches('/')
        .rsplit_once("/artifacts/")
}

fn oid(s: &str) -> bool {
    matches!(s.len(), 40 | 64)
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn kind(flags: &Flags) -> Result<Option<&str>> {
    match flags.as_str("type") {
        Some(s) if !matches!(s, "generic" | "embedded_html") => usage(format!(
            "invalid argument {} for \"--type\" flag: valid values are {{generic|embedded_html}}",
            quoted(s)
        )),
        other => Ok(other),
    }
}

fn positive_int(flags: &Flags, key: &str) -> Result<Option<i64>> {
    let Some(raw) = flags.raw(key) else {
        return Ok(None);
    };
    let Some(n) = flags.as_int(key) else {
        let label = match key {
            "limit" => "-L, --limit",
            "restore_version" => "--restore-version",
            _ => "--version",
        };
        let arg = quoted(&raw.show());
        return usage(format!(
            "invalid argument {arg} for \"{label}\" flag: strconv.ParseInt: parsing {arg}: value out of range"
        ));
    };
    if n < 1 {
        let reason = if key == "limit" {
            INVALID_LIMIT
        } else {
            "invalid version"
        };
        return usage(format!("{reason}: {n}"));
    }
    Ok(Some(n))
}

async fn matching(
    account: &Account,
    pr: &Pull,
    commit: &str,
    limit: i64,
    filter: impl Fn(&Json) -> bool,
) -> Result<Vec<Json>> {
    let mut path = format!("{}/artifacts", pr.path);
    let mut query = vec![("per_page".to_owned(), limit.min(100).to_string())];
    if commit != "current" {
        query.push(("commit_oid".to_owned(), commit.to_owned()));
    }
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    loop {
        let response = github_request_response(account, "GET", &path, None, &query, &[]).await?;
        let Json::Arr(rows) = response.data.into_json() else {
            return value("invalid pull request artifact list");
        };
        for row in rows.into_iter().filter(&filter) {
            out.push(row);
            if out.len() as i64 == limit {
                return Ok(out);
            }
        }
        let link = response.headers.get("link").map(String::as_str);
        let Some(next) = next_path(link, account.base_url.as_deref()) else {
            break;
        };
        if !seen.insert(next.clone()) {
            return value("repeated artifact page");
        }
        path = next;
        query.clear();
    }
    Ok(out)
}

pub(super) async fn list(account: &Account, flags: &Flags, texts: &[String]) -> Result<Out> {
    let fields = json_fields(flags, &FIELDS[..FIELDS.len() - 1])?;
    let limit = positive_int(flags, "limit")?.unwrap_or(i64::MAX);
    let kind = kind(flags)?;
    let commit = flags.as_nonempty("commit").unwrap_or("current");
    if !matches!(commit, "all" | "current") && !oid(commit) {
        return usage(
            "`--commit` must be a full 40 or 64 character lowercase hex OID, current, or all",
        );
    }
    let pr = Pull::parse(account, flags, &texts[0])?;
    let rows = matching(account, &pr, commit, limit, |row| {
        kind.is_none_or(|s| row.get("type").text() == s)
    })
    .await?;
    if let Some(fields) = fields {
        let selected = rows
            .iter()
            .map(|row| Ok(select(&Json::Obj(pr.row(row)?), &fields)))
            .collect::<Result<Vec<_>>>()?;
        return export_out(account, &Json::Arr(selected), flags).await;
    }
    let mut out = String::new();
    for row in rows {
        writeln!(
            out,
            "{}\t{}\t{}\t{}\t{}",
            row.get("number").show(),
            one_line(row.get("name").text()),
            row.get("type").text(),
            row.get("commit_oid").text(),
            row.get("updated_at").text()
        )
        .unwrap();
    }
    Ok(Out::text(out))
}

struct Detail {
    row: Obj,
    versions: Vec<Json>,
}

impl Detail {
    fn version(&self, n: i64) -> Result<&Json> {
        self.versions
            .iter()
            .find(|item| item.get("version").as_int() == Some(n.into()))
            .ok_or_else(|| {
                Failure::Value(format!(
                    "version {n} not found for artifact {}",
                    self.row.get("number").show()
                ))
            })
    }
}

async fn detail(account: &Account, pr: &Pull, id: &str, history: bool) -> Result<Detail> {
    let path = pr.artifact(id);
    let mut versions = Vec::new();
    let mut first = None;
    for page in 1u64.. {
        let query = [
            ("page".to_owned(), page.to_string()),
            ("per_page".to_owned(), "100".to_owned()),
        ];
        let raw = github_request_response(account, "GET", &path, None, &query, &[])
            .await?
            .data
            .into_json();
        if first.is_none() {
            first = Some(pr.row(raw.get("artifact"))?);
        }
        let batch = raw.get("versions").items();
        if let (Some(last), Some(next)) = (
            versions.last().map(|v: &Json| v.get("version")),
            batch.first(),
        ) && last.as_int() <= next.get("version").as_int()
        {
            return value("repeated artifact version page");
        }
        versions.extend(batch.iter().map(camel));
        if !history || batch.is_empty() || !raw.get("has_next_page").truthy() {
            break;
        }
    }
    Ok(Detail {
        row: first.expect("first page"),
        versions,
    })
}

pub(super) async fn view(account: &Account, flags: &Flags, texts: &[String]) -> Result<Out> {
    let fields = json_fields(flags, FIELDS)?;
    let version = positive_int(flags, "version")?;
    if version.is_some() && fields.is_some() {
        return usage("specify only one of `--version` or `--json`");
    }
    if flags.gh_bool("web") {
        if version.is_some() {
            return usage("specify only one of `--version` or `--web`");
        }
        if fields.is_some() {
            return value("cannot use `--web` with `--json`");
        }
        return value("no browser found");
    }
    let (pr, ids) = targets(account, flags, texts, false, false)?;
    let history = version.is_some()
        || fields
            .as_ref()
            .is_some_and(|f| f.iter().any(|k| k == "versions"));
    let mut data = detail(account, &pr, &ids[0], history).await?;
    if let Some(fields) = fields {
        data.row.set("versions", data.versions);
        return export_out(account, &select(&Json::Obj(data.row), &fields), flags).await;
    }
    let row = &data.row;
    let mut n = data
        .versions
        .first()
        .map(|v| v.get("version").show())
        .unwrap_or_default();
    let (name, commit, actor, updated, body) = if let Some(num) = version {
        let v = data.version(num)?;
        n = num.to_string();
        (
            v.get("name"),
            v.get("commitOid"),
            v.get("actor"),
            v.get("createdAt"),
            v.get("body"),
        )
    } else {
        (
            row.get("name"),
            row.get("commitOid"),
            row.get("updatedByActor"),
            row.get("updatedAt"),
            row.get("body"),
        )
    };
    let mut out = String::new();
    for (key, field) in [
        ("name", name.text()),
        ("number", ids[0].as_str()),
        ("version", &n),
        ("type", row.get("type").text()),
        ("commit", commit.text()),
        ("creator", row.get("creator").get("login").text()),
        ("created", row.get("createdAt").text()),
        ("updated-by", actor.get("login").text()),
        ("updated", updated.text()),
        ("url", row.get("url").text()),
    ] {
        writeln!(out, "{key}:\t{}", one_line(field)).unwrap();
    }
    out.push_str("--\n");
    out.push_str(body.text());
    if !out.ends_with('\n') {
        out.push('\n');
    }
    Ok(Out::text(out))
}

fn reason(err: &Failure) -> String {
    match err {
        Failure::Api(e) if !e.joined.is_empty() => one_line(&e.joined),
        _ => one_line(&err.text()),
    }
}

fn created_by(row: &Json, user: &Json) -> bool {
    let actor = row.get("creator");
    match user.get("id").as_int() {
        Some(uid) => actor.get("id").as_int() == Some(uid),
        None => !user.get("login").text().is_empty() && user.get("login") == actor.get("login"),
    }
}

/// A name addresses only the caller's artifact. Ask for the caller's
/// identity only if a selected number also has a selected name.
async fn check_delete_aliases(account: &Account, pr: &Pull, ids: &[String]) -> Result<()> {
    let numbers: HashSet<_> = ids
        .iter()
        .filter_map(|id| number(id).map(i128::from))
        .collect();
    if numbers.is_empty() || numbers.len() == ids.len() {
        return Ok(());
    }
    let names: HashSet<_> = ids.iter().map(String::as_str).collect();
    let matches = matching(account, pr, "all", i64::MAX, |row| {
        row.get("number")
            .as_int()
            .is_some_and(|n| numbers.contains(&n))
            && names.contains(row.get("name").text())
    })
    .await?;
    if !matches.is_empty() {
        let user = github_request(account, "GET", "/user", None).await?;
        if let Some(row) = matches.iter().find(|row| created_by(row, &user)) {
            return usage(format!(
                "duplicate artifact number: {}",
                row.get("number").show()
            ));
        }
    }
    Ok(())
}

pub(super) async fn delete(account: &Account, flags: &Flags, texts: &[String]) -> Result<Out> {
    let (pr, ids) = targets(account, flags, texts, true, true)?;
    if !flags.gh_bool("yes") {
        return usage("--yes required when not running interactively");
    }
    check_delete_aliases(account, &pr, &ids).await?;
    let mut errors = String::new();
    for id in ids {
        if let Err(err) = github_request(account, "DELETE", &pr.artifact(&id), None).await {
            writeln!(errors, "{}: {}", one_line(&id), reason(&err)).unwrap();
        }
    }
    Ok(if errors.is_empty() {
        Out::default()
    } else {
        Out::failed(errors)
    })
}

fn file_name(path: &str) -> String {
    let mark = |c: char| !c.is_ascii() && in_ranges(c as u32, MARK);
    let base = path.rsplit('/').next().unwrap_or("");
    let name: String = base
        .chars()
        .filter(|&c| c.is_alphanumeric() || matches!(c, ' ' | '.' | '-' | '_') || mark(c))
        .collect();
    name.trim_start_matches(|c: char| !c.is_alphanumeric() || mark(c))
        .trim_end_matches(|c: char| !c.is_alphanumeric() && !mark(c))
        .to_owned()
}

fn body_file(flags: &Flags) -> Result<Option<&str>> {
    let file = flags
        .raw("body_file")
        .and_then(|f| f.as_str().or_else(|| f.get("path").as_str()))
        .filter(|path| !path.is_empty());
    if let Some(body) = flags.as_str("body") {
        if file.is_some() {
            return usage("specify only one of `--body` or `--body-file`");
        }
        if body.trim().is_empty() {
            return usage("`--body` cannot be blank");
        }
    }
    Ok(file)
}

async fn content(account: &Account, path: &str, from_flag: bool, what: &str) -> Result<String> {
    let fail =
        |message: &str| Failure::Value(format!("failed to read {what} from {path}: {message}"));
    let bytes = read_cli_file(
        account,
        from_flag.then_some("body_file"),
        Some(path),
        "--body-file",
    )
    .await
    .map_err(|e| fail(&e.text()))?;
    let label = if path == "-" { "input" } else { "file" };
    if bytes.contains(&0) {
        return Err(fail(&format!("binary {label} not supported")));
    }
    let text =
        String::from_utf8(bytes).map_err(|_| fail(&format!("{label} is not valid UTF-8 text")))?;
    if text.trim().is_empty() {
        return Err(fail(&format!("{label} is empty")));
    }
    Ok(text)
}

fn commit_arg(flags: &Flags, edit: bool) -> Result<Option<&str>> {
    let commit = flags.as_str("commit");
    if edit && commit == Some("") {
        return usage("`--commit` cannot be blank; the API can't remove a commit association");
    }
    if commit.is_some_and(|s| !s.is_empty() && !oid(s)) {
        return usage("`--commit` must be a full 40 or 64 character lowercase hex OID");
    }
    Ok(commit)
}

async fn documents(account: &Account, flags: &Flags, files: &[String]) -> Result<Vec<Document>> {
    let file = body_file(flags)?;
    let inline = flags.as_str("body");
    let name = flags.as_str("name");
    let forced = kind(flags)?;
    if name.is_some_and(|s| s.trim().is_empty()) {
        return usage("`--name` cannot be blank");
    }
    if files.is_empty() && file.is_none() && inline.is_none() {
        return usage("specify a file, or use `--body` or `--body-file`");
    }
    if !files.is_empty() && (file.is_some() || inline.is_some()) {
        return usage("specify files or one of `--body` and `--body-file`, not both");
    }
    if files.len() > 1 && name.is_some() {
        return usage("`--name` can only be used when publishing one artifact");
    }
    if (inline.is_some() || file == Some("-")) && name.is_none() {
        return usage("`--name` is required with `--body` or `--body-file -`");
    }
    let mut docs = Vec::new();
    let mut names = HashSet::new();
    for arg in files
        .iter()
        .map(String::as_str)
        .chain(file)
        .chain(inline.map(|_| ""))
    {
        let (source, given) = if file.is_none()
            && let Some((path, label)) = arg.rsplit_once('#')
        {
            if name.is_some() {
                return usage("specify the name with `#<name>` or `--name`, not both");
            }
            if label.trim().is_empty() {
                return usage(format!(
                    "artifact name after `#` cannot be blank in {}",
                    quoted(arg)
                ));
            }
            (path, Some(label))
        } else {
            (arg, name)
        };
        if source == "-" && file.is_none() {
            return usage(
                "cannot publish an artifact from `-`; use `--body-file -` to read standard input",
            );
        }
        let name = given
            .map(str::to_owned)
            .unwrap_or_else(|| file_name(source));
        if name.is_empty()
            || matches!(name.as_str(), "." | "..")
            || name.contains('/')
            || name.chars().all(|c| c.is_ascii_digit())
        {
            return usage(format!("invalid artifact name: {}", quoted(&name)));
        }
        if !names.insert(name.clone()) {
            return value(format!(
                "multiple artifacts use name {}; choose distinct names with `#<name>`",
                quoted(&name)
            ));
        }
        let html = source.rsplit_once('.').is_some_and(|(_, ext)| {
            ext.eq_ignore_ascii_case("htm") || ext.eq_ignore_ascii_case("html")
        });
        let kind = forced.unwrap_or(if html { "embedded_html" } else { "generic" });
        let body = match inline {
            Some(body) => body.to_owned(),
            None => content(account, source, file.is_some(), "artifact content").await?,
        };
        docs.push(Document {
            source: source.to_owned(),
            name,
            kind: kind.to_owned(),
            body,
            warning: String::new(),
        });
    }
    if docs.iter().all(|doc| doc.kind == "embedded_html") && !flags.as_list("attach").is_empty() {
        return usage("`--attach` can't be used with HTML artifacts");
    }
    Ok(docs)
}

fn result_line(status: &str, id: &str, name: &str, source: &str, warning: &str) -> Out {
    let mut out = Out::text(format!(
        "{status}\t{id}\t{}\t{}\t{}\n",
        name.replace(['\t', '\r', '\n'], " "),
        source.replace(['\t', '\r', '\n'], " "),
        one_line(warning)
    ));
    out.exit = i32::from(status == "failed" || (status != "skipped" && !warning.is_empty()));
    out
}

fn failed(id: &str, source: &str, error: &Failure) -> Out {
    let (id, name) = if number(id).is_some() {
        (id, "")
    } else {
        ("", id)
    };
    result_line("failed", id, name, source, &reason(error))
}

pub(super) async fn publish(account: &Account, flags: &Flags, texts: &[String]) -> Result<Out> {
    let pr = Pull::parse(account, flags, &texts[0])?;
    let commit = commit_arg(flags, false)?;
    let mut docs = documents(account, flags, &texts[1..]).await?;
    let attachments = flags.as_list("attach");
    let pull = if commit.is_none() || !attachments.is_empty() {
        github_request(account, "GET", &pr.path, None).await?
    } else {
        Json::Null
    };
    let sha = match commit {
        Some(sha) => sha,
        None => pull
            .get("head")
            .get("sha")
            .as_str()
            .filter(|sha| !sha.is_empty())
            .ok_or_else(|| Failure::Value("pull request has no head commit".to_owned()))?,
    };
    if !attachments.is_empty() {
        media::attach(account, &pull, &mut docs, &attachments).await?;
    }
    let mut out = Out::default();
    for doc in docs {
        let line = if doc.body.trim().is_empty() {
            result_line("failed", "", &doc.name, &doc.source, &doc.warning)
        } else {
            let mut payload = Obj::new();
            payload.set("type", doc.kind);
            payload.set("body", doc.body);
            if !sha.is_empty() {
                payload.set("commit_oid", sha);
            }
            let path = pr.artifact(&doc.name);
            match github_request_response(
                account,
                "PUT",
                &path,
                Some(&Json::Obj(payload)),
                &[],
                &[],
            )
            .await
            {
                Ok(response) => {
                    let status = if response.status == 201 {
                        "created"
                    } else {
                        "updated"
                    };
                    let row = response.data.into_json();
                    result_line(
                        status,
                        &row.get("number").show(),
                        &doc.name,
                        &doc.source,
                        &doc.warning,
                    )
                }
                Err(err) => failed(&doc.name, &doc.source, &err),
            }
        };
        out.exit |= line.exit;
        out.stdout.extend(line.stdout);
    }
    Ok(out)
}

/// Only operations which need the old content look up a name. Plain PATCH
/// and DELETE by name work even with an installation token lacking GET /user.
async fn own_number(account: &Account, pr: &Pull, id: &str) -> Result<String> {
    if number(id).is_some() {
        return Ok(id.to_owned());
    }
    let user = github_request(account, "GET", "/user", None).await?;
    let matches = matching(account, pr, "all", i64::MAX, |row| {
        row.get("name").text() == id && created_by(row, &user)
    })
    .await?;
    match matches.as_slice() {
        [row] => Ok(row.get("number").show()),
        [] => value(format!("you have no artifact named {}", quoted(id))),
        _ => value(format!(
            "multiple artifacts match name {} and creator; use an artifact number",
            quoted(id)
        )),
    }
}

pub(super) async fn edit(account: &Account, flags: &Flags, texts: &[String]) -> Result<Out> {
    let (pr, ids) = targets(account, flags, texts, true, false)?;
    let mut id = ids[0].clone();
    let restore = positive_int(flags, "restore_version")?;
    let attachments = flags.as_list("attach");
    let file = body_file(flags)?;
    let change = flags.raw("body").is_some()
        || file.is_some()
        || flags.raw("commit").is_some()
        || !attachments.is_empty();
    if restore.is_some() && change {
        return usage(
            "the `--restore-version` flag is not supported with `--body`, `--body-file`, `--attach`, or `--commit`",
        );
    }
    if restore.is_none() && !change {
        return usage(
            "specify at least one of `--body`, `--body-file`, `--attach`, `--commit`, or `--restore-version`",
        );
    }
    let commit = commit_arg(flags, true)?;
    let source = file.unwrap_or("");
    let mut body = match file {
        Some(path) => Some(
            content(
                account,
                path,
                true,
                &format!("new content for artifact {id}"),
            )
            .await?,
        ),
        None => flags.as_str("body").map(str::to_owned),
    };
    let mut payload = Obj::new();
    let mut warning = String::new();
    if let Some(sha) = commit {
        payload.set("commit_oid", sha);
    }
    if restore.is_some() || !attachments.is_empty() {
        let data = match async {
            id = own_number(account, &pr, &id).await?;
            detail(account, &pr, &id, restore.is_some()).await
        }
        .await
        {
            Ok(data) => data,
            Err(err) => return Ok(failed(&id, source, &err)),
        };
        let row = &data.row;
        let name = row.get("name").text();
        if let Some(n) = restore {
            let previous = data.version(n)?;
            let sha = previous.get("commitOid");
            if sha.is_null() && !row.get("commitOid").is_null() {
                return value(format!(
                    "cannot restore version {n}: the API can't remove a commit association"
                ));
            }
            if previous.get("body") == row.get("body") && sha == row.get("commitOid") {
                return Ok(result_line(
                    "skipped",
                    &id,
                    name,
                    source,
                    &format!("already matches version {n}"),
                ));
            }
            if !sha.is_null() {
                payload.set("commit_oid", sha.clone());
            }
            body = Some(previous.get("body").text().to_owned());
        } else {
            if row.get("type").text() != "generic" {
                return value("`--attach` can't be used with HTML artifacts");
            }
            let pull = github_request(account, "GET", &pr.path, None).await?;
            let mut doc = Document {
                name: name.to_owned(),
                source: source.to_owned(),
                kind: "generic".to_owned(),
                body: body.unwrap_or_else(|| row.get("body").text().to_owned()),
                warning,
            };
            media::attach(account, &pull, std::slice::from_mut(&mut doc), &attachments).await?;
            if !doc.warning.is_empty()
                && (doc.body.is_empty() || doc.body == row.get("body").text())
            {
                return Ok(result_line("failed", &id, name, source, &doc.warning));
            }
            body = Some(doc.body);
            warning = doc.warning;
        }
    }
    if let Some(body) = body {
        payload.set("body", body);
    }
    match github_request(
        account,
        "PATCH",
        &pr.artifact(&id),
        Some(&Json::Obj(payload)),
    )
    .await
    {
        Ok(row) => {
            let status = if restore.is_some() {
                "restored"
            } else {
                "updated"
            };
            Ok(result_line(
                status,
                &row.get("number").show(),
                row.get("name").text(),
                source,
                &warning,
            ))
        }
        Err(err) => Ok(failed(&id, source, &err)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numeric_flags_default_only_when_absent() {
        for key in ["limit", "version", "restore_version"] {
            let mut flags = Flags(Obj::new());
            assert!(matches!(positive_int(&flags, key), Ok(None)));
            flags.0.set(key, i64::MAX.to_string());
            assert!(matches!(positive_int(&flags, key), Ok(Some(i64::MAX))));
            for raw in [
                "0",
                "-1",
                "9223372036854775808",
                "170141183460469231731687303715884105729",
            ] {
                flags.0.set(key, raw);
                assert!(matches!(
                    positive_int(&flags, key),
                    Err(Failure::Usage(_, 1))
                ));
            }
        }
    }

    #[test]
    fn only_the_url_path_selects_an_artifact() {
        let pr = "https://github.com/owner/repo/pull/1";
        assert_eq!(
            artifact_url(&format!("{pr}/artifacts/23/?x=1#top")),
            Some((pr, "23"))
        );
        assert_eq!(artifact_url(&format!("{pr}?next=/artifacts/23")), None);
        assert_eq!(artifact_url(&format!("{pr}#ref/artifacts/23")), None);
    }

    #[test]
    fn inferred_names_keep_combining_marks() {
        assert_eq!(file_name("out/.test (1).HTML"), "test 1.HTML");
        assert_eq!(file_name("out/\u{301}cafe\u{301}..."), "cafe\u{301}");
        assert_eq!(file_name("out/覆盖率.md"), "覆盖率.md");
    }

    #[test]
    fn only_publication_can_omit_the_commit_association() {
        let mut flags = Flags(Obj::new());
        flags.0.set("commit", "");
        assert!(matches!(commit_arg(&flags, false), Ok(Some(""))));
        assert!(commit_arg(&flags, true).is_err());
        for n in [40, 64] {
            assert!(oid(&"a".repeat(n)));
            assert!(!oid(&"A".repeat(n)));
        }
    }
}
