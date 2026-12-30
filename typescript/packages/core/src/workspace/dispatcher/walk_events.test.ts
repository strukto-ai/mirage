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

import { spec, byCommand } from '../../../tests/fixtures/dispatched_ops.ts'
import { type CallerDispatchFn } from '../../context/session_context.ts'
import { describe, expect, it, vi } from 'vitest'
import { setCurrentSession } from '../../context/session_context.ts'
import { MountEntry } from '../mount/mount.ts'
import { WalkEvent } from '../../rs/namespace.ts'
import { vfsCall } from '../../vfs/call.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import { MountMode, PathSpec, Effect } from '../../types.ts'
import { SessionState } from '../session/session.ts'
import { Workspace } from '../workspace/workspace.ts'

// An EntryGate that refuses one path and remembers what it was asked.
function refusing(refused: string) {
  const asked: string[] = []
  return {
    asked,
    gate: {
      scoped: true,
      granted: [],
      judged: new Set<string>(),
      check: (virtual: string): void => {
        asked.push(virtual)
        if (virtual === refused) throw new Error(`sealed ${virtual}`)
      },
      scopes: (): boolean => false,
      refusal: (virtual: string): string | null => (virtual === refused ? 'sealed' : null),
      checkMoved: (): string[] => [],
    },
  }
}

// A workspace with a linked directory and a link to a file inside it.
async function linkedWs(): Promise<Workspace> {
  const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
  await ws.shell(
    'mkdir -p /data/real && echo s > /data/real/secret && ' +
      'ln -s /data/real /data/alias && ln -s /data/real/secret /data/flink',
  )
  return ws
}

const text = async (ws: Workspace, virtual: string): Promise<string> =>
  new TextDecoder().decode((await ws.dispatch('read', virtual)) as Uint8Array)

