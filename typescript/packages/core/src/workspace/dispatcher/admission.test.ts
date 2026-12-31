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

import { deny, ask, type Rules, ruled, tree } from '../../../tests/fixtures/dispatched_ops.ts'
import { describe, expect, it, vi } from 'vitest'
import { materialize } from '../../io/types.ts'
import { setCurrentSession } from '../../context/session_context.ts'
import { Mount } from '../mount/spec.ts'
import { POLICY_WRITE_OPS } from './constants.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import type { VFS } from '../../vfs/base.ts'
import { exdev } from '../../errors/fs.ts'
import type { Policy } from '../../policy/base.ts'
import { type AskHandler, Outcome, Scope } from '../../policy/index.ts'
import type { VfsContext, VfsResultContext } from '../../policy/types.ts'
import type { FileStat } from '../../types.ts'
import { MountMode, PathSpec } from '../../types.ts'
import { Workspace } from '../workspace/workspace.ts'
import { SessionProfile } from '../../policy/profile.ts'
import { StandInRAM } from '../../../tests/workspace/fixtures/dispatched.ts'

const ENC = new TextEncoder()

const DEC = new TextDecoder()

describe('dispatch rename across mounts', () => {
  it.each([
    ['/nope/y.txt', 'ENOENT'],
    ['/b/f/y.txt', 'ENOTDIR'],
    ['/x/y.txt', 'EXDEV'],
  ])(
    'resolves the parent of %s first: %s',
    async (dst, code) => {
      // Mirrors Python's test_dispatch_rename_across_mounts_resolves_the_parent_first.
      // rename(2) resolves the destination's directory before it compares
      // filesystems: a missing one is ENOENT and one through a file ENOTDIR;
      // /x, which the namespace holds above the /x/m mount, is there, so the
      // answer is EXDEV.
      const ws = new Workspace(
        { '/a': new RAMVFS(), '/b': new RAMVFS(), '/x/m': new RAMVFS() },
        { mode: MountMode.EXEC },
      )
      try {
        await ws.shell('echo moved-bytes > /a/x.txt; echo f > /b/f')
        await expect(
          ws.dispatch('rename', '/a/x.txt', [PathSpec.fromStrPath(dst)]),
        ).rejects.toMatchObject({ code })
        expect(DEC.decode((await ws.shell('cat /a/x.txt')).stdout)).toBe('moved-bytes\n')
      } finally {
        await ws.close()
      }
    },
    30_000,
  )

  it.each(['/a/x.txt', '/a/missing.txt'])(
    'answers EXDEV and moves nothing: %s',
    async (src) => {
      // Mirrors Python's test_dispatch_rename_across_mounts_is_exdev. A mount
      // is a filesystem boundary, so rename(2) answers EXDEV across two before
      // it looks the source up, and nothing moves: the source's backend never
      // takes '/b/y.txt' for one of its own keys.
      const ws = new Workspace({ '/a': new RAMVFS(), '/b': new RAMVFS() }, { mode: MountMode.EXEC })
      try {
        await ws.shell('echo moved-bytes > /a/x.txt')
        await expect(
          ws.dispatch('rename', src, [PathSpec.fromStrPath('/b/y.txt')]),
        ).rejects.toMatchObject({ code: 'EXDEV' })
        expect(DEC.decode((await ws.shell('cat /a/x.txt')).stdout)).toBe('moved-bytes\n')
        expect((await ws.shell('cat /a/b/y.txt')).exitCode).not.toBe(0)
        expect((await ws.shell('cat /b/y.txt')).exitCode).not.toBe(0)
      } finally {
        await ws.close()
      }
    },
    30_000,
  )
})

