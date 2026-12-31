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

import { assert, describe, expect, it } from 'vitest'
import type { TSNodeLike } from './types.ts'
import {
  aliasRewrite,
  braceExpands,
  byteOffset,
  endsLine,
  getCommandName,
  getDeclarationKeyword,
  getCaseItems,
  getCforParts,
  getForParts,
  getFunctionBody,
  getFunctionName,
  getFunctionSource,
  getIfBranches,
  getListParts,
  getNegatedCommand,
  getParts,
  getPipelineCommands,
  getPipelineStages,
  getProcessSubBody,
  getRedirects,
  getText,
  getWhileParts,
  isBackgrounded,
  literalWord,
  quotedParts,
  readRow,
  sourceParts,
  splitEnvPrefix,
} from './helpers.ts'
import { NodeType as NT, type Redirect, RedirectKind } from './types.ts'
import { parse } from './parse/parse.ts'
import { parseProgram } from './parse/parse.ts'

function node(
  type: string,
  text = '',
  opts: { children?: TSNodeLike[]; namedChildren?: TSNodeLike[]; isNamed?: boolean } = {},
): TSNodeLike {
  return {
    type,
    text,
    children: opts.children ?? [],
    namedChildren: opts.namedChildren ?? opts.children?.filter((c) => c.isNamed !== false) ?? [],
    isNamed: opts.isNamed ?? true,
  }
}

// Redirect.targetNode is declared `unknown`, so narrow it once here
// instead of casting at every assertion.
function targetTypeOf(redirect: Redirect | undefined): string | undefined {
  return (redirect?.targetNode as TSNodeLike | null | undefined)?.type
}

function redirectStatement(
  targetType: string,
  targetText: string,
  op: string = NT.REDIRECT_OUT,
): TSNodeLike {
  const command = node(NT.COMMAND, 'echo x', {
    namedChildren: [node(NT.COMMAND_NAME, 'echo')],
  })
  const target = node(targetType, targetText)
  const redirect = node(NT.FILE_REDIRECT, `${op} ${targetText}`, {
    children: [node(op, op, { isNamed: false }), target],
    namedChildren: [target],
  })
  return node(NT.REDIRECTED_STATEMENT, `echo x ${op} ${targetText}`, {
    namedChildren: [command, redirect],
  })
}

describe('getText / getCommandName', () => {
  it('getText returns node.text', () => {
    expect(getText(node('word', 'hello'))).toBe('hello')
  })

  it('getCommandName picks the command_name child', () => {
    const n = node('command', 'ls /ram', {
      namedChildren: [node(NT.COMMAND_NAME, 'ls'), node(NT.WORD, '/ram')],
    })
    expect(getCommandName(n)).toBe('ls')
  })

  it('getCommandName returns empty when none', () => {
    expect(getCommandName(node('command'))).toBe('')
  })
})

describe('getParts', () => {
  it('includes normal named children', () => {
    const n = node('command', 'ls /ram', {
      children: [node(NT.COMMAND_NAME, 'ls'), node(NT.WORD, '/ram')],
    })
    expect(getParts(n).map((c) => c.text)).toEqual(['ls', '/ram'])
  })

  it('skips FILE_REDIRECT and HERESTRING_REDIRECT children', () => {
    const n = node('command', '', {
      children: [
        node(NT.COMMAND_NAME, 'echo'),
        node(NT.WORD, 'hi'),
        node(NT.FILE_REDIRECT, '>file'),
      ],
    })
    expect(getParts(n)).toHaveLength(2)
  })

  it('keeps a bare $ argument but not the $"..." marker', () => {
    const dollar = node('$', '$', { isNamed: false })
    dollar.startIndex = 5
    dollar.endIndex = 6
    const gapped = node(NT.STRING, '"x"')
    gapped.startIndex = 7
    gapped.endIndex = 10
    const bare = node('command', 'echo $ "x"', {
      children: [node(NT.COMMAND_NAME, 'echo'), dollar, gapped],
    })
    expect(getParts(bare).map((c) => c.text)).toEqual(['echo', '$', '"x"'])

    const marker = node('$', '$', { isNamed: false })
    marker.startIndex = 5
    marker.endIndex = 6
    const adjacent = node(NT.STRING, '"x"')
    adjacent.startIndex = 6
    adjacent.endIndex = 9
    const translated = node('command', 'echo $"x"', {
      children: [node(NT.COMMAND_NAME, 'echo'), marker, adjacent],
    })
    expect(getParts(translated).map((c) => c.text)).toEqual(['echo', '"x"'])
  })
})

