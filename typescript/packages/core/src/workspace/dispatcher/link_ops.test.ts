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
import { setCurrentSession } from '../../context/session_context.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import { stripSlash } from '../../stdlib/str.ts'
import { MountMode, PathSpec } from '../../types.ts'
import { Workspace } from '../workspace/workspace.ts'

const DEC = new TextDecoder()

describe('unlink of a namespace link', () => {
  it('removes the link, which no backend can see', async () => {
    // The dispatcher creates links (`symlink`), so it has to remove them too: a
    // link has no backend entry, so forwarding the unlink reaches a backend
    // that has never heard of the name and answers ENOENT, leaving the link
    // in place. That is what left `git checkout` unable to drop a link the
    // other branch does not have.
    const ram = new RAMVFS()
    const ws = new Workspace({ '/ram': ram }, { mode: MountMode.WRITE })
    try {
      await ws.shell('echo hi > /ram/a.txt')
      await ws.shell('ln -s a.txt /ram/link')
      await ws.dispatch('unlink', '/ram/link')
      const listing = await ws.shell('ls /ram')
      expect(DEC.decode(listing.stdout)).not.toContain('link')
    } finally {
      await ws.close()
    }
  })

  it('still reaches the backend for an ordinary file', async () => {
    const ram = new RAMVFS()
    const ws = new Workspace({ '/ram': ram }, { mode: MountMode.WRITE })
    try {
      await ws.shell('echo hi > /ram/a.txt')
      await ws.dispatch('unlink', '/ram/a.txt')
      const listing = await ws.shell('ls /ram')
      expect(DEC.decode(listing.stdout).trim()).toBe('')
    } finally {
      await ws.close()
    }
  })
})

