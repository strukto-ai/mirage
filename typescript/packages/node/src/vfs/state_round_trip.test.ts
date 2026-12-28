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
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
  mkdirSync,
  existsSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { RAMVFS } from '@struktoai/mirage-core/vfs/ram/ram'
import { vfsStateRequiresOverride } from '@struktoai/mirage-core/vfs/secrets'
import { HostFile } from '@struktoai/mirage-core/vfs/types'
import { MountMode } from '@struktoai/mirage-core/types'
import { toStateDict } from '@struktoai/mirage-core/workspace/snapshot/state'
import { buildVfs } from './registry.ts'
import { Workspace } from '../workspace.ts'
import { DiskVFS } from './disk/disk.ts'
import { S3VFS } from './s3/s3.ts'
import { GCSVFS } from '@struktoai/mirage-core/vfs/gcs/gcs'
import { OCIVFS } from '@struktoai/mirage-core/vfs/oci/oci'
import { R2VFS } from '@struktoai/mirage-core/vfs/r2/r2'

const ENC = new TextEncoder()

describe('RAM state round-trip', () => {
  it('getState shape includes kind=ram, files, dirs', () => {
    const src = new RAMVFS()
    src.store.files.set('/a.txt', ENC.encode('hello'))
    src.store.dirs.add('/sub')
    const state = src.getState()
    expect(state.type).toBe('ram')
    expect(state).not.toHaveProperty('needsOverride')
    expect(state).not.toHaveProperty('redactedFields')
    expect(state.files?.['/a.txt']).toBeInstanceOf(Uint8Array)
    expect(state.dirs).toContain('/sub')
  })

  it('round-trips files and dirs through load_state', () => {
    const src = new RAMVFS()
    src.store.files.set('/a.txt', ENC.encode('hello'))
    src.store.files.set('/sub/b.txt', ENC.encode('world'))
    src.store.dirs.add('/sub')
    const state = src.getState()

    const dst = new RAMVFS()
    dst.loadState(state)
    expect(dst.store.files.get('/a.txt')).toEqual(ENC.encode('hello'))
    expect(dst.store.files.get('/sub/b.txt')).toEqual(ENC.encode('world'))
    expect(dst.store.dirs.has('/sub')).toBe(true)
  })
})

describe('Disk state round-trip', () => {
  let root: string

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'mirage-state-')))
  })
  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('getState walks tree and returns files dict', async () => {
    const src = join(root, 'src')
    mkdirSync(src)
    writeFileSync(join(src, 'a.txt'), 'hello')
    mkdirSync(join(src, 'sub'))
    writeFileSync(join(src, 'sub', 'b.txt'), 'world')
    const p = new DiskVFS({ root: src })
    const state = await p.getState()
    expect(state.type).toBe('disk')
    expect(state).not.toHaveProperty('needsOverride')
    expect(state).not.toHaveProperty('redactedFields')
    // By reference: each file is its host path, read by the consumer.
    expect(state.files['a.txt']).toEqual(new HostFile(join(src, 'a.txt')))
    expect(state.files['sub/b.txt']).toEqual(new HostFile(join(src, 'sub', 'b.txt')))
  })

  it('loadState copies paths, writes bytes and leaves the same file alone', async () => {
    const src = join(root, 'src')
    mkdirSync(src)
    writeFileSync(join(src, 'a.txt'), 'from a path')
    const dst = join(root, 'dst')
    await new DiskVFS({ root: dst }).loadState({
      type: 'disk',
      files: {
        'a.txt': new HostFile(join(src, 'a.txt')),
        'b.txt': new TextEncoder().encode('bytes'),
      },
    })
    expect(readFileSync(join(dst, 'a.txt'), 'utf8')).toBe('from a path')
    expect(readFileSync(join(dst, 'b.txt'), 'utf8')).toBe('bytes')
    const same = new DiskVFS({ root: src })
    await same.loadState(await same.getState())
    expect(readFileSync(join(src, 'a.txt'), 'utf8')).toBe('from a path')
  })

  it('round-trips files via load_state', async () => {
    const src = join(root, 'src')
    const dst = join(root, 'dst')
    mkdirSync(src)
    mkdirSync(dst)
    writeFileSync(join(src, 'a.txt'), 'hello')
    mkdirSync(join(src, 'sub'))
    writeFileSync(join(src, 'sub', 'b.txt'), 'world')

    const state = await new DiskVFS({ root: src }).getState()
    await new DiskVFS({ root: dst }).loadState(state)

    expect(readFileSync(join(dst, 'a.txt'), 'utf8')).toBe('hello')
    expect(readFileSync(join(dst, 'sub', 'b.txt'), 'utf8')).toBe('world')
    expect(existsSync(join(dst, 'sub'))).toBe(true)
  })
})

describe('S3 state redaction', () => {
  it('getState redacts accessKeyId / secretAccessKey', async () => {
    const p = new S3VFS({
      bucket: 'my-bucket',
      region: 'us-east-1',
      accessKeyId: 'AKIA-REAL-KEY-FOR-TEST',
      secretAccessKey: 'REAL-SECRET-KEY-CHARS',
    })
    const state = await p.getState()
    expect(state.type).toBe('s3')
    expect(state.config.bucket).toBe('my-bucket')
    expect(state.config.accessKeyId).toBe('<REDACTED>')
    expect(state.config.secretAccessKey).toBe('<REDACTED>')
    expect(state).not.toHaveProperty('needsOverride')
    expect(state).not.toHaveProperty('redactedFields')
  })

  it('no real creds leak into state repr', async () => {
    const secret = 'TOPSECRET-VALUE-XYZ'
    const p = new S3VFS({
      bucket: 'b',
      region: 'us-east-1',
      accessKeyId: 'AKIA-OBVIOUS',
      secretAccessKey: secret,
    })
    const state = await p.getState()
    const blob = JSON.stringify(state)
    expect(blob.includes(secret)).toBe(false)
    expect(blob.includes('AKIA-OBVIOUS')).toBe(false)
    expect(blob.includes('<REDACTED>')).toBe(true)
  })
})

