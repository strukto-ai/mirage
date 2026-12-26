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

// Two more checkouts, each detached on a commit of its own.
const LINKED = String.raw`
link() {
  mkdir -p .git/worktrees/$1 && echo $2 > .git/worktrees/$1/HEAD &&
  echo /$1/.git > .git/worktrees/$1/gitdir &&
  echo ../.. > .git/worktrees/$1/commondir
} &&
link two $(c x2 $base) && link one $(c x1 $base)
`
// One commit under a ref of every kind.
const LABELS = String.raw`
git init -q -b main /repo && cd /repo &&
who='A <a@example.com> 1700000000 +0000' &&
id=$(printf 'tree %s\nauthor %s\ncommitter %s\n\nc1\n' \
  $(git hash-object -w -t tree --stdin < /dev/null) "$who" "$who" |
  git hash-object -w -t commit --stdin) &&
for ref in heads/main heads/sub/x remotes/o/main tags/t stash stashed \
  notes/commits original/x; do
  mkdir -p .git/refs/$(dirname $ref) && echo $id > .git/refs/$ref
done
`
// c1 and c2, then l1 and l2 on left, r1 and r2 on main, a second apart, and a
// history of its own on other, both its commits at second 0.
const SIDES = String.raw`
git init -q -b main /repo && cd /repo &&
t=$(git hash-object -w -t tree --stdin < /dev/null) &&
c() {
  { printf 'tree %s\n' $t; [ -z "$3" ] || printf 'parent %s\n' $3
    printf 'author A <a@example.com> %s +0000\n' $2
    printf 'committer A <a@example.com> %s +0000\n\n%s\n' $2 $1
  } | git hash-object -w -t commit --stdin
} &&
base=$(c c2 2 $(c c1 1)) &&
c l2 4 $(c l1 3 $base) > .git/refs/heads/left &&
c r2 6 $(c r1 5 $base) > .git/refs/heads/main &&
c a2 0 $(c a1 0) > .git/refs/heads/other
`

type Answer = [number, string, string]

/**
 * The exit code, the words printed and the error of git lines run in the
 * repository a shell line builds at /repo.
 */
async function answers(setup: string, lines: readonly string[]): Promise<Record<string, Answer>> {
  const ws = new Workspace({ '/repo': new RAMVFS() }, { mode: MountMode.WRITE })
  ws.registerCli('git', GIT)
  const run = async (line: string): Promise<Answer> => {
    const done = await ws.shell(line)
    const text = new TextDecoder()
    const words = text.decode(done.stdout).split(/\s+/).filter(Boolean)
    return [done.exitCode, words.join(' '), text.decode(done.stderr)]
  }
  expect(await run(setup)).toEqual([0, '', ''])
  const out: Record<string, Answer> = {}
  for (const line of lines) out[line] = await run(`git -C /repo ${line}`)
  await ws.close()
  return out
}

/** Check that git lines print these words in the repository a shell line builds. */
async function prints(setup: string, asked: Readonly<Record<string, string>>): Promise<void> {
  const right = Object.entries(asked).map(([line, words]) => [line, [0, words, '']])
  expect(await answers(setup, Object.keys(asked))).toEqual(Object.fromEntries(right))
}

// Commits of the same second print in the order the walk was given them, so
// this is where each line starts (git 2.50.1).
it('starts --all from the refs by name and HEAD last', async () => {
  await prints(ONE_SECOND, {
    'log --format=%s --all': 'b1 m1 z1 r1 a1 t1 d1 c1 c0',
    'log --format=%s --all main': 'b1 m1 z1 r1 a1 t1 d1 c1 c0',
    'log --format=%s z --all': 'z1 b1 m1 r1 a1 t1 d1 c1 c0',
    'log --format=%s --all b~2': 'b1 m1 z1 r1 a1 t1 d1 c0 c1',
    'log --format=%s b~2 --all': 'c0 b1 m1 z1 r1 a1 t1 d1 c1',
    'log --format=%s --reverse --all': 'c0 c1 d1 t1 a1 r1 z1 m1 b1',
    'log --format=%s --topo-order --all': 'b1 m1 z1 r1 a1 t1 d1 c1 c0',
    'log --format=%s --date-order --all': 'b1 m1 z1 r1 a1 t1 d1 c1 c0',
    [`rev-list ${SUBJECTS} --all`]: 'b1 m1 z1 r1 a1 t1 d1 c1 c0',
    [`rev-list ${SUBJECTS} z --all`]: 'z1 b1 m1 r1 a1 t1 d1 c1 c0',
    'shortlog --all': 'A (9): c0 c1 d1 t1 a1 r1 z1 m1 b1',
  })
})