describe('the node table answers every verb that names a link', () => {
  async function linkWorkspace(): Promise<Workspace> {
    const ram = new RAMVFS()
    const ws = new Workspace({ '/ram': ram }, { mode: MountMode.WRITE })
    await ws.shell('echo hi > /ram/a.txt')
    await ws.shell('mkdir /ram/d')
    await ws.shell('ln -s a.txt /ram/link')
    return ws
  }

  it('renames the link, which no backend can see', async () => {
    // Same fact as the unlink above, one verb along: a guest's rename of
    // a link forwarded to a backend that had never heard of the name, so
    // it answered ENOENT with the link still under the old one.
    const ws = await linkWorkspace()
    try {
      await ws.dispatch('rename', '/ram/link', [PathSpec.fromStrPath('/ram/moved')])
      expect(DEC.decode((await ws.shell('readlink /ram/moved')).stdout)).toBe('a.txt\n')
      expect((await ws.shell('readlink /ram/link')).exitCode).toBe(1)
    } finally {
      await ws.close()
    }
  })

  it('carries the nodes below a renamed directory', async () => {
    // A rename re-anchors a whole subtree, and the part of it no backend can
    // see has to move with it: the link below the source used to stay at a
    // name the rename had emptied, so the moved directory was missing it and
    // the old name still answered readlink.
    const ws = await linkWorkspace()
    try {
      await ws.shell('echo hi > /ram/d/a.txt')
      await ws.shell('ln -s a.txt /ram/d/inner')
      await ws.dispatch('rename', '/ram/d', [PathSpec.fromStrPath('/ram/e')])
      expect(DEC.decode((await ws.shell('readlink /ram/e/inner')).stdout)).toBe('a.txt\n')
      expect((await ws.shell('readlink /ram/d/inner')).exitCode).toBe(1)
    } finally {
      await ws.close()
    }
  })

  it('refuses a rename destination holding a link', async () => {
    // A link is a directory entry no backend can see, so a destination the
    // backend reads as empty is not: POSIX rename(2) answers ENOTEMPTY for it
    // (probed on debian:stable-slim, where a directory holding one broken
    // symlink refuses the rename). Letting the backend decide replaced the
    // directory and deleted the link with it, which loses namespace state
    // where the kernel refuses.
    const ws = await linkWorkspace()
    try {
      await ws.shell('echo hi > /ram/d/a.txt')
      await ws.shell('ln -s a.txt /ram/d/inner')
      await ws.shell('mkdir /ram/e')
      await ws.shell('ln -s gone /ram/e/stale')
      await expect(
        ws.dispatch('rename', '/ram/d', [PathSpec.fromStrPath('/ram/e')]),
      ).rejects.toMatchObject({ code: 'ENOTEMPTY' })
      // Nothing moved: both ends are as they were.
      expect(DEC.decode((await ws.shell('readlink /ram/e/stale')).stdout)).toBe('gone\n')
      expect(DEC.decode((await ws.shell('readlink /ram/d/inner')).stdout)).toBe('a.txt\n')
    } finally {
      await ws.close()
    }
  })

  it('replaces an empty rename destination', async () => {
    // The other half of rename(2): a destination with nothing in it is
    // replaced, and the subtree re-anchors onto the new name.
    const ws = await linkWorkspace()
    try {
      await ws.shell('echo hi > /ram/d/a.txt')
      await ws.shell('ln -s a.txt /ram/d/inner')
      await ws.shell('mkdir /ram/e')
      await ws.dispatch('rename', '/ram/d', [PathSpec.fromStrPath('/ram/e')])
      expect(DEC.decode((await ws.shell('readlink /ram/e/inner')).stdout)).toBe('a.txt\n')
      expect((await ws.shell('readlink /ram/d/inner')).exitCode).toBe(1)
    } finally {
      await ws.close()
    }
  })

  it('merges a tree copy beside a link at the destination', async () => {
    // Only a rename asks for an empty destination: a copy merges into the
    // directory and the link already there stays.
    const ws = await linkWorkspace()
    try {
      await ws.shell('echo hi > /ram/d/a.txt')
      await ws.shell('mkdir -p /ram/e/d')
      await ws.shell('ln -s gone /ram/e/d/stale')
      const res = await ws.shell('cp -r /ram/d /ram/e')
      expect(res.exitCode).toBe(0)
      expect(DEC.decode((await ws.shell('cat /ram/e/d/a.txt')).stdout)).toBe('hi\n')
      expect(DEC.decode((await ws.shell('readlink /ram/e/d/stale')).stdout)).toBe('gone\n')
    } finally {
      await ws.close()
    }
  })

  it('drops the listing an empty directory a tree copy made joins', async () => {
    // The copy wrote no file, so only the directory it made says which
    // listing changed.
    const ws = new Workspace({ '/ram/': new TreeCopyRAM() }, { mode: MountMode.WRITE })
    try {
      await ws.shell('mkdir -p /ram/s/e /ram/d && echo x > /ram/d/x')
      expect(DEC.decode((await ws.shell('ls /ram/d')).stdout)).toBe('x\n')
      await ws.dispatch('dir_copy', '/ram/s', [PathSpec.fromStrPath('/ram/d')])
      expect(DEC.decode((await ws.shell('ls /ram/d')).stdout)).toBe('e\nx\n')
    } finally {
      await ws.close()
    }
  })

  it('copies through a link at the destination', async () => {
    // A copy writes its destination as a write does: the bytes land in the
    // link's target and the link stays.
    const ws = await linkWorkspace()
    try {
      await ws.shell('echo tgt > /ram/t.txt')
      await ws.shell('ln -s t.txt /ram/to-t')
      await ws.dispatch('copy', '/ram/a.txt', [PathSpec.fromStrPath('/ram/to-t')])
      expect(DEC.decode((await ws.shell('readlink /ram/to-t')).stdout)).toBe('t.txt\n')
      expect(DEC.decode((await ws.shell('cat /ram/t.txt')).stdout)).toBe('hi\n')
    } finally {
      await ws.close()
    }
  })

  it('refuses a copy onto a link to its own source', async () => {
    // Followed, both ends name one file, and a backend that replaces its
    // destination would delete the source before copying it.
    const ws = await linkWorkspace()
    try {
      await expect(
        ws.dispatch('copy', '/ram/a.txt', [PathSpec.fromStrPath('/ram/link')]),
      ).rejects.toMatchObject({ code: 'EINVAL' })
      expect(DEC.decode((await ws.shell('cat /ram/a.txt')).stdout)).toBe('hi\n')
    } finally {
      await ws.close()
    }
  })

  it('declines a tree copy over a link below its destination', async () => {
    // The backend writes each child name as it is, so the bytes would land
    // behind the link; the caller's walk copies through it instead.
    const ws = await linkWorkspace()
    try {
      await ws.shell('echo new > /ram/d/x')
      await ws.shell('mkdir -p /ram/e/d')
      await ws.shell('echo old > /ram/t && ln -s /ram/t /ram/e/d/x')
      await expect(
        ws.dispatch('dir_copy', '/ram/d', [PathSpec.fromStrPath('/ram/e/d')]),
      ).rejects.toMatchObject({ declined: true })
      expect((await ws.shell('cp -r /ram/d /ram/e')).exitCode).toBe(0)
      expect(DEC.decode((await ws.shell('cat /ram/t')).stdout)).toBe('new\n')
    } finally {
      await ws.close()
    }
  })

  it('writes a tree copy through a link into another mount', async () => {
    // cp walks a destination holding a link, and the write follows it
    // across mounts where a backend copy would answer EXDEV.
    const ws = new Workspace(
      { '/ram': new RAMVFS(), '/scratch': new RAMVFS() },
      { mode: MountMode.WRITE },
    )
    try {
      await ws.shell('mkdir -p /ram/d /ram/e/d && echo new > /ram/d/a.txt')
      await ws.shell('echo old > /scratch/a.txt')
      await ws.shell('ln -s /scratch/a.txt /ram/e/d/a.txt')
      expect((await ws.shell('cp -r /ram/d /ram/e')).exitCode).toBe(0)
      expect(DEC.decode((await ws.shell('cat /scratch/a.txt')).stdout)).toBe('new\n')
      expect(DEC.decode((await ws.shell('readlink /ram/e/d/a.txt')).stdout)).toBe(
        '/scratch/a.txt\n',
      )
    } finally {
      await ws.close()
    }
  })

  it('answers a no-follow stat with the link row', async () => {
    // lstat asks for the row only the node table holds; a following stat
    // arrives resolved to the target and must not see a link at all.
    const ws = await linkWorkspace()
    try {
      const row = (await ws.dispatch('stat', '/ram/link', [], { nofollow: true })) as {
        type: string
        size: number
      }
      expect(row.type).toBe('symlink')
      expect(row.size).toBe('a.txt'.length)
      const followed = (await ws.dispatch('stat', '/ram/link')) as { type: string }
      expect(followed.type).not.toBe('symlink')
    } finally {
      await ws.close()
    }
  })

  it('replaces a link that sits at a rename destination', async () => {
    // rename(2) replaces the destination. A link left in the table there
    // shadowed the file that had just landed: the listing showed the new
    // file, every read followed the old link, and the moved content was
    // reachable under no name at all. mv did this right at the command
    // tier, so only the surfaces below it (a guest, a kernel mount) saw
    // the broken state.
    const ws = await linkWorkspace()
    try {
      await ws.dispatch('rename', '/ram/a.txt', [PathSpec.fromStrPath('/ram/link')])
      expect(DEC.decode((await ws.shell('cat /ram/link')).stdout)).toBe('hi\n')
      expect((await ws.shell('readlink /ram/link')).exitCode).toBe(1)
    } finally {
      await ws.close()
    }
  })

  it('refuses a symlink onto a name that is taken', async () => {
    // symlink(2) is EEXIST on an occupied name, and only the dispatcher can
    // tell: a file and a directory are the backend's, a link is the node
    // table's, and a mount root is the registry's. Unchecked, the node
    // went on top and buried whatever was there.
    const ws = await linkWorkspace()
    try {
      for (const occupied of ['/ram/a.txt', '/ram/d', '/ram/link', '/ram']) {
        await expect(
          ws.dispatch('symlink', occupied, [], { target: 'elsewhere' }),
        ).rejects.toMatchObject({ code: 'EEXIST' })
      }
      expect(DEC.decode((await ws.shell('cat /ram/a.txt')).stdout)).toBe('hi\n')
    } finally {
      await ws.close()
    }
  })

  it('refuses a symlink whose parent cannot hold it', async () => {
    // symlink(2) resolves the directory a name goes in before the name:
    // ENOENT when it is absent, ENOTDIR when a plain file stands in the
    // chain at any depth, and a link above the name is followed first.
    // Unchecked, the node was an orphan that invented the directories above
    // it, which ls then listed.
    const ws = await linkWorkspace()
    try {
      await ws.shell('ln -s missing /ram/dangling')
      const cases: [string, string][] = [
        ['/ram/nope/y', 'ENOENT'],
        ['/ram/nope/deeper/y', 'ENOENT'],
        ['/ram/dangling/y', 'ENOENT'],
        ['/ram/a.txt/y', 'ENOTDIR'],
        ['/ram/a.txt/sub/y', 'ENOTDIR'],
        ['/ram/link/y', 'ENOTDIR'],
      ]
      for (const [name, code] of cases) {
        await expect(ws.dispatch('symlink', name, [], { target: 'x' })).rejects.toMatchObject({
          code,
        })
      }
      expect([...ws.namespace.symlinkTargets().keys()].sort()).toEqual([
        '/bin',
        '/ram/dangling',
        '/ram/link',
      ])
      expect(DEC.decode((await ws.shell('ls /ram')).stdout)).toBe('a.txt\nd\ndangling\nlink\n')
    } finally {
      await ws.close()
    }
  })

  it('files a link made under a linked directory in its target', async () => {
    // Every link above the final name is followed before the op sees the
    // path, whichever surface named it. The node table filed a relative
    // `ln -s t alias/x` under the alias's own name, where no listing of the
    // directory and no read through it ever looked.
    const ws = await linkWorkspace()
    try {
      await ws.shell('mkdir /ram/e; ln -s d /ram/alias')
      await ws.dispatch('symlink', '/ram/alias/x', [], { target: 't' })
      await ws.dispatch('symlink', '/ram/e/empty', [], { target: 't' })
      expect(ws.namespace.readlink('/ram/d/x')).toBe('t')
      expect(ws.namespace.isLink('/ram/alias/x')).toBe(false)
      expect(await ws.dispatch('readlink', '/ram/alias/x')).toBe('t')
      expect(ws.namespace.readlink('/ram/e/empty')).toBe('t')
    } finally {
      await ws.close()
    }
  })

  it('refuses a link rename whose landing parent cannot hold it', async () => {
    // rename(2) resolves the destination's directory as symlink(2) does,
    // and the node table moved a link anywhere at all.
    const ws = await linkWorkspace()
    try {
      for (const [landing, code] of [
        ['/ram/nope/x', 'ENOENT'],
        ['/ram/a.txt/x', 'ENOTDIR'],
      ] as const) {
        await expect(
          ws.dispatch('rename', '/ram/link', [PathSpec.fromStrPath(landing)]),
        ).rejects.toMatchObject({ code })
        expect(ws.namespace.isLink(landing)).toBe(false)
      }
      expect(ws.namespace.readlink('/ram/link')).toBe('a.txt')
    } finally {
      await ws.close()
    }
  })
})