describe('getProcessSubBody', () => {
  it('preserves the complete inner shell source', () => {
    expect(getProcessSubBody(node('process_substitution', '<(echo one; echo two)'))).toBe(
      'echo one; echo two',
    )
    expect(getProcessSubBody(node('process_substitution', '<(printf x | sort)'))).toBe(
      'printf x | sort',
    )
  })
})

describe('getRedirects herestring ordering', () => {
  // The parser's redirect shield reads every `<<<` the way bash does, so a
  // herestring keeps its place among the statement's redirects.
  function redirectsOf(line: string): Redirect[] {
    return getRedirects(parse(line).children[0] as TSNodeLike)[1]
  }

  it('keeps a herestring before an outer file redirect', () => {
    expect(redirectsOf('cat <<< here < input.txt').map((r) => r.kind)).toEqual([
      RedirectKind.HERESTRING,
      RedirectKind.STDIN,
    ])
  })

  it('keeps a herestring after a file redirect', () => {
    const redirects = redirectsOf('cat < input.txt <<< here')
    expect(redirects.map((r) => r.kind)).toEqual([RedirectKind.STDIN, RedirectKind.HERESTRING])
    expect(redirects[1]?.target).toBe('here')
  })

  it('carries a raw_string herestring body', () => {
    const here = redirectsOf("cat <<< 'hi' > out.txt").filter(
      (r) => r.kind === RedirectKind.HERESTRING,
    )
    expect(here).toHaveLength(1)
    expect(targetTypeOf(here[0])).toBe(NT.RAW_STRING)
  })
})

describe('getRedirects quoted targets', () => {
  // Quoting a redirect target is purely syntactic in bash. raw_string
  // (single quotes) was missing from the target-type gate, so the
  // target node was dropped and the target fell back to '', silently
  // redirecting every single-quoted target to one phantom empty path.
  it.each([
    [NT.RAW_STRING, "'/out.txt'"],
    [NT.STRING, '"/out.txt"'],
    [NT.WORD, '/out.txt'],
    [NT.ANSI_C_STRING, "$'/out 1.txt'"],
    [NT.TRANSLATED_STRING, '$"/out.txt"'],
  ])('carries the target node for %s', (targetType, targetText) => {
    const [, redirects] = getRedirects(redirectStatement(targetType, targetText))
    expect(redirects[0]?.targetNode).not.toBeNull()
    expect(targetTypeOf(redirects[0])).toBe(targetType)
    expect(redirects[0]?.target).toBe(targetText)
  })

  // Every operator shares parseFileRedirect, so a single-quoted target
  // has to survive on all of them, not just plain `>`.
  it.each([NT.REDIRECT_APPEND, NT.REDIRECT_IN, NT.REDIRECT_BOTH])(
    'carries a raw_string target for %s',
    (op) => {
      const [, redirects] = getRedirects(redirectStatement(NT.RAW_STRING, "'/out.txt'", op))
      expect(targetTypeOf(redirects[0])).toBe(NT.RAW_STRING)
    },
  )
})

describe('getPipelineCommands', () => {
  it('splits children into command nodes and stderr flags', () => {
    const n = node('pipeline', '', {
      children: [
        node('command', 'a', { isNamed: true }),
        node(NT.PIPE, '|', { isNamed: false }),
        node('command', 'b', { isNamed: true }),
        node(NT.PIPE_STDERR, '|&', { isNamed: false }),
        node('command', 'c', { isNamed: true }),
      ],
    })
    const [cmds, flags] = getPipelineCommands(n)
    expect(cmds).toHaveLength(3)
    expect(flags).toEqual([false, true])
  })
})

type StagesShape = [string[], string[][], boolean, [string, string | null, string] | null]

