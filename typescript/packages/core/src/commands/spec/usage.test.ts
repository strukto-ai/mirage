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

import { describe, expect, it } from 'vitest'
import {
  ambiguousOptionError,
  clapBuiltin,
  clapConflict,
  clapInvalidValue,
  clapMissingValue,
  clapShown,
  clapUnknownOption,
  jaro,
  extraOperandError,
  missingOperandError,
  invalidFloatError,
  invalidIntError,
  wordRefusalError,
  wordRefusalLine,
  validWordsBlock,
  invalidArgumentError,
  missingRequiredError,
  missingValueError,
  oldOptionError,
  unexpectedValueError,
  unknownOptionError,
  rgUnknownFlag,
  similarRgFlags,
  readFailExitCode,
  readFailExitCodeFromLine,
  usageExitCode,
} from './usage.ts'
import { specOf } from './builtins.ts'
import { helpPage } from './standard.ts'
import { matchWord } from './word_choice.ts'

const td = new TextDecoder()

describe('usageExitCode', () => {
  it('matches GNU per-tool codes', () => {
    expect(usageExitCode('cat')).toBe(1)
    expect(usageExitCode('grep')).toBe(2)
    expect(usageExitCode('ls')).toBe(2)
    expect(usageExitCode('sort')).toBe(2)
    expect(usageExitCode('tar')).toBe(64)
  })
})

describe('unknownOptionError', () => {
  it('long options report the full token', () => {
    const [msg, code] = unknownOptionError('cat', '--bogus=x')
    expect(td.decode(msg)).toBe(
      "cat: unrecognized option '--bogus=x'\nTry 'cat --help' for more information.\n",
    )
    expect(code).toBe(1)
  })

  // Twin of test_sed_follows_a_refusal_with_its_usage_page.
  it('sed follows a refusal with its usage page', () => {
    const [msg, code] = unknownOptionError('sed', '--bogus')
    const page = helpPage('sed', specOf('sed'))
    expect(td.decode(msg)).toBe(
      "sed: unrecognized option '--bogus'\n" + page.slice(page.indexOf('Usage: ')),
    )
    expect(code).toBe(1)
    const [custom] = unknownOptionError('sed', '--bogus', false)
    expect(td.decode(custom)).toMatch(/\nTry 'sed --help' for more information\.\n$/)
  })

  it('short options report the char', () => {
    const [msg, code] = unknownOptionError('grep', 'Y')
    expect(td.decode(msg)).toBe(
      "grep: invalid option -- 'Y'\nUsage: grep [OPTION]... PATTERNS [FILE]...\nTry 'grep --help' for more information.\n",
    )
    expect(code).toBe(2)
  })

  it('find uses predicate wording', () => {
    const [msg, code] = unknownOptionError('find', '--bogus')
    expect(td.decode(msg)).toBe("find: unknown predicate `--bogus'\n")
    expect(code).toBe(1)
  })

  // Twin of test_zgrep_refuses_a_grep_option_it_does_not_support.
  it.each([
    ['r', '-r'],
    ['R', '-R'],
    ['d', '-d'],
    ['--recursive', '--recursive'],
    ['--rec', '--rec'],
    ['--di', '--di'],
    ['--directories=recurse', '--directories=recurse'],
    ['--inc', '--inc'],
    ['--exc', '--exc'],
    ['--exclude-dir=x', '--exclude-dir=x'],
    ['z', '-z'],
    ['Z', '-Z'],
    ['--nu', '--nu'],
    ['--null-data=x', '--null-data=x'],
  ])('zgrep refuses %s, a grep option it does not support', (token, shown) => {
    const [msg, code] = unknownOptionError('zgrep', token)
    expect([td.decode(msg), code]).toEqual([`zgrep: ${shown}: option not supported\n`, 2])
  })

  // Twin of test_zgrep_leaves_any_other_option_to_the_usual_refusal.
  it.each(['--re', '--d', '--in', '--ex', 'Y'])('zgrep leaves %s to the usual refusal', (token) => {
    const [msg, code] = unknownOptionError('zgrep', token)
    expect(td.decode(msg)).not.toContain('not supported')
    expect(code).toBe(2)
  })
})

