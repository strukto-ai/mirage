use super::declare::{Declared, denied, text};
use super::shell::Shell;
use super::write::{Element, Fault, Writer, element_reference};
use super::{Diagnostic, Signal, arith_line, voiced};
use crate::workspace::expand::arith;
use crate::workspace::expand::{Host, subscript_of};
use crate::workspace::session::BASH_LINENO;

/// One operand of an `unset`, and what only the host knows about it.
pub struct Unsetting {
    /// Its option letters, of `-f`, `-n` and `-v`.
    pub letters: Vec<u8>,
    pub word: Vec<u8>,
    /// The word names a function.
    pub function: bool,
    /// The word names a readonly function.
    pub frozen: bool,
}

/// What an `unset` of one operand came to, and what is left for the host.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Unset {
    pub said: Declared,
    /// The word's function is to go.
    pub remove_function: bool,
    /// The name it dropped, when the host keeps state about that name too.
    pub tracked: Option<String>,
}

/// `unset`'s refusal of `name`, in bash's words.
fn refusal(voice: &[u8], name: &[u8], rest: &str) -> Vec<u8> {
    [voice, b"unset: ", name, b": ", rest.as_bytes(), b"\n"].concat()
}

/// Whether a name holds a value a reader of the session can see.
fn holds_value(shell: &Shell, name: &str) -> bool {
    let target = shell.vars.deref(name);
    !shell.vars.hidden(target)
        && shell
            .vars
            .record(target)
            .is_some_and(|var| var.value.is_some())
}

/// Take the word's function away, unless it is readonly, which answers
/// with the line that refuses it.
fn drop_function(voice: &[u8], unsetting: &Unsetting, out: &mut Unset) -> Option<Vec<u8>> {
    if unsetting.frozen {
        return Some(refusal(
            voice,
            &unsetting.word,
            "cannot unset: readonly function",
        ));
    }
    out.remove_function = true;
    None
}

/// Unset one word, answering the line that refuses it: `-v` a variable
/// only, refusing a word that names none; `-f` a function only; `-n` the
/// reference itself; and a bare word a variable if one exists, else a
/// function. `NAME[SUB]` clears one element, keeping the indexes after it.
async fn unset_word<H: Host>(
    shell: &mut Shell,
    host: &mut H,
    diagnostics: &mut Vec<Diagnostic>,
    unsetting: &Unsetting,
    out: &mut Unset,
) -> Result<Option<Vec<u8>>, Fault> {
    let voice = shell.vars.voice().to_vec();
    let letters = &unsetting.letters;
    let word = &unsetting.word;
    let mode = b"fnv".iter().copied().find(|m| letters.contains(m));
    let target = element_reference(word)
        .filter(|(_, subscript)| !subscript.is_some_and(|sub| sub.contains(&b'\n')));
    if letters.contains(&b'v') && target.is_none() {
        let quoted = [b"unset: `", word.as_slice(), b"': not a valid identifier\n"].concat();
        return Ok(Some([voice.as_slice(), &quoted].concat()));
    }
    let name = text(word);
    if mode == Some(b'n') {
        if shell.vars.is_readonly(&name, false) {
            return Ok(Some(refusal(
                &voice,
                word,
                "cannot unset: readonly variable",
            )));
        }
        if name == BASH_LINENO {
            return Ok(Some(refusal(&voice, word, "cannot unset")));
        }
        return match Writer::of(shell, Some(&mut *diagnostics)).unset(&name, false) {
            Err(Fault::Hidden(hidden)) => Ok(Some(denied(&hidden))),
            other => other.map(|()| None),
        };
    }
    if mode == Some(b'f') {
        return Ok(drop_function(&voice, unsetting, out));
    }
    let (base, subscript) = target.map_or((name.clone(), None), |(base, subscript)| {
        (base.to_owned(), subscript)
    });
    if shell.vars.is_readonly(&base, true) {
        let held = shell.vars.deref(&base);
        return Ok(Some(refusal(
            &voice,
            held.as_bytes(),
            "cannot unset: readonly variable",
        )));
    }
    if subscript.is_none() && shell.vars.deref(&base) == BASH_LINENO {
        return Ok(Some(refusal(&voice, word, "cannot unset")));
    }
    let existed = subscript.is_some() || holds_value(shell, &name);
    let status = match subscript {
        Some(subscript) => {
            let every = subscript == b"@" || subscript == b"*";
            subscript_of(shell, host, subscript)
                .await
                .and_then(|expanded| {
                    Writer::of(shell, Some(&mut *diagnostics))
                        .unset_element(&base, &expanded, every)
                })
        }
        None => Writer::of(shell, Some(&mut *diagnostics))
            .unset(&name, true)
            .map(|()| Element::Landed),
    };
    match status {
        Ok(Element::Landed) => {}
        Ok(Element::NotArray) => {
            return Ok(Some(refusal(
                &voice,
                base.as_bytes(),
                "not an array variable",
            )));
        }
        Ok(_) => {
            return Ok(Some(refusal(
                &voice,
                &word[base.len()..],
                "bad array subscript",
            )));
        }
        Err(Fault::Hidden(hidden)) => return Ok(Some(denied(&hidden))),
        Err(Fault::Arith(error)) => return Err(Signal::arith(&voice, &error, "", true).into()),
        Err(fault) => return Err(fault),
    }
    if subscript.is_none() {
        let landed = shell.vars.deref(&name);
        if matches!(landed, "OPTIND" | "FUNCNAME") {
            out.tracked = Some(landed.to_owned());
        }
    }
    if mode.is_none() && !existed && unsetting.function {
        return Ok(drop_function(&voice, unsetting, out));
    }
    Ok(None)
}

