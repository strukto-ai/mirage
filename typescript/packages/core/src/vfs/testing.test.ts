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

import type { ByteSource } from '../io/types.ts'
import { describe, expect, it, vi } from 'vitest'
import { RAMState } from '../core/ram/client.ts'
import { read as ramRead } from '../core/ram/fs/read.ts'
import { readdir as ramReaddir } from '../core/ram/fs/readdir.ts'
import { stat as ramStat } from '../core/ram/fs/stat.ts'
import { write as ramWrite } from '../core/ram/fs/write.ts'
import { eacces, enoent } from '../errors/fs.ts'
import { FileStat, FileType, PathSpec } from '../types.ts'
import type { Handed } from './types.ts'
import { sliceWindow } from '../utils/ranges.ts'
import { Workspace } from '../workspace/workspace/workspace.ts'
import { VFS } from './base.ts'
import { RAMVFS } from './ram/ram.ts'
import { RAMStore } from './ram/store.ts'
import type { ConditionSupport } from '../cache/types.ts'
import {
  checkMutationContract,
  checkReadContract,
  type MutationFixture,
  type ReadFixture,
} from './testing.ts'

const FILE = new PathSpec({ virtual: '/data/a.txt', directory: '/data', vfsPath: 'a.txt' })
const DIRECTORY = new PathSpec({ virtual: '/data', directory: '/', vfsPath: '' })
const MISSING = new PathSpec({ virtual: '/data/missing', directory: '/data', vfsPath: 'missing' })
const CONTENT = new TextEncoder().encode('é: hello\n')
const FIXTURE: ReadFixture = {
  file: FILE,
  directory: DIRECTORY,
  missing: MISSING,
  content: CONTENT,
}
const DOC = new PathSpec({
  virtual: '/data/a.gdoc.json',
  directory: '/data',
  vfsPath: 'a.gdoc.json',
})
const DOC_MISSING = new PathSpec({
  virtual: '/data/missing.gdoc.json',
  directory: '/data',
  vfsPath: 'missing.gdoc.json',
})

/** The three required reads over a RAM store, whole reads sliced. */
class Minimal extends VFS<RAMState> {
  override readdir(path: PathSpec): Promise<FileStat[]> {
    return ramReaddir(this.client, path)
  }

  override read(
    path: PathSpec,
    _handed?: Handed,
    offset = 0,
    size: number | null = null,
  ): Promise<ByteSource> | AsyncIterable<Uint8Array> {
    return ramRead(this.client, path).then((data) => sliceWindow(data, offset, size))
  }

  override stat(path: PathSpec): Promise<FileStat> {
    return ramStat(this.client, path)
  }
}

class EndForSize extends Minimal {
  override readonly readsRanges: boolean = true

  override async read(
    path: PathSpec,
    _handed?: Handed,
    offset = 0,
    size: number | null = null,
  ): Promise<Uint8Array> {
    const data = await ramRead(this.client, path)
    return data.slice(offset, size ?? undefined)
  }
}

class LenientStat extends Minimal {
  override stat(path: PathSpec): Promise<FileStat> {
    if (path.vfsPath === MISSING.vfsPath) {
      return Promise.resolve(new FileStat({ name: 'missing', type: FileType.FILE, size: 0 }))
    }
    return super.stat(path)
  }
}

/**
 * Reads through its folder's row and answers existence from the row at the
 * path, as Box does. Mirrors Python's `RowsHanded`.
 */
class RowsHanded extends Minimal {
  override readonly handed = { read: ['parent'], exists: ['entry'] } as const

  override async read(
    path: PathSpec,
    handed?: Handed,
    offset = 0,
    size: number | null = null,
  ): Promise<ByteSource> {
    if (handed?.parent == null) throw enoent(path.virtual)
    return super.read(path, handed, offset, size)
  }

  override exists(_path: PathSpec, handed?: Handed): Promise<boolean> {
    return Promise.resolve(handed?.entry != null)
  }
}

/** Serves its one filetype through a renderer and defines no read. */
class RenderedOnly extends VFS<RAMState> {
  override readonly renderers: Readonly<Record<string, string>> = { '.gdoc.json': 'readDoc' }

  override readdir(path: PathSpec): Promise<FileStat[]> {
    return ramReaddir(this.client, path)
  }

