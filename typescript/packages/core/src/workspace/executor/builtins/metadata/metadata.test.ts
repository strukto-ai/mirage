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

import { describe, expect, it } from 'vitest'
import { CommandTimeoutError } from '../../../../errors/types.ts'
import { SessionProfile } from '../../../../policy/profile.ts'
import type { SetAttrFields } from '../../../../types.ts'
import { FileStat, FileType, MountMode, PathSpec } from '../../../../types.ts'
import { norm } from '../../../../utils/path.ts'
import { VFS } from '../../../../vfs/base.ts'
import { RAMVFS } from '../../../../vfs/ram/ram.ts'
import { Workspace } from '../../../workspace/workspace.ts'
import { parseGroup, parseOwner, parseTouchStamp, walkOwned } from './metadata.ts'
import { FaultRAM } from '../../../../test-utils.ts'

describe('parseOwner', () => {
  it('parses owner and group forms against the user database', () => {
    const root = { profile: null }
    expect(parseOwner('1000:nogroup', root)).toEqual([1000, 65534])
    expect(parseOwner('nobody', root)).toEqual([65534, null])
    expect(parseOwner(':root', root)).toEqual([null, 0])
    expect(parseOwner('500:501', root)).toEqual([500, 501])
    expect(parseOwner('nobody:', root)).toEqual([65534, 65534])
    expect(parseOwner('agent', { profile: 'agent' })).toEqual([1000, null])
    expect(() => parseOwner('alice', root)).toThrow("chown: invalid user: 'alice'")
    expect(() => parseOwner('alice:root', root)).toThrow("chown: invalid user: 'alice:root'")
    expect(() => parseOwner('root:staff', root)).toThrow("chown: invalid group: 'root:staff'")
    expect(() => parseOwner('4242:', root)).toThrow("chown: invalid spec: '4242:'")
    expect(() => parseOwner('0:', root)).toThrow("chown: invalid spec: '0:'")
    expect(() => parseOwner('++5', root)).toThrow("chown: invalid user: '++5'")
    expect(() => parseOwner('4294967295', root)).toThrow("chown: invalid user: '4294967295'")
    expect(() => parseOwner(':4294967295', root)).toThrow("chown: invalid group: ':4294967295'")
    expect(parseOwner('+1000:+20', root)).toEqual([1000, 20])
  })

  it('reads a plus as a number over a name the database holds', () => {
    const plus = { profile: '+42' }
    expect(parseOwner('+42', plus)).toEqual([42, null])
    expect(parseOwner(':+42', plus)).toEqual([null, 42])
    expect(parseGroup('+42', plus)).toBe(42)
    expect(() => parseOwner('+42:', plus)).toThrow("chown: invalid spec: '+42:'")
  })
})

describe('parseTouchStamp', () => {
  it('parses POSIX stamps', () => {
    expect(parseTouchStamp('202601021530', null)).toBe('2026-01-02T15:30:00+00:00')
    expect(parseTouchStamp('202601021530.45', null)).toBe('2026-01-02T15:30:45+00:00')
  })

  it('resolves two-digit years by century split', () => {
    expect(parseTouchStamp('2601021530', null)?.startsWith('2026-')).toBe(true)
    expect(parseTouchStamp('9901021530', null)?.startsWith('1999-')).toBe(true)
  })

  it('parses date strings and passes through null', () => {
    expect(parseTouchStamp(null, '2026-01-02')).toBe('2026-01-02T00:00:00+00:00')
    expect(parseTouchStamp(null, null)).toBeNull()
  })

  it('keeps a fraction of a second, spelled as the Python touch spells it', () => {
    expect(parseTouchStamp(null, '2024-01-01 00:00:00.5')).toBe('2024-01-01T00:00:00.500000+00:00')
    expect(parseTouchStamp(null, '1969-12-31T23:59:59.9999999Z')).toBe(
      '1969-12-31T23:59:59.999999+00:00',
    )
  })

  it('throws on invalid stamps', () => {
    expect(() => parseTouchStamp('13011200', '')).toThrow()
    expect(() => parseTouchStamp('2026010215301', null)).toThrow()
    expect(() => parseTouchStamp('202601021530.5', null)).toThrow()
  })
})

describe('parseGroup', () => {
  it('parses names, numeric ids, and empty', () => {
    const root = { profile: null }
    expect(parseGroup('nogroup', root)).toBe(65534)
    expect(parseGroup('20', root)).toBe(20)
    expect(parseGroup('+20', root)).toBe(20)
    expect(parseGroup(`${'0'.repeat(20)}7`, root)).toBe(7)
    expect(parseGroup('4294967295', root)).toBeNull()
    expect(parseGroup('staff', root)).toBeNull()
    expect(parseGroup('', root)).toBeNull()
  })
})

function makeWs(mode: MountMode = MountMode.WRITE): [Workspace, RAMVFS] {
  const vfs = new RAMVFS()
  vfs.store.files.set('/f.txt', new TextEncoder().encode('hello'))
  const ws = new Workspace({ '/data': vfs }, { mode })
  return [ws, vfs]
}

