import { expect, it } from 'vitest'
import { byteView } from '../../../../shell/bytes.ts'
import { LineRegex } from '../../../../rs/regex.ts'
import { GIT } from './index.ts'
import { decorationStyle, parseFlags, type LinePattern } from './history.ts'
import { Decoration } from './types.ts'
import { parseCommand, parseToKwargs } from '../../../spec/parser.ts'
import { FlagView } from '../../../spec/flag_view.ts'
import { MountMode } from '../../../../types.ts'
import { RAMVFS } from '../../../../vfs/ram/ram.ts'
import { Workspace } from '../../../../workspace/workspace/workspace.ts'

async function hits(pattern: LinePattern | undefined, text: string): Promise<boolean> {
  if (pattern === undefined) return false
  const view = byteView(text, pattern.utf8)
  return pattern instanceof LineRegex
    ? pattern.matches(view)
    : (await pattern.search(view)) !== null
}

it.each([
  [['--date-order', '--topo-order'], 'topo'],
  [['--topo-order', '--date-order'], 'date'],
  [['--topo-order', '--date-order', '--topo-order'], 'topo'],
  [['--graph', '--date-order', '--topo-order'], 'topo'],
  [['--date-order', '--graph'], 'date'],
  [['-S', '--topo-order', '--date-order'], 'date'],
])('honors the last ordering option in %j', (argv, expected) => {
  const spec = GIT.spec.subcommands.find((node) => node.name === 'log')
  if (spec === undefined) throw new Error('missing log spec')
  const parsed = parseCommand(spec, argv, '/')
  expect(parseFlags(new FlagView(parseToKwargs(parsed))).order).toBe(expected)
})

function logFlags(argv: string[]): ReturnType<typeof parseFlags> {
  const spec = GIT.spec.subcommands.find((node) => node.name === 'log')
  if (spec === undefined) throw new Error('missing log spec')
  return parseFlags(new FlagView(parseToKwargs(parseCommand(spec, argv, '/'))))
}

it.each([[['--max-count=2']], [['--max-count', '2']], [['-n', '2']], [['-n2']], [['-2']]])(
  'reads every spelling of the count in %j',
  (argv) => {
    expect(logFlags(argv).maxCount).toBe(2)
  },
)

it.each([
  [['-n', '3', '--max-count=1'], 1],
  [['--max-count=1', '-n', '3'], 3],
  [['-3', '--max-count=1'], 1],
  [['--max-count=-1'], null],
  [['-n', '-5'], null],
  [['--max-count=0'], 0],
])('takes the last count, a negative one as no limit, in %j', (argv, expected) => {
  expect(logFlags(argv).maxCount).toBe(expected)
})

it('keeps every --grep in both spellings', async () => {
  const flags = logFlags(['--grep=fix', '--grep', 'typo'])
  expect(await Promise.all(flags.greps.map((pattern) => hits(pattern, 'a typo')))).toEqual([
    false,
    true,
  ])
  expect(flags.ignoreCase).toBe(false)
})

it.each([[['-i']], [['--regexp-ignore-case']]])(
  'folds case for --grep, --author and -S under %j',
  async (argv) => {
    const flags = logFlags(['--grep=FIX', '--author=BOB', ...argv])
    expect(flags.ignoreCase).toBe(true)
    expect(await hits(flags.greps[0], 'fix: flag')).toBe(true)
    expect(await hits(flags.authors[0], 'Bob <bob@example.com>')).toBe(true)
  },
)

it.each([
  [['-E', '--grep=first|third'], 'third', true],
  [['-E', '-F', '--grep=first|third'], 'third', false],
  [['-F', '-E', '--grep=first|third'], 'third', true],
  [['--basic-regexp', '--grep=first|third'], 'third', false],
  [['-P', '--grep=^\\p{Ll}hird$'], 'third', true],
  [['-P', '--grep=[\\d]'], 'second', false],
  [['-P', '--grep=[[:alpha:]]irst'], 'first', true],
  [['-P', '--grep=f(?=irst)'], 'first', true],
  [['-P', '-i', '--grep=^THIRD$'], 'third', true],
  [['-P', '--grep=(?i)^THIRD$'], 'third', true],
  [['-P', '--grep=\\Athird\\z'], 'third', true],
  [['-P', '--grep=a\\-b\\_c\\ d'], 'a-b_c d', true],
  [['-P', '--grep=[]x]'], ']', true],
  [['-P', '--grep=a{x}'], 'a{x}', true],
])('reads every pattern with the last syntax in %j', async (argv, line, expected) => {
  expect(await hits(logFlags(argv).greps[0], line)).toBe(expected)
})

it.each([
  [['--grep=\\('], "command line, '\\(': Unmatched ( or \\("],
  [['--author=\\('], "header, '\\(': Unmatched ( or \\("],
  [['--committer=\\('], "header, '\\(': Unmatched ( or \\("],
])('names where a refused pattern came from in %j', (argv, message) => {
  expect(() => logFlags(argv)).toThrow(message)
})

it.each([
  ['short', Decoration.SHORT],
  ['full', Decoration.FULL],
  ['no', Decoration.NONE],
  ['', Decoration.NONE],
  ['1', Decoration.SHORT],
  ['auto', Decoration.NONE],
  ['bogus', null],
  ['Full', null],
])('decorationStyle names git styles: %s', (value, style) => {
  expect(decorationStyle(value)).toBe(style)
})

