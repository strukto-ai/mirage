// ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.
// ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========

import { describe, expect, it, onTestFinished } from 'vitest'
import { RAMVFS } from '../vfs/ram/ram.ts'
import { MountMode } from '../types.ts'
import { stderrStr, stdoutStr } from '../../tests/workspace/fixtures/workspace_fixture.ts'
import { Workspace } from '../workspace/workspace/workspace.ts'

const ENC = new TextEncoder()

function workspace(ram: RAMVFS, cwd: string): Workspace {
  const ws = new Workspace({ '/data': ram }, { mode: MountMode.WRITE })
  ws.getSession(ws.defaultSessionId).cwd = cwd
  onTestFinished(() => ws.close())
  return ws
}

function makeQuotingWs(): Workspace {
  const ram = new RAMVFS()
  ram.store.files.set('/plain.txt', ENC.encode('plain content\n'))
  ram.store.files.set('/my folder/note.txt', ENC.encode('in spaced folder\n'))
  ram.store.files.set('/my folder/My File.txt', ENC.encode('camelcase with space\n'))
  ram.store.files.set("/file's copy.txt", ENC.encode('with apostrophe\n'))
  ram.store.files.set('/数据/中文.txt', ENC.encode('unicode path content\n'))
  ram.store.dirs.add('/my folder')
  ram.store.dirs.add('/数据')
  return workspace(ram, '/data')
}

async function expectOutput(line: string, expected: string): Promise<void> {
  expect(stdoutStr(await makeQuotingWs().shell(line))).toBe(expected)
}

it.each([
  ["cat '/data/my folder/note.txt'", 'in spaced folder\n'],
  ['cat "/data/my folder/note.txt"', 'in spaced folder\n'],
  ['cat /data/my\\ folder/note.txt', 'in spaced folder\n'],
  ['cat "/data/file\'s copy.txt"', 'with apostrophe\n'],
  ["cat '/data/数据/中文.txt'", 'unicode path content\n'],
])('reads a quoted path in %j', expectOutput)

it.each([
  ["ls '/data/my folder/'", 'note.txt'],
  ["find /data -name 'My File.txt'", 'My File.txt'],
  ['ls /data/数据/', '中文.txt'],
])('preserves the file name in %j', async (line, name) => {
  expect(stdoutStr(await makeQuotingWs().shell(line))).toContain(name)
})

it.each(['cat "$DIR/plain.txt"', 'cat "${DIR}/plain.txt"'])(
  'expands the variable in %j',
  async (line) => {
    const ws = makeQuotingWs()
    await ws.shell('export DIR=/data')
    expect(stdoutStr(await ws.shell(line))).toBe('plain content\n')
  },
)

it('keeps a variable in a single-quoted path literal', async () => {
  const ws = makeQuotingWs()
  await ws.shell('export DIR=/data')
  const io = await ws.shell("cat '$DIR/plain.txt'")
  expect(io.exitCode !== 0 || stdoutStr(io) === '').toBe(true)
})

it('uses a command substitution as a path', async () => {
  const ws = makeQuotingWs()
  await ws.shell('echo /data/plain.txt > /data/path.txt')
  expect(stdoutStr(await ws.shell('cat $(cat /data/path.txt)'))).toBe('plain content\n')
})

it('uses a command substitution as a grep pattern', async () => {
  const ws = makeQuotingWs()
  await ws.shell('echo plain > /data/needle.txt')
  expect(stdoutStr(await ws.shell('grep "$(cat /data/needle.txt)" /data/plain.txt'))).toContain(
    'plain content',
  )
})

it.each([
  ['echo "\\$PATH"', '$PATH'],
  ["echo '$PATH'", '$PATH'],
  ['echo \\$PATH', '$PATH'],
  ["echo 'a'\\''b'", "a'b"],
  ['echo foo\\nbar', 'foonbar'],
  ['echo "a""b"', 'ab'],
])('removes quotes and escapes in %j', async (line, expected) => {
  expect(stdoutStr(await makeQuotingWs().shell(line)).trim()).toBe(expected)
})

