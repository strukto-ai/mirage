# ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.
# ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========

from collections.abc import AsyncIterator

import pytest
import pytest_asyncio

from mirage.types import MountMode
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace

pytestmark = pytest.mark.asyncio


@pytest_asyncio.fixture
async def ws() -> AsyncIterator[Workspace]:
    ram = RAMVFS()
    ram._store.files["/plain.txt"] = b"plain content\n"
    ram._store.files["/my folder/note.txt"] = b"in spaced folder\n"
    ram._store.files["/my folder/My File.txt"] = b"camelcase with space\n"
    ram._store.files["/file's copy.txt"] = b"with apostrophe\n"
    ram._store.files["/数据/中文.txt"] = b"unicode path content\n"
    ram._store.dirs.add("/my folder")
    ram._store.dirs.add("/数据")
    ws = Workspace(
        mounts={"/data/": (ram, MountMode.WRITE)},
    )
    ws.get_session(ws.default_session_id).cwd = "/data"
    try:
        yield ws
    finally:
        await ws.close()


async def _stdout(ws: Workspace, line: str) -> bytes:
    io = await ws.shell(line)
    return await io.materialize_stdout()


@pytest.mark.parametrize(
    ("line", "expected"),
    [
        ("cat '/data/my folder/note.txt'", b"in spaced folder\n"),
        ('cat "/data/my folder/note.txt"', b"in spaced folder\n"),
        (r"cat /data/my\ folder/note.txt", b"in spaced folder\n"),
        ('cat "/data/file\'s copy.txt"', b"with apostrophe\n"),
        ("cat '/data/数据/中文.txt'", b"unicode path content\n"),
    ],
)
async def test_quoted_path(ws: Workspace, line: str, expected: bytes):
    assert await _stdout(ws, line) == expected


@pytest.mark.parametrize(
    ("line", "name"),
    [
        ("ls '/data/my folder/'", b"note.txt"),
        ("find /data -name 'My File.txt'", b"My File.txt"),
        ("ls /data/数据/", "中文.txt".encode()),
    ],
)
async def test_listing_preserves_name(ws: Workspace, line: str, name: bytes):
    assert name in await _stdout(ws, line)


@pytest.mark.parametrize(
    "line", ['cat "$DIR/plain.txt"', 'cat "${DIR}/plain.txt"']
)
async def test_double_quoted_path_expands_variable(ws: Workspace, line: str):
    await ws.shell("export DIR=/data")
    assert await _stdout(ws, line) == b"plain content\n"


async def test_env_var_in_single_quoted_path_not_expanded(ws: Workspace):
    await ws.shell("export DIR=/data")
    io = await ws.shell("cat '$DIR/plain.txt'")
    assert io.exit_code != 0 or await io.materialize_stdout() == b""


async def test_command_sub_as_path(ws: Workspace):
    await ws.shell("echo /data/plain.txt > /data/path.txt")
    assert await _stdout(ws, "cat $(cat /data/path.txt)") == b"plain content\n"


async def test_command_sub_in_grep_pattern(ws: Workspace):
    await ws.shell("echo plain > /data/needle.txt")
    assert b"plain content" in await _stdout(
        ws, 'grep "$(cat /data/needle.txt)" /data/plain.txt'
    )


@pytest.mark.parametrize(
    ("line", "expected"),
    [
        ('echo "\\$PATH"', b"$PATH"),
        ("echo '$PATH'", b"$PATH"),
        (r"echo \$PATH", b"$PATH"),
        (r"echo 'a'\''b'", b"a'b"),
        (r"echo foo\nbar", b"foonbar"),
        ('echo "a""b"', b"ab"),
    ],
)
async def test_escaping_and_quote_removal(
    ws: Workspace, line: str, expected: bytes
):
    assert (await _stdout(ws, line)).strip() == expected


async def test_double_quoted_var_expanded(ws: Workspace):
    await ws.shell("export X=hello")
    assert (await _stdout(ws, 'echo "$X"')).strip() == b"hello"


async def test_grep_pattern_with_escaped_quote(ws: Workspace):
    ram = ws.mount("/data/").vfs
    ram._store.files["/quote.txt"] = b'she said "hi"\n'
    assert b"hi" in await _stdout(
        ws, 'grep "she said \\"hi\\"" /data/quote.txt'
    )