/// Run `unset` on one operand. The host runs one at a time, so what each
/// leaves it to do lands before the next starts, whatever becomes of that.
pub async fn run_unset<H: Host>(
    shell: &mut Shell,
    host: &mut H,
    diagnostics: &mut Vec<Diagnostic>,
    unsetting: &Unsetting,
) -> Result<Unset, Fault> {
    let mut out = Unset::default();
    if let Some(line) = unset_word(shell, host, diagnostics, unsetting, &mut out).await? {
        out.said = Declared::failed(line, 1);
    }
    Ok(out)
}

/// Run `let`: every word one expression, its writes landed in order, the
/// status 1 when the last came to 0. A malformed word stops it there, the
/// words before it having landed, as does a write to a readonly name; one
/// inside a subscript ends the shell.
pub fn run_let(
    shell: &mut Shell,
    diagnostics: &mut Vec<Diagnostic>,
    words: &[Vec<u8>],
) -> Result<Declared, Fault> {
    let voice = shell.vars.voice().to_vec();
    if words.is_empty() {
        return Ok(Declared::failed(
            voiced(&voice, "let: expression expected\n"),
            1,
        ));
    }
    let mut value = 0;
    for word in words {
        match Writer::of(shell, Some(&mut *diagnostics)).arith(word, true) {
            Ok(result) => value = result,
            Err(Fault::Hidden(name)) => return Ok(Declared::failed(denied(&name), 1)),
            Err(Fault::Readonly {
                name,
                subscript: false,
            }) => {
                let line = voiced(&voice, &format!("{name}: readonly variable\n"));
                return Ok(Declared::failed(line, 1));
            }
            Err(Fault::Readonly {
                name,
                subscript: true,
            }) => return Err(Signal::readonly(&voice, &name, true).into()),
            Err(Fault::Arith(
                error @ arith::Error::Arith {
                    subscript: true, ..
                },
            )) => return Err(Signal::arith(&voice, &error, "", false).into()),
            Err(Fault::Arith(error)) => {
                let mut line = voiced(&voice, "let: ");
                line.extend_from_slice(&arith_line(&error));
                line.push(b'\n');
                return Ok(Declared::failed(line, 1));
            }
            Err(fault) => return Err(fault),
        }
    }
    Ok(Declared {
        pieces: Vec::new(),
        status: i32::from(value == 0),
    })
}