describe('missingValueError', () => {
  it('short and long shapes', () => {
    const [shortMsg, shortCode] = missingValueError('grep', 'm')
    expect(td.decode(shortMsg)).toContain("grep: option requires an argument -- 'm'\n")
    expect(shortCode).toBe(2)
    const [longMsg, longCode] = missingValueError('du', '--max-depth')
    expect(td.decode(longMsg)).toContain("du: option '--max-depth' requires an argument\n")
    expect(longCode).toBe(1)
  })
})

describe('extraOperandError', () => {
  it('uses GNU wording and per-command exit codes', () => {
    const err = extraOperandError('uniq', 'c.txt')
    expect(err.message).toBe("uniq: extra operand 'c.txt'\nTry 'uniq --help' for more information.")
    expect(err.exitCode).toBe(1)
  })

  it('prefixes the hint for diff and exits 2', () => {
    const err = extraOperandError('diff', 'c.txt')
    expect(err.message).toBe(
      "diff: extra operand 'c.txt'\ndiff: Try 'diff --help' for more information.",
    )
    expect(err.exitCode).toBe(2)
  })

  it('says too many templates for mktemp', () => {
    const err = extraOperandError('mktemp', 't2')
    expect(err.message.startsWith('mktemp: too many templates\n')).toBe(true)
    expect(err.exitCode).toBe(1)
  })
})

describe('invalidArgumentError', () => {
  it('matches the GNU word-choice refusal shape and tee exit 1', () => {
    const [msg, code] = invalidArgumentError('tee', '--output-error', 'bogus', [
      'warn',
      'warn-nopipe',
      'exit',
      'exit-nopipe',
    ])
    expect(new TextDecoder().decode(msg)).toBe(
      "tee: invalid argument 'bogus' for '--output-error'\n" +
        'Valid arguments are:\n' +
        "  - 'warn'\n  - 'warn-nopipe'\n  - 'exit'\n  - 'exit-nopipe'\n" +
        "Try 'tee --help' for more information.\n",
    )
    expect(code).toBe(1)
  })

  // Measured on GNU coreutils 9.4 under `LC_ALL=C LANG=C TZ=UTC` with a raw
  // `bytes` argv (ground truth QS.1 and QS.3a). Mirrors test_usage.py.
  it('escapes the word through gnulib quote()', () => {
    const [msg, code] = invalidArgumentError('tee', '--output-error', 'xé', ['warn'])
    expect(new TextDecoder().decode(msg)).toBe(
      "tee: invalid argument 'x\\303\\251' for '--output-error'\n" +
        "Valid arguments are:\n  - 'warn'\n" +
        "Try 'tee --help' for more information.\n",
    )
    expect(code).toBe(1)
  })

  // GNU matches a word on a prefix and `''` is a prefix of every
  // candidate, so the empty word comes back AMBIGUOUS -- through the
  // ordinary rule, not a special case: it matches all four candidates, which
  // are four different values. Measured the same way at `tail --follow=`,
  // `sort --check=`, `wc --total=`, `uniq --all-repeated=`, `uniq --group=`,
  // `ls --format=`, `ls -l --time-style=` and `cp --update=`.
  it('words an empty value as ambiguous, not invalid', () => {
    const choices = ['warn', 'warn-nopipe', 'exit', 'exit-nopipe']
    const refusal = matchWord('', choices)
    expect(refusal).toEqual({ matched: false, kind: 'ambiguous' })
    const kind = refusal.matched ? 'invalid' : refusal.kind
    const [msg, code] = invalidArgumentError('tee', '--output-error', '', choices, undefined, kind)
    expect(new TextDecoder().decode(msg).split('\n')[0]).toBe(
      "tee: ambiguous argument '' for '--output-error'",
    )
    expect(code).toBe(1)
  })

  // Measured on coreutils 9.4 by stripping the first line from each pair of
  // refusals: `ls --quoting-style=l` vs `=zzz`, `ls -l --time=c` vs `=zzz`,
  // `ls --color=a` vs `=zzz`, `wc --total=a` vs `=zzz` and
  // `ls -l --time-style=l` vs `=zzz` all agree byte for byte below line 1.
  it('differs from the ambiguous refusal only in the first line', () => {
    const choices = [
      ['atime', 'access', 'use'],
      ['ctime', 'status'],
    ]
    const [amb, ambCode] = invalidArgumentError(
      'du',
      '--time',
      'a',
      choices,
      undefined,
      'ambiguous',
    )
    const [inv, invCode] = invalidArgumentError('du', '--time', 'zzz', choices)
    const ambText = new TextDecoder().decode(amb)
    const invText = new TextDecoder().decode(inv)
    expect(ambText.split('\n')[0]).toBe("du: ambiguous argument 'a' for '--time'")
    expect(invText.split('\n')[0]).toBe("du: invalid argument 'zzz' for '--time'")
    expect(ambText.slice(ambText.indexOf('\n'))).toBe(invText.slice(invText.indexOf('\n')))
    expect(ambCode).toBe(1)
    expect(invCode).toBe(1)
  })
})

