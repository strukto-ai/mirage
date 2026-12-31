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
import { RAMVFS } from '../../../../vfs/ram/ram.ts'
import { FileStat, FileType, MountMode, PathSpec } from '../../../../types.ts'
import { Digest } from '../../../../stdlib/hashlib.ts'
import { Workspace } from '../../../../workspace/workspace/workspace.ts'
import { GIT } from './index.ts'
import { displaced, unchanged, withFingerprint } from './index_file.ts'
import type { RepoLocation, StagedEntry } from './types.ts'
import { toHex } from '../../../../stdlib/bytes.ts'

const INDEX = '/r/a/.git/index'
const ENTRY: StagedEntry = { oid: '0'.repeat(40), mode: 0o100644, size: 3 }

function stat(fingerprint: string | null): FileStat {
  return new FileStat({ name: 'a.txt', size: 3, type: FileType.FILE, fingerprint })
}

describe('withFingerprint', () => {
  it('lets an entry find the file unchanged by the fingerprint it kept', () => {
    const kept = withFingerprint(ENTRY, stat('1:100.000000001'))
    expect([kept.dev, kept.ino]).not.toEqual([0, 0])
    expect(unchanged(kept, stat('1:100.000000001'))).toBe(true)
    expect(unchanged(kept, stat('1:100.000000002'))).toBe(false)
  })

  it('keeps nothing for a file the mount fingerprints not', () => {
    expect(withFingerprint(ENTRY, stat(null))).toEqual({ ...ENTRY, dev: 0, ino: 0 })
    expect(unchanged(ENTRY, stat('1:100.000000001'))).toBe(false)
    expect(unchanged(withFingerprint(ENTRY, stat('x')), stat(null))).toBe(false)
  })

  it('keeps the same two numbers Python keeps', () => {
    // An index one host writes, the other reads: both take the first eight
    // bytes of the fingerprint's SHA-1 as dev and ino.
    expect(withFingerprint(ENTRY, stat('1:100.000000001'))).toMatchObject({
      dev: 0x1c236b98,
      ino: 0x703ac08a,
    })
  })
})

describe('displaced', () => {
  const at = PathSpec.fromStrPath('/r')
  const location: RepoLocation = { gitdir: at, commondir: at, worktree: at, mountRoot: at }
  it.each([
    [['d/c', 'd/e/f', 'd.c', 'da'], ['d'], ['d/c', 'd/e/f']],
    [['d', 'a'], ['d/e/f'], ['d']],
    [['d', 'd/c'], ['d', 'd/c'], []],
    [['d/c'], ['d/e'], []],
    [['a'], ['a', 'd', 'd/c'], ['d']],
  ])('names the entries of %j above or below the new of %j', (held, staged, taken) => {
    expect([...displaced(location, new Set(held), staged)]).toEqual(taken)
  })
})

type Shell = (line: string) => Promise<[number, string, string]>

/** A store whose names are text, as an object store's are. */
class TextNames extends RAMVFS {
  override readonly byteNames = false
}

/**
 * Run `body` with git, `/t` a store whose names are text and `/r/a` a
 * repository whose `main` holds a file and a folder named in a byte that is not
 * UTF-8: `plain` has neither, `file` the file alone. What a line prints reads
 * one character a byte.
 */
async function withOddNames(body: (shell: Shell, ws: Workspace) => Promise<void>): Promise<void> {
  const ws = new Workspace({ '/r': new RAMVFS(), '/t': new TextNames() }, { mode: MountMode.EXEC })
  ws.registerCli('git', GIT)
  const shell: Shell = async (line) => {
    const io = await ws.shell(line)
    const text = (bytes: Uint8Array): string => Buffer.from(bytes).toString('latin1')
    return [io.exitCode, text(io.stdout), text(io.stderr)]
  }
  try {
    const made = await shell(
      'mkdir /r/a; cd /r/a; git init -q -b main; echo a > a.txt; git add .; ' +
        "git commit -qm one; git branch plain; mkdir d; echo x > $'d/\\xff'; echo z > z.txt; " +
        "git add .; git commit -qm two; git branch file; mkdir $'e\\xff'; " +
        "echo q > $'e\\xff/q'; git add .; git commit -qm three; cd /",
    )
    expect(made).toEqual([0, '', ''])
    await body(shell, ws)
  } finally {
    await ws.close()
  }
}