/// `text` as the hosts count it: one piece per character, each byte that
/// is no character one apiece.
fn characters(text: &[u8]) -> Vec<&[u8]> {
    let mut out = Vec::with_capacity(text.len());
    for chunk in text.utf8_chunks() {
        let valid = chunk.valid();
        out.extend(
            valid
                .char_indices()
                .map(|(at, c)| &valid.as_bytes()[at..at + c.len_utf8()]),
        );
        out.extend(chunk.invalid().chunks(1));
    }
    out
}

/// A line as `read` splits it: its bytes once backslashes are processed,
/// where each character starts, and whether a backslash quoted it, a few
/// bytes a byte rather than a slice a character. Without `raw` a backslash
/// quotes the next character, a backslash-newline is a line continuation
/// and a backslash at the end goes.
struct ReadLine {
    text: Vec<u8>,
    starts: Vec<usize>,
    quoted: Vec<bool>,
}

/// The length of the character at `at` as `characters` cuts it: a UTF-8
/// one, or a byte that starts none.
fn char_len(text: &[u8], at: usize) -> usize {
    let len = match text[at] {
        0xC2..=0xDF => 2,
        0xE0..=0xEF => 3,
        0xF0..=0xF4 => 4,
        _ => return 1,
    };
    match text.get(at..at + len) {
        Some(ch) if std::str::from_utf8(ch).is_ok() => len,
        _ => 1,
    }
}

impl ReadLine {
    fn new(line: &[u8], raw: bool) -> Self {
        let mut read = ReadLine {
            text: Vec::with_capacity(line.len()),
            starts: Vec::new(),
            quoted: Vec::new(),
        };
        let mut at = 0;
        while at < line.len() {
            let quoted = !raw && line[at] == b'\\';
            if quoted {
                at += 1;
                if at == line.len() || line[at] == b'\n' {
                    at += 1;
                    continue;
                }
            }
            let len = char_len(line, at);
            read.starts.push(read.text.len());
            read.quoted.push(quoted);
            read.text.extend_from_slice(&line[at..at + len]);
            at += len;
        }
        read.starts.push(read.text.len());
        read
    }

    fn char(&self, k: usize) -> &[u8] {
        &self.text[self.starts[k]..self.starts[k + 1]]
    }
}

/// A line as `read` takes it, backslashes processed unless `raw`.
pub fn read_text(text: &[u8], raw: bool) -> Vec<u8> {
    ReadLine::new(text, raw).text
}

/// Split one `read` line into at most `slots` fields on `ifs`, as bash
/// does. Leading IFS whitespace goes; a delimiter is one other IFS
/// character with the IFS whitespace around it, or a run of IFS whitespace,
/// and a quoted character never splits. The last field takes the rest of
/// the line, its trailing IFS whitespace dropped, and the delimiter ending
/// it too when it holds one field only (`x:y:` reads `y` into the second
/// of two). No slots (`read -a`) means every field, a delimiter at the end
/// opening none.
pub fn read_fields(text: &[u8], ifs: &[u8], slots: usize, raw: bool) -> Vec<Vec<u8>> {
    let read = ReadLine::new(text, raw);
    let ifs = characters(ifs);
    let n = read.quoted.len();
    let splits = |k: usize| !read.quoted[k] && ifs.contains(&read.char(k));
    let white = |k: usize| splits(k) && matches!(read.char(k), b" " | b"\t" | b"\n");
    let joined = |from: usize, to: usize| read.text[read.starts[from]..read.starts[to]].to_vec();
    let skip_white = |mut k: usize| {
        while k < n && white(k) {
            k += 1;
        }
        k
    };
    let past_delimiter = |k: usize| {
        let other = !white(k);
        let mut k = skip_white(k + 1);
        if !other && k < n && splits(k) {
            k = skip_white(k + 1);
        }
        k
    };
    let mut k = skip_white(0);
    let mut fields = Vec::new();
    while k < n && (slots == 0 || fields.len() < slots - 1) {
        let start = k;
        while k < n && !splits(k) {
            k += 1;
        }
        fields.push(joined(start, k));
        if k < n {
            k = past_delimiter(k);
        }
    }
    if slots == 0 || k >= n {
        return fields;
    }
    let mut end = n;
    while end > k && white(end - 1) {
        end -= 1;
    }
    if splits(end - 1) {
        let mut cut = end - 1;
        while cut > k && white(cut - 1) {
            cut -= 1;
        }
        if !(k..cut).any(splits) {
            end = cut;
        }
    }
    fields.push(joined(k, end));
    fields
}

