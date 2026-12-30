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

import {
  PathSpec,
  FileStat,
  FileType,
  ContentType,
  type ReaddirFn,
  type StatFn,
  type PrimitiveCopy,
} from '../../src/types.ts'
import { rstripSlash } from '../../src/utils/slash.ts'
import { mountKey } from '../../src/utils/key_prefix.ts'
import { enoent } from '../../src/errors/fs.ts'
import { type CpFlags, cpFlags } from '../../src/commands/builtin/generic/cp/types.ts'
import { type ByteSource, type IOResult, materialize } from '../../src/io/types.ts'
import { cpGeneric } from '../../src/commands/builtin/generic/cp/cp.ts'
import type { FaultRAM } from '../../src/test-utils.ts'
import { readFileSync } from 'node:fs'
import type { Workspace } from '../../src/workspace/workspace/workspace.ts'
import { expect } from 'vitest'

export function keyOf(p: PathSpec | string): string {
  return rstripSlash(typeof p === 'string' ? p : p.virtual)
}

export function specOf(path: string): PathSpec {
  return new PathSpec({
    virtual: path,
    directory: path,
    resolved: false,
    vfsPath: mountKey(path, ''),
  })
}

export function makeBackend(
  files: Map<string, Uint8Array>,
  dirs: Set<string>,
  mtimes?: Map<string, string>,
) {
  const stat = (p: PathSpec): Promise<FileStat> => {
    const k = keyOf(p)
    if (dirs.has(k)) {
      return Promise.resolve(
        new FileStat({ name: k.split('/').pop() ?? '', type: FileType.DIRECTORY }),
      )
    }
    const data = files.get(k)
    if (data === undefined) return Promise.reject(enoent(k))
    return Promise.resolve(
      new FileStat({
        name: k.split('/').pop() ?? '',
        type: FileType.FILE,
        content: ContentType.TEXT,
        modified: mtimes?.get(k) ?? null,
      }),
    )
  }
  const copy = (src: PathSpec, dst: PathSpec): Promise<void> => {
    const data = files.get(keyOf(src))
    if (data === undefined) return Promise.reject(enoent(keyOf(src)))
    files.set(keyOf(dst), data)
    return Promise.resolve()
  }
  const find = (p: PathSpec): Promise<string[]> => {
    const base = keyOf(p) + '/'
    return Promise.resolve([...files.keys()].filter((k) => k.startsWith(base)).sort())
  }
  return { stat, copy, find }
}

export interface RunOpts {
  recursive?: boolean
  no_clobber?: boolean
  verbose?: boolean
  flags?: CpFlags
  mtimes?: Map<string, string>
  readdir?: ReaddirFn
}

export async function runCp(
  files: Map<string, Uint8Array>,
  dirs: Set<string>,
  paths: string[],
  opts: RunOpts = {},
): Promise<[ByteSource | null, IOResult]> {
  const { stat, copy, find } = makeBackend(files, dirs, opts.mtimes)
  const flags =
    opts.flags ??
    cpFlags({
      recursive: opts.recursive === true,
      noClobber: opts.no_clobber === true,
      verbose: opts.verbose === true,
    })
  return cpGeneric(paths.map(specOf), stat, { copy, find }, flags, undefined, opts.readdir)
}

export type CopyCase = [line: string, stdout: string, stderr: string, status: number]

export type RefusalCase = [faults: ConstructorParameters<typeof FaultRAM>[0], ...CopyCase]

export const copyCases = JSON.parse(
  readFileSync(new URL('../../../../../integ/fixtures/commands/cp.json', import.meta.url), 'utf8'),
) as {
  single_mount: CopyCase[]
  cross_mount: CopyCase[]
  refusals: RefusalCase[]
  cross_mount_refusals: RefusalCase[]
  stdin_links: CopyCase[]
}

export async function checkCopyCase(
  ws: Workspace,
  [line, stdout, stderr, status]: CopyCase,
): Promise<void> {
  try {
    await ws.shell('cd /data')
    const io = await ws.shell(line)
    const dec = new TextDecoder()
    expect([dec.decode(io.stdout), dec.decode(io.stderr), io.exitCode]).toEqual([
      stdout,
      stderr,
      status,
    ])
  } finally {
    await ws.close()
  }
}

export interface PrimitiveFails {
  readFails?: Map<string, Error>
  writeFails?: Map<string, Error>
  statFails?: Map<string, Error>
}

export function makePrimitive(
  files: Map<string, Uint8Array>,
  dirs: Set<string>,
  fails: PrimitiveFails,
) {
  const backend = makeBackend(files, dirs)
  const statErr = fails.statFails ?? new Map<string, Error>()
  const stat: StatFn = (p) => {
    const err = statErr.get(keyOf(p))
    return err === undefined ? backend.stat(p) : Promise.reject(err)
  }
  const readErr = fails.readFails ?? new Map<string, Error>()
  const writeErr = fails.writeFails ?? new Map<string, Error>()
  const read = async function* (p: PathSpec): AsyncIterable<Uint8Array> {
    await Promise.resolve()
    const err = readErr.get(keyOf(p))
    if (err !== undefined) throw err
    const data = files.get(keyOf(p))
    if (data === undefined) throw enoent(keyOf(p))
    yield data
  }
  const write = async (p: PathSpec, data: ByteSource): Promise<void> => {
    const err = writeErr.get(keyOf(p))
    if (err !== undefined) return Promise.reject(err)
    files.set(keyOf(p), await materialize(data))
    return Promise.resolve()
  }
  const mkdir = (p: PathSpec): Promise<void> => {
    dirs.add(keyOf(p))
    return Promise.resolve()
  }
  const readdir = (p: PathSpec): Promise<string[]> => {
    const base = keyOf(p) + '/'
    const children = new Set<string>()
    for (const k of [...files.keys(), ...dirs]) {
      if (k.startsWith(base)) children.add(base + (k.slice(base.length).split('/')[0] ?? ''))
    }
    return Promise.resolve([...children].sort())
  }
  const strategy: PrimitiveCopy = { read, write, mkdir, readdir }
  return { stat, strategy }
}

export async function runPrimitive(
  files: Map<string, Uint8Array>,
  dirs: Set<string>,
  paths: string[],
  fails: PrimitiveFails = {},
  flags: CpFlags = cpFlags(),
): Promise<[ByteSource | null, IOResult]> {
  const { stat, strategy } = makePrimitive(files, dirs, fails)
  return cpGeneric(paths.map(specOf), stat, strategy, flags)
}