@pytest.mark.parametrize(
    ("line", "expected"),
    [
        (r"echo \\", b"\\\n"),
        ('echo ""', b"\n"),
        ('echo "hello world"', b"hello world\n"),
        ("echo \"'inner'\"", b"'inner'\n"),
        ('echo "$NONEXISTENT"', b"\n"),
    ],
)
async def test_echo_quoting(ws: Workspace, line: str, expected: bytes):
    assert await _stdout(ws, line) == expected


# ── whitespace between expansions inside double quotes ─────


@pytest.mark.parametrize(
    "line,expected",
    [
        # The parser folds the separating whitespace into the *second*
        # node's extent, so each expansion branch has to re-emit it.
        ('echo "$(echo a) $(echo b)"', b"a b\n"),
        ('echo "$(echo a) $(echo b) $(echo c)"', b"a b c\n"),
        ('x=a; echo "$x $(echo b)"', b"a b\n"),
        ('x=a; echo "${x} $(echo b)"', b"a b\n"),
        ('y=b; echo "$(echo a) ${y}"', b"a b\n"),
        ('echo "$((1+1)) $(echo b)"', b"2 b\n"),
        ('echo "$(echo a) $((1+1))"', b"a 2\n"),
        ('echo "$((1+1)) $((2+2))"', b"2 4\n"),
        ('x=a; echo "$x $((1+1))"', b"a 2\n"),
        ('x=a; true; echo "$x $?"', b"a 0\n"),
        ('x=a; set -- p q; echo "$x $#"', b"a 2\n"),
        # a run of whitespace is preserved verbatim, not collapsed
        ('echo "$(echo a)  $(echo b)"', b"a  b\n"),
        ('printf "%s\\n" "$(echo a)\t$(echo b)"', b"a\tb\n"),
        # unquoted words never fold, so word splitting is unchanged
        ("echo $(echo a) $(echo b)", b"a b\n"),
        ("echo $((1+1)) $((2+2))", b"2 4\n"),
        # "${a[@]}" word-splits, and the folded gap joins its first word
        ('x=a; arr=(1 2); echo "$x ${arr[@]}"', b"a 1 2\n"),
        ('arr=(1 2); echo "$(echo p) ${arr[@]}"', b"p 1 2\n"),
        ('arr=(1 2); echo "${arr[@]} ${arr[@]}"', b"1 2 1 2\n"),
        ('x=a; arr=(); echo "[$x ${arr[@]}]"', b"[a ]\n"),
    ],
)
async def test_whitespace_between_expansions_survives(
    ws: Workspace, line: str, expected: bytes
):
    assert await _stdout(ws, line) == expected


# ── adjacent backtick substitutions ────────────────────────


@pytest.mark.parametrize(
    "line,expected",
    [
        # Pairs separated by nothing or whitespace each run as a line
        # of their own.
        ("echo `echo a` `echo b`", b"a b\n"),
        ('echo "`echo a` `echo b`"', b"a b\n"),
        ("echo `echo a``echo b`", b"ab\n"),
        ('echo "`echo a``echo b`"', b"ab\n"),
        ("echo `echo a` `echo b` `echo c`", b"a b c\n"),
        ("echo \"`echo 'q q'` `echo b`\"", b"q q b\n"),
        # backslash parity: `\\` is one escaped backslash, so the
        # backtick after it still closes the region
        (r"echo `echo 'a\\'`", b"a\\\n"),
        (r"echo `echo 'a\\'` `echo b`", b"a\\ b\n"),
        (r"echo `echo 'a\\b'`", b"a\\b\n"),
        (r"echo `echo 'a\`b'`", b"a`b\n"),
        (r"echo `echo \`echo n\``", b"n\n"),
        # shapes the grammar already handled, kept so the re-lex is
        # proven not to regress them
        ("echo `echo a`", b"a\n"),
        ('echo "`echo a`"', b"a\n"),
        ('echo "x`echo a`y`echo b`z"', b"xaybz\n"),
        ('echo "`echo a` lit `echo b`"', b"a lit b\n"),
        ("echo `echo a` mid `echo b`", b"a mid b\n"),
        ('x=`echo a`; y=`echo b`; echo "$x $y"', b"a b\n"),
    ],
)
async def test_adjacent_backtick_substitutions(
    ws: Workspace, line: str, expected: bytes
):
    assert await _stdout(ws, line) == expected


