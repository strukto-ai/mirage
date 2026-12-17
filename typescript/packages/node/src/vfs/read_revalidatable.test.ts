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

import { materialize, type ByteSource } from '@struktoai/mirage-core/io/types'
import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { Readable, Writable } from 'node:stream'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type * as ContextModule from '@struktoai/mirage-core/observe/context'
import type { OpRecord } from '@struktoai/mirage-core/observe/record'
import type * as ClientModule from '../core/gridfs/client.ts'
import type { Accessor } from '@struktoai/mirage-core/accessor/base'
import type { S3Accessor } from '@struktoai/mirage-core/accessor/s3'
import { ListingCheckStore, RAMIndexCacheStore } from '@struktoai/mirage-core/cache/index/ram'
import type { OneDriveAccessor } from '@struktoai/mirage-core/accessor/onedrive'
import type { SharePointAccessor } from '@struktoai/mirage-core/accessor/sharepoint'
import { getExtension } from '@struktoai/mirage-core/utils/filetype'
import { DRIVER as S3_DRIVER } from '@struktoai/mirage-core/core/s3/driver'
import { recordingActive } from '@struktoai/mirage-core/observe/context'
import { DirListing, type FileStat, MountMode, PathSpec } from '@struktoai/mirage-core/types'
import type { Handed } from '@struktoai/mirage-core/vfs/types'
import { readdir as boxReaddir } from '@struktoai/mirage-core/core/box/readdir'
import { readdir as githubReaddir } from '@struktoai/mirage-core/core/github/readdir'
import { readdir as dropboxReaddir } from '@struktoai/mirage-core/core/dropbox/readdir'
import type { DropboxVFS } from '@struktoai/mirage-core/vfs/dropbox/dropbox'
import { readdir as gdriveReaddir } from '@struktoai/mirage-core/core/gdrive/readdir'
import type { BoxVFS } from '@struktoai/mirage-core/vfs/box/box'
import type { GitHubVFS } from '@struktoai/mirage-core/vfs/github/github'
import { RAMVFS } from '@struktoai/mirage-core/vfs/ram/ram'
import { Mount } from '@struktoai/mirage-core/workspace/mount/spec'
import type { GridFSAccessor } from '../accessor/gridfs.ts'
import type { HfBucketsAccessor } from '../accessor/hf_buckets.ts'
import { HfBucket } from '../../tests/fixtures/hf_bucket.ts'
import { blobOid, madeRepo, xetHash } from '../../../core/tests/fixtures/hub_repo.ts'
import { readdir as hfReaddir } from '@struktoai/mirage-core/core/hf_hub/readdir'
import type { HfHubVFS } from '@struktoai/mirage-core/vfs/hf_hub/base'
import { DRIVE_NAME, GraphDrive, ONEDRIVE } from '../../../core/tests/fixtures/graph_drive.ts'
import { Workspace } from '../workspace.ts'
import { buildVfs, knownVfsNames } from './registry.ts'
import { installS3Mock, type S3Mock } from '../../tests/vfs/s3/mock.ts'
import { AliyunVFS } from '@struktoai/mirage-core/vfs/aliyun/aliyun'
import { BackblazeVFS } from '@struktoai/mirage-core/vfs/backblaze/backblaze'
import { CephVFS } from '@struktoai/mirage-core/vfs/ceph/ceph'
import { DigitalOceanVFS } from '@struktoai/mirage-core/vfs/digitalocean/digitalocean'
import { GCSVFS } from '@struktoai/mirage-core/vfs/gcs/gcs'
import { MinIOVFS } from '@struktoai/mirage-core/vfs/minio/minio'
import { OCIVFS } from '@struktoai/mirage-core/vfs/oci/oci'
import { QingStorVFS } from '@struktoai/mirage-core/vfs/qingstor/qingstor'
import { R2VFS } from '@struktoai/mirage-core/vfs/r2/r2'
import { S3VFS } from './s3/s3.ts'
import { ScalewayVFS } from '@struktoai/mirage-core/vfs/scaleway/scaleway'
import { SeaweedFSVFS } from '@struktoai/mirage-core/vfs/seaweedfs/seaweedfs'
import { SupabaseVFS } from '@struktoai/mirage-core/vfs/supabase/supabase'
import { TencentVFS } from '@struktoai/mirage-core/vfs/tencent/tencent'
import { WasabiVFS } from '@struktoai/mirage-core/vfs/wasabi/wasabi'
import { GoogleDriveVFS } from '@struktoai/mirage-core/vfs/gdrive/gdrive'
import { makeFilename as docFilename } from '@struktoai/mirage-core/vfs/gdocs/doc_entry'
import { makeFilename as sheetFilename } from '@struktoai/mirage-core/vfs/gsheets/sheet_entry'
import { makeFilename as slideFilename } from '@struktoai/mirage-core/vfs/gslides/slide_entry'
import { GridFSVFS } from './gridfs/gridfs.ts'
import { SSHVFS } from './ssh/ssh.ts'
import type { BaseVFS } from '@struktoai/mirage-core/vfs/base'
import type { IndexCacheStore } from '@struktoai/mirage-core/cache/index/store'
import { checkReadCapability } from '@struktoai/mirage-core/workspace/mount/read_policy'
import { DEFAULT_READ_TTL, ReadPolicy } from '@struktoai/mirage-core/types'
import { compactJsonBytes } from '@struktoai/mirage-core/core/render/json'
import { serve } from '../../../core/tests/fixtures/simworld_server.ts'
import { FILES, GoogleAccount } from '../../../core/tests/fixtures/google_account.ts'
import type { Run } from '../../../core/tests/fixtures/simworld_server.ts'
import { BoxAccount, TOKEN as BOX_TOKEN } from '../../tests/vfs/fixtures/box.ts'
import { DropboxAccount, TOKEN as DROPBOX_TOKEN } from '../../tests/vfs/fixtures/dropbox.ts'
import {
  GitHubRepo,
  TOKEN as GITHUB_TOKEN,
  blobSha,
} from '../../../core/tests/fixtures/github_repo.ts'

interface GridFSDoc {
  _id: { toString(): string }
  filename: string
  length: number
  uploadDate: Date
  data: Uint8Array
}

// Shared with the two module mocks below; vitest hoists all three above
// the imports.
// A VFS's own reads, called straight, as a harness drives a backend: the
// stored bytes, or the rendering of a VFS with no `read` of its own, and a
// stream that reads the file whole where the VFS does not stream.
function ownReads(vfs: BaseVFS): {
  readBytes: (p: PathSpec) => Promise<Uint8Array>
  readStream: (p: PathSpec) => AsyncIterable<Uint8Array>
  stat: (p: PathSpec) => Promise<FileStat>
} {
  const answer = (p: PathSpec): Promise<ByteSource> | AsyncIterable<Uint8Array> => {
    const renderer = vfs.supports('read') ? undefined : vfs.renderers[getExtension(p.virtual) ?? '']
    if (renderer === undefined) return vfs.read(p, {})
    const render = (vfs as unknown as Record<string, typeof vfs.read>)[renderer]
    if (render === undefined) throw new TypeError(`${vfs.name}: no renderer named ${renderer}`)
    return render.call(vfs, p, {})
  }
  return {
    readBytes: (p) => bytesOf(answer(p)),
    readStream: (p) => chunksOf(answer(p)),
    stat: (p) => vfs.stat(p, {}),
  }
}

// What a `read` answered, as bytes: a stream collected.
async function bytesOf(
  answer: Promise<ByteSource> | AsyncIterable<Uint8Array>,
): Promise<Uint8Array> {
  return materialize(await answer)
}

// What a `read` answered, as a stream: bytes as one chunk.
async function* chunksOf(
  answer: Promise<ByteSource> | AsyncIterable<Uint8Array>,
): AsyncIterable<Uint8Array> {
  const found = await answer
  if (found instanceof Uint8Array) yield found
  else yield* found
}

const H = vi.hoisted(() => ({
  unrecorded: false,
  slots: [] as [string, string][],
  captured: [] as OpRecord[],
  gridfs: new Map<string, GridFSDoc>(),
  opened: 0,
  uploads: 0,
  reach: [] as string[],
  // Replaces the token a read records, to stage a backend stamping a token of
  // another kind than its stat's.
  stampOverride: null as string | null,
}))

// One seam for both contracts. A spies on which read slot recorded, and
// otherwise delegates; B turns `unrecorded` on and captures what a read
// would have recorded while no recorder is bound.
vi.mock('@struktoai/mirage-core/observe/context', async (importOriginal) => {
  const actual = await importOriginal<typeof ContextModule>()
  const { OpRecord: Record } = await import('@struktoai/mirage-core/observe/record')
  const capture = (
    op: string,
    path: string,
    source: string,
    bytes: number,
    options: ContextModule.RecordOptions,
  ): OpRecord =>
    new Record({
      op,
      path,
      source,
      bytes,
      timestamp: 0,
      durationMs: 0,
      fingerprint: options.fingerprint ?? null,
      revision: options.revision ?? null,
      mountId: null,
    })
  return {
    ...actual,
    record: (
      op: string,
      path: string,
      source: string,
      nbytes: number,
      timer: ContextModule.OpTimer,
      options: ContextModule.RecordOptions = {},
    ): void => {
      if (op === 'read') H.slots.push(['bytes', path])
      if (op === 'read' && H.stampOverride !== null)
        options = { ...options, fingerprint: H.stampOverride }
      if (!H.unrecorded) {
        actual.record(op, path, source, nbytes, timer, options)
        return
      }
      H.captured.push(capture(op, path, source, nbytes, options))
    },
    recordStream: (
      op: string,
      path: string,
      source: string,
      options: ContextModule.RecordOptions = {},
    ): OpRecord | null => {
      if (op === 'read') H.slots.push(['stream', path])
      const rec = H.unrecorded
        ? capture(op, path, source, 0, options)
        : actual.recordStream(op, path, source, options)
      if (H.unrecorded && rec !== null) {
        rec.complete = false
        H.captured.push(rec)
      }
      const forced = H.stampOverride
      if (op === 'read' && forced !== null && rec !== null) {
        Object.defineProperty(rec, 'fingerprint', { get: () => forced, set: () => undefined })
      }
      return rec
    },
  }
})