it('expands a variable inside double quotes', async () => {
  const ws = makeQuotingWs()
  await ws.shell('export X=hello')
  expect(stdoutStr(await ws.shell('echo "$X"')).trim()).toBe('hello')
})

it('matches an escaped double quote in a grep pattern', async () => {
  const ws = makeQuotingWs()
  const ram = ws.mount('/data/').vfs as RAMVFS
  ram.store.files.set('/quote.txt', ENC.encode('she said "hi"\n'))
  expect(stdoutStr(await ws.shell('grep "she said \\"hi\\"" /data/quote.txt'))).toContain('hi')
})

it.each([
  ['echo \\\\', '\\\n'],
  ['echo ""', '\n'],
  ['echo "hello world"', 'hello world\n'],
  ['echo "\'inner\'"', "'inner'\n"],
  ['echo "$NONEXISTENT"', '\n'],
])('prints the quoted argument in %j', expectOutput)

// The parser folds the separating whitespace into the *second*
// node's extent, so each expansion branch has to re-emit it.
it.each([
  ['echo "$(echo a) $(echo b)"', 'a b\n'],
  ['echo "$(echo a) $(echo b) $(echo c)"', 'a b c\n'],
  ['x=a; echo "$x $(echo b)"', 'a b\n'],
  ['x=a; echo "${x} $(echo b)"', 'a b\n'],
  ['y=b; echo "$(echo a) ${y}"', 'a b\n'],
  ['echo "$((1+1)) $(echo b)"', '2 b\n'],
  ['echo "$(echo a) $((1+1))"', 'a 2\n'],
  ['echo "$((1+1)) $((2+2))"', '2 4\n'],
  ['x=a; echo "$x $((1+1))"', 'a 2\n'],
  ['x=a; true; echo "$x $?"', 'a 0\n'],
  ['x=a; set -- p q; echo "$x $#"', 'a 2\n'],
  // a run of whitespace is preserved verbatim, not collapsed
  ['echo "$(echo a)  $(echo b)"', 'a  b\n'],
  ['printf "%s\\n" "$(echo a)\t$(echo b)"', 'a\tb\n'],
  // unquoted words never fold, so word splitting is unchanged
  ['echo $(echo a) $(echo b)', 'a b\n'],
  ['echo $((1+1)) $((2+2))', '2 4\n'],
  // "${a[@]}" word-splits, and the folded gap joins its first word
  ['x=a; arr=(1 2); echo "$x ${arr[@]}"', 'a 1 2\n'],
  ['arr=(1 2); echo "$(echo p) ${arr[@]}"', 'p 1 2\n'],
  ['arr=(1 2); echo "${arr[@]} ${arr[@]}"', '1 2 1 2\n'],
  ['x=a; arr=(); echo "[$x ${arr[@]}]"', '[a ]\n'],
])('preserves whitespace between expansions in %j', expectOutput)

it.each([
  ['echo `echo a` `echo b`', 'a b\n'],
  ['echo "`echo a` `echo b`"', 'a b\n'],
  ['echo `echo a``echo b`', 'ab\n'],
  ['echo "`echo a``echo b`"', 'ab\n'],
  ['echo `echo a` `echo b` `echo c`', 'a b c\n'],
  ['echo "`echo \'q q\'` `echo b`"', 'q q b\n'],
  // backslash parity: `\\` is one escaped backslash, so the
  // backtick after it still closes the region
  ["echo `echo 'a\\\\'`", 'a\\\n'],
  ["echo `echo 'a\\\\'` `echo b`", 'a\\ b\n'],
  ["echo `echo 'a\\\\b'`", 'a\\b\n'],
  ["echo `echo 'a\\`b'`", 'a`b\n'],
  ['echo `echo \\`echo n\\``', 'n\n'],
  // shapes the grammar already handled, kept so the re-lex is
  // proven not to regress them
  ['echo `echo a`', 'a\n'],
  ['echo "`echo a`"', 'a\n'],
  ['echo "x`echo a`y`echo b`z"', 'xaybz\n'],
  ['echo "`echo a` lit `echo b`"', 'a lit b\n'],
  ['echo `echo a` mid `echo b`', 'a mid b\n'],
  ['x=`echo a`; y=`echo b`; echo "$x $y"', 'a b\n'],
])('expands adjacent backticks in %j', expectOutput)

