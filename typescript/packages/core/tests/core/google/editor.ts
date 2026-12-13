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

import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { GoogleApiAccessor } from '../../../src/accessor/google_api.ts'
import type { TokenManager } from '../../../src/core/google/client.ts'
import type { GoogleConfig } from '../../../src/core/google/config.ts'
import type { DetectFn } from '../../../src/core/hierarchy/scope.ts'
import { stripSlash } from '../../../src/utils/slash.ts'
import { recordingScope } from '../../../src/observe/context.ts'
import { PathSpec, type FileStat } from '../../../src/types.ts'
import { ManualClock } from '../../../src/utils/clock.ts'
import { mountKey } from '../../../src/utils/key_prefix.ts'
import type { BaseVFS } from '../../../src/vfs/base.ts'
import { Workspace } from '../../../src/workspace/workspace/workspace.ts'
import { serve } from '../../fixtures/simworld_server.ts'
import { FILE, FILES, GoogleAccount, UNTIL_CLEARED, type DriveListing } from './account.ts'

interface Editor<A extends GoogleApiAccessor> {
  name: string
  mime: string
  suffix: string
  route: string
  Accessor: new (opts: { tokenManager: TokenManager }) => A
  VFS: new (config: GoogleConfig) => BaseVFS
  read: (accessor: A, path: PathSpec) => Promise<Uint8Array>
}

export function testEditorFiles<A extends GoogleApiAccessor>(editor: Editor<A>): void {
  const prefix = `/${editor.name}`
  let origin: string
  let account: GoogleAccount

  beforeAll(async () => {
    origin = await serve('gws')
  })

  beforeEach(() => {
    account = new GoogleAccount(origin)
  })

  afterEach(async () => {
    await account.run.close()
  })

  function accessor(clock?: ManualClock): A {
    return new editor.Accessor({ tokenManager: account.tokenManager(clock) })
  }

  function spec(virtual: string): PathSpec {
    return new PathSpec({ virtual, directory: virtual, vfsPath: mountKey(virtual, prefix) })
  }

  /** Make a file of the app named `name`, stamped `stamp`, and answer its id. */
  async function made(name: string, stamp: string): Promise<string> {
    const id = await account.create(name, editor.mime)
    await account.patch(id, { modifiedTime: stamp })
    return id
  }

  it(`find discovers a rendered ${editor.name} file through its mount`, async () => {
    const id = await made('Quarterly Report', '2026-04-01T00:00:00.000Z')
    const vfs = Object.assign(new editor.VFS(account.config()), { accessor: accessor() })
    const ws = new Workspace({ [prefix]: vfs })
    try {
      const found = await ws.shell(`find ${prefix} -type f -name '*${editor.suffix}'`)
      expect(found.exitCode).toBe(0)
      expect(found.stdoutText.trim()).toBe(
        `${prefix}/owned/2026-04-01_Quarterly_Report__${id}${editor.suffix}`,
      )
    } finally {
      await ws.close()
    }
  })

  describe(`${editor.name} read by id`, () => {
    it('resolves a read no listing named by its id', async () => {
      const id = await made('Notes', '2026-04-01T00:00:00.000Z')
      await account.run.recordRequests()
      const out = await editor.read(
        accessor(),
        spec(`${prefix}/owned/2026-04-01_Notes__${id}${editor.suffix}`),
      )
      expect(new TextDecoder().decode(out)).toContain(id)
      expect((await account.log()).map(([name]) => name)).toEqual(['get', editor.route])
    })

    it('throws ENOENT when file missing by ID', async () => {
      await account.run.recordRequests()
      await expect(
        editor.read(accessor(), spec(`${prefix}/owned/Missing__xyz${editor.suffix}`)),
      ).rejects.toMatchObject({ code: 'ENOENT' })
      expect((await account.log()).map(([name]) => name)).toEqual(['get'])
    })

    it('propagates a failed metadata request instead of reporting ENOENT', async () => {
      await account.refuse('GET', FILE, 503, 'google unavailable', {
        reason: 'backendError',
        times: UNTIL_CLEARED,
      })
      await account.run.recordRequests()
      await expect(
        editor.read(
          accessor(new ManualClock()),
          spec(`${prefix}/owned/Missing__xyz${editor.suffix}`),
        ),
      ).rejects.toThrow(/google unavailable/)
      expect(new Set((await account.log()).map(([name]) => name))).toEqual(new Set(['get']))
    })
  })

  describe(`${editor.name} read token`, () => {
    // read: fresh compares this record with stat's fingerprint, so both take
    // the file's modified stamp, and a file without one stamps nothing.
    const cases: [string, string | null][] = [
      ['2026-04-01T00:00:00.000Z', '2026-04-01T00:00:00.000Z'],
      ['', null],
    ]
    for (const [stamp, token] of cases) {
      it(`records the token stat reports (stamp ${JSON.stringify(stamp)})`, async () => {
        const id = await made('My Doc', '2026-04-01T00:00:00.000Z')
        if (stamp === '') {
          // A file Drive gives no modified time: its own item without one, on
          // the listing and on the lookup.
          const listing = await account.run.call<DriveListing>(
            'GET',
            `${FILES}?${new URLSearchParams({ q: `mimeType = '${editor.mime}'`, fields: '*' }).toString()}`,
          )
          const files = listing.files.map((row) =>
            row.id === id ? { ...row, modifiedTime: '' } : row,
          )
          await account.run.answerNext('GET', FILES, 200, { ...listing, files })
          const item = await account.item(id)
          await account.run.answerNext('GET', FILE, 200, { ...item, modifiedTime: '' }, 2)
        }
        const reader = accessor()
        const vfs = Object.assign(new editor.VFS(account.config()), { accessor: reader })
        const ws = new Workspace({ [`${prefix}/`]: vfs })
        const [target = ''] = (await ws.dispatch('readdir', `${prefix}/owned`)) as string[]
        const [data, records] = await recordingScope(() => editor.read(reader, spec(target)))
        const info = (await ws.dispatch('stat', target)) as FileStat
        expect(records.map((r) => [r.op, r.path, r.source, r.bytes, r.fingerprint])).toEqual([
          ['read', target, editor.name, data.byteLength, token],
        ])
        expect(info.fingerprint).toBe(token)
      })
    }
  })
}