// No setattr of its own, as an API backend with no attribute slot: attrs
// land in the namespace overlay.
class OverlayRAMVFS extends RAMVFS {
  static {
    Object.defineProperty(
      this.prototype,
      'setattr',
      Object.getOwnPropertyDescriptor(VFS.prototype, 'setattr') ?? {},
    )
  }
}

// Neither setattr nor write, as an API backend that can stat but never
// create files.
class StatOnlyRAMVFS extends OverlayRAMVFS {
  static {
    Object.defineProperty(
      this.prototype,
      'write',
      Object.getOwnPropertyDescriptor(VFS.prototype, 'write') ?? {},
    )
  }
}

/**
 * A store whose upload fails with its own error, no fs code: a Drive 503 or
 * an S3 client's error on commit.
 */
class RejectingRAMVFS extends OverlayRAMVFS {
  constructor(
    private readonly error: Error,
    private readonly stats = false,
  ) {
    super()
  }
  override stat(path: PathSpec): Promise<FileStat> {
    if (this.stats) return Promise.reject(this.error)
    return super.stat(path)
  }
  override write(): Promise<void> {
    return Promise.reject(this.error)
  }
}

// Another client removes a file between touch's create and the time set
// that follows, as an `rm` racing the `touch` that made it.
class RemovedBeforeTimesRAMVFS extends RAMVFS {
  override setattr(
    path: PathSpec,
    fields: SetAttrFields,
  ): Promise<Record<string, number | string>> {
    this.store.files.delete(norm(path.mountPath))
    return super.setattr(path, fields)
  }
}

function makeOverlayWs(
  files: Record<string, string>,
  vfs: RAMVFS = new OverlayRAMVFS(),
): [Workspace, RAMVFS] {
  for (const [p, data] of Object.entries(files)) {
    vfs.store.files.set(p, new TextEncoder().encode(data))
  }
  const ws = new Workspace({ '/data': vfs }, { mode: MountMode.WRITE })
  return [ws, vfs]
}

async function statOf(ws: Workspace, path: string): Promise<FileStat> {
  return (await ws.dispatch('stat', path)) as FileStat
}

async function run(ws: Workspace, cmd: string): Promise<[number, string, string]> {
  const r = await ws.shell(cmd)
  return [r.exitCode, r.stdoutText, r.stderrText]
}