describe('line continuation and unterminated backticks', () => {
  it.each([
    // bash -c keeps a backslash ending the input, as it keeps one
    // ending a backtick's body.
    ['echo a\\', 'a\\\n'],
    ['echo \\', '\\\n'],
    ['echo a\\\\', 'a\\\n'],
    ['echo `echo a\\\\`', 'a\\\n'],
  ])('%j -> %j', async (line, expected) => {
    const io = await makeQuotingWs().shell(line)
    expect(io.exitCode).toBe(0)
    expect(stdoutStr(io)).toBe(expected)
  })

  it.each(['echo `echo a', 'echo "`echo \'`\'`"'])(
    'exits 2 on the unterminated backtick in %j',
    async (line) => {
      expect((await makeQuotingWs().shell(line)).exitCode).toBe(2)
    },
  )
})

describe('ANSI-C quoting $\'...\' and locale quoting $"..."', () => {
  // Expectations pinned against bash 5.2 (docker, C.UTF-8); direct port
  // of the matching block in tests/shell/test_quoting_coverage.py.
  it.each([
    ["echo $'a\\nb'", 'a\nb\n'],
    ["echo x$'\\ty'z", 'x\tyz\n'],
    ["echo $'\\x41\\101\\u42\\U00000043'", 'AABC\n'],
    ["echo $'a\\qb'", 'a\\qb\n'],
    ["echo $'\\x'", '\\x\n'],
    ["echo $'it\\'s'", "it's\n"],
    ["echo $'' y", ' y\n'],
    // NUL truncates the segment alone, not the rest of the word
    ["printf '[%s]' x$'a\\0b'y", '[xay]'],
    // braces inside the quotes are literal, outside still expand
    ["echo $'{a,b}'", '{a,b}\n'],
    ["echo $'a'{1,2}", 'a1 a2\n'],
    // no expansion of any kind happens inside
    ["V=w; echo $'$V $(echo x)'", '$V $(echo x)\n'],
    // assignments and quoted re-reads round-trip
    ['V=$\'x\\ty\'; echo "$V"', 'x\ty\n'],
    // inside double quotes the form is inert text
    ['echo "$\'a\\nb\'"', "$'a\\nb'\n"],
    // $"..." is plain double-quote semantics (identity translation)
    ['echo $"hello world"', 'hello world\n'],
    ['echo a$"b c"d', 'ab cd\n'],
    ['echo "a"$"c"', 'ac\n'],
    ['V=$"tv"; echo "$V"', 'tv\n'],
    // a bare trailing dollar is still literal text
    ['echo a$', 'a$\n'],
    ['for i in $\'x y\'; do echo "<$i>"; done', '<x y>\n'],
    ["grep -c $'\\t' <<< $'a\\tb'", '1\n'],
    ["x=a; [[ $x == $'a' ]] && echo eq", 'eq\n'],
    ["echo $'\\xe4\\xb8\\xad'", '中\n'],
  ])('expands %j', expectOutput)

  it('names a redirect target through the decoded text', async () => {
    const ws = makeQuotingWs()
    await ws.shell("echo hi > $'f 1.txt'")
    expect(stdoutStr(await ws.shell("cat '/data/f 1.txt'"))).toBe('hi\n')
  })
})