# ── ANSI-C quoting $'...' and locale quoting $"..." ────────


@pytest.mark.parametrize(
    "line,expected",
    [
        # expectations pinned against bash 5.2 (docker, C.UTF-8)
        (r"echo $'a\nb'", b"a\nb\n"),
        (r"echo x$'\ty'z", b"x\tyz\n"),
        (r"echo $'\x41\101\u42\U00000043'", b"AABC\n"),
        (r"echo $'a\qb'", b"a\\qb\n"),
        (r"echo $'\x'", b"\\x\n"),
        (r"echo $'it\'s'", b"it's\n"),
        (r"echo $'' y", b" y\n"),
        # NUL truncates the segment alone, not the rest of the word
        (r"printf '[%s]' x$'a\0b'y", b"[xay]"),
        # high bytes survive to output as raw bytes
        (r"echo $'\xe4\xb8\xad'", "中\n".encode()),
        # braces inside the quotes are literal, outside still expand
        (r"echo $'{a,b}'", b"{a,b}\n"),
        (r"echo $'a'{1,2}", b"a1 a2\n"),
        # no expansion of any kind happens inside
        (r"V=w; echo $'$V $(echo x)'", b"$V $(echo x)\n"),
        # assignments and quoted re-reads round-trip
        ("V=$'x\\ty'; echo \"$V\"", b"x\ty\n"),
        # inside double quotes the form is inert text
        ("echo \"$'a\\nb'\"", b"$'a\\nb'\n"),
        # $"..." is plain double-quote semantics (identity translation)
        ('echo $"hello world"', b"hello world\n"),
        ('echo a$"b c"d', b"ab cd\n"),
        ('echo "a"$"c"', b"ac\n"),
        ('V=$"tv"; echo "$V"', b"tv\n"),
        # a bare trailing dollar is still literal text
        ("echo a$", b"a$\n"),
        ("for i in $'x y'; do echo \"<$i>\"; done", b"<x y>\n"),
        (r"grep -c $'\t' <<< $'a\tb'", b"1\n"),
        ("x=a; [[ $x == $'a' ]] && echo eq", b"eq\n"),
    ],
)
async def test_ansi_c_and_translated_quoting(
    ws: Workspace, line: str, expected: bytes
):
    assert await _stdout(ws, line) == expected


async def test_ansi_c_redirect_target_names_the_file(ws: Workspace):
    await ws.shell("echo hi > $'f 1.txt'")
    assert await _stdout(ws, "cat '/data/f 1.txt'") == b"hi\n"


# ── quoted case patterns (pinned against bash 5.2 in docker) ──


@pytest.mark.parametrize(
    "line,expected",
    [
        ("case a in 'a') echo hit;; *) echo miss;; esac", b"hit\n"),
        ('case a in "a") echo hit;; *) echo miss;; esac', b"hit\n"),
        ("case a in $'a') echo hit;; *) echo miss;; esac", b"hit\n"),
        ('case a in $"a") echo hit;; *) echo miss;; esac', b"hit\n"),
        # A quoted glob is literal; an unquoted one stays live.
        ("case '*' in '*') echo hit;; *) echo other;; esac", b"hit\n"),
        ("case x in '*') echo lit;; *) echo glob;; esac", b"glob\n"),
        # Expansion results are live patterns unless double-quoted.
        ("x='*'; case y in \"$x\") echo lit;; *) echo miss;; esac", b"miss\n"),
        (
            "x='*'; case '*' in \"$x\") echo hit;; *) echo miss;; esac",
            b"hit\n",
        ),
        ("x='*'; case y in $x) echo glob;; *) echo miss;; esac", b"glob\n"),
        # Patterns are never word-split.
        (
            "p='a b'; case 'a b' in $p) echo hit;; *) echo miss;; esac",
            b"hit\n",
        ),
        # Concatenations mix literal and live segments.
        ("case ab in 'a'*) echo hit;; *) echo miss;; esac", b"hit\n"),
        ("case Xb in 'a'*) echo hit;; *) echo miss;; esac", b"miss\n"),
        ('case ab in a"b") echo hit;; *) echo miss;; esac', b"hit\n"),
        # Backslash escapes the next character in an unquoted pattern.
        ("case 'a*b' in a\\*b) echo hit;; *) echo miss;; esac", b"hit\n"),
        ("case aXb in a\\*b) echo hit;; *) echo miss;; esac", b"miss\n"),
        ("case x in \\?) echo hit;; *) echo miss;; esac", b"miss\n"),
        # Escaped-quote coverage: literal class text and quoted alternation.
        ("case '[^a]' in '[^a]') echo hit;; *) echo miss;; esac", b"hit\n"),
        ("case b in [^a]) echo hit;; *) echo miss;; esac", b"hit\n"),
        ("case b in a|'b') echo hit;; *) echo miss;; esac", b"hit\n"),
        ("case '' in '') echo hit;; *) echo miss;; esac", b"hit\n"),
        ("case \"$(printf 'a\\tb')\" in $'a\\tb') echo hit;; esac", b"hit\n"),
    ],
)
async def test_quoted_case_patterns(ws: Workspace, line: str, expected: bytes):
    assert await _stdout(ws, line) == expected