describe('getPipelineStages', () => {
  function shape(line: string, redirected: boolean): StagesShape {
    const first = parse(line).children[0] as TSNodeLike
    const [body, redirects] = redirected ? getRedirects(first) : [first, []]
    if (body === null) throw new Error('no body')
    const stages = getPipelineStages(body, redirects)
    const lead = stages.lead
    return [
      stages.commands.map((c) => getText(c)),
      stages.redirects.map((rs) => rs.map((r) => String(r.target))),
      stages.negated,
      lead === null ? null : [getText(lead[0]), lead[1], getText(lead[2])],
    ]
  }

  it.each<[string, boolean, StagesShape]>([
    ['a | b', false, [['a', 'b'], [[], []], false, null]],
    ['! a | b', false, [['a', 'b'], [[], []], true, null]],
    // The parser reads these as pipeline(redirected(<chain>, r), ...).
    ['a | b < f | c', false, [['a', 'b', 'c'], [[], ['f'], []], false, null]],
    ['! a < f | b', false, [['a', 'b'], [['f'], []], true, null]],
    ['a && b < f | c', false, [['b', 'c'], [['f'], []], false, ['a', '&&', 'b']]],
    ['a && b | c < f | d', false, [['b', 'c', 'd'], [[], ['f'], []], false, ['a', '&&', 'b | c']]],
    ['a || ! b < f | c', false, [['b', 'c'], [['f'], []], true, ['a', '||', '! b']]],
    [
      'a && b | c < f | d > g | e',
      false,
      [['b', 'c', 'd', 'e'], [[], ['f'], ['g'], []], false, ['a', '&&', 'b | c']],
    ],
    // A stage holding its own redirect runs as the node it is.
    ['a < f | b', false, [['a < f', 'b'], [[], []], false, null]],
    ['{ a; } < f | b', false, [['{ a; } < f', 'b'], [[], []], false, null]],
    // `|&` is `2>&1 |`, after whatever redirects the stage has.
    ['a |& b', false, [['a', 'b'], [['1'], []], false, null]],
    ['! a |& b', false, [['a', 'b'], [['1'], []], true, null]],
    ['a | b |& c', false, [['a', 'b', 'c'], [[], ['1'], []], false, null]],
    ['a > f |& b', false, [['a > f', 'b'], [['1'], []], false, null]],
    ['a |& b < f |& c', false, [['a', 'b', 'c'], [['1'], ['f', '1'], []], false, null]],
    ['a && b < f |& c', false, [['b', 'c'], [['f', '1'], []], false, ['a', '&&', 'b']]],
    // Redirects hoisted over the whole pipeline bind to its last stage.
    ['a | b > g', true, [['a', 'b'], [[], ['g']], false, null]],
    ['a |& b > g', true, [['a', 'b'], [['1'], ['g']], false, null]],
    ['! a | b < f > g', true, [['a', 'b'], [[], ['f', 'g']], true, null]],
  ])('%s', (line, redirected, expected) => {
    expect(shape(line, redirected)).toEqual(expected)
  })
})

describe('getListParts', () => {
  it('extracts left + op + right with && / || / ;', () => {
    const left = node('command', 'a')
    const right = node('command', 'b')
    const n = node('list', '', {
      children: [left, node(NT.AND, '&&', { isNamed: false }), right],
      namedChildren: [left, right],
    })
    const [l, op, r] = getListParts(n)
    expect(l).toBe(left)
    expect(op).toBe('&&')
    expect(r).toBe(right)
  })
})

describe('getWhileParts / getIfBranches', () => {
  function firstOf(line: string): TSNodeLike {
    return parse(line).children[0] as TSNodeLike
  }
  const texts = (nodes: readonly TSNodeLike[]): string[] => nodes.map(getText)

  it('reads every statement before the do_group as the test', () => {
    const [test, body] = getWhileParts(firstOf('while a; b; do echo loop; done'))
    expect(texts(test)).toEqual(['a', 'b'])
    expect(texts(body)).toEqual(['echo loop'])
  })

  it('splits each branch at its then', () => {
    const [branches, elseBody] = getIfBranches(
      firstOf('if a; b; then c; d; elif e\nf\nthen g; else h; fi'),
    )
    expect(branches.map(([test, body]) => [texts(test), texts(body)])).toEqual([
      [
        ['a', 'b'],
        ['c', 'd'],
      ],
      [['e', 'f'], ['g']],
    ])
    expect(texts(elseBody ?? [])).toEqual(['h'])
  })
})