describe('quoted case patterns (pinned against bash 5.2 in docker)', () => {
  it.each([
    ["case a in 'a') echo hit;; *) echo miss;; esac", 'hit\n'],
    ['case a in "a") echo hit;; *) echo miss;; esac', 'hit\n'],
    ["case a in $'a') echo hit;; *) echo miss;; esac", 'hit\n'],
    ['case a in $"a") echo hit;; *) echo miss;; esac', 'hit\n'],
    // A quoted glob is literal; an unquoted one stays live.
    ["case '*' in '*') echo hit;; *) echo other;; esac", 'hit\n'],
    ["case x in '*') echo lit;; *) echo glob;; esac", 'glob\n'],
    // Expansion results are live patterns unless double-quoted.
    ['x=\'*\'; case y in "$x") echo lit;; *) echo miss;; esac', 'miss\n'],
    ["x='*'; case '*' in \"$x\") echo hit;; *) echo miss;; esac", 'hit\n'],
    ["x='*'; case y in $x) echo glob;; *) echo miss;; esac", 'glob\n'],
    // Patterns are never word-split.
    ["p='a b'; case 'a b' in $p) echo hit;; *) echo miss;; esac", 'hit\n'],
    // Concatenations mix literal and live segments.
    ["case ab in 'a'*) echo hit;; *) echo miss;; esac", 'hit\n'],
    ["case Xb in 'a'*) echo hit;; *) echo miss;; esac", 'miss\n'],
    ['case ab in a"b") echo hit;; *) echo miss;; esac', 'hit\n'],
    // Backslash escapes the next character in an unquoted pattern.
    ["case 'a*b' in a\\*b) echo hit;; *) echo miss;; esac", 'hit\n'],
    ['case aXb in a\\*b) echo hit;; *) echo miss;; esac', 'miss\n'],
    ['case x in \\?) echo hit;; *) echo miss;; esac', 'miss\n'],
    // Escaped-quote coverage: literal class text and quoted alternation.
    ["case '[^a]' in '[^a]') echo hit;; *) echo miss;; esac", 'hit\n'],
    ['case b in [^a]) echo hit;; *) echo miss;; esac', 'hit\n'],
    ["case b in a|'b') echo hit;; *) echo miss;; esac", 'hit\n'],
    ["case '' in '') echo hit;; *) echo miss;; esac", 'hit\n'],
    ["case \"$(printf 'a\\tb')\" in $'a\\tb') echo hit;; esac", 'hit\n'],
  ])('matches %j', expectOutput)
})

describe('quoted declaration operands (pinned against bash 5.2)', () => {
  it.each([
    ["export 'FOO=bar'; echo [$FOO]", '[bar]\n'],
    ['x=v; export "FOO=$x"; echo [$FOO]', '[v]\n'],
    ["export 'A=1' B=2; echo [$A][$B]", '[1][2]\n'],
    ["export $'T=a\\tb'; printf '[%s]\\n' \"$T\"", '[a\tb]\n'],
    ["export 'NOEQ'; echo ok$?", 'ok0\n'],
    ["declare 'x=y z'; echo [$x]", '[y z]\n'],
    // Quoting keeps a compound-looking value scalar, exactly like bash.
    ["declare 'x=(1 2)'; echo [$x] [${x[1]-unset}]", '[(1 2)] [unset]\n'],
    ["f() { local 'l=v'; echo in:[$l]; }; f; echo out:[$l]", 'in:[v]\nout:[]\n'],
    ["readonly 'R=v'; echo [$R]", '[v]\n'],
  ])('assigns %j', expectOutput)
})

