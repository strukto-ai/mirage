import { describe, expect, it } from 'vitest'
import { type ByteSource, materialize } from '../../io/types.ts'
import type { Policy } from '../../policy/base.ts'
import { Limit, MountMode } from '../../types.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import { Workspace } from '../workspace/workspace.ts'
import { argsBytes, entryBytes } from './budget.ts'
import { MAX_ENV } from './constants.ts'
import { ShellArray } from '../../shell/array.ts'
import {
  BASH_VERSINFO,
  BASH_VERSION,
  DEFAULT_PATH,
  SHLVL,
  VERSION_PARTS,
  VERSION_TEXT,
} from '../../shell/constants.ts'

const DEC = new TextDecoder()

// The max_env these lines run under: 188 bytes for what each line grows,
// past the variables every shell starts with (`seedShell`, and the PATH and
// HOME a session is made with).
const LIMIT =
  188 +
  entryBytes(BASH_VERSION, VERSION_TEXT) +
  entryBytes(BASH_VERSINFO, new ShellArray(VERSION_PARTS.map((part, i) => [i, part]))) +
  entryBytes(SHLVL, '1') +
  entryBytes('PATH', DEFAULT_PATH) +
  entryBytes('HOME', '/root')

async function run(
  line: string,
  maxEnv: number | string | null = LIMIT,
  policies: readonly Policy[] = [],
): Promise<[string, string, number]> {
  const ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.WRITE, maxEnv, policies })
  try {
    const io = await ws.shell(line)
    return [DEC.decode(io.stdout), DEC.decode(await materialize(io.stderr)), io.exitCode]
  } finally {
    await ws.close()
  }
}

/** A store whose files go on for ever. */
class EndlessVFS extends RAMVFS {
  override read(): Promise<ByteSource> {
    return Promise.resolve(
      (async function* () {
        for (;;) {
          await new Promise((resolve) => setImmediate(resolve))
          yield new Uint8Array(1024).fill(120)
        }
      })(),
    )
  }
}