describe('wordRefusalLine and validWordsBlock', () => {
  // The wording is the caller's match result, not a re-derivation: there is
  // no empty-string branch, because a slot whose candidates all mean one
  // value ACCEPTS the empty word and only the caller holding the candidates
  // can tell.
  it('words the kind the caller matched', () => {
    expect(wordRefusalLine('ls', 'time style', 'x')).toBe(
      "ls: invalid argument 'x' for 'time style'",
    )
    expect(wordRefusalLine('ls', 'time style', 'x', 'ambiguous')).toBe(
      "ls: ambiguous argument 'x' for 'time style'",
    )
    expect(wordRefusalLine('ls', 'time style', '', 'ambiguous')).toBe(
      "ls: ambiguous argument '' for 'time style'",
    )
  })

  // GNU `sort --check=x` prints `  - 'quiet', 'silent'` on ONE line:
  // GNU starts a new row only when the VALUE changes.
  it('joins aliases of one value on one row', () => {
    expect(validWordsBlock([['quiet', 'silent'], ['diagnose-first']])).toBe(
      "Valid arguments are:\n  - 'quiet', 'silent'\n  - 'diagnose-first'",
    )
  })
})

describe('wordRefusalError', () => {
  it('words the ambiguous kind over the same block', () => {
    const err = wordRefusalError(
      'sort',
      '--check',
      '',
      [['quiet', 'silent'], ['diagnose-first']],
      1,
      'ambiguous',
    )
    expect(err.message).toBe(
      "sort: ambiguous argument '' for '--check'\n" +
        "Valid arguments are:\n  - 'quiet', 'silent'\n  - 'diagnose-first'\n" +
        "Try 'sort --help' for more information.",
    )
    expect(err.exitCode).toBe(1)
  })

  it('carries the block and the code it was given', () => {
    const err = wordRefusalError(
      'sort',
      '--check',
      'x',
      [['quiet', 'silent'], ['diagnose-first']],
      1,
    )
    expect(err.message).toBe(
      "sort: invalid argument 'x' for '--check'\n" +
        "Valid arguments are:\n  - 'quiet', 'silent'\n  - 'diagnose-first'\n" +
        "Try 'sort --help' for more information.",
    )
    // sort's other usage errors are 2; GNU exits 1 on a refused word.
    expect(err.exitCode).toBe(1)
    expect(usageExitCode('sort')).toBe(2)
  })
})

describe('missingRequiredError', () => {
  it('names the canonical spelling', () => {
    const [msg, code] = missingRequiredError('mycmd', '--out')
    expect(new TextDecoder().decode(msg)).toBe(
      "mycmd: option '--out' is required\nTry 'mycmd --help' for more information.\n",
    )
    expect(code).toBe(1)
  })
})

