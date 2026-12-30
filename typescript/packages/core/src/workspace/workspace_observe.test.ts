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
import { CHUNK_SIZE } from '../io/constants.ts'
import { IOResult } from '../io/types.ts'
import { STDOUT_TRUNCATE } from '../observe/constants.ts'
import { OpRecord } from '../observe/record.ts'
import { RAMObserverStore } from '../observe/store.ts'
import { RAMVFS } from '../vfs/ram/ram.ts'
import { MountMode } from '../types.ts'
import { ABORT_JOIN_MS } from '../utils/constants.ts'
import { ManualClock } from '../utils/clock.ts'
import { Workspace } from './workspace/workspace.ts'

const DEC = new TextDecoder()

function buildWorkspace(observe?: RAMObserverStore): Workspace {
  const ram = new RAMVFS()
  return new Workspace(
    { '/data': ram },
    {
      mode: MountMode.WRITE,
      ...(observe !== undefined ? { observe } : {}),
    },
  )
}

function jsonlSessionFiles(store: RAMObserverStore): string[] {
  return [...store.files.keys()].filter((k) => k.endsWith('.jsonl'))
}

describe('Workspace observer wiring', () => {
  it('creates a default observer backed by a RAM store', () => {
    const ws = buildWorkspace()
    expect(ws.observer).toBeDefined()
    expect(ws.observer.store).toBeInstanceOf(RAMObserverStore)
  })

  it('uses a custom observe store when provided', () => {
    const store = new RAMObserverStore()
    const ws = buildWorkspace(store)
    expect(ws.observer.store).toBe(store)
  })

  it('waits for a late observer append before deleting workspace history', async () => {
    const store = new RAMObserverStore()
    const ws = buildWorkspace(store)
    const failure = new Error('failed to read output')
    let release = (): void => undefined
    const stalled = new Promise<void>((resolve) => {
      release = resolve
    })
    async function* stdout() {
      yield new Uint8Array([1])
      await Promise.reject(failure)
    }

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      await ws.observer.logCommandText('saved', 's')
      const persist = store.append.bind(store)
      const append = vi.spyOn(store, 'append').mockImplementationOnce(async (path, data) => {
        await stalled
        await persist(path, data)
      })
      const op = new OpRecord({
        op: 'read',
        path: '/data/old',
        source: 'ram',
        bytes: 1,
        timestamp: Date.now(),
        durationMs: 1,
      })
      const failed = ws.observer
        .logResult(new IOResult({ stdout: stdout() }), [op], 's')
        .catch((error: unknown) => error)
      await vi.advanceTimersByTimeAsync(ABORT_JOIN_MS)
      expect(await failed).toBe(failure)
      expect(append).toHaveBeenCalledTimes(1)

      const deletion = ws.delete()
      await vi.advanceTimersByTimeAsync(0)
      expect((await store.readAll()).size).toBe(1)
      release()
      await deletion
      await append.mock.results[0]?.value
      expect((await store.readAll()).size).toBe(0)
    } finally {
      release()
      try {
        await ws.delete()
      } finally {
        vi.useRealTimers()
      }
    }
  })

  it('writes at least one command entry after an execute', async () => {
    const store = new RAMObserverStore()
    const ws = buildWorkspace(store)
    await ws.shell('echo hello > /data/test.txt')
    const files = jsonlSessionFiles(store)
    expect(files.length).toBeGreaterThanOrEqual(1)
    const first = files[0]
    if (first === undefined) throw new Error('no session file')
    const lines = DEC.decode(store.files.get(first))
      .trim()
      .split('\n')
      .filter((l) => l !== '')
    expect(lines.length).toBeGreaterThanOrEqual(1)
    const lastLine = lines[lines.length - 1]
    if (lastLine === undefined) throw new Error('no log lines')
    const entry = JSON.parse(lastLine) as Record<string, unknown>
    expect(entry.type).toBe('result')
    expect((JSON.parse(lines[0] ?? '{}') as Record<string, unknown>).type).toBe('command')
    await ws.close()
  })

  it('writes both op and command entries after reads and writes', async () => {
    const store = new RAMObserverStore()
    const ws = buildWorkspace(store)
    await ws.shell('echo hello > /data/test.txt')
    await ws.shell('cat /data/test.txt')
    const files = jsonlSessionFiles(store)
    const first = files[0]
    if (first === undefined) throw new Error('no session file')
    const types = new Set(
      DEC.decode(store.files.get(first))
        .trim()
        .split('\n')
        .filter((l) => l !== '')
        .map((l) => (JSON.parse(l) as Record<string, unknown>).type),
    )
    expect(types.has('vfs')).toBe(true)
    expect(types.has('command')).toBe(true)
    await ws.close()
  })

  it('does not mount the observer store (only root, /data, /dev, /.bash_history, /usr/bin)', async () => {
    const ws = buildWorkspace()
    await ws.shell('echo hi > /data/f.txt')
    const result = await ws.shell('ls /.sessions')
    expect(result.exitCode).not.toBe(0)
    const prefixes = new Set(ws.registry.allMounts().map((m) => m.prefix))
    // No `/` was mounted, so the workspace adds an empty root anchor at `/`.
    expect(prefixes).toEqual(new Set(['/', '/data/', '/dev/', '/.bash_history/', '/usr/bin/']))
    await ws.close()
  })

  // The three below assert the recorded event shape on the real execute path.
  // observer.test.ts builds entries by hand, so a regression in the wiring from
  // a command to its event would not be caught there, and the /.bash_history
  // and `history` views render fine without these fields.
  it('records exitCode and cwd on every command event', async () => {
    const ws = buildWorkspace()
    await ws.shell('echo hello > /data/test.txt')
    await ws.shell('cat /data/missing.txt')
    const entries = await ws.history()
    expect(entries.map((e) => e.type)).toEqual(['command', 'result', 'command', 'result'])
    expect(entries.every((e) => 'cwd' in e)).toBe(true)
    expect(entries.filter((e) => e.type === 'result').map((e) => e.exit_code)).toEqual([0, 1])
    expect(entries.filter((e) => e.type === 'result').map((e) => e.parent)).toEqual(
      entries.filter((e) => e.type === 'command').map((e) => e.id),
    )
    await ws.close()
  })

  it('records what the line showed', async () => {
    const ws = buildWorkspace()
    await ws.shell('echo hi; echo err >&2')
    const results = (await ws.history()).filter((e) => e.type === 'result')
    expect(results.map((e) => [e.stdout, e.stderr])).toEqual([['hi\n', 'err\n']])
    await ws.close()
  })

  it.each([false, true])(
    'keeps bounded Unicode stdout in history with stream=%s',
    async (stream) => {
      const ws = buildWorkspace()
      const text = '€'.repeat(CHUNK_SIZE)
      const payload = new TextEncoder().encode(text)
      async function* source(): AsyncGenerator<Uint8Array> {
        for (let offset = 0; offset < payload.byteLength; offset += 1001)
          yield await Promise.resolve(payload.subarray(offset, offset + 1001))
      }
      try {
        const result = stream
          ? await (
              await ws.shell('cat; echo warning >&2', { stdin: source(), stream: true })
            ).collect()
          : await ws.shell('cat; echo warning >&2', { stdin: source() })
        expect(result.stdout).toEqual(payload)
        expect(result.stderrText).toBe('warning\n')
        expect(
          (await ws.history())
            .filter((entry) => entry.type === 'result')
            .map((entry) => [entry.stdout, entry.stderr]),
        ).toEqual([[text.slice(0, STDOUT_TRUNCATE), 'warning\n']])
      } finally {
        await ws.close()
      }
    },
  )

  // Op events name the virtual path, mount prefix included, so two mounts
  // holding the same filename stay distinguishable in the recording. The
  // write arrives through call and the read through a lazy stream, so
  // this covers both routes the mount prefix has to survive. Mirrors
  // python's test_execute_records_op_source.
  it('records a source and a read op on every op event', async () => {
    const ws = buildWorkspace()
    await ws.shell('echo hello > /data/test.txt')
    await ws.shell('cat /data/test.txt')
    const events = await ws.observer.events()
    const ops = events.filter((e) => e.type === 'vfs')
    expect(ops.length).toBeGreaterThan(0)
    expect(ops.every((e) => 'source' in e)).toBe(true)
    expect(ops.filter((e) => e.vfs === 'read').length).toBeGreaterThan(0)
    expect(new Set(ops.map((e) => e.path))).toEqual(new Set(['/data/test.txt']))
    await ws.close()
  })

  // Two mounts holding the same filename have to stay distinguishable, so
  // every record carries its mount prefix whichever route it arrives by:
  // an eager write (dispatch), a lazy read (stream), and a cp whose read
  // and write land on different mounts. Mirrors python's
  // test_execute_records_op_path_per_mount.
  it('records the op path per mount, not mount-relative', async () => {
    const s3 = new RAMVFS()
    const db = new RAMVFS()
    const ws = new Workspace({ '/s3': s3, '/db': db }, { mode: MountMode.WRITE })
    for (const line of [
      'echo one > /s3/report.json',
      'echo two > /db/report.json',
      'cat /s3/report.json',
      'cat /db/report.json',
      'cp /s3/report.json /db/copy.json',
    ]) {
      await ws.shell(line)
    }
    const ops = (await ws.observer.events())
      .filter((e) => e.type === 'vfs')
      .map((e) => [e.vfs, e.path])
    expect(ops).toEqual([
      ['write', '/s3/report.json'],
      ['write', '/db/report.json'],
      ['read', '/s3/report.json'],
      ['read', '/db/report.json'],
      ['read', '/s3/report.json'],
      ['write', '/db/copy.json'],
    ])
    await ws.close()
  })

  it('records clear, command, delete and op event types', async () => {
    const ws = buildWorkspace()
    await ws.shell('echo hello > /data/test.txt')
    await ws.shell('history -s synthetic')
    await ws.shell('history -d 1')
    await ws.shell('history -c')
    const events = await ws.observer.events()
    const types = new Set(events.map((e) => e.type))
    for (const kind of ['clear', 'command', 'delete', 'vfs']) {
      expect(types.has(kind)).toBe(true)
    }
    await ws.close()
  })
})

