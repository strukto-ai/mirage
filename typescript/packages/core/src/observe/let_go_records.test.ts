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
import type { Policy } from '../policy/base.ts'
import type { Action, CommandResultContext, ExecuteResultContext } from '../policy/types.ts'
import { MountMode } from '../types.ts'
import { RAMVFS } from '../vfs/ram/ram.ts'
import { toStateDict } from '../workspace/snapshot/state.ts'
import { Workspace } from '../workspace/workspace/workspace.ts'
import type * as constants from './constants.ts'

vi.mock('./constants.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof constants>()),
  LINE_RECORDS: 2,
}))

const FILES = 9
const SIZE = 100

/** Keeps every record a finished command or line is shown with. */
class Shown implements Policy {
  readonly commands: Record<string, unknown>[] = []
  readonly lines: Record<string, unknown>[] = []

  postCommand(ctx: CommandResultContext): Action | null {
    this.commands.push(...ctx.records)
    return null
  }

  postExecute(ctx: ExecuteResultContext): Action | null {
    const pending = [ctx.results]
    for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
      this.lines.push(...((node.records ?? []) as Record<string, unknown>[]))
      pending.push(...((node.children ?? []) as Record<string, unknown>[]))
    }
    return null
  }
}

async function readable(shown: Policy[] = []): Promise<Workspace> {
  const ws = new Workspace({ '/m': new RAMVFS() }, { mode: MountMode.EXEC, policies: shown })
  for (let i = 0; i < FILES; i++) {
    await ws.vfs.write(`/m/f${String(i)}`, new TextEncoder().encode('x'.repeat(SIZE)))
  }
  return ws
}

const readBytes = (ws: Workspace): number => ws.networkBytes + ws.cacheBytes
const pathless = (records: readonly { path?: unknown }[]): unknown[] =>
  records.filter((rec) => typeof rec.path !== 'string' || rec.path === '')

describe('a line that lets records go', () => {
  it.each([
    ['one command', 'cat /m/f*'],
    ['a pipeline', 'cat /m/f* | wc -c'],
    ['a nested line', 'eval "cat /m/f*"; echo $(cat /m/f*)'],
    ['a function', 'f() { cat /m/f*; }; f'],
    ['a line per command', 'cat /m/f*\ncat /m/f*\necho end'],
    ['a search', 'grep -r x /m'],
  ])('shows no blank record to anyone after %s', async (_, line) => {
    const shown = new Shown()
    const ws = await readable([shown])
    try {
      const before = (await ws.observer.events()).length
      expect((await ws.shell(line)).exitCode).toBe(0)
      const calls = (await ws.observer.events()).slice(before).filter((e) => e.type === 'vfs')
      const state = JSON.stringify(await toStateDict(ws))
      for (const records of [shown.commands, shown.lines, calls, ws.records]) {
        expect(records.length).toBeGreaterThan(0)
        expect(pathless(records)).toEqual([])
      }
      expect(state).not.toContain('"path":""')
    } finally {
      await ws.close()
    }
  })

  it.each([
    ['one command', 'cat /m/f*', 1],
    ['a nested line', 'eval "cat /m/f*"', 1],
    ['a loop', 'for f in /m/f*; do cat $f; done', 1],
    ['two commands', 'cat /m/f*; cat /m/f*', 2],
  ])('counts each byte %s reads once', async (_, line, times) => {
    const ws = await readable()
    try {
      const before = readBytes(ws)
      await ws.shell(line)
      expect(readBytes(ws) - before).toBe(times * FILES * SIZE)
    } finally {
      await ws.close()
    }
  })

  it('counts what its line read once when a job outlives the line', async () => {
    const ws = await readable()
    const big = 10_000
    try {
      await ws.vfs.write('/m/big', new Uint8Array(big))
      const before = readBytes(ws)
      // The job's reads let go of the line's own, which the log took already.
      await ws.shell('cat /m/big; (until [ -e /m/go ]; do sleep 0.01; done; cat /m/f*) &')
      expect(readBytes(ws) - before).toBe(big)
      await ws.vfs.write('/m/go', new Uint8Array())
      await ws.shell('wait')
      // The log can leave out what a job reads after its line has ended.
      expect([big, big + FILES * SIZE]).toContain(readBytes(ws) - before)
    } finally {
      await ws.close()
    }
  })

  it.each([
    ['overwritten', 'echo new > /m/f0', 'new\n'],
    ['moved over', 'mv /m/other /m/f0', 'other\n'],
    ['overwritten in a nested line', 'eval "echo new > /m/f0"', 'new\n'],
  ])('reads a cached file %s before the records it lets go', async (_, change, expected) => {
    class Cached extends RAMVFS {
      override readonly cachesReads = true
    }
    const ws = new Workspace({ '/m': new Cached() }, { mode: MountMode.EXEC })
    try {
      for (const name of ['f0', 'other', 'f1', 'f2', 'f3', 'f4', 'f5'])
        await ws.vfs.write(`/m/${name}`, new TextEncoder().encode(`${name}\n`))
      const others = 'cat /m/f1 /m/f2 /m/f3 /m/f4 /m/f5 >/dev/null'
      const line = `cat /m/f0 >/dev/null; ${change}; ${others}; cat /m/f0; echo $(cat /m/f0)`
      const result = await ws.shell(line)
      expect([result.stdoutText, result.stderrText]).toEqual([expected + expected, ''])
      expect((await ws.shell('cat /m/f0')).stdoutText).toBe(expected)
    } finally {
      await ws.close()
    }
  })
})