it('needs no commit at HEAD for --all', async () => {
  await prints(`${ONE_SECOND}echo 'ref: refs/heads/new' > .git/HEAD\n`, {
    'log --format=%s --all': 'b1 m1 z1 r1 a1 t1 c1 c0',
  })
})

it('ends --all with the HEADs of the other checkouts', async () => {
  await prints(ONE_SECOND + LINKED, {
    'log --format=%s --all': 'b1 m1 z1 r1 a1 t1 d1 x1 x2 c1 c0',
    [`rev-list ${SUBJECTS} --all`]: 'b1 m1 z1 r1 a1 t1 d1 x1 x2 c1 c0',
    'shortlog --all': 'A (11): c0 c1 x2 x1 d1 t1 a1 r1 z1 m1 b1',
    // Its own HEAD, the main checkout's, then the other linked one's.
    '--git-dir=/repo/.git/worktrees/two log --format=%s --all': 'b1 m1 z1 r1 a1 t1 x2 d1 x1 c1 c0',
  })
})

it.each(['refs/heads/lost', 'worktrees/one/HEAD'])(
  'stops --all at %s with its object missing, and labels nothing by it',
  async (ref) => {
    const lost = `echo ${'1'.repeat(40)} > .git/${ref}\n`
    const label = 'log -1 --format=%D main'
    expect(await answers(ONE_SECOND + LINKED + lost, ['log --all', label])).toEqual({
      'log --all': [128, '', `fatal: bad object ${ref}\n`],
      [label]: [0, 'main', ''],
    })
  },
)

it('labels the refs git labels in log', async () => {
  const usual = 'HEAD -> main, tag: t, refs/stash, o/main, sub/x'
  const rest = 'tag: t, refs/stashed, refs/stash, o/main, refs/original/x, '
  const every = `HEAD -> main, ${rest}refs/notes/commits, sub/x`
  await prints(LABELS, {
    'log --format=%D': usual,
    'log --format=%D --decorate=full':
      'HEAD -> refs/heads/main, tag: refs/tags/t, refs/stash, refs/remotes/o/main, refs/heads/sub/x',
    'show -s --format=%D': usual,
    'rev-list --no-commit-header --format=%D HEAD': every,
    '-c log.initialDecorationSet=all log --format=%D': every,
    '-c log.initialDecorationSet=none log --format=%D': usual,
    // Naming what to leave out labels all the rest.
    '-c log.excludeDecoration=refs/notes log --format=%D': `HEAD -> main, ${rest}sub/x`,
    '-c log.excludeDecoration=heads/ log --format=%D': `HEAD, ${rest}refs/notes/commits`,
    "-c log.excludeDecoration='refs/*/x' log --format=%D":
      'HEAD -> main, tag: t, refs/stashed, refs/stash, o/main, refs/notes/commits',
    '-c log.excludeDecoration=HEAD log --format=%D': `${rest}refs/notes/commits, sub/x, main`,
  })
})

it.each([
  ['refs/heads/one', 'HEAD -> main, tag: t, refs/stash, o/main, two, sub/x, one'],
  ['refs/remotes/o/main', 'HEAD, tag: t, refs/stash, o/main, two, sub/x, one, main'],
])('labels a HEAD on %s with the branch its chain ends at', async (head, label) => {
  const chain = `
echo 'ref: refs/heads/main' > .git/refs/heads/two
echo 'ref: refs/heads/two' > .git/refs/heads/one
echo 'ref: ${head}' > .git/HEAD
`
  await prints(LABELS + chain, { 'log --format=%D': label })
})

it('marks the sides of a symmetric range with %m', async () => {
  const marks = '--format=%m%s'
  await prints(SIDES, {
    [`log ${marks} left...main`]: '>r2 >r1 <l2 <l1',
    [`log ${marks} ...left`]: '<r2 <r1 >l2 >l1',
    [`log ${marks} --all left...main`]: '>r2 >r1 <l2 <l1 >a2 >a1',
    [`log ${marks} --stat left...main`]: '>r2 >r1 <l2 <l1',
    [`log ${marks} --boundary left...main`]: '>r2 >r1 <l2 <l1 -c2',
    [`log ${marks} --boundary left..main`]: '>r2 >r1 -c2',
    [`log ${marks} --graph --boundary left...main`]: '* >r2 * >r1 | * <l2 | * <l1 |/ o -c2',
    [`rev-list --no-commit-header ${marks} left...main`]: '>r2 >r1 <l2 <l1',
    [`show -s ${marks} left`]: '>l2',
    'log -1 --format=%%m%m left...main': '%m>',
    // The left end reaches a1 after a1 printed, unless all wait.
    [`log ${marks} other~1 other...main`]: '>r2 >r1 >c2 >c1 >a1 <a2',
    [`log ${marks} --reverse other~1 other...main`]: '<a2 <a1 >c1 >c2 >r1 >r2',
  })
})