describe('getDeclaration* / getCommandAssignments', () => {
  it('getDeclarationKeyword is the first child type', () => {
    const n = node('declaration_command', '', {
      children: [node(NT.EXPORT, 'export', { isNamed: false })],
    })
    expect(getDeclarationKeyword(n)).toBe('export')
  })
})

describe('getTestArgv / getNegatedCommand / getFunction*', () => {
  it('getNegatedCommand returns the inner', () => {
    const inner = node('command', 'foo')
    const n = node('negated_command', '', { namedChildren: [inner] })
    expect(getNegatedCommand(n)).toBe(inner)
  })

  it('getFunctionName returns text of first named child', () => {
    const n = node('function_definition', '', { namedChildren: [node('word', 'myfn')] })
    expect(getFunctionName(n)).toBe('myfn')
  })

  it('getFunctionBody returns compound_statement children', () => {
    const a = node('command', 'a')
    const b = node('command', 'b')
    const compound = node(NT.COMPOUND_STATEMENT, '', { namedChildren: [a, b] })
    const n = node('function_definition', '', {
      namedChildren: [node('word', 'myfn'), compound],
    })
    expect(getFunctionBody(n)).toEqual([a, b])
  })

  it('getFunctionBody returns null when no compound statement', () => {
    const n = node('function_definition', '', { namedChildren: [node('word', 'myfn')] })
    expect(getFunctionBody(n)).toBeNull()
  })
})

describe('literalWord', () => {
  function literals(
    line: string,
    homes: Readonly<Record<string, string>> | null = null,
  ): (string | null)[] {
    const first = parse(line).children[0] as TSNodeLike
    const [, parts] = splitEnvPrefix(getParts(first))
    return parts.map((p) => literalWord(p, homes))
  }

  it.each([
    // Plain, quoted and escaped words read as the text they name.
    ['rm x', ['rm', 'x']],
    ['\'rm\' "/a b" c', ['rm', '/a b', 'c']],
    ['\\rm a"b"c "a\\"b"', ['rm', 'abc', 'a"b']],
    ['$\'x\\ty\' $"hi" 3', ['x\ty', 'hi', '3']],
    ['echo $ /a*', ['echo', '$', '/a*']],
    // A backslash takes one character as it is and nothing else goes: a script
    // with CRLF line ends keeps its carriage return.
    ['rm a\\ b\\\\ \\$c\r', ['rm', 'a b\\', '$c\r']],
    // A word only the runtime can expand reads as null, wherever it sits
    // and however it is quoted or joined.
    ['$cmd /x', [null, '/x']],
    ['"$cmd" x', [null, 'x']],
    ['${cmd} a$b', [null, null]],
    ['eval "$P"', ['eval', null]],
    ['cat "$d"/x --f="$v"', ['cat', null, null]],
    ['rm $((1+2)) $(date) <(ls)', ['rm', null, null, null]],
    // Brace expansion multiplies words, so it is not literal either; a
    // lone {} and a quoted brace are.
    ["rm /r/{a,b} x{1..3} {} '{a,b}'", ['rm', null, null, '{}', '{a,b}']],
  ])('reads %s before expansion', (line, expected) => {
    expect(literals(line)).toEqual(expected)
  })

  it('expands a leading unquoted tilde only', () => {
    const homes = { '': '/home/me', root: '/root' }
    expect(literals('ls ~ ~/x "~/y" ~u a~ ~/x"y" ~root/s', homes)).toEqual([
      'ls',
      '/home/me',
      '/home/me/x',
      '~/y',
      '~u',
      'a~',
      '/home/me/xy',
      '/root/s',
    ])
    // No $HOME: the tilde stays, as in bash.
    expect(literals('ls ~/x')).toEqual(['ls', '~/x'])
  })

  it('braceExpands', () => {
    expect(braceExpands('{a,b}')).toBe(true)
    expect(braceExpands('x{1..3}y')).toBe(true)
    expect(braceExpands('{a,{b,c}}')).toBe(true)
    expect(braceExpands('{}')).toBe(false)
    expect(braceExpands('{abc}')).toBe(false)
    expect(braceExpands('a,b')).toBe(false)
    expect(braceExpands('{a,b')).toBe(false)
  })
})

