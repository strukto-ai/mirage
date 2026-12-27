import { expect, it } from 'vitest'
import { TOPIC, answers, tells } from '../../../../../tests/fixtures/git_lines.ts'

const SEPARATE =
  "Use '--' to separate paths from revisions, like this:\n" +
  "'git <command> [<revision>...] -- [<file>...]'\n"

// A merge has to differ from every parent at the paths, not all at one path,
// unless it is diffed against each or the first alone.
it('leaves out a commit its paths do not touch', async () => {
  await tells(TOPIC, {
    'show -s --format=%s main -- d': '',
    'show --format=%s --name-only main -- m': 'c3 m',
    'show -s --format=%s main~1 -- d': '',
    'show -s --format=%s main~1 -- d m': 'mg',
    'show -m --format=%s --name-only main~1 -- d': 'mg d/h',
    'show --first-parent -s --format=%s main~1 -- d': 'mg',
    'show --first-parent -s --format=%s main~1 -- m': '',
    // What has no history has no paths to miss either.
    'show main:d -- m': 'tree main:d h',
    'show blob -- d': '1',
  })
})

it('walks a range as log does', async () => {
  await tells(TOPIC, {
    'show -s --format=%m%s v1..main': '>c3 >mg >t1 >c2',
    'show -s --format=%m%s topic~1...origin/main': '>c2',
    'show -s --format=%s main ^v1': 'c3 mg t1 c2',
    'show --format=%s --name-only v1..main -- d': 't1 d/h',
    'show -s --format=%s blob main~1..main': 'c3',
    'show -s --format=%s main..main': '',
    // Histories with nothing in common hide nothing, so both ends are
    // shown as named.
    'show -s --format=%s main...alone': 'c3 alone',
    'show -s --format=%s main~1^@': 'c2 t1',
  })
})
it('reads its words as log does', async () => {
  const ambiguous = (word: string, why: string): [number, string, string] => [
    128,
    '',
    `fatal: ambiguous argument '${word}': ${why}\n${SEPARATE}`,
  ]
  await tells(TOPIC, {
    'show --format=%s --name-only main m': 'c3 m',
    'show --format=%s --name-only m': 'c3 m',
    'show -s --format=%s topic --': 't1',
    'show -s --format=%s topic': ambiguous('topic', 'both revision and filename'),
    'show -s --format=%s main nosuch': ambiguous(
      'nosuch',
      'unknown revision or path not in the working tree.',
    ),
    'show main d nosuch': [
      128,
      '',
      'fatal: nosuch: no such path in the working tree.\n' +
        "Use 'git <command> -- <path>...' to specify paths that do not exist locally.\n",
    ],
    'show main:nosuch --': [128, '', "fatal: bad revision 'main:nosuch'\n"],
  })
})

it('takes the options of log', async () => {
  await tells(TOPIC, {
    'show -s --format=%s --branches': 'again alone c3 t1',
    'show -s --format=%s --all': 'again alone c3 t1 c2 1 c1',
    'show -s --format=%s --exclude=alone --branches': 'again c3 t1',
    'show -s --format=%s --tags': '1 c1',
    'show -s --format=%s --skip=1 main main~1^2 alone': 't1 alone',
    'show -s --format=%s --grep=c main blob alone v1': 'c3 1 c1',
    'show -s --format=%s --merges --branches': 'again',
    'show -s --format=%s v1 main~1..main --no-walk': 'c1 c3',
    'show -s --format=%s main main~1^! --no-walk': 'c3 mg',
    'show -s --format=%m%s --boundary main': '>c3 -mg',
    'show --format=%s --name-only -S3 main main~1^2': 'c3 m',
    // A count and --do-walk make it a walk, which leaves out the blob.
    'show -s --format=%s -2 blob main': 'c3 mg',
    'show -s --format=%s --do-walk main~1': 'mg t1 c2 c1',
    'show -s --format=%s --not v1 --not main': 'c3 mg t1 c2',
    // Hiding a file does too, though it hides no commit.
    'show -s --format=%s main~1 ^blob': 'mg t1 c2 c1',
    // What is hidden twice is shown.
    'show -s --format=%s --not ^main': 'c3',
    'show -s --format=%s --not main': '',
    'show -s --format=%s --not ^blob ^v1 --not alone': '1 c1 alone',
    'show -s --format=%s --not ^main ^main~1^@': 'c3 c2 t1',
    // Only the first commit named has its boundary with it.
    'show -s --format=%m%s --boundary --reverse main': '-mg >c3',
    'show -s --format=%m%s --boundary main~1 main': '>mg -t1 -c2 >c3',
    'show -s --format=%m%s --boundary main main~1': '>c3 -mg -mg',
    'show -s --format=%m%s --boundary main main': '>c3 -mg',
    'show -s --format=%m%s --boundary main...alone': '<c3 -mg >alone',
    'show -s --format=%m%s --boundary --grep=c1 main alone': '>alone',
    'show --graph main': [
      128,
      '',
      "fatal: options '--no-walk' and '--graph' cannot be used together\n",
    ],
    'show --max-parents main': [128, '', 'fatal: unrecognized argument: --max-parents\n'],
    'show -n': [128, '', 'error: -n requires an argument\n'],
    'show --not ^^main': [128, '', "fatal: bad revision '^^main'\n"],
  })
})

it('names what a revision holds by a path from here', async () => {
  const refused = (message: string): [number, string, string] => [128, '', `fatal: ${message}\n`]
  await tells(
    TOPIC,
    {
      'show main:./h': '2',
      'show main:../m': '3',
      'show main:../': 'tree main:../ d/ m',
      'show :./h': '2',
      'cat-file -p :0:../m': '3',
      'show main:h': refused(
        "path 'd/h' exists, but not 'h'\nhint: Did you mean 'main:d/h' aka 'main:./h'?",
      ),
      'show :h': refused(
        "path 'd/h' is in the index, but not 'h'\nhint: Did you mean ':0:d/h' aka ':0:./h'?",
      ),
      // cat-file gives no such hint.
      'cat-file -p main:h': refused("path 'h' does not exist in 'main'"),
      'show main:./new': refused("path 'd/new' exists on disk, but not in 'main'"),
      'show :./new': [
        128,
        '',
        "fatal: ambiguous argument ':./new': unknown revision or path not in the working tree.\n" +
          SEPARATE,
      ],
      'show main:../../x': refused("'../../x' is outside repository at '/repo'"),
    },
    '/repo/d',
  )
  const line = 'show main:./h'
  expect(await answers(TOPIC, [line], '/repo/.git')).toEqual({
    [line]: refused("relative path syntax can't be used outside working tree"),
  })
})