  async readDoc(
    path: PathSpec,
    _handed?: Handed,
    offset = 0,
    size: number | null = null,
  ): Promise<Uint8Array> {
    return sliceWindow(await ramRead(this.client, path), offset, size)
  }

  override stat(path: PathSpec): Promise<FileStat> {
    return ramStat(this.client, path)
  }
}

class WholeRender extends RenderedOnly {
  override readDoc(path: PathSpec): Promise<Uint8Array> {
    return ramRead(this.client, path)
  }
}

/** Stores and streams bytes, and renders its doc filetype reversed. */
class Rendering extends Minimal {
  override readonly renderers: Readonly<Record<string, string>> = {
    '.json': 'readJson',
    '.gdoc.json': 'readDoc',
  }

  override async *read(
    path: PathSpec,
    _handed?: Handed,
    offset = 0,
    size: number | null = null,
  ): AsyncIterable<Uint8Array> {
    yield sliceWindow(await ramRead(this.client, path), offset, size)
  }

  readJson(): Promise<Uint8Array> {
    throw new Error('a .gdoc.json file renders as a doc')
  }

  async readDoc(
    path: PathSpec,
    _handed?: Handed,
    offset = 0,
    size: number | null = null,
  ): Promise<Uint8Array> {
    const data = await ramRead(this.client, path)
    return sliceWindow(data.slice().reverse(), offset, size)
  }
}

async function seeded<V extends VFS<RAMState>>(
  cls: new (options: { name: string; client: RAMState }) => V,
  content: Uint8Array,
): Promise<V> {
  const client = new RAMState(new RAMStore())
  await ramWrite(client, FILE, content)
  return new cls({ name: 'custom', client })
}

describe('the read contract', () => {
  it.each([[''], ['a'], ['ab'], ['é: hello\n']])('a minimal VFS meets it (%j)', async (text) => {
    const content = new TextEncoder().encode(text)
    await checkReadContract(await seeded(Minimal, content), { ...FIXTURE, content })
  })

  it('a builtin meets it', async () => {
    const ram = new RAMVFS()
    await ramWrite(ram.client, FILE, CONTENT)
    await checkReadContract(ram, FIXTURE)
  })

  it('a VFS handed its rows meets it', async () => {
    const file = new PathSpec({
      virtual: '/data/sub/a.txt',
      directory: '/data/sub',
      vfsPath: 'sub/a.txt',
    })
    const store = new RAMStore()
    store.dirs.add('/sub')
    const client = new RAMState(store)
    await ramWrite(client, file, CONTENT)
    await checkReadContract(new RowsHanded({ name: 'custom', client }), {
      file,
      directory: new PathSpec({ virtual: '/data/sub', directory: '/data', vfsPath: 'sub' }),
      missing: new PathSpec({
        virtual: '/data/sub/missing',
        directory: '/data/sub',
        vfsPath: 'sub/missing',
      }),
      content: CONTENT,
    })
  })

  it('a rendered filetype meets it through its renderer', async () => {
    const client = new RAMState(new RAMStore())
    await ramWrite(client, DOC, CONTENT)
    await checkReadContract(new RenderedOnly({ name: 'custom', client }), {
      file: DOC,
      directory: DIRECTORY,
      missing: DOC_MISSING,
      content: CONTENT,
    })
  })

  it.each([
    [10, 8],
    [1048577, 1048578],
  ])('head -c %i renders a file once', async (count, length) => {
    const rendered = 'r'.repeat(length)
    const shown = new TextEncoder().encode(rendered)
    class Document extends RenderedOnly {
      override readonly readsRanges = true
      calls = 0

      override async readDoc(
        path: PathSpec,
        handed?: Handed,
        offset = 0,
        size: number | null = null,
      ): Promise<Uint8Array> {
        this.calls++
        if (this.calls === 1) await ramWrite(this.client, path, shown)
        return super.readDoc(path, handed, offset, size)
      }
    }

    const client = new RAMState(new RAMStore())
    await ramWrite(client, DOC, new Uint8Array(count + 1))
    const vfs = new Document({ name: 'custom', client })
    const ws = new Workspace({ '/data': vfs })
    try {
      const result = await ws.shell(`head -c ${String(count)} ${DOC.virtual}`)
      expect(result.stdoutText).toBe(rendered.slice(0, count))
      expect([result.exitCode, result.stderrText]).toEqual([0, ''])
      expect(vfs.calls).toBe(1)
    } finally {
      await ws.close()
    }
  })

  it('checks a render apart from the stored stream', async () => {
    const client = new RAMState(new RAMStore())
    await ramWrite(client, DOC, CONTENT)
    await checkReadContract(new Rendering({ name: 'custom', client }), {
      file: DOC,
      directory: DIRECTORY,
      missing: DOC_MISSING,
      content: CONTENT.slice().reverse(),
    })
  })

  it('catches a range that uses the end instead of the size', async () => {
    await expect(checkReadContract(await seeded(EndForSize, CONTENT), FIXTURE)).rejects.toThrow(
      'offset and byte count',
    )
  })

  it('catches a renderer that ignores the window', async () => {
    const client = new RAMState(new RAMStore())
    await ramWrite(client, DOC, CONTENT)
    await expect(
      checkReadContract(new WholeRender({ name: 'custom', client }), {
        file: DOC,
        directory: DIRECTORY,
        missing: DOC_MISSING,
        content: CONTENT,
      }),
    ).rejects.toThrow('offset and byte count')
  })

  it('catches a stat that answers for a missing path', async () => {
    await expect(checkReadContract(await seeded(LenientStat, CONTENT), FIXTURE)).rejects.toThrow(
      'must raise ENOENT',
    )
  })

  it('propagates a permission failure', async () => {
    const vfs = await seeded(Minimal, CONTENT)
    vi.spyOn(vfs, 'read').mockRejectedValue(eacces(FILE.virtual))
    await expect(checkReadContract(vfs, FIXTURE)).rejects.toMatchObject({ code: 'EACCES' })
  })
})