describe('ambiguousOptionError', () => {
  it('matches the GNU shape', () => {
    const [msg, code] = ambiguousOptionError('grep', '--c', ['--context', '--color', '--count'])
    expect(new TextDecoder().decode(msg)).toBe(
      "grep: option '--c' is ambiguous; possibilities: '--context' '--color' '--count'\n" +
        'Usage: grep [OPTION]... PATTERNS [FILE]...\n' +
        "Try 'grep --help' for more information.\n",
    )
    expect(code).toBe(2)
  })
})

describe('invalidIntError', () => {
  it('mirrors argparse wording', () => {
    const [msg, code] = invalidIntError('mycli', '--port', 'abc')
    expect(new TextDecoder().decode(msg)).toBe(
      "mycli: invalid int value: 'abc' for '--port'\n" +
        "Try 'mycli --help' for more information.\n",
    )
    expect(code).toBe(1)
  })
})

describe('invalidFloatError', () => {
  it('mirrors argparse wording', () => {
    const [msg, code] = invalidFloatError('mycli', '--ratio', '5x')
    expect(new TextDecoder().decode(msg)).toBe(
      "mycli: invalid float value: '5x' for '--ratio'\n" +
        "Try 'mycli --help' for more information.\n",
    )
    expect(code).toBe(1)
  })
})

describe('oldOptionError', () => {
  it("matches GNU tar's wording", () => {
    const [msg, code] = oldOptionError('tar', 'f')
    expect(td.decode(msg)).toBe(
      "tar: Old option 'f' requires an argument.\n" + "Try 'tar --help' for more information.\n",
    )
    // tar's own fatal error, not argp's 64.
    expect(code).toBe(2)
  })
})

describe('readFailExitCode', () => {
  const fsErr = (code: string, msg = '/x'): Error => Object.assign(new Error(msg), { code })

  it('reads the code off the command, not the errno', () => {
    expect(readFailExitCode('cat', fsErr('ENOENT'))).toBe(1)
    expect(readFailExitCode('sort', fsErr('ENOENT'))).toBe(2)
    expect(readFailExitCode('sort', fsErr('EISDIR'))).toBe(2)
    expect(readFailExitCode('unzip', fsErr('ENOENT'))).toBe(9)
    // A read the mount refuses to render whole (EFBIG) is a failed read too.
    expect(readFailExitCode('rg', fsErr('EFBIG'))).toBe(2)
    expect(readFailExitCode('cat', fsErr('EFBIG'))).toBe(1)
    // A lost conditional write is a write failure, never sort's read 2.
    expect(readFailExitCode('sort', fsErr('STALE_WRITE'))).toBe(1)
  })

  it('splits by errno for the commands that do', () => {
    // sed opens the directory and fails on the read (4) where a missing
    // file fails at open (2); the gzip family calls a directory a warning
    // (2) and a missing file an error (1). zgrep opens its operands itself,
    // so a failed read that reaches here is grep's trouble, 2 either way.
    expect(readFailExitCode('sed', fsErr('EISDIR'))).toBe(4)
    expect(readFailExitCode('sed', fsErr('ENOENT'))).toBe(2)
    expect(readFailExitCode('zcat', fsErr('EISDIR'))).toBe(2)
    expect(readFailExitCode('zcat', fsErr('ENOENT'))).toBe(1)
    expect(readFailExitCode('zgrep', fsErr('EISDIR'))).toBe(2)
    expect(readFailExitCode('zgrep', fsErr('ENOENT'))).toBe(2)
  })

  it('ignores anything that is not a failed read', () => {
    // The executor's chokepoints catch every error a command can throw,
    // so a table keyed by command has to be gated on the narrow errno
    // set. A bad script is not a filesystem error at all, and EACCES is
    // as often a write refusal as a read one: `sed -i` on a backend with
    // no write op is refused with EACCES and must stay 1, which is what
    // integ's lancedb_sed_i_readonly and notion_sed_i_readonly pin.
    expect(readFailExitCode('sed', fsErr('EACCES', '-i not supported'))).toBe(1)
    expect(readFailExitCode('sed', new Error('bad script'))).toBe(1)
    expect(readFailExitCode('sort', fsErr('EACCES'))).toBe(1)
    expect(readFailExitCode('sort', new Error('transport'))).toBe(1)
  })
})