describe('quoted parameter-expansion and [[ ]] patterns (pinned against bash 5.2 in docker)', () => {
  it.each([
    // Quoted parameter-expansion patterns match literally.
    ['v="a*b"; echo "${v#"a*"}"', 'b\n'],
    ['v=aXb; echo "${v#"a*"}"', 'aXb\n'],
    ['v=aXb; echo "${v#\'a*\'}"', 'aXb\n'],
    ['v="a*b"; echo "${v/"*"/y}"', 'ayb\n'],
    ['v="a*b"; echo "${v%"*b"}"', 'a\n'],
    ['v=aXbXc; echo "${v//"X"/-}"', 'a-b-c\n'],
    // Unquoted globs stay live; a backslash binds the next char.
    ['v=aXb; echo ${v#a*}', 'Xb\n'],
    ['v="a*b"; echo ${v#a\\*}', 'b\n'],
    ['v=aXb; echo ${v#a\\*}', 'aXb\n'],
    // Expansion values are live unquoted, literal double-quoted.
    ['p=\'a*\'; v=\'a*b\'; echo "${v#"$p"}"', 'b\n'],
    ["p='a*'; v='a*b'; echo ${v#$p}", '*b\n'],
    ["v=$'a\\tb'; echo \"${v#$'a\\t'}\"", 'b\n'],
    // Mixed operands stay one opaque token; quoting inside them
    // still binds (single, double, ANSI-C, quoted refs).
    ['v=ab; echo "[${v#a\'b\'}]"', '[]\n'],
    ['v="xa*b"; echo "[${v#x"a*"}]"', '[b]\n'],
    ['v=xaXb; echo "[${v#x"a*"}]"', '[xaXb]\n'],
    ['v=xy; echo "[${v#$\'x\'y}]"', '[]\n'],
    ['p=\'a*\'; v=\'xa*b\'; echo "[${v#x"$p"}]"', '[b]\n'],
    ['p=\'a*\'; v=xaXb; echo "[${v#x$p}]"', '[Xb]\n'],
    // [[ == ]] renders its right side through the same expander.
    ['x=abc; [[ $x == "a*"* ]] && echo hit || echo miss', 'miss\n'],
    ['x=\'a*c\'; [[ $x == "a*"* ]] && echo hit || echo miss', 'hit\n'],
    ['x=aXb; [[ $x == "a"*"b" ]] && echo hit || echo miss', 'hit\n'],
    ['x=ab; [[ $x == "a*" ]] && echo hit || echo miss', 'miss\n'],
    ['x=ab; [[ $x == a* ]] && echo hit || echo miss', 'hit\n'],
    ['x=ab; [[ $x != "a*" ]] && echo hit || echo miss', 'hit\n'],
    ["x=$'a\\tb'; [[ $x == $'a\\tb' ]] && echo hit || echo miss", 'hit\n'],
    ['[[ abc < abd ]] && echo hit || echo miss', 'hit\n'],
  ])('matches %j', expectOutput)
})

describe('multi-line double-quoted strings (pinned against bash 5.2 in docker)', () => {
  it.each([
    ['echo "a\nb"', 'a\nb\n'],
    ['echo "a\n\nb"', 'a\n\nb\n'],
    ['echo "\na"', '\na\n'],
    ['echo "a\n"', 'a\n\n'],
    ['x=1; echo "p$x\n\nq"', 'p1\n\nq\n'],
    ['case "a\nb" in "a\nb") echo hit;; *) echo miss;; esac', 'hit\n'],
  ])('keeps the newlines of %j', expectOutput)
})

describe('a bare $ is a literal word', () => {
  it.each([
    ['echo $', '$\n'],
    ['echo a$ b', 'a$ b\n'],
    ['echo $ x', '$ x\n'],
    // Adjacency decides: $"..." is a translated string, $ "..." is two words.
    ['echo $"x"', 'x\n'],
    ['echo $ "x"', '$ x\n'],
  ])('prints %j', expectOutput)
})