describe('a name that is not UTF-8', () => {
  it('is kept and shown by its bytes', async () => {
    await withOddNames(async (shell) => {
      expect(await shell('cd /r/a; git ls-files; git status -s')).toEqual([
        0,
        'a.txt\n"d/\\377"\n"e\\377/q"\nz.txt\n',
        '',
      ])
      const edited = await shell("echo y >> $'d/\\xff'; git status -s")
      expect(edited).toEqual([0, ' M "d/\\377"\n', ''])
      const removed = await shell("git rm -q -f $'d/\\xff'; git status -s")
      expect(removed).toEqual([0, 'D  "d/\\377"\n', ''])
    })
  })

  it('is quoted in a tree and in a carried change', async () => {
    await withOddNames(async (shell) => {
      expect((await shell('cd /r/a; git cat-file -p main:d'))[1]).toMatch(/\t"\\377"\n$/)
      expect((await shell('git config core.quotepath false; git cat-file -p main:d'))[1]).toMatch(
        /\t\xff\n$/,
      )
      await shell("git config core.quotepath true; echo y >> $'d/\\xff'")
      expect(await shell('git checkout file')).toEqual([
        0,
        'M\t"d/\\377"\n',
        "Switched to branch 'file'\n",
      ])
    })
  })

  // git 2.50.1 on a disk that refuses the name.
  it.each([
    [
      'file',
      'error: unable to create file d/\xff: Invalid argument\n' +
        'fatal: unable to checkout working tree\n',
      'a.txt\nd\nz.txt\n',
    ],
    ['main', "fatal: cannot create directory at 'e\xff': Invalid argument\n", 'a.txt\nd\n'],
  ])('leaves a clone of %s behind a refused checkout', async (branch, refused, left) => {
    await withOddNames(async (shell) => {
      expect(await shell(`git clone -b ${branch} /r/a /t/a`)).toEqual([
        128,
        '',
        `Cloning into '/t/a'...\ndone.\n${refused}` +
          'warning: Clone succeeded, but checkout failed.\n' +
          "You can inspect what was checked out with 'git status'\n" +
          "and retry with 'git restore --source=HEAD :/'\n\n",
      ])
      expect(await shell('ls /t/a')).toEqual([0, left, ''])
    })
  })

  it('is named by a checkout, which goes on, and ends it for a folder', async () => {
    await withOddNames(async (shell) => {
      await shell('git clone -q -b plain /r/a /t/a; cd /t/a')
      expect(await shell('git checkout -b f origin/file')).toEqual([
        0,
        "branch 'f' set up to track 'origin/file'.\n",
        "error: unable to create file d/\xff: Invalid argument\nSwitched to a new branch 'f'\n",
      ])
      const seen = await shell('ls; git status -s')
      expect(seen).toEqual([0, 'a.txt\nd\nz.txt\n D "d/\\377"\n', ''])
      expect(await shell('git checkout -b m origin/main')).toEqual([
        128,
        '',
        "fatal: cannot create directory at 'e\xff': Invalid argument\n",
      ])
      expect(await shell('git symbolic-ref HEAD')).toEqual([0, 'refs/heads/f\n', ''])
    })
  })

  it.each([
    'git restore --source=origin/file .',
    'git restore --source=origin/file --staged --worktree .',
    'git checkout origin/file -- .',
  ])('exits 255 under %s, the rest restored', async (line) => {
    await withOddNames(async (shell) => {
      await shell('git clone -q -b plain /r/a /t/a; cd /t/a')
      expect(await shell(line)).toEqual([
        255,
        '',
        'error: unable to create file d/\xff: Invalid argument\n',
      ])
      expect(await shell('ls')).toEqual([0, 'a.txt\nd\nz.txt\n', ''])
    })
  })

  it('is stored in a commit as the Latin-1 character it is', async () => {
    // Pinned against git 2.50.1, the reflog keeping the bytes as typed.
    await withOddNames(async (shell) => {
      const [code, out, err] = await shell(
        "cd /r/a; git commit --allow-empty -m $'m\\xff' --author $'N\\xff <n@x>'",
      )
      expect([code, out.split('] ')[1]]).toEqual([0, 'm\xc3\xbf\n'])
      expect(err).toMatch(/^Warning: commit message did not conform to UTF-8\.\n/)
      const stored = await shell("git log -1 --format='%s %an'")
      expect(stored).toEqual([0, 'm\xc3\xbf N\xc3\xbf\n', ''])
      expect((await shell('git reflog -1'))[1]).toMatch(/commit: m\xff\n$/)
    })
  })
})

describe('the index file', () => {
  it('is refused in git words when it is broken', async () => {
    // Pinned against git 2.50.1.
    await withOddNames(async (shell, ws) => {
      const whole = await ws.vfs.read(INDEX)
      const broken = async (data: Uint8Array): Promise<[number, string, string]> => {
        await ws.vfs.write(INDEX, data)
        return shell('git -C /r/a status -s')
      }
      const signature = whole.slice()
      signature[0] = 0x58
      expect(await broken(signature)).toEqual([
        128,
        '',
        'error: bad signature 0x58495243\nfatal: index file corrupt\n',
      ])
      const version = whole.slice()
      version[7] = 9
      expect(await broken(version)).toEqual([
        128,
        '',
        'error: bad index version 9\nfatal: index file corrupt\n',
      ])
      const short = 'fatal: .git/index: index file smaller than expected\n'
      expect(await broken(whole.slice(0, 20))).toEqual([128, '', short])
      expect(await broken(whole.slice(0, 80))).toEqual([128, '', short])
    })
  })

  it('ends with the checksum of what is before it, with rows and with none', async () => {
    await withOddNames(async (shell, ws) => {
      for (const line of ['git add .', 'git rm -rq --cached .']) {
        expect(await shell(`cd /r/a; ${line}`)).toEqual([0, '', ''])
        const data = await ws.vfs.read(INDEX)
        const digest = new Digest('sha1')
        digest.update(data.subarray(0, -20))
        expect(toHex(data.subarray(-20))).toBe(digest.digest())
      }
      expect((await ws.vfs.read(INDEX)).length).toBe(32)
    })
  })

  it('keeps the rows nobody touched, times and all, in the order of their bytes', async () => {
    await withOddNames(async (shell, ws) => {
      // A ctime in the first row, which only git itself would write.
      const data = (await ws.vfs.read(INDEX)).slice()
      data[15] = 1
      await ws.vfs.write(INDEX, data)
      await shell('cd /r/a; echo é > é; echo b > b; git add é b')
      expect((await shell('git ls-files'))[1]).toBe(
        'a.txt\nb\n"d/\\377"\n"e\\377/q"\nz.txt\n"\\303\\251"\n',
      )
      expect([...(await ws.vfs.read(INDEX)).slice(12, 16)]).toEqual([0, 0, 0, 1])
    })
  })
})