describe('readFailExitCodeFromLine', () => {
  it('reads the terminal errno, not one spelled inside the path', () => {
    // The cross-mount stream path only has the rendered line, and the
    // errno is its LAST field. A path is free to spell a strerror itself,
    // and scanning the whole line read this directory as ENOENT.
    const line = 'sed: /ram/No such file or directory: Is a directory\n'
    expect(readFailExitCodeFromLine('sed', line)).toBe(4)
    expect(readFailExitCodeFromLine('cat', line)).toBe(1)
    expect(
      readFailExitCodeFromLine('sed', 'sed: /ram/Is a directory: No such file or directory\n'),
    ).toBe(2)
  })

  it('takes the most severe of a multi-line blob', () => {
    // One fetch renders several lines when the operand was a glob the
    // owning mount expanded, and sed's rule is the most severe.
    const blob = 'sed: /ram/nope: No such file or directory\nsed: /ram/dir: Is a directory\n'
    expect(readFailExitCodeFromLine('sed', blob)).toBe(4)
    expect(readFailExitCodeFromLine('sort', blob)).toBe(2)
  })

  it('keeps the catch-all for anything that is not a failed read', () => {
    expect(readFailExitCodeFromLine('sed', 'sed: -e expression #1: unknown\n')).toBe(1)
    expect(readFailExitCodeFromLine('sed', '')).toBe(1)
    expect(readFailExitCodeFromLine('sed', 'sed: /ram/Is a directory\n')).toBe(1)
  })
})

describe('curl wording', () => {
  const dec = new TextDecoder()
  const hint = "curl: try 'curl --help' or 'curl --manual' for more information\n"

  it('exits 2 on a usage error', () => {
    expect(usageExitCode('curl')).toBe(2)
  })

  it('reports an unknown option in curl words, a cluster letter dashed', () => {
    // Pinned on curl 8.14.1 (debian:stable-slim).
    const [long, code] = unknownOptionError('curl', '--bogus')
    expect(dec.decode(long)).toBe(`curl: option --bogus: is unknown\n${hint}`)
    expect(code).toBe(2)
    const [short] = unknownOptionError('curl', 'Y')
    expect(dec.decode(short)).toBe(`curl: option -Y: is unknown\n${hint}`)
  })

  it('reports a missing parameter in curl words', () => {
    const [short, code] = missingValueError('curl', 'm')
    expect(dec.decode(short)).toBe(`curl: option -m: requires parameter\n${hint}`)
    expect(code).toBe(2)
    const [long] = missingValueError('curl', '--max-time')
    expect(dec.decode(long)).toBe(`curl: option --max-time: requires parameter\n${hint}`)
  })

  it('reports a bad number in curl words', () => {
    const [line, code] = invalidFloatError('curl', '--max-time', 'abc')
    expect(dec.decode(line)).toBe(
      `curl: option --max-time: expected a proper numerical parameter\n${hint}`,
    )
    expect(code).toBe(2)
  })
})

