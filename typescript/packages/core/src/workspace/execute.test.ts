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

import { describe, expect, it, vi } from 'vitest'
import { CLI, CLIHandler } from '../commands/cli/types.ts'
import { command } from '../commands/registry.ts'
import { CommandSpec } from '../commands/spec/types.ts'
import { IOResult, type ByteSource } from '../io/types.ts'
import type { VfsContext } from '../policy/types.ts'
import { RAMVFS } from '../vfs/ram/ram.ts'
import { MountMode } from '../types.ts'
import { Workspace } from './workspace/workspace.ts'

function buildWorkspace(): { ws: Workspace; ram: RAMVFS } {
  const ram = new RAMVFS()
  const ws = new Workspace({ '/ram': ram }, { mode: MountMode.WRITE })
  return { ws, ram }
}

describe('Workspace.shell', () => {
  it('runs the `true` shell builtin with exit 0', async () => {
    const { ws } = buildWorkspace()
    const res = await ws.shell('true')
    expect(res.exitCode).toBe(0)
    expect(new TextDecoder().decode(res.stdout)).toBe('')
    await ws.close()
  })

  it('runs the `false` shell builtin with exit 1', async () => {
    const { ws } = buildWorkspace()
    const res = await ws.shell('false')
    expect(res.exitCode).toBe(1)
    await ws.close()
  })

  it('readonly registers a bare name and an array assignment', async () => {
    const { ws } = buildWorkspace()
    const res = await ws.shell('RO=1; readonly RO; RO=2')
    expect(res.exitCode).toBe(1)
    expect(new TextDecoder().decode(res.stderr)).toBe('bash: line 1: RO: readonly variable\n')
    const res2 = await ws.shell("readonly -a RA=(x y); unset 'RA[1]'; echo rc=$?")
    expect(new TextDecoder().decode(res2.stdout)).toBe('rc=1\n')
    expect(new TextDecoder().decode(res2.stderr)).toBe(
      'bash: line 1: unset: RA: cannot unset: readonly variable\n',
    )
    await ws.close()
  })

  it("source positional args keep the operand's spelling", async () => {
    const { ws } = buildWorkspace()
    await ws.shell("printf 'echo a1=$1\\n' > /ram/s.sh")
    // A path-looking argument stays as typed, not resolved.
    const res = await ws.shell('cd /ram && source /ram/s.sh ./sub/x.txt')
    expect(new TextDecoder().decode(res.stdout)).toBe('a1=./sub/x.txt\n')
    await ws.close()
  })

  it('runs `pwd` and prints /', async () => {
    const { ws } = buildWorkspace()
    const res = await ws.shell('pwd')
    expect(res.exitCode).toBe(0)
    expect(new TextDecoder().decode(res.stdout)).toBe('/\n')
    await ws.close()
  })

  it('runs `echo hello` and prints hello', async () => {
    const { ws } = buildWorkspace()
    const res = await ws.shell('echo hello')
    expect(res.exitCode).toBe(0)
    expect(new TextDecoder().decode(res.stdout)).toBe('hello\n')
    await ws.close()
  })

  it('chains commands with &&', async () => {
    const { ws } = buildWorkspace()
    const res = await ws.shell('true && echo ok')
    expect(res.exitCode).toBe(0)
    expect(new TextDecoder().decode(res.stdout)).toBe('ok\n')
    await ws.close()
  })

  it('short-circuits on && after a non-zero exit', async () => {
    const { ws } = buildWorkspace()
    const res = await ws.shell('false && echo skipped')
    expect(res.exitCode).toBe(1)
    expect(new TextDecoder().decode(res.stdout)).toBe('')
    await ws.close()
  })

  it('chains commands with || on failure', async () => {
    const { ws } = buildWorkspace()
    const res = await ws.shell('false || echo recovered')
    expect(res.exitCode).toBe(0)
    expect(new TextDecoder().decode(res.stdout)).toBe('recovered\n')
    await ws.close()
  })

  it('runs `cat` against a file on RAM mount', async () => {
    const { ws, ram } = buildWorkspace()
    ram.store.files.set('/x.txt', new TextEncoder().encode('hello world'))
    const res = await ws.shell('cat /ram/x.txt')
    expect(res.exitCode).toBe(0)
    expect(new TextDecoder().decode(res.stdout)).toBe('hello world')
    await ws.close()
  })

  it('runs `cat` on multiple files and concatenates', async () => {
    const { ws, ram } = buildWorkspace()
    ram.store.files.set('/a.txt', new TextEncoder().encode('aa\n'))
    ram.store.files.set('/b.txt', new TextEncoder().encode('bb\n'))
    const res = await ws.shell('cat /ram/a.txt /ram/b.txt')
    expect(new TextDecoder().decode(res.stdout)).toBe('aa\nbb\n')
    await ws.close()
  })

  it('runs `head -n 1`', async () => {
    const { ws, ram } = buildWorkspace()
    ram.store.files.set('/x.txt', new TextEncoder().encode('line1\nline2\nline3\n'))
    const res = await ws.shell('head -n 1 /ram/x.txt')
    expect(new TextDecoder().decode(res.stdout)).toBe('line1\n')
    await ws.close()
  })

  it('runs `tail -n 1`', async () => {
    const { ws, ram } = buildWorkspace()
    ram.store.files.set('/x.txt', new TextEncoder().encode('line1\nline2\nline3\n'))
    const res = await ws.shell('tail -n 1 /ram/x.txt')
    expect(new TextDecoder().decode(res.stdout)).toBe('line3\n')
    await ws.close()
  })

  it('runs `wc -l` on a file', async () => {
    const { ws, ram } = buildWorkspace()
    ram.store.files.set('/x.txt', new TextEncoder().encode('a\nb\nc\n'))
    const res = await ws.shell('wc -l /ram/x.txt')
    expect(res.exitCode).toBe(0)
    expect(new TextDecoder().decode(res.stdout)).toMatch(/^3 /)
    await ws.close()
  })

  it('runs `stat` on a file', async () => {
    const { ws, ram } = buildWorkspace()
    ram.store.files.set('/x.txt', new TextEncoder().encode('abc'))
    const res = await ws.shell('stat /ram/x.txt')
    expect(res.exitCode).toBe(0)
    expect(new TextDecoder().decode(res.stdout)).toMatch(/File: \/ram\/x\.txt\n {2}Size: 3 /)
    await ws.close()
  })

  it('runs `ls` on a directory', async () => {
    const { ws, ram } = buildWorkspace()
    ram.store.files.set('/a.txt', new Uint8Array([1]))
    ram.store.files.set('/b.txt', new Uint8Array([2]))
    const res = await ws.shell('ls /ram/')
    expect(res.exitCode).toBe(0)
    expect(new TextDecoder().decode(res.stdout)).toBe('a.txt\nb.txt\n')
    await ws.close()
  })

  it('pipes cat into wc', async () => {
    const { ws, ram } = buildWorkspace()
    ram.store.files.set('/x.txt', new TextEncoder().encode('a\nb\n'))
    const res = await ws.shell('cat /ram/x.txt | wc -l')
    expect(res.exitCode).toBe(0)
    expect(new TextDecoder().decode(res.stdout)).toMatch(/^2/)
    await ws.close()
  })
})