/// How many characters `piece` leaves once backslashes are processed, and
/// whether a backslash ends it, quoting what follows; `escaped` is whether
/// one before it quotes its first character.
pub fn read_counted(piece: &[u8], escaped: bool) -> (usize, bool) {
    let mut count = 0;
    let mut escaped = escaped;
    for ch in characters(piece) {
        if escaped {
            count += usize::from(ch != b"\n");
            escaped = false;
        } else if ch == b"\\" {
            escaped = true;
        } else {
            count += 1;
        }
    }
    (count, escaped)
}

/// What `echo` writes on `words`, as the host's builtin does: leading
/// words spelling `-` and letters of `neE` are its options, the last of
/// `-e` and `-E` deciding and `-n` dropping the newline, and the rest go
/// out joined by spaces. None when `-e` has a backslash to interpret,
/// which the host's builtin does.
pub fn echo(words: &[Vec<u8>]) -> Option<Vec<u8>> {
    let mut newline = true;
    let mut escapes = false;
    let mut operands = words;
    while let Some((word, rest)) = operands.split_first() {
        let Some((b'-', letters)) = word.split_first() else {
            break;
        };
        if letters.is_empty() || !letters.iter().all(|letter| b"neE".contains(letter)) {
            break;
        }
        for &letter in letters {
            match letter {
                b'n' => newline = false,
                b'e' => escapes = true,
                _ => escapes = false,
            }
        }
        operands = rest;
    }
    let mut out = operands.join(&b' ');
    if escapes && out.contains(&b'\\') {
        return None;
    }
    if newline {
        out.push(b'\n');
    }
    Some(out)
}

/// What `printf` writes on `words`, its format and then its arguments,
/// when the format holds no directive but `%s`, `%d` and `%%` and no
/// escape but `\n`, `\t` and `\\`, and each argument `%d` takes is an
/// integer spelled as it prints: the format again while arguments remain,
/// a missing argument empty, or 0. None for any other format, which the
/// host's builtin reads, or for output past `room`, found before it is
/// all made.
pub fn printf(words: &[Vec<u8>], room: usize) -> Option<Vec<u8>> {
    let (format, mut arguments) = words.split_first()?;
    let mut out = Vec::new();
    loop {
        let mut took = false;
        let mut at = 0;
        while let Some(&byte) = format.get(at) {
            if out.len() > room {
                return None;
            }
            at += 1;
            match byte {
                b'\\' => {
                    out.push(match format.get(at)? {
                        b'n' => b'\n',
                        b't' => b'\t',
                        b'\\' => b'\\',
                        _ => return None,
                    });
                    at += 1;
                }
                b'%' => {
                    let kind = *format.get(at)?;
                    at += 1;
                    if kind == b'%' {
                        out.push(b'%');
                        continue;
                    }
                    let argument = arguments.split_first().map(|(argument, rest)| {
                        arguments = rest;
                        argument.as_slice()
                    });
                    took |= argument.is_some();
                    match (kind, argument) {
                        (b's', argument) => {
                            let argument = argument.unwrap_or_default();
                            if out.len() + argument.len() > room {
                                return None;
                            }
                            out.extend_from_slice(argument);
                        }
                        (b'd', None) => out.push(b'0'),
                        (b'd', Some(argument)) if spelled_as_printed(argument) => {
                            out.extend_from_slice(argument);
                        }
                        _ => return None,
                    }
                }
                _ => out.push(byte),
            }
        }
        if out.len() > room {
            return None;
        }
        if !took || arguments.is_empty() {
            return Some(out);
        }
    }
}

