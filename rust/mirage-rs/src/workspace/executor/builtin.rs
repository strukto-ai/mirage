use super::declare::{Declared, denied, text};
use super::shell::Shell;
use super::write::{Element, Fault, Writer, element_reference};
use super::{Diagnostic, Signal, arith_line, voiced};
use crate::utils::utf8::unit_len;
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

/// Consume one UTF-8 character or one invalid byte.
fn character<'a>(text: &mut &'a [u8]) -> &'a [u8] {
    let len = if text[0].is_ascii() {
        1
    } else {
        unit_len(text)
    };
    let (ch, rest) = text.split_at(len);
    *text = rest;
    ch
}

/// A line as `read` takes it, backslashes processed unless `raw`.
pub fn read_text(mut text: &[u8], raw: bool) -> Vec<u8> {
    let mut out = Vec::with_capacity(text.len());
    if !raw {
        while let Some(at) = memchr::memchr(b'\\', text) {
            out.extend_from_slice(&text[..at]);
            let Some((&next, rest)) = text[at + 1..].split_first() else {
                return out;
            };
            if next != b'\n' {
                out.push(next);
            }
            text = rest;
        }
    }
    out.extend_from_slice(text);
    out
}

#[derive(PartialEq, Eq)]
enum Part {
    Text,
    Space,
    Separator,
}

/// Classify a character without splitting a multibyte IFS character.
fn part(ch: &[u8], mut ifs: &[u8]) -> Part {
    if ch[0].is_ascii() {
        if !ifs.contains(&ch[0]) {
            return Part::Text;
        }
        return if matches!(ch, b" " | b"\t" | b"\n") {
            Part::Space
        } else {
            Part::Separator
        };
    }
    while !ifs.is_empty() {
        if character(&mut ifs) == ch {
            return Part::Separator;
        }
    }
    Part::Text
}

/// Split on IFS whitespace or one other separator surrounded by whitespace.
/// Keep offsets into the original line, unquoting only the returned fields.
/// No slots (`read -a`) means every field.
pub fn read_fields(text: &[u8], ifs: &[u8], slots: usize, raw: bool) -> Vec<Vec<u8>> {
    let mut rest = text;
    let mut chars = std::iter::from_fn(|| {
        while !rest.is_empty() {
            let start = text.len() - rest.len();
            let ch = character(&mut rest);
            let kind = if !raw && ch == b"\\" {
                if rest.is_empty() || character(&mut rest) == b"\n" {
                    continue;
                }
                Part::Text
            } else {
                part(ch, ifs)
            };
            return Some((start, text.len() - rest.len(), kind));
        }
        None
    })
    .peekable();
    let mut fields = Vec::new();
    let space = |item: &(usize, usize, Part)| item.2 == Part::Space;
    while chars.next_if(space).is_some() {}
    while let Some(&(start, _, _)) = chars.peek() {
        let mut end = start;
        while let Some((_, next, _)) = chars.next_if(|item| item.2 == Part::Text) {
            end = next;
        }
        while chars.next_if(space).is_some() {}
        if chars.next_if(|item| item.2 == Part::Separator).is_some() {
            while chars.next_if(space).is_some() {}
        }
        // A lone last field drops its delimiter. With more fields left,
        // keep the rest of the line except trailing IFS whitespace.
        if fields.len() + 1 == slots {
            for (_, next, kind) in chars.by_ref() {
                if kind != Part::Space {
                    end = next;
                }
            }
        }
        fields.push(read_text(&text[start..end], raw));
    }
    fields
}

/// Count characters after backslash processing, carrying a trailing escape
/// into the next piece.
pub fn read_counted(mut piece: &[u8], mut escaped: bool) -> (usize, bool) {
    let mut count = 0;
    while !piece.is_empty() {
        let ch = character(&mut piece);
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
        assert_eq!(fields("a : b  :  ", " :", 2, false), ["a", "b"]);
        assert_eq!(fields("a::b :  ", " :", 2, false), ["a", ":b :"]);
        assert_eq!(fields("a\\éé\\\nb", "é", 0, false), ["aé", "b"]);
        assert_eq!(
            read_fields(b"\xc3\xa9\xa9x", b"\xa9", 0, false),
            ["é".as_bytes(), b"x"]
        );
    }

    #[test]
    fn read_counts_and_takes_text_by_character() {
        assert_eq!(read_counted("é\\".as_bytes(), false), (1, true));
        assert_eq!(read_counted(b"\nb", true), (1, false));
        assert_eq!(read_counted(b"\xe2\x82\\\n\xff", false), (3, false));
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