describe('a quoted "$@" splices into the word around it', () => {
  it.each([
    // The prefix joins the first parameter and the suffix joins the
    // last; the ones between stand alone. Pinned on bash 5.2.37 in
    // debian:stable-slim, NOT on macOS bash 3.2, which diverges on the
    // slice below.
    ['set -- a b; printf "[%s]\\n" "pre $@ post"', '[pre a]\n[b post]\n'],
    ['set -- a b; printf "[%s]\\n" "pre $@"', '[pre a]\n[b]\n'],
    ['set -- a b; printf "[%s]\\n" "$@ post"', '[a]\n[b post]\n'],
    // One parameter merges both literals into a single word.
    ['set -- a; printf "[%s]\\n" "pre $@ post"', '[pre a post]\n'],
    // No parameters leaves the literals as one word...
    ['set --; printf "[%s]\\n" "pre $@ post"', '[pre  post]\n'],
    // ...but an empty splat alone is no word at all.
    ['set --; printf "[%s]\\n" x "$@" y', '[x]\n[y]\n'],
    ['arr=(); printf "[%s]\\n" x "${arr[@]}" y', '[x]\n[y]\n'],
    // A parameter's own spaces survive; only the splat splits.
    ['set -- "x y" b; printf "[%s]\\n" "pre $@ post"', '[pre x y]\n[b post]\n'],
    // The braced spelling splits identically; "$*" joins instead.
    ['set -- a b; printf "[%s]\\n" "pre ${@} post"', '[pre a]\n[b post]\n'],
    ['set -- a b; printf "[%s]\\n" "pre ${*} post"', '[pre a b post]\n'],
    // A slice numbers the parameters from 1, so index 0 is $0.
    ['set -- a b c d; printf "[%s]\\n" "${@:2}"', '[b]\n[c]\n[d]\n'],
    ['set -- a b c d; printf "[%s]\\n" "${@:0}"', '[mirage]\n[a]\n[b]\n[c]\n[d]\n'],
    // Every other op applies per element.
    ['set -- ax bx; printf "[%s]\\n" "${@/x/y}"', '[ay]\n[by]\n'],
  ])('prints %j', expectOutput)
})

describe('an empty splat element is still a word', () => {
  it.each([
    // One EMPTY element is still an element, so the word survives and is
    // empty. Zero elements is what drops the word, and the two render the
    // same text, so only the count can tell them apart.
    ['set -- ""; printf "[%s]\\n" A "$@" B', '[A]\n[]\n[B]\n'],
    ['set -- ""; printf "[%s]\\n" A "${@}" B', '[A]\n[]\n[B]\n'],
    ['arr=(""); printf "[%s]\\n" A "${arr[@]}" B', '[A]\n[]\n[B]\n'],
    ['set -- "" ""; printf "[%s]\\n" A "$@" B', '[A]\n[]\n[]\n[B]\n'],
    ['set -- ""; printf "[%s]\\n" A "$@$@" B', '[A]\n[]\n[B]\n'],
    // An expansion that renders empty does NOT rescue the word: with no
    // parameters, "$u$@" is nothing at all, either way round.
    ['set --; printf "[%s]\\n" A "$u$@" B', '[A]\n[B]\n'],
    ['set --; printf "[%s]\\n" A "$@$u" B', '[A]\n[B]\n'],
    ['arr=(); printf "[%s]\\n" A "$u${arr[@]}" B', '[A]\n[B]\n'],
    // A literal does rescue it, even one space.
    ['set --; printf "[%s]\\n" A "$@ $@" B', '[A]\n[ ]\n[B]\n'],
  ])('prints %j', expectOutput)
})

// ── quoted globs stay literal ──────────────────────────────

function makeGlobbableWs(): Workspace {
  const ram = new RAMVFS()
  ram.store.files.set('/a.txt', ENC.encode('hello\n'))
  ram.store.files.set('/b.txt', ENC.encode('world\n'))
  return workspace(ram, '/')
}

