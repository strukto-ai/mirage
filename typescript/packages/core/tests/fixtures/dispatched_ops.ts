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

import type { Handed } from '../../src/vfs/types.ts'
import { VFS } from '../../src/vfs/base.ts'
import { DirListing } from '../../src/types.ts'
import { RAMVFS } from '../../src/vfs/ram/ram.ts'
import { PathSpec, type FileStat, MountMode } from '../../src/types.ts'
import { mountedPath } from '../../src/utils/key_prefix.ts'
import { SessionState } from '../../src/workspace/session/session.ts'
import type { Mount } from '../../src/workspace/mount/spec.ts'
import { Workspace } from '../../src/workspace/workspace/workspace.ts'
import { MontyRuntime } from '../../src/runtime/python/monty/runtime.ts'
import { SessionProfile } from '../../src/policy/profile.ts'
import { expect } from 'vitest'
import type { EntryGate } from '../../src/policy/types.ts'
import type { IOResult } from '../../src/io/types.ts'
import { type CallerDispatchFn, currentCaller } from '../../src/context/session_context.ts'

const DEC = new TextDecoder()

// A RAM mount whose searches answer every file it holds and whose walk guard
// keeps the count it is handed. Twin of Python's SearchedRAM.
export class SearchedRAM extends RAMVFS {
  readonly counted: (number | null)[] = []

  override filesContaining(path: PathSpec): Promise<PathSpec[] | null> {
    return Promise.resolve([...this.store.files.keys()].map((key) => mountedPath(path, key)))
  }

  override beforeFullWalk(_path: PathSpec, files: number | null): Promise<void> {
    this.counted.push(files)
    return Promise.resolve()
  }
}

// A RAM mount held to a `walkLimit` with no guard of its own. Twin of
// Python's LimitedRAM.
export class LimitedRAM extends RAMVFS {
  override walkLimit = 2
}

// The same mount with no tree read, so a walk is counted by listing each
// directory. Twin of Python's ListedRAM.
export class ListedRAM extends LimitedRAM {
  readonly listed: string[] = []

  override readdir(path: PathSpec): Promise<FileStat[]> {
    this.listed.push(path.virtual)
    return super.readdir(path)
  }
}

// A RAM mount whose listing stops at a walk's limit. Twin of Python's CutRAM.
export class CutRAM extends RAMVFS {
  readonly asked: (number | undefined)[] = []

  constructor() {
    super()
    this.store.dirs.add('/d')
    for (const name of ['a', 'b', 'sec']) this.store.files.set(`/d/${name}`, new Uint8Array())
  }
}

export function searched(): SearchedRAM {
  const vfs = new SearchedRAM()
  vfs.store.dirs.add('/d')
  vfs.store.dirs.add('/d/secret')
  vfs.store.files.set('/d/a.txt', new TextEncoder().encode('a\n'))
  vfs.store.files.set('/d/secret/b.txt', new TextEncoder().encode('b\n'))
  return vfs
}

export function secretHidden(): SessionState {
  return new SessionState({
    sessionId: 'agent',
    visibility: { paths: { paths: ['/ram/d/secret'] } },
  })
}

/** A command rule on `paths`, as a profile spells it. */
export const deny = (...paths: string[]) => ({ decision: 'deny' as const, reason: 'kept', paths })

export const ask = (...paths: string[]) => ({ ...deny(...paths), decision: 'ask' as const })

export type Rules = Record<string, 'allow' | ReturnType<typeof deny | typeof ask>>

/** A workspace holding a folder `/r/box`, whose session `s` runs under command rules. */
export async function ruled(
  commands: Rules,
  vfs: RAMVFS | Mount = new RAMVFS(),
  hide: string[] = [],
  write?: 'staged',
): Promise<Workspace> {
  const ws = new Workspace(
    { '/r': vfs },
    {
      mode: MountMode.EXEC,
      machines: [new MontyRuntime()],
      profiles: { s: SessionProfile({ commands, paths: { hide } }) },
      ...(write === undefined ? {} : { write }),
    },
  )
  const made = await ws.shell(
    'mkdir -p /r/box/in /r/empty /r/full && cd /r/box && echo k > key && ' +
      'echo d > in/deep && ln -s in link && echo o > /r/full/key',
  )
  expect(DEC.decode(made.stderr)).toBe('')
  ws.createSession('s', { profile: 's' })
  return ws
}

export const tree = async (ws: Workspace): Promise<string> =>
  DEC.decode((await ws.shell('find /r | sort; cat /r/box/key /r/full/key')).stdout)

export const spec = (virtual: string): PathSpec => PathSpec.fromStrPath(virtual)

// An op a command makes, with its gate: what the command's bound dispatch
// passes.
export const byCommand = (
  ws: Workspace,
  gate: EntryGate | null,
  op: string,
  virtual: string,
  args: readonly unknown[] = [],
  kwargs: Record<string, unknown> = {},
): Promise<[unknown, IOResult]> =>
  (ws as unknown as { dispatcher: { dispatch: CallerDispatchFn } }).dispatcher.dispatch(
    op,
    spec(virtual),
    args,
    kwargs,
    undefined,
    { ...currentCaller(), ruleGate: gate },
  )

Object.defineProperty(ListedRAM.prototype, 'readTree', {
  value: (VFS.prototype as unknown as Record<string, unknown>).readTree,
})

// RAMVFS narrows readdir to a plain array, so the cut listing goes on the
// prototype.
Object.defineProperty(CutRAM.prototype, 'readdir', {
  value: async function (this: CutRAM, path: PathSpec, handed?: Handed) {
    const limit = handed?.limit
    this.asked.push(limit)
    const rows = await RAMVFS.prototype.readdir.call(this, path)
    if (limit === undefined || rows.length < limit) return rows
    return new DirListing({ entries: rows.slice(0, limit), partial: true })
  },
})