describe('argv dispatch regressions', () => {
  it('timeout keeps a quoted word as one argument', async () => {
    const { ws } = buildWorkspace()
    const res = await ws.shell("timeout 5 echo 'a  b'")
    expect(new TextDecoder().decode(res.stdout)).toBe('a  b\n')
    await ws.close()
  })

  it('xargs keeps initial args before stdin words (GNU)', async () => {
    const { ws } = buildWorkspace()
    const res = await ws.shell('echo c | xargs echo a b')
    expect(new TextDecoder().decode(res.stdout)).toBe('a b c\n')
    await ws.close()
  })

  it('xargs input words stay literal argv tokens', async () => {
    const { ws } = buildWorkspace()
    const res = await ws.shell("echo '$(echo pwned)' | xargs echo")
    expect(new TextDecoder().decode(res.stdout)).toBe('$(echo pwned)\n')
    await ws.close()
  })

  it('xargs passes an escaped quote in input on as a quote', async () => {
    const { ws } = buildWorkspace()
    const res = await ws.shell(String.raw`echo "don\'t" | xargs echo`)
    expect(new TextDecoder().decode(res.stdout)).toBe("don't\n")
    await ws.close()
  })

  it('xargs -P runs each command in its own fork', async () => {
    const { ws } = buildWorkspace()
    const res = await ws.shell(
      "x=outer; printf 'a\\nb\\nc\\n' | xargs -P3 -I{} sh -c 'x={}; sleep 0.05; echo $x' && echo $x",
    )
    expect(res.exitCode).toBe(0)
    const lines = new TextDecoder().decode(res.stdout).split('\n')
    expect(lines.slice(0, 3).sort()).toEqual(['a', 'b', 'c'])
    expect(lines.slice(3)).toEqual(['outer', ''])
    await ws.close()
  })

  it('runs a command named by a variable', async () => {
    const { ws } = buildWorkspace()
    const res = await ws.shell('E=echo; $E hi')
    expect(new TextDecoder().decode(res.stdout)).toBe('hi\n')
    expect(res.exitCode).toBe(0)
    await ws.close()
  })

  it('runs a quoted command name', async () => {
    const { ws } = buildWorkspace()
    const res = await ws.shell('"echo" hi')
    expect(new TextDecoder().decode(res.stdout)).toBe('hi\n')
    await ws.close()
  })
})