// GNU getopt_long refuses a value on a BOOLEAN long option with its own
// message, which is not the unrecognized-option one: it names the option and
// drops the value, where the unrecognized message quotes the whole token.
// Measured on GNU grep 3.11 and coreutils 9.4 (new ground-truth section W):
// `grep --byte-offset=2`, `nl --help=2`, `cut --complement=2`, `sed --debug=2`.
// The per-tool usage block GNU prints between the message and the hint is
// omitted here, as it is for every other refusal in this module.
describe('unexpectedValueError', () => {
  it('names the option without the value', () => {
    const [msg, code] = unexpectedValueError('grep', '--byte-offset=2')
    expect(new TextDecoder().decode(msg)).toBe(
      "grep: option '--byte-offset' doesn't allow an argument\n" +
        'Usage: grep [OPTION]... PATTERNS [FILE]...\n' +
        "Try 'grep --help' for more information.\n",
    )
    expect(code).toBe(2)
  })

  // coreutils exit 1 where grep and sort exit 2.
  it.each<[string, number]>([
    ['nl', 1],
    ['cut', 1],
    ['wc', 1],
    ['sort', 2],
  ])('carries %s exit code', (name, expected) => {
    const [msg, code] = unexpectedValueError(name, '--bogus-bool=2')
    expect(
      new TextDecoder()
        .decode(msg)
        .startsWith(`${name}: option '--bogus-bool' doesn't allow an argument\n`),
    ).toBe(true)
    expect(code).toBe(expected)
  })

  // An empty value is still a value, and a second `=` is part of it.
  it.each(['--byte-offset=', '--byte-offset=2=3'])('names only the option for %s', (token) => {
    const [msg] = unexpectedValueError('grep', token)
    expect(
      new TextDecoder()
        .decode(msg)
        .startsWith("grep: option '--byte-offset' doesn't allow an argument\n"),
    ).toBe(true)
  })

  // curl, python, jq and find answer this as an unknown option, each measured:
  // `curl --silent=2` is `option --silent=2: is unknown`, `python3
  // --version=2` is `Unknown option: --version=2`, and `jq --tab=2` is jq's own
  // unknown-option line. Routing them through the getopt_long wording would put
  // GNU's words in a program that does not use GNU's parser.
  it('keeps the unknown wording for a program that is not getopt_long', () => {
    const dec = new TextDecoder()
    const [curl, curlCode] = unexpectedValueError('curl', '--silent=2')
    expect(dec.decode(curl).startsWith('curl: option --silent=2: is unknown\n')).toBe(true)
    expect(curlCode).toBe(2)
    const [jq] = unexpectedValueError('jq', '--tab=2')
    expect(dec.decode(jq).startsWith("jq: unrecognized option '--tab=2'\n")).toBe(true)
    const [py] = unexpectedValueError('python3', '--version=2')
    expect(dec.decode(py).startsWith('Unknown option: --version=2\n')).toBe(true)
    const [find] = unexpectedValueError('find', '--help=2')
    expect(dec.decode(find)).toBe("find: unknown predicate `--help=2'\n")
  })
})

// getopt prints `argv[optind]` with a plain `%s`, never quote(). Every
// coreutils clause that names a *value* runs it through gnulib's `quote()`
// (an `é` comes back as `\303\251`), but the unrecognized-option clause is
// getopt's own and carries the token's bytes as typed. Measured under
// `LC_ALL=C` with a raw `bytes` argv on coreutils 9.4: `cut --zzz=é`
// reports `'--zzz=é'` with the two UTF-8 bytes intact, and
// `wc --zzz=$'\001'` carries the raw 0x01. Same for nl, expand, shuf,
// tail, split, du, sort, uniq, ls and cp. This asymmetry is deliberate; do
// not route this clause through quote(). Mirrors test_usage.py.
describe('unknownOptionError leaves the token unescaped', () => {
  it.each([
    ['cut', '--zzz=é'],
    ['wc', '--zzz=\x01'],
  ])('keeps %s’s token as typed', (cmd, token) => {
    const [msg] = unknownOptionError(cmd, token)
    expect(td.decode(msg).startsWith(`${cmd}: unrecognized option '${token}'\n`)).toBe(true)
  })
})