describe('S3-derived backends redact creds (GCS/OCI/R2)', () => {
  const REDACTION_CASES: {
    name: string
    build: () => { getState(): Promise<{ config: unknown }> }
    leaks: string[]
  }[] = [
    {
      name: 'GCSVFS',
      build: () =>
        new GCSVFS({
          bucket: 'b',
          accessKeyId: 'GCS-AKIA-LEAK',
          secretAccessKey: 'GCS-SECRET-LEAK',
        }),
      leaks: ['GCS-AKIA-LEAK', 'GCS-SECRET-LEAK'],
    },
    {
      name: 'OCIVFS',
      build: () =>
        new OCIVFS({
          bucket: 'b',
          namespace: 'ns',
          region: 'us-ashburn-1',
          accessKeyId: 'OCI-AKIA-LEAK',
          secretAccessKey: 'OCI-SECRET-LEAK',
        }),
      leaks: ['OCI-AKIA-LEAK', 'OCI-SECRET-LEAK'],
    },
    {
      name: 'R2VFS',
      build: () =>
        new R2VFS({
          bucket: 'b',
          accountId: 'acc',
          accessKeyId: 'R2-AKIA-LEAK',
          secretAccessKey: 'R2-SECRET-LEAK',
        }),
      leaks: ['R2-AKIA-LEAK', 'R2-SECRET-LEAK'],
    },
  ]

  for (const c of REDACTION_CASES) {
    it(`${c.name}: getState redacts creds and does not leak`, async () => {
      const p = c.build()
      const state = await p.getState()
      expect(state).not.toHaveProperty('needsOverride')
      expect(state).not.toHaveProperty('redactedFields')
      const blob = JSON.stringify(state)
      for (const leaked of c.leaks) {
        expect(blob.includes(leaked)).toBe(false)
      }
      expect(blob.includes('<REDACTED>')).toBe(true)
    })
  }
})

// Twin of tests/vfs/test_state_round_trip.py. Build through the registry to
// exercise both a secret inside a URI and an absent optional credential.
describe('registered VFS snapshot credentials', () => {
  const CASES: { name: string; config: Record<string, unknown>; secret: string | null }[] = [
    {
      name: 'gridfs',
      config: { uri: 'mongodb://u:MONGOSECRET@localhost:27017/db', database: 'db' },
      secret: 'MONGOSECRET',
    },
    { name: 'nextcloud', config: { url: 'https://cloud.example.com/dav' }, secret: null },
  ]

  for (const { name, config, secret } of CASES) {
    const what = secret === null ? 'no credential' : 'the credential is masked'
    it(`${name} (${what}): snapshot masks only supplied credentials`, async () => {
      const vfs = await buildVfs(name, config)
      const state = (await Promise.resolve(vfs.getState())) as {
        type: string
        config?: Record<string, unknown>
      }
      expect(state.type).toBe(name)
      expect(state.config).toBeDefined()

      const blob = JSON.stringify(state)
      if (secret !== null) {
        // The credential must not survive into the snapshot, and the marker
        // it leaves behind is one of the two things that make load demand a
        // fresh one.
        expect(blob.includes(secret)).toBe(false)
        expect(blob.includes('<REDACTED>')).toBe(true)
      } else {
        // Nothing to mask, so nothing is masked. An absent secret must stay
        // absent rather than become `<REDACTED>` — Python's redactor skips
        // None, and a planted marker would claim a credential was dropped.
        expect(blob.includes('<REDACTED>')).toBe(false)
        expect(state.config?.password ?? null).toBeNull()
      }
      expect(vfsStateRequiresOverride(state)).toBe(secret !== null)

      await Promise.resolve(vfs.loadState(state))
      await vfs.close()
    })
  }
})

describe('snapshotting a GridFS mount', () => {
  it('requires a fresh VFS to load the redacted snapshot', async () => {
    const vfs = await buildVfs('gridfs', {
      uri: 'mongodb://u:MONGOSECRET@localhost:27017/db',
      database: 'db',
    })
    const ws = new Workspace({ '/files': vfs }, { mode: MountMode.READ })
    const state = await toStateDict(ws)

    const mount = state.mounts.find((m) => m.prefix === '/files/')
    expect(mount).toBeDefined()
    expect(mount?.vfs_class).toBe('gridfs')
    // Redacted, so loading this snapshot demands a fresh config rather than
    // quietly substituting an empty RAMVFS for a live database.
    expect(JSON.stringify(state).includes('MONGOSECRET')).toBe(false)
    expect(vfsStateRequiresOverride(mount?.vfs_state)).toBe(true)
    await ws.close()
  })
})

describe('Disk snapshot through a file', () => {
  let root: string
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'mirage-disk-snapshot-'))
  })
  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('streams the tar out and stages the files back in', async () => {
    const src = join(root, 'src')
    mkdirSync(src)
    const ws = new Workspace({ '/data': new DiskVFS({ root: src }) }, { mode: MountMode.WRITE })
    await ws.shell('echo kept > /data/f.txt')
    const tar = join(root, 'ws.tar')
    expect(await ws.snapshot(tar)).toBeGreaterThan(0)
    const loaded = await Workspace.load(tar)
    try {
      expect((await loaded.shell('cat /data/f.txt')).stdoutText).toBe('kept\n')
    } finally {
      await loaded.close()
      await ws.close()
    }
  })
})