// A template prints no mark, and a graph draws it in place of the star (git
// 2.50.1).
it('marks a commit before its id under --left-right', async () => {
  const r2 = '5c49e25'
  const r1 = 'acdffc7ff718b2241943d471bd543a6387c8cf0d'
  await prints(SIDES, {
    'log --left-right --oneline --boundary left...main': `> ${r2} r2 > acdffc7 r1 < aedb783 l2 < 43fa757 l1 - 320510e c2`,
    'log --left-right --oneline --decorate -1 left...main': `> ${r2} (HEAD -> main) r2`,
    'log --left-right --pretty=short -1 main~1...left~2': `commit < ${r1} Author: A <a@example.com> r1`,
    'log --left-right --format=%s left...main': 'r2 r1 l2 l1',
    'log --left-right --graph --boundary --format=%s left...main':
      '> r2 > r1 | < l2 | < l1 |/ o c2',
    'rev-list --left-right --abbrev-commit --boundary left...main': `>${r2} >acdffc7 <aedb783 <43fa757 -320510e`,
    'rev-list --left-right --abbrev-commit --parents -1 main': `>${r2} ${r1}`,
    'rev-list --left-right --abbrev-commit --format=%s -1 main': `commit >${r2} r2`,
    'rev-list --left-right --graph --oneline --boundary left...main': `> ${r2} r2 > acdffc7 r1 | < aedb783 l2 | < 43fa757 l1 |/ o 320510e c2`,
  })
})

// A boundary commit counts on the left when the left end reaches it.
it('counts the two sides apart under --left-right', async () => {
  const sides = {
    'left...main': '2 2',
    'left..main': '0 2',
    main: '0 4',
    'left...left': '0 0',
    'left...main main...left': '4 0',
    '-3 left...main': '1 2',
    '--quiet left...main': '0 0',
    '--boundary left...main': '3 2',
    '--boundary left..main': '0 3',
    '--left-only left...main': '2 0',
  }
  const asked = Object.entries(sides).map(([line, counts]) => [
    `rev-list --left-right --count ${line}`,
    counts,
  ])
  await prints(SIDES, Object.fromEntries(asked) as Record<string, string>)
})

// One it leaves out is not a boundary, and only the whole walk tells which side
// a commit is on (git 2.50.1).
it('leaves out the commits of the other side', async () => {
  await prints(SIDES, {
    'log --left-only --format=%s left...main': 'l2 l1',
    'log --right-only --format=%s left...main': 'r2 r1',
    'log --left-only --format=%s main': '',
    'log --right-only --format=%s main': 'r2 r1 c2 c1',
    'log --left-only -1 --format=%s left...main': 'l2',
    'log --right-only --reverse --format=%s left...main': 'r1 r2',
    'log --left-only --graph --format=%s left...main': '* l2 * l1',
    'log --left-only --format=%m%s other~1 other...main': '<a1 <a2',
    'log --right-only --boundary --format=%m%s left...main --all': '>r2 >r1 >a2 >a1 -c2',
    'rev-list --left-only --boundary --count left...main': '3',
    'shortlog --left-only left...main': 'A (2): l1 l2',
  })
})

// git stops at the second of them and names it first (git 2.50.1).
it('refuses the two one-side options together', async () => {
  const left = "options '--right-only' and '--left-only'"
  const right = "options '--left-only' and '--right-only/--cherry'"
  const asked = {
    'log --left-only --right-only main': left,
    'log --left-only --right-only --left-only main': left,
    'log --right-only --left-only main': right,
    'rev-list --right-only --left-only main': right,
  }
  const refused = Object.entries(asked).map(([line, names]) => [
    line,
    [128, '', `fatal: ${names} cannot be used together\n`],
  ])
  expect(await answers(SIDES, Object.keys(asked))).toEqual(Object.fromEntries(refused))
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