# ── quoted declaration operands (pinned against bash 5.2) ──


@pytest.mark.parametrize(
    "line,expected",
    [
        ("export 'FOO=bar'; echo [$FOO]", b"[bar]\n"),
        ('x=v; export "FOO=$x"; echo [$FOO]', b"[v]\n"),
        ("export 'A=1' B=2; echo [$A][$B]", b"[1][2]\n"),
        ("export $'T=a\\tb'; printf '[%s]\\n' \"$T\"", b"[a\tb]\n"),
        ("export 'NOEQ'; echo ok$?", b"ok0\n"),
        ("declare 'x=y z'; echo [$x]", b"[y z]\n"),
        # Quoting keeps a compound-looking value scalar, exactly like bash.
        ("declare 'x=(1 2)'; echo [$x] [${x[1]-unset}]", b"[(1 2)] [unset]\n"),
        (
            "f() { local 'l=v'; echo in:[$l]; }; f; echo out:[$l]",
            b"in:[v]\nout:[]\n",
        ),
        ("readonly 'R=v'; echo [$R]", b"[v]\n"),
    ],
)
async def test_quoted_declaration_operands(
    ws: Workspace, line: str, expected: bytes
):
    assert await _stdout(ws, line) == expected


# ── quoted parameter-expansion and [[ ]] patterns (pinned against
# bash 5.2 in docker) ──


@pytest.mark.parametrize(
    "line,expected",
    [
        # Quoted parameter-expansion patterns match literally.
        ('v="a*b"; echo "${v#"a*"}"', b"b\n"),
        ('v=aXb; echo "${v#"a*"}"', b"aXb\n"),
        ("v=aXb; echo \"${v#'a*'}\"", b"aXb\n"),
        ('v="a*b"; echo "${v/"*"/y}"', b"ayb\n"),
        ('v="a*b"; echo "${v%"*b"}"', b"a\n"),
        ('v=aXbXc; echo "${v//"X"/-}"', b"a-b-c\n"),
        # Unquoted globs stay live; a backslash binds the next char.
        ("v=aXb; echo ${v#a*}", b"Xb\n"),
        ('v="a*b"; echo ${v#a\\*}', b"b\n"),
        ("v=aXb; echo ${v#a\\*}", b"aXb\n"),
        # Expansion values are live unquoted, literal double-quoted.
        ("p='a*'; v='a*b'; echo \"${v#\"$p\"}\"", b"b\n"),
        ("p='a*'; v='a*b'; echo ${v#$p}", b"*b\n"),
        ("v=$'a\\tb'; echo \"${v#$'a\\t'}\"", b"b\n"),
        # Mixed operands stay one opaque token; quoting inside them
        # still binds (single, double, ANSI-C, quoted refs).
        ("v=ab; echo \"[${v#a'b'}]\"", b"[]\n"),
        ('v="xa*b"; echo "[${v#x"a*"}]"', b"[b]\n"),
        ('v=xaXb; echo "[${v#x"a*"}]"', b"[xaXb]\n"),
        ("v=xy; echo \"[${v#$'x'y}]\"", b"[]\n"),
        ("p='a*'; v='xa*b'; echo \"[${v#x\"$p\"}]\"", b"[b]\n"),
        ("p='a*'; v=xaXb; echo \"[${v#x$p}]\"", b"[Xb]\n"),
        # [[ == ]] renders its right side through the same expander.
        ('x=abc; [[ $x == "a*"* ]] && echo hit || echo miss', b"miss\n"),
        ("x='a*c'; [[ $x == \"a*\"* ]] && echo hit || echo miss", b"hit\n"),
        ('x=aXb; [[ $x == "a"*"b" ]] && echo hit || echo miss', b"hit\n"),
        ('x=ab; [[ $x == "a*" ]] && echo hit || echo miss', b"miss\n"),
        ("x=ab; [[ $x == a* ]] && echo hit || echo miss", b"hit\n"),
        ('x=ab; [[ $x != "a*" ]] && echo hit || echo miss', b"hit\n"),
        (
            "x=$'a\\tb'; [[ $x == $'a\\tb' ]] && echo hit || echo miss",
            b"hit\n",
        ),
        ("[[ abc < abd ]] && echo hit || echo miss", b"hit\n"),
    ],
)
async def test_quoted_parameter_and_test_patterns(
    ws: Workspace, line: str, expected: bytes
):
    assert await _stdout(ws, line) == expected