vi.mock('../core/gridfs/client.ts', async () => {
  const actual = await vi.importActual<typeof ClientModule>('../core/gridfs/client.ts')
  // A listing or a collection query means the path under test reached for
  // something no read or stat should need; refuse it loudly. The mock is
  // file-wide, so a gridfs listing anywhere in this file throws.
  const refuse = (name: string) => (): never => {
    H.reach.push(name)
    throw new Error(`stray reach: ${name}`)
  }
  return {
    ...actual,
    latestFile: (_accessor: unknown, key: string) => Promise.resolve(H.gridfs.get(key) ?? null),
    bucket: () =>
      Promise.resolve({
        openDownloadStream: (id: { toString(): string }) => {
          H.opened += 1
          const doc = [...H.gridfs.values()].find((d) => d._id.toString() === id.toString())
          if (doc === undefined) throw new Error(`no file ${id.toString()}`)
          return Readable.from(chunked(doc.data))
        },
        // A new revision is a new doc with a new _id, dated after every
        // seeded one, so it is what latestFile answers next.
        openUploadStream: (key: string) => {
          H.uploads += 1
          const oid = `b${String(H.uploads).padStart(23, '0')}`
          const parts: Uint8Array[] = []
          const upload = new Writable({
            write(chunk: Uint8Array, _encoding, done) {
              parts.push(chunk.slice())
              done()
            },
            final(done) {
              const data = Buffer.concat(parts)
              H.gridfs.set(key, {
                _id: { toString: () => oid },
                filename: key,
                length: data.byteLength,
                uploadDate: new Date(Date.UTC(2030, 0, 2)),
                data,
              })
              done()
            },
          })
          return Object.assign(upload, {
            id: { toString: () => oid },
            abort: () => Promise.resolve(),
          })
        },
      }),
    iterLatest: refuse('iterLatest'),
    filesColl: refuse('filesColl'),
  }
})

// Python declares read_revalidatable as a class attribute, so its twin asserts
// it straight off each alias class. A TypeScript class field is per-instance,
// so the equivalent proof is structural: the flag is declared once on S3VFS,
// and every provider reaches it through the prototype chain without
// redeclaring. A provider that stopped extending S3VFS -- the only way to lose
// the flag -- fails here.
const ALIASES = {
  AliyunVFS,
  BackblazeVFS,
  CephVFS,
  DigitalOceanVFS,
  GCSVFS,
  MinIOVFS,
  OCIVFS,
  QingStorVFS,
  R2VFS,
  ScalewayVFS,
  SeaweedFSVFS,
  SupabaseVFS,
  TencentVFS,
  WasabiVFS,
}

describe('readRevalidatable', () => {
  it('is declared on S3VFS itself', () => {
    const vfs = new S3VFS({ bucket: 'b' })
    expect(vfs.readRevalidatable).toBe(true)
    expect(vfs.cachesReads).toBe(true)
  })

  for (const [name, cls] of Object.entries(ALIASES)) {
    it(`${name} inherits it from S3VFS`, () => {
      expect(cls.prototype instanceof S3VFS).toBe(true)
      // On the instance, not only the chain. A class field redeclared on
      // the alias would shadow the inherited one and still satisfy the
      // `instanceof` above, which is the one way this can regress
      // without a provider leaving the hierarchy.
      // The union of what the providers' own endpoint rules require;
      // each ignores the fields it has no use for.
      const vfs = new cls({
        bucket: 'b',
        endpoint: 'http://127.0.0.1:9000',
        accountId: 'acct',
        projectRef: 'proj',
        namespace: 'ns',
        region: 'us-east-1',
      })
      expect(vfs.readRevalidatable).toBe(true)
      expect(vfs.cachesReads).toBe(true)
    })
  }

  // The flag on the class is one line asserting itself; running the
  // verdict on an instance is what proves gridfs can actually declare
  // `fresh`.
  it('GridFS declares it on its own and is allowed fresh', () => {
    const vfs = new GridFSVFS({ uri: 'mongodb://127.0.0.1:27017', database: 'd' })
    expect(vfs.readRevalidatable).toBe(true)
    expect(vfs.cachesReads).toBe(true)
    expect(() => {
      checkReadCapability('/g/', vfs, { policy: ReadPolicy.FRESH, ttl: DEFAULT_READ_TTL })
    }).not.toThrow()
  })
})

// Rule 3 of the verdict -- `fresh` refused on a backend that caches but
// stamps no comparable token -- is otherwise exercised only against a
// stub object cast to BaseVFS. Rule 2 has real backends behind it
// (fingerprint_spike.test.ts uses DiskVFS and RAMVFS), so this is the
// hole. Roughly 25 node backends set cachesReads and not readRevalidatable;
// ssh is the documented case: it stamps nothing at all on a read.
//
describe('a backend that caches but cannot revalidate refuses fresh', () => {
  const CASES: [string, () => BaseVFS][] = [['ssh', () => new SSHVFS({ host: 'h', username: 'u' })]]

  for (const [name, make] of CASES) {
    it(`${name} caches reads, does not revalidate, and is refused`, () => {
      const vfs = make()
      expect(vfs.cachesReads).toBe(true)
      expect(vfs.readRevalidatable).toBe(false)
      expect(() => {
        checkReadCapability('/r/', vfs, { policy: ReadPolicy.FRESH, ttl: DEFAULT_READ_TTL })
      }).toThrow(/comparable content token/)
    })
  }

  it('gdrive declares the flag and is allowed fresh', () => {
    // The other side of the pair: one backend refused, one allowed, so the
    // verdict is shown to discriminate rather than merely to refuse.
    const vfs = new GoogleDriveVFS({ clientId: 'c', clientSecret: 's', refreshToken: 'r' })
    expect(vfs.cachesReads).toBe(true)
    expect(vfs.readRevalidatable).toBe(true)
    expect(() => {
      checkReadCapability('/gd/', vfs, { policy: ReadPolicy.FRESH, ttl: DEFAULT_READ_TTL })
    }).not.toThrow()
  })
})

// The read-token contract (#1165). The flag is a claim that stat and an
// ordinary read stamp the same kind of content token. The blocks above
// check the flag; these check the claim, for every backend declaring it.
// Twin of python/tests/vfs/test_read_revalidatable.py, with the same row ids.

const S3_FAMILY = [
  's3',
  'aliyun',
  'backblaze',
  'ceph',
  'digitalocean',
  'gcs',
  'minio',
  'oci',
  'qingstor',
  'r2',
  'scaleway',
  'seaweedfs',
  'supabase',
  'tencent',
  'wasabi',
]

const HF_FAMILY: Record<string, string> = {
  hf_models: 'models',
  hf_datasets: 'datasets',
  hf_spaces: 'spaces',
}

type Family =
  | 's3'
  | 'gridfs'
  | 'hf_models'
  | 'onedrive'
  | 'sharepoint'
  | 'hf_buckets'
  | 'github'
  | 'gdrive'
  | 'gdocs'
  | 'gsheets'
  | 'gslides'
  | 'dropbox'
  | 'box'

const HARNESSES: Record<string, Family> = {
  ...Object.fromEntries(S3_FAMILY.map((name) => [name, 's3' as const])),
  gridfs: 'gridfs',
  ...Object.fromEntries(Object.keys(HF_FAMILY).map((name) => [name, 'hf_models' as const])),
  onedrive: 'onedrive',
  sharepoint: 'sharepoint',
  hf_buckets: 'hf_buckets',
  github: 'github',
  gdrive: 'gdrive',
  gdocs: 'gdocs',
  gsheets: 'gsheets',
  gslides: 'gslides',
  dropbox: 'dropbox',
  box: 'box',
}

// The mounts that render a Drive file through its editor API: the mime type
// they list and the name their listing gives the file.
const GAPPS: Record<string, [string, (title: string, id: string, modified: string) => string]> = {
  gdocs: ['application/vnd.google-apps.document', docFilename],
  gsheets: ['application/vnd.google-apps.spreadsheet', sheetFilename],
  gslides: ['application/vnd.google-apps.presentation', slideFilename],
}

// The drive each Graph backend addresses in the fake: OneDrive the signed-in
// user's own, SharePoint one library of one site, mounted scoped so the keys
// stay drive-relative (unscoped, `a.txt` would name a site).
const GRAPH: Record<string, string> = { onedrive: ONEDRIVE, sharepoint: DRIVE_NAME }

const DEEP = 'a/b/c.txt'

// One document per family, identical in the python twin. oci is the one
// alias with a required field beyond these; every other one-of (r2's
// account_id, supabase's project_ref) is satisfied by the endpoint.
const S3_CONFIG = { bucket: 'b', region: 'us-east-1', endpoint_url: 'http://127.0.0.1:9000' }
const S3_EXTRA: Record<string, Record<string, string>> = { oci: { namespace: 'ns' } }
const GRIDFS_CONFIG = { uri: 'mongodb://127.0.0.1:27017', database: 'd' }
const DROPBOX_CONFIG = { client_id: 'i', client_secret: 's', refresh_token: DROPBOX_TOKEN }
const BOX_DOWNLOAD: [string, string] = ['GET', '/2.0/files/:file_id/content']
const DROPBOX_DOWNLOAD: [string, string] = ['POST', '/2/files/download']
const BOX_INFO: [string, string] = ['GET', '/2.0/files/:file_id']
// More requests than any test here makes: an answer armed this many times
// stands for the test, the way a stored state would.
const EVERY = 1000
const RESTRICTED = {
  error_summary: 'path/restricted_content/..',
  error: { '.tag': 'path', path: { '.tag': 'restricted_content' } },
}
const FORBIDDEN = {
  type: 'error',
  status: 403,
  code: 'forbidden',
  message: 'Access denied - insufficient permission',
}
const TRASHED = { type: 'error', status: 404, code: 'trashed', message: 'Item is trashed' }

const PREFIX = 'pfx/'

// A non-empty suffix makes the mock's ETag differ from md5(content), so a
// token the backend returned is distinguishable from a fabricated md5.
const SUFFIX = '-2'

type Shape = 'root' | 'listed' | 'nested' | 'prefixed'

const KEYS: Record<Shape, string> = {
  root: 'a.txt',
  listed: 'a.txt',
  nested: 'm/a.txt',
  prefixed: 'a.txt',
}

const ENC = new TextEncoder()
const SEED = ENC.encode('name,age\nalice,30\n')
const CHANGED = ENC.encode('name,age\nalice,31\n')
const DECOY = ENC.encode('decoy at the unprefixed key\n')
// Several download chunks, so a read stopped after the first chunk has bytes
// left it never pulls.
const BIG = ENC.encode(('x'.repeat(1023) + '\n').repeat(300))

type Row = 'bytes' | 'stream' | 'partial'

// The bytes row is a whole read, which only the file API makes now that `cp`
// streams its source.
const COMMANDS: Record<Exclude<Row, 'bytes'>, (v: string) => string> = {
  stream: (v) => `cat ${v}`,
  partial: (v) => `cat ${v} | head -c 1`,
}

const ALL_SHAPES: Shape[] = ['root', 'nested', 'prefixed']
const ALL_ROWS: Row[] = ['bytes', 'stream', 'partial']