describe('quoted globs stay literal', () => {
  it.each([
    ["chmod 644 '/data/*.txt'"],
    ['chmod 644 "/data/*.txt"'],
    ['chmod 644 /data/\\*.txt'],
    ['p=\'/data/*.txt\'; chmod 644 "$p"'],
  ])('%s addresses the literal name', async (line) => {
    const ws = makeGlobbableWs()
    const io = await ws.shell(line)
    expect(io.exitCode).toBe(1)
    expect(stderrStr(io)).toBe("chmod: cannot access '/data/*.txt': No such file or directory\n")
  })

  it('touch creates the literal name', async () => {
    const ws = makeGlobbableWs()
    const io = await ws.shell("touch '/data/*.txt' && ls /data")
    expect(io.exitCode).toBe(0)
    expect(stdoutStr(io)).toBe('*.txt\na.txt\nb.txt\n')
  })

  it('rm removes only the literal name', async () => {
    const ws = makeGlobbableWs()
    await ws.shell("touch '/data/*.txt'")
    const io = await ws.shell("rm '/data/*.txt' && ls /data")
    expect(io.exitCode).toBe(0)
    expect(stdoutStr(io)).toBe('a.txt\nb.txt\n')
  })

  it.each([
    ['for f in \'/data/*.txt\'; do echo "$f"; done', '/data/*.txt\n'],
    ['echo "/data/"*.txt', '/data/a.txt /data/b.txt\n'],
    ["echo '/data/*'.txt", '/data/*.txt\n'],
    ["p='/data/*.txt'; echo $p", '/data/a.txt /data/b.txt\n'],
    ["echo {'/data/*.txt',ok}", '/data/*.txt ok\n'],
  ])('expands only unquoted glob characters in %j', async (line, expected) => {
    expect(stdoutStr(await makeGlobbableWs().shell(line))).toBe(expected)
  })
})

// ── quoting is per character, not per word ─────────────────
//
// Every expectation below is GNU bash 5.2.37's, pinned in docker
// debian:stable-slim against the same file set.

function makeMetacharWs(): Workspace {
  const ram = new RAMVFS()
  for (const name of ['*a.txt', 'xa.txt', 'a.txt', '?b.txt', '[c].txt']) {
    ram.store.files.set(`/${name}`, ENC.encode('x\n'))
  }
  return workspace(ram, '/data')
}

describe('metacharacters are quoted one at a time', () => {
  it.each([
    // A quoted star is a literal star in a pattern the `?` still drives.
    ["echo '*'?.txt", '*a.txt\n'],
    ['echo "*"?.txt', '*a.txt\n'],
    ['echo \\*?.txt', '*a.txt\n'],
    // Same metacharacter, one occurrence quoted and one not.
    ["echo '*'*.txt", '*a.txt\n'],
    ["echo '?'*.txt", '?b.txt\n'],
    // Quote every metacharacter and the word never globs at all.
    ["echo '*?'.txt", '*?.txt\n'],
    ["echo a'*'.txt", 'a*.txt\n'],
    // A quoted `[` cannot open a class, and `]` alone is not special.
    ["echo '['c].txt", '[c].txt\n'],
    // The quotes decide, never the value.
    ['p=\'*\'; echo "$p"?.txt', '*a.txt\n'],
    ["p='*'; echo $p?.txt", '*a.txt ?b.txt [c].txt a.txt xa.txt\n'],
    // A bracket class the user typed is not an escape: it still globs.
    ['echo [*]?.txt', '*a.txt\n'],
    ["echo '[*]'?.txt", '[*]?.txt\n'],
  ])('%s', async (line, out) => {
    const ws = makeMetacharWs()
    expect(stdoutStr(await ws.shell(line))).toBe(out)
  })

  it('falls back to the word after quote removal when nothing matches', async () => {
    const ws = makeMetacharWs()
    const io = await ws.shell("echo '*'?.zzz")
    expect(stdoutStr(io)).toBe('*?.zzz\n')
    expect(io.exitCode).toBe(0)
  })

  it('removes only what bash removes', async () => {
    // The regression this pins: reading the word as a whole would let the
    // quoted `*` match too, and rm would take xa.txt with it.
    const ws = makeMetacharWs()
    const io = await ws.shell("rm '/data/*'?.txt")
    expect(io.exitCode).toBe(0)
    expect(stdoutStr(await ws.shell('ls -1 /data'))).toBe('?b.txt\n[c].txt\na.txt\nxa.txt\n')
  })
})
