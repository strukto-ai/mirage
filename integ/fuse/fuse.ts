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

import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  stat,
  unlink,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { constants as osConstants, tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import {
  BaseVFS,
  FileType,
  fuseMount,
  LocalRuntime,
  Mount,
  MountBackend,
  MountMode,
  SessionProfile,
  RAMVFS,
  Workspace,
  type Action,
  type FileStat,
  type PathSpec,
  type VfsContext,
  type VfsResultContext,
  type Policy,
} from '@struktoai/mirage-node'
import { resolveFusermountBinary } from '@struktoai/mirage-node/fuse/mount'

// Size-unknown probe: a caching mount whose backend names no size simulates
// API-backed mounts (Linear, Slack, Trello, ...) whose byte size is unknown
// until the content is fetched. Over FUSE such files must stat as 0 until
// first open and read fully afterwards, and once read the workspace cache
// sizes them (see the CLAUDE.md FUSE section).
const API_CONTENT = '{"messages": 2}\n'

function sizeless(row: FileStat): FileStat {
  return row.type === FileType.DIRECTORY ? row : row.with({ size: null })
}

class SizelessRAM extends RAMVFS {
  override readonly cachesReads = true

  override async readdir(path: PathSpec): Promise<FileStat[]> {
    return (await super.readdir(path)).map(sizeless)
  }

  override async stat(path: PathSpec): Promise<FileStat> {
    return sizeless(await super.stat(path))
  }
}

async function runSizelessProbe(
  result: Record<string, string | number | boolean | null>,
): Promise<void> {
  const enc = new TextEncoder()
  const api = new SizelessRAM()
  api.store.dirs.add('/')
  api.store.files.set('/api.json', enc.encode(API_CONTENT))
  const ws = new Workspace(
    {
      '/api': new Mount(api, { mode: MountMode.READ }),
    },
    { cache: {} },
  )
  const handle = await fuseMount(ws)
  const apiFile = join(handle.mountpoint, 'api', 'api.json')
  try {
    // Windows cannot query attributes without opening a handle, so
    // hydrate-on-open runs and even the pre-open stat sees the real size.
    const pre = (await stat(apiFile)).size
    const expectedPre = process.platform === 'win32' ? API_CONTENT.length : 0
    result.api_stat_preopen_ok = pre === expectedPre
    // A tool that sizes the file it opened (tail -c, a zip reader) asks
    // fstat, which sees the length the open read.
    const opened = await open(apiFile, 'r')
    try {
      result.api_fstat_open = (await opened.stat()).size
    } finally {
      await opened.close()
    }
    result.api_cat = (await readFile(apiFile, 'utf8')).trim()
    result.api_size_postread = (await stat(apiFile)).size
  } finally {
    await handle.unmount()
  }
}

/** A store with no pwrite, as S3, that keeps which kind of body each write came with. */
class StreamedRAM extends RAMVFS {
  bodies: string[] = []

  constructor() {
    super()
    Object.defineProperty(this, 'pwrite', { value: Reflect.get(BaseVFS.prototype, 'pwrite') })
  }

  override write(...args: Parameters<RAMVFS['write']>): ReturnType<RAMVFS['write']> {
    this.bodies.push(args[1] instanceof Uint8Array ? 'bytes' : 'stream')
    return super.write(...args)
  }
}

// Big-write probe: a file larger than a handle keeps in memory, written
// through the kernel with its head rewritten last, lands whole as one
// streamed write on a store with no pwrite, and so does a large overwrite
// inside it, keeping its head and tail.
async function runBigWriteProbe(
  result: Record<string, string | number | boolean | null>,
): Promise<void> {
  const store = new StreamedRAM()
  store.store.dirs.add('/')
  const ws = new Workspace({ '/store': new Mount(store, { mode: MountMode.WRITE }) })
  const handle = await fuseMount(ws)
  const path = join(handle.mountpoint, 'store', 'big.bin')
  const block = Uint8Array.from({ length: 65536 }, (_, i) => i % 256)
  const want = new Uint8Array(block.byteLength * 48)
  for (let i = 0; i < 48; i++) want.set(block, i * block.byteLength)
  want.set(new TextEncoder().encode('HEAD'), 0)
  try {
    const fh = await open(path, 'w')
    try {
      for (let i = 0; i < 48; i++) await fh.write(block, 0, block.byteLength, i * block.byteLength)
      await fh.write(want, 0, 4, 0)
    } finally {
      await fh.close()
    }
    result.big_write_body_matches = Buffer.compare(await readFile(path), want) === 0
    result.big_write_lands_as_one_stream = store.bodies.length === 1 && store.bodies[0] === 'stream'
    store.bodies.length = 0
    const reversed = block.slice().reverse()
    const again = await open(path, 'r+')
    try {
      for (let i = 8; i < 40; i++)
        await again.write(reversed, 0, reversed.byteLength, i * reversed.byteLength)
    } finally {
      await again.close()
    }
    for (let i = 8; i < 40; i++) want.set(reversed, i * reversed.byteLength)
    result.big_overwrite_body_matches = Buffer.compare(await readFile(path), want) === 0
    result.big_overwrite_lands_as_one_stream =
      store.bodies.length === 1 && store.bodies[0] === 'stream'
  } finally {
    await handle.unmount()
  }
}

// Policy probe: FUSE serves the workspace's dispatcher, so a preVfs deny
// (sealed path) and a postVfs deny (redacted content) must both surface as
// EACCES to ordinary file APIs, while unguarded reads pass.
class SealReadsPolicy implements Policy {
  preVfs(ctx: VfsContext): Action | null {
    if (!ctx.write && ctx.path.virtual.endsWith('.sealed')) {
      return { kind: 'deny', reason: 'sealed' }
    }
    return null
  }
}

class RedactReadsPolicy implements Policy {
  postVfs(ctx: VfsResultContext): Action | null {
    const data = ctx.result instanceof Uint8Array ? new TextDecoder().decode(ctx.result) : null
    if (ctx.call.name === 'read' && data !== null && data.includes('TOPSECRET')) {
      return { kind: 'deny', reason: 'redacted' }
    }
    return null
  }
}

async function runPolicyProbe(
  result: Record<string, string | number | boolean | null>,
): Promise<void> {
  const enc = new TextEncoder()
  const res = new RAMVFS()
  res.store.dirs.add('/')
  res.store.files.set('/clean.txt', enc.encode('hello\n'))
  res.store.files.set('/secret.txt', enc.encode('TOPSECRET plans\n'))
  res.store.files.set('/x.sealed', enc.encode('nope\n'))
  const ws = new Workspace(
    { '/guarded': new Mount(res, { mode: MountMode.READ, backend: MountBackend.FUSE }) },
    { policies: [new SealReadsPolicy(), new RedactReadsPolicy()] },
  )
  try {
    await ws.fuseReady()
    const mp = ws.fuseMountpoints['/guarded']
    result.policy_clean_read = (await readFile(`${mp}/clean.txt`, 'utf8')).trim()
    try {
      await readFile(`${mp}/x.sealed`)
      result.policy_sealed_eacces = false
    } catch (err) {
      result.policy_sealed_eacces = (err as { code?: string }).code === 'EACCES'
    }
    try {
      await readFile(`${mp}/secret.txt`)
      result.policy_redact_eacces = false
    } catch (err) {
      result.policy_redact_eacces = (err as { code?: string }).code === 'EACCES'
    }
  } finally {
    await ws.close()
  }
}

// Link-removal probe: FUSE used to drop a link straight into the namespace
// table, at a layer no policy or session view covers, so a preVfs deny never
// fired on one and the removal left no OpRecord. Routing the removal through
// the dispatcher is exactly what makes the two answers below differ, and unlink
// is a LINK_ENTRY_OPS member so the dispatcher answers a link path itself.
class PinLinksPolicy implements Policy {
  preVfs(ctx: VfsContext): Action | null {
    if (ctx.call.name === 'unlink' && ctx.path.virtual.endsWith('.pinned')) {
      return { kind: 'deny', reason: 'pinned' }
    }
    return null
  }
}

async function runLinkProbe(
  result: Record<string, string | number | boolean | null>,
): Promise<void> {
  const enc = new TextEncoder()
  const res = new RAMVFS()
  res.store.dirs.add('/')
  res.store.files.set('/f.txt', enc.encode('body\n'))
  const ws = new Workspace(
    { '/data': new Mount(res, { mode: MountMode.WRITE }) },
    { policies: [new PinLinksPolicy()] },
  )
  // Seeded before the mount goes live: creating a link through the mountpoint
  // would depend on libfuse's symlink argument order, which is the adapter's
  // business, not this probe's.
  await ws.shell('ln -s f.txt /data/lk.pinned')
  await ws.shell('ln -s f.txt /data/lk.plain')
  const handle = await fuseMount(ws)
  const mp = handle.mountpoint
  try {
    // A denied removal must FAIL and leave the link where it was. Keyed
    // on the refusal, not on an errno, because Windows cannot report
    // one: DeleteFile only sets FileDispositionInformation, so the deny
    // lands when the handle closes and unlink resolves on a removal that
    // never happened. The strict EACCES is therefore required only where
    // it is observable, and the surviving link is the proof everywhere.
    let raised: string | null = null
    try {
      await unlink(`${mp}/data/lk.pinned`)
    } catch (err) {
      raised = (err as { code?: string }).code === 'EACCES' ? 'eacces' : 'other'
    }
    const survives = ws.namespace.isLink('/data/lk.pinned')
    result.link_policy_unlink_refused =
      survives && (raised === 'eacces' || process.platform === 'win32')
    result.link_policy_survives = survives
    // An unguarded link still goes, and only the link: unlink(2) on a symlink
    // leaves the pointee alone.
    await unlink(`${mp}/data/lk.plain`)
    result.link_plain_unlink_ok = !ws.namespace.isLink('/data/lk.plain')
    result.link_target_survives = (await readFile(`${mp}/data/f.txt`, 'utf8')).trim()
    // A device reports the row the workspace's /dev answers.
    result.dev_null_char_device = (await stat(`${mp}/dev/null`)).isCharacterDevice()
  } finally {
    await handle.unmount()
    await ws.close()
  }
}

// Per-mount FUSE: two mounts exposed at distinct OS paths simultaneously. Reads
// go through the real kernel -> FUSE handler. Async fs APIs are required: the
// mounts' napi callbacks run on the single Node event loop, so a *sync* read
// would block the loop that has to service the callback and deadlock.
async function absent(attempt: () => Promise<unknown>): Promise<boolean> {
  try {
    await attempt()
    return false
  } catch (err) {
    return (err as { code?: string }).code === 'ENOENT'
  }
}

// A session-bound kernel mount answers as its shell does. The
// session's profile hides /data/vault and caps /data at read. Through
// the kernel the hidden directory is absent: a read under it and a
// create under it both answer ENOENT and the listing omits it; the cap
// refuses a write and leaves the file as it was. The shell entry point run as
// the same session gives every answer the same way, and the host's own
// entry point still reads the hidden file, so the hide is the session's and
// not the mount's.
async function runSessionProbe(
  result: Record<string, string | number | boolean | null>,
): Promise<void> {
  const enc = new TextEncoder()
  const dec = new TextDecoder()
  const res = new RAMVFS()
  res.store.dirs.add('/')
  res.store.dirs.add('/vault')
  res.store.files.set('/pub.txt', enc.encode('pub\n'))
  res.store.files.set('/vault/secret.txt', enc.encode('secret\n'))
  const ws = new Workspace({ '/data': new Mount(res, { mode: MountMode.WRITE }) })
  const session = ws.createSession('agent', {
    profile: SessionProfile({
      paths: { hide: ['/data/vault', '/data/hl'] },
      mounts: { '/data': 'read' },
    }),
  })
  await ws.shell('ln -s pub.txt /data/hl')
  // A link whose own name the session sees but which leads into the hide
  // is as hidden as its target.
  await ws.shell('ln -s vault/secret.txt /data/lv')
  const hidden = await ws.shell('cat /data/vault/secret.txt', { sessionId: 'agent' })
  result.session_shell_hidden_exit = hidden.exitCode
  const listing = await ws.shell('ls /data', { sessionId: 'agent' })
  result.session_shell_listing = dec.decode(listing.stdout).trim()
  const into = await ws.shell('readlink -f /data/lv; echo $?', { sessionId: 'agent' })
  result.session_shell_link_into_hide = dec.decode(into.stdout)
  const capped = await ws.shell('echo x > /data/pub.txt', { sessionId: 'agent' })
  result.session_shell_write_refused = capped.exitCode !== 0
  result.session_host_reads_hidden = dec.decode(await ws.vfs.read('/data/vault/secret.txt')).trim()
  await ws.vfsMd('/VFS.md')
  await ws.skillMd('/SKILL.md', { sessionId: 'agent' })
  const handle = await fuseMount(ws, { session })
  const data = join(handle.mountpoint, 'data')
  try {
    result.session_kernel_visible_read = (await readFile(`${data}/pub.txt`, 'utf8')).trim()
    result.session_kernel_listing = (await readdir(data)).sort().join(',')
    result.session_kernel_hidden_absent = await absent(() => readFile(`${data}/vault/secret.txt`))
    // A hidden link is absent too, not reported from the link table.
    result.session_kernel_hidden_link_absent = await absent(() => lstat(`${data}/hl`))
    result.session_kernel_link_into_hide_absent = await absent(() => lstat(`${data}/lv`))
    result.session_kernel_create_under_hidden_absent = await absent(() =>
      writeFile(`${data}/vault/new.txt`, 'x\n'),
    )
    // The cap's refusal is an errno the adapter picks; what is pinned
    // is that the write fails and the body survives.
    let refused = false
    try {
      await writeFile(`${data}/pub.txt`, 'x\n')
    } catch {
      refused = true
    }
    result.session_kernel_write_refused =
      refused && (await readFile(`${data}/pub.txt`, 'utf8')) === 'pub\n'
    const documentPath = join(handle.mountpoint, 'VFS.md')
    const expected = await ws.vfsMd(undefined, { sessionId: 'agent' })
    const document = await open(documentPath, 'r')
    try {
      const body = await document.read(Buffer.alloc(65536), 0, 65536, 0)
      result.document_kernel_profile =
        dec.decode(body.buffer.subarray(0, body.bytesRead)) === expected
      result.document_kernel_size = (await stat(documentPath)).size === body.bytesRead
      await ws.setSessionProfile('agent', SessionProfile({ paths: { hide: ['/data'] } }))
      const updated = await document.read(Buffer.alloc(65536), 0, 65536, 0)
      result.document_kernel_live_handle = !dec
        .decode(updated.buffer.subarray(0, updated.bytesRead))
        .includes('/data')
    } finally {
      await document.close()
    }
    result.document_kernel_skill = (
      await readFile(join(handle.mountpoint, 'SKILL.md'), 'utf8')
    ).startsWith('---\nname: workspace-commands\n')
    try {
      await writeFile(documentPath, 'changed')
      result.document_kernel_readonly = false
    } catch {
      result.document_kernel_readonly = true
    }
  } finally {
    await handle.unmount()
    await ws.close()
  }
}

// Capacity probe: a capped RAM mount refuses a kernel write past its cap, and
// the shell's writes count against the same store. Mirrors python's.
async function runCapacityProbe(
  result: Record<string, string | number | boolean | null>,
): Promise<void> {
  const ws = new Workspace({
    '/data': [new RAMVFS({ capacity: 10 }), MountMode.WRITE],
  })
  const handle = await fuseMount(ws)
  const data = join(handle.mountpoint, 'data')
  try {
    let code: number | undefined
    try {
      const file = await open(`${data}/big`, 'w')
      try {
        await file.write('x'.repeat(100))
        await file.sync()
      } finally {
        await file.close()
      }
    } catch (err) {
      code = (err as NodeJS.ErrnoException).errno ?? 0
    }
    result.capacity_kernel_write_refused = code !== undefined
    // libuv names no EDQUOT, so compare the number; WinFsp respells it.
    result.capacity_kernel_errno_edquot =
      code === -osConstants.errno.EDQUOT || process.platform === 'win32'
    result.capacity_kernel_size_zero = (await stat(`${data}/big`)).size === 0
    // Landed before the shell runs: WinFsp closes after its cleanup.
    const small = await open(`${data}/a`, 'w')
    try {
      await small.write('12345678')
      await small.sync()
    } finally {
      await small.close()
    }
    const shell = await ws.shell('printf 123 > /data/b')
    result.capacity_shared_with_shell = shell.exitCode === 1
  } finally {
    await handle.unmount()
  }
}

// Local-program probe: the folder sits at the mount's own path, as the local
// runtime's guide advises, so the program starts in it; its start must not
// wait on the loop that answers the folder. Mirrors python's.
async function runLocalProgramProbe(
  result: Record<string, string | number | boolean | null>,
): Promise<void> {
  const folder = mkdtempSync(join(tmpdir(), 'mirage-fuse-same-'))
  const data = new RAMVFS()
  data.store.dirs.add('/')
  data.store.files.set('/a.txt', new TextEncoder().encode('alpha\n'))
  const ws = new Workspace(
    { [folder]: [data, MountMode.EXEC] },
    { machines: [new LocalRuntime({ captures: ['@external'] })] },
  )
  try {
    await ws.addFuseMount(folder, folder)
    const ran = await ws.shell(`cd ${folder} && nice ls`)
    result.local_program_in_folder = new TextDecoder().decode(ran.stdout).trim()
  } finally {
    await ws.close()
  }
}

// Outside-unmount probe: an outside unmount leaves nothing to release, so
// removing the mount must succeed with no unmount helper on PATH, and a new
// mount at the same path must serve again.
async function runExternalUnmountProbe(
  result: Record<string, string | number | boolean | null>,
): Promise<void> {
  const data = new RAMVFS()
  data.store.dirs.add('/')
  data.store.files.set('/a.txt', new TextEncoder().encode('alpha\n'))
  const mountpoint = mkdtempSync(join(tmpdir(), 'mirage-fuse-ext-'))
  const ws = new Workspace({ '/x': data })
  try {
    await ws.addFuseMount('/x', mountpoint)
    if (process.platform === 'darwin') {
      await promisify(execFile)('diskutil', ['unmount', mountpoint])
    } else {
      await promisify(execFile)(resolveFusermountBinary() ?? 'fusermount', ['-u', mountpoint])
    }
    const path = process.env.PATH
    process.env.PATH = ''
    let released = false
    try {
      await ws.removeFuseMount('/x')
      released = !('/x' in ws.fuseMountpoints)
    } catch (err) {
      result.external_unmount_error = String(err)
    } finally {
      process.env.PATH = path
    }
    let remounted = false
    if (released) {
      await ws.addFuseMount('/x', mountpoint)
      remounted = (await readFile(`${mountpoint}/a.txt`, 'utf8')) === 'alpha\n'
    }
    result.external_unmount_remounts = released && remounted
  } finally {
    await ws.close()
  }
}

async function main(): Promise<void> {
  const result: Record<string, string | number | boolean | null> = {}
  const enc = new TextEncoder()
  const data = new RAMVFS()
  data.store.dirs.add('/')
  data.store.files.set('/a.txt', enc.encode('alpha\n'))
  data.store.files.set('/s.txt', enc.encode('.'.repeat(20)))
  const logs = new RAMVFS()
  logs.store.dirs.add('/')
  logs.store.files.set('/b.txt', enc.encode('beta\n'))

  // Non-existent pinned path: the mount must create it (mirrors the CLI flow).
  const pinned = join(tmpdir(), `mirage-fuse-data-${String(process.pid)}`)
  rmSync(pinned, { recursive: true, force: true })
  // Mount through the public per-mount Mount spec (what examples/users write):
  // /data pins its mountpoint and overrides the workspace default to WRITE;
  // /logs gets a generated mountpoint and inherits the default READ.
  const ws = new Workspace({
    '/data': new Mount(data, {
      mode: MountMode.WRITE,
      backend: MountBackend.FUSE,
      mountpoint: pinned,
    }),
    '/logs': new Mount(logs, { backend: MountBackend.FUSE }),
  })
  try {
    await ws.fuseReady()
    const dataMp = ws.fuseMountpoints['/data']
    const logsMp = ws.fuseMountpoints['/logs']

    result.data_cat_a = (await readFile(`${dataMp}/a.txt`, 'utf8')).trim()
    result.logs_cat_b = (await readFile(`${logsMp}/b.txt`, 'utf8')).trim()
    result.logs_size_b = (await stat(`${logsMp}/b.txt`)).size
    // A shorter overwrite must truncate. Under libfuse 3 the kernel hands
    // O_TRUNC to open instead of sending a truncate first, and a mount
    // that ignored the flag kept the old tail (#1032).
    await writeFile(`${dataMp}/t.txt`, 'AAAAAAAAAAAAAAAAAAAA\n')
    await writeFile(`${dataMp}/t.txt`, 'BB\n')
    result.overwrite_short_size = (await stat(`${dataMp}/t.txt`)).size
    result.overwrite_short_body = (await readFile(`${dataMp}/t.txt`, 'utf8')).trim()
    // Sparse writes on one handle stay separate runs until close, arriving
    // here from the highest offset down; they land in arrival order, so the
    // last write over offset 4 wins.
    const sparse = await open(`${dataMp}/s.txt`, 'r+')
    try {
      for (let i = 9; i >= 0; i--)
        await sparse.write(enc.encode(String.fromCharCode(97 + i)), 0, 1, 2 * i)
      await sparse.write(enc.encode('Z'), 0, 1, 4)
    } finally {
      await sparse.close()
    }
    result.sparse_writes_body = await readFile(`${dataMp}/s.txt`, 'utf8')
    // A read through the descriptor that wrote sees the write before it is
    // flushed, as on any filesystem.
    const own = await open(`${dataMp}/w.txt`, 'w+')
    try {
      await own.write(enc.encode('written'), 0, 7, 0)
      const back = Buffer.alloc(64)
      const { bytesRead } = await own.read(back, 0, 64, 0)
      result.kernel_reads_its_own_writes = back.subarray(0, bytesRead).toString('utf8')
    } finally {
      await own.close()
    }
    // A chmod through the mount is stored, and an open handle reports it.
    await chmod(`${dataMp}/a.txt`, 0o600)
    result.kernel_chmod_kept = ((await stat(`${dataMp}/a.txt`)).mode & 0o7777) === 0o600
    const held = await open(`${dataMp}/a.txt`, 'r')
    try {
      await held.read(Buffer.alloc(64), 0, 64, 0)
      result.kernel_fstat_keeps_mode = ((await held.stat()).mode & 0o7777) === 0o600
    } finally {
      await held.close()
    }
    // A create and a mkdir keep the mode they ask for, and utime, touch and
    // cp -p keep the times they set.
    await (await open(`${dataMp}/secret`, 'w', 0o600)).close()
    await mkdir(`${dataMp}/private`, { mode: 0o700 })
    result.kernel_create_keeps_mode =
      ((await stat(`${dataMp}/secret`)).mode & 0o7777) === 0o600 &&
      ((await stat(`${dataMp}/private`)).mode & 0o7777) === 0o700
    await utimes(`${dataMp}/a.txt`, 981173106, 981173107)
    const timed = await stat(`${dataMp}/a.txt`)
    result.kernel_utime_kept =
      Math.floor(timed.atimeMs / 1000) === 981173106 &&
      Math.floor(timed.mtimeMs / 1000) === 981173107
    await promisify(execFile)('cp', ['-p', `${dataMp}/a.txt`, `${dataMp}/kept.txt`])
    result.kernel_cp_p_keeps_mtime =
      Math.floor((await stat(`${dataMp}/kept.txt`)).mtimeMs / 1000) === 981173107
    await promisify(execFile)('touch', [`${dataMp}/kept.txt`])
    result.kernel_touch_is_now =
      Math.abs((await stat(`${dataMp}/kept.txt`)).mtimeMs - Date.now()) < 600_000
    result.data_pinned = dataMp === pinned
    result.distinct_mounts = dataMp !== logsMp

    const [, , dataMode] = await ws.resolve('/data')
    const [, , logsMode] = await ws.resolve('/logs')
    result.data_mode_is_write = dataMode === MountMode.WRITE
    result.logs_mode_is_read = logsMode === MountMode.READ

    let singular = false
    try {
      void ws.fuseMountpoint
    } catch {
      singular = true
    }
    result.singular_raises_multi = singular

    let collision = false
    try {
      await ws.addFuseMount('/collide', pinned)
    } catch {
      collision = true
    }
    result.collision_rejected = collision
  } finally {
    await ws.close()
  }
  await runSizelessProbe(result)
  await runBigWriteProbe(result)
  await runPolicyProbe(result)
  await runLinkProbe(result)
  await runSessionProbe(result)
  await runCapacityProbe(result)
  await runLocalProgramProbe(result)
  await runExternalUnmountProbe(result)
  process.stdout.write(JSON.stringify(result) + '\n')
}

main().catch((err: unknown) => {
  process.stderr.write(String(err) + '\n')
  process.exit(1)
})