describe('missingOperandError', () => {
  // argv[argc - 1] once getopt permuted: the last operand, or join's literal
  // last word, since it reads operands in order. With no operand coreutils
  // says a bare `missing operand`, while diffutils names the line's last word
  // and else the program itself (coreutils 9.7, diffutils 3.10). Mirrors
  // python's test_missing_operand_error_matches_gnu.
  const hint = (cmd: string, prefixed: boolean): string =>
    `${prefixed ? `${cmd}: ` : ''}Try '${cmd} --help' for more information.`
  it.each([
    ['comm', null, [], 'comm: missing operand', false, 1],
    ['comm', null, ['-1'], 'comm: missing operand', false, 1],
    ['comm', 'a.txt', ['a.txt', '-1'], "comm: missing operand after 'a.txt'", false, 1],
    ['join', 'a.txt', [], "join: missing operand after 'a.txt'", false, 1],
    ['join', 'a.txt', ['a.txt', '-t', ','], "join: missing operand after ','", false, 1],
    ['cmp', null, [], "cmp: missing operand after 'cmp'", true, 2],
    ['cmp', null, ['-s'], "cmp: missing operand after '-s'", true, 2],
    ['diff', 'a.txt', [], "diff: missing operand after 'a.txt'", true, 2],
    ['diff', 'a.txt', ['a.txt', '-u'], "diff: missing operand after 'a.txt'", true, 2],
    ['diff', null, ['-u'], "diff: missing operand after '-u'", true, 2],
  ] as const)('matches GNU for %s %s %j', (cmd, last, argv, line, prefixed, code) => {
    const err = missingOperandError(cmd, last, argv)
    expect([err.message, err.exitCode]).toEqual([`${line}\n${hint(cmd, prefixed)}`, code])
  })
})

// ripgrep 14.1.1's refusals: no usage hint, and the similar flags its own
// table holds. Mirrors `test_usage.py`.
describe('rgUnknownFlag', () => {
  it.each([
    ['--pcr', 'rg: unrecognized flag --pcr\n'],
    ['--pcr=x', 'rg: unrecognized flag --pcr\n'],
    ['y', 'rg: unrecognized flag -y\n'],
    ['--pcre', 'rg: unrecognized flag --pcre\n\nsimilar flags that are available: --pcre2\n'],
    [
      '--no-pcr',
      'rg: unrecognized flag --no-pcr\n\nsimilar flags that are available: --no-pcre2\n',
    ],
    [
      '--colo',
      'rg: unrecognized flag --colo\n\nsimilar flags that are available: --color, --colors\n',
    ],
    [
      '--ignore-cas',
      'rg: unrecognized flag --ignore-cas\n\nsimilar flags that are available: --ignore-case, ' +
        '--ignore-file, --ignore, --ignore-dot, --ignore-vcs\n',
    ],
    [
      '--context-sep',
      'rg: unrecognized flag --context-sep\n\nsimilar flags that are available: --context, ' +
        '--context-separator, --no-context-separator, --field-context-separator\n',
    ],
    [
      '--heading-x',
      'rg: unrecognized flag --heading-x\n\nsimilar flags that are available: --heading, --no-heading\n',
    ],
  ])('refuses %j in ripgrep words', (token, stderr) => {
    const want: [Uint8Array, number] = [new TextEncoder().encode(stderr), 2]
    expect(unknownOptionError('rg', token)).toEqual(want)
    expect(rgUnknownFlag(token)).toEqual(want)
  })

  it("keeps ripgrep's order", () => {
    expect(similarRgFlags('colo')).toEqual(['color', 'colors'])
    expect(similarRgFlags('pcr')).toEqual([])
  })

  // A name shorter than a 3-gram is padded with `!`, which no flag of
  // ripgrep's holds, so it is never suggested anything.
  it('suggests nothing for a name shorter than a 3-gram', () => {
    expect(similarRgFlags('tx')).toEqual([])
  })
})

// bzip2 and its aliases call an unknown flag bad, name it as typed and print
// their usage after it, exit 1.
it.each([
  ['bzip2', 'x', "bzip2: Bad flag `-x'\n"],
  ['bunzip2', '--bogus', "bunzip2: Bad flag `--bogus'\n"],
])('refuses an unknown %s flag as bad', (cmd, token, line) => {
  const [message, code] = unknownOptionError(cmd, token)
  const text = td.decode(message)
  expect([text.slice(0, line.length), code]).toEqual([line, 1])
  expect(text.slice(line.length)).toMatch(new RegExp(`^Usage: ${cmd} `))
})