/// Whether `%d` prints `text` as it is: `0`, or an integer of at most 18
/// digits with no leading zero, `+` or space.
fn spelled_as_printed(text: &[u8]) -> bool {
    let digits = text.strip_prefix(b"-").unwrap_or(text);
    text == b"0"
        || (matches!(digits.first(), Some(b'1'..=b'9'))
            && digits.len() <= 18
            && digits.iter().all(u8::is_ascii_digit))
}

#[cfg(test)]
mod tests {
    use std::future::Future;
    use std::sync::Arc;

    use super::super::declare::tests::NoHost;
    use super::*;
    use crate::workspace::session::{READONLY, Store, Value};

    fn shell() -> Shell {
        Shell::new(Store::new(Arc::new(|| 1)))
    }

    fn unsetting(letters: &[u8], word: &[u8]) -> Unsetting {
        Unsetting {
            letters: letters.to_vec(),
            word: word.to_vec(),
            function: false,
            frozen: false,
        }
    }

    fn unset(shell: &mut Shell, unsetting: &Unsetting) -> Result<Unset, Fault> {
        let mut host = NoHost;
        let mut diagnostics = Vec::new();
        let mut future = std::pin::pin!(run_unset(shell, &mut host, &mut diagnostics, unsetting));
        let waker = std::task::Waker::noop();
        match future
            .as_mut()
            .poll(&mut std::task::Context::from_waker(waker))
        {
            std::task::Poll::Ready(result) => result,
            std::task::Poll::Pending => panic!("a plain subscript does not wait"),
        }
    }

    fn lines(said: &Declared) -> Vec<String> {
        said.pieces
            .iter()
            .map(|(_, line)| String::from_utf8_lossy(line).into_owned())
            .collect()
    }

    fn fields(text: &str, ifs: &str, slots: usize, raw: bool) -> Vec<String> {
        read_fields(text.as_bytes(), ifs.as_bytes(), slots, raw)
            .into_iter()
            .map(|field| String::from_utf8(field).unwrap())
            .collect()
    }

    #[test]
    fn a_bare_word_falls_back_to_the_function_only_without_a_variable() {
        let mut shell = shell();
        shell.vars.seed("a", Value::Scalar(b"v".to_vec()));
        let held = Unsetting {
            function: true,
            ..unsetting(b"", b"a")
        };
        assert!(!unset(&mut shell, &held).unwrap().remove_function);
        assert_eq!(shell.vars.scalar("a"), None);
        let bare = Unsetting {
            function: true,
            ..unsetting(b"", b"b")
        };
        let done = unset(&mut shell, &bare).unwrap();
        assert!(done.remove_function);
        assert_eq!(done.said.status, 0);
    }

    #[test]
    fn a_readonly_name_refuses() {
        let mut shell = shell();
        shell.vars.seed("R", Value::Scalar(b"1".to_vec()));
        shell.vars.set_attr("R", Some(READONLY), true);
        let done = unset(&mut shell, &unsetting(b"", b"R")).unwrap();
        assert_eq!(done.said.status, 1);
        assert_eq!(
            lines(&done.said),
            vec!["bash: unset: R: cannot unset: readonly variable\n"]
        );
    }

    #[test]
    fn dash_v_refuses_a_word_that_names_no_variable() {
        let mut shell = shell();
        let done = unset(&mut shell, &unsetting(b"v", b"1x")).unwrap();
        assert_eq!(
            lines(&done.said),
            vec!["bash: unset: `1x': not a valid identifier\n"]
        );
    }

    #[test]
    fn let_answers_for_its_last_word() {
        let mut shell = shell();
        let mut said = Vec::new();
        let done = run_let(&mut shell, &mut said, &[b"a=1".to_vec(), b"b=0".to_vec()]);
        assert_eq!(done.unwrap().status, 1);
        let done = run_let(&mut shell, &mut said, &[b"b=0".to_vec(), b"a=1".to_vec()]);
        assert_eq!(done.unwrap().status, 0);
        let done = run_let(&mut shell, &mut said, &[]).unwrap();
        assert_eq!(lines(&done), vec!["bash: let: expression expected\n"]);
    }

