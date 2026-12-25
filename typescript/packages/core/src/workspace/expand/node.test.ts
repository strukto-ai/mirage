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
import {
  makeIntegrationWS,
  run,
  runResult,
} from '../../../tests/workspace/fixtures/integration_fixture.ts'
import type { NOOPAccessor } from '../../accessor/base.ts'
import { CLI, CLIHandler } from '../../commands/cli/types.ts'
import type { Context } from '../../commands/config.ts'
import { CommandSpec } from '../../commands/spec/types.ts'
import { AsyncLineIterator } from '../../io/async_line_iterator.ts'
import { IOResult, materialize } from '../../io/types.ts'
import { MontyRuntime } from '../../runtime/python/monty/index.ts'
import { MountMode, type PathSpec } from '../../types.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import { Workspace } from '../workspace/workspace.ts'

async function drain(
  _accessor: NOOPAccessor,
  _paths: PathSpec[],
  _texts: string[],
  ctx: Context,
): Promise<[Uint8Array, IOResult]> {
  return [await materialize(ctx.stdin), new IOResult()]
}

it('expands a heredoc body by its own escapes', async () => {
  // The body rides in a double-quoted word, but a quote is plain text in it
  // and a backslash escapes only `$`, a backtick and itself.
  const { ws } = makeIntegrationWS()
  try {
    expect(await run(ws, 'x=v; cat <<E\n"$x" \\"y\\" \\q \\$x \\\\ `echo t`\nE')).toBe(
      '"v" \\"y\\" \\q $x \\ t\n',
    )
  } finally {
    await ws.close()
  }
})

it.each([
  ['echo hi | { x=$(cat); echo "[$x]"; }', '[hi]\n'],
  ['echo hi | echo "[$(cat)]"', '[hi]\n'],
  ['echo hi | { x=$(</dev/stdin); echo "[$x]"; }', '[hi]\n'],
  // What a substitution reads is gone, and what it leaves is not.
  ['echo hi | { x=$(cat); cat; echo "[$x]"; }', '[hi]\n'],
  ['echo hi | { x=$(true); cat; echo "[$x]"; }', 'hi\n[]\n'],
  ['printf \'a\\nb\\n\' | while read -r l; do x=$(cat); echo "$l [$x]"; done', 'a [b]\n'],
  // A command's words expand before its redirect applies, and a construct's
  // body after.
  ['echo hi | { x=$(cat) < f; echo "[$x]"; }', '[hi]\n'],
  ['echo hi | { x=$(cat); echo "[$x]"; } < f', '[file]\n'],
  ['echo f | cat < $(cat)', 'file\n'],
  // A word the construct expands itself reads what `exec <` opened.
  ['echo hi | { exec < f; for i in $(cat); do echo $i; done; }', 'file\n'],
  ['for i in 1; do exec < f; for ((j=$(wc -l); j < 3; j++)); do echo $j; done; done', '1\n2\n'],
  ['echo hi | case hi in $(cat)) echo matched;; esac', 'matched\n'],
  ["printf 'a\\nb\\n' | cat 2>$(read x; echo e)", 'b\n'],
  ["printf 'a\\nb\\n' | cat 2>`read x; echo e`", 'b\n'],
  // A copy of the input a child shell closes stays open in its parent.
  ['echo hi | { x=$(exec 3<&0); cat; }', 'hi\n'],
  ['echo hi | { cat <(exec 3<&0); cat; }', 'hi\n'],
  ['echo hi | { (exec 3<&0); cat; }', 'hi\n'],
  ["echo hi | { bash -c 'exec 3<&0'; cat; }", 'hi\n'],
  ['echo hi | { exec 3<&0; exec 3<&-; cat; }', 'hi\n'],
  ['echo hi | { x=$({ exec 3<&0; } > /dev/null; exec 3<&-; cat); echo "[$x]"; cat; }', '[hi]\n'],
  ['echo hi | { { exec 3<&0; } < /dev/stdin; exec 3<&-; cat; }', 'hi\n'],
  // No input at all ends at once.
  ['x=$(cat); echo "[$x]"', '[]\n'],
])('hands a substitution the input of its shell: %s', async (line, expected) => {
  const { ws } = makeIntegrationWS()
  try {
    await ws.shell('cd /data; echo file > f')
    expect(await runResult(ws, line)).toEqual([0, expected, ''])
  } finally {
    await ws.close()
  }
})