describe('chmod/chown/touch (namespace-routed metadata commands)', () => {
  it('chmod renders in ls -l', async () => {
    const [ws] = makeWs()
    const [code] = await run(ws, 'chmod 601 /data/f.txt')
    expect(code).toBe(0)
    const [, out] = await run(ws, 'ls -l /data')
    expect(out).toContain('-rw------x')
    await ws.close()
  })

  it('symbolic chmod starts from the current mode', async () => {
    const [ws] = makeWs()
    await run(ws, 'chmod 644 /data/f.txt')
    await run(ws, 'chmod u+x /data/f.txt')
    const [, out] = await run(ws, 'ls -l /data')
    expect(out).toContain('-rwxr--r--')
    await ws.close()
  })

  it('chmod rejects a bad mode', async () => {
    const [ws] = makeWs()
    const [code, , err] = await run(ws, 'chmod zz /data/f.txt')
    expect(code).toBe(1)
    expect(err).toContain('invalid mode')
    await ws.close()
  })

  it('chmod reads a dashed word as a mode', async () => {
    // GNU chmod 9.7 takes -x as a mode, joins two dashed modes with a
    // comma, refuses a word mixing in an option letter as one invalid mode
    // and a dashed mode beside --reference, and reads every other word as
    // a file. The first letter that is not an option decides: -cx is a mode,
    // -qx an invalid option. The word after --reference, abbreviated or not,
    // is its file.
    const [ws] = makeWs()
    const hint = "Try 'chmod --help' for more information.\n"
    await run(ws, 'chmod 755 /data/f.txt')
    expect(await run(ws, 'chmod -x /data/f.txt')).toEqual([0, '', ''])
    expect((await statOf(ws, '/data/f.txt')).mode).toBe(0o644)
    expect(await run(ws, 'chmod -w -x /data/f.txt')).toEqual([0, '', ''])
    expect((await statOf(ws, '/data/f.txt')).mode).toBe(0o444)
    expect(await run(ws, 'chmod -w,+x /data/f.txt')).toEqual([0, '', ''])
    expect((await statOf(ws, '/data/f.txt')).mode).toBe(0o555)
    await run(ws, 'chmod 600 /data/f.txt')
    expect(await run(ws, 'chmod -w+x /data/f.txt')).toEqual([0, '', ''])
    expect((await statOf(ws, '/data/f.txt')).mode).toBe(0o511)
    expect(await run(ws, 'chmod -xc /data/f.txt')).toEqual([
      1,
      '',
      `chmod: invalid mode: '-xc'\n${hint}`,
    ])
    expect(await run(ws, 'chmod -cx /data/f.txt')).toEqual([
      1,
      '',
      `chmod: invalid mode: '-cx'\n${hint}`,
    ])
    expect(await run(ws, 'chmod -qx /data/f.txt')).toEqual([
      1,
      '',
      `chmod: invalid option -- 'q'\n${hint}`,
    ])
    await run(ws, 'touch /data/-x && chmod 640 /data/-x')
    for (const option of ['--reference', '--ref']) {
      await run(ws, 'chmod 600 /data/f.txt')
      expect(await run(ws, `cd /data && chmod ${option} -x /data/f.txt`)).toEqual([0, '', ''])
      expect((await statOf(ws, '/data/f.txt')).mode).toBe(0o640)
    }
    await run(ws, 'chmod 555 /data/f.txt')
    expect(await run(ws, 'chmod -x --reference=/data/f.txt /data/f.txt')).toEqual([
      1,
      '',
      `chmod: cannot combine mode and --reference options\n${hint}`,
    ])
    expect(await run(ws, 'chmod -x')).toEqual([1, '', `chmod: missing operand\n${hint}`])
    expect(await run(ws, 'chmod u+w -x /data/f.txt')).toEqual([
      1,
      '',
      "chmod: cannot access 'u+w': No such file or directory\n",
    ])
    expect((await statOf(ws, '/data/f.txt')).mode).toBe(0o444)
    await ws.close()
  })

  it('chmod reports missing files', async () => {
    const [ws] = makeWs()
    const [code, , err] = await run(ws, 'chmod 644 /data/nope.txt')
    expect(code).toBe(1)
    expect(err).toContain('nope.txt')
    await ws.close()
  })

  it('chown renders owner and group', async () => {
    const [ws] = makeWs()
    const [code] = await run(ws, 'chown 500:nogroup /data/f.txt')
    expect(code).toBe(0)
    const [, out] = await run(ws, 'ls -l /data')
    expect(out).toContain(' 500 nogroup ')
    await ws.close()
  })

  it('touch -t sets the displayed mtime', async () => {
    const [ws] = makeWs()
    const [code] = await run(ws, 'touch -t 202603041200 /data/f.txt')
    expect(code).toBe(0)
    const [, out] = await run(ws, 'ls -l /data')
    expect(out).toContain('Mar  4  2026')
    await ws.close()
  })

  it('touch creates missing files; -c does not', async () => {
    const [ws] = makeWs()
    await run(ws, 'touch /data/new.txt')
    const [, out] = await run(ws, 'ls /data')
    expect(out).toContain('new.txt')
    await run(ws, 'touch -c /data/ghost.txt')
    const [, out2] = await run(ws, 'ls /data')
    expect(out2).not.toContain('ghost.txt')
    await ws.close()
  })

  it('chmod follows symlinks to the target', async () => {
    const [ws] = makeWs()
    await run(ws, 'ln -s /data/f.txt /data/link')
    await run(ws, 'chmod 640 /data/link')
    const [, out] = await run(ws, 'ls -l /data')
    // The mode lands on the target, not the link. The link's own row is
    // listed too and is wider, so the size column pads f.txt's 5.
    expect(out).toContain('-rw-r----- 1 root root  5')
    expect(out).toContain('lrwxrwxrwx')
    await ws.close()
  })

  it('metadata commands refuse a read-only mount', async () => {
    const [ws] = makeWs(MountMode.READ)
    for (const [cmd, action] of [
      ['chmod 644', 'changing permissions of'],
      ['chown nobody', 'changing ownership of'],
      ['touch', 'cannot touch'],
      ['touch -c', 'setting times of'],
    ] as const) {
      const [code, , err] = await run(ws, `${cmd} /data/f.txt`)
      expect(code).toBe(1)
      expect(err).toBe(
        `${cmd.split(' ')[0] ?? ''}: ${action} '/data/f.txt': Read-only file system\n`,
      )
    }
    await ws.close()
  })

  it('falls back to the namespace overlay when the mount has no setattr', async () => {
    const [ws, vfs] = makeOverlayWs({ '/f.txt': 'hello' })
    const [code] = await run(
      ws,
      'chmod 601 /data/f.txt && chown 500:nogroup /data/f.txt && touch -t 202603041200 /data/f.txt',
    )
    expect(code).toBe(0)
    expect(vfs.store.attrs.size).toBe(0)
    const stat = await statOf(ws, '/data/f.txt')
    expect(stat.mode).toBe(0o601)
    expect(stat.uid).toBe(500)
    expect(stat.gid).toBe(65534)
    expect(stat.modified).toBe('2026-03-04T12:00:00Z')
    await ws.close()
  })

  it('renders overlay attrs in ls -l when the mount has no setattr', async () => {
    // ls stats through the backend, which has no attribute slot here; the
    // injected namespace overlay must still render chmod/chown/touch.
    const [ws] = makeOverlayWs({ '/f.txt': 'hello' })
    await run(
      ws,
      'chmod 664 /data/f.txt && chown 500:nogroup /data/f.txt && touch -t 202603041200 /data/f.txt',
    )
    const [, out] = await run(ws, 'ls -l /data')
    expect(out).toContain('-rw-rw-r--')
    expect(out).toContain(' 500 nogroup ')
    expect(out).toContain('Mar  4  2026')
    await ws.close()
  })

  it('touch cannot create on a stat-only mount', async () => {
    const [ws] = makeOverlayWs({ '/f.txt': 'hello' }, new StatOnlyRAMVFS())
    const [code, , err] = await run(ws, 'touch /data/new.txt')
    expect(code).toBe(1)
    expect(err).toContain("cannot touch '/data/new.txt': Read-only file system")
    const [, out] = await run(ws, 'ls /data')
    expect(out).not.toContain('new.txt')
    await ws.close()
  })

  it('touch reports a failed upload and the line goes on', async () => {
    const [ws] = makeOverlayWs({}, new RejectingRAMVFS(new Error('upload refused: 503')))
    expect(await run(ws, 'touch /data/new.txt; echo "s=$?"')).toEqual([
      0,
      's=1\n',
      "touch: cannot touch '/data/new.txt': upload refused: 503\n",
    ])
    expect(await run(ws, 'touch /data/new.txt 2>/dev/null || echo ran')).toEqual([0, 'ran\n', ''])
    await ws.close()
  })

  it.each([
    [
      'touch -r /data/ref.txt /data/new.txt',
      "touch: failed to get attributes of '/data/ref.txt': stat refused: 503\n",
    ],
    ['touch /data/d/', "touch: setting times of '/data/d/': stat refused: 503\n"],
  ])('touch reports a refused stat and the line goes on: %s', async (line, stderr) => {
    const [ws] = makeOverlayWs({}, new RejectingRAMVFS(new Error('stat refused: 503'), true))
    expect(await run(ws, `${line}; echo "s=$?"`)).toEqual([0, 's=1\n', stderr])
    await ws.close()
  })

  it.each(['touch /data/new.txt', 'umask 077; touch /data/new.txt'])(
    'touch says nothing when its new file goes before its times: %s',
    async (line) => {
      const [ws] = makeOverlayWs({}, new RemovedBeforeTimesRAMVFS())
      expect(await run(ws, `${line}; echo "s=$?"`)).toEqual([0, 's=0\n', ''])
      await ws.close()
    },
  )

  it('touch reports a file it did not make going before its times', async () => {
    const [ws] = makeOverlayWs({ '/f.txt': 'hello' }, new RemovedBeforeTimesRAMVFS())
    expect(await run(ws, 'touch /data/new.txt /data/f.txt; echo "s=$?"')).toEqual([
      0,
      's=1\n',
      "touch: cannot touch '/data/f.txt': No such file or directory\n",
    ])
    await ws.close()
  })

  it('touch lets a timeout on upload end the line', async () => {
    const [ws] = makeOverlayWs({}, new RejectingRAMVFS(new CommandTimeoutError('write', 1)))
    const [code, out] = await run(ws, 'touch /data/new.txt; echo after')
    expect([code, out]).toEqual([124, ''])
    await ws.close()
  })

  it('touch on a stat-only mount still stamps existing files via the overlay', async () => {
    const [ws] = makeOverlayWs({ '/f.txt': 'hello' }, new StatOnlyRAMVFS())
    const [code] = await run(ws, 'touch -t 202603041200 /data/f.txt')
    expect(code).toBe(0)
    expect((await statOf(ws, '/data/f.txt')).modified).toBe('2026-03-04T12:00:00Z')
    await ws.close()
  })

  it('symbolic chmod on a directory builds on 755', async () => {
    const [ws] = makeOverlayWs({})
    await run(ws, 'mkdir /data/sub')
    const [code, , err] = await run(ws, 'chmod g+w /data/sub')
    expect(code, err).toBe(0)
    expect((await statOf(ws, '/data/sub')).mode).toBe(0o775)
    await ws.close()
  })

  it('touch -r resolves a relative reference against cwd', async () => {
    const [ws] = makeWs()
    await run(ws, 'touch -t 202603041200 /data/f.txt')
    const [code, , err] = await run(ws, 'cd /data && touch -r f.txt new.txt')
    expect(code, err).toBe(0)
    const [, out] = await run(ws, 'ls -l /data')
    expect(out.split('Mar  4  2026').length - 1).toBe(2)
    await ws.close()
  })

  it('a content write clears overlay times but keeps the mode', async () => {
    const [ws] = makeOverlayWs({ '/f.txt': 'hello' })
    await run(ws, 'chmod 601 /data/f.txt')
    await run(ws, 'touch -t 202603041200 /data/f.txt')
    const [code] = await run(ws, 'echo more >> /data/f.txt')
    expect(code).toBe(0)
    const stat = await statOf(ws, '/data/f.txt')
    expect(stat.modified).not.toBe('2026-03-04T12:00:00Z')
    expect(stat.mode).toBe(0o601)
    await ws.close()
  })

  it('mv replacing a file drops the destination meta', async () => {
    const [ws] = makeOverlayWs({ '/src.txt': 'new', '/dst.txt': 'old' })
    await run(ws, 'chmod 601 /data/dst.txt')
    const [code, , err] = await run(ws, 'mv /data/src.txt /data/dst.txt')
    expect(code, err).toBe(0)
    expect((await statOf(ws, '/data/dst.txt')).mode).toBeNull()
    await ws.close()
  })

  it('mv carries the source meta over the destination meta', async () => {
    const [ws] = makeOverlayWs({ '/src.txt': 'new', '/dst.txt': 'old' })
    await run(ws, 'chmod 601 /data/dst.txt')
    await run(ws, 'chmod 640 /data/src.txt')
    const [code, , err] = await run(ws, 'mv /data/src.txt /data/dst.txt')
    expect(code, err).toBe(0)
    expect((await statOf(ws, '/data/dst.txt')).mode).toBe(0o640)
    await ws.close()
  })

  it.each(['mv /data/a.txt /data/b.txt', null])(
    'a rename keeps the times the node table holds (%s)',
    async (line) => {
      // rename(2) leaves a file's times alone, so a time only the node
      // table holds moves with the name, whether a command or the
      // dispatcher's own caller (FUSE, ws.vfs) renames it.
      const [ws] = makeOverlayWs({ '/a.txt': 'x' })
      await run(ws, 'touch -t 202603041200 /data/a.txt')
      const before = await statOf(ws, '/data/a.txt')
      if (line === null) await ws.vfs.rename('/data/a.txt', '/data/b.txt')
      else {
        const [code, , err] = await run(ws, line)
        expect(code, err).toBe(0)
      }
      expect((await statOf(ws, '/data/b.txt')).modified).toBe(before.modified)
      await ws.close()
    },
  )

  it('mv into a symlinked directory keys meta under the real path', async () => {
    const [ws] = makeOverlayWs({ '/f.txt': 'hi' })
    await run(ws, 'mkdir /data/sub')
    await run(ws, 'chmod 601 /data/f.txt')
    await run(ws, 'ln -s /data/sub /data/lnk')
    const [code, , err] = await run(ws, 'mv /data/f.txt /data/lnk')
    expect(code, err).toBe(0)
    expect((await statOf(ws, '/data/sub/f.txt')).mode).toBe(0o601)
    await ws.close()
  })

  it('glob rm drops the meta of expanded files', async () => {
    const [ws] = makeOverlayWs({ '/f.txt': 'hello' })
    await run(ws, 'chmod 601 /data/f.txt')
    const [code, , err] = await run(ws, 'rm /data/*.txt')
    expect(code, err).toBe(0)
    await run(ws, 'echo hi > /data/f.txt')
    expect((await statOf(ws, '/data/f.txt')).mode).toBeNull()
    await ws.close()
  })

  it('chgrp renders the group and leaves the owner default', async () => {
    const [ws] = makeWs()
    const [code, , err] = await run(ws, 'chgrp nogroup /data/f.txt')
    expect(code, err).toBe(0)
    const [, out] = await run(ws, 'ls -l /data')
    expect(out).toContain(' root nogroup ')
    await ws.close()
  })

  it('chgrp changes only the group, keeping a prior chown owner', async () => {
    const [ws] = makeWs()
    await run(ws, 'chown nobody:nogroup /data/f.txt')
    const [code, , err] = await run(ws, 'chgrp 20 /data/f.txt')
    expect(code, err).toBe(0)
    const [, out] = await run(ws, 'ls -l /data')
    expect(out).toContain(' nobody 20 ')
    await ws.close()
  })

  it('chgrp reports missing operand, invalid group, -R, and missing files', async () => {
    const [ws] = makeWs()
    expect((await run(ws, 'chgrp nogroup'))[0]).toBe(1)
    expect(await run(ws, 'chgrp staff /data/f.txt')).toEqual([
      1,
      '',
      "chgrp: invalid group: 'staff'\n",
    ])
    expect((await run(ws, "chgrp '' /data/f.txt"))[0]).toBe(1)
    const [code, , err] = await run(ws, 'chgrp nogroup /data/nope.txt')
    expect(code).toBe(1)
    expect(err).toContain('nope.txt')
    await ws.close()
  })

  it('chgrp falls back to the namespace overlay when the mount has no setattr', async () => {
    const [ws, vfs] = makeOverlayWs({ '/f.txt': 'hello' })
    const [code] = await run(ws, 'chgrp nogroup /data/f.txt')
    expect(code).toBe(0)
    expect(vfs.store.attrs.size).toBe(0)
    expect((await statOf(ws, '/data/f.txt')).gid).toBe(65534)
    await ws.close()
  })

  it('chgrp -h targets the link node, leaving the target group untouched', async () => {
    const [ws] = makeWs()
    await run(ws, 'ln -s /data/f.txt /data/link')
    const [code, , err] = await run(ws, 'chgrp -h nogroup /data/link')
    expect(code, err).toBe(0)
    // stat follows the link; -h wrote the link node, so the target is clean.
    expect((await statOf(ws, '/data/f.txt')).gid).toBeNull()
    await ws.close()
  })

  it('chgrp refuses a read-only mount', async () => {
    const [ws] = makeWs(MountMode.READ)
    const [code, , err] = await run(ws, 'chgrp nogroup /data/f.txt')
    expect(code).toBe(1)
    expect(err).toBe("chgrp: changing group of '/data/f.txt': Read-only file system\n")
    await ws.close()
  })
})