describe('max_env', () => {
  it('counts each entry in UTF-8 bytes', () => {
    expect(entryBytes('a', 'é')).toBe(3)
    expect(argsBytes(['ab', 'c'])).toBe(5)
    expect(argsBytes([''])).toBe(1)
    expect(
      entryBytes(
        'a',
        new ShellArray([
          [0, 'xy'],
          [2, 'z'],
        ]),
      ),
    ).toBe(6)
    expect(entryBytes('m', { k: 'vv' })).toBe(5)
  })

  it('stops the line at a variable that doubles past it', async () => {
    const [out, err, code] = await run('x=a; while :; do x=$x$x; done; echo after')
    expect([out, code]).toEqual(['', 2])
    expect(err).toBe(
      `bash: xmalloc: cannot allocate 257 bytes (past max_env of ${String(LIMIT)} bytes, a mirage workspace setting)\n`,
    )
  })

  it('counts functions, aliases and positional parameters too', async () => {
    const body = 'x'.repeat(300)
    for (const line of [`f() { echo ${body}; }`, `alias a='${body}'`, `set -- ${body}`]) {
      const [, err, code] = await run(`${line}; echo after`)
      expect(code).toBe(2)
      expect(err).toContain(`past max_env of ${String(LIMIT)} bytes`)
    }
  })

  it('ends a subshell alone, and the variable keeps its value', async () => {
    const [out, , code] = await run('x=ab; (x=$(printf %0300d 0); echo no); echo sub=$? ${#x}')
    expect([out, code]).toEqual(['sub=2 2\n', 0])
  })

  it.each([
    'x=$(yes)',
    'x="a$(yes)"',
    'x=`yes`',
    'x=${y:-$(yes)}',
    'x="a${y-b${HOME:+$(yes)}}"',
    ': ${x:=$(yes)}',
    'echo ${x=$(yes)}',
  ])('ends a substitution once its value is past it: %s', async (line) => {
    // `yes` writes until its reader goes.
    const [out, err, code] = await run(`${line}; echo after`)
    expect([out, code]).toEqual(['', 2])
    expect(err).toBe(
      `bash: xmalloc: cannot allocate ${String(LIMIT + 1)} bytes (past max_env of ${String(LIMIT)} bytes, a mirage workspace setting)\n`,
    )
  })

  it.each(['x=$(<log)', 'x=$(cat log)', 'x=$(echo a; yes)'])(
    'stops what an endless value is made from: %s',
    async (line) => {
      const cases: [Policy[], number, string][] = [
        [[], 2, 'bash: xmalloc: cannot allocate'],
        // A policy may cut the value to fit, so it goes on while memory lasts.
        [[{ postExecute: () => null }], 1, 'line: memory exhausted'],
      ]
      for (const [policies, code, said] of cases) {
        const far = new EndlessVFS()
        far.store.files.set('/log', new Uint8Array([120]))
        const options = { maxEnv: LIMIT, maxMemory: 1 << 20, policies }
        const ws = new Workspace({ '/far': far }, options)
        try {
          const io = await ws.shell(`cd /far; ${line}; echo after`)
          expect([io.stdoutText, io.exitCode]).toEqual(['', code])
          expect(io.stderrText).toContain(said)
        } finally {
          await ws.close()
        }
      }
    },
  )

  it.each(['x=$(</f)', 'x=$(cat /f)', 'x=$(yes | head -n 5000)'])(
    'has a policy judge a value before it does: %s',
    async (line) => {
      const cases: [ReturnType<NonNullable<Policy['postExecute']>>, string, string][] = [
        [new Limit({ maxLines: 2 }), '[y\ny] 0\n', 'output truncated at limit (2 lines)'],
        [{ kind: 'deny', reason: 'too long' }, '[] 126\n', 'Permission denied'],
        [null, '', 'bash: xmalloc: cannot allocate'],
      ]
      for (const [answer, shown, said] of cases) {
        const policy: Policy = {
          postExecute: ({ output }) => (output.byteLength > LIMIT ? answer : null),
        }
        const typed = `yes | head -n 5000 > /f; ${line}; echo "[$x] $?"`
        const [out, err] = await run(typed, LIMIT, [policy])
        expect(out).toBe(shown)
        expect(err).toContain(said)
      }
    },
  )

  it.each(['x=$(echo a; echo b)', "printf 'a\\nb\\n' > /f; x=$(</f)"])(
    'shows a policy a substitution whole: %s',
    async (line) => {
      const seen: string[] = []
      const judge: Policy = {
        postExecute: ({ output }) => {
          seen.push(DEC.decode(output))
          return null
        },
      }
      const [out] = await run(`${line}; echo "[$x]"`, LIMIT, [judge])
      expect(out).toBe('[a\nb]\n')
      expect(seen).toEqual(['a\nb\n', '[a\nb]\n'])
    },
  )

  it.each<[string, Policy[]]>([
    ['as it runs', []],
    // One that looks at a line's output, which is held whole for it.
    ['once a policy has seen it', [{ postExecute: () => null }]],
  ])('shows what a refused substitution said first, %s', async (_when, policies) => {
    const line = 'x=$(echo why >&2; yes | head -n 5000); echo after'
    const [, err, code] = await run(line, LIMIT, policies)
    expect(code).toBe(2)
    expect(err.startsWith('why\nbash: xmalloc: ')).toBe(true)
  })

  it.each([
    '$(yes | head -c 2000000 >&2)',
    // With its value, and with what the substitutions before it said.
    '$(yes | head -c 600000 >&2; yes | head -c 600000)',
    '$(yes | head -c 600000 >&2)$(yes | head -c 600000 >&2)',
  ])('counts what a substitution says against max_memory: %s', async (said) => {
    // It goes out as it is written, and the statement's record keeps it.
    const ws = new Workspace({ '/': new RAMVFS() }, { maxMemory: 1 << 20 })
    try {
      const io = await ws.shell(`{ : ${said}; } 2>/dev/null; echo after`)
      expect([io.stdoutText, io.stderrText, io.exitCode]).toEqual([
        '',
        'line: memory exhausted\n',
        1,
      ])
    } finally {
      await ws.close()
    }
  })

  it.each([
    // Neither the newlines it ends in nor its NUL bytes are its value.
    ["x=$(yes '' | head -n 5000); echo ${#x}", '0\n'],
    ['x=$(head -c 5000 /dev/zero 2>&1); echo ${#x}', '0\n'],
    // A word that is not a variable's value has no such limit.
    ['echo "$(yes | head -n 5000)" | wc -l', '5000\n'],
    ['echo "${y:-$(yes | head -n 5000)}" | wc -l', '5000\n'],
    ['x=${HOME#$(yes | head -n 5000)}; echo $x', '/root\n'],
  ])("counts only a variable's value: %s", async (line, said) => {
    const [out, , code] = await run(line)
    expect([out, code]).toEqual([said, 0])
  })

  it('lets the state grow when lifted', async () => {
    const [out, , code] = await run(
      'x=a; for i in 1 2 3 4 5 6 7 8 9 10; do x=$x$x; done; echo ${#x}',
      null,
    )
    expect([out, code]).toEqual(['1024\n', 0])
    expect(MAX_ENV).toBe(1 << 21)
  })

  it('counts fresh names that hold no value', async () => {
    const names = Array.from({ length: 100 }, (_, i) => `n${String(i)}`)
    for (const line of [
      `alias ${names.map((name) => `${name}=`).join(' ')};`,
      `export ${names.join(' ')};`,
    ]) {
      const [, err, code] = await run(`${line} echo after`)
      expect(code).toBe(2)
      expect(err).toContain(`past max_env of ${String(LIMIT)} bytes`)
    }
  })

  it('counts the arguments a call or source passes', async () => {
    for (const line of [
      'FUNCNEST=30; f() { f "$@" "$@"; }; f aaaaaaaa',
      `FUNCNEST=30; f() { f "$@" "$@"; }; f ''`,
      `echo 'source /s "$@" "$@"' > /s; source /s aaaaaaaa`,
      `set -- aaaaaaaa; echo 'source /s' > /s; source /s`,
    ]) {
      const [, err, code] = await run(line)
      expect(code).toBe(2)
      expect(err).toContain(`past max_env of ${String(LIMIT)} bytes`)
    }
  })

  it("counts a nested shell's arguments, and the nested shell dies alone", async () => {
    const refused = await run(`bash -c 'set -- $(seq 1 100)'; echo rc=$?`)
    expect(refused).toEqual([
      'rc=2\n',
      `bash: xmalloc: cannot allocate 292 bytes (past max_env of ${String(LIMIT)} bytes, a mirage workspace setting)\n`,
      0,
    ])
    expect(await run('bash -c : _ $(seq 1 100); echo rc=$?')).toEqual(refused)
    const [kept, , keptCode] = await run('set -- p q; bash -c : _ $(seq 1 100); echo rc=$? $# $1')
    expect([kept, keptCode]).toEqual(['rc=2 2 p\n', 0])
    const [out, err, code] = await run(
      `echo '[ $# -ge 100 ] && { echo reached; exit; }; bash /x.sh "$@" "$@"' > /x.sh; bash /x.sh aaaaaaaa; echo rc=$?`,
    )
    expect([out, code]).toEqual(['rc=2\n', 0])
    expect(err).toContain(`past max_env of ${String(LIMIT)} bytes`)
  })

  it('counts a prefix assignment', async () => {
    for (const [line, bytes] of [
      [
        'f() { [ ${#X} -ge 1000 ] && { echo reached; return; }; X="$X$X" f; }; X=aaaaaaaa f; echo after',
        65,
      ],
      ['X=$(seq 1 100) eval :; echo after', 292],
    ] as const) {
      expect(await run(line)).toEqual([
        '',
        `bash: xmalloc: cannot allocate ${String(bytes)} bytes (past max_env of ${String(LIMIT)} bytes, a mirage workspace setting)\n`,
        2,
      ])
    }
  })

  it('counts the value a prefix sets aside', async () => {
    for (const [line, bytes] of [
      [`X=$(printf %0100d 0); X= eval 'Y=$(printf %0100d 0)'; echo after`, 101],
      ['X=$(printf %0100d 0); f() { Y=$(printf %0100d 0); }; X= f; echo after', 101],
      ['X=$(printf %0100d 0); X=$(printf %099d 0) eval :; echo after', 100],
    ] as const) {
      expect(await run(line)).toEqual([
        '',
        `bash: xmalloc: cannot allocate ${String(bytes)} bytes (past max_env of ${String(LIMIT)} bytes, a mirage workspace setting)\n`,
        2,
      ])
    }
  })

  it('counts the record a global declaration reaches past a prefix once', async () => {
    const [out, , code] = await run(
      'X=$(printf %0100d 0); f() { declare -g X=$(printf %0150d 0); }; X= f; echo ${#X}',
      LIMIT + 100,
    )
    expect([out, code]).toEqual(['150\n', 0])
  })

  it('counts the prefix value a global declaration holds aside', async () => {
    const [out, err, code] = await run(
      'f() { declare -g X=1 Y=$(printf %0100d 0); }; X=$(printf %0100d 0) f; echo after',
    )
    expect([out, code]).toEqual(['', 2])
    expect(err).toContain(`past max_env of ${String(LIMIT)} bytes`)
  })

  it('counts the global while arithmetic a global declaration runs steps back', async () => {
    const [out, err, code] = await run(
      `X=$(printf %0100d 0); Y=11; f() { declare -gi Y='Z=1234567890123456789,0' X; }; X= f; echo after`,
    )
    expect([out, code]).toEqual(['', 2])
    expect(err).toContain(`past max_env of ${String(LIMIT)} bytes`)
  })

  it('stops counting the set-aside value once the prefix is restored', async () => {
    const [out, , code] = await run('X=$(printf %0100d 0); X= eval :; Y=$(printf %040d 0); echo ok')
    expect([out, code]).toEqual(['ok\n', 0])
  })

  it('runs a nested shell and a prefix under it', async () => {
    const [out, , code] = await run(
      `set -- p q; bash -c 'echo $# $1' _ a b c; echo $# $1; f() { bash -c 'echo $#' _ a b; echo $#; }; f x y z; X=ab bash -c 'echo $X'; X=cd eval 'echo $X'; echo \${X-unset}`,
    )
    expect([out, code]).toEqual(['3 a\n2 p\n2\n3\nab\ncd\nunset\n', 0])
  })

  it('leaves no value behind from a refused prefix', async () => {
    const ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.WRITE, maxEnv: 200 })
    try {
      await ws.shell('A=1 B=$(seq 1 100) eval :')
      const io = await ws.shell('echo ${A-unset} ${B-unset}')
      expect(DEC.decode(io.stdout)).toBe('unset unset\n')
    } finally {
      await ws.close()
    }
  })

  it("counts a function's own parameters", async () => {
    const [out, , code] = await run(
      '(f() { set -- a; while :; do set -- $1$1; done; }; f); echo rc=$?',
    )
    expect([out, code]).toEqual(['rc=2\n', 0])
  })

  it('refuses a session that would start past it', async () => {
    expect(
      () => new Workspace({ '/': new RAMVFS() }, { env: { X: 'x'.repeat(300) }, maxEnv: 200 }),
    ).toThrow('past max_env of 200 bytes')
    const ws = new Workspace(
      { '/': new RAMVFS() },
      { maxEnv: 200, profiles: { big: { env: { X: 'x'.repeat(300) } } } },
    )
    try {
      expect(() => ws.createSession('agent', { profile: 'big' })).toThrow(
        'past max_env of 200 bytes',
      )
      expect(ws.listSessions().map((s) => s.sessionId)).not.toContain('agent')
    } finally {
      await ws.close()
    }
  })
})
