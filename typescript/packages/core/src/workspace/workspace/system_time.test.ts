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
import { afterEach, describe, expect, it } from 'vitest'
import { stdoutStr } from '../../../tests/workspace/fixtures/workspace_fixture.ts'
import { MountMode } from '../../types.ts'
import { ManualClock, parseSystemTime } from '../../utils/clock.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import { Workspace } from './workspace.ts'

const workspaces: Workspace[] = []
afterEach(async () => {
  await Promise.allSettled(workspaces.splice(0).map((workspace) => workspace.close()))
})

function started(systemTime: string | null, clock = new ManualClock(1_000_000)): Workspace {
  const ws = new Workspace(
    { '/data': new RAMVFS() },
    { mode: MountMode.EXEC, clock, ...(systemTime === null ? {} : { systemTime }) },
  )
  workspaces.push(ws)
  return ws
}

async function out(ws: Workspace, line: string): Promise<string> {
  return stdoutStr(await ws.shell(line))
}

describe('system_time', () => {
  it('starts date, file times and jq at system_time', async () => {
    const clock = new ManualClock(1_000_000)
    const ws = started('2026-03-02T09:00:00Z', clock)
    expect(await out(ws, 'date -u')).toBe('Mon Mar  2 09:00:00 UTC 2026\n')
    expect(await out(ws, 'TZ=Asia/Shanghai date +%H:%M')).toBe('17:00\n')
    expect(await out(ws, 'date -u -d tomorrow +%F')).toBe('2026-03-03\n')
    await ws.shell('touch /data/a')
    // ls shows the time, not the year, of a file stamped before now.
    clock.advance(60)
    expect(await out(ws, 'ls -l /data')).toContain(' Mar  2 09:00 a\n')
    // Making a moves its folder's time too, as on a disk.
    expect(await out(ws, 'find /data -mtime -1')).toBe('/data\n/data/a\n')
    expect(await out(ws, "echo '{}' | jq -r 'now|todate'")).toBe('2026-03-02T09:01:00Z\n')
  })

  it("dates the workspace's own entries and its history on its clock", async () => {
    // The mounts are built before the workspace's clock binds, and a write
    // records its op before the next line does: none of it may carry the
    // host's time.
    const ws = started('2026-03-02T09:00:00Z')
    await ws.shell('touch /data/a')
    const line = "stat -c '%n %y' / /data /dev /dev/null /usr/bin /.bash_history"
    for (const row of (await out(ws, line)).trimEnd().split('\n')) {
      expect(row).toContain(' 2026-03-02 09:00:00.')
    }
    expect((await out(ws, 'cat /.bash_history')).split('\n').slice(0, 4)).toEqual([
      '#1772442000',
      'touch /data/a',
      '#1772442000',
      line,
    ])
  })

  it('records a ws.vfs call on the workspace clock', async () => {
    // A base clock past system_time: a call stamped on it would raise every
    // later history entry to its time.
    const ws = started('2026-03-02T09:00:00Z', new ManualClock(2_000_000_000))
    await ws.vfs.write('/data/b', 'x')
    for (let tries = 0; tries < 100; tries++) {
      const events = await ws.observer.events()
      if (events.some((e) => e.path === '/data/b')) break
      await Promise.resolve()
    }
    await ws.shell('touch /data/a')
    expect((await out(ws, 'cat /.bash_history')).split('\n').slice(0, 2)).toEqual([
      '#1772442000',
      'touch /data/a',
    ])
  })

  it('counts find -mtime in whole days on the workspace clock', async () => {
    const clock = new ManualClock(1_000_000)
    const ws = started('2026-03-02T09:00:00Z', clock)
    await ws.shell('touch /data/a')
    clock.advance(23 * 3600)
    expect(await out(ws, 'find /data/a -mtime +0')).toBe('')
    expect(await out(ws, 'find /data/a -mtime 0')).toBe('/data/a\n')
    clock.advance(13 * 3600)
    expect(await out(ws, 'find /data/a -mtime +0')).toBe('/data/a\n')
    expect(await out(ws, 'find /data/a -mtime +1')).toBe('')
    expect(await out(ws, 'find /data/a -mtime 1')).toBe('/data/a\n')
  })

  it('decides a find time test under -o or ! per entry', async () => {
    const clock = new ManualClock(1_000_000)
    const ws = started('2026-03-02T09:00:00Z', clock)
    await ws.shell('touch /data/keep; mkdir /data/d')
    clock.advance(3600)
    expect(await out(ws, 'find /data/keep -mtime +0 -o -name keep')).toBe('/data/keep\n')
    expect(await out(ws, 'find /data/keep -mtime +1 -o -name keep')).toBe('/data/keep\n')
    expect(await out(ws, 'find /data/keep ! -mtime +0')).toBe('/data/keep\n')
    expect(await out(ws, 'find /data/keep \\( -mtime +0 \\)')).toBe('')
    expect(await out(ws, 'find /data -name keep ! -mtime +0')).toBe('/data/keep\n')
    expect(await out(ws, 'find /data -name keep \\( -mtime +0 \\)')).toBe('')
    expect(await out(ws, 'find /data/d -mtime +0 -o -name x')).toBe('')
    expect(await out(ws, 'find /data/d ! -mtime +0')).toBe('/data/d\n')
    expect(await out(ws, 'find /data -mtime +0 -o -name x')).toBe('')
  })

  it('stamps copies and processes', async () => {
    const ws = started('2026-03-02T09:00:00Z')
    const line =
      'mkdir /data/t && echo x > /data/t/a && cp /data/t/a /data/b && ' +
      'cp -r /data/t /data/u && ls -l --time-style=+%F /data/b /data/u/a'
    expect((await out(ws, line)).split(' 2026-03-02 ').length - 1).toBe(2)
    expect(await out(ws, 'ps -o lstart=')).toContain('Mar  2')
  })

  it('ticks with the workspace clock', async () => {
    const clock = new ManualClock(1_000_000)
    const ws = started('2026-03-02T09:00:00+08:00', clock)
    clock.advance(90)
    expect(await out(ws, 'date -u +%T')).toBe('01:01:30\n')
  })

  it('stamps a file op outside any line', async () => {
    const ws = started('2026-03-02T09:00:00Z')
    await ws.dispatch('write', '/data/b', [new TextEncoder().encode('x')])
    expect((await ws.vfs.stat('/data/b')).modified).toBe('2026-03-02T09:00:00Z')
  })

  it("keeps the host's time when unset", async () => {
    const ws = started(null, new ManualClock(0))
    expect(await out(ws, 'date -u +%Y')).toBe(`${String(new Date().getUTCFullYear())}\n`)
    expect(ws.systemTime).toBeNull()
  })

  it('reports and carries the setting as written', async () => {
    const ws = started('2026-03-02T09:00:00Z')
    expect(ws.systemTime).toBe('2026-03-02T09:00:00Z')
    const loaded = await Workspace.load(await ws.snapshot())
    workspaces.push(loaded)
    expect(loaded.systemTime).toBe('2026-03-02T09:00:00Z')
    expect(await out(loaded, 'date -u +%F')).toBe('2026-03-02\n')
  })
})