// Commits of one second: c1 on c0, and on c1 one for each branch, each
// remote-tracking ref, the annotated tag v1 and the detached HEAD.
const ONE_SECOND = String.raw`
git init -q -b main /repo && cd /repo &&
t=$(git hash-object -w -t tree --stdin < /dev/null) &&
who='A <a@example.com> 1700000000 +0000' &&
c() {
  { printf 'tree %s\n' $t; [ -z "$2" ] || printf 'parent %s\n' $2
    printf 'author %s\ncommitter %s\n\n%s\n' "$who" "$who" $1
  } | git hash-object -w -t commit --stdin
} &&
base=$(c c1 $(c c0)) && head=$(c d1 $base) && tagged=$(c t1 $base) &&
at() { c $2 $base > .git/refs/$1; } && mkdir -p .git/refs/remotes/origin &&
at heads/b b1 && at heads/main m1 && at heads/z z1 &&
at remotes/origin/a a1 && at remotes/origin/main r1 &&
echo 'ref: refs/remotes/origin/main' > .git/refs/remotes/origin/HEAD &&
printf 'object %s\ntype commit\ntag v1\ntagger %s\n\nv1\n' $tagged "$who" |
  git hash-object -w -t tag --stdin > .git/refs/tags/v1 &&
echo $head > .git/HEAD
`
const SUBJECTS = '--no-commit-header --format=%s'

async function oneSecond(): Promise<(line: string) => Promise<[number, string, string]>> {
  const ws = new Workspace({ '/repo': new RAMVFS() }, { mode: MountMode.WRITE })
  ws.registerCli('git', GIT)
  const run = async (line: string): Promise<[number, string, string]> => {
    const done = await ws.shell(line)
    const text = new TextDecoder()
    const words = text.decode(done.stdout).split(/\s+/).filter(Boolean)
    return [done.exitCode, words.join(' '), text.decode(done.stderr)]
  }
  expect(await run(ONE_SECOND)).toEqual([0, '', ''])
  return run
}

// Commits of the same second print in the order the walk was given them, so
// this is where each line starts (git 2.50.1).
it('starts --all from the refs by name and HEAD last', async () => {
  const run = await oneSecond()
  for (const [line, expected] of [
    ['log --format=%s --all', 'b1 m1 z1 r1 a1 t1 d1 c1 c0'],
    ['log --format=%s --all main', 'b1 m1 z1 r1 a1 t1 d1 c1 c0'],
    ['log --format=%s z --all', 'z1 b1 m1 r1 a1 t1 d1 c1 c0'],
    ['log --format=%s --all b~2', 'b1 m1 z1 r1 a1 t1 d1 c0 c1'],
    ['log --format=%s b~2 --all', 'c0 b1 m1 z1 r1 a1 t1 d1 c1'],
    ['log --format=%s --reverse --all', 'c0 c1 d1 t1 a1 r1 z1 m1 b1'],
    ['log --format=%s --topo-order --all', 'b1 m1 z1 r1 a1 t1 d1 c1 c0'],
    ['log --format=%s --date-order --all', 'b1 m1 z1 r1 a1 t1 d1 c1 c0'],
    [`rev-list ${SUBJECTS} --all`, 'b1 m1 z1 r1 a1 t1 d1 c1 c0'],
    [`rev-list ${SUBJECTS} z --all`, 'z1 b1 m1 r1 a1 t1 d1 c1 c0'],
    ['shortlog --all', 'A (9): c0 c1 d1 t1 a1 r1 z1 m1 b1'],
  ] as const) {
    expect(await run(`git -C /repo ${line}`), line).toEqual([0, expected, ''])
  }
})

it('needs no commit at HEAD for --all', async () => {
  const run = await oneSecond()
  await run("echo 'ref: refs/heads/new' > /repo/.git/HEAD")
  expect(await run('git -C /repo log --format=%s --all')).toEqual([
    0,
    'b1 m1 z1 r1 a1 t1 c1 c0',
    '',
  ])
})

it.each([
  ['perl_regexp', String.raw`t\Kwo`, 'two', 'C', true],
  ['perl_regexp', String.raw`\Qa.b\E`, 'a.b', 'C', true],
  ['perl_regexp', String.raw`\Qa.b\E`, 'axb', 'C', false],
  ['fixed_strings', 'a.b', 'a.b', 'C', true],
  ['fixed_strings', 'a.b', 'axb', 'C', false],
  ['fixed_strings', 'CAFÉ', 'café', 'C', false],
  ['fixed_strings', 'CAFÉ', 'café', 'C.UTF-8', true],
  ['fixed_strings', '\udcff', 'a\udcffb', 'C.UTF-8', true],
])(
  'shared %s matcher reads %s as bytes under its locale',
  async (syntax, pattern, text, locale, expected) => {
    const flags = parseFlags(
      new FlagView({ [syntax]: true, regexp_ignore_case: true, grep: [pattern] }),
      { LC_ALL: locale },
    )
    for (let i = 0; i < 2; i++) expect(await hits(flags.greps[0], text)).toBe(expected)
  },
)