describe('glob rule: resolved by whoever consumes the word, exactly once', () => {
  function seed(ram: RAMVFS): void {
    ram.store.files.set('/notes.txt', new TextEncoder().encode('line1\n'))
    ram.store.files.set('/nums.txt', new TextEncoder().encode('5\n'))
    ram.store.files.set('/words.txt', new TextEncoder().encode('banana\n'))
  }

  it('zero-match glob stays the literal word (bash nullglob off)', async () => {
    const { ws, ram } = buildWorkspace()
    seed(ram)
    const res = await ws.shell('echo /ram/*.nope')
    expect(new TextDecoder().decode(res.stdout)).toBe('/ram/*.nope\n')
    await ws.close()
  })

  it('test -f sees the shell-resolved match, not the pattern', async () => {
    const { ws, ram } = buildWorkspace()
    seed(ram)
    const res = await ws.shell('test -f /ram/note* && echo yes')
    expect(new TextDecoder().decode(res.stdout)).toBe('yes\n')
    await ws.close()
  })

  it('function positional args receive matches, not the pattern', async () => {
    const { ws, ram } = buildWorkspace()
    seed(ram)
    const res = await ws.shell('f() { echo $1 $#; }; f /ram/*.txt')
    expect(new TextDecoder().decode(res.stdout)).toBe('/ram/notes.txt 3\n')
    await ws.close()
  })

  it('ln with multiple expanded sources is a GNU error', async () => {
    const { ws, ram } = buildWorkspace()
    seed(ram)
    const res = await ws.shell('ln -s /ram/*.txt /ram/lnk')
    expect(res.exitCode).toBe(1)
    expect(new TextDecoder().decode(res.stderr)).toContain(': No such file or directory')
    await ws.close()
  })

  it('ln links to the single glob match, not the literal pattern', async () => {
    const { ws, ram } = buildWorkspace()
    seed(ram)
    await ws.shell('ln -s /ram/note* /ram/l2')
    const res = await ws.shell('readlink /ram/l2')
    expect(new TextDecoder().decode(res.stdout)).toBe('/ram/notes.txt\n')
    await ws.close()
  })

  it('unknown command fails 127 without a backend error', async () => {
    const { ws, ram } = buildWorkspace()
    seed(ram)
    const res = await ws.shell('nosuchcmd /ram/*.txt')
    expect(res.exitCode).toBe(127)
    expect(new TextDecoder().decode(res.stderr)).toBe(
      'bash: line 1: nosuchcmd: command not found\n',
    )
    await ws.close()
  })

  it('runs a getopts option-parsing loop', async () => {
    const { ws } = buildWorkspace()
    const res = await ws.shell(
      'set -- -a val -b\n' +
        'while getopts "a:b" opt; do\n' +
        '  case $opt in\n' +
        '    a) echo "a=$OPTARG" ;;\n' +
        '    b) echo "b-set" ;;\n' +
        '  esac\n' +
        'done',
    )
    expect(new TextDecoder().decode(res.stdout)).toBe('a=val\nb-set\n')
    await ws.close()
  })

  it('reparses when OPTIND is reassigned to its current value', async () => {
    const { ws } = buildWorkspace()
    const res = await ws.shell(
      'set -- -ab; getopts ab o; echo "1:$o"; OPTIND=1; getopts ab o; echo "2:$o"',
    )
    expect(new TextDecoder().decode(res.stdout)).toBe('1:a\n2:a\n')
    await ws.close()
  })

  it('does not let a subshell corrupt the parent getopts cursor', async () => {
    const { ws } = buildWorkspace()
    const res = await ws.shell(
      'set -- -ab; OPTIND=1; getopts ab o; (getopts ab o); getopts ab o; echo "$o"',
    )
    expect(new TextDecoder().decode(res.stdout)).toBe('b\n')
    await ws.close()
  })
})