describe('parseSystemTime', () => {
  it.each([
    ['2026-03-02T09:00:00Z', 1772442000],
    ['2026-03-02T09:00Z', 1772442000],
    ['2026-03-02T09:00:00+08:00', 1772413200],
    ['2026-03-02T09:00:00.1234567Z', 1772442000.123],
    ['2028-02-29T00:00:00Z', 1835395200],
  ])('reads %s', (text, seconds) => {
    expect(parseSystemTime(text)).toBeCloseTo(seconds, 6)
  })

  it.each([
    '2026-03-02',
    '2026-03-02T09:00:00',
    '2026-02-30T09:00:00Z',
    '2026-03-02T24:00:00Z',
    '2026-03-02T09:00:60Z',
    '2026-03-02T09:00:00+24:00',
    '2026-03-02T09:00:00+08:99',
    '1969-12-31T23:59:59Z',
    '0050-01-01T00:00:00Z',
    '2262-01-01T00:00:00Z',
  ])('refuses %s', (text) => {
    expect(() => parseSystemTime(text)).toThrow('is not an ISO 8601 instant with an offset')
  })
})

describe('SECONDS on the system clock', () => {
  it('counts on the line clock and keeps an assignment across lines', async () => {
    const clock = new ManualClock(1_000_000)
    const ws = started('2026-03-02T09:00:00Z', clock)
    try {
      expect(await out(ws, 'echo $SECONDS')).toBe('0\n')
      await ws.shell('SECONDS=100')
      clock.advance(5)
      expect(await out(ws, 'echo $SECONDS')).toBe('105\n')
    } finally {
      await ws.close()
    }
  })
})