// What each family can run, fixed when the rows are built. github and gdrive
// have no key_prefix. The GAPPS mounts have one flat listing, so only one
// shape, and their stream is their render handed over whole, one chunk, so a
// partial row would read the whole file.
const FAMILY_SHAPES: Partial<Record<Family, Shape[]>> = {
  github: ['root', 'nested'],
  gdrive: ['root', 'nested'],
  gdocs: ['root'],
  gsheets: ['root'],
  gslides: ['root'],
}
const FAMILY_ROWS: Partial<Record<Family, Row[]>> = {
  gdocs: ['bytes', 'stream'],
  gsheets: ['bytes', 'stream'],
  gslides: ['bytes', 'stream'],
}

// The capability facts scripts/gen-specs.ts dumps for the parity gate, read
// live from source the same way. Imported by URL: the scripts package sits
// outside this package's rootDir.
const FACTS = resolve(fileURLToPath(import.meta.url), '../../../../../scripts/vfs_facts.ts')
const { registryCapabilities } = (await import(pathToFileURL(FACTS).href)) as {
  registryCapabilities: (
    root: string,
    pkgs: readonly string[],
  ) => Record<string, { read_revalidatable?: unknown; functions: string[] } | null>
}
const CAPABILITIES = registryCapabilities(resolve(FACTS, '../../packages'), ['core', 'node'])

interface Fake {
  vfs: BaseVFS
  accessor: Accessor
  key: string
  fetches: () => number | Promise<number>
  rewrite: (data: Uint8Array) => void | Promise<void>
  readBytes: (path: PathSpec) => Promise<Uint8Array>
  readStream: (path: PathSpec) => AsyncIterable<Uint8Array>
  stat: (path: PathSpec) => Promise<FileStat>
  // The slot a whole read records in: the Google apps answer one with their
  // rendering, which records through `record`.
  streamSlot: 'stream' | 'bytes'
  // What a read of the key answers now, where that is not the bytes last
  // written: a Google app's file reads as its API's rendering of it.
  rendered?: () => Promise<Uint8Array>
  // How many Drive listings the mount has asked, for a Google app, whose
  // listing is a Drive search.
  searched?: () => Promise<number>
  // What the reads reached that they should not, where a fake's request
  // list shows it; the in-process fakes push into H.reach as it happens.
  reached?: () => Promise<string[]>
  // What Graph answers for the key's item now, for a Graph row: a test reads
  // its cTag and eTag there.
  item?: () => Promise<Record<string, unknown>>
}

// Everything the reads reached that they should not, so far.
async function reachOf(fake: Fake): Promise<string[]> {
  return [...H.reach, ...((await fake.reached?.()) ?? [])]
}

// What a read of the fake's key answers once `data` is its content.
async function expectedOf(fake: Fake, data: Uint8Array): Promise<Uint8Array> {
  return fake.rendered === undefined ? data : fake.rendered()
}

// The request each Google app renders its file with.
const RENDERS: Record<string, [string, string]> = {
  gdocs: ['GET', '/v1/documents/:id'],
  gsheets: ['GET', '/v4/spreadsheets/:id'],
  gslides: ['GET', '/v1/presentations/:id'],
}
// Where a Google app run's clock starts: midday, far from a day's edge.
const NOON = '2026-02-01T12:00:00Z'

// Write `text` into a Google app's file as its editor's API does, which moves
// the file's modifiedTime.
async function appWrite(
  drive: GoogleAccount,
  name: string,
  fileId: string,
  text: string,
): Promise<void> {
  if (name === 'gdocs') {
    const edit = { insertText: { location: { index: 1 }, text } }
    await drive.run.call('POST', `/v1/documents/${fileId}:batchUpdate`, {
      json: { requests: [edit] },
    })
  } else if (name === 'gsheets') {
    await drive.run.call('PUT', `/v4/spreadsheets/${fileId}/values/A1?valueInputOption=RAW`, {
      json: { values: [[text]] },
    })
  } else {
    await drive.run.call('POST', `/v1/presentations/${fileId}:batchUpdate`, {
      json: { requests: [{ insertText: { objectId: 'shape', text } }] },
    })
  }
}

// A Google app's file named `a` holding `text`, and its id; a presentation's
// text is in a shape on a slide of its own.
async function appFile(drive: GoogleAccount, name: string, text: string): Promise<string> {
  const fileId = await drive.create('a', GAPPS[name]?.[0] ?? '')
  if (name === 'gslides') {
    await drive.run.call('POST', `/v1/presentations/${fileId}:batchUpdate`, {
      json: {
        requests: [
          { createSlide: { objectId: 'slide' } },
          { createShape: { objectId: 'shape', elementProperties: { pageObjectId: 'slide' } } },
        ],
      },
    })
  }
  await appWrite(drive, name, fileId, text)
  return fileId
}

// The app's answer to the last render request the mount made, asked again,
// compacted as a read hands it on.
async function rendered(drive: GoogleAccount, name: string): Promise<Uint8Array> {
  const [method = 'GET', route = ''] = RENDERS[name] ?? []
  const asked = (await drive.asked(method, route)).at(-1)
  if (asked === undefined) throw new Error(`${name} rendered nothing yet`)
  return compactJsonBytes(await drive.run.call(method, `${asked.path}?${asked.query}`))
}

// How many of a file's bytes Drive has served the mount.
async function downloads(drive: GoogleAccount): Promise<number> {
  return (await drive.log()).filter(([name]) => name === 'media').length
}

// The store each driver's mount runs under, filled when a fresh workspace
// places it. The index is the mount's, so a harness built before the
// workspace reads it here rather than off the driver.
const OWN_INDEX = new WeakMap<BaseVFS, IndexCacheStore>()

// What a tree walk on a throwaway store reached, for a backend whose one
// listing is the whole tree. A listing kept is the one sign of a walk: in the
// mount's own index a cold read keeps one legitimately; in any other store it
// is the reconcile probe walking the tree. Mirrors python's `_watch_walks`.
function watchWalks(vfs: BaseVFS): void {
  // The original, taken before the spy replaces it and typed with its `this`,
  // so the spy can forward to it for every store.
  const setDir = Object.getOwnPropertyDescriptor(RAMIndexCacheStore.prototype, 'setDir')?.value as (
    this: RAMIndexCacheStore,
    ...args: Parameters<RAMIndexCacheStore['setDir']>
  ) => ReturnType<RAMIndexCacheStore['setDir']>
  vi.spyOn(RAMIndexCacheStore.prototype, 'setDir').mockImplementation(function (
    this: RAMIndexCacheStore,
    ...args: Parameters<RAMIndexCacheStore['setDir']>
  ) {
    if (this !== OWN_INDEX.get(vfs)) H.reach.push('tree walk on a throwaway index')
    return setDir.apply(this, args)
  })
}

function slotOf(fake: Fake): string {
  return fake.streamSlot
}

function chunked(data: Uint8Array): Uint8Array[] {
  const out: Uint8Array[] = []
  for (let i = 0; i < data.byteLength; i += 16384) out.push(data.slice(i, i + 16384))
  return out
}

function gridfsDoc(key: string, data: Uint8Array, oid: string, year: number): GridFSDoc {
  return {
    _id: { toString: () => oid },
    filename: key,
    length: data.byteLength,
    uploadDate: new Date(Date.UTC(year, 0, 2)),
    data,
  }
}

function md5Hex(data: Uint8Array): string {
  return createHash('md5').update(data).digest('hex')
}

let boxOrigin: string
let dropboxOrigin: string
let githubOrigin: string
let gwsOrigin: string
let hfOrigin: string
let hfHubOrigin: string
let onedriveOrigin: string

let s3: S3Mock
let buckets: HfBucket[] = []
let runs: Run[] = []

async function requestsTo(run: Run, [method, route]: [string, string]): Promise<number> {
  return (await run.params(method, route)).length
}

// Two same-size edits in one second share server_modified on the real
// service, so only content_hash may tell them apart. The fake's clock moves on
// every write, so the stamp is set back; the reload stops the request list,
// which starts again.
async function dropboxRewrite(
  dropbox: DropboxAccount,
  path: string,
  data: Uint8Array,
): Promise<void> {
  const stamp = (await dropbox.metadata(path)).server_modified
  await dropbox.put(path, data)
  await dropbox.run.changeRows('items', { path }, { modified: stamp })
  await dropbox.run.recordRequests()
}

// As dropboxRewrite: modified_at stays, so only sha1 tells the two versions
// apart.
async function boxRewrite(box: BoxAccount, path: string, data: Uint8Array): Promise<void> {
  const id = await box.idOf(path)
  const stamp = (await box.fileInfo(id)).modified_at
  await box.write(path, data)
  await box.run.changeRows('items', { id }, { modified: stamp })
  await box.run.recordRequests()
}

// What is at `path` on a mount, found by listing each folder from the root
// down, each handed the row its parent's listing named, as the mount finds
// it. Mirrors python's tests/fixtures/handed.py entry_at.
async function entryAt<A>(
  readdir: (
    accessor: A,
    path: PathSpec,
    entry: FileStat | null,
  ) => Promise<readonly FileStat[] | DirListing>,
  accessor: A,
  path: PathSpec,
): Promise<FileStat | null> {
  const names = path.vfsPath.split('/').filter((name) => name !== '')
  let found: FileStat | null = null
  for (const [depth, name] of names.entries()) {
    const key = names.slice(0, depth).join('/')
    const virtual = key === '' ? '/m' : `/m/${key}`
    const listed = await readdir(
      accessor,
      new PathSpec({ virtual, directory: virtual, vfsPath: key }),
      found,
    )
    const rows = listed instanceof DirListing ? listed.entries : listed
    found = rows.find((row) => row.name === name) ?? null
    if (found === null) return null
  }
  return found
}