// Shell names are script-controlled, so a name colliding with an
// `Object.prototype` member must behave exactly like any other name:
// session records and lookup tables are null-prototype (ownRecord,
// SPEC_TABLE) and the seams read own entries only. Python's dicts get
// this for free; these pins keep the TypeScript side honest.
describe('Object.prototype-colliding names', () => {
  it('an unknown command named toString is command-not-found, exit 127', async () => {
    const { ws } = buildWorkspace()
    const res = await ws.shell('toString')
    expect(res.exitCode).toBe(127)
    expect(new TextDecoder().decode(res.stderr)).toContain(
      'bash: line 1: toString: command not found',
    )
    await ws.close()
  })

  it('command -v and type do not report prototype members as functions', async () => {
    const { ws } = buildWorkspace()
    const v = await ws.shell('command -v toString')
    expect(v.exitCode).toBe(1)
    expect(new TextDecoder().decode(v.stdout)).toBe('')
    const t = await ws.shell('type constructor')
    expect(t.exitCode).toBe(1)
    await ws.close()
  })

  it('a prefix assignment on an unknown command does not leak into the session', async () => {
    const { ws } = buildWorkspace()
    await ws.shell('X=7 toString')
    const res = await ws.shell('echo "[$X]"')
    expect(new TextDecoder().decode(res.stdout)).toBe('[]\n')
    await ws.close()
  })

  it('__proto__ is an ordinary shell variable', async () => {
    const { ws } = buildWorkspace()
    const res = await ws.shell('__proto__=5; echo "[$__proto__]"')
    expect(new TextDecoder().decode(res.stdout)).toBe('[5]\n')
    const unset = await ws.shell('__proto__=5; unset __proto__; echo "[$__proto__]"')
    expect(new TextDecoder().decode(unset.stdout)).toBe('[]\n')
    await ws.close()
  })

  it('a shell function named toString defines, runs, and unsets', async () => {
    const { ws } = buildWorkspace()
    const res = await ws.shell('toString() { echo ran; }; toString')
    expect(new TextDecoder().decode(res.stdout)).toBe('ran\n')
    const gone = await ws.shell('toString() { echo ran; }; unset -f toString; toString')
    expect(gone.exitCode).toBe(127)
    await ws.close()
  })
})

async function* warning(): AsyncGenerator<Uint8Array> {
  yield await Promise.resolve(new TextEncoder().encode('warn\n'))
}

function warns(): [Uint8Array, IOResult] {
  return [new TextEncoder().encode('out\n'), new IOResult({ stderr: warning() })]
}

describe('native output', () => {
  it('releases a canceled mount handler that ignores the abort', async () => {
    const { ws } = buildWorkspace()
    ws.mount('/ram').registerCommands(
      command({
        name: 'hang',
        vfs: 'ram',
        spec: new CommandSpec(),
        fn: () => new Promise<never>(() => undefined),
      }),
    )
    await ws.shell('cd /ram')
    await expect(ws.shell('hang', { signal: AbortSignal.timeout(50) })).rejects.toMatchObject({
      name: 'AbortError',
    })
    await ws.unmount('/ram')
    await ws.close()
  }, 3000)

  it.each(['mount', 'cli'])(
    'closes output a canceled %s handler returns late',
    async (kind) => {
      const { ws } = buildWorkspace()
      let closed = false
      const source: AsyncIterableIterator<Uint8Array> = {
        [Symbol.asyncIterator]() {
          return this
        },
        next: () => Promise.resolve({ done: true, value: undefined }),
        return: () => {
          closed = true
          return Promise.resolve({ done: true, value: undefined })
        },
      }
      const late = async (): Promise<[ByteSource, IOResult]> => {
        await new Promise((resolve) => setTimeout(resolve, 400))
        return [source, new IOResult()]
      }
      if (kind === 'cli')
        ws.registerCli(
          'late',
          new CLI({
            spec: new CommandSpec({ name: 'late' }),
            handlers: { '': new CLIHandler({ fn: late }) },
          }),
        )
      else
        ws.mount('/ram').registerCommands(
          command({ name: 'late', vfs: 'ram', spec: new CommandSpec(), fn: late }),
        )
      await ws.shell('cd /ram')
      await expect(ws.shell('late', { signal: AbortSignal.timeout(50) })).rejects.toMatchObject({
        name: 'AbortError',
      })
      await vi.waitFor(() => {
        expect(closed).toBe(true)
      })
      await ws.close()
    },
    3000,
  )

  it.each(['mount', 'cli'])('keeps the streamed stderr of a %s handler', async (kind) => {
    const { ws } = buildWorkspace()
    if (kind === 'cli')
      ws.registerCli(
        'warns',
        new CLI({
          spec: new CommandSpec({ name: 'warns' }),
          handlers: { '': new CLIHandler({ fn: warns }) },
        }),
      )
    else
      ws.mount('/ram').registerCommands(
        command({ name: 'warns', vfs: 'ram', spec: new CommandSpec(), fn: warns }),
      )
    await ws.shell('cd /ram')
    const result = await ws.shell('warns')
    expect(new TextDecoder().decode(result.stdout)).toBe('out\n')
    expect(new TextDecoder().decode(result.stderr)).toBe('warn\n')
    await ws.close()
  })

  it('closes a producer when a downstream reader exits early', async () => {
    const { ws } = buildWorkspace()
    let closed = false
    async function* source(): AsyncGenerator<Uint8Array> {
      try {
        for (;;) yield await Promise.resolve(new Uint8Array(16384).fill(120))
      } finally {
        closed = true
      }
    }
    ws.registerCli(
      'writer',
      new CLI({
        spec: new CommandSpec({ name: 'writer' }),
        handlers: { '': new CLIHandler({ fn: () => [source(), new IOResult()] }) },
      }),
    )
    try {
      const result = await ws.shell('writer | head -c 1')
      expect(new TextDecoder().decode(result.stdout)).toBe('x')
      expect(result.exitCode).toBe(0)
      expect(closed).toBe(true)
    } finally {
      await ws.close()
    }
  })
})