describe('isBackgrounded', () => {
  function firstOf(line: string): TSNodeLike {
    return parse(line).children[0] as TSNodeLike
  }

  it('reads a brace body as a loop body', () => {
    const [, values, body] = getForParts(firstOf('for f in a b; { c; d; }'))
    expect(values?.map(getText)).toEqual(['a', 'b'])
    expect(body.map(getText)).toEqual(['c', 'd'])
    expect(getCforParts(firstOf('for ((;;)); { c; d; }'))[1].map(getText)).toEqual(['c', 'd'])
  })

  it("reads the statement's own terminator", () => {
    const [, , body] = getForParts(firstOf('for i in 1; do a & b; c && d; done'))
    expect(body.map(getText)).toEqual(['a', 'b', 'c && d'])
    expect(body.map(isBackgrounded)).toEqual([true, false, false])
  })

  it.each<[string, (n: TSNodeLike) => TSNodeLike[]]>([
    ['if true; then a & fi', (n) => getIfBranches(n)[0][0]?.[1] ?? []],
    ['if false; then :; elif true; then a & fi', (n) => getIfBranches(n)[0][1]?.[1] ?? []],
    ['if false; then :; else a & fi', (n) => getIfBranches(n)[1] ?? []],
    ['while false; do a & done', (n) => getWhileParts(n)[1]],
    ['until true; do a & done', (n) => getWhileParts(n)[1]],
    ['for ((;;)); do a & done', (n) => getCforParts(n)[1]],
    ['case x in x) a & ;; esac', (n) => getCaseItems(n)[0]?.[1] ?? []],
    ['f() { a & }', (n) => getFunctionBody(n) ?? []],
    ['{ a & }', (n) => [...n.namedChildren]],
  ])('sees the ampersand in %s', (line, extract) => {
    const body = extract(firstOf(line))
    expect(body.map(getText)).toEqual(['a'])
    expect(body.map(isBackgrounded)).toEqual([true])
  })
})

describe('a descriptor touching its operator', () => {
  function statement(line: string): [TSNodeLike, TSNodeLike] {
    const stmt = parse(line).children[0]
    const command = stmt?.namedChildren[0]
    if (stmt === undefined || command === undefined) throw new Error(`no statement in ${line}`)
    return [stmt, command]
  }

  it('reads a bare 0 touching the operator as the descriptor', () => {
    const [stmt, command] = statement('cat a 0>&-')
    expect(getParts(command).map((c) => c.text)).toEqual(['cat', 'a'])
    expect(getRedirects(stmt)[1].map((r) => [r.fd, r.target])).toEqual([[0, -1]])
    const [spaced, spacedCommand] = statement('cat a 0 >&-')
    expect(getParts(spacedCommand).map((c) => c.text)).toEqual(['cat', 'a', '0'])
    expect(getRedirects(spaced)[1].map((r) => r.fd)).toEqual([1])
    const [chained] = statement('cat 0<a >b')
    expect(getRedirects(chained)[1].map((r) => [r.fd, r.target])).toEqual([
      [0, 'a'],
      [1, 'b'],
    ])
  })
})

// ── heredoc ──────────────────────────────────────────────────────────────