async function makeFake(name: string, shape: Shape, data: Uint8Array): Promise<Fake> {
  if (HARNESSES[name] === 'dropbox') {
    // Dropbox has no key_prefix; the prefixed shape mounts a root_path
    // instead, with a decoy at the same key outside it.
    const key = KEYS[shape]
    const root = shape === 'prefixed' ? `/${PREFIX.replace(/\/+$/, '')}` : '/'
    const stored = `${root.replace(/\/+$/, '')}/${key}`
    const dropbox = new DropboxAccount(dropboxOrigin)
    runs.push(dropbox.run)
    await dropbox.put(stored, data)
    if (shape === 'prefixed') await dropbox.put(`/${key}`, DECOY)
    await dropbox.run.recordRequests()
    const vfs = await buildVfs('dropbox', {
      ...DROPBOX_CONFIG,
      root_path: root,
      endpoint: dropbox.run.url,
    })
    const dropboxVfs = vfs as DropboxVFS
    const accessor = dropboxVfs.accessor
    expect(vfs.readRevalidatable).toBe(true)
    // A read is handed the row its parent's listing names, as the mount
    // hands it; Dropbox stats by path.
    const handed = async (p: PathSpec): Promise<Handed> => ({
      entry: await entryAt((a, at) => dropboxReaddir(a, at), accessor, p),
    })
    return {
      vfs,
      accessor,
      key,
      fetches: () => requestsTo(dropbox.run, DROPBOX_DOWNLOAD),
      rewrite: (next) => dropboxRewrite(dropbox, stored, next),
      readBytes: async (p) => bytesOf(dropboxVfs.read(p, await handed(p))),
      readStream: async function* (p) {
        yield* chunksOf(dropboxVfs.read(p, await handed(p)))
      },
      stat: (p) => dropboxVfs.stat(p),
      streamSlot: 'stream',
    }
  }
  if (HARNESSES[name] === 'box') {
    // Box has no key_prefix; the prefixed shape mounts a root_folder_id
    // instead, with a decoy at the same key outside it.
    const key = KEYS[shape]
    const stored = shape === 'prefixed' ? PREFIX + key : key
    const box = new BoxAccount(boxOrigin)
    runs.push(box.run)
    await box.write(stored, data)
    if (shape === 'prefixed') await box.write(key, DECOY)
    await box.run.recordRequests()
    const vfs = await buildVfs('box', {
      access_token: BOX_TOKEN,
      endpoint: box.run.url,
      ...(shape === 'prefixed' ? { root_folder_id: await box.idOf(PREFIX) } : {}),
    })
    const boxVfs = vfs as BoxVFS
    const accessor = boxVfs.accessor
    expect(vfs.readRevalidatable).toBe(true)
    // An id-addressed backend reads the row its parent's listing names, so
    // each direct call is handed that row, as the mount hands it.
    const handed = async (p: PathSpec): Promise<Handed> => ({
      entry: await entryAt(boxReaddir, accessor, p),
    })
    return {
      vfs,
      accessor,
      key,
      fetches: () => requestsTo(box.run, BOX_DOWNLOAD),
      rewrite: (next) => boxRewrite(box, stored, next),
      readBytes: async (p) => bytesOf(boxVfs.read(p, await handed(p))),
      readStream: async function* (p) {
        yield* chunksOf(boxVfs.read(p, await handed(p)))
      },
      stat: async (p) => boxVfs.stat(p, await handed(p)),
      streamSlot: 'stream',
    }
  }
  if (HARNESSES[name] === 'github') {
    // The nested key's parent is two or more lowercase letters, the spelling
    // Octokit rewrites when the point request goes unencoded; the python twin
    // keeps the same key.
    const key = shape === 'nested' ? 'docs/a.txt' : 'a.txt'
    const repo = new GitHubRepo(githubOrigin)
    runs.push(repo.run)
    await repo.create({ [key]: data, 'other.txt': DECOY })
    const vfs = await buildVfs('github', {
      token: GITHUB_TOKEN,
      owner: repo.owner,
      repo: repo.name,
      ref: 'main',
      base_url: repo.run.url,
    })
    const ghVfs = vfs as GitHubVFS
    const accessor = ghVfs.accessor
    expect(vfs.readRevalidatable).toBe(true)
    watchWalks(vfs)
    // The tree's rows carry each blob sha, so each direct call is handed the
    // row its parent's listing names, as the mount hands it.
    const handed = async (p: PathSpec): Promise<Handed> => ({
      entry: await entryAt(githubReaddir, accessor, p),
    })
    return {
      vfs,
      accessor,
      key,
      fetches: () => repo.count('blob'),
      rewrite: async (next) => {
        await repo.commit({ [key]: next })
      },
      readBytes: async (p) => bytesOf(ghVfs.read(p, await handed(p))),
      readStream: async function* (p) {
        yield* chunksOf(ghVfs.read(p, await handed(p)))
      },
      stat: async (p) => ghVfs.stat(p, await handed(p)),
      streamSlot: 'stream',
    }
  }
  const key = KEYS[shape]
  const prefix = shape === 'prefixed' ? PREFIX : null
  const stored = (prefix ?? '') + key
  const drive = GRAPH[name]
  if (drive !== undefined) {
    const graph = new GraphDrive(onedriveOrigin, drive)
    runs.push(graph.run)
    await graph.reset()
    await graph.write(stored, data)
    if (prefix !== null) await graph.write(key, DECOY)
    await graph.run.recordRequests()
    const vfs = await buildVfs(
      name,
      graph.config(name, prefix === null ? {} : { key_prefix: prefix }),
    )
    expect(vfs.readRevalidatable).toBe(true)
    const rewrite = (next: Uint8Array): Promise<void> => graph.write(stored, next)
    // A children listing is a walk no read or stat should make; the listed
    // shape's own `ls` is the one allowed.
    const reached = (): Promise<string[]> => graph.reach(shape === 'listed' ? 1 : 0)
    const item = (): Promise<Record<string, unknown>> => graph.itemAt(stored)
    if (name === 'onedrive') {
      const accessor = vfs.accessor as OneDriveAccessor
      expect(accessor.config.keyPrefix).toBe(prefix === null ? '' : 'pfx')
      return {
        vfs,
        accessor,
        key,
        fetches: () => graph.fetches(),
        rewrite,
        reached,
        item,
        readBytes: (p) => ownReads(vfs).readBytes(p),
        readStream: (p) => ownReads(vfs).readStream(p),
        stat: (p) => ownReads(vfs).stat(p),
        streamSlot: 'stream',
      }
    }
    const accessor = vfs.accessor as SharePointAccessor
    expect(accessor.config.keyPrefix).toBe(prefix === null ? '' : 'pfx')
    return {
      vfs,
      accessor,
      key,
      fetches: () => graph.fetches(),
      rewrite,
      reached,
      item,
      readBytes: (p) => ownReads(vfs).readBytes(p),
      readStream: (p) => ownReads(vfs).readStream(p),
      stat: (p) => ownReads(vfs).stat(p),
      streamSlot: 'stream',
    }
  }
  if (HARNESSES[name] === 'gdrive') {
    const drive = new GoogleAccount(gwsOrigin)
    runs.push(drive.run)
    await drive.put(key, data)
    await drive.run.recordRequests()
    const vfs = (await buildVfs('gdrive', drive.fields())) as GoogleDriveVFS
    const accessor = vfs.accessor
    expect(vfs.readRevalidatable).toBe(true)
    // An id-addressed backend reads the row its parent's listing names, so
    // each direct call is handed that row, as the mount hands it.
    const handed = async (p: PathSpec): Promise<Handed> => ({
      entry: await entryAt(gdriveReaddir, accessor, p),
    })
    return {
      vfs,
      accessor,
      key,
      fetches: () => downloads(drive),
      rewrite: async (next) => {
        await drive.put(key, next)
      },
      readBytes: async (p) => bytesOf(vfs.read(p, await handed(p))),
      readStream: async function* (p) {
        yield* chunksOf(vfs.read(p, await handed(p)))
      },
      stat: async (p) => vfs.stat(p, await handed(p)),
      streamSlot: 'stream',
    }
  }
  const gapp = GAPPS[name]
  if (gapp !== undefined) {
    const [, filename] = gapp
    const drive = new GoogleAccount(gwsOrigin)
    runs.push(drive.run)
    // The name carries modifiedTime's day. The run's clock starts at noon,
    // so the rewrites, a second each, stay on that day and keep the name; on
    // the wall clock a run near midnight would not.
    await drive.reset({}, NOON)
    const fileId = await appFile(drive, name, new TextDecoder().decode(data))
    const item = await drive.item(fileId)
    await drive.run.recordRequests()
    const vfs = await buildVfs(name, drive.fields())
    const accessor = vfs.accessor
    const io = ownReads(vfs)
    expect(vfs.readRevalidatable).toBe(true)
    // The account owns the file, so it lists under owned/.
    const fileKey = `owned/${filename('a', fileId, item.modifiedTime)}`
    const [method = 'GET', route = ''] = RENDERS[name] ?? []
    return {
      vfs,
      accessor,
      key: fileKey,
      fetches: async () => (await drive.asked(method, route)).length,
      rewrite: (next) => appWrite(drive, name, fileId, new TextDecoder().decode(next)),
      readBytes: (p) => io.readBytes(p),
      readStream: (p) => io.readStream(p),
      stat: (p) => io.stat(p),
      streamSlot: 'bytes',
      rendered: () => rendered(drive, name),
      searched: async () => (await drive.asked('GET', FILES)).length,
    }
  }
  if (HARNESSES[name] === 'hf_buckets') {
    // A stat or read that fell back to opendal would answer the same bytes,
    // so its reads are what the bucket's request list is watched for. The
    // bucket shares the fake's one Xet run, so it is reset, never dropped.
    const bucket = new HfBucket(hfOrigin)
    await bucket.reset()
    buckets.push(bucket)
    await bucket.put({ [stored]: data, ...(prefix === null ? {} : { [key]: DECOY }) })
    await bucket.run.recordRequests()
    const vfs = await buildVfs(
      'hf_buckets',
      bucket.fields(prefix === null ? {} : { key_prefix: prefix }),
    )
    const accessor = vfs.accessor as HfBucketsAccessor
    expect(vfs.readRevalidatable).toBe(true)
    return {
      vfs,
      accessor,
      key,
      fetches: () => bucket.count('resolve'),
      rewrite: (next) => bucket.put({ [stored]: next }),
      reached: async () =>
        Array.from({ length: await bucket.count('opendal_read') }, () => 'read through opendal'),
      item: async () => ({ ...(await bucket.row(stored)) }),
      readBytes: (p) => ownReads(vfs).readBytes(p),
      readStream: (p) => ownReads(vfs).readStream(p),
      stat: (p) => ownReads(vfs).stat(p),
      streamSlot: 'stream',
    }
  }
  if (HARNESSES[name] === 'hf_models') {
    // Files are stored on Xet, so the download's ETag is the xet hash, not
    // the oid stat stamps: a read that trusted only the oid would stamp
    // nothing. The repo is made under the family's own kind, so a request
    // built for another repo type gets no answer.
    const repo = await madeRepo(hfHubOrigin, HF_FAMILY[name])
    runs.push(repo.run)
    await repo.commit({ [stored]: data, ...(prefix === null ? {} : { [key]: DECOY }) })
    await repo.run.recordRequests()
    const vfs = await buildVfs(name, repo.config(prefix === null ? {} : { key_prefix: prefix }))
    const hfVfs = vfs as HfHubVFS
    const accessor = hfVfs.accessor
    expect(vfs.readRevalidatable).toBe(true)
    expect(accessor.keyPrefix).toBe(prefix ?? '')
    watchWalks(vfs)
    // The tree's rows carry each oid, so each direct call is handed the row
    // its parent's listing names, as the mount hands it.
    const handed = async (p: PathSpec): Promise<Handed> => ({
      entry: await entryAt(hfReaddir, accessor, p),
    })
    return {
      vfs,
      accessor,
      key,
      fetches: () => repo.count('resolve'),
      rewrite: async (next) => {
        await repo.commit({ [stored]: next })
      },
      readBytes: async (p) => bytesOf(hfVfs.read(p, await handed(p))),
      readStream: async function* (p) {
        yield* chunksOf(hfVfs.read(p, await handed(p)))
      },
      stat: async (p) => hfVfs.stat(p, await handed(p)),
      streamSlot: 'stream',
    }
  }
  if (HARNESSES[name] === 'gridfs') {
    // _id is neither the md5 nor the uploadDate, so a stat or a read that
    // moved to either kind of token no longer matches the other side.
    H.gridfs.set(stored, gridfsDoc(stored, data, '0123456789ab0123456789ab', 2020))
    if (prefix !== null) H.gridfs.set(key, gridfsDoc(key, DECOY, 'ffffffffffffffffffffffff', 2021))
    const vfs = await buildVfs('gridfs', {
      ...GRIDFS_CONFIG,
      ...(prefix === null ? {} : { key_prefix: prefix }),
    })
    const accessor = vfs.accessor as GridFSAccessor
    expect(vfs.readRevalidatable).toBe(true)
    expect(accessor.config.keyPrefix ?? null).toBe(prefix)
    const before = H.opened
    return {
      vfs,
      accessor,
      key,
      fetches: () => H.opened - before,
      rewrite: (next) => {
        H.gridfs.set(stored, gridfsDoc(stored, next, 'aaaaaaaaaaaaaaaaaaaaaaaa', 2022))
      },
      readBytes: (p) => ownReads(vfs).readBytes(p),
      readStream: (p) => ownReads(vfs).readStream(p),
      stat: (p) => ownReads(vfs).stat(p),
      streamSlot: 'stream',
    }
  }
  s3.store.set('b', stored, data)
  if (prefix !== null) s3.store.set('b', key, DECOY)
  const vfs = await buildVfs(name, {
    ...S3_CONFIG,
    ...(S3_EXTRA[name] ?? {}),
    ...(prefix === null ? {} : { key_prefix: prefix }),
  })
  const accessor = vfs.accessor as S3Accessor
  expect(vfs.readRevalidatable).toBe(true)
  expect(accessor.config.keyPrefix ?? null).toBe(prefix)
  const before = s3.calls.get('GetObject') ?? 0
  return {
    vfs,
    accessor,
    key,
    fetches: () => (s3.calls.get('GetObject') ?? 0) - before,
    rewrite: (next) => {
      s3.store.set('b', stored, next)
    },
    readBytes: (p) => ownReads(vfs).readBytes(p),
    readStream: (p) => ownReads(vfs).readStream(p),
    stat: (p) => ownReads(vfs).stat(p),
    streamSlot: 'stream',
  }
}