describe('Workspace.history', () => {
  it('filters by session, time, count and vfs', async () => {
    const clock = new ManualClock(1000)
    const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE, clock })
    try {
      await ws.shell('echo hi > /data/a.txt')
      clock.advance(10)
      ws.createSession('s2')
      await ws.shell('cat /data/a.txt', { sessionId: 's2' })
      const cat = [
        ['command', 'cat /data/a.txt'],
        ['result', 0],
      ]
      expect((await ws.history()).map(shown)).toEqual([
        ['command', 'echo hi > /data/a.txt'],
        ['result', 0],
        ...cat,
      ])
      expect((await ws.history({ vfs: true })).map(shown)).toEqual([
        ['command', 'echo hi > /data/a.txt'],
        ['vfs', 'write'],
        ['result', 0],
        ['command', 'cat /data/a.txt'],
        ['vfs', 'read'],
        ['result', 0],
      ])
      for (const options of [{ sessionId: 's2' }, { since: 1_010_000 }, { last: 2 }]) {
        expect((await ws.history(options)).map(shown)).toEqual(cat)
      }
      expect((await ws.history({ last: 2, vfs: true })).map(shown)).toEqual([
        ['vfs', 'read'],
        ['result', 0],
      ])
      expect(await ws.history({ last: 0 })).toEqual([])
    } finally {
      await ws.close()
    }
  })

  it('holds a session alone', async () => {
    const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      for (const [sid, line] of [
        ['s1', 'echo one'],
        ['team/s1', 'echo two'],
      ] as const) {
        ws.createSession(sid)
        await ws.shell(line, { sessionId: sid })
      }
      expect((await ws.history({ sessionId: 's1', last: 5 })).map((e) => e.command)).toEqual([
        'echo one',
        undefined,
      ])
    } finally {
      await ws.close()
    }
  })
})

function shown(entry: Record<string, unknown>): unknown[] {
  return [entry.type, entry.command ?? entry.vfs ?? entry.exit_code]
}