it.each([
  // What the words say goes out before the command writes.
  ['{ echo $(echo a >&2; echo b); } 2>&1', 'a\nb\n', ''],
  ["{ bash -c 'echo $0' $(echo a >&2; echo b); } 2>&1", 'a\nb\n', ''],
  ['{ cat <<< $(echo a >&2; echo b); } 2>&1', 'a\nb\n', ''],
  ['{ echo $(echo a >&2) $(echo b >&2) c; } 2>&1', 'a\nb\nc\n', ''],
  ['{ for i in $(echo a >&2; echo b); do echo $i; done; } 2>&1', 'a\nb\n', ''],
  ['{ x=$(y=$(echo a >&2; echo c); echo b >&2; echo $y); echo $x; } 2>&1', 'a\nb\nc\n', ''],
  [
    '{ v=(1); echo ${v[-5]} $(echo a >&2) b; } 2>&1',
    'bash: line 1: v: bad array subscript\na\nb\n',
    '',
  ],
  ['{ echo $(< /nope) a; } 2>&1', 'bash: line 1: /nope: No such file or directory\na\n', ''],
  // A command's own redirect does not reach its words, and a construct's does.
  ['echo $(echo a >&2; echo b) 2>/dev/null', 'b\n', 'a\n'],
  ['x=$(echo a >&2; echo b) 2>/dev/null; echo $x', 'b\n', 'a\n'],
  ['{ x=$(echo a >&2; echo b); } 2>/dev/null; echo $x', 'b\n', ''],
  ['for i in $(echo a >&2; echo b); do echo $i; done 2>/dev/null', 'b\n', ''],
  // It goes out as it is said: the substitution waits for its reader.
  [
    '{ x=$(echo a >&2; until [ -e /data/go ]; do sleep 0.01; done; echo b); echo $x; } 2>&1 | ' +
      '{ read l; echo $l; : > /data/go; cat; }',
    'a\nb\n',
    '',
  ],
])('writes to the stderr of its shell: %s', async (line, stdout, stderr) => {
  const { ws } = makeIntegrationWS()
  try {
    expect(await runResult(ws, line)).toEqual([0, stdout, stderr])
  } finally {
    await ws.close()
  }
})

it('leaves a pipe still being written to the reader after a substitution', async () => {
  // The writer waits for what the reader does with the first line, so a
  // substitution that read ahead to the end would never return.
  const { ws } = makeIntegrationWS()
  const line =
    '{ echo a; until [ -e /data/got ]; do sleep 0.01; done; echo b; } | ' +
    '{ x=$(head -n 1); echo "$x" > /data/got; y=$(cat); echo "$x $y"; }'
  try {
    expect(await run(ws, line)).toBe('a b\n')
  } finally {
    await ws.close()
  }
})

describe.each([
  ['cli', 'drain'],
  ['runtime', `python3 -c 'print((stdin or b"").decode(), end="")'`],
])('a program in a substitution (%s)', (_kind, program) => {
  it.each([
    // One that takes all of its input leaves the loop's alone.
    ['x=$(PROGRAM)', 'a []\nb []\n'],
    ['x=$(PROGRAM | cat)', 'a []\nb []\n'],
    ['x=$( (PROGRAM) )', 'a []\nb []\n'],
    ['x=$(cat <(PROGRAM))', 'a []\nb []\n'],
    ['cat <(PROGRAM); x=', 'a []\nb []\n'],
    ["x=$(find / -maxdepth 0 -exec bash /p ';')", 'a []\nb []\n'],
    [`x=$(awk 'BEGIN { system("bash /p") }')`, 'a []\nb []\n'],
    ['x=$(true < /f; PROGRAM)', 'a []\nb []\n'],
    // What the line itself hands it still arrives.
    ['x=$(echo in | PROGRAM)', 'a [in]\nb [in]\n'],
    ['x=$(PROGRAM <<< in)', 'a [in]\nb [in]\n'],
    ['x=$(echo in | tee >(PROGRAM) > /dev/null)', 'a [in]\nb [in]\n'],
    ['PROGRAM; x=', 'b\na []\n'],
    ['exec 3<&0; x=$(PROGRAM <&3)', 'a [b]\n'],
    ['exec 3<&0; x=$({ PROGRAM; } <&3)', 'a [b]\n'],
    ['x=$(PROGRAM <&0)', 'a [b]\n'],
    ['x=$({ PROGRAM; } <&0)', 'a [b]\n'],
    ['exec 3<&0; x=$(exec <&3; PROGRAM)', 'a [b]\n'],
    // So does what `exec <` opened, as before.
    ['exec < /f; x=$(PROGRAM)', 'a [file]\n'],
    ['exec < /f; x=$(bash /p)', 'a [file]\n'],
  ])('takes no inherited input: %s', async (line, expected) => {
    const ws = new Workspace(
      { '/': new RAMVFS() },
      { mode: MountMode.EXEC, machines: [new MontyRuntime()] },
    )
    ws.registerCli(
      'drain',
      new CLI({
        spec: new CommandSpec({ name: 'drain' }),
        handlers: { '': new CLIHandler({ fn: drain }) },
      }),
    )
    const body = line.replace('PROGRAM', program)
    try {
      await ws.shell(`echo file > /f; cat > /p <<'EOF'\n${program}\nEOF`)
      const loop = `printf 'a\\nb\\n' | while read -r l; do ${body}; echo "$l [$x]"; done`
      expect(await run(ws, loop)).toBe(expected)
    } finally {
      await ws.close()
    }
  })
})