interface Case {
  name: string
  shape: Shape
  row: Row
}

function cases(rows: readonly Row[]): Case[] {
  const out: Case[] = []
  for (const [name, family] of Object.entries(HARNESSES)) {
    // The aliases share every read and stat path with s3, so the key
    // shapes run once per family.
    const shapes: Shape[] = name === family ? (FAMILY_SHAPES[family] ?? ALL_SHAPES) : ['root']
    for (const shape of shapes)
      for (const row of rows) {
        if (!(FAMILY_ROWS[family] ?? ALL_ROWS).includes(row)) continue
        out.push({ name, shape, row })
      }
  }
  return out
}

const A_CASES = [
  ...cases(['bytes', 'stream']),
  ...['s3', ...Object.keys(GRAPH)].map((name) => ({
    name,
    shape: 'listed' as const,
    row: 'stream' as const,
  })),
]

// A Graph listing leaves each file's cTag in the mount index, so the listed
// rows put a token-bearing row in front of the probe: only a probe that stats
// through a throwaway index sees the rewrite.
const CHANGED_CASES: { name: string; shape: Shape }[] = [
  ...[...new Set(Object.values(HARNESSES))]
    .sort()
    .map((name) => ({ name, shape: 'root' as const })),
  ...Object.keys(GRAPH).map((name) => ({ name, shape: 'listed' as const })),
]
const B_CASES = cases(['bytes', 'stream'])

// Derived from the live roster and each backend's own write function (the
// facts the spec generator reads), not listed: a declarer that gains a write
// joins the write rows.
function writableNames(): Set<string> {
  const known = new Set(knownVfsNames())
  const out = new Set<string>()
  for (const [name, caps] of Object.entries(CAPABILITIES)) {
    if (caps?.read_revalidatable !== true || !known.has(name)) continue
    if (caps.functions.includes('write')) out.add(name)
  }
  return out
}

function writeFamilies(): Set<Family> {
  const out = new Set<Family>()
  for (const name of writableNames()) {
    const family = HARNESSES[name]
    if (family !== undefined) out.add(family)
  }
  return out
}

// hf_buckets, onedrive and sharepoint record no write token, as on main, so
// the next fresh read downloads once.
const WRITE_EXCEPTIONS: Partial<Record<Family, number>> = {
  hf_buckets: 1,
  onedrive: 1,
  sharepoint: 1,
}
const WRITE_TARGETS = { new: 'w.txt', seeded: KEYS.root } as const
const WRITE_CASES = [...writeFamilies()].sort().flatMap((family) =>
  (Object.keys(WRITE_TARGETS) as (keyof typeof WRITE_TARGETS)[]).map((target) => ({
    family,
    target,
  })),
)

function specFor(virtual: string, key: string): PathSpec {
  return new PathSpec({
    virtual,
    directory: virtual.slice(0, virtual.lastIndexOf('/') + 1),
    vfsPath: key,
  })
}

function freshWorkspace(vfs: BaseVFS): Workspace {
  const ws = new Workspace(
    {
      '/m': new Mount(vfs, {
        mode: MountMode.WRITE,
        read: { policy: ReadPolicy.FRESH, ttl: DEFAULT_READ_TTL },
      }),
      '/r': [new RAMVFS(), MountMode.WRITE],
    },
    { cache: {} },
  )
  OWN_INDEX.set(vfs, ws.mount('/m').indexStore)
  return ws
}

async function readRow(ws: Workspace, row: Row, virtual: string): Promise<Uint8Array> {
  return row === 'bytes' ? ws.vfs.read(virtual) : line(ws, COMMANDS[row](virtual))
}

async function line(ws: Workspace, command: string): Promise<Uint8Array> {
  const result = await ws.shell(command)
  expect([result.exitCode, new TextDecoder().decode(result.stderr)], command).toEqual([0, ''])
  return result.stdout
}

// Reconcile stats through its own check store (workspace/reconcile.ts), so a
// listing's index row, which carries no token, cannot answer for it.
async function reconcileStat(ws: Workspace, fake: Fake, virtual: string): Promise<FileStat> {
  const stat = await ws.namespace
    .mountFor(virtual)
    .callKeyed('stat', specFor(virtual, fake.key), [], { index: new ListingCheckStore() })
  return stat as FileStat
}

function readsOnMount(): [string, string][] {
  return H.slots.filter(([, path]) => path.startsWith('/m/'))
}

function info(id: string): string {
  return `GET /2.0/files/${id}`
}

function content(id: string): string {
  return `GET /2.0/files/${id}/content`
}

function dl(id: string): string {
  return `GET /dl/${id}`
}

function items(id: string): string {
  return `GET /2.0/folders/${id}/items`
}

// Decoys at every level, so a folder listing reads differently from a
// point lookup by id.
async function deepBox(box: BoxAccount, root = ''): Promise<void> {
  await box.write(`${root}${DEEP}`, SEED)
  for (const level of ['', 'a/', 'a/b/'])
    for (let i = 0; i < 5; i++) await box.write(`${root}${level}d${String(i)}.txt`, DECOY)
}

async function walk(box: BoxAccount): Promise<string[]> {
  return [items('0'), items(await box.idOf('a')), items(await box.idOf('a/b'))]
}

async function run(ws: Workspace, command: string): Promise<[number, Uint8Array, string]> {
  const result = await ws.shell(command)
  return [result.exitCode, result.stdout, new TextDecoder().decode(result.stderr)]
}

async function boxCase<T>(
  scenario: (ws: Workspace, box: BoxAccount) => Promise<T>,
  root = '',
): Promise<T> {
  const box = new BoxAccount(boxOrigin)
  runs.push(box.run)
  await deepBox(box, root)
  const vfs = await buildVfs('box', {
    access_token: BOX_TOKEN,
    endpoint: box.run.url,
    ...(root !== '' ? { root_folder_id: await box.idOf(root) } : {}),
  })
  await box.run.recordRequests()
  const ws = freshWorkspace(vfs)
  try {
    return await scenario(ws, box)
  } finally {
    await ws.close()
  }
}