describe('recursive metadata flags (-R)', () => {
  it('chmod -R covers the whole subtree', async () => {
    const [ws] = makeWs()
    await run(ws, 'mkdir -p /data/tree/sub')
    await run(ws, 'echo aaa > /data/tree/a.txt')
    await run(ws, 'echo bbb > /data/tree/sub/b.txt')
    const [code, , err] = await run(ws, 'chmod -R 700 /data/tree')
    expect(err).toBe('')
    expect(code).toBe(0)
    const [, out] = await run(
      ws,
      "stat -c '%A %n' /data/tree /data/tree/a.txt /data/tree/sub /data/tree/sub/b.txt",
    )
    expect(out.trimEnd().split('\n')).toEqual([
      'drwx------ /data/tree',
      '-rwx------ /data/tree/a.txt',
      'drwx------ /data/tree/sub',
      '-rwx------ /data/tree/sub/b.txt',
    ])
    await ws.close()
  })

  it('chmod -R changes neither a traversed link nor its referent', async () => {
    const [ws] = makeWs()
    await run(ws, 'mkdir -p /data/tree')
    await run(ws, 'echo aaa > /data/outside.txt')
    await run(ws, 'chmod 600 /data/outside.txt')
    await run(ws, 'ln -s /data/outside.txt /data/tree/link.txt')
    const [code] = await run(ws, 'chmod -R 777 /data/tree')
    expect(code).toBe(0)
    const [, out] = await run(ws, "stat -c '%A %n' /data/outside.txt /data/tree/link.txt")
    expect(out.trimEnd().split('\n')).toEqual([
      '-rw------- /data/outside.txt',
      'lrwxrwxrwx /data/tree/link.txt',
    ])
    await ws.close()
  })

  it('chmod -R follows a command-line link to a directory', async () => {
    const [ws] = makeWs()
    await run(ws, 'mkdir -p /data/tree/sub')
    await run(ws, 'echo bbb > /data/tree/sub/b.txt')
    await run(ws, 'ln -s /data/tree/sub /data/dirlink')
    const [code] = await run(ws, 'chmod -R 700 /data/dirlink')
    expect(code).toBe(0)
    const [, out] = await run(ws, "stat -c '%A %n' /data/tree/sub/b.txt")
    expect(out).toBe('-rwx------ /data/tree/sub/b.txt\n')
    await ws.close()
  })

  it('chown -R changes a traversed link itself', async () => {
    const [ws] = makeWs()
    await run(ws, 'mkdir -p /data/tree')
    await run(ws, 'echo aaa > /data/tree/a.txt')
    await run(ws, 'ln -s /data/tree/a.txt /data/tree/link.txt')
    const [code] = await run(ws, 'chown -R nobody /data/tree')
    expect(code).toBe(0)
    const [, out] = await run(ws, "stat -c '%U %n' /data/tree /data/tree/a.txt /data/tree/link.txt")
    expect(out.trimEnd().split('\n')).toEqual([
      'nobody /data/tree',
      'nobody /data/tree/a.txt',
      'nobody /data/tree/link.txt',
    ])
    await ws.close()
  })

  it('chown -R does not follow a link operand (implicit -P)', async () => {
    const [ws] = makeWs()
    await run(ws, 'mkdir -p /data/tree/sub')
    await run(ws, 'echo bbb > /data/tree/sub/b.txt')
    await run(ws, 'ln -s /data/tree/sub /data/dirlink')
    const [code] = await run(ws, 'chown -R nobody /data/dirlink')
    expect(code).toBe(0)
    const [, out] = await run(ws, "stat -c '%U %n' /data/dirlink /data/tree/sub/b.txt")
    expect(out.trimEnd().split('\n')).toEqual(['nobody /data/dirlink', 'root /data/tree/sub/b.txt'])
    await ws.close()
  })

  it('chown -RL ends at a loop below a link', async () => {
    const [ws] = makeWs()
    await run(ws, 'mkdir -p /data/tree /data/far; echo x > /data/far/f')
    await run(ws, 'ln -s /data/far /data/tree/l; ln -s ../tree /data/far/up')
    const [code, , err] = await run(ws, 'chown -RL nobody /data/tree')
    expect([code, err]).toEqual([0, ''])
    const [, out] = await run(ws, 'stat -c %U /data/tree /data/far /data/far/f')
    expect(out).toBe('nobody\n'.repeat(3))
    await ws.close()
  })

  it('chgrp -R reaches links and files alike', async () => {
    const [ws] = makeWs()
    await run(ws, 'mkdir -p /data/tree')
    await run(ws, 'echo aaa > /data/tree/a.txt')
    await run(ws, 'ln -s /data/tree/a.txt /data/tree/link.txt')
    const [code] = await run(ws, 'chgrp -R nogroup /data/tree')
    expect(code).toBe(0)
    const [, out] = await run(ws, "stat -c '%G %n' /data/tree/a.txt /data/tree/link.txt")
    expect(out.trimEnd().split('\n')).toEqual([
      'nogroup /data/tree/a.txt',
      'nogroup /data/tree/link.txt',
    ])
    await ws.close()
  })

  it('chown -h ownership reaches ls and stat', async () => {
    const [ws] = makeWs()
    await run(ws, 'ln -s /data/f.txt /data/link')
    const [code] = await run(ws, 'chown -h nobody /data/link')
    expect(code).toBe(0)
    const [, statOut] = await run(ws, "stat -c '%U' /data/link")
    expect(statOut).toBe('nobody\n')
    const [, lsOut] = await run(ws, 'ls -l /data/link')
    expect(lsOut).toContain(' nobody ')
    await ws.close()
  })

  it('chmod -R reports a missing operand', async () => {
    const [ws] = makeWs()
    const [code, , err] = await run(ws, 'chmod -R 700 /data/nope')
    expect(code).toBe(1)
    expect(err).toBe("chmod: cannot access '/data/nope': No such file or directory\n")
    await ws.close()
  })

  it('chmod -R walks a deep tree', async () => {
    const [ws] = makeWs()
    const deep = '/data' + '/d'.repeat(300)
    await run(ws, `mkdir -p ${deep} && touch ${deep}/f`)
    expect(await run(ws, `chmod -R 700 /data/d && stat -c %a ${deep}/f`)).toEqual([0, '700\n', ''])
    await ws.close()
  })
})