it("closes a kept copy of a line's input with its descriptor", async () => {
  let closed = false
  async function* source(): AsyncGenerator<Uint8Array> {
    try {
      yield new TextEncoder().encode('a\n')
      yield await Promise.resolve(new TextEncoder().encode('b\n'))
    } finally {
      closed = true
    }
  }
  const { ws } = makeIntegrationWS()
  try {
    await ws.shell('exec 3<&0; read x <&3', { stdin: source() })
    expect(closed).toBe(false)
    await ws.shell('exec 3<&-')
    expect(closed).toBe(true)
  } finally {
    await ws.close()
  }
})

it('closes a file the shell opened with its last copy', async () => {
  const { ws } = makeIntegrationWS()
  try {
    await ws.shell('cd /data; echo file > f; exec < f; exec 3<&0; exec 3<&-')
    const release = vi.spyOn(AsyncLineIterator.prototype, 'release')
    await ws.shell('exec <&-')
    expect(release).toHaveBeenCalledTimes(1)
    await ws.shell('exec < f; exec 3<&0; exec 3<&-; exec <&-')
    expect(release).toHaveBeenCalledTimes(2)
  } finally {
    vi.restoreAllMocks()
    await ws.close()
  }
})

it.each(['{ exec < <(yes); read x; } < f', '{ exec 3< <(yes); } 3< f'])(
  'ends a substitution only a redirect named: %s',
  async (line) => {
    const { ws } = makeIntegrationWS()
    const gone = "while ps | grep -q 'yes$'; do sleep 0.01; done; echo gone"
    try {
      await ws.shell('cd /data; echo file > f')
      const signal = AbortSignal.timeout(4000)
      const io = await ws.shell(`${line}; ${gone}`, { signal })
      expect(new TextDecoder().decode(await materialize(io.stdout))).toBe('gone\n')
    } finally {
      await ws.close()
    }
  },
)

it.each([
  ['exec > >(cat); { echo a > /dev/null; } > /dev/null; echo b', 'b\n'],
  ['exec 3< <(sleep .05; echo sub); { { :; } > /dev/null; } 3< /dev/null; cat <&3', 'sub\n'],
  ['exec 3< <(sleep .05; echo sub); { exec 4< /dev/null; } 3< /dev/null; cat <&3', 'sub\n'],
])('keeps open a substitution a redirect shadows: %s', async (line, expected) => {
  const { ws } = makeIntegrationWS()
  try {
    const io = await ws.shell(line)
    expect([new TextDecoder().decode(await materialize(io.stdout)), io.exitCode]).toEqual([
      expected,
      0,
    ])
  } finally {
    await ws.close()
  }
})

it.each([
  '( exec 3< <(cat) ); echo x',
  'x=$(exec 3< <(cat); exec 3<&-); echo x',
  "bash -c 'exec 3< <(cat)'; echo x",
])('ends a shell without a substitution that waits for input: %s', async (line) => {
  const { ws } = makeIntegrationWS()
  let end = (): void => undefined
  const ended = new Promise<void>((resolve) => {
    end = resolve
  })
  async function* idle(): AsyncGenerator<Uint8Array> {
    await ended
    yield new Uint8Array(0)
  }
  try {
    const io = await ws.shell(line, { stdin: idle() })
    expect(new TextDecoder().decode(await materialize(io.stdout))).toBe('x\n')
    await ws.close()
  } finally {
    end()
    await ws.close()
  }
})

it('has a job let go of a substitution its own redirect closes', async () => {
  const { ws } = makeIntegrationWS()
  try {
    const io = await ws.shell(
      'exec 3> >(cat; touch /data/gone); { { :; } > /dev/null; until [ -e /data/gone ]; do sleep .05; done; echo job; } 3>&- & exec 3>&-; wait $!',
    )
    expect([new TextDecoder().decode(await materialize(io.stdout)), io.exitCode]).toEqual([
      'job\n',
      0,
    ])
  } finally {
    await ws.close()
  }
})