describe('the read-token contract', () => {
  beforeAll(async () => {
    s3 = installS3Mock(undefined, { etagSuffix: SUFFIX })
    boxOrigin = await serve('box')
    dropboxOrigin = await serve('dropbox')
    githubOrigin = await serve('github')
    gwsOrigin = await serve('gws')
    hfOrigin = await serve('hf')
    hfHubOrigin = await serve('hf-hub')
    onedriveOrigin = await serve('onedrive')
  })

  afterAll(() => {
    s3.restore()
  })

  beforeEach(() => {
    for (const b of s3.store.allBuckets()) s3.store.objects(b).clear()
    H.unrecorded = false
    H.slots.length = 0
    H.captured.length = 0
    H.gridfs.clear()
    H.uploads = 0
    H.reach.length = 0
    H.stampOverride = null
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    const shared = buckets
    buckets = []
    await Promise.all(shared.map((bucket) => bucket.close()))
    // Detached first, so a close that throws leaves the next test none.
    const closing = runs
    runs = []
    await Promise.all(closing.map((run) => run.close()))
  })

  /**
   * Every readRevalidatable backend runs the read-token contract.
   *
   * The flag lets a mount declare `read: fresh`, which is a claim that stat
   * and an ordinary read stamp the same kind of content token. For a long
   * time nothing checked the read half: a backend could set the flag, stamp
   * nothing on reads, and the suite stayed green while every fresh read
   * refetched (#1165). The roster is read from the live capability facts, so a new
   * declarer fails this test until it has a harness, and a harness
   * outliving its flag fails it too; each harness also asserts the flag on
   * the instance it builds.
   */
  it('every declaring backend has a harness', () => {
    const known = new Set(knownVfsNames())
    const declared = Object.entries(CAPABILITIES)
      .filter(([name, caps]) => caps?.read_revalidatable === true && known.has(name))
      .map(([name]) => name)
    expect(declared.length).toBeGreaterThan(0)
    expect(Object.keys(HARNESSES).sort()).toEqual(declared.sort())
  })

  it('each family runs exactly its rows', () => {
    // The per-family table filters the rows as they are built, so a filter
    // bug drops a row silently or hands a whole-read stream a partial row that
    // reads the whole file. Pin the ids outright rather than the count.
    const aliases = [...S3_FAMILY.filter((n) => n !== 's3'), 'hf_datasets', 'hf_spaces']
    // Literals, not ALL_SHAPES / ALL_ROWS: the expectation must not move with
    // the tables it checks.
    const shapes = ['root', 'nested', 'prefixed']
    const rows = ['bytes', 'stream']
    const expectedA = new Set<string>([
      's3-listed-stream',
      'onedrive-listed-stream',
      'sharepoint-listed-stream',
    ])
    for (const family of [
      's3',
      'gridfs',
      'hf_models',
      'onedrive',
      'sharepoint',
      'hf_buckets',
      'dropbox',
      'box',
    ])
      for (const shape of shapes) for (const row of rows) expectedA.add(`${family}-${shape}-${row}`)
    for (const n of aliases) for (const row of rows) expectedA.add(`${n}-root-${row}`)
    for (const family of ['github', 'gdrive'])
      for (const shape of ['root', 'nested'])
        for (const row of ['bytes', 'stream']) expectedA.add(`${family}-${shape}-${row}`)
    for (const family of ['gdocs', 'gsheets', 'gslides'])
      for (const row of ['bytes', 'stream']) expectedA.add(`${family}-root-${row}`)
    const ids = (cs: Case[]): Set<string> => new Set(cs.map((c) => `${c.name}-${c.shape}-${c.row}`))
    expect(ids(A_CASES)).toEqual(expectedA)
    expect(ids(B_CASES)).toEqual(
      new Set([...expectedA].filter((i) => !i.endsWith('-listed-stream'))),
    )
    const whole = ['gdocs', 'gsheets', 'gslides']
    expect(cases(['partial']).some((c) => whole.includes(c.name))).toBe(false)
    const expectedWrite = new Set<string>()
    for (const family of [
      's3',
      'gridfs',
      'hf_buckets',
      'onedrive',
      'sharepoint',
      'gdrive',
      'box',
      'dropbox',
    ])
      for (const target of ['new', 'seeded']) expectedWrite.add(`${family}-write-${target}`)
    expect(new Set(WRITE_CASES.map((c) => `${c.family}-write-${c.target}`))).toEqual(expectedWrite)
  })

  it('every writable family has a write harness or an exception', () => {
    // The write rows run each family's own harness through makeFake, so a
    // writable family is covered exactly when it has a harness; the
    // exception table may name only writable families.
    const names = writableNames()
    expect(names.size).toBeGreaterThan(0)
    for (const name of names) expect(HARNESSES[name], name).toBeDefined()
    const families = writeFamilies()
    for (const family of Object.keys(WRITE_EXCEPTIONS))
      expect(families.has(family as Family)).toBe(true)
  })

  for (const { family, target } of WRITE_CASES) {
    it(`a written file is served without a download: ${family}-write-${target}`, async () => {
      // The new target takes the create path (box/gdrive new upload, Graph
      // create), the seeded one the update path (version, update by id).
      // H.unrecorded stays false, so record() reaches the real recorder.
      expect(H.unrecorded).toBe(false)
      const fake = await makeFake(family, 'root', SEED)
      const virtual = `/m/${WRITE_TARGETS[target]}`
      const ws = freshWorkspace(fake.vfs)
      try {
        await line(ws, `echo new | tee ${virtual}`)
        const written = await reachOf(fake)
        const before = await fake.fetches()
        expect(new TextDecoder().decode(await line(ws, `cat ${virtual}`))).toBe('new\n')
        expect((await fake.fetches()) - before).toBe(WRITE_EXCEPTIONS[family] ?? 0)
        // A new gridfs key's stat miss asks filesColl whether the key names a
        // folder, a dispatcher the read rows refuse; a Graph write is the one
        // upload the fake's request list shows. The read itself reaches nothing.
        let wrote: string[] = []
        if (family in GRAPH) wrote = [`upload ${WRITE_TARGETS[target]}`]
        else if (family === 'gridfs' && target === 'new') wrote = ['filesColl']
        expect(written).toEqual(wrote)
        expect(await reachOf(fake)).toEqual(written)
      } finally {
        await ws.close()
      }
    })
  }

  it('a native gdoc under fresh renders once until it changes', async () => {
    // A native file has no md5 and no head revision; its token is the
    // listing's modifiedTime, and it reaches the cache only through the
    // native read's own record. Twin of the python e2e row.
    const drive = new GoogleAccount(gwsOrigin)
    runs.push(drive.run)
    const doc = await drive.create('doc', 'application/vnd.google-apps.document')
    await appWrite(drive, 'gdocs', doc, 'v1')
    await drive.run.recordRequests()
    const renders = async (): Promise<number> =>
      (await drive.asked('GET', '/v1/documents/:id')).length
    const vfs = await buildVfs('gdrive', drive.fields())
    const ws = freshWorkspace(vfs)
    try {
      const first = await line(ws, 'cat /m/doc.gdoc.json')
      // The positive control: without it the warm assertion below would also
      // pass if `cat` stopped reaching the counted renderer entirely.
      expect(await renders()).toBe(1)
      expect(await line(ws, 'cat /m/doc.gdoc.json')).toEqual(first)
      expect(await renders()).toBe(1)
      await appWrite(drive, 'gdocs', doc, 'v2 ')
      const third = await line(ws, 'cat /m/doc.gdoc.json')
      expect(new TextDecoder().decode(third)).toContain('v2 v1')
      expect(new TextDecoder().decode(first)).not.toContain('v2 v1')
      expect(await renders()).toBe(2)
      // The refetch has to stamp the new token, or every later read renders.
      expect(await line(ws, 'cat /m/doc.gdoc.json')).toEqual(third)
      expect(await renders()).toBe(2)
    } finally {
      await ws.close()
    }
  })

  for (const { name, shape, row } of A_CASES) {
    it(`a read leaves an entry reconcile calls fresh: ${name}-${shape}-${row}`, async () => {
      const data = SEED
      const fake = await makeFake(name, shape, data)
      const virtual = `/m/${fake.key}`
      const ws = freshWorkspace(fake.vfs)
      try {
        if (shape === 'listed') await line(ws, 'ls /m')
        expect(await ws.cache.exists(virtual)).toBe(false)
        const first = await readRow(ws, row, virtual)
        expect(readsOnMount()).toEqual([[slotOf(fake), virtual]])
        expect(await fake.fetches()).toBe(1)
        expect(first).toEqual(await expectedOf(fake, data))

        // A whole read of a rendered Google file goes through the dispatcher,
        // where a filetype read op always renders and keeps nothing, so its
        // second read fetches again. Every other read left an entry reconcile
        // calls FRESH, and the warm read made no content fetch.
        const renders = row === 'bytes' && name in GAPPS
        const stat = await reconcileStat(ws, fake, virtual)
        expect(stat.fingerprint).not.toBeNull()
        expect(await ws.cache.isFresh(virtual, stat.fingerprint ?? '')).toBe(!renders)

        const second = await readRow(ws, row, virtual)
        expect(await fake.fetches()).toBe(renders ? 2 : 1)
        expect(second).toEqual(await expectedOf(fake, data))
        expect(await reachOf(fake)).toEqual([])
      } finally {
        await ws.close()
      }
    })
  }

  for (const { name, shape, row } of cases(['partial'])) {
    it(`an early pipe exit keeps nothing: ${name}-${shape}`, async () => {
      const fake = await makeFake(name, shape, BIG)
      const virtual = `/m/${fake.key}`
      const ws = freshWorkspace(fake.vfs)
      try {
        expect(await readRow(ws, row, virtual)).toEqual(BIG.slice(0, 1))
        expect(readsOnMount()).toEqual([[slotOf(fake), virtual]])
        expect(await fake.fetches()).toBe(1)
        expect(await ws.cache.get(virtual)).toBeNull()
        expect(await line(ws, `cat ${virtual}`)).toEqual(BIG)
        expect(await fake.fetches()).toBe(2)
        expect(await reachOf(fake)).toEqual([])
      } finally {
        await ws.close()
      }
    })
  }

  for (const { name, shape, row } of B_CASES) {
    it(`an unrecorded read stamps the stat token: ${name}-${shape}-${row}`, async () => {
      const fake = await makeFake(name, shape, SEED)
      const virtual = `/m/${fake.key}`
      const spec = specFor(virtual, fake.key)
      expect(recordingActive()).toBe(false)
      H.unrecorded = true
      let data: Uint8Array
      if (row === 'bytes') {
        data = await fake.readBytes(spec)
      } else {
        const parts: Uint8Array[] = []
        for await (const chunk of fake.readStream(spec)) parts.push(chunk)
        data = Buffer.concat(parts)
      }
      const stat = await fake.stat(spec)
      expect(new Uint8Array(data)).toEqual(await expectedOf(fake, SEED))
      expect(H.captured.map((r) => r.path)).toEqual([virtual])
      // The real recordStream returns null with no recorder bound, so no
      // stream read can stamp a token outside a capture at all. This row can
      // only show the stamp does not depend on the recorder check itself.
      expect(H.captured[0]?.complete).toBe(true)
      expect(H.captured[0]?.fingerprint).not.toBeNull()
      expect(stat.fingerprint).not.toBeNull()
      expect(H.captured[0]?.fingerprint).toBe(stat.fingerprint)
    })
  }

  for (const { name, shape } of CHANGED_CASES) {
    const id = shape === 'listed' ? `${name}-listed-changed-stream` : `${name}-changed-stream`
    it(`a changed object is refetched: ${id}`, async () => {
      // The rows above prove stat and read agree; this proves what they agree
      // on is the content. A backend stamping a constant, or the key, on both
      // sides passes every other row and serves stale bytes here.
      const fake = await makeFake(name, shape, SEED)
      const virtual = `/m/${fake.key}`
      const ws = freshWorkspace(fake.vfs)
      try {
        if (shape === 'listed') await line(ws, 'ls /m')
        await line(ws, `cat ${virtual}`)
        await fake.rewrite(CHANGED)
        const stat = await reconcileStat(ws, fake, virtual)
        expect(stat.fingerprint).not.toBeNull()
        expect(await ws.cache.isFresh(virtual, stat.fingerprint ?? '')).toBe(false)
        let before = await fake.fetches()
        expect(await line(ws, `cat ${virtual}`)).toEqual(await expectedOf(fake, CHANGED))
        expect((await fake.fetches()) - before).toBe(1)
        // The refetch has to stamp the new token, or every later read
        // refetches as well and the backend never serves warm.
        const restat = await reconcileStat(ws, fake, virtual)
        expect(restat.fingerprint).not.toBeNull()
        expect(await ws.cache.isFresh(virtual, restat.fingerprint ?? '')).toBe(true)
        before = await fake.fetches()
        expect(await line(ws, `cat ${virtual}`)).toEqual(await expectedOf(fake, CHANGED))
        expect((await fake.fetches()) - before).toBe(0)
        expect(await reachOf(fake)).toEqual([])
      } finally {
        await ws.close()
      }
    })
  }

  // The probe stats through a throwaway store, so dropbox answers it with one
  // get_metadata rather than listing the whole folder into it.
  it('a dropbox fresh probe asks for the file, not its folder', async () => {
    const files: Record<string, Uint8Array> = { '/d/a.txt': SEED }
    for (let i = 0; i < 5; i++) files[`/d/f${String(i)}.txt`] = DECOY
    const dropbox = new DropboxAccount(dropboxOrigin)
    runs.push(dropbox.run)
    for (const [path, data] of Object.entries(files)) await dropbox.put(path, data)
    const vfs = await buildVfs('dropbox', { ...DROPBOX_CONFIG, endpoint: dropbox.run.url })
    const ws = freshWorkspace(vfs)
    try {
      await line(ws, 'cat /m/d/a.txt')
      await dropbox.run.recordRequests()
      expect(await line(ws, 'cat /m/d/a.txt')).toEqual(SEED)
      const routes = (await dropbox.run.requests())
        .map((request) => request.slice(request.lastIndexOf('/') + 1))
        .filter((r) => r !== 'token')
      expect(routes).not.toContain('list_folder')
      expect(routes).not.toContain('download')
      expect(routes).toContain('get_metadata')
    } finally {
      await ws.close()
    }
  })

  // A 409 other than not_found cannot verify the copy: the read fails but the
  // file is not called gone, so chmod's 600 stays. A real miss drops it, so it
  // never carries over to a file re-created at the path.
  it.each([
    ['restricted', false],
    ['deleted', true],
  ])('a dropbox probe drops an overlay only on a miss (%s)', async (_id, gone) => {
    const dropbox = new DropboxAccount(dropboxOrigin)
    runs.push(dropbox.run)
    await dropbox.put('/d/a.txt', SEED)
    const vfs = await buildVfs('dropbox', { ...DROPBOX_CONFIG, endpoint: dropbox.run.url })
    const ws = freshWorkspace(vfs)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      await line(ws, 'cat /m/d/a.txt')
      await line(ws, 'chmod 600 /m/d/a.txt')
      if (gone) await dropbox.remove('/d/a.txt')
      else {
        // Dropbox refuses content it may not serve this way, on its metadata
        // and on its download, for as long as the restriction stands.
        for (const route of ['/2/files/get_metadata', '/2/files/download'])
          await dropbox.run.answerNext('POST', route, 409, RESTRICTED, EVERY)
      }
      const result = await ws.shell('cat /m/d/a.txt')
      await dropbox.run.clearAnswers()
      await dropbox.put('/d/a.txt', SEED)
      expect(result.exitCode).toBe(1)
      expect(new TextDecoder().decode(result.stderr).includes('No such file')).toBe(gone)
      expect(new TextDecoder().decode(await line(ws, 'stat -c %a /m/d/a.txt'))).toBe(
        gone ? '644\n' : '600\n',
      )
    } finally {
      warn.mockRestore()
      await ws.close()
    }
  })

  it('the contract goes red on a backend with two token kinds', async () => {
    // s3 forced to stat a timestamp while its read stamps the ETag: both
    // tokens exist and differ. The contract must fail it, or it could not
    // tell a backend that keeps the promise from one that only makes it.
    const fake = await makeFake('s3', 'root', SEED)
    const head = S3_DRIVER.head
    vi.spyOn(S3_DRIVER, 'head').mockImplementation(async (conn, key) => {
      const meta = await head(conn, key)
      return meta === null ? null : { ...meta, fingerprint: '2026-04-16T00:00:00Z' }
    })
    const virtual = '/m/a.txt'
    const ws = freshWorkspace(fake.vfs)
    try {
      await line(ws, `cat ${virtual}`)
      // The entry does hold the read's token, so a helper that compared the
      // entry with itself would call it fresh.
      expect(await ws.cache.isFresh(virtual, md5Hex(SEED) + SUFFIX)).toBe(true)
      const stat = await reconcileStat(ws, fake, virtual)
      // The stat token exists and is another kind; a missing one would also
      // read as not fresh without showing a mismatch go red.
      expect(stat.fingerprint).not.toBeNull()
      expect(stat.fingerprint).not.toBe(md5Hex(SEED) + SUFFIX)
      expect(await ws.cache.isFresh(virtual, stat.fingerprint ?? '')).toBe(false)
      await line(ws, `cat ${virtual}`)
      expect(await fake.fetches()).toBeGreaterThan(1)
    } finally {
      await ws.close()
    }
  })

  it('the contract goes red on hf stamping another kind', async () => {
    // hf forced to stamp the download's own ETag (the xet hash) while stat
    // reports the git oid: both tokens exist and differ, the mismatch the
    // verified stamp exists to prevent.
    const fake = await makeFake('hf_models', 'root', SEED)
    H.stampOverride = xetHash(SEED)
    const virtual = '/m/a.txt'
    const ws = freshWorkspace(fake.vfs)
    try {
      await ws.vfs.read(virtual)
      expect(await ws.cache.isFresh(virtual, xetHash(SEED))).toBe(true)
      const stat = await reconcileStat(ws, fake, virtual)
      expect(stat.fingerprint).toBe(blobOid(SEED))
      expect(stat.fingerprint).not.toBe(xetHash(SEED))
      expect(await ws.cache.isFresh(virtual, stat.fingerprint ?? '')).toBe(false)
    } finally {
      await ws.close()
    }
  })

  it('the contract goes red on msgraph stamping another kind', async () => {
    // onedrive forced to stamp the item's eTag on the read while stat reports
    // its cTag: both tokens exist and differ as strings on every write, so the
    // contract must call the entry stale. A bytes read, because the override
    // replaces only what `record` stamps.
    const fake = await makeFake('onedrive', 'root', SEED)
    const item = await fake.item?.()
    if (item === undefined) throw new Error('a Graph row answers its item')
    const [ctag, etag] = [String(item.cTag), String(item.eTag)]
    expect(ctag).not.toBe(etag)
    H.stampOverride = etag
    const virtual = '/m/a.txt'
    const ws = freshWorkspace(fake.vfs)
    try {
      await ws.vfs.read(virtual)
      expect(await ws.cache.isFresh(virtual, etag)).toBe(true)
      const stat = await reconcileStat(ws, fake, virtual)
      expect(stat.fingerprint).toBe(ctag)
      expect(await ws.cache.isFresh(virtual, stat.fingerprint ?? '')).toBe(false)
    } finally {
      await ws.close()
    }
  })

  it('the contract goes red on hf_buckets stamping another kind', async () => {
    // hf_buckets forced to stamp a hash of the header rather than the token
    // stat reports: both exist and differ, so the entry must never be called
    // fresh, and the warm read refetches exactly once. The override sits on
    // the bytes slot, so the line is a cp.
    const fake = await makeFake('hf_buckets', 'root', SEED)
    const item = await fake.item?.()
    if (item === undefined) throw new Error('a bucket row answers its item')
    const xet = String(item.xetHash)
    const otherKind = createHash('sha1').update(`"${xet}"`).digest('hex')
    H.stampOverride = otherKind
    const virtual = '/m/a.txt'
    const ws = freshWorkspace(fake.vfs)
    try {
      await ws.vfs.read(virtual)
      expect(await ws.cache.isFresh(virtual, otherKind)).toBe(true)
      const stat = await reconcileStat(ws, fake, virtual)
      expect(stat.fingerprint).toBe(xet)
      expect(await ws.cache.isFresh(virtual, stat.fingerprint ?? '')).toBe(false)
      const before = await fake.fetches()
      await ws.vfs.read(virtual)
      expect((await fake.fetches()) - before).toBe(1)
    } finally {
      await ws.close()
    }
  })

  it("gdocs' stream is its read, so it records through record", async () => {
    // Its expected stream slot is "bytes" for that reason. A native stream
    // that forgot to record would otherwise hide behind that slot.
    const fake = await makeFake('gdocs', 'root', SEED)
    const chunks: Uint8Array[] = []
    for await (const chunk of fake.readStream(specFor(`/m/${fake.key}`, fake.key)))
      chunks.push(chunk)
    expect(chunks).toEqual([await expectedOf(fake, SEED)])
  })

  it('the contract goes red on github stamping another kind', async () => {
    // github forced to stamp an md5 of the bytes while stat reports the blob
    // sha: both tokens exist and differ. A bytes read, because the override
    // replaces only what `record` stamps.
    const fake = await makeFake('github', 'root', SEED)
    H.stampOverride = md5Hex(SEED)
    const virtual = '/m/a.txt'
    const ws = freshWorkspace(fake.vfs)
    try {
      await ws.vfs.read(virtual)
      expect(await ws.cache.isFresh(virtual, md5Hex(SEED))).toBe(true)
      const stat = await reconcileStat(ws, fake, virtual)
      expect(stat.fingerprint).toBe(blobSha(SEED))
      expect(await ws.cache.isFresh(virtual, stat.fingerprint ?? '')).toBe(false)
    } finally {
      await ws.close()
    }
  })

  describe('partial searches cannot evict live app bytes or overlays', () => {
    it.each(['gdocs', 'gsheets', 'gslides'])('%s', async (name) => {
      const fake = await makeFake(name, 'root', SEED)
      const virtual = `/m/${fake.key}`
      const ws = freshWorkspace(fake.vfs)
      const searched = fake.searched
      if (searched === undefined) throw new Error(`${name} counts no searches`)
      try {
        const first = await line(ws, `cat ${virtual}`)
        expect(first).toEqual(await expectedOf(fake, SEED))
        await line(ws, `chmod 600 ${virtual}`)
        const before = await fake.fetches()
        const listed = await searched()
        expect(await line(ws, `cat ${virtual}`)).toEqual(first)
        expect(new TextDecoder().decode(await line(ws, `stat -c %a ${virtual}`))).toBe('600\n')
        expect(await fake.fetches()).toBe(before)
        // Neither the read nor the stat searched Drive.
        expect(await searched()).toBe(listed)
      } finally {
        await ws.close()
      }
    })
  })

  describe('box end to end', () => {
    it.each(
      ['', 'sub/'].flatMap((root) =>
        ['/m/a/b', '/m/a/b/'].map((operand) => [root, operand] as const),
      ),
    )(
      'fresh box listing resolves a replaced parent folder: root=%s operand=%s',
      async (root, operand) => {
        await boxCase(async (ws, box) => {
          await line(ws, `ls ${operand}`)
          await box.move(`${root}a/b`, `${root}a/old`)
          await box.write(`${root}a/b/new.txt`, new TextEncoder().encode('new listing'))
          await box.write(`${root}${DEEP}`, CHANGED)
          await box.run.recordRequests()
          expect(await line(ws, `ls ${operand}`)).toEqual(
            new TextEncoder().encode('c.txt\nnew.txt\n'),
          )
          expect(await line(ws, `cat /m/${DEEP}`)).toEqual(CHANGED)
          const log = await box.run.requests()
          const fid = await box.idOf(`${root}${DEEP}`)
          const pathWalk = [
            items(root === '' ? '0' : await box.idOf(root)),
            items(await box.idOf(`${root}a`)),
            items(await box.idOf(`${root}a/b`)),
          ]
          expect(log).toEqual([...pathWalk, ...pathWalk, content(fid), dl(fid)])
        }, root)
      },
    )

    it('a cold fresh box read lists each level once then downloads', async () => {
      await boxCase(async (ws, box) => {
        expect(await line(ws, `cat /m/${DEEP}`)).toEqual(SEED)
        const log = await box.run.requests()
        const fid = await box.idOf(DEEP)
        expect(log).toEqual([...(await walk(box)), content(fid), dl(fid)])
      })
    })

    it.each(['', 'r/'])('a warm fresh box read is one request by id (root=%s)', async (root) => {
      await boxCase(async (ws, box) => {
        await line(ws, `cat /m/${DEEP}`)
        await box.run.recordRequests()
        expect(await line(ws, `cat /m/${DEEP}`)).toEqual(SEED)
        expect(await box.run.requests()).toEqual([info(await box.idOf(root + DEEP))])
      }, root)
    })

    it('a fresh box read after a tee probes once without a download', async () => {
      await boxCase(async (ws, box) => {
        await line(ws, `echo new | tee /m/${DEEP}`)
        await box.run.recordRequests()
        expect(new TextDecoder().decode(await line(ws, `cat /m/${DEEP}`))).toBe('new\n')
        const log = await box.run.requests()
        // The write keeps the row its reply named, so the probe after it is
        // one info by id rather than a parent walk.
        expect(log).toEqual([info(await box.idOf(DEEP))])
      })
    })

    it('a direct warm fresh box read is one request by id', async () => {
      await boxCase(async (ws, box) => {
        expect(await ws.vfs.read(`/m/${DEEP}`)).toEqual(SEED)
        await box.run.recordRequests()
        expect(await ws.vfs.read(`/m/${DEEP}`)).toEqual(SEED)
        expect(await box.run.requests()).toEqual([info(await box.idOf(DEEP))])
      })
    })

    it('with its index cleared a warm box read walks every time', async () => {
      // Every stale or unknown verdict on the mount clears its index, and a
      // fresh verdict reached by the walk refills only the throwaway store:
      // until a cold read or a listing refills it, each check walks.
      await boxCase(async (ws, box) => {
        await line(ws, `cat /m/${DEEP}`)
        const logs: string[][] = []
        for (let i = 0; i < 2; i++) {
          await ws.mount('/m').index.clear()
          await box.run.recordRequests()
          expect(await line(ws, `cat /m/${DEEP}`)).toEqual(SEED)
          logs.push(await box.run.requests())
        }
        const w = await walk(box)
        expect(logs).toEqual([w, w])
      })
    })

    it('a same-size box rewrite in the same second is refetched', async () => {
      // The rewrite keeps modified_at, as the real service does within a
      // second: only sha1 tells the two versions apart, and it must come from
      // Box's live answer, not the cached row.
      await boxCase(async (ws, box) => {
        await line(ws, `cat /m/${DEEP}`)
        const fid = await box.idOf(DEEP)
        const stamp = (await box.fileInfo(fid)).modified_at
        await box.write(DEEP, CHANGED)
        // The fake's clock moves on every write, so the stamp is set back.
        await box.run.changeRows('items', { id: fid }, { modified: stamp })
        await box.run.recordRequests()
        const out = await line(ws, `cat /m/${DEEP}`)
        expect(SEED.byteLength).toBe(CHANGED.byteLength)
        expect(out).toEqual(CHANGED)
        // The read is handed the probe's live row, so it downloads by id.
        expect(await box.run.requests()).toEqual([info(fid), content(fid), dl(fid)])
      })
    })

    it('a box file moved outside is gone and drops its overlay', async () => {
      await boxCase(async (ws, box) => {
        await line(ws, `cat /m/${DEEP}`)
        await line(ws, `chmod 600 /m/${DEEP}`)
        const fid = await box.idOf(DEEP)
        await box.move(DEEP, 'a/x/c.txt')
        await box.run.recordRequests()
        const [code, , err] = await run(ws, `cat /m/${DEEP}`)
        const log = await box.run.requests()
        const meta = ws.namespace.metaFor(`/m/${DEEP}`)
        const moved = await line(ws, 'cat /m/a/x/c.txt')
        expect(code).toBe(1)
        expect(err).toContain('No such file or directory')
        expect(meta).toBeNull()
        expect(moved).toEqual(SEED)
        // The probe: one info by the hinted id, which places the file
        // elsewhere; its walk lists the old parent chain and misses. GONE
        // clears the mount index, so cat's own stat walks once more.
        const w = await walk(box)
        expect(log).toEqual([info(fid), ...w, ...w])
      })
    })

    it.each(['trash', 'purge'] as const)(
      'a box file deleted and recreated is read anew (%s)',
      async (mode) => {
        await boxCase(async (ws, box) => {
          await line(ws, `cat /m/${DEEP}`)
          await line(ws, `chmod 600 /m/${DEEP}`)
          const old = await box.idOf(DEEP)
          await box.remove(DEEP)
          // A trashed file keeps its id, which Box answers as trashed rather
          // than not found.
          if (mode === 'trash')
            await box.run.answerNext(...BOX_INFO, 404, TRASHED, EVERY, `/2.0/files/${old}`)
          const fresh = await box.write(DEEP, CHANGED)
          await box.run.recordRequests()
          const out = await line(ws, `cat /m/${DEEP}`)
          const log = await box.run.requests()
          const modeBits = await line(ws, `stat -c %a /m/${DEEP}`)
          expect(out).toEqual(CHANGED)
          // The probe's walk finds the new id, and the read is handed that
          // live row: no second walk.
          expect(log).toEqual([info(old), ...(await walk(box)), content(fresh), dl(fresh)])
          // STALE keeps the overlay; reading the purged id's 404 as gone would
          // have dropped it while the walk still printed the new bytes.
          expect(new TextDecoder().decode(modeBits)).toBe('600\n')
        })
      },
    )

    it('a box file recreated with the same bytes is served warm', async () => {
      await boxCase(async (ws, box) => {
        await line(ws, `cat /m/${DEEP}`)
        const old = await box.idOf(DEEP)
        await box.remove(DEEP)
        const fresh = await box.write(DEEP, SEED)
        for (let i = 0; i < 2; i++) {
          await box.run.recordRequests()
          expect(await line(ws, `cat /m/${DEEP}`)).toEqual(SEED)
          expect(await box.run.requests()).toEqual(
            i === 0 ? [info(old), ...(await walk(box))] : [info(fresh)],
          )
        }
      })
    })

    it('a box file under a renamed parent is gone', async () => {
      await boxCase(async (ws, box) => {
        await line(ws, `cat /m/${DEEP}`)
        const fid = await box.idOf(DEEP)
        const toA = (await walk(box)).slice(0, 2)
        await box.move('a/b', 'a/b2')
        await box.run.recordRequests()
        const [code, , err] = await run(ws, `cat /m/${DEEP}`)
        const log = await box.run.requests()
        expect(code).toBe(1)
        expect(err).toContain('No such file or directory')
        expect(await line(ws, 'cat /m/a/b2/c.txt')).toEqual(SEED)
        // Each walk stops at a, which no longer holds b: the probe's, then
        // cat's own stat over the cleared index.
        expect(log).toEqual([info(fid), ...toA, ...toA])
      })
    })

    it('a box file under a trashed mount root is gone', async () => {
      // Trashing the root makes metadata for its descendant return not_found,
      // as deleting it does, which stands for it here.
      await boxCase(async (ws, box) => {
        await line(ws, `cat /m/${DEEP}`)
        const root = await box.idOf('r')
        const fid = await box.idOf(`r/${DEEP}`)
        await box.remove('r')
        await box.run.recordRequests()
        const [code, out, err] = await run(ws, `cat /m/${DEEP}`)
        expect(code).toBe(1)
        expect(out).toEqual(new Uint8Array(0))
        expect(err).toContain('No such file or directory')
        // The root's listing 404s each time: the probe's walk, cat's own
        // stat, then the parent listing cat's missing-operand path asks for.
        expect(await box.run.requests()).toEqual([info(fid), ...Array<string>(3).fill(items(root))])
      }, 'r/')
    })

    it('a box file the user lost info access to is checked by the walk', async () => {
      await boxCase(async (ws, box) => {
        await line(ws, `cat /m/${DEEP}`)
        await line(ws, `chmod 600 /m/${DEEP}`)
        const fid = await box.idOf(DEEP)
        await box.run.answerNext(...BOX_INFO, 403, FORBIDDEN, EVERY, `/2.0/files/${fid}`)
        await box.run.recordRequests()
        expect(await line(ws, `cat /m/${DEEP}`)).toEqual(SEED)
        expect(await box.run.requests()).toEqual([info(fid), ...(await walk(box))])
        expect(new TextDecoder().decode(await line(ws, `stat -c %a /m/${DEEP}`))).toBe('600\n')
        // Each check pays the refused GET and the walk again: an accepted cost.
        await box.run.recordRequests()
        expect(await line(ws, `cat /m/${DEEP}`)).toEqual(SEED)
        expect(await box.run.requests()).toEqual([info(fid), ...(await walk(box))])
      })
    })

    it('a box file with no sha1 is refetched on every fresh read', async () => {
      // Pinned on purpose: a file Box gives no sha1 cannot be verified, so
      // each fresh read is UNKNOWN -- a cold download and a cleared mount
      // index. That cost is the documented price of an unverifiable file.
      await boxCase(async (ws, box) => {
        const fid = await box.idOf(DEEP)
        await box.unhash(fid)
        await line(ws, `cat /m/${DEEP}`)
        await box.run.recordRequests()
        expect(await line(ws, `cat /m/${DEEP}`)).toEqual(SEED)
        expect(await box.run.requests()).toEqual([info(fid), content(fid), dl(fid)])
      })
    })

    it('a warm box ls shows what a cold one does from one request', async () => {
      // The probe's stat is reused by the command's own stat, so the fields
      // the probe asks for must carry everything ls prints.
      await boxCase(async (ws, box) => {
        const cold = await line(ws, `ls -l /m/${DEEP}`)
        await line(ws, `cat /m/${DEEP}`)
        await box.run.recordRequests()
        const warm = await line(ws, `ls -l /m/${DEEP}`)
        expect(warm).toEqual(cold)
        expect(await box.run.requests()).toEqual([info(await box.idOf(DEEP))])
      })
    })
  })
})