// The rule lives on a session so the tree is seeded under the
// unrestricted default session; every probe runs as "g". A deny rule
// lets a stat through and refuses the attribute write and the listing. With
// `mounted`, the sealed folder is a mount of its own.
async function sealedWs(mounted = false): Promise<Workspace> {
  const ws = new Workspace(
    mounted ? { '/data': new RAMVFS(), '/data/t/sealed': new RAMVFS() } : { '/data': new RAMVFS() },
    { mode: MountMode.WRITE },
  )
  ws.createSession('g', {
    profile: SessionProfile({
      commands: {
        '*': {
          decision: 'deny',
          reason: 'sealed',
          paths: ['/data/t/secret.txt', '/data/t/sealed', '/data/t/sealed/*'],
        },
      },
    }),
  })
  await ws.shell(
    'mkdir -p /data/t/box /data/t/sealed && echo s > /data/t/secret.txt' +
      ' && echo o > /data/t/ok.txt && echo p > /data/t/box/pub.txt' +
      ' && echo i > /data/t/sealed/in.txt' +
      ' && ln -s /data/t/secret.txt /data/lnk' +
      ' && ln -s /data/t/ok.txt /data/t/sealed/il',
  )
  return ws
}

async function guarded(ws: Workspace, line: string): Promise<[number, string, string]> {
  const r = await ws.shell(line, { sessionId: 'g' })
  return [r.exitCode, r.stdoutText, r.stderrText]
}