# ── multi-line double-quoted strings (pinned against bash 5.2 in
# docker): the newline bytes belong to no token and must re-emit ──


@pytest.mark.parametrize(
    "line,expected",
    [
        ('echo "a\nb"', b"a\nb\n"),
        ('echo "a\n\nb"', b"a\n\nb\n"),
        ('echo "\na"', b"\na\n"),
        ('echo "a\n"', b"a\n\n"),
        ('x=1; echo "p$x\n\nq"', b"p1\n\nq\n"),
        ('case "a\nb" in "a\nb") echo hit;; *) echo miss;; esac', b"hit\n"),
    ],
)
async def test_multiline_double_quoted_strings(
    ws: Workspace, line: str, expected: bytes
):
    assert await _stdout(ws, line) == expected


# ── a bare $ is a literal word ─────────────────────────────


@pytest.mark.parametrize(
    "line,expected",
    [
        ("echo $", b"$\n"),
        ("echo a$ b", b"a$ b\n"),
        ("echo $ x", b"$ x\n"),
        # Adjacency decides: $"..." is a translated string, $ "..." is
        # two words.
        ('echo $"x"', b"x\n"),
        ('echo $ "x"', b"$ x\n"),
    ],
)
async def test_bare_dollar_is_a_literal_word(
    ws: Workspace, line: str, expected: bytes
):
    assert await _stdout(ws, line) == expected


# ── a quoted "$@" splices into the word around it ──────────


@pytest.mark.parametrize(
    "line,expected",
    [
        # The prefix joins the first parameter and the suffix joins the
        # last; the ones between stand alone. Pinned on bash 5.2.37 in
        # debian:stable-slim, NOT on macOS bash 3.2, which diverges on
        # the slice below.
        ('set -- a b; printf "[%s]\\n" "pre $@ post"', b"[pre a]\n[b post]\n"),
        ('set -- a b; printf "[%s]\\n" "pre $@"', b"[pre a]\n[b]\n"),
        ('set -- a b; printf "[%s]\\n" "$@ post"', b"[a]\n[b post]\n"),
        # One parameter merges both literals into a single word.
        ('set -- a; printf "[%s]\\n" "pre $@ post"', b"[pre a post]\n"),
        # No parameters leaves the literals as one word...
        ('set --; printf "[%s]\\n" "pre $@ post"', b"[pre  post]\n"),
        # ...but an empty splat alone is no word at all.
        ('set --; printf "[%s]\\n" x "$@" y', b"[x]\n[y]\n"),
        ('arr=(); printf "[%s]\\n" x "${arr[@]}" y', b"[x]\n[y]\n"),
        # A parameter's own spaces survive; only the splat splits.
        (
            'set -- "x y" b; printf "[%s]\\n" "pre $@ post"',
            b"[pre x y]\n[b post]\n",
        ),
        # The braced spelling splits identically; "$*" joins instead.
        (
            'set -- a b; printf "[%s]\\n" "pre ${@} post"',
            b"[pre a]\n[b post]\n",
        ),
        ('set -- a b; printf "[%s]\\n" "pre ${*} post"', b"[pre a b post]\n"),
        # A slice numbers the parameters from 1, so index 0 is $0.
        ('set -- a b c d; printf "[%s]\\n" "${@:2}"', b"[b]\n[c]\n[d]\n"),
        (
            'set -- a b c d; printf "[%s]\\n" "${@:0}"',
            b"[mirage]\n[a]\n[b]\n[c]\n[d]\n",
        ),
        # Every other op applies per element.
        ('set -- ax bx; printf "[%s]\\n" "${@/x/y}"', b"[ay]\n[by]\n"),
    ],
)
async def test_at_splat_splices_into_its_word(
    ws: Workspace, line: str, expected: bytes
):
    assert await _stdout(ws, line) == expected