describe('heredoc redirects', () => {
  const heredoc = (line: string): Redirect => {
    const statement = parse(line).namedChildren[0]
    if (statement === undefined) throw new Error(line)
    const [, redirects] = getRedirects(statement)
    const found = redirects.find((redirect) => redirect.kind === RedirectKind.HEREDOC)
    if (found === undefined) throw new Error(line)
    return found
  }

  it('carries its body in a double-quoted word under the redirect', () => {
    const redirect = heredoc('cat <<EOF\nhello\nworld\nEOF')
    expect(redirect.target).toBe('hello\nworld\n')
    expect(redirect.expandVars).toBe(true)
    const word = redirect.targetNode as TSNodeLike
    expect(word.type).toBe(NT.STRING)
    expect(word.parent?.heredoc?.delimiter).toBe('EOF')
  })

  it.each([
    ["python3 <<PYEOF\nprint('hello')\nPYEOF", "print('hello')\n", true],
    ["python3 <<'SCRIPT'\nprint('hi')\nSCRIPT", "print('hi')\n", false],
    ['python3 <<"EOF"\nimport sys\nEOF', 'import sys\n', false],
    ["cat <<EN'D'\nx=$v\nEND\n", 'x=$v\n', false],
    ['cat <<\\END\nx=$v\nEND\n', 'x=$v\n', false],
    // A backslash before a newline is the reader's line continuation, so
    // `EO\<newline>F` names EOF and its body still expands.
    ['cat <<EO\\\nF\nx=$v\nEOF\n', 'x=$v\n', true],
    ['cat <<EO\\\nF\\G\nx=$v\nEOFG\n', 'x=$v\n', false],
    ['cat <<EOF\n\nfoo\nEOF', '\nfoo\n', true],
    ['cat <<-EOF\n\n\tfoo\nEOF', '\nfoo\n', true],
  ])('reads %j', (line, body, expands) => {
    const redirect = heredoc(line)
    expect(redirect.target).toBe(body)
    expect(redirect.expandVars).toBe(expands)
  })

  it('goes on with its line as any line does', () => {
    const statement = parse('cat <<EOF | tr a-z A-Z && echo done\nabc\nEOF').namedChildren[0]
    if (statement === undefined) throw new Error('no statement')
    const [left, op, right] = getListParts(statement)
    expect([op, getText(right)]).toEqual(['&&', 'echo done'])
    const [[first, second]] = getPipelineCommands(left)
    if (first === undefined || second === undefined) throw new Error('no stages')
    const [command, redirects] = getRedirects(first)
    if (command === null) throw new Error('no command')
    expect(getCommandName(command)).toBe('cat')
    expect(redirects[0]?.target).toBe('abc\n')
    expect(getCommandName(second)).toBe('tr')
  })
})

describe('byteOffset', () => {
  it('counts the bytes before an index', () => {
    expect(byteOffset('cat é x', 4)).toBe(4)
    expect(byteOffset('cat é x', 5)).toBe(6)
    expect(byteOffset('cat é x', 7)).toBe(8)
    expect(byteOffset('', 0)).toBe(0)
  })

  it('counts a byte sentinel as one byte', () => {
    // grep decodes a line so an invalid byte survives -a; each sentinel
    // stands for exactly one byte, which TextEncoder alone would widen to
    // the three bytes of U+FFFD.
    expect(byteOffset('a\udcffb', 2)).toBe(2)
    expect(byteOffset('a\udcffb', 3)).toBe(3)
  })
})

describe('sourceParts', () => {
  function spelled(parts: Iterable<string | TSNodeLike>): (string | [string, string])[] {
    return [...parts].map((part) => (typeof part === 'string' ? part : [part.type, part.text]))
  }

  function argument(line: string): TSNodeLike {
    const node = parse(line).children[0]?.children[1]
    if (node === undefined) throw new Error('no argument')
    return node
  }

  it.each<[string, (string | [string, string])[]]>([
    [
      'echo "😀界\n $x \t\n "',
      ['', ['string_content', '😀界'], '\n', ['simple_expansion', ' $x'], ' \t\n', ' '],
    ],
    ['echo "a\\\n $x"', ['', ['string_content', 'a '], ['simple_expansion', '$x'], '']],
  ])('keeps the text between the children of %j', (line, parts) => {
    // The parser counts offsets here in UTF-16 code units, so a surrogate
    // pair before a gap must not shift the slice. The reader joins a line
    // continuation before the grammar sees it.
    expect(spelled(quotedParts(argument(line)))).toEqual(parts)
  })

  it.each<[string, (string | [string, string])[]]>([
    [
      'echo "${u:-\t$f}"',
      [
        ['${', '${'],
        ['variable_name', 'u'],
        [':-', ':-'],
        '\t',
        ['simple_expansion', '$f'],
        ['}', '}'],
      ],
    ],
    [
      'echo "${f/x/\\ $f}"',
      [
        ['${', '${'],
        ['variable_name', 'f'],
        ['/', '/'],
        ['regex', 'x'],
        ['/', '/'],
        ['concatenation', '\\ $f'],
        ['}', '}'],
      ],
    ],
  ])('yields the text no child of %j owns', (line, parts) => {
    const expansion = argument(line).children[1]
    if (expansion === undefined) throw new Error('no expansion')
    expect(spelled(sourceParts(expansion))).toEqual(parts)
  })
})