export function testEditorScope(name: string, suffix: string, detectScope: DetectFn): void {
  const ps = (p: string) => new PathSpec({ vfsPath: stripSlash(p), virtual: p, directory: p })
  describe(`${name} detectScope`, () => {
    it('classifies the root', () => {
      expect(detectScope(ps('/')).kind).toBe('root')
    })

    it('classifies the corpus dirs', () => {
      for (const name of ['owned', 'shared']) {
        const match = detectScope(ps(`/${name}`))
        expect(match.kind).toBe('corpus')
        expect(match.slots).toEqual({ corpus: name })
      }
    })

    it('splits a file into label and id', () => {
      const match = detectScope(ps(`/owned/2024-01-05_Notes__abc12${suffix}`))
      expect(match.kind).toBe('file')
      expect(match.slots).toEqual({
        corpus: 'owned',
        name: '2024-01-05_Notes',
        file_id: 'abc12',
      })
    })

    it('matches a shared file too', () => {
      const match = detectScope(ps(`/shared/Plan__xyz${suffix}`))
      expect(match.kind).toBe('file')
      expect(match.slots.file_id).toBe('xyz')
    })

    it('answers invalid for unrecognized shapes', () => {
      expect(detectScope(ps('/bogus')).kind).toBe('invalid')
      expect(detectScope(ps(`/bogus/File__id${suffix}`)).kind).toBe('invalid')
      expect(detectScope(ps(`/owned/plain${suffix}`)).kind).toBe('invalid')
      expect(detectScope(ps('/owned/File__id.wrong.json')).kind).toBe('invalid')
      expect(detectScope(ps(`/owned/File__id${suffix}/deep`)).kind).toBe('invalid')
    })
  })
}