describe('the turf mode gates the node table', () => {
  it('a read grant refuses link writes like file writes', async () => {
    // The mode gate on the table ops. A read grant refused a file's
    // unlink with EROFS while the same session deleted, created and
    // renamed its sibling link: the table verbs ran no mode check at
    // all, so `mounts: {"/extra": "read"}` protected everything on the
    // mount except its names.
    const ws = new Workspace({ '/extra': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      await ws.shell('echo b > /extra/plain.txt')
      await ws.shell('ln -s plain.txt /extra/lk')
      const sess = ws.createSession('agent', { mounts: { '/extra/': 'read' } })
      await setCurrentSession(sess, async () => {
        await expect(ws.dispatch('unlink', '/extra/lk')).rejects.toMatchObject({
          code: 'EROFS',
        })
        await expect(
          ws.dispatch('symlink', '/extra/lk2', [], { target: 'plain.txt' }),
        ).rejects.toMatchObject({ code: 'EROFS' })
        await expect(
          ws.dispatch('rename', '/extra/lk', [PathSpec.fromStrPath('/extra/mv')]),
        ).rejects.toMatchObject({ code: 'EROFS' })
      })
      expect(DEC.decode((await ws.shell('readlink /extra/lk')).stdout)).toBe('plain.txt\n')
      expect((await ws.shell('readlink /extra/lk2')).exitCode).toBe(1)
    } finally {
      await ws.close()
    }
  })

  // mkdir looks its name up first (a read-only mkdir answers what its name holds).
  it.each([...POLICY_WRITE_OPS].filter((op) => op !== 'mkdir'))(
    '%s refuses before backend support and I/O',
    async (op) => {
      const ws = new Workspace({ '/ro': [new RAMVFS(), MountMode.READ] })
      try {
        const mount = ws.namespace.mountFor('/ro/file')
        const ready = vi.spyOn(mount, 'ensureReady').mockRejectedValue(new Error('backend reached'))
        // A copy reads its path and writes its destination.
        const dst = op.includes('copy') ? [PathSpec.fromStrPath('/ro/copy')] : undefined
        await expect(ws.dispatch(op, '/ro/file', dst)).rejects.toMatchObject({ code: 'EROFS' })
        expect(ready).not.toHaveBeenCalled()
        expect(ws.namespace.isLink('/ro/file')).toBe(false)
      } finally {
        await ws.close()
      }
    },
  )

  it("an op's issuer reaches postVfs as it reaches preVfs", async () => {
    // A policy tells its own reads apart by the issuer on both sides of
    // the call; without task isolation nothing else does.
    const issuer = Symbol('policy read')
    const seen: (symbol | undefined)[] = []
    const marks: Policy = {
      preVfs: (ctx: VfsContext) => {
        seen.push(ctx.issuer)
        return null
      },
      postVfs: (ctx: VfsResultContext) => {
        seen.push(ctx.issuer)
        return null
      },
    }
    const ram = new RAMVFS()
    ram.store.files.set('/f', new TextEncoder().encode('x'))
    const ws = new Workspace({ '/data': ram }, { policies: [marks] })
    try {
      await ws.dispatch('read', '/data/f', [], { issuer })
      expect(seen).toEqual([issuer, issuer])
    } finally {
      await ws.close()
    }
  })

  it('a rename destination is judged on its own turf', async () => {
    // The endpoints need not share a turf, and each is scored against
    // its own prefix: a grant writing /rw but only reading /ro refuses,
    // blaming the destination, the way the backend gate checks both ends
    // of a rename. The grant is what binds, so both mounts are writable
    // and the session is the only thing narrowing either.
    const ws = new Workspace(
      { '/rw': new RAMVFS(), '/ro': new RAMVFS() },
      { mode: MountMode.WRITE },
    )
    try {
      await ws.shell('ln -s t /rw/lk')
      const sess = ws.createSession('agent', {
        mounts: { '/rw/': 'write', '/ro/': 'read' },
      })
      await setCurrentSession(sess, async () => {
        await expect(
          ws.dispatch('rename', '/rw/lk', [PathSpec.fromStrPath('/ro/lk')]),
        ).rejects.toMatchObject({ code: 'EROFS', virtualPath: '/ro/lk' })
      })
      expect(ws.namespace.isLink('/rw/lk')).toBe(true)
    } finally {
      await ws.close()
    }
  })
})

describe('shell mutations share read-only admission', () => {
  it.each([
    ['echo x >> /ro/file', 'bash: line 1: /ro/file: Read-only file system\n'],
    ['exec >> /ro/file', 'bash: line 1: /ro/file: Read-only file system\n'],
    [
      'ln -s file /ro/link',
      "ln: failed to create symbolic link '/ro/link': Read-only file system\n",
    ],
    ['chmod 600 /ro/file', "chmod: changing permissions of '/ro/file': Read-only file system\n"],
    ['find /ro/file -delete', "find: cannot delete '/ro/file': Read-only file system\n"],
    ['rm /ro/file', "rm: cannot remove '/ro/file': Read-only file system\n"],
    ['mv /ro/file /ro/moved', "mv: cannot move '/ro/file' to '/ro/moved': Read-only file system\n"],
    ['touch /ro/file', "touch: cannot touch '/ro/file': Read-only file system\n"],
    [
      'truncate -s 0 /ro/file',
      "truncate: cannot open '/ro/file' for writing: Read-only file system\n",
    ],
  ])('%s', async (command, diagnostic) => {
    const ws = new Workspace({ '/ro': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      await ws.dispatch('write', '/ro/file', [ENC.encode('original')])
      ws.namespace.mountFor('/ro/file').mode = MountMode.READ
      const read = vi.spyOn(ws.mount('/ro'), 'callKeyed')
      const result = await ws.shell(command)
      expect(result.exitCode).toBe(1)
      expect(DEC.decode(await materialize(result.stderr))).toBe(diagnostic)
      expect(read.mock.calls.some(([op]) => op === 'read' || op === 'read_bytes')).toBe(false)
      expect(ws.namespace.isLink('/ro/link')).toBe(false)
      expect(DEC.decode((await ws.dispatch('read', '/ro/file')) as Uint8Array)).toBe('original')
    } finally {
      await ws.close()
    }
  })
})

describe('a write reads the mode again as it starts', () => {
  it('refuses a write whose mount turned read-only while it waited', async () => {
    // Admission judged the mount writable before the write waited for the
    // mount; made read-only meanwhile, the mount refuses the write as the
    // backend call starts.
    const ram = new RAMVFS()
    const ws = new Workspace({ '/rw': ram }, { mode: MountMode.WRITE })
    try {
      const mount = ws.namespace.mountFor('/rw/file')
      const ready = mount.ensureReady.bind(mount)
      vi.spyOn(mount, 'ensureReady').mockImplementation(async () => {
        ws.setMountMode('/rw', MountMode.READ)
        await ready()
      })
      await expect(ws.dispatch('write', '/rw/file', [ENC.encode('x')])).rejects.toMatchObject({
        code: 'EROFS',
      })
      expect(await ram.exists(PathSpec.fromStrPath('/file'))).toBe(false)
    } finally {
      await ws.close()
    }
  })
})

const RENAME = `python3 -c "import os; os.rename('/r/box', '/r/new')"`

/** A RAM mount that notes the folders it lists, and can hold a rename
 * until it is told to make it. */
class WatchedRAM extends RAMVFS {
  readonly listed: string[] = []
  renaming: () => void = () => undefined
  go: Promise<void> = Promise.resolve()

  override readdir(path: PathSpec): Promise<FileStat[]> {
    this.listed.push(path.virtual)
    return super.readdir(path)
  }

  override async rename(src: PathSpec, dst: PathSpec): Promise<void> {
    this.renaming()
    await this.go
    await super.rename(src, dst)
  }
}

describe("a folder's rename is judged on what the folder holds", () => {
  // A rule names the file, a rename the folder over it: the file must
  // neither leave the name the rule holds at nor land on it.
  it.each<[string, Rules]>([
    [RENAME, { '*': deny('/r/box/key') }],
    [RENAME, { '*': ask('/r/box/key') }],
    [RENAME, { '*': deny('/r/box/*') }],
    [RENAME, { '*': deny('/r/box/in') }],
    [RENAME, { '*': deny('/r/box/in/deep') }],
    [RENAME, { '*': deny('/r/box/link') }],
    [RENAME, { '*': deny('/r/new/key') }],
    [RENAME, { '*': deny('/r/new/in/deep') }],
    [RENAME, { python3: deny('*key'), '*': deny('/r/box/key') }],
    ['mv /r/box /r/new', { '*': deny('/r/new/key') }],
    ['mv /r/box /r/empty', { '*': deny('/r/empty/box/key') }],
    ['mv -T /r/box /r/empty', { '*': deny('/r/empty/key') }],
    ['mv -b -T /r/empty /r/full', { '*': deny('/r/full/key') }],
    ['mv -b -T /r/box /r/full', { '*': deny('/r/full/in/deep') }],
    ['mv --exchange -T /r/empty /r/full', { '*': deny('/r/full/key') }],
    ['mv --exchange -T /r/box /r/full', { '*': deny('/r/full/in') }],
    // Covered at both ends, and not where the swap parks one of them.
    ['mv --exchange -T /r/box /r/full', { '*': deny('/r/???/key', '/r/????/key') }],
  ])('takes no name past a rule: %s under %j', async (line, commands) => {
    const ws = await ruled(commands)
    try {
      const before = await tree(ws)
      const moved = await ws.shell(line, { sessionId: 's' })
      expect(moved.exitCode).toBe(1)
      expect(DEC.decode(moved.stderr)).toContain('Permission denied')
      expect(moved.decision?.reason).toBe('kept')
      expect(await tree(ws)).toBe(before)
    } finally {
      await ws.close()
    }
  })

  it.each<[Rules]>([
    [{ '*': deny('*key') }],
    [{ '*': deny('/r/*key') }],
    [{ '*': deny('/r/*/key') }],
    [{ '*': deny('/r/box2/key', '/r/box/absent', '/r/new/absent') }],
    [{ '*': deny('/r/box/key'), python3: 'allow' }],
    [{ '*': deny('/r/box/key', '/r/new/key') }],
  ])('goes where its rules hold at both ends: %j', async (commands) => {
    const ws = await ruled(commands)
    try {
      const moved = await ws.shell(RENAME, { sessionId: 's' })
      expect([moved.exitCode, DEC.decode(moved.stderr)]).toEqual([0, ''])
      const found = await ws.shell('cat /r/new/key /r/new/link/deep')
      expect(DEC.decode(found.stdout)).toBe('k\nd\n')
    } finally {
      await ws.close()
    }
  })

  it('says nothing of a hidden entry a rule covers', async () => {
    // Hidden at both names, so no refusal may say it is there.
    const ws = await ruled({ '*': deny('/r/box/key') }, new RAMVFS(), ['*key'])
    try {
      const moved = await ws.shell(RENAME, { sessionId: 's' })
      expect([moved.exitCode, DEC.decode(moved.stderr)]).toEqual([0, ''])
      const left = await ws.shell('ls /r/new', { sessionId: 's' })
      expect(DEC.decode(left.stdout)).toBe('in\nlink\n')
    } finally {
      await ws.close()
    }
  })

  it.each<[string, string]>([
    [RENAME, '/r/new/key'],
    [RENAME, '/r/new/*y'],
    [RENAME, '/r/new/in/deep'],
    [RENAME, '/r/new/link'],
    ['mv /r/box /r/new', '/r/new/key'],
    ['mv -T /r/box /r/empty', '/r/empty/in'],
  ])('puts no name where it is hidden: %s with %s hidden', async (line, hide) => {
    // A write or a copy to that name is refused, and so is a move.
    const ws = await ruled({}, new RAMVFS(), [hide])
    try {
      const before = await tree(ws)
      const moved = await ws.shell(line, { sessionId: 's' })
      expect(moved.exitCode).toBe(1)
      expect(DEC.decode(moved.stderr)).toContain('Permission denied')
      expect(await tree(ws)).toBe(before)
    } finally {
      await ws.close()
    }
  })

  it('counts what its line has not landed yet', async () => {
    const ws = await ruled({ '*': deny('/r/new/key') }, new RAMVFS(), [], 'staged')
    try {
      const moved = await ws.shell(
        'mkdir /r/b2; echo mine > /r/b2/key; mv /r/b2 /r/new; ls /r/b2',
        { sessionId: 's' },
      )
      expect(DEC.decode(moved.stdout)).toBe('key\n')
      expect(DEC.decode(moved.stderr)).toBe(
        "mv: cannot move '/r/b2' to '/r/new': Permission denied\n",
      )
    } finally {
      await ws.close()
    }
  })

  it.each<[Rules, string, string[]]>([
    [{}, '/r/elsewhere', []],
    [{ '*': deny('/r/elsewhere/key', '*.pem', '/r/*.pem') }, '*.pem', []],
    [{ '*': deny('/r/**/keys/*', '/r/*/absent') }, '*.pem', []],
    [{ '*': deny('/r/new/absent') }, '/r/new/none', ['/r/box']],
    [{ '*': deny('/r/new/in/absent') }, '*.pem', ['/r/box', '/r/box/in']],
    [{}, '/r/new/in/absent', ['/r/box', '/r/box/in']],
  ])('lists only what a rule could tell apart: %j, %s hidden', async (commands, hide, listed) => {
    const vfs = new WatchedRAM()
    const ws = await ruled(commands, vfs, [hide])
    try {
      vfs.listed.length = 0
      const moved = await ws.shell(RENAME, { sessionId: 's' })
      expect([moved.exitCode, DEC.decode(moved.stderr)]).toEqual([0, ''])
      expect(vfs.listed).toEqual(listed)
    } finally {
      await ws.close()
    }
  })

  it('is judged on what the folder holds now', async () => {
    // A file put there since the session last listed the folder would move
    // with it, so the backend is asked again.
    const vfs = new RAMVFS()
    const ws = await ruled({ '*': deny('/r/box/late') }, new Mount(vfs, { index: { ttl: 600 } }))
    try {
      const seen = await ws.shell('ls /r/box', { sessionId: 's' })
      expect(DEC.decode(seen.stdout)).toBe('in\nkey\nlink\n')
      vfs.store.files.set('/box/late', ENC.encode('late\n'))
      const moved = await ws.shell(RENAME, { sessionId: 's' })
      expect(moved.exitCode).toBe(1)
      expect(DEC.decode(vfs.store.files.get('/box/late'))).toBe('late\n')
    } finally {
      await ws.close()
    }
  })

  it('goes for a file whose new name a rule reaches below', async () => {
    // A folder of that name could hold what the rule closes, a file cannot.
    const ws = await ruled({ '*': deny('/r/new/absent') })
    try {
      const moved = await ws.shell('mv /r/box/key /r/new', { sessionId: 's' })
      expect([moved.exitCode, DEC.decode(moved.stderr)]).toEqual([0, ''])
      expect(DEC.decode((await ws.shell('cat /r/new')).stdout)).toBe('k\n')
    } finally {
      await ws.close()
    }
  })

  it('waits for the rename ahead before it is judged', async () => {
    // The first move is still landing `key` in /r/empty when the second asks
    // for /r/empty: judged before its turn, it would find the folder empty.
    const vfs = new WatchedRAM()
    const ws = await ruled({ '*': deny('/r/new/key') }, vfs)
    ws.createSession('t', { profile: 's' })
    try {
      let go = (): void => undefined
      vfs.go = new Promise((resolve) => (go = resolve))
      const renaming = new Promise<void>((resolve) => (vfs.renaming = resolve))
      const first = ws.shell('mv -T /r/box /r/empty', { sessionId: 's' })
      await renaming
      const second = ws.shell('mv /r/empty /r/new', { sessionId: 't' })
      for (let turn = 0; turn < 50; turn++) await new Promise((next) => setTimeout(next, 0))
      go()
      expect((await first).exitCode).toBe(0)
      expect((await second).exitCode).toBe(1)
      expect(DEC.decode((await ws.shell('cat /r/empty/key')).stdout)).toBe('k\n')
    } finally {
      await ws.close()
    }
  })
})

class NativeCopyRAM extends RAMVFS {
  nativeCopies = 0

  override async copy(src: PathSpec, dst: PathSpec): Promise<void> {
    this.nativeCopies += 1
    await super.copy(src, dst)
  }

  override copyFrom(_source: VFS, _src: PathSpec, dst: PathSpec): Promise<void> {
    this.nativeCopies += 1
    return Promise.reject(exdev(dst))
  }
}

it.each([false, true])(
  'checks source post-read policy before native copy (cross-mount: %s)',
  async (crossMount) => {
    let sealed = true
    const policy: Policy = {
      postVfs(ctx) {
        return sealed && ctx.call.name === 'read' && ctx.path.virtual === '/data/secret'
          ? { kind: 'deny', reason: 'sensitive source' }
          : null
      },
    }
    const source = new NativeCopyRAM()
    const other = new NativeCopyRAM()
    const ws = new Workspace(
      { '/data/': source, '/other/': other },
      {
        mode: MountMode.WRITE,
        policies: [policy],
      },
    )
    const destination = crossMount ? '/other/copied' : '/data/copied'
    try {
      await ws.vfs.write('/data/secret', ENC.encode('secret'))
      const refused = await ws.shell(`cp /data/secret ${destination}`)
      expect(refused.exitCode).toBe(1)
      expect(DEC.decode(refused.stderr)).toContain('Permission denied')
      await expect(ws.vfs.stat(destination)).rejects.toMatchObject({ code: 'ENOENT' })
      expect(source.nativeCopies + other.nativeCopies).toBe(0)
      sealed = false
      const restored = await ws.shell(`cp /data/secret ${destination}`)
      expect(restored.exitCode).toBe(0)
      expect(await ws.vfs.read(destination)).toEqual(ENC.encode('secret'))
      // A postVfs hook judges the bytes, so they move through a read and a
      // write: the bytes it judged are the bytes that landed.
      expect(source.nativeCopies + other.nativeCopies).toBe(0)
    } finally {
      await ws.close()
    }
  },
)

class CountedRemoval extends RAMVFS {
  removals = 0
  unlinks = 0

  override rmR(path: PathSpec): Promise<void> {
    this.removals += 1
    return super.rmR(path)
  }

  override unlink(path: PathSpec): Promise<void> {
    this.unlinks += 1
    return super.unlink(path)
  }
}

it.each([
  ['/other/sealed', 1],
  ['/d/t/a/f', 0],
])("declines a line's tree removal only for a rule below it (%s)", async (sealed, removals) => {
  // The line's gate answers for the profile's rules, scoped to the paths a
  // walk reaches: a rule over another mount declines nothing.
  const vfs = new CountedRemoval()
  const ws = new Workspace({ '/d': vfs, '/other': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    ws.createSession('agent', {
      profile: SessionProfile({
        commands: { '*': { decision: 'deny', reason: 'sealed', paths: [sealed] } },
      }),
    })
    await ws.shell('mkdir -p /d/t/a && echo hi > /d/t/a/f')
    await ws.shell('rm -r /d/t', { sessionId: 'agent' })
    expect(vfs.removals).toBe(removals)
  } finally {
    await ws.close()
  }
})

it('keeps the one-call tree removal under an approved ask', async () => {
  // The nod the gate took for the line answers for every entry below it, so
  // no entry is left to judge and the backend removes the tree in one call;
  // the nod is spent, so the next line asks again.
  const asked: string[] = []
  const allowsOnce: AskHandler = (record) => {
    asked.push(record.id)
    return Promise.resolve({ ...record, outcome: Outcome.ALLOW, scope: Scope.ONCE })
  }
  const vfs = new CountedRemoval()
  const ws = new Workspace({ '/d': vfs }, { mode: MountMode.WRITE, onAsk: allowsOnce })
  try {
    ws.createSession('agent', {
      profile: SessionProfile({
        commands: { rm: { decision: 'ask', reason: 'confirm', paths: ['/d/t/*'] } },
      }),
    })
    for (const run of [1, 2]) {
      await ws.shell('mkdir -p /d/t/a /d/t/b && echo 1 > /d/t/a/f && echo 2 > /d/t/b/g')
      const io = await ws.shell('rm -rf /d/t', { sessionId: 'agent' })
      expect(io.exitCode).toBe(0)
      expect(asked).toHaveLength(run)
      expect([vfs.removals, vfs.unlinks]).toEqual([run, 0])
      const listed = await ws.shell('ls /d')
      expect(DEC.decode(await materialize(listed.stdout))).toBe('')
    }
  } finally {
    await ws.close()
  }
})

it('has a preVfs policy judge a shortcut without a whole read', async () => {
  // preVfs judges the shortcut as the read it stands in for; only a postVfs
  // policy, which judges bytes a count or a checksum does not carry, sends it
  // to a whole read.
  const vfs = new StandInRAM()
  vfs.store.dirs.add('/')
  vfs.store.files.set('/cold', ENC.encode('a\n'))
  const seen: string[] = []
  const policy: Policy = {
    preVfs(ctx) {
      seen.push(ctx.call.name)
      return null
    },
  }
  const ws = new Workspace({ '/m': vfs }, { policies: [policy] })
  try {
    const [answer] = await ws.vfs.dispatch('first_lines', '/m/cold', [1])
    expect(answer).toEqual(ENC.encode('stand-in\n'))
    expect(vfs.asked).toEqual(['first_lines'])
    expect(seen).toContain('read')
    expect(seen).not.toContain('first_lines')
  } finally {
    await ws.close()
  }
})

it('has a policy refusing reads refuse their shortcuts', async () => {
  const vfs = new StandInRAM()
  vfs.store.dirs.add('/')
  vfs.store.files.set('/cold', ENC.encode('a\n'))
  const policy: Policy = {
    preVfs: (ctx) => (ctx.call.name === 'read' ? { kind: 'deny', reason: 'no reads' } : null),
  }
  const ws = new Workspace({ '/m': vfs }, { policies: [policy] })
  try {
    for (const [name, args] of [
      ['first_lines', [1]],
      ['line_count', []],
    ] as [string, unknown[]][]) {
      await expect(ws.vfs.dispatch(name, '/m/cold', args)).rejects.toMatchObject({ code: 'EACCES' })
    }
    expect(vfs.asked).toEqual([])
  } finally {
    await ws.close()
  }
})

it.each([false, true])('admits a copy as a read of its source (refused: %s)', async (refused) => {
  // A preVfs hook needs no bytes: the source is judged as a read and the
  // backend's own copy runs, so a document stays a document.
  const vfs = new NativeCopyRAM()
  const policy: Policy = {
    preVfs: (ctx) =>
      refused && ctx.call.name === 'read' ? { kind: 'deny', reason: 'no reads' } : null,
  }
  const ws = new Workspace(
    { '/data/': vfs },
    {
      mode: MountMode.WRITE,
      policies: [policy],
    },
  )
  try {
    await ws.vfs.write('/data/a', ENC.encode('a'))
    const ran = await ws.shell('cp /data/a /data/b')
    expect(ran.exitCode).toBe(refused ? 1 : 0)
    expect(vfs.nativeCopies).toBe(refused ? 0 : 1)
  } finally {
    await ws.close()
  }
})