it.each([
  ['echo λ🙂; f() { echo x; }; echo unrelated', 'f() { echo x; }'],
  [
    'f() { alias late=echo; late; } >out 2>&1; echo unrelated',
    'f() { alias late=echo; late; } >out 2>&1',
  ],
  [
    "f() { cat <<'EOF'; }; echo unrelated\nλ🙂 $literal\nEOF",
    "f() { cat <<'EOF'; }\nλ🙂 $literal\nEOF",
  ],
  [
    'f() { cat <<A; cat <<B; }; echo unrelated\nfirst\nA\nsecond\nB',
    'f() { cat <<A; cat <<B; }\nfirst\nA\nsecond\nB',
  ],
  ['f() { cat <<EOF\ninside\nEOF\n}; echo unrelated', 'f() { cat <<EOF\ninside\nEOF\n}'],
  ['f() { cat; } <<EOF; echo unrelated\nhi\nEOF', 'f() { cat; } <<EOF\nhi\nEOF'],
  [
    'f() { cat; } <<A >/dev/null <<B; echo u\na\nA\nb\nB',
    'f() { cat; } <<A >/dev/null <<B\na\nA\nb\nB',
  ],
])('copies only the function source: %s', (line, expected) => {
  const program = parseProgram(line)
  try {
    const node = program.root.namedChildren.find(
      (n) => n.type === 'function_definition' || n.type === 'redirected_statement',
    )
    assert(node)
    expect(getFunctionSource(node)).toBe(expected)
  } finally {
    program.release()
  }
})

describe('aliasRewrite', () => {
  const rewrite = (line: string, aliases: Record<string, string>) => {
    const command = parse(line).children[0] as TSNodeLike
    const head = command.namedChildren[0]?.namedChildren[0]
    assert(head)
    const guards = Array<ReadonlySet<string>>(command.text.length).fill(new Set())
    return aliasRewrite(command, head, (name) => aliases[name] ?? null, guards)
  }

  it('rewrites a call whose text is longer than a call can spread', () => {
    const word = 'x'.repeat(300_000)
    const out = rewrite(`e ${word}`, { e: 'echo' })
    assert(out)
    expect(out[0]).toBe(`echo ${word}`)
    expect(out[1]).toHaveLength(out[0].length)
  })

  it('reads a word of digits after a value ending in a blank', () => {
    expect(rewrite('a 1 b', { a: 'echo ', 1: 'one' })?.[0]).toBe('echo  one b')
  })
})

// bash runs a shell's last command in the shell's place, as bash 5.2's
// `ps -o pid,ppid,args --forest` shows: not one under a redirect, a `!`, a
// group or a function, nor one after a `&` job.
describe('endsLine', () => {
  const commands = (node: TSNodeLike): TSNodeLike[] => [
    ...(node.type === NT.COMMAND ? [node] : []),
    ...node.children.flatMap(commands),
  ]
  it.each([
    ['true; ps', ['ps']],
    ['ps; true', ['true']],
    ['true && ps', ['ps']],
    ['false || ps', ['ps']],
    ['x=1 ps', ['x=1 ps']],
    ['(true; ps); true', ['ps', 'true']],
    ['ps 2>/dev/null', []],
    ['! ps', []],
    ['sleep 1 & ps', []],
    ['{ ps; }', []],
    ['if true; then ps; fi', []],
    ['a | ps', []],
    ['ps &', []],
  ])('%j runs %j last in its shell', (line, last) => {
    const found = commands(parse(line))
      .filter(endsLine)
      .map((c) => c.text)
    expect(found).toEqual(last)
  })
})

describe('readRow', () => {
  it('takes a line whole and a spanning command with its end', () => {
    const line = 'a; b\nc; { d\ne; }; f\ng'
    expect(parse(line).namedChildren.map(readRow)).toEqual([0, 0, 1, 1, 1, 3])
    const held = parseProgram(line).root.namedChildren
    const rows = [4, 5, 0, 3, 1, 2].map((at) => {
      const node = held[at]
      assert(node !== undefined)
      return readRow(node)
    })
    expect(rows).toEqual([1, 3, 0, 1, 0, 1])
  })
})