    #[test]
    fn read_splits_on_ifs_as_bash_does() {
        assert_eq!(fields("  a  b  ", " \t\n", 2, false), ["a", "b"]);
        assert_eq!(fields("x:y:", ":", 2, false), ["x", "y"]);
        assert_eq!(fields("x:y:z:", ":", 2, false), ["x", "y:z:"]);
        assert_eq!(fields("a:b:", ":", 0, false), ["a", "b"]);
        assert_eq!(fields(r"a\ b c", " ", 2, false), ["a b", "c"]);
        assert_eq!(fields(r"a\ b c", " ", 2, true), [r"a\", "b c"]);
    }

    #[test]
    fn read_counts_and_takes_text_by_character() {
        assert_eq!(read_counted("é\\".as_bytes(), false), (1, true));
        assert_eq!(read_counted(b"\nb", true), (1, false));
        assert_eq!(read_text(b"a\\\nb\\c\\", false), b"abc");
        assert_eq!(read_text(b"a\\b", true), b"a\\b");
        assert_eq!(read_text(b"\xff\\\xfe", false), b"\xff\xfe");
    }

    #[test]
    fn echo_takes_its_leading_option_words_alone() {
        let echoed = |words: &[&[u8]]| echo(&words.iter().map(|w| w.to_vec()).collect::<Vec<_>>());
        assert_eq!(echoed(&[b"a", b"b"]).unwrap(), b"a b\n");
        assert_eq!(echoed(&[]).unwrap(), b"\n");
        assert_eq!(echoed(&[b"-n", b"-E", b"a"]).unwrap(), b"a");
        assert_eq!(echoed(&[b"-nE", b"a", b"-n"]).unwrap(), b"a -n");
        assert_eq!(echoed(&[b"-x", b"-n"]).unwrap(), b"-x -n\n");
        assert_eq!(echoed(&[b"-", b"--"]).unwrap(), b"- --\n");
        assert_eq!(echoed(&[b"-e", b"plain"]).unwrap(), b"plain\n");
        assert_eq!(echoed(&[b"-eE", b"a\\tb"]).unwrap(), b"a\\tb\n");
        assert_eq!(echoed(&[b"-e", b"a\\tb"]), None);
    }

    #[test]
    fn printf_answers_its_plain_formats_alone() {
        let printed = |words: &[&[u8]]| {
            let words: Vec<Vec<u8>> = words.iter().map(|w| w.to_vec()).collect();
            printf(&words, 64).map(|out| String::from_utf8(out).unwrap())
        };
        let some = |text: &str| Some(text.to_owned());
        assert_eq!(printed(&[b"%s\\n", b"a", b"b", b"c"]), some("a\nb\nc\n"));
        assert_eq!(printed(&[b"%s %s\\n", b"a"]), some("a \n"));
        assert_eq!(printed(&[b"x\\n", b"a", b"b"]), some("x\n"));
        assert_eq!(printed(&[b"%%\\n", b"a"]), some("%\n"));
        assert_eq!(
            printed(&[b"%d|%s\\n", b"5", b"x", b"-7"]),
            some("5|x\n-7|\n")
        );
        assert_eq!(printed(&[b"%d\\t%s"]), some("0\t"));
        assert_eq!(printed(&[b"", b"a"]), some(""));
        assert_eq!(printed(&[b"a\\\\b"]), some("a\\b"));
        for words in [
            &[&b"%d"[..], b"07"][..],
            &[b"%d", b"-0"],
            &[b"%d", b"+1"],
            &[b"%d", b" 1"],
            &[b"%d", b"1234567890123456789"],
            &[b"%5s", b"a"],
            &[b"%b", b"a"],
            &[b"\\a"],
            &[b"%"],
            &[b"\\"],
            &[&[b'a'; 65][..]],
            &[b"%s", &[b'a'; 65]],
            &[
                b"%s",
                b"0123456789",
                b"0123456789",
                b"0123456789",
                b"0123456789",
                b"0123456789",
                b"0123456789",
                b"0123456789",
            ],
        ] {
            assert_eq!(printed(words), None, "{words:?}");
        }
    }
}