it('rejects oversized chunks and closes the stream on contract failure', async () => {
  const vfs = new RAMVFS()
  await ramWrite(vfs.client, FILE, CONTENT)
  let closed = false
  vfs.read = async function* () {
    try {
      yield await Promise.resolve(CONTENT)
    } finally {
      closed = true
    }
  }
  await expect(checkReadContract(vfs, { ...FIXTURE, maxChunkSize: 1 })).rejects.toThrow(
    'maxChunkSize',
  )
  expect(closed).toBe(true)
})

const SCRATCH: MutationFixture = { directory: DIRECTORY, content: CONTENT }

class CopyKeepsDestination extends RAMVFS {
  override async copy(src: PathSpec, dst: PathSpec): Promise<void> {
    if (await this.exists(dst)) return
    await super.copy(src, dst)
  }
}

class RenameKeepsSource extends RAMVFS {
  override rename(src: PathSpec, dst: PathSpec): Promise<void> {
    return super.copy(src, dst)
  }
}

class RenameMissingQuietly extends RAMVFS {
  override async rename(src: PathSpec, dst: PathSpec): Promise<void> {
    if (await this.exists(src)) await super.rename(src, dst)
  }
}

/** Finds a file only through the row the mount hands it, as Box does. */
class NeedsRows extends RAMVFS {
  override readonly handed = {
    stat: ['entry'],
    unlink: ['entry'],
    rename: ['entry'],
    copy: ['entry'],
  } as const

  override stat(path: PathSpec, handed?: Handed): Promise<FileStat> {
    if (handed?.entry == null) return Promise.reject(enoent(path.virtual))
    return super.stat(path)
  }

  override unlink(path: PathSpec, handed?: Handed): Promise<void> {
    if (handed?.entry == null) return Promise.reject(enoent(path.virtual))
    return super.unlink(path)
  }

  override rename(src: PathSpec, dst: PathSpec, handed?: Handed): Promise<void> {
    if (handed?.entry == null) return Promise.reject(enoent(src.virtual))
    return super.rename(src, dst)
  }

  override copy(
    src: PathSpec,
    dst: PathSpec,
    signal?: AbortSignal,
    handed?: Handed,
  ): Promise<void> {
    if (handed?.entry == null) return Promise.reject(enoent(src.virtual))
    return super.copy(src, dst, signal)
  }
}

/** Takes no rows and counts the listings it serves. */
class CountsListings extends RAMVFS {
  listings = 0

  override readdir(path: PathSpec): Promise<FileStat[]> {
    this.listings += 1
    return super.readdir(path)
  }
}

/** Stats the same fingerprint whatever a file holds. */
class StuckFingerprint extends RAMVFS {
  override async stat(path: PathSpec): Promise<FileStat> {
    return (await super.stat(path)).with({ fingerprint: 'stuck' })
  }
}