// tree names a short option missing its argument as an option, a long one as
// typed, exit 1.
it.each([
  ['L', 'tree: Missing argument to -L option.\n'],
  ['--filelimit', 'tree: Missing argument to --filelimit\n'],
])('refuses tree %s without its argument', (token, stderr) => {
  const [message, code] = missingValueError('tree', token)
  expect([td.decode(message), code]).toEqual([stderr, 1])
})

// Two empty words are alike, and an empty word is like nothing else.
it('rates empty words in the Jaro similarity', () => {
  expect([jaro('', ''), jaro('a', ''), jaro('', 'a')]).toEqual([1, 0, 0])
})

// A name that is neither an option nor an operand of the builtin is shown as
// it is.
it('shows a name the builtin does not declare as it is', () => {
  expect(clapShown('fd', 'no_such_name')).toBe('no_such_name')
})

describe('clap refusals for a builtin', () => {
  it.each([
    ['foo', 'follow', 0.833],
    ['hid', 'hidden', 0.833],
    ['zzz', 'hidden', 0],
  ])('jaro(%s, %s) ranks clap suggestions', (a, b, score) => {
    expect(Math.round(jaro(a, b) * 1000) / 1000).toBe(score)
  })

  it.each([
    [
      '--hid',
      "tip: a similar argument exists: '--hidden'",
      'Usage: fd --hidden [pattern] [path]...',
    ],
    [
      '--zzz',
      "tip: to pass '--zzz' as a value, use '-- --zzz'",
      'Usage: fd [OPTIONS] [pattern] [path]...',
    ],
    ['Z', "tip: to pass '-Z' as a value, use '-- -Z'", 'Usage: fd [OPTIONS] [pattern] [path]...'],
  ])('fd refuses %s in clap words', (token, tip, usage) => {
    const [stderr, code] = clapUnknownOption('fd', token)
    const name = token.startsWith('-') ? token : `-${token}`
    expect(new TextDecoder().decode(stderr)).toBe(
      `error: unexpected argument '${name}' found\n\n  ${tip}\n\n${usage}\n\nFor more information, try '--help'.\n`,
    )
    expect(code).toBe(2)
  })

  it('refuses a missing or unlisted value', () => {
    const [missing, code] = clapMissingValue('fd', '--max-depth')
    expect(new TextDecoder().decode(missing)).toBe(
      "error: a value is required for '--max-depth <depth>' but none was supplied\n\nFor more information, try '--help'.\n",
    )
    expect(code).toBe(2)
    const [invalid] = clapInvalidValue('fd', '-c', 'bogus')
    expect(new TextDecoder().decode(invalid)).toBe(
      "error: invalid value 'bogus' for '--color <when>'\n  [possible values: auto, always, never]\n\nFor more information, try '--help'.\n",
    )
    expect(clapBuiltin('fd', true)).toBe(true)
    expect(clapBuiltin('fd', false)).toBe(false)
    expect(clapBuiltin('rg', true)).toBe(false)
  })
})

describe('clap names and conflicts', () => {
  it.each([
    ['unrestricted', '--unrestricted...'],
    ['exec', '--exec <cmd>...'],
    ['strip_cwd_prefix', '--strip-cwd-prefix[=<when>]'],
    ['args_1', '-1'],
    ['max_results', '--max-results <count>'],
    ['paths', '[path]...'],
  ])('names %s as its display does', (name, shown) => {
    expect(clapShown('fd', name)).toBe(shown)
  })

  it('refuses arguments that cannot be used together', () => {
    expect(
      clapConflict('fd', '--quiet', ['--max-results <count>'], ['quiet', 'text', 'paths']),
    ).toBe(
      "the argument '--quiet' cannot be used with '--max-results <count>'\n\n" +
        'Usage: fd --quiet <pattern> <path>...',
    )
    expect(clapConflict('fd', '-1', ['--exec <cmd>...', '--list-details'], ['args_1'])).toBe(
      "the argument '-1' cannot be used with:\n  --exec <cmd>...\n  --list-details\n\n" +
        'Usage: fd -1 [pattern] [path]...',
    )
  })
})