@pytest.mark.parametrize(
    "line,expected",
    [
        # One EMPTY element is still an element, so the word survives and
        # is empty. Zero elements is what drops the word, and the two
        # render the same text, so only the count can tell them apart.
        ('set -- ""; printf "[%s]\\n" A "$@" B', b"[A]\n[]\n[B]\n"),
        ('set -- ""; printf "[%s]\\n" A "${@}" B', b"[A]\n[]\n[B]\n"),
        ('arr=(""); printf "[%s]\\n" A "${arr[@]}" B', b"[A]\n[]\n[B]\n"),
        ('set -- "" ""; printf "[%s]\\n" A "$@" B', b"[A]\n[]\n[]\n[B]\n"),
        ('set -- ""; printf "[%s]\\n" A "$@$@" B', b"[A]\n[]\n[B]\n"),
        # An expansion that renders empty does NOT rescue the word: with
        # no parameters, "$u$@" is nothing at all, either way round.
        ('set --; printf "[%s]\\n" A "$u$@" B', b"[A]\n[B]\n"),
        ('set --; printf "[%s]\\n" A "$@$u" B', b"[A]\n[B]\n"),
        ('arr=(); printf "[%s]\\n" A "$u${arr[@]}" B', b"[A]\n[B]\n"),
        # A literal does rescue it, even one space.
        ('set --; printf "[%s]\\n" A "$@ $@" B', b"[A]\n[ ]\n[B]\n"),
    ],
)
async def test_empty_element_splat_is_still_a_word(
    ws: Workspace, line: str, expected: bytes
):
    assert await _stdout(ws, line) == expected


# ── literal backslashes survive classification ─────────────
# Quote removal happens once, in the expansion layer. A backslash that
# survives it is a literal character of the name, so classifying a word
# as a path must not run a second pass over it. Pinned against GNU
# coreutils 9.7 / bash 5.2 on debian:stable-slim.


@pytest.mark.parametrize(
    "line,expected",
    [
        # printf's own format is path-shaped; a second unescape pass ate
        # the backslash, so the escape never reached printf.
        (r"""printf '/data/x\ty'""", b"/data/x\ty"),
        (r"""printf '/data/x\ny'""", b"/data/x\ny"),
        # A single-quoted backslash is literal to the shell either way.
        (r"""echo '/data/a\b'""", b"/data/a\\b\n"),
        (r"""echo "/data/a\\b" """, b"/data/a\\b\n"),
        # ...while an unquoted escape is removed exactly once.
        (r"""echo /data/hello\ world""", b"/data/hello world\n"),
        (r"""echo /data/Zecheng\'s\ Server""", b"/data/Zecheng's Server\n"),
        (r"""echo "$(printf '/data/x\ty')" """, b"/data/x\ty\n"),
    ],
)
async def test_backslash_in_path_shaped_word(
    ws: Workspace, line: str, expected: bytes
):
    assert await _stdout(ws, line) == expected


@pytest_asyncio.fixture
async def glob_ws() -> AsyncIterator[Workspace]:
    ram = RAMVFS()
    ram._store.files["/a.txt"] = b"hello\n"
    ram._store.files["/b.txt"] = b"world\n"
    ws = Workspace(mounts={"/data/": (ram, MountMode.WRITE)})
    ws.get_session(ws.default_session_id).cwd = "/"
    try:
        yield ws
    finally:
        await ws.close()


@pytest.mark.parametrize(
    "line",
    [
        "chmod 644 '/data/*.txt'",
        'chmod 644 "/data/*.txt"',
        "chmod 644 /data/\\*.txt",
        "p='/data/*.txt'; chmod 644 \"$p\"",
    ],
)
async def test_quoted_glob_operand_is_the_literal_name(
    glob_ws: Workspace, line: str
):
    io = await glob_ws.shell(line)
    assert io.exit_code == 1
    assert await io.materialize_stderr() == (
        b"chmod: cannot access '/data/*.txt': No such file or directory\n"
    )