describe("a rule's refusal is one file's error", () => {
  it.each([
    ['chmod 600', 'chmod: /data/lnk: Permission denied\n', '%a', '600'],
    ['chown 7', 'chown: /data/lnk: Permission denied\n', '%u', '7'],
    ['chgrp 7', 'chgrp: /data/lnk: Permission denied\n', '%g', '7'],
    [
      'touch -d 2001-01-01T00:00:00',
      "touch: cannot touch '/data/lnk': Permission denied\n",
      '%Y',
      '978307200',
    ],
  ])('%s through a link names the operand and goes on', async (cmd, refused, fmt, changed) => {
    // The rule refuses the link's target; the line names the link as
    // typed, and the command goes on to the next operand.
    const ws = await sealedWs()
    expect(await guarded(ws, `${cmd} /data/lnk /data/t/ok.txt; echo rc=$?`)).toEqual([
      0,
      'rc=1\n',
      refused,
    ])
    expect((await guarded(ws, `stat -c ${fmt} /data/t/ok.txt`))[1]).toBe(`${changed}\n`)
    await ws.close()
  })

  it.each([
    ['chmod -R 600', '%a', false],
    ['chown -R 7', '%u', false],
    ['chgrp -R 7', '%g', false],
    ['chmod -R 600', '%a', true],
    ['chown -R 7', '%u', true],
    ['chgrp -R 7', '%g', true],
  ])(
    '%s reports a refused listing and does not descend it (mount: %s)',
    async (cmd, fmt, mounted) => {
      // fts's unreadable directory: its own change is still tried (and
      // refused here), its line follows, its subtree (the link in it
      // included) is left alone, and the walk goes on with its siblings.
      // A denied mount below is skipped the same way, not asked first; it
      // lists after the folder's own entries.
      const ws = await sealedWs(mounted)
      const name = cmd.split(' ')[0] ?? ''
      const sealed =
        `${name}: t/sealed: Permission denied\n` +
        `${name}: cannot read directory 't/sealed': Permission denied\n`
      const secret = `${name}: t/secret.txt: Permission denied\n`
      expect(await guarded(ws, `cd /data && ${cmd} t; echo rc=$?`)).toEqual([
        0,
        'rc=1\n',
        mounted ? secret + sealed : sealed + secret,
      ])
      const value = cmd.split(' ').at(-1) ?? ''
      expect((await guarded(ws, `stat -c ${fmt} /data/t/box/pub.txt`))[1]).toBe(`${value}\n`)
      await ws.close()
    },
  )

  // -h changes the link itself, and the directory it leads to is still
  // walked under -L, so a listing refused there is reported. Mirrors
  // test_h_reports_a_denied_listing_behind_a_link.
  it.each([
    ['chown', 'ln -s t/sealed sl', 'sl', 'sl'],
    ['chown', 'mkdir -p w && printf x > w/f && ln -s ../t/sealed w/l', 'w', 'w/l'],
    ['chgrp', 'ln -s t/sealed sl', 'sl', 'sl'],
    ['chgrp', 'mkdir -p w && printf x > w/f && ln -s ../t/sealed w/l', 'w', 'w/l'],
  ])('%s -R -L -h reports a denied listing behind %s', async (name, setup, operand, shown) => {
    const ws = await sealedWs()
    const line = `cd /data && ${setup} && ${name} -R -L -h 7 ${operand}; echo rc=$?`
    expect(await guarded(ws, line)).toEqual([
      0,
      'rc=1\n',
      `${name}: cannot read directory '${shown}': Permission denied\n`,
    ])
    await ws.close()
  })
})