describe("a command's own op is judged on the paths the dispatcher reaches", () => {
  // Each spelling once, in the order the dispatcher meets it: as handed in,
  // walked, then followed. A refused op leaves the bytes alone; one the
  // command did not make is the dispatcher's alone.
  it('judges every spelling once', async () => {
    const ws = await linkedWs()
    try {
      await ws.shell(
        'echo new > /data/real/other && echo o > /data/other && ' +
          'ln -s /data/other /data/real/flink2',
      )
      const { gate, asked } = refusing('/data/real/secret')
      for (const [op, virtual, args, kwargs] of [
        ['unlink', '/data/alias/secret', [], {}],
        ['rename', '/data/real/other', [spec('/data/alias/secret')], {}],
        ['read', '/data/flink', [], {}],
        ['write', '/data/alias/secret', [new TextEncoder().encode('x\n')], { nofollow: true }],
      ] as const) {
        await expect(byCommand(ws, gate, op, virtual, args, kwargs)).rejects.toThrow('sealed')
      }
      expect(asked).toEqual([
        '/data/alias/secret',
        '/data/real/secret',
        '/data/real/other',
        '/data/alias/secret',
        '/data/real/secret',
        '/data/flink',
        '/data/real/secret',
        '/data/alias/secret',
        '/data/real/secret',
      ])
      expect(await text(ws, '/data/real/secret')).toBe('s\n')
      expect(await text(ws, '/data/real/other')).toBe('new\n')
      const walked = refusing('/data/real/flink2')
      await expect(byCommand(ws, walked.gate, 'read', '/data/alias/flink2')).rejects.toThrow(
        'sealed',
      )
      expect(walked.asked).toEqual(['/data/alias/flink2', '/data/real/flink2'])
      await ws.dispatch('unlink', '/data/alias/secret')
      await expect(text(ws, '/data/real/secret')).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      await ws.close()
    }
  })

  // A copy writes through a link at its destination, so the gate judges the
  // file the link names, not only the link's own spelling.
  it('judges a copy where its destination link leads', async () => {
    const ws = await linkedWs()
    try {
      await ws.shell('echo c > /data/source')
      const { gate, asked } = refusing('/data/real/secret')
      await expect(
        byCommand(ws, gate, 'copy', '/data/source', [spec('/data/flink')]),
      ).rejects.toThrow('sealed')
      expect(asked.at(-1)).toBe('/data/real/secret')
      expect(await text(ws, '/data/real/secret')).toBe('s\n')
    } finally {
      await ws.close()
    }
  })

  // The second argument's dots are probed after the first argument is
  // judged; a link the first was walked through goes before the walk is
  // asked again, and the second argument is still judged once its walk is
  // done.
  it('judges an argument when a link moves under a probe', async () => {
    class PairRAM extends RAMVFS {
      @vfsCall({ effect: Effect.READ })
      pair(path: PathSpec, first: PathSpec, second: PathSpec): string[] {
        return [path.virtual, first.virtual, second.virtual]
      }
    }
    const ws = new Workspace({ '/data': new PairRAM() }, { mode: MountMode.WRITE })
    try {
      await ws.shell(
        'mkdir -p /data/real /data/d && echo s > /data/real/secret && ' +
          'echo f > /data/f && ln -s /data/real /data/alias',
      )
      const nodes = ws.namespace.nodes
      const followLater = nodes.followLater.bind(nodes)
      let rounds = 0
      nodes.followLater = (...args: Parameters<typeof followLater>) => {
        rounds += 1
        if (rounds === 2) nodes.unlink('/data/alias')
        return followLater(...args)
      }
      const second = new PathSpec({
        virtual: '/data/f',
        directory: '/data/',
        vfsPath: 'f',
        rawPath: 'd/../f',
        dotted: '/data/d/../f',
      })
      const { gate, asked } = refusing('/data/f')
      await expect(
        byCommand(ws, gate, 'pair', '/data/real', [spec('/data/alias/secret'), second]),
      ).rejects.toThrow('sealed')
      expect(rounds).toBeGreaterThan(2)
      expect(asked.at(-1)).toBe('/data/f')
    } finally {
      await ws.close()
    }
  })

  // The link in front of the first dot leads elsewhere once its probe is
  // answered. That answer proves only the directory it was asked of, so the
  // walk asks where the link now leads and finds it missing; taken as proof
  // of the new target it let the op reach the file beside it.
  it('asks a dot walk again where a link moves under a probe', async () => {
    const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      await ws.shell(
        'mkdir -p /data/a/good /data/b/x && echo f > /data/b/f && ln -s /data/a/good /data/l',
      )
      const nodes = ws.namespace.nodes
      const walk = nodes.walk.bind(nodes)
      const asked: string[] = []
      const moved: Promise<void>[] = []
      nodes.walk = (...args: Parameters<typeof walk>) => {
        if (args[6].length === 1 && moved.length === 0) {
          moved.push(ws.namespace.symlink('/data/l', '/data/b/missing', 0))
        }
        const events = walk(...args)
        const last = events.at(-1)
        if (last?.[0] === WalkEvent.PROBE) asked.push(last[1] as string)
        return events
      }
      const dotted = new PathSpec({
        virtual: '/data/f',
        directory: '/data/',
        vfsPath: 'f',
        rawPath: 'l/../x/../f',
        dotted: '/data/l/../x/../f',
      })
      const dispatcher = (ws as unknown as { dispatcher: { dispatch: CallerDispatchFn } })
        .dispatcher
      await expect(dispatcher.dispatch('stat', dotted)).rejects.toMatchObject({ code: 'ENOENT' })
      await Promise.all(moved)
      expect(asked).toEqual(['/data/a/good', '/data/b/missing', '/data/b'])
    } finally {
      await ws.close()
    }
  })

  // The link table answers unlink of a link: a rule on the link name holds
  // before that answer, and one on the referent is never asked.
  it('judges a link removal on the link entry', async () => {
    const ws = await linkedWs()
    try {
      await expect(
        byCommand(ws, refusing('/data/flink').gate, 'unlink', '/data/flink'),
      ).rejects.toThrow('sealed')
      const referent = refusing('/data/real/secret')
      await byCommand(ws, referent.gate, 'unlink', '/data/flink')
      expect(referent.asked).toEqual(['/data/flink'])
      expect(await text(ws, '/data/real/secret')).toBe('s\n')
    } finally {
      await ws.close()
    }
  })

  // A write into hidden space, a link there, a hidden rename endpoint and
  // one behind a linked parent are missing, and the gate is never asked.
  it('answers hidden space before any rule', async () => {
    const ws = await linkedWs()
    try {
      await ws.shell(
        'mkdir -p /data/hid && echo h > /data/hid/h && ' +
          'ln -s /data/hid /data/halias && ln -s /data/hid/h /data/hlink',
      )
      const session = new SessionState({
        sessionId: 'hider',
        visibility: { paths: { paths: ['/data/hid'] } },
      })
      const { gate, asked } = refusing('/data/real/secret')
      await setCurrentSession(session, async () => {
        for (const [op, virtual, args] of [
          ['write', '/data/hid/x', [new TextEncoder().encode('x\n')]],
          ['read', '/data/hlink', []],
          ['rename', '/data/real/secret', [spec('/data/hid/x')]],
          ['rename', '/data/hid/h', [spec('/data/real/moved')]],
          ['rename', '/data/real/secret', [spec('/data/halias/x')]],
        ] as const) {
          await expect(byCommand(ws, gate, op, virtual, args)).rejects.toMatchObject({
            code: 'ENOENT',
          })
        }
      })
      expect(asked).toEqual([])
    } finally {
      await ws.close()
    }
  })

  // The mount's op sees only its own arguments, whoever made the call. A
  // call with no gate is the dispatcher's alone, as Python's rule_gate=None.
  it('never forwards the caller to the op', async () => {
    const ws = await linkedWs()
    const spy = vi.spyOn(MountEntry.prototype, 'callKeyed')
    try {
      const { gate, asked } = refusing('/nothing')
      await byCommand(ws, gate, 'read', '/data/real/secret')
      const seen = spy.mock.calls.map((call) => call[3])
      expect(seen.length).toBeGreaterThan(0)
      expect(seen.every((kw) => kw === undefined || !('ruleGate' in kw))).toBe(true)
      expect(asked).toEqual(['/data/real/secret'])
      const [read] = await byCommand(ws, null, 'read', '/data/real/secret')
      expect(new TextDecoder().decode(read as Uint8Array)).toBe('s\n')
    } finally {
      spy.mockRestore()
      await ws.close()
    }
  })
})

it('path admission checks aliases without backend I/O', async () => {
  const ram = new RAMVFS()
  const ws = new Workspace({ '/data': ram }, { mode: MountMode.WRITE })
  try {
    await ws.shell('mkdir /data/real; ln -s /data/real /data/alias')
    const call = vi
      .spyOn(MountEntry.prototype, 'callKeyed')
      .mockRejectedValue(new Error('unexpected backend call'))
    const probe = { admit_only: true }
    await expect(
      byCommand(ws, refusing('/data/alias/new').gate, 'stat', '/data/alias/new', [], probe),
    ).rejects.toThrow('sealed')
    const { gate, asked } = refusing('/unrelated')
    const [result] = await byCommand(ws, gate, 'stat', '/data/alias/new', [], probe)
    expect(result).toBeNull()
    expect(asked).toEqual(['/data/alias/new', '/data/real/new'])
    expect(call).not.toHaveBeenCalled()
    call.mockRestore()
  } finally {
    await ws.close()
  }
})
