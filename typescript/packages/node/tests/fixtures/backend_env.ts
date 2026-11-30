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

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { BaseVFS } from '@struktoai/mirage-core/vfs/base'
import { RAMVFS } from '@struktoai/mirage-core/vfs/ram/ram'
import { MountMode } from '@struktoai/mirage-core/types'
import { DiskVFS } from '../../src/vfs/disk/disk.ts'
import { Workspace } from '../../src/workspace.ts'

const DEC = new TextDecoder()

export type BackendKind = 'ram' | 'disk'

/** One backend mounted read-write at /data, with /data as the cwd. */
export interface BackendEnv {
  kind: BackendKind
  ws: Workspace
  run(cmd: string, stdin?: Uint8Array | null): Promise<string>
  createFile(relativePath: string, content: Uint8Array): void
  cleanup(): Promise<void>
}

async function runLine(ws: Workspace, cmd: string, stdin: Uint8Array | null): Promise<string> {
  ws.cwd = '/data'
  const io = await ws.shell(cmd, stdin === null ? {} : { stdin })
  return DEC.decode(io.stdout)
}

function makeRamEnv(): BackendEnv {
  const vfs = new RAMVFS()
  const ws = new Workspace({ '/data': vfs }, { mode: MountMode.WRITE })
  return {
    kind: 'ram',
    ws,
    createFile(relative, content) {
      const remote = '/' + relative
      const parts = relative.split('/')
      for (let i = 1; i < parts.length; i++) {
        vfs.store.dirs.add('/' + parts.slice(0, i).join('/'))
      }
      vfs.store.files.set(remote, content)
      // A file on disk carries an mtime, and -mtime windows exclude
      // unknown-mtime entries, so a RAM file gets one too.
      vfs.store.modified.set(remote, new Date().toISOString())
    },
    run(cmd, stdin = null) {
      return runLine(ws, cmd, stdin)
    },
    async cleanup() {
      await ws.close()
    },
  }
}

function makeDiskEnv(): BackendEnv {
  const tmp = mkdtempSync(join(tmpdir(), 'mirage-backend-disk-'))
  const diskRoot = join(tmp, 'disk')
  mkdirSync(diskRoot, { recursive: true })
  const ws = new Workspace({ '/data': new DiskVFS({ root: diskRoot }) }, { mode: MountMode.WRITE })
  return {
    kind: 'disk',
    ws,
    createFile(relative, content) {
      const local = join(diskRoot, relative)
      mkdirSync(dirname(local), { recursive: true })
      writeFileSync(local, content)
    },
    run(cmd, stdin = null) {
      return runLine(ws, cmd, stdin)
    },
    async cleanup() {
      await ws.close()
      rmSync(tmp, { recursive: true, force: true })
    },
  }
}

export const BACKENDS: readonly BackendKind[] = ['ram', 'disk'] as const

export function makeEnv(kind: BackendKind): BackendEnv {
  if (kind === 'ram') return makeRamEnv()
  return makeDiskEnv()
}

/** Two backends mounted at /m1 and /m2, with /m1 as the cwd. */
export interface CrossEnv {
  kinds: readonly [BackendKind, BackendKind]
  ws: Workspace
  createFile(mountIdx: 1 | 2, relativePath: string, content: Uint8Array): void
  run(cmd: string): Promise<string>
  exit(cmd: string): Promise<number>
  stderr(cmd: string): Promise<string>
  cleanup(): Promise<void>
}

interface MountHandle {
  kind: BackendKind
  vfs: BaseVFS
  diskRoot: string | null
  ramVfs: RAMVFS | null
}

function makeMount(kind: BackendKind, tmp: string, idx: number): MountHandle {
  if (kind === 'ram') {
    const vfs = new RAMVFS()
    return { kind, vfs, diskRoot: null, ramVfs: vfs }
  }
  const diskRoot = join(tmp, `disk${String(idx)}`)
  mkdirSync(diskRoot, { recursive: true })
  const vfs = new DiskVFS({ root: diskRoot })
  return { kind, vfs, diskRoot, ramVfs: null }
}

function writeToMount(mount: MountHandle, relative: string, content: Uint8Array): void {
  if (mount.kind === 'ram') {
    const ram = mount.ramVfs
    if (ram === null) throw new Error('ram mount missing VFS')
    const parts = relative.split('/')
    for (let i = 1; i < parts.length; i++) {
      ram.store.dirs.add('/' + parts.slice(0, i).join('/'))
    }
    ram.store.files.set('/' + relative, content)
    ram.store.modified.set('/' + relative, new Date().toISOString())
    return
  }
  if (mount.diskRoot === null) throw new Error('disk mount missing root')
  const local = join(mount.diskRoot, relative)
  mkdirSync(dirname(local), { recursive: true })
  writeFileSync(local, content)
}

export function makeCrossEnv(kinds: readonly [BackendKind, BackendKind]): CrossEnv {
  const tmp = mkdtempSync(join(tmpdir(), 'mirage-backend-cross-'))
  const m1 = makeMount(kinds[0], tmp, 1)
  const m2 = makeMount(kinds[1], tmp, 2)
  const ws = new Workspace({ '/m1': m1.vfs, '/m2': m2.vfs }, { mode: MountMode.WRITE })
  ws.cwd = '/m1'

  return {
    kinds,
    ws,
    createFile(mountIdx, relative, content) {
      const mount = mountIdx === 1 ? m1 : m2
      writeToMount(mount, relative, content)
    },
    async run(cmd) {
      const io = await ws.shell(cmd)
      return DEC.decode(io.stdout)
    },
    async exit(cmd) {
      const io = await ws.shell(cmd)
      return io.exitCode
    },
    async stderr(cmd) {
      const io = await ws.shell(cmd)
      return DEC.decode(io.stderr)
    },
    async cleanup() {
      await ws.close()
      rmSync(tmp, { recursive: true, force: true })
    },
  }
}

export const CROSS_MOUNT_PAIRS: readonly (readonly [BackendKind, BackendKind])[] = [
  ['ram', 'ram'],
  ['ram', 'disk'],
  ['disk', 'ram'],
] as const