describe('the op log a file call lands in', () => {
  // Twin of test_a_call_to_another_workspace_is_on_that_workspaces_op_log:
  // a handler on one workspace's line reading another workspace's files
  // makes a read that is the other workspace's, in its op log, not the
  // line's.
  it("is the called workspace's, from another workspace's line", async () => {
    const other = new Workspace({ '/o': new RAMVFS() }, { mode: MountMode.WRITE })
    const { ws } = buildWorkspace()
    try {
      await other.vfs.write('/o/f.txt', 'theirs\n')
      other.vfs.records.splice(0)
      ws.mount('/ram').registerCommands(
        command({
          name: 'peek',
          vfs: 'ram',
          spec: new CommandSpec(),
          fn: async () => [await other.vfs.read('/o/f.txt'), new IOResult()],
        }),
      )
      await ws.shell('cd /ram')
      const result = await ws.shell('peek')
      expect(new TextDecoder().decode(result.stdout)).toBe('theirs\n')
      expect(other.vfs.records.map((r) => [r.op, r.path])).toEqual([['read', '/o/f.txt']])
      expect(ws.vfs.records.map((r) => r.path)).not.toContain('/o/f.txt')
    } finally {
      await ws.close()
      await other.close()
    }
  })

  // Twin of test_a_policys_read_leaves_the_op_it_judges_on_the_op_log: a
  // preVfs policy reading through the dispatcher, as a profile script's
  // read does: what it reads is no record of the unlink it judges, which
  // RAM does not record itself.
  it('keeps the op a policy judges, past what the policy read', async () => {
    const ws = new Workspace({ '/d': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      await ws.vfs.write('/d/rules', 'keep\n')
      await ws.vfs.write('/d/f', 'gone\n')
      ws.policies.add({
        async preVfs(ctx: VfsContext): Promise<null> {
          if (ctx.call.name === 'unlink') await ws.dispatch('read', '/d/rules')
          return null
        },
      })
      ws.vfs.records.splice(0)
      await ws.vfs.unlink('/d/f')
      expect(ws.vfs.records.map((r) => [r.op, r.path])).toEqual([
        ['read', '/d/rules'],
        ['unlink', '/d/f'],
      ])
    } finally {
      await ws.close()
    }
  })

  // Twin of test_a_write_admission_check_takes_no_record: the check writes
  // nothing, so a record of it would read as a write and drop the path's
  // snapshot pin.
  it('takes no record of a write admission check', async () => {
    const ws = new Workspace({ '/o': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      await ws.vfs.write('/o/f.txt', 'mine\n')
      ws.vfs.records.splice(0)
      await ws.vfs.dispatch('write', '/o/f.txt', [], { admit_only: true })
      expect(ws.vfs.records).toEqual([])
    } finally {
      await ws.close()
    }
  })
})