async def test_quoted_glob_touch_creates_the_literal_name(glob_ws: Workspace):
    io = await glob_ws.shell("touch '/data/*.txt' && ls /data")
    assert io.exit_code == 0
    assert await io.materialize_stdout() == b"*.txt\na.txt\nb.txt\n"


async def test_quoted_glob_rm_removes_only_the_literal_name(
    glob_ws: Workspace,
):
    await glob_ws.shell("touch '/data/*.txt'")
    io = await glob_ws.shell("rm '/data/*.txt' && ls /data")
    assert io.exit_code == 0
    assert await io.materialize_stdout() == b"a.txt\nb.txt\n"


@pytest.mark.parametrize(
    ("line", "expected"),
    [
        ("for f in '/data/*.txt'; do echo \"$f\"; done", b"/data/*.txt\n"),
        ('echo "/data/"*.txt', b"/data/a.txt /data/b.txt\n"),
        ("echo '/data/*'.txt", b"/data/*.txt\n"),
        ("p='/data/*.txt'; echo $p", b"/data/a.txt /data/b.txt\n"),
        ("echo {'/data/*.txt',ok}", b"/data/*.txt ok\n"),
    ],
)
async def test_glob_quoting(glob_ws: Workspace, line: str, expected: bytes):
    assert await _stdout(glob_ws, line) == expected


# ── quoting is per character, not per word ─────────────────
#
# Every expectation below is GNU bash 5.2.37's, pinned in docker
# debian:stable-slim against the same file set.


@pytest_asyncio.fixture
async def metachar_ws() -> AsyncIterator[Workspace]:
    ram = RAMVFS()
    for name in ("*a.txt", "xa.txt", "a.txt", "?b.txt", "[c].txt"):
        ram._store.files["/" + name] = b"x\n"
    ws = Workspace(
        mounts={"/data/": (ram, MountMode.WRITE)},
    )
    ws.get_session(ws.default_session_id).cwd = "/data"
    try:
        yield ws
    finally:
        await ws.close()


@pytest.mark.parametrize(
    "line,out",
    [
        # A quoted star is a literal star in a pattern the `?` still drives.
        ("echo '*'?.txt", b"*a.txt\n"),
        ('echo "*"?.txt', b"*a.txt\n"),
        ("echo \\*?.txt", b"*a.txt\n"),
        # Same metacharacter, one occurrence quoted and one not.
        ("echo '*'*.txt", b"*a.txt\n"),
        ("echo '?'*.txt", b"?b.txt\n"),
        # Quote every metacharacter and the word never globs at all.
        ("echo '*?'.txt", b"*?.txt\n"),
        ("echo a'*'.txt", b"a*.txt\n"),
        # A quoted `[` cannot open a class, and `]` alone is not special.
        ("echo '['c].txt", b"[c].txt\n"),
        # The quotes decide, never the value.
        ("p='*'; echo \"$p\"?.txt", b"*a.txt\n"),
        ("p='*'; echo $p?.txt", b"*a.txt ?b.txt [c].txt a.txt xa.txt\n"),
        # A bracket class the user typed is not an escape: it still globs.
        ("echo [*]?.txt", b"*a.txt\n"),
        ("echo '[*]'?.txt", b"[*]?.txt\n"),
    ],
)
async def test_metacharacters_are_quoted_one_at_a_time(
    metachar_ws: Workspace, line: str, out: bytes
):
    assert await _stdout(metachar_ws, line) == out


async def test_no_match_falls_back_to_the_word_after_quote_removal(
    metachar_ws: Workspace,
):
    io = await metachar_ws.shell("echo '*'?.zzz")
    assert await io.materialize_stdout() == b"*?.zzz\n"
    assert io.exit_code == 0


async def test_partly_quoted_glob_removes_only_what_bash_removes(
    metachar_ws: Workspace,
):
    # Reading the word as a whole would let the quoted star match xa.txt too.
    io = await metachar_ws.shell("rm '/data/*'?.txt")
    assert io.exit_code == 0
    assert await _stdout(metachar_ws, "ls -1 /data") == (
        b"?b.txt\n[c].txt\na.txt\nxa.txt\n"
    )