/** Refuses to unlink the rename destination. */
class KeepsRenameDst extends RAMVFS {
  override unlink(path: PathSpec): Promise<void> {
    if (path.virtual.endsWith('/rename-dst')) return Promise.reject(eacces(path.virtual))
    return super.unlink(path)
  }
}

/** Writes and never unlinks. */
class NoUnlink extends Minimal {
  override async write(path: PathSpec, data: ByteSource): Promise<void> {
    await ramWrite(this.client, path, data)
  }
}

/** Declares conditional puts and writes through them unconditioned. */
class ClaimsPutConditions extends RAMVFS {
  override get conditionSupport(): ConditionSupport {
    return { put: ['absent', 'match'] }
  }
}

/** Declares conditional copies it cannot enforce, as moto does. */
class ClaimsCopyConditions extends RAMVFS {
  override get conditionSupport(): ConditionSupport {
    return { copy: ['absent', 'match'] }
  }
}

const UNENFORCED_COPY = [
  ['copy', 'absent'],
  ['copy', 'match'],
] as const

async function names(vfs: RAMVFS): Promise<string[]> {
  return (await vfs.readdir(DIRECTORY)).map((row) => row.name)
}

describe('checkMutationContract', () => {
  it('passes on RAM and cleans up', async () => {
    const vfs = new RAMVFS()
    await checkMutationContract(vfs, SCRATCH)
    expect(await names(vfs)).toEqual([])
  })

  it('cleans up after a failed check', async () => {
    const vfs = new RenameKeepsSource()
    await expect(checkMutationContract(vfs, SCRATCH)).rejects.toThrow()
    expect(await names(vfs)).toEqual([])
  })

  it('hands each op its rows', async () => {
    const vfs = new NeedsRows()
    await checkMutationContract(vfs, SCRATCH)
    expect(await names(vfs)).toEqual([])
  })

  it('lists nothing for ops that take no rows', async () => {
    const vfs = new CountsListings()
    await checkMutationContract(vfs, SCRATCH)
    expect(vfs.listings).toBe(0)
  })

  it('catches a fingerprint a same-size rewrite leaves', async () => {
    await expect(checkMutationContract(new StuckFingerprint(), SCRATCH)).rejects.toThrow(
      'must move the fingerprint',
    )
  })

  it('tries every file in cleanup, then throws', async () => {
    const vfs = new KeepsRenameDst()
    await expect(checkMutationContract(vfs, SCRATCH)).rejects.toThrow('rename-dst')
    expect(await names(vfs)).toEqual(['rename-dst'])
  })

  it('needs unlink to clean up', async () => {
    await expect(
      checkMutationContract(
        new NoUnlink({ name: 'custom', client: new RAMState(new RAMStore()) }),
        SCRATCH,
      ),
    ).rejects.toThrow('cleans up through unlink')
  })

  it('catches a refused overwrite whatever the content', async () => {
    const fixture = { directory: DIRECTORY, content: new TextEncoder().encode('replaced\n') }
    await expect(checkMutationContract(new CopyKeepsDestination(), fixture)).rejects.toThrow(
      'over an existing file',
    )
  })

  it('skips an unenforced condition with a warning', async () => {
    const warn = vi.spyOn(console, 'warn')
    try {
      await checkMutationContract(new ClaimsCopyConditions(), SCRATCH, undefined, UNENFORCED_COPY)
      expect(warn).toHaveBeenCalledWith('mutation contract: copy (absent) skipped as unenforced')
    } finally {
      warn.mockRestore()
    }
  })

  it('refuses an unenforced condition the VFS does not declare', async () => {
    await expect(
      checkMutationContract(new RAMVFS(), SCRATCH, undefined, UNENFORCED_COPY),
    ).rejects.toThrow('does not declare')
  })

  it.each([
    [CopyKeepsDestination, 'over an existing file'],
    [RenameKeepsSource, 'rename must remove the source'],
    [RenameMissingQuietly, 'must raise ENOENT'],
    [ClaimsPutConditions, 'lost put (absent) must raise'],
    [ClaimsCopyConditions, 'lost copy (absent) must raise'],
  ] as const)('catches %o', async (Cls, message) => {
    await expect(checkMutationContract(new Cls(), SCRATCH)).rejects.toThrow(message)
  })
})