describe('links into hidden space', () => {
  it('are hidden with their target', async () => {
    const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      await ws.shell(
        'mkdir -p /data/secret /data/pub /data/shared; ' +
          'echo s > /data/secret/f; echo p > /data/pub/n.txt; ' +
          'ln -s /data/secret/f /data/shared/to_secret; ' +
          'ln -s ../secret /data/shared/dirlink; ' +
          'ln -s /data/pub/n.txt /data/shared/to_pub',
      )
      const bob = ws.createSession('bob', { profile: { paths: { hide: ['/data/secret'] } } })
      const gone = 'No such file or directory'
      for (const [line, out, err, code] of [
        ['ls /data/shared', 'to_pub\n', '', 0],
        ['readlink /data/shared/to_secret', '', '', 1],
        [
          'stat -c %N /data/shared/to_secret',
          '',
          `stat: cannot statx '/data/shared/to_secret': ${gone}\n`,
          1,
        ],
        ['ls /data/shared/dirlink', '', `ls: cannot access '/data/shared/dirlink': ${gone}\n`, 2],
        ['find /data/shared', '/data/shared\n/data/shared/to_pub\n', '', 0],
        [
          'rm /data/shared/to_secret',
          '',
          `rm: cannot remove '/data/shared/to_secret': ${gone}\n`,
          1,
        ],
      ] as const) {
        const result = await ws.shell(line, { sessionId: 'bob' })
        expect(
          [DEC.decode(result.stdout), DEC.decode(result.stderr), result.exitCode],
          line,
        ).toEqual([out, err, code])
      }
      await setCurrentSession(bob, async () => {
        for (const call of [
          () => ws.vfs.read('/data/shared/to_secret'),
          () => ws.vfs.readlink('/data/shared/to_secret'),
        ]) {
          await expect(call()).rejects.toMatchObject({
            code: 'ENOENT',
            virtualPath: '/data/shared/to_secret',
          })
        }
      })
      expect(DEC.decode((await ws.shell('readlink /data/shared/to_secret')).stdout)).toBe(
        '/data/secret/f\n',
      )
    } finally {
      await ws.close()
    }
  })
})

/**
 * A RAM store that keeps its listings and copies a tree in one op, as
 * OneDrive's server-side copy does. Mirrors Python's `TreeCopyRAM`.
 */
class TreeCopyRAM extends RAMVFS {
  override readonly indexTtl: number = 60
  override readonly local: boolean = false

  override dirCopy(src: PathSpec, dst: PathSpec): Promise<void> {
    const base = '/' + stripSlash(src.vfsPath)
    const landing = '/' + stripSlash(dst.vfsPath)
    for (const name of [...this.store.dirs]) {
      if (name.startsWith(base + '/')) this.store.dirs.add(landing + name.slice(base.length))
    }
    for (const [name, data] of [...this.store.files]) {
      if (name.startsWith(base + '/')) this.store.files.set(landing + name.slice(base.length), data)
    }
    return Promise.resolve()
  }
}