/** A dispatch whose mount refuses every listing. */
function refusedReaddir(op: string): Promise<never> {
  expect(op).toBe('readdir')
  return Promise.reject(Object.assign(new Error('Permission denied'), { code: 'EACCES' }))
}

it('keeps every link below a root it was refused to list', async () => {
  // A mount that stats `/` but refuses to list it: the walk never goes below
  // the root, so no link there is changed either.
  const links = {
    isLink: () => false,
    linkStatsBelow: () => [['/a/lnk', new FileStat({ name: 'lnk', type: FileType.SYMLINK })]],
    mounts: () => undefined,
  } as unknown as Parameters<typeof walkOwned>[0]
  const { walked, owned } = await walkOwned(
    links,
    refusedReaddir as unknown as Parameters<typeof walkOwned>[1],
    PathSpec.fromStrPath('/'),
    new FileStat({ name: '/', type: FileType.DIRECTORY }),
  )
  expect(owned).toEqual([])
  expect(walked[0]?.[2]).not.toBeNull()
})

// Outputs from GNU coreutils 9.7 (debian:stable-slim) run as an unprivileged
// user, each line in a fresh directory after a chmod that makes its
// refusals; here the mount refuses the same calls instead. Mirrors test_touch.py.
it.each([
  [
    [
      ['write', '/d/g', 'EACCES'],
      ['create', '/d/g', 'EACCES'],
    ],
    'mkdir d; touch d/g; echo rc=$?',
    'rc=1\n',
    "touch: cannot touch 'd/g': Permission denied\n",
    0,
  ],
  [
    [
      ['create', '/d/n', 'EACCES'],
      ['write', '/d/n', 'EACCES'],
    ],
    'mkdir d; touch -c d/n; echo rc=$?',
    'rc=0\n',
    '',
    0,
  ],
  [
    [
      ['stat', '/d/e', 'EACCES'],
      ['readdir', '/d', 'EACCES'],
      ['read_tree', '/d', 'EACCES'],
      ['arm', '/.arm', 'ENOENT'],
    ],
    'mkdir d d/e; test -e .arm; touch d/e; echo rc=$?',
    'rc=1\n',
    "touch: cannot touch 'd/e': Permission denied\n",
    0,
  ],
] as const)('refuses %j for %s as GNU does', async (faults, line, stdout, stderr, status) => {
  const ws = new Workspace({ '/data': new FaultRAM(faults) }, { mode: MountMode.WRITE })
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
})
