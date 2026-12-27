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

import { execFileSync } from 'node:child_process'
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import type { CallerDispatchFn } from '../../../../context/session_context.ts'
import { IOResult } from '../../../../io/types.ts'
import { SessionProfile } from '../../../../policy/profile.ts'
import { readers } from '../../../../test-utils.ts'
import { DEFAULT_VISIBILITY, FileStat, FileType, MountMode, PathSpec } from '../../../../types.ts'
import { classifyPaths } from '../../../../utils/hidden.ts'
import { rstripSlash } from '../../../../utils/slash.ts'
import { RAMVFS } from '../../../../vfs/ram/ram.ts'
import { Files } from '../../../../workspace/files.ts'
import { Workspace } from '../../../../workspace/workspace/workspace.ts'
import { GITLINK_MODE, REGULAR_MODE, SYMLINK_MODE } from './constants.ts'
import { GIT } from './index.ts'
import {
  blockingAncestor,
  ensureDir,
  LeadingDirs,
  lstat,
  readNames,
  readOptional,
  refuseMount,
  removeEmptyParents,
  removeTree,
  restoreEntry,
} from './io.ts'
import { blockingRef } from './refs.ts'
import { answers, FOLDERS, written, type Answer } from '../../../../../tests/fixtures/git_lines.ts'

const BUILDER = fileURLToPath(
  new URL('../../../../../../../../integ/fixtures/git/build.sh', import.meta.url),
)
const DEC = new TextDecoder()

let tmp: string
let fixture: string
const roots: string[] = []

// The fixture is built once and each harness copies it. A build runs 15 git
// commands in one blocking call, and its repack fsyncs three files: on a busy
// runner that wait can hold a test past its 5 s.
beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), 'mirage-git-mutate-'))
  fixture = join(tmp, 'fixture')
  execFileSync('bash', [BUILDER, fixture], { stdio: 'ignore' })
})

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function walkDisk(root: string, base = root): string[] {
  const out: string[] = []
  for (const entry of readdirSync(root)) {
    const full = join(root, entry)
    if (statSync(full).isDirectory()) out.push(...walkDisk(full, base))
    else out.push(relative(base, full).split(sep).join('/'))
  }
  return out
}

/** Every file under a mounted directory, as repository-relative paths. */
async function walkMount(dispatch: Files, root: string, base = root): Promise<string[]> {
  const out: string[] = []
  for (const entry of await readNames(dispatch, PathSpec.fromStrPath(root))) {
    const name = rstripSlash(entry).split('/').pop() ?? ''
    if (name === '') continue
    const full = `${root}/${name}`
    const data = await readOptional(dispatch, PathSpec.fromStrPath(full))
    if (data === null) out.push(...(await walkMount(dispatch, full, base)))
    else out.push(full.slice(base.length + 1))
  }
  return out
}

interface Harness {
  ws: Workspace
  dispatch: Files
  repo: string
  run(line: string): Promise<[number, string, string]>
  /** The bytes at a mount path, null when nothing is there. */
  read(path: string): Promise<Uint8Array | null>
  /** Copy the mount back to disk so the real binary can read what mirage wrote. */
  drain(): Promise<string>
}

/**
 * A workspace holding the fixture repository, copied into a RAM mount.
 *
 * `prepare` runs against the repository on disk, before the copy, so a test
 * needing a shape only the real binary can build (packed refs, an unmerged
 * index) starts from one git itself wrote rather than from bytes this file
 * hand-rolled.
 */
async function harness(prepare?: (repo: string) => void, nested?: string): Promise<Harness> {
  const repo = mkdtempSync(join(tmp, 'repo-'))
  roots.push(repo)
  cpSync(fixture, repo, { recursive: true, preserveTimestamps: true })
  prepare?.(repo)

  const ram = new RAMVFS()
  // `nested` mounts a second VFS inside the repository, which is the
  // one shape a verb cannot rename: its keys live in another VFS, so
  // the backend holding the parent path cannot carry them along.
  const mounts: Record<string, RAMVFS> = { '/repo': ram }
  if (nested !== undefined) {
    const child = new RAMVFS()
    mounts[nested] = child
  }
  const ws = new Workspace(mounts, {
    mode: MountMode.WRITE,
  })
  const dispatch = ws.vfs
  // A mount's ancestors read as existing directories the moment the child is
  // mounted, so `ensureDir` stops at one and the parent backend never gets the
  // key. Created directly here, before anything is copied in.
  if (nested !== undefined) {
    const parts = nested.slice('/repo/'.length).split('/').slice(0, -1)
    for (let n = 1; n <= parts.length; n += 1) {
      await ws.dispatch('mkdir', `/repo/${parts.slice(0, n).join('/')}`)
    }
  }
  for (const rel of walkDisk(repo)) {
    const target = `/repo/${rel}`
    await ensureDir(dispatch, PathSpec.fromStrPath(target).parent)
    await ws.dispatch('write', target, [new Uint8Array(readFileSync(join(repo, rel)))])
    await ws.dispatch('setattr', target, [], { mode: statSync(join(repo, rel)).mode })
  }
  ws.registerCli('git', GIT)

  return {
    ws,
    dispatch,
    repo,
    async run(line: string) {
      const result = await ws.shell(`git -C /repo ${line}`)
      return [result.exitCode, DEC.decode(result.stdout), DEC.decode(result.stderr)]
    },
    read: (path) => readOptional(dispatch, PathSpec.fromStrPath(path)),
    async drain() {
      // The real binary is the reader of record: a mutation that produced a
      // repository git itself cannot make sense of has not worked, however
      // plausible mirage's own status output looks.
      const out = mkdtempSync(join(tmp, 'drain-'))
      roots.push(out)
      for (const rel of await walkMount(dispatch, '/repo')) {
        const data = await readOptional(dispatch, PathSpec.fromStrPath(`/repo/${rel}`))
        if (data === null) continue
        mkdirSync(dirname(join(out, rel)), { recursive: true })
        writeFileSync(join(out, rel), data)
      }
      return out
    },
  }
}

function git(repo: string, args: string[]): string {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' })
}

/** Leave one staged path unmerged, its stages all holding the blob it has. */
function conflictIndex(repo: string, path: string, stages: number[] = [1, 2, 3]): void {
  const blob = git(repo, ['rev-parse', `:${path}`]).trim()
  // A merge replaces the stage-0 entry rather than sitting beside it, and
  // `--index-info` removes one only when told to, so the zero id goes first.
  // Left in, the path reads as staged and unmerged at once, which is a state
  // no merge produces and which hides every refusal that reads stage 0.
  const lines = [
    `0 ${'0'.repeat(40)}\t${path}`,
    ...stages.map((stage) => `100644 ${blob} ${String(stage)}\t${path}`),
  ]
  execFileSync('git', ['-C', repo, 'update-index', '--index-info'], {
    input: `${lines.join('\n')}\n`,
  })
}

/**
 * Record a gitlink at a path and commit it, with content under the name.
 *
 * It points at this repository's own HEAD so the commit it names resolves
 * here: an ordinary submodule's does not, and the two failure modes differ.
 */
function gitlinkIndex(repo: string, path: string): void {
  const head = git(repo, ['rev-parse', 'HEAD']).trim()
  mkdirSync(join(repo, path), { recursive: true })
  writeFileSync(join(repo, path, 'keep.md'), 'keep\n')
  execFileSync('git', [
    '-C',
    repo,
    'update-index',
    '--add',
    '--cacheinfo',
    `160000,${head},${path}`,
  ])
  execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'gitlink'], { stdio: 'ignore' })
}

/**
 * Write a branch whose tree records a gitlink, leaving HEAD and the index as
 * they were.
 *
 * A branch switch onto a gitlink is only reachable while the current branch
 * does not carry one, so the index is put back where it was afterwards.
 * `files` are regular files the branch records beside it.
 */
function gitlinkBranch(
  repo: string,
  branch: string,
  path: string,
  files: readonly string[] = [],
): void {
  const head = git(repo, ['rev-parse', 'HEAD']).trim()
  const blob = execFileSync('git', ['-C', repo, 'hash-object', '-w', '--stdin'], {
    input: 'beside\n',
    encoding: 'utf8',
  }).trim()
  for (const cached of [`160000,${head},${path}`, ...files.map((f) => `100644,${blob},${f}`)]) {
    execFileSync('git', ['-C', repo, 'update-index', '--add', '--cacheinfo', cached])
  }
  const tree = git(repo, ['write-tree']).trim()
  const commit = git(repo, ['commit-tree', tree, '-p', head, '-m', 'gitlink']).trim()
  git(repo, ['update-ref', `refs/heads/${branch}`, commit])
  git(repo, ['reset', '-q', '--mixed', head])
}

/** Write into the mount, which is where the verbs under test read from. */
async function write(h: Harness, path: string, text: string): Promise<void> {
  const target = `/repo/${path}`
  await ensureDir(h.dispatch, PathSpec.fromStrPath(target).parent)
  await h.ws.dispatch('write', target, [new TextEncoder().encode(text)])
}

/** Make a branch that holds one file main does not, then leave it. */
async function branchHolding(h: Harness, name: string, path: string, text: string): Promise<void> {
  await h.run(`checkout -b ${name}`)
  await write(h, path, text)
  await h.run('add -A')
  await h.run(`commit -m ${name}`)
  await h.run('checkout main')
}

/**
 * A repository of its own at `sub` with one commit, or with HEAD on a branch
 * that has none yet when told so.
 */
function embedded(repo: string, checkedOut = true): void {
  const sub = join(repo, 'sub')
  mkdirSync(sub)
  execFileSync('git', ['-C', sub, 'init', '-q'])
  writeFileSync(join(sub, 'in.txt'), 'inner\n')
  const who = ['-C', sub, '-c', 'user.name=a', '-c', 'user.email=a@b']
  execFileSync('git', [...who, 'add', '.'])
  execFileSync('git', [...who, 'commit', '-qm', 'inner'])
  if (!checkedOut) execFileSync('git', ['-C', sub, 'checkout', '-q', '--orphan', 'unborn'])
}

describe('git add', () => {
  it('stages an edit, and the real binary agrees', async () => {
    const h = await harness()
    await write(h, 'letters.txt', 'edited\n')
    expect(await h.run('add -A')).toEqual([0, '', ''])
    expect(git(await h.drain(), ['status', '--porcelain'])).toBe('M  letters.txt\n')
  })

  it('stages a new file', async () => {
    const h = await harness()
    await write(h, 'fresh.txt', 'x\n')
    await h.run('add fresh.txt')
    expect(git(await h.drain(), ['status', '--porcelain'])).toBe('A  fresh.txt\n')
  })

  it('stages a deletion', async () => {
    const h = await harness()
    await h.ws.dispatch('unlink', '/repo/numbers.txt')
    await h.run('add -A')
    expect(git(await h.drain(), ['status', '--porcelain'])).toBe('D  numbers.txt\n')
  })

  it('refuses an ignored path named outright', async () => {
    const h = await harness()
    await write(h, '.gitignore', '*.log\n')
    await write(h, 'debug.log', 'x\n')
    const [code, , err] = await h.run('add debug.log')
    expect(code).toBe(1)
    expect(err.startsWith('The following paths are ignored by one of your .gitignore')).toBe(true)
  })

  it('stages an ignored path under -f', async () => {
    const h = await harness()
    await write(h, '.gitignore', '*.log\n')
    await write(h, 'debug.log', 'x\n')
    expect((await h.run('add -f debug.log'))[0]).toBe(0)
    expect(git(await h.drain(), ['status', '--porcelain'])).toContain('A  debug.log')
  })

  it.each(['add -f .', 'add -A -f'])(
    'stages what an ignored directory holds under %s',
    async (line) => {
      const h = await harness()
      await write(h, '.gitignore', 'build/\n*.log\n')
      await write(h, 'build/out.o', 'x\n')
      await write(h, 'build/lib/.git/HEAD', 'ref: refs/heads/main\n')
      await write(h, 'debug.log', 'x\n')
      expect((await h.run(line))[0]).toBe(0)
      const status = git(await h.drain(), ['status', '--porcelain'])
      expect(status).toContain('A  build/out.o')
      expect(status).toContain('A  debug.log')
      expect(status).not.toContain('.git/HEAD')
    },
  )

  // git 2.47.3: the repository's HEAD commit at mode 160000, never its files,
  // and the warning with its advice on stderr.
  it('stages an embedded repository as a gitlink', async () => {
    const h = await harness((repo) => {
      embedded(repo)
    })
    const head = git(join(h.repo, 'sub'), ['rev-parse', 'HEAD']).trim()
    const [code, , err] = await h.run('add -A')
    expect(code).toBe(0)
    expect(err).toMatch(
      /^warning: adding embedded git repository: sub\nhint: You've added another git repository inside your current repository\.\n/,
    )
    const index = git(await h.drain(), ['ls-files', '-s'])
    expect(index).toContain(`160000 ${head} 0\tsub\n`)
    expect(index).not.toContain('sub/in.txt')
    expect(await h.run('add sub/in.txt')).toEqual([
      128,
      '',
      "fatal: Pathspec 'sub/in.txt' is in submodule 'sub'\n",
    ])
    await write(h, 'sub/in.txt', 'more\n')
    const [, out] = await h.run('status')
    expect(out).toContain('\tnew file:   sub\n')
    expect(out).toContain('\tmodified:   sub (modified content)\n')
    const args = ['diff', '--numstat', '--stat', '-p', '--', 'sub']
    const expected = git(await h.drain(), args)
    expect(await h.run(args.join(' '))).toEqual([0, expected, ''])
    expect(await h.run('diff -w --exit-code --numstat --stat -p -- sub')).toEqual([1, expected, ''])
  })

  // git 2.47.3: `m` for modified content and `?` for untracked content alone
  // in short status, `M` in porcelain; a gitlink whose directory is gone is
  // staged as deleted.
  it('names what changed in a gitlink in short status', async () => {
    const h = await harness((repo) => {
      embedded(repo)
    })
    expect((await h.run('add -A'))[0]).toBe(0)
    expect((await h.run('commit -qm sub'))[0]).toBe(0)
    await write(h, 'sub/u.txt', 'u\n')
    expect((await h.run('status -s'))[1]).toBe(' ? sub\n')
    expect((await h.run('status --porcelain'))[1]).toBe(' M sub\n')
    expect((await h.run('status -s -uno'))[1]).toBe('')
    await write(h, 'sub/in.txt', 'more\n')
    expect((await h.run('status -s'))[1]).toBe(' m sub\n')
    expect((await h.ws.shell('rm -rf /repo/sub')).exitCode).toBe(0)
    expect(await h.run('add -A')).toEqual([0, '', ''])
    expect(git(await h.drain(), ['ls-files'])).not.toContain('sub')
  })

  // git 2.47.3: naming the gitlink stages nothing, a path inside it is
  // refused, `-A` leaves what it holds alone, and status says nothing.
  it('keeps the files of a gitlink with no repository there out', async () => {
    const h = await harness((repo) => {
      embedded(repo)
    })
    const head = git(join(h.repo, 'sub'), ['rev-parse', 'HEAD']).trim()
    expect((await h.run('add -A'))[0]).toBe(0)
    expect((await h.run('commit -qm sub'))[0]).toBe(0)
    expect((await h.ws.shell('rm -rf /repo/sub/.git')).exitCode).toBe(0)
    await write(h, 'sub/file', 'x\n')
    expect((await h.run('add sub'))[0]).toBe(0)
    expect(await h.run('add sub/file')).toEqual([
      128,
      '',
      "fatal: Pathspec 'sub/file' is in submodule 'sub'\n",
    ])
    expect((await h.run('add -A'))[0]).toBe(0)
    expect((await h.run('status --porcelain'))[1]).toBe('')
    const index = git(await h.drain(), ['ls-files', '-s'])
    expect(index).toContain(`160000 ${head} 0\tsub\n`)
    expect(index).not.toContain('sub/file')
  })

  it('refuses an ignored embedded repository named outright', async () => {
    const h = await harness((repo) => {
      embedded(repo)
      writeFileSync(join(repo, '.gitignore'), 'sub/\n')
    })
    const [code, , err] = await h.run('add sub')
    expect(code).toBe(1)
    expect(
      err.startsWith('The following paths are ignored by one of your .gitignore files:\nsub\n'),
    ).toBe(true)
  })

  it('refuses an embedded repository without a commit', async () => {
    const h = await harness((repo) => {
      embedded(repo, false)
      writeFileSync(join(repo, 'fresh.txt'), 'x\n')
    })
    expect(await h.run('add -A')).toEqual([
      128,
      '',
      "error: 'sub/' does not have a commit checked out\nfatal: adding files failed\n",
    ])
    expect(git(await h.drain(), ['status', '--porcelain'])).toContain('?? fresh.txt')
  })

  // git 2.47.3: a link, even to a directory, or a file standing where a gitlink
  // was is staged in its place, `T` in short status.
  it('stages what replaces a gitlink as a type change', async () => {
    const h = await harness((repo) => {
      embedded(repo)
    })
    expect((await h.run('add -A'))[0]).toBe(0)
    expect((await h.run('commit -qm sub'))[0]).toBe(0)
    const line = 'mkdir /repo/d && rm -rf /repo/sub && ln -s d /repo/sub'
    expect((await h.ws.shell(line)).exitCode).toBe(0)
    expect(await h.run('add sub')).toEqual([0, '', ''])
    expect((await h.run('status -s'))[1]).toBe('T  sub\n')
  })

  it('says what it did not do with no pathspec', async () => {
    const h = await harness()
    const [code, , err] = await h.run('add')
    expect(code).toBe(0)
    expect(err.startsWith('Nothing specified, nothing added.')).toBe(true)
  })

  it('under -u stages only what the pathspec covers', async () => {
    // Without the pathspec this restages every tracked file, which is how
    // an unrelated edit ends up in the next commit.
    const h = await harness()
    await write(h, 'letters.txt', 'edited\n')
    await write(h, 'docs/readme.md', 'edited\n')
    expect(await h.run('add -u docs')).toEqual([0, '', ''])
    const drained = await h.drain()
    expect(git(drained, ['diff', '--cached', '--name-only'])).toBe('docs/readme.md\n')
  })

  it('under -u stages a removal only under the pathspec', async () => {
    const h = await harness()
    await h.ws.dispatch('unlink', '/repo/letters.txt')
    await h.ws.dispatch('unlink', '/repo/docs/readme.md')
    await h.run('add -u docs')
    const drained = await h.drain()
    expect(git(drained, ['diff', '--cached', '--name-only'])).toBe('docs/readme.md\n')
  })

  it('under -u refuses a pathspec that names nothing', async () => {
    const h = await harness()
    const [code, , err] = await h.run('add -u nosuch')
    expect(code).toBe(128)
    expect(err).toBe("fatal: pathspec 'nosuch' did not match any files\n")
  })

  it('under -u refuses a pathspec that names only an untracked file', async () => {
    // It is there, so the pathspec is not the problem: -u restages what the
    // index holds, and the index has never heard of this one.
    const h = await harness()
    await write(h, 'fresh.txt', 'x\n')
    const [code, , err] = await h.run('add -u fresh.txt')
    expect(code).toBe(128)
    expect(err).toBe("error: pathspec 'fresh.txt' did not match any file(s) known to git\n")
  })

  it('refuses a pathspec that matches nothing', async () => {
    const h = await harness()
    const [code, , err] = await h.run('add nosuch.txt')
    expect(code).toBe(128)
    expect(err).toBe("fatal: pathspec 'nosuch.txt' did not match any files\n")
  })
})

/** Deny every read of one path, as a coded policy does. */
function seal(h: Harness, path: string): void {
  h.ws.policies.add({
    preVfs: (ctx) =>
      ctx.call.name === 'read' && ctx.path.virtual === path
        ? { kind: 'deny', reason: 'sealed' }
        : null,
  })
}

const ignored = (path: string): string =>
  `The following paths are ignored by one of your .gitignore files:\n${path}\n` +
  'hint: Use -f if you really want to add them.\n' +
  'hint: Disable this message with "git config set advice.addIgnoredFile false"\n'

// The ignore rules at the top of `FOLDERS`, the line, its answer, what it leaves
// staged and what differs from that (git 2.50.1).
const IGNORES: [string, string, Answer, string, string][] = [
  ['u/', 'add u/n.txt', [1, '', ignored('u')], '', 'K/A.TXT a.txt b.md d/a.txt d/e/a.txt'],
  [
    'u/',
    'add u new.txt',
    [1, '', ignored('u')],
    'A new.txt',
    'K/A.TXT a.txt b.md d/a.txt d/e/a.txt',
  ],
  [
    'u/',
    "add 'u/*'",
    [128, '', "fatal: pathspec 'u/*' did not match any files\n"],
    '',
    'K/A.TXT a.txt b.md d/a.txt d/e/a.txt',
  ],
  [
    'u/',
    'add u/nosuch',
    [128, '', "fatal: pathspec 'u/nosuch' did not match any files\n"],
    '',
    'K/A.TXT a.txt b.md d/a.txt d/e/a.txt',
  ],
  ['u/', 'add -f u/n.txt', [0, '', ''], 'A u/n.txt', 'K/A.TXT a.txt b.md d/a.txt d/e/a.txt'],
  [
    'u/',
    'add .',
    [0, '', ''],
    'A .gitignore M K/A.TXT M a.txt M b.md M d/a.txt M d/e/a.txt A new.txt',
    '',
  ],
  ['v/', 'add u/v/n.md', [1, '', ignored('u/v')], '', 'K/A.TXT a.txt b.md d/a.txt d/e/a.txt'],
  [
    'u/*\\n!u/n.txt',
    'add .',
    [0, '', ''],
    'A .gitignore M K/A.TXT M a.txt M b.md M d/a.txt M d/e/a.txt A new.txt A u/n.txt',
    '',
  ],
  [
    'u/*\\n!u/n.txt',
    'add u/n.txt',
    [0, '', ''],
    'A u/n.txt',
    'K/A.TXT a.txt b.md d/a.txt d/e/a.txt',
  ],
  [
    'u/*\\n!u/n.txt',
    'add u/v/n.md',
    [1, '', ignored('u/v')],
    '',
    'K/A.TXT a.txt b.md d/a.txt d/e/a.txt',
  ],
  ['d/', 'add d/a.txt', [1, '', ignored('d')], 'M d/a.txt', 'K/A.TXT a.txt b.md d/e/a.txt'],
  [
    '*.txt',
    'add -A',
    [0, '', ''],
    'A .gitignore M K/A.TXT M a.txt M b.md M d/a.txt M d/e/a.txt A u/v/n.md',
    '',
  ],
  [
    'new.txt',
    "add new.txt ':!new.txt' a.txt",
    [1, '', ignored('new.txt')],
    'M a.txt',
    'K/A.TXT b.md d/a.txt d/e/a.txt',
  ],
]

describe('git add and the ignore files', () => {
  it.each(IGNORES)('under %j: %s', async (rules, line, answer, staged, left) => {
    const setup = `${FOLDERS} && printf '${rules}\\n' > .gitignore`
    expect(await written(setup, line)).toEqual([answer, staged, left])
  })

  // A rule below the top of the tree, which once staged what it covers.
  it.each(['add .', 'add -A', 'add u', "add 'u/*'"])('keeps to a nested one: %s', async (line) => {
    const [, staged] = await written(`${FOLDERS} && echo n.md > u/.gitignore`, line)
    expect(staged).toContain('u/n.txt')
    expect(staged).not.toContain('u/v/n.md')
  })

  it('takes a path with nothing to stage for no mistake', async () => {
    const lines = ['add E', 'add E/nosuch', 'add .git/config', 'add link/a.txt']
    const told = await answers(`${FOLDERS} && mkdir E && ln -s d link`, lines)
    expect(Object.values(told)).toEqual([
      [0, '', ''],
      [128, '', "fatal: pathspec 'E/nosuch' did not match any files\n"],
      [0, '', ''],
      [128, '', "fatal: pathspec 'link/a.txt' is beyond a symbolic link\n"],
    ])
  })
})

describe('an unreadable file', () => {
  it.each([
    ['letters.txt', 'updating'],
    ['fresh.txt', 'adding'],
  ])('refuses add %s in git words', async (name, verb) => {
    const h = await harness()
    await write(h, name, 'new\n')
    seal(h, `/repo/${name}`)
    expect(await h.run(`add ${name}`)).toEqual([
      128,
      '',
      `error: open("${name}"): Permission denied\n` +
        `error: unable to index file '${name}'\n` +
        `fatal: ${verb} files failed\n`,
    ])
  })

  it('refuses commit -a in git words', async () => {
    const h = await harness()
    await write(h, 'letters.txt', 'new\n')
    seal(h, '/repo/letters.txt')
    expect(await h.run('commit -a -m x')).toEqual([
      128,
      '',
      'error: open("letters.txt"): Permission denied\n' +
        "error: unable to index file 'letters.txt'\n" +
        'fatal: updating files failed\n',
    ])
  })

  it('refuses diff in git words', async () => {
    const h = await harness()
    await write(h, 'letters.txt', 'new\n')
    seal(h, '/repo/letters.txt')
    const [code, , err] = await h.run('diff')
    expect(code).toBe(128)
    expect(err).toBe(
      'error: open("letters.txt"): Permission denied\nfatal: cannot hash letters.txt\n',
    )
  })
})

describe('git add -v', () => {
  it('names each change in git order', async () => {
    // Paths the index already held come first, in index order and a removal
    // among them, then new ones; pinned against git 2.50.
    const h = await harness()
    await write(h, 'letters.txt', 'edited\n')
    await h.ws.dispatch('unlink', '/repo/numbers.txt')
    await write(h, 'aa.txt', 'new\n')
    expect(await h.run('add -v -A')).toEqual([
      0,
      "add 'letters.txt'\nremove 'numbers.txt'\nadd 'aa.txt'\n",
      '',
    ])
  })

  it('names nothing restaged unchanged', async () => {
    const h = await harness()
    await write(h, 'letters.txt', 'edited\n')
    await h.run('add letters.txt')
    expect(await h.run('add --verbose letters.txt')).toEqual([0, '', ''])
  })
})

describe('git reset', () => {
  it('unstages quietly under -q', async () => {
    const h = await harness()
    await write(h, 'letters.txt', 'edited\n')
    await h.run('add -A')
    expect(await h.run('reset -q')).toEqual([0, '', ''])
    expect(git(await h.drain(), ['status', '--porcelain'])).toBe(' M letters.txt\n')
  })

  it('unstages an edit but keeps it in the working tree', async () => {
    const h = await harness()
    await write(h, 'letters.txt', 'edited\n')
    await h.run('add -A')
    const [code, out] = await h.run('reset')
    expect(code).toBe(0)
    expect(out).toBe('Unstaged changes after reset:\nM\tletters.txt\n')
    const drained = await h.drain()
    expect(git(drained, ['status', '--porcelain'])).toBe(' M letters.txt\n')
    expect(readFileSync(join(drained, 'letters.txt'), 'utf8')).toBe('edited\n')
  })

  it('says nothing on a clean tree', async () => {
    const h = await harness()
    expect(await h.run('reset')).toEqual([0, '', ''])
  })

  it('turns a staged new file back into an untracked one', async () => {
    const h = await harness()
    await write(h, 'fresh.txt', 'x\n')
    await h.run('add -A')
    await h.run('reset')
    expect(git(await h.drain(), ['status', '--porcelain'])).toBe('?? fresh.txt\n')
  })

  it('unstages only the named path', async () => {
    const h = await harness()
    await write(h, 'letters.txt', 'edited\n')
    await write(h, 'numbers.txt', 'also edited\n')
    await h.run('add -A')
    await h.run('reset letters.txt')
    expect(git(await h.drain(), ['status', '--porcelain'])).toBe(' M letters.txt\nM  numbers.txt\n')
  })

  it('refuses a pathspec that matches nothing', async () => {
    // Selecting nothing used to unstage nothing and exit 0, which reads to a
    // script as "the index was reset".
    const h = await harness()
    const [code, , err] = await h.run('reset nosuch.txt')
    expect(code).toBe(128)
    expect(err).toBe(
      "fatal: ambiguous argument 'nosuch.txt': unknown revision or path not " +
        "in the working tree.\nUse '--' to separate paths from revisions, " +
        "like this:\n'git <command> [<revision>...] -- [<file>...]'\n",
    )
  })

  it('resets nothing for an untracked path', async () => {
    // It stands in the working tree, so git takes it for a path, and there is
    // nothing to put back for it (git 2.50.1).
    const h = await harness()
    await write(h, 'fresh.txt', 'x\n')
    expect(await h.run('reset fresh.txt')).toEqual([0, '', ''])
  })

  it('takes a revision before paths for what they go back to', async () => {
    const h = await harness()
    expect(await h.run('reset -q HEAD~1 -- numbers.txt')).toEqual([0, '', ''])
    expect((await h.run('diff --cached --name-only'))[1]).toBe('numbers.txt\n')
  })

  it('says which feature is missing for a revision operand', async () => {
    // Real git resets the index to the named commit. This build does not, and
    // "unknown revision" would be a lie about a revision it resolves.
    const h = await harness()
    const [code, , err] = await h.run('reset HEAD~1')
    expect(code).toBe(128)
    expect(err).toBe("fatal: cannot reset to 'HEAD~1': this build does not move HEAD\n")
  })
})

describe('git commit', () => {
  it('stages tracked changes but no new file under -a', async () => {
    const h = await harness()
    await write(h, 'letters.txt', 'edited\n')
    await h.ws.dispatch('unlink', '/repo/numbers.txt')
    await write(h, 'fresh.txt', 'x\n')
    const [code, out] = await h.run('commit -a -m both')
    expect(code).toBe(0)
    expect(out.split('\n').slice(1).join('\n')).toBe(
      ' 2 files changed, 1 insertion(+), 6 deletions(-)\n delete mode 100644 numbers.txt\n',
    )
    expect(git(await h.drain(), ['status', '--porcelain'])).toBe('?? fresh.txt\n')
  })

  it('refuses paths with -a the way git does', async () => {
    const h = await harness()
    expect(await h.run('commit -a -m x letters.txt')).toEqual([
      128,
      '',
      "fatal: paths 'letters.txt ...' with -a does not make sense\n",
    ])
  })

  it('refuses paths without -a rather than committing everything', async () => {
    const h = await harness()
    await write(h, 'letters.txt', 'edited\n')
    await h.run('add -A')
    const [code, , err] = await h.run('commit -m x letters.txt')
    expect(code).toBe(128)
    expect(err.startsWith("fatal: cannot commit 'letters.txt' alone")).toBe(true)
    expect(git(await h.drain(), ['log', '--format=%s', '-1'])).toBe('add two\n')
  })

  it('summarizes a move as a rename', async () => {
    const h = await harness()
    await h.run('mv numbers.txt count.txt')
    const [, out] = await h.run('commit -m moved')
    expect(out.split('\n').slice(1).join('\n')).toBe(
      ' 1 file changed, 0 insertions(+), 0 deletions(-)\n rename numbers.txt => count.txt (100%)\n',
    )
  })

  it('refuses a core.quotePath git cannot read', async () => {
    const h = await harness((repo) => git(repo, ['config', 'core.quotePath', 'junk']))
    expect(await h.run('status')).toEqual([
      128,
      '',
      "fatal: bad boolean config value 'junk' for 'core.quotepath'\n",
    ])
  })

  it.each(['[Core]\n\tBare = yes\n', '[core]\n\tbare = 1\n'])(
    'reads core.bare as git does in %j',
    async (spelling) => {
      const h = await harness((repo) => {
        appendFileSync(join(repo, '.git', 'config'), spelling)
      })
      expect(await h.run('status')).toEqual([
        128,
        '',
        'fatal: this operation must be run in a work tree\n',
      ])
      expect(await h.run('add -A')).toEqual([
        128,
        '',
        'fatal: this operation must be run in a work tree\n',
      ])
    },
  )

  it('refuses every verb over a core.bare git cannot read', async () => {
    const h = await harness((repo) => {
      appendFileSync(join(repo, '.git', 'config'), '[core]\n\tbare = maybe\n\tbare = false\n')
    })
    const refusal = "fatal: bad boolean config value 'maybe' for 'core.bare'\n"
    expect(await h.run('log --oneline -1')).toEqual([128, '', refusal])
    expect(await h.run('--work-tree=. status')).toEqual([128, '', refusal])
  })

  it('records the index, and git reads the commit back', async () => {
    const h = await harness()
    await write(h, 'letters.txt', 'edited\n')
    await h.run('add -A')
    const [code, out] = await h.run("commit -m 'a change'")
    expect(code).toBe(0)
    expect(out).toMatch(/^\[main [0-9a-f]{7}] a change\n/)
    const drained = await h.drain()
    expect(git(drained, ['log', '--format=%s', '-1'])).toBe('a change\n')
    expect(git(drained, ['status', '--porcelain'])).toBe('')
  })

  it('reports the diffstat git reports', async () => {
    const h = await harness()
    await write(h, 'fresh.txt', 'one\ntwo\n')
    await h.run('add -A')
    const [, out] = await h.run("commit -m 'add fresh'")
    expect(out).toContain(' 1 file changed, 2 insertions(+)')
    expect(out).toContain(' create mode 100644 fresh.txt')
  })

  it('counts a binary file as changed but zero lines, like git', async () => {
    // Pinned against git 2.37: NUL in the first 8000 bytes makes the blob
    // binary, and binary blobs contribute files but never line counts.
    const h = await harness()
    await h.ws.dispatch('write', '/repo/blob.bin', [new Uint8Array([65, 0, 66, 0, 67])])
    await h.run('add -A')
    const [, out] = await h.run("commit -m 'add binary'")
    expect(out).toContain(' 1 file changed, 0 insertions(+), 0 deletions(-)')
    expect(out).toContain(' create mode 100644 blob.bin')
  })

  it('drops the deletions clause in a mixed text and binary commit', async () => {
    const h = await harness()
    await write(h, 'text.txt', 'x\ny\nz\n')
    await h.ws.dispatch('write', '/repo/blob.bin', [new Uint8Array([68, 0, 69])])
    await h.run('add -A')
    const [, out] = await h.run("commit -m 'mixed'")
    expect(out).toContain(' 2 files changed, 3 insertions(+)\n')
  })

  it('refuses without a message', async () => {
    const h = await harness()
    const [code, , err] = await h.run('commit')
    expect(code).toBe(128)
    expect(err).toBe('fatal: no commit message supplied (mirage has no editor to open; pass -m)\n')
  })

  it('prints the status report when there is nothing to commit', async () => {
    const h = await harness()
    const [code, out] = await h.run("commit -m 'nothing'")
    expect(code).toBe(1)
    expect(out).toBe('On branch main\nnothing to commit, working tree clean\n')
  })

  it('honours --author', async () => {
    const h = await harness()
    await write(h, 'fresh.txt', 'x\n')
    await h.run('add -A')
    await h.run("commit -m 'authored' --author 'Someone <someone@example.com>'")
    expect(git(await h.drain(), ['log', '--format=%an <%ae>', '-1'])).toBe(
      'Someone <someone@example.com>\n',
    )
  })

  it('commits a nested path so the tree nests', async () => {
    const h = await harness()
    await write(h, 'deep/inner/leaf.txt', 'x\n')
    await h.run('add -A')
    await h.run("commit -m 'nested'")
    const drained = await h.drain()
    expect(git(drained, ['ls-tree', '-r', '--name-only', 'HEAD'])).toContain('deep/inner/leaf.txt')
    expect(git(drained, ['status', '--porcelain'])).toBe('')
  })
})

describe('git checkout', () => {
  it('switches branches and moves the working tree', async () => {
    const h = await harness()
    const [code, , err] = await h.run('checkout topic')
    expect(code).toBe(0)
    expect(err).toBe("Switched to branch 'topic'\n")
    const drained = await h.drain()
    expect(git(drained, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('topic\n')
    expect(git(drained, ['status', '--porcelain'])).toBe('')
  })

  it('says so when already there', async () => {
    const h = await harness()
    expect((await h.run('checkout main'))[2]).toBe("Already on 'main'\n")
  })

  it('creates and switches in one step', async () => {
    const h = await harness()
    const [code, , err] = await h.run('checkout -b shiny')
    expect(code).toBe(0)
    expect(err).toBe("Switched to a new branch 'shiny'\n")
    expect(git(await h.drain(), ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('shiny\n')
  })

  it('refuses to create one that exists', async () => {
    const h = await harness()
    const [code, , err] = await h.run('checkout -b topic')
    expect(code).toBe(128)
    expect(err).toBe("fatal: a branch named 'topic' already exists\n")
  })

  it('refuses an unknown target', async () => {
    const h = await harness()
    const [code, , err] = await h.run('checkout nosuchthing')
    expect(code).toBe(1)
    expect(err).toBe("error: pathspec 'nosuchthing' did not match any file(s) known to git\n")
  })

  it('creates at a start point when one is given', async () => {
    // The operand is the whole point of the form: without it every commit
    // after the switch lands on the wrong history.
    const h = await harness()
    const older = git(h.repo, ['rev-parse', 'HEAD~1']).trim()
    const [code, , err] = await h.run('checkout -b older HEAD~1')
    expect(code).toBe(0)
    expect(err).toBe("Switched to a new branch 'older'\n")
    expect(git(await h.drain(), ['rev-parse', 'older']).trim()).toBe(older)
  })

  it('creates at HEAD when no start point is given', async () => {
    const h = await harness()
    const head = git(h.repo, ['rev-parse', 'HEAD']).trim()
    expect((await h.run('checkout -b shiny'))[0]).toBe(0)
    expect(git(await h.drain(), ['rev-parse', 'shiny']).trim()).toBe(head)
  })

  it('refuses a start point that is not a commit', async () => {
    const h = await harness()
    const [code, , err] = await h.run('checkout -b shiny nosuchrev')
    expect(code).toBe(128)
    expect(err).toBe(
      "fatal: 'nosuchrev' is not a commit and a branch 'shiny' cannot be created from it\n",
    )
  })

  it('refuses a switch that would overwrite an edit', async () => {
    const h = await harness()
    // topic is HEAD~1, where numbers.txt reads differently.
    await write(h, 'numbers.txt', 'precious\n')
    const [code, , err] = await h.run('checkout topic')
    expect(code).toBe(1)
    expect(err).toContain('would be overwritten by checkout')
    expect(err).toContain('\tnumbers.txt')
    const drained = await h.drain()
    // The point of the refusal: the edit is still there.
    expect(readFileSync(join(drained, 'numbers.txt'), 'utf8')).toBe('precious\n')
    expect(git(drained, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('main\n')
  })

  it('carries an edit to a file both branches agree on', async () => {
    const h = await harness()
    await write(h, 'letters.txt', 'carried\n')
    const [code, out] = await h.run('checkout topic')
    expect(code).toBe(0)
    expect(out).toBe('M\tletters.txt\n')
    expect(readFileSync(join(await h.drain(), 'letters.txt'), 'utf8')).toBe('carried\n')
  })

  it('detaches HEAD onto a commit', async () => {
    const h = await harness()
    const older = git(h.repo, ['rev-parse', 'HEAD~1']).trim()
    const [code, , err] = await h.run(`checkout ${older.slice(0, 7)}`)
    expect(code).toBe(0)
    expect(err).toContain('detached HEAD')
    const drained = await h.drain()
    expect(git(drained, ['rev-parse', 'HEAD']).trim()).toBe(older)
    // The reflog is what makes `git branch` say where it detached from rather
    // than "(no branch)".
    expect(git(drained, ['branch'])).toContain('detached at')
  })

  it('leaves an untracked file alone', async () => {
    const h = await harness()
    await write(h, 'mine.txt', 'untracked\n')
    expect((await h.run('checkout topic'))[0]).toBe(0)
    expect(readFileSync(join(await h.drain(), 'mine.txt'), 'utf8')).toBe('untracked\n')
  })

  it('refuses a switch that would overwrite an untracked file', async () => {
    // The dangerous one: the file is in no index and no tree, so the tracked
    // comparison cannot see it, and writing the branch's blob over it
    // destroys the only copy there is.
    const h = await harness()
    await branchHolding(h, 'side', 'fresh.txt', 'branch\n')
    await write(h, 'fresh.txt', 'mine\n')
    const [code, , err] = await h.run('checkout side')
    expect(code).toBe(1)
    expect(err).toBe(
      'error: The following untracked working tree files would be overwritten ' +
        'by checkout:\n\tfresh.txt\nPlease move or remove them before you ' +
        'switch branches.\nAborting\n',
    )
    const drained = await h.drain()
    expect(readFileSync(join(drained, 'fresh.txt'), 'utf8')).toBe('mine\n')
    expect(git(drained, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('main\n')
  })

  it('names the untracked file inside a wholly untracked directory', async () => {
    // Status collapses such a directory to one `dir/` row, and a collision
    // has to be decided per file. git names the file.
    const h = await harness()
    await branchHolding(h, 'side', 'nd/file.txt', 'branch\n')
    await write(h, 'nd/file.txt', 'mine\n')
    await write(h, 'nd/other.txt', 'also\n')
    const [code, , err] = await h.run('checkout side')
    expect(code).toBe(1)
    expect(err).toContain('\tnd/file.txt')
    expect(readFileSync(join(await h.drain(), 'nd/file.txt'), 'utf8')).toBe('mine\n')
  })

  it('overwrites an ignored file without a word', async () => {
    // git's own split: an ignored file is not work the caller is keeping.
    const h = await harness()
    await h.run('checkout -b side')
    await write(h, 'ig.txt', 'branch\n')
    await h.run('add -f ig.txt')
    await h.run('commit -m ignored')
    await h.run('checkout main')
    await write(h, '.gitignore', 'ig.txt\n')
    await write(h, 'ig.txt', 'mine\n')
    expect((await h.run('checkout side'))[0]).toBe(0)
    expect(readFileSync(join(await h.drain(), 'ig.txt'), 'utf8')).toBe('branch\n')
  })

  it('reports both kinds of conflict before one abort', async () => {
    const h = await harness()
    await h.run('checkout -b side')
    await write(h, 'letters.txt', 'onthebranch\n')
    await write(h, 'fresh.txt', 'branch\n')
    await h.run('add -A')
    await h.run('commit -m both')
    await h.run('checkout main')
    await write(h, 'letters.txt', 'precious\n')
    await write(h, 'fresh.txt', 'mine\n')
    const [code, , err] = await h.run('checkout side')
    expect(code).toBe(1)
    expect(err).toBe(
      'error: Your local changes to the following files would be overwritten ' +
        'by checkout:\n\tletters.txt\nPlease commit your changes or stash them ' +
        'before you switch branches.\n' +
        'error: The following untracked working tree files would be overwritten ' +
        'by checkout:\n\tfresh.txt\nPlease move or remove them before you ' +
        'switch branches.\nAborting\n',
    )
  })

  // git 2.47.3: a switch checks an untracked embedded repository's files as it
  // does any directory's, and its .git is untracked content a file in its
  // place would lose; a file it does not hold is written beside them.
  it('checks the files of an untracked embedded repository', async () => {
    const h = await harness((repo) => {
      const who = ['-C', repo, '-c', 'user.name=a', '-c', 'user.email=a@b']
      const branches: [string, string][] = [
        ['over', 'sub/in.txt'],
        ['beside', 'sub/x.txt'],
        ['file', 'sub'],
      ]
      for (const [branch, path] of branches) {
        execFileSync('git', [...who, 'checkout', '-qb', branch])
        if (path.includes('/')) mkdirSync(join(repo, 'sub'))
        writeFileSync(join(repo, path), 'theirs\n')
        execFileSync('git', [...who, 'add', path])
        execFileSync('git', [...who, 'commit', '-qm', branch])
        execFileSync('git', [...who, 'checkout', '-q', '-'])
      }
      embedded(repo)
    })
    let [code, , err] = await h.run('checkout over')
    expect(code).toBe(1)
    expect(err).toContain('would be overwritten by checkout:\n\tsub/in.txt\n')
    ;[code, , err] = await h.run('checkout file')
    expect(code).toBe(1)
    expect(err).toContain('would lose untracked files in them:\n\tsub\n')
    expect((await h.ws.shell('rm /repo/sub/in.txt')).exitCode).toBe(0)
    expect((await h.run('checkout file'))[0]).toBe(1)
    expect((await h.run('checkout beside'))[0]).toBe(0)
    const drained = await h.drain()
    expect(readFileSync(join(drained, 'sub', 'x.txt'), 'utf8')).toBe('theirs\n')
    expect(existsSync(join(drained, 'sub', '.git', 'HEAD'))).toBe(true)
  })
})

describe('git branch -d', () => {
  it('refuses a branch HEAD does not contain', async () => {
    // The branch name is the only thing pointing at that commit, so -d
    // would be the command that loses it.
    const h = await harness()
    await branchHolding(h, 'side', 'fresh.txt', 'branch\n')
    const [code, out, err] = await h.run('branch -d side')
    expect(code).toBe(1)
    expect(out).toBe('')
    expect(err).toBe(
      "error: the branch 'side' is not fully merged\nhint: If you are sure " +
        "you want to delete it, run 'git branch -D side'\n",
    )
    expect(git(await h.drain(), ['branch'])).toContain('side')
  })

  it('deletes it under -D', async () => {
    const h = await harness()
    await branchHolding(h, 'side', 'fresh.txt', 'branch\n')
    const [code, out] = await h.run('branch -D side')
    expect(code).toBe(0)
    expect(out.startsWith('Deleted branch side (was ')).toBe(true)
    expect(git(await h.drain(), ['branch'])).not.toContain('side')
  })

  it('allows a branch behind HEAD', async () => {
    // Merged does not mean equal: an ancestor of HEAD is contained in it,
    // so nothing is lost by dropping the name. `topic` is HEAD~1.
    const h = await harness()
    const [code, out] = await h.run('branch -d topic')
    expect(code).toBe(0)
    expect(out.startsWith('Deleted branch topic (was ')).toBe(true)
  })
})

describe('a full round trip', () => {
  it('edits, stages, commits and switches, with git agreeing at the end', async () => {
    const h = await harness()
    await write(h, 'letters.txt', 'alpha\nbeta\ngamma\ndelta\nepsilon\n')
    await write(h, 'notes/todo.md', '- one\n')
    await h.run('add -A')
    await h.run("commit -m 'work in progress'")
    await h.run('checkout -b feature')
    await write(h, 'notes/todo.md', '- one\n- two\n')
    await h.run('add -A')
    await h.run("commit -m 'more notes'")
    const drained = await h.drain()
    expect(git(drained, ['log', '--format=%s'])).toBe(
      [
        'more notes',
        'work in progress',
        'add two',
        'add docs',
        'add delta',
        'first commit',
        '',
      ].join('\n'),
    )
    expect(git(drained, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('feature\n')
    expect(git(drained, ['status', '--porcelain'])).toBe('')
    expect(git(drained, ['fsck', '--no-progress'])).toBe('')
  })
})

describe('the fixture repository', () => {
  it('is left byte-identical when nothing is asked of it', async () => {
    // A read-only verb must not rewrite anything: an index touched on the way
    // past would make every later comparison meaningless.
    const h = await harness()
    await h.run('status')
    await h.run('log --oneline')
    const drained = await h.drain()
    for (const rel of walkDisk(h.repo)) {
      expect([rel, readFileSync(join(drained, rel))]).toEqual([
        rel,
        readFileSync(join(h.repo, rel)),
      ])
    }
  })
})

describe('symlinks', () => {
  it('stages a link as 120000 holding its target, not the target content', async () => {
    // Pinned against git 2.50, and read back by the real binary: the blob is
    // the target string. Reading through the link would store a second copy
    // of numbers.txt under mode 100644, which is a file, not a link.
    const h = await harness()
    await h.ws.shell('ln -s numbers.txt /repo/link')
    expect((await h.run('add link'))[0]).toBe(0)
    expect((await h.run('commit -m linked'))[0]).toBe(0)
    const out = await h.drain()
    expect(git(out, ['ls-files', '-s'])).toContain('120000')
    expect(git(out, ['cat-file', '-p', 'HEAD:link'])).toBe('numbers.txt')
  })

  it('finds a broken link the backend stat cannot see', async () => {
    // git lstats, so a link to nothing is untracked like any other entry; a
    // dereferencing stat answers null and loses it entirely.
    const h = await harness()
    await h.ws.shell('ln -s nowhere /repo/broken')
    const [, out] = await h.run('status --porcelain')
    expect(out).toContain('?? broken')
  })

  it('reports the symlink mode in the commit summary', async () => {
    const h = await harness()
    await h.ws.shell('ln -s numbers.txt /repo/link')
    expect((await h.run('add link'))[0]).toBe(0)
    const [, out] = await h.run('commit -m linked')
    expect(out).toContain(' create mode 120000 link')
  })

  it('leaves a staged link unmodified rather than always dirty', async () => {
    const h = await harness()
    await h.ws.shell('ln -s numbers.txt /repo/link')
    expect((await h.run('add link'))[0]).toBe(0)
    const [, out] = await h.run('status --porcelain')
    expect(out).toBe('A  link\n')
  })

  it('restores a checked-out link as a link, not as a file of its target', async () => {
    // The name plane owns links, so restoring one is a namespace write rather
    // than a content write.
    const h = await harness()
    expect((await h.run('checkout -b side'))[0]).toBe(0)
    await h.ws.shell('ln -s numbers.txt /repo/link')
    expect((await h.run('add link'))[0]).toBe(0)
    expect((await h.run('commit -m linked'))[0]).toBe(0)
    expect((await h.run('checkout main'))[0]).toBe(0)
    expect((await h.run('checkout side'))[0]).toBe(0)
    const listing = await h.ws.shell('ls -l /repo/link')
    expect(DEC.decode(listing.stdout)).toContain('link -> numbers.txt')
  })

  it('retargets a link the other branch points elsewhere', async () => {
    // symlink(2) does not overwrite, so the checkout removes the old name
    // before writing the new one. Relying on the node table to replace the
    // entry in place left the checkout refused with EEXIST and the link
    // pointing at the other branch's target.
    const h = await harness()
    expect((await h.run('checkout -b first'))[0]).toBe(0)
    await h.ws.shell('ln -s numbers.txt /repo/lk')
    expect((await h.run('add lk'))[0]).toBe(0)
    expect((await h.run('commit -m first'))[0]).toBe(0)
    expect((await h.run('checkout -b second'))[0]).toBe(0)
    await write(h, 'other.txt', 'other\n')
    await h.ws.shell('ln -sf other.txt /repo/lk')
    expect((await h.run('add -A'))[0]).toBe(0)
    expect((await h.run('commit -m second'))[0]).toBe(0)
    expect((await h.run('checkout first'))[0]).toBe(0)
    expect(DEC.decode((await h.ws.shell('readlink /repo/lk')).stdout)).toBe('numbers.txt\n')
    expect((await h.run('checkout second'))[0]).toBe(0)
    expect(DEC.decode((await h.ws.shell('readlink /repo/lk')).stdout)).toBe('other.txt\n')
  })

  it('replaces a link with the regular file the other branch records', async () => {
    // git 2.47: a path that is a symlink on one branch and a regular file on
    // the other comes back as a regular file, and the file the link pointed at
    // keeps its own content. Writing through the link instead dereferences it:
    // the blob lands in numbers.txt, which no branch ever changed, and the link
    // stays in the working tree while HEAD and the index say a file is there.
    const h = await harness()
    expect((await h.run('checkout -b linked'))[0]).toBe(0)
    await h.ws.shell('ln -s numbers.txt /repo/thing')
    expect((await h.run('add thing'))[0]).toBe(0)
    expect((await h.run('commit -m link'))[0]).toBe(0)
    expect((await h.run('checkout -b plain'))[0]).toBe(0)
    await h.ws.shell('rm /repo/thing')
    await write(h, 'thing', 'PLAIN\n')
    expect((await h.run('add thing'))[0]).toBe(0)
    expect((await h.run('commit -m plain'))[0]).toBe(0)
    expect((await h.run('checkout linked'))[0]).toBe(0)
    expect((await h.run('checkout plain'))[0]).toBe(0)
    const listing = await h.ws.shell('ls -l /repo/thing')
    expect(DEC.decode(listing.stdout).startsWith('lrwxrwxrwx')).toBe(false)
    const content = await h.ws.shell('cat /repo/thing')
    expect(DEC.decode(content.stdout)).toBe('PLAIN\n')
    const kept = await h.ws.shell('cat /repo/numbers.txt')
    expect(DEC.decode(kept.stdout)).not.toContain('PLAIN')
  })

  it('replaces a regular file with the link the other branch records', async () => {
    // The mirror: the file must not survive under the link it was replaced by,
    // or removing the link later uncovers content no branch records.
    const h = await harness()
    expect((await h.run('checkout -b plainfirst'))[0]).toBe(0)
    await write(h, 'thing', 'PLAIN\n')
    expect((await h.run('add thing'))[0]).toBe(0)
    expect((await h.run('commit -m plain'))[0]).toBe(0)
    expect((await h.run('checkout -b linkedafter'))[0]).toBe(0)
    await h.ws.shell('rm /repo/thing')
    await h.ws.shell('ln -s numbers.txt /repo/thing')
    expect((await h.run('add thing'))[0]).toBe(0)
    expect((await h.run('commit -m link'))[0]).toBe(0)
    expect((await h.run('checkout plainfirst'))[0]).toBe(0)
    expect((await h.run('checkout linkedafter'))[0]).toBe(0)
    await h.ws.shell('rm /repo/thing')
    const listing = await h.ws.shell('ls /repo/thing')
    expect(DEC.decode(listing.stderr)).toContain('No such file or directory')
  })
})

describe('commit identity', () => {
  it('takes the author from the environment', async () => {
    // Real git reads GIT_AUTHOR_NAME/GIT_AUTHOR_EMAIL ahead of any config,
    // and there is no config file behind a mount.
    const h = await harness()
    await write(h, 'numbers.txt', 'changed\n')
    expect((await h.run('add -A'))[0]).toBe(0)
    const result = await h.ws.shell(
      'GIT_AUTHOR_NAME=Ada GIT_AUTHOR_EMAIL=ada@x git -C /repo commit -m env',
    )
    expect(result.exitCode).toBe(0)
    const out = await h.drain()
    expect(git(out, ['log', '-1', '--format=%an <%ae>'])).toBe('Ada <ada@x>\n')
  })

  it('falls back to EMAIL for the address', async () => {
    const h = await harness()
    await write(h, 'numbers.txt', 'changed\n')
    expect((await h.run('add -A'))[0]).toBe(0)
    const result = await h.ws.shell(
      'GIT_AUTHOR_NAME=Ada EMAIL=ada@fallback git -C /repo commit -m env',
    )
    expect(result.exitCode).toBe(0)
    const out = await h.drain()
    expect(git(out, ['log', '-1', '--format=%an <%ae>'])).toBe('Ada <ada@fallback>\n')
  })

  it('keeps the stated default when the environment names nobody', async () => {
    const h = await harness()
    await write(h, 'numbers.txt', 'changed\n')
    expect((await h.run('add -A'))[0]).toBe(0)
    expect((await h.run('commit -m plain'))[0]).toBe(0)
    const out = await h.drain()
    expect(git(out, ['log', '-1', '--format=%an <%ae>'])).toBe('mirage <mirage@localhost>\n')
  })
})

describe('git switch', () => {
  it('moves to a branch and the real binary agrees on HEAD', async () => {
    const h = await harness()
    expect(await h.run('switch topic')).toEqual([0, '', "Switched to branch 'topic'\n"])
    expect(git(await h.drain(), ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('topic\n')
  })

  it('says so when already there', async () => {
    const h = await harness()
    expect(await h.run('switch main')).toEqual([0, '', "Already on 'main'\n"])
  })

  it('creates with -c at a start point', async () => {
    const h = await harness()
    expect(await h.run('switch -c older HEAD~1')).toEqual([
      0,
      '',
      "Switched to a new branch 'older'\n",
    ])
    const drained = await h.drain()
    expect(git(drained, ['rev-parse', 'older'])).toBe(git(drained, ['rev-parse', 'main~1']))
  })

  it('words an unknown name as an invalid reference', async () => {
    const h = await harness()
    expect(await h.run('switch nosuch')).toEqual([128, '', 'fatal: invalid reference: nosuch\n'])
  })

  it('refuses a bare commit without --detach', async () => {
    const h = await harness()
    const [code, , err] = await h.run('switch 265ec3a')
    expect(code).toBe(128)
    expect(err).toBe(
      "fatal: a branch is expected, got commit '265ec3a'\n" +
        'hint: If you want to detach HEAD at the commit, try again with the --detach option.\n',
    )
  })

  it('detaches under --detach and names the previous position on the way back', async () => {
    const h = await harness()
    expect(await h.run('switch --detach HEAD~1')).toEqual([
      0,
      '',
      'HEAD is now at 225f39c add docs\n',
    ])
    expect(await h.run('switch main')).toEqual([
      0,
      '',
      "Previous HEAD position was 225f39c add docs\nSwitched to branch 'main'\n",
    ])
  })

  it('refuses a switch that would overwrite an edit', async () => {
    const h = await harness()
    await write(h, 'numbers.txt', 'precious\n')
    const [code, , err] = await h.run('switch topic')
    expect(code).toBe(1)
    expect(err.startsWith('error: Your local changes to the following files')).toBe(true)
  })

  it('needs exactly one operand', async () => {
    const h = await harness()
    expect(await h.run('switch')).toEqual([128, '', 'fatal: missing branch or commit argument\n'])
    expect(await h.run('switch main topic')).toEqual([
      128,
      '',
      'fatal: only one reference expected\n',
    ])
  })
})

describe('git restore', () => {
  it('puts a worktree edit back', async () => {
    const h = await harness()
    await write(h, 'letters.txt', 'edited\n')
    expect(await h.run('restore letters.txt')).toEqual([0, '', ''])
    expect(git(await h.drain(), ['status', '--porcelain'])).toBe('')
  })

  it('unstages under --staged and keeps the edit', async () => {
    const h = await harness()
    await write(h, 'letters.txt', 'edited\n')
    await h.run('add letters.txt')
    expect(await h.run('restore --staged letters.txt')).toEqual([0, '', ''])
    expect(git(await h.drain(), ['status', '--porcelain'])).toBe(' M letters.txt\n')
  })

  it('restores both targets under -SW', async () => {
    const h = await harness()
    await write(h, 'letters.txt', 'edited\n')
    await h.run('add letters.txt')
    await write(h, 'letters.txt', 'again\n')
    expect(await h.run('restore -SW letters.txt')).toEqual([0, '', ''])
    const drained = await h.drain()
    expect(git(drained, ['status', '--porcelain'])).toBe('')
    expect(readFileSync(join(drained, 'letters.txt'), 'utf8')).toBe('alpha\nbeta\ngamma\ndelta\n')
  })

  it('restores from --source', async () => {
    const h = await harness()
    expect(await h.run('restore --source HEAD~3 numbers.txt')).toEqual([0, '', ''])
    const drained = await h.drain()
    expect(readFileSync(join(drained, 'numbers.txt'), 'utf8')).toBe('one\n')
    expect(git(drained, ['status', '--porcelain'])).toBe(' M numbers.txt\n')
  })

  it('removes a path the source lacks from both targets', async () => {
    const h = await harness()
    expect(await h.run('restore -s HEAD~3 -SW docs/readme.md')).toEqual([0, '', ''])
    expect(git(await h.drain(), ['status', '--porcelain'])).toBe('D  docs/readme.md\n')
  })

  it('words an unknown path as an error, not a fatal', async () => {
    const h = await harness()
    expect(await h.run('restore nosuch')).toEqual([
      1,
      '',
      "error: pathspec 'nosuch' did not match any file(s) known to git\n",
    ])
  })

  it('needs a pathspec', async () => {
    const h = await harness()
    expect(await h.run('restore')).toEqual([
      128,
      '',
      'fatal: you must specify path(s) to restore\n',
    ])
  })

  it('refuses a source it cannot resolve', async () => {
    const h = await harness()
    expect(await h.run('restore -s nosuch letters.txt')).toEqual([
      128,
      '',
      'fatal: could not resolve nosuch\n',
    ])
  })
})

describe('git rm', () => {
  it('stages a deletion and removes the file', async () => {
    const h = await harness()
    expect(await h.run('rm letters.txt')).toEqual([0, "rm 'letters.txt'\n", ''])
    const drained = await h.drain()
    expect(git(drained, ['status', '--porcelain'])).toBe('D  letters.txt\n')
    expect(existsSync(join(drained, 'letters.txt'))).toBe(false)
  })

  it('keeps the file under --cached', async () => {
    const h = await harness()
    expect(await h.run('rm --cached letters.txt')).toEqual([0, "rm 'letters.txt'\n", ''])
    expect(git(await h.drain(), ['status', '--porcelain'])).toBe('D  letters.txt\n?? letters.txt\n')
  })

  it('refuses a directory without -r and removes it with', async () => {
    const h = await harness()
    expect(await h.run('rm docs')).toEqual([
      128,
      '',
      "fatal: not removing 'docs' recursively without -r\n",
    ])
    expect(await h.run('rm -r docs')).toEqual([0, "rm 'docs/readme.md'\n", ''])
    expect(existsSync(join(await h.drain(), 'docs'))).toBe(false)
  })

  it('refuses a local modification and names it', async () => {
    const h = await harness()
    await write(h, 'letters.txt', 'edited\n')
    expect(await h.run('rm letters.txt')).toEqual([
      1,
      '',
      'error: the following file has local modifications:\n    letters.txt\n' +
        '(use --cached to keep the file, or -f to force removal)\n',
    ])
  })

  it('groups refusals the way git prints them', async () => {
    const h = await harness()
    await write(h, 'letters.txt', 'edited\n')
    await write(h, 'numbers.txt', 'edited\n')
    await h.run('add numbers.txt')
    const [code, , err] = await h.run('rm letters.txt numbers.txt')
    expect(code).toBe(1)
    expect(err).toBe(
      'error: the following file has changes staged in the index:\n    numbers.txt\n' +
        '(use --cached to keep the file, or -f to force removal)\n' +
        'error: the following file has local modifications:\n    letters.txt\n' +
        '(use --cached to keep the file, or -f to force removal)\n',
    )
  })

  it('removes over an edit under -f', async () => {
    const h = await harness()
    await write(h, 'letters.txt', 'edited\n')
    expect(await h.run('rm -f letters.txt')).toEqual([0, "rm 'letters.txt'\n", ''])
  })

  it('reads nothing a rooted path after the top magic names', async () => {
    const h = await harness()
    const config = await h.read('/repo/.git/config')
    const oid = execFileSync('git', ['hash-object', '--stdin'], {
      input: config ?? new Uint8Array(),
      encoding: 'utf8',
    }).trim()
    const [code, out, err] = await h.run("add -- ':/:/repo/.git/config'")
    expect([code, out, err.includes('did not match any files')]).toEqual([128, '', true])
    expect((await h.run(`cat-file -e ${oid}`))[0]).not.toBe(0)
  })

  it('refuses an unknown path and a missing pathspec', async () => {
    const h = await harness()
    expect(await h.run('rm nosuch')).toEqual([
      128,
      '',
      "fatal: pathspec 'nosuch' did not match any files\n",
    ])
    expect(await h.run("rm -r -- ':/:/'")).toEqual([
      128,
      '',
      "fatal: pathspec ':/:/' did not match any files\n",
    ])
    expect((await h.run('ls-files'))[1]).toBe('docs/readme.md\nletters.txt\nnumbers.txt\n')
    expect(await h.run('rm')).toEqual([
      128,
      '',
      'fatal: No pathspec was given. Which files should I remove?\n',
    ])
  })
})

/** Keeps listings, as a bucket mount does, and notes each path it is asked to stat. */
class ListedRAM extends RAMVFS {
  override readonly indexTtl: number = 600
  readonly asked: string[] = []

  override stat(path: PathSpec): Promise<FileStat> {
    this.asked.push(path.virtual)
    return super.stat(path)
  }
}

describe('git mv', () => {
  it('renames and stages the rename', async () => {
    const h = await harness()
    expect(await h.run('mv letters.txt moved.txt')).toEqual([0, '', ''])
    expect(git(await h.drain(), ['status', '--porcelain'])).toBe('R  letters.txt -> moved.txt\n')
  })

  it('moves into a directory under the same name', async () => {
    const h = await harness()
    expect(await h.run('mv letters.txt docs')).toEqual([0, '', ''])
    expect(git(await h.drain(), ['status', '--porcelain'])).toBe(
      'R  letters.txt -> docs/letters.txt\n',
    )
  })

  it('moves a directory with everything under it', async () => {
    const h = await harness()
    await write(h, 'docs/untracked.md', 'u\n')
    expect(await h.run('mv docs notes')).toEqual([0, '', ''])
    expect(git(await h.drain(), ['status', '--porcelain'])).toBe(
      'R  docs/readme.md -> notes/readme.md\n?? notes/untracked.md\n',
    )
  })

  it('refuses an existing destination unless forced', async () => {
    const h = await harness()
    expect(await h.run('mv letters.txt numbers.txt')).toEqual([
      128,
      '',
      'fatal: destination exists, source=letters.txt, destination=numbers.txt\n',
    ])
    expect(await h.run('mv -f letters.txt numbers.txt')).toEqual([0, '', ''])
    expect(git(await h.drain(), ['status', '--porcelain'])).toBe('D  letters.txt\nM  numbers.txt\n')
  })

  it('words a bad and an untracked source the way git does', async () => {
    const h = await harness()
    expect(await h.run('mv nosuch dest')).toEqual([
      128,
      '',
      'fatal: bad source, source=nosuch, destination=dest\n',
    ])
    expect(await h.run('mv :/letters.txt dest')).toEqual([
      128,
      '',
      'fatal: bad source, source=:/letters.txt, destination=dest\n',
    ])
    await write(h, 'u.txt', 'u\n')
    expect(await h.run('mv u.txt dest')).toEqual([
      128,
      '',
      'fatal: not under version control, source=u.txt, destination=dest\n',
    ])
  })

  it.each(['mv p z', 'mv -n p z'])(
    'lists the files of a moved folder rather than ask about each: %s',
    async (line) => {
      const vfs = new ListedRAM()
      const mounts = { '/repo': vfs }
      // A workspace of its own, so the move starts with no listing kept.
      const first = new Workspace(mounts, { mode: MountMode.WRITE })
      const ws = new Workspace(mounts, { mode: MountMode.WRITE })
      for (const each of [first, ws]) each.registerCli('git', GIT)
      const made = await first.shell(
        'cd /repo && git init -q && mkdir -p p/q && touch p/a p/b p/q/c && git add .',
      )
      expect(made.exitCode).toBe(0)
      vfs.asked.length = 0
      expect((await ws.shell(`git -C /repo ${line}`)).exitCode).toBe(0)
      expect(vfs.asked.filter((path) => /^\/repo\/[pz]\//.test(path))).toEqual([])
      await first.close()
      await ws.close()
    },
  )

  it('moves nothing on a dry run', async () => {
    const h = await harness()
    expect(await h.run('mv -n letters.txt moved.txt')).toEqual([
      0,
      "Checking rename of 'letters.txt' to 'moved.txt'\nRenaming letters.txt to moved.txt\n",
      '',
    ])
    expect(git(await h.drain(), ['status', '--porcelain'])).toBe('')
  })
})

describe('git tag', () => {
  it('creates a lightweight tag the real binary resolves', async () => {
    const h = await harness()
    expect(await h.run('tag v1.0 HEAD~1')).toEqual([0, '', ''])
    const drained = await h.drain()
    expect(git(drained, ['cat-file', '-t', 'v1.0'])).toBe('commit\n')
    expect(git(drained, ['rev-parse', 'v1.0'])).toBe(git(drained, ['rev-parse', 'HEAD~1']))
  })

  it('writes an annotated tag git can read back', async () => {
    const h = await harness()
    expect(await h.run("tag -a v1.1 -m 'first release'")).toEqual([0, '', ''])
    const drained = await h.drain()
    expect(git(drained, ['cat-file', '-t', 'v1.1'])).toBe('tag\n')
    expect(git(drained, ['tag', '-n'])).toBe('v1.1            first release\n')
    expect(await h.run('tag -n')).toEqual([0, 'v1.1            first release\n', ''])
  })

  it('stores an empty message as git does', async () => {
    const h = await harness()
    expect(await h.run("tag -a v1.2 -m ''")).toEqual([0, '', ''])
    expect(await h.run('tag -n')).toEqual([0, 'v1.2            \n', ''])
    expect(git(await h.drain(), ['tag', '-n'])).toBe('v1.2            \n')
  })

  it('lists in byte order and filters with -l', async () => {
    const h = await harness()
    for (const name of ['a10', 'a9', 'B']) await h.run(`tag ${name}`)
    expect(await h.run('tag')).toEqual([0, 'B\na10\na9\n', ''])
    expect(await h.run("tag -l 'a*'")).toEqual([0, 'a10\na9\n', ''])
  })

  it('refuses a duplicate, a bad object and a bad name', async () => {
    const h = await harness()
    await h.run('tag v1.0')
    expect(await h.run('tag v1.0')).toEqual([128, '', "fatal: tag 'v1.0' already exists\n"])
    expect(await h.run('tag v2 nosuch')).toEqual([
      128,
      '',
      "fatal: Failed to resolve 'nosuch' as a valid ref.\n",
    ])
    expect(await h.run("tag 'bad name'")).toEqual([
      128,
      '',
      "fatal: 'bad name' is not a valid tag name.\n",
    ])
    expect(await h.run('tag -a v3')).toEqual([
      128,
      '',
      'fatal: no tag message supplied (mirage has no editor to open; pass -m)\n',
    ])
  })

  it('deletes, reporting a miss without stopping', async () => {
    const h = await harness()
    await h.run('tag v1.0')
    const [code, out, err] = await h.run('tag -d nosuch v1.0')
    expect(code).toBe(1)
    expect(out).toBe("Deleted tag 'v1.0' (was 8ef2542)\n")
    expect(err).toBe("error: tag 'nosuch' not found.\n")
    expect(await h.run('tag')).toEqual([0, '', ''])
  })

  it('moves a tag under -f', async () => {
    const h = await harness()
    await h.run('tag v1.0 HEAD~1')
    expect(await h.run('tag -f v1.0')).toEqual([0, "Updated tag 'v1.0' (was 225f39c)\n", ''])
  })
})

describe('a name that escapes the ref tree', () => {
  it('is refused by switch -c, leaving the config alone', async () => {
    const h = await harness()
    const before = await h.read('/repo/.git/config')
    expect(await h.run('switch -c ../../config')).toEqual([
      128,
      '',
      "fatal: '../../config' is not a valid branch name\n" +
        'hint: See `man git check-ref-format`\n' +
        'hint: Disable this message with "git config set advice.refSyntax false"\n',
    ])
    expect(await h.read('/repo/.git/config')).toEqual(before)
  })

  it('is refused by checkout -b, leaving the config alone', async () => {
    const h = await harness()
    const before = await h.read('/repo/.git/config')
    expect(await h.run('checkout -b ../../config')).toEqual([
      128,
      '',
      "fatal: '../../config' is not a valid branch name\n" +
        'hint: See `man git check-ref-format`\n' +
        'hint: Disable this message with "git config set advice.refSyntax false"\n',
    ])
    expect(await h.read('/repo/.git/config')).toEqual(before)
  })

  it('lets checkout -b name an unresolvable start point first', async () => {
    const h = await harness()
    expect(await h.run('checkout -b ../../config nosuchrev')).toEqual([
      128,
      '',
      "fatal: 'nosuchrev' is not a commit and a branch '../../config' cannot be created from it\n",
    ])
  })

  it('is refused by branch, before its start point resolves', async () => {
    const h = await harness()
    const [code, , err] = await h.run('branch ../../config nosuchstart')
    expect(code).toBe(128)
    expect(err.startsWith("fatal: '../../config' is not a valid branch name")).toBe(true)
  })

  it('is refused by commit through HEAD, leaving the config alone', async () => {
    const h = await harness()
    const before = await h.read('/repo/.git/config')
    await write(h, '.git/HEAD', 'ref: refs/heads/../../config\n')
    expect(await h.run('commit --allow-empty -m escape')).toEqual([
      128,
      '',
      "fatal: cannot lock ref 'HEAD': unable to resolve reference 'refs/heads/../../config': reference broken\n",
    ])
    expect(await h.read('/repo/.git/config')).toEqual(before)
  })

  it('lets switch name an unresolvable start point first', async () => {
    const h = await harness()
    expect(await h.run('switch -c ../../config nosuchstart')).toEqual([
      128,
      '',
      'fatal: invalid reference: nosuchstart\n',
    ])
  })
})

describe('two mv sources landing on one name', () => {
  async function withTwo(): Promise<Harness> {
    const h = await harness()
    await write(h, 'a/x', 'ax\n')
    await write(h, 'b/x', 'bx\n')
    await write(h, 'dest/keep.txt', 'k\n')
    await h.run('add a b')
    await h.run('commit -m two')
    return h
  }

  it('is refused, and nothing moves', async () => {
    const h = await withTwo()
    expect(await h.run('mv a/x b/x dest')).toEqual([
      128,
      '',
      'fatal: multiple sources for the same target, source=b/x, destination=dest/x\n',
    ])
    expect(git(await h.drain(), ['status', '--porcelain'])).toBe('?? dest/\n')
  })

  it('is reported by the colliding path when directories carry it', async () => {
    const h = await harness()
    await write(h, 'a/sub/f', '1\n')
    await write(h, 'b/sub/f', '2\n')
    await write(h, 'dest/keep.txt', 'k\n')
    await h.run('add a b')
    await h.run('commit -m dirs')
    const [, , err] = await h.run('mv a/sub b/sub dest')
    expect(err).toBe(
      'fatal: multiple sources for the same target, source=b/sub/f, destination=dest/sub/f\n',
    )
  })

  it('is skipped under -k, moving the first', async () => {
    const h = await withTwo()
    expect(await h.run('mv -k a/x b/x dest')).toEqual([0, '', ''])
    expect(git(await h.drain(), ['status', '--porcelain'])).toBe(
      'R  a/x -> dest/x\n?? dest/keep.txt\n',
    )
  })
})

describe('git tag creation options', () => {
  it.each(['tag -a', 'tag -m msg', 'tag -f'])('need a name: %s', async (line) => {
    const h = await harness()
    const [code, out, err] = await h.run(line)
    expect([code, out]).toEqual([129, ''])
    expect(
      err.startsWith(
        'usage: git tag [-a] [-f] [-m <msg>] <tagname> [<commit> | <object>]\n' +
          '   or: git tag -d <tagname>...\n',
      ),
    ).toBe(true)
  })

  it.each(['tag -l -a v1', 'tag -d -a v1', 'tag -n -f'])(
    'cannot list or delete: %s',
    async (line) => {
      const h = await harness()
      const [code, , err] = await h.run(line)
      expect(code).toBe(129)
      expect(err.startsWith('usage: git tag [-a] [-f] [-m <msg>]')).toBe(true)
    },
  )

  it('leave listing and deleting able to take no name', async () => {
    const h = await harness()
    expect(await h.run('tag')).toEqual([0, '', ''])
    expect(await h.run('tag -d')).toEqual([0, '', ''])
  })
})

describe('a ref that lives only in packed-refs', () => {
  it('is really deleted by tag -d', async () => {
    const h = await harness((repo) => {
      git(repo, ['tag', 'lw'])
      git(repo, ['tag', '-a', 'ann', '-m', 'msg'])
      git(repo, ['pack-refs', '--all'])
      // One loose ref, made after the pack, so `.git/refs` still holds a file:
      // a directory with none is not copied out of the mount, and git reads a
      // tree without `refs/` as not a repository at all.
      git(repo, ['branch', 'keepme'])
    })
    expect(await h.run('tag')).toEqual([0, 'ann\nlw\n', ''])
    expect((await h.run('tag -d lw'))[0]).toBe(0)
    expect((await h.run('tag -d ann'))[0]).toBe(0)
    expect(await h.run('tag')).toEqual([0, '', ''])
    const packed = DEC.decode((await h.read('/repo/.git/packed-refs')) ?? undefined)
    expect(packed).not.toContain('refs/tags/')
    expect(packed).not.toContain('^')
    expect(packed).toContain('refs/heads/main')
    expect(git(await h.drain(), ['tag', '-l'])).toBe('')
  })

  it('is really deleted by branch -D', async () => {
    const h = await harness((repo) => {
      git(repo, ['pack-refs', '--all'])
      git(repo, ['branch', 'keepme'])
    })
    expect((await h.run('branch -D topic'))[0]).toBe(0)
    expect(await h.run('branch')).toEqual([0, '  keepme\n* main\n', ''])
    expect(git(await h.drain(), ['branch', '--list'])).toBe('  keepme\n* main\n')
  })
})

describe('restoring an unmerged path', () => {
  it('clears its conflict stages', async () => {
    const h = await harness((repo) => {
      conflictIndex(repo, 'letters.txt')
    })
    expect(git(await h.drain(), ['status', '--porcelain'])).toBe('UU letters.txt\n')
    expect(await h.run('restore --staged letters.txt')).toEqual([0, '', ''])
    const drained = await h.drain()
    expect(git(drained, ['ls-files', '-u'])).toBe('')
    expect(git(drained, ['status', '--porcelain'])).toBe('')
  })
})

describe('a path the index left unmerged', () => {
  it('refuses to move as a source of its own', async () => {
    const h = await harness((repo) => {
      conflictIndex(repo, 'letters.txt')
    })
    expect(await h.run('mv letters.txt moved.txt')).toEqual([
      128,
      '',
      'fatal: conflicted, source=letters.txt, destination=moved.txt\n',
    ])
  })

  it('outranks a destination that already exists', async () => {
    const h = await harness((repo) => {
      conflictIndex(repo, 'letters.txt')
    })
    const [, , err] = await h.run('mv letters.txt numbers.txt')
    expect(err).toBe('fatal: conflicted, source=letters.txt, destination=numbers.txt\n')
  })

  it('refuses the directory holding it, named by the path itself', async () => {
    const h = await harness((repo) => {
      conflictIndex(repo, 'docs/readme.md')
    })
    expect(await h.run('mv docs notes')).toEqual([
      128,
      '',
      'fatal: conflicted, source=docs/readme.md, destination=notes/readme.md\n',
    ])
    expect(git(await h.drain(), ['status', '--porcelain'])).toBe('UU docs/readme.md\n')
  })

  it('is skipped under -k', async () => {
    const h = await harness((repo) => {
      conflictIndex(repo, 'letters.txt')
    })
    expect(await h.run('mv -k letters.txt moved.txt')).toEqual([0, '', ''])
  })

  it('loses its stages when -f moves another file onto it', async () => {
    // Only `-f` reaches an occupied destination, and git's answer there is one
    // stage-0 entry holding the source: `ls-files -u` is empty afterwards. This
    // side already answered so, because a stage-0 insert into isomorphic-git's
    // index drops the stages with it; python's own writer lays them back over
    // the entry, so the two disagreed until it dropped them too.
    const h = await harness((repo) => {
      conflictIndex(repo, 'numbers.txt')
    })
    expect(await h.run('mv -f letters.txt numbers.txt')).toEqual([0, '', ''])
    const drained = await h.drain()
    expect(git(drained, ['ls-files', '-u'])).toBe('')
    expect(git(drained, ['status', '--porcelain'])).toBe('D  letters.txt\nM  numbers.txt\n')
  })
})

describe('a directory holding a symlink', () => {
  it('carries it along when git mv renames the directory', async () => {
    const h = await harness()
    await h.ws.dispatch('symlink', '/repo/docs/link', [], { target: 'readme.md' })
    await h.run('add docs')
    await h.run('commit -m link')
    expect(await h.run('mv docs notes')).toEqual([0, '', ''])
    // The link is namespace state, not a backend entry, so it is read back
    // through the workspace rather than out of the drained copy.
    expect(await h.ws.dispatch('readlink', '/repo/notes/link')).toBe('readme.md')
    expect(await h.run('status --porcelain')).toEqual([
      0,
      'R  docs/link -> notes/link\nR  docs/readme.md -> notes/readme.md\n',
      '',
    ])
    // The index is asserted on the drained copy rather than its status: the
    // drain writes files, so the link lands there as a regular file and the
    // real binary reads the pair as a type change.
    const rows = git(await h.drain(), ['ls-files', '-s'])
    expect(rows).toContain('120000')
    expect(rows).toContain('notes/link')
    expect(rows).not.toContain('docs/link')
  })
})

describe('git switch --detach', () => {
  it('takes HEAD when nothing is named', async () => {
    const h = await harness()
    const [code, , err] = await h.run('switch --detach')
    expect(code).toBe(0)
    expect(err.startsWith('HEAD is now at ')).toBe(true)
    const drained = await h.drain()
    expect(git(drained, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('HEAD\n')
    expect(git(drained, ['rev-parse', 'HEAD'])).toBe(git(drained, ['rev-parse', 'main']))
  })

  it('still needs a branch when attaching', async () => {
    const h = await harness()
    const [code, , err] = await h.run('switch')
    expect(code).toBe(128)
    expect(err.startsWith('fatal: ')).toBe(true)
  })
})

describe('a tag target that is not a commit', () => {
  it('points a lightweight tag at a blob', async () => {
    const h = await harness()
    const blob = git(h.repo, ['rev-parse', 'HEAD:letters.txt']).trim()
    expect(await h.run(`tag blobtag ${blob}`)).toEqual([0, '', ''])
    const drained = await h.drain()
    expect(git(drained, ['cat-file', '-t', 'blobtag'])).toBe('blob\n')
    expect(git(drained, ['rev-parse', 'blobtag'])).toBe(`${blob}\n`)
  })

  it('records the type in an annotated tag', async () => {
    const h = await harness()
    const blob = git(h.repo, ['rev-parse', 'HEAD:letters.txt']).trim()
    expect(await h.run(`tag -a annblob -m m ${blob}`)).toEqual([0, '', ''])
    const drained = await h.drain()
    expect(git(drained, ['cat-file', '-t', 'annblob'])).toBe('tag\n')
    expect(git(drained, ['cat-file', '-p', 'annblob']).split('\n')[1]).toBe('type blob')
  })
})

describe('git tag -n0', () => {
  it('prints bare names where -n1 pads them', async () => {
    const h = await harness()
    await h.run("tag -a v1 -m 'the message'")
    expect(await h.run('tag -n0')).toEqual([0, 'v1\n', ''])
    expect(await h.run('tag -n1')).toEqual([0, 'v1              the message\n', ''])
  })
})

describe('git restore --source', () => {
  it('takes a raw tree id', async () => {
    const h = await harness()
    const tree = git(h.repo, ['rev-parse', 'HEAD^{tree}']).trim()
    await write(h, 'letters.txt', 'edited\n')
    expect(await h.run(`restore --source=${tree} letters.txt`)).toEqual([0, '', ''])
    expect(git(await h.drain(), ['status', '--porcelain'])).toBe('')
  })

  it('still refuses a source that is no tree at all', async () => {
    const h = await harness()
    const [code, , err] = await h.run('restore --source=nosuch letters.txt')
    expect(code).toBe(128)
    expect(err).toBe('fatal: could not resolve nosuch\n')
  })
})

describe('a name that is a file on one side and a directory on the other', () => {
  it('replaces the file with the directory the source holds', async () => {
    let dir = ''
    const h = await harness((repo) => {
      mkdirSync(join(repo, 'slot'))
      writeFileSync(join(repo, 'slot/child'), 'inner\n')
      git(repo, ['add', 'slot'])
      git(repo, ['commit', '-q', '-m', 'dir'])
      dir = git(repo, ['rev-parse', 'HEAD^{tree}']).trim()
      git(repo, ['rm', '-q', '-r', 'slot'])
      writeFileSync(join(repo, 'slot'), 'flat\n')
      git(repo, ['add', 'slot'])
      git(repo, ['commit', '-q', '-m', 'flat'])
    })
    expect(await h.run(`restore --source=${dir} -SW slot`)).toEqual([0, '', ''])
    const drained = await h.drain()
    expect(git(drained, ['ls-files', 'slot'])).toBe('slot/child\n')
    expect(readFileSync(join(drained, 'slot/child'), 'utf8')).toBe('inner\n')
  })

  it('replaces the directory with the file the source holds', async () => {
    let flat = ''
    const h = await harness((repo) => {
      writeFileSync(join(repo, 'slot'), 'flat\n')
      git(repo, ['add', 'slot'])
      git(repo, ['commit', '-q', '-m', 'flat'])
      flat = git(repo, ['rev-parse', 'HEAD^{tree}']).trim()
      git(repo, ['rm', '-q', 'slot'])
      mkdirSync(join(repo, 'slot'))
      writeFileSync(join(repo, 'slot/child'), 'inner\n')
      git(repo, ['add', 'slot'])
      git(repo, ['commit', '-q', '-m', 'dir'])
    })
    expect(await h.run(`restore --source=${flat} -SW slot`)).toEqual([0, '', ''])
    const drained = await h.drain()
    expect(git(drained, ['ls-files', 'slot'])).toBe('slot\n')
    expect(readFileSync(join(drained, 'slot'), 'utf8')).toBe('flat\n')
  })
})

describe('an untracked path that collides with the target tree', () => {
  it('refuses a file standing where the target holds a directory', async () => {
    const h = await harness((repo) => {
      git(repo, ['checkout', '-q', '-b', 'other'])
      mkdirSync(join(repo, 'slot'))
      writeFileSync(join(repo, 'slot/file'), 'theirs\n')
      git(repo, ['add', 'slot'])
      git(repo, ['commit', '-q', '-m', 'dir'])
      git(repo, ['checkout', '-q', 'main'])
    })
    await write(h, 'slot', 'mine\n')
    const [code, , err] = await h.run('switch other')
    expect(code).toBe(1)
    expect(err).toBe(
      'error: The following untracked working tree files would be overwritten by ' +
        'checkout:\n\tslot\nPlease move or remove them before you switch branches.\nAborting\n',
    )
  })

  it('refuses a directory standing where the target holds a file', async () => {
    const h = await harness((repo) => {
      git(repo, ['checkout', '-q', '-b', 'other'])
      writeFileSync(join(repo, 'slot'), 'theirs\n')
      git(repo, ['add', 'slot'])
      git(repo, ['commit', '-q', '-m', 'file'])
      git(repo, ['checkout', '-q', 'main'])
    })
    await write(h, 'slot/file', 'mine\n')
    const [code, , err] = await h.run('switch other')
    expect(code).toBe(1)
    expect(err).toBe(
      'error: Updating the following directories would lose untracked files in ' +
        'them:\n\tslot\n\nAborting\n',
    )
  })
})

describe('a pathspec that begins with a dash', () => {
  it('moves it when the line escapes it with --', async () => {
    const h = await harness()
    await write(h, '-draft', 'x\n')
    await h.run('add -- -draft')
    expect(await h.run('mv -- -draft kept.txt')).toEqual([0, '', ''])
    expect(git(await h.drain(), ['status', '--porcelain'])).toBe('A  kept.txt\n')
  })

  it('removes it when the line escapes it with --', async () => {
    const h = await harness()
    await write(h, '-draft', 'x\n')
    await h.run('add -- -draft')
    await h.run('commit -m draft')
    expect(await h.run('rm -- -draft')).toEqual([0, "rm '-draft'\n", ''])
  })
})

describe('a rename that would leave a mount behind', () => {
  it('refuses a directory holding one', async () => {
    const h = await harness(undefined, '/repo/docs/inner')
    const [code, , err] = await h.run('mv docs notes')
    expect(code).toBe(128)
    expect(err).toBe("fatal: renaming 'docs' to 'notes' failed: Device or resource busy\n")
    expect(await h.run('status --porcelain')).toEqual([0, '', ''])
  })

  it('refuses the mount root itself', async () => {
    const h = await harness(undefined, '/repo/inner')
    await write(h, 'inner/one.md', 'x\n')
    await h.run('add inner')
    const [code, , err] = await h.run('mv inner elsewhere')
    expect(code).toBe(128)
    expect(err).toBe("fatal: renaming 'inner' to 'elsewhere' failed: Device or resource busy\n")
  })

  it('skips it under -k', async () => {
    const h = await harness(undefined, '/repo/docs/inner')
    expect(await h.run('mv -k docs notes')).toEqual([0, '', ''])
    expect(await h.run('status --porcelain')).toEqual([0, '', ''])
  })

  it('refuses a file moving into another mount', async () => {
    // The source is an ordinary tracked file, so neither "is a mount root"
    // nor "holds one" catches it. The rename op binds to the backend serving
    // the source, so the write would land in the repository's own mount at a
    // path the inner one serves: the file ends up hidden behind that mount
    // while the index names the new path.
    const h = await harness(undefined, '/repo/inner')
    await write(h, 'one.md', 'x\n')
    await h.run('add one.md')
    const [code, , err] = await h.run('mv one.md inner/one.md')
    expect(code).toBe(128)
    expect(err).toBe("fatal: renaming 'one.md' to 'inner/one.md' failed: Device or resource busy\n")
  })

  it('refuses a file moving out of a nested mount', async () => {
    const h = await harness(undefined, '/repo/inner')
    await write(h, 'inner/one.md', 'x\n')
    await h.run('add inner/one.md')
    const [code, , err] = await h.run('mv inner/one.md one.md')
    expect(code).toBe(128)
    expect(err).toBe("fatal: renaming 'inner/one.md' to 'one.md' failed: Device or resource busy\n")
  })

  it('still moves inside one mount', async () => {
    // The destination check compares the two ends, so an ordinary move that
    // never leaves the repository's own mount is untouched by it.
    const h = await harness(undefined, '/repo/inner')
    await write(h, 'one.md', 'x\n')
    await h.run('add one.md')
    expect(await h.run('mv one.md docs/one.md')).toEqual([0, '', ''])
  })
})

describe('a working-tree removal that would take a mount with it', () => {
  it('refuses to replace a directory holding one', async () => {
    // The tree records a file where the working tree has a directory, so
    // restoring it means removing the directory whole. A nested mount inside
    // is another backend entirely: readdir merges it into the listing, so the
    // walk would empty a store no branch recorded and then take its root.
    const h = await harness(undefined, '/repo/slot/data')
    await write(h, 'slot/data/precious.md', 'precious\n')
    // The harness creates the mount's parent so `ensureDir` cannot stop at
    // it; dropped again here, because what is committed at this name is a
    // file and only the parent backend can hold it.
    await h.ws.dispatch('rmdir', '/repo/slot')
    await h.ws.shell("printf 'i am a file\n' > /repo/slot")
    expect((await h.run('add slot'))[0]).toBe(0)
    expect((await h.run('commit -m slotted'))[0]).toBe(0)
    await h.ws.dispatch('unlink', '/repo/slot')
    await h.ws.dispatch('mkdir', '/repo/slot')
    const [code, , err] = await h.run('restore slot')
    expect([code, err]).toEqual([
      128,
      "fatal: cannot remove '/repo/slot': '/repo/slot/data' is a mount root\n",
    ])
    expect(await h.read('/repo/slot/data/precious.md')).not.toBeNull()
  })

  it('leaves a mount root alone when pruning empty parents', async () => {
    // The other removal path: git drops a directory the moment its last
    // tracked file leaves it, and the mount root is not git's to drop.
    const h = await harness(undefined, '/repo/slot/data')
    await write(h, 'slot/data/x.md', 'x\n')
    expect((await h.run('add slot/data/x.md'))[0]).toBe(0)
    expect((await h.run('commit -m inside'))[0]).toBe(0)
    expect((await h.run('rm slot/data/x.md'))[0]).toBe(0)
    expect(await readNames(h.dispatch, PathSpec.fromStrPath('/repo/slot/data'))).toEqual([])
  })
})

describe('a gitlink in the tree', () => {
  it('leaves the working tree it already has alone', async () => {
    // A 160000 entry names a commit in another repository. git checks out no
    // submodule content without --recurse-submodules, so all the entry asks of
    // the working tree is that a directory stand at the name: reading it as a
    // blob wrote an empty file over the whole directory, untracked work
    // included.
    const h = await harness((repo) => {
      gitlinkIndex(repo, 'sub')
    })
    expect(await h.run('restore sub')).toEqual([0, '', ''])
    expect(await h.read('/repo/sub/keep.md')).not.toBeNull()
  })

  it('makes a directory when nothing is there', async () => {
    const h = await harness((repo) => {
      gitlinkIndex(repo, 'sub')
    })
    await removeTree(h.dispatch, PathSpec.fromStrPath('/repo/sub'))
    expect(await h.run('restore sub')).toEqual([0, '', ''])
    expect(await readNames(h.dispatch, PathSpec.fromStrPath('/repo/sub'))).toEqual([])
    // A directory, not a file: readNames answers empty for both, so the write
    // that used to land here is ruled out by asking for the file back.
    expect(await h.read('/repo/sub')).toBeNull()
  })

  it('replaces a regular file standing at the name', async () => {
    const h = await harness((repo) => {
      gitlinkIndex(repo, 'sub')
    })
    await removeTree(h.dispatch, PathSpec.fromStrPath('/repo/sub'))
    await h.ws.shell("printf 'i am a file\\n' > /repo/sub")
    expect(await h.run('restore sub')).toEqual([0, '', ''])
    expect(await h.read('/repo/sub')).toBeNull()
  })

  it('keeps a child the restored source drops', async () => {
    // The entry asks for the directory and nothing under it: git leaves a
    // file standing there alone. Removing it here loses content nothing has
    // a copy of, since the source tree never held it. git refuses to stage
    // the child at all (`is in submodule`), so the index never holds both.
    const h = await harness((repo) => {
      gitlinkIndex(repo, 'sub')
    })
    await write(h, 'sub/child.md', 'child\n')
    expect((await h.run('add sub/child.md'))[0]).toBe(128)
    expect(await h.run('restore --staged --worktree sub')).toEqual([0, '', ''])
    expect(await h.read('/repo/sub/child.md')).not.toBeNull()
    const drained = await h.drain()
    expect(git(drained, ['ls-files', 'sub/child.md'])).toBe('')
  })

  it('makes a directory the entries after it share', async () => {
    // `a/0` makes `a`, the gitlink makes `a/b`, and `a/b/z` lands in the
    // directory the gitlink made, which the checkout must not make again.
    const h = await harness((repo) => {
      gitlinkBranch(repo, 'linked', 'a/b/sub', ['a/0', 'a/b/z'])
    })
    expect((await h.run('checkout linked'))[0]).toBe(0)
    expect(DEC.decode((await h.read('/repo/a/b/z')) ?? undefined)).toBe('beside\n')
  })

  it('lands over a directory holding untracked files', async () => {
    // A gitlink asks for a directory, so the one already standing is what it
    // asked for and nothing in it is lost. The collision check read it as a
    // file replacing the directory and aborted a switch git takes.
    const h = await harness((repo) => {
      gitlinkBranch(repo, 'linked', 'sub')
    })
    await write(h, 'sub/keep.md', 'keep\n')
    expect((await h.run('checkout linked'))[0]).toBe(0)
    expect(await h.read('/repo/sub/keep.md')).not.toBeNull()
  })

  it('rmdirs an empty one the source drops', async () => {
    // What stands at a 160000 entry is a directory, so removing the entry is
    // an rmdir: the unlink died on it with the index already written.
    const h = await harness((repo) => {
      gitlinkIndex(repo, 'sub')
    })
    await h.ws.dispatch('unlink', '/repo/sub/keep.md')
    expect(await h.run('restore --source=HEAD~1 --staged --worktree sub')).toEqual([0, '', ''])
    const drained = await h.drain()
    expect(existsSync(join(drained, 'sub'))).toBe(false)
  })

  it('warns and keeps one that is not empty', async () => {
    // git warns and goes on rather than failing: the checkout succeeded, and
    // what is left is a directory it will not empty for anyone.
    const h = await harness((repo) => {
      gitlinkIndex(repo, 'sub')
    })
    expect(await h.run('restore --source=HEAD~1 --staged --worktree sub')).toEqual([
      0,
      '',
      "warning: unable to rmdir 'sub': Directory not empty\n",
    ])
    expect(await h.read('/repo/sub/keep.md')).not.toBeNull()
  })

  it('rmdirs one a branch switch drops', async () => {
    const h = await harness((repo) => {
      git(repo, ['branch', 'plain'])
      gitlinkIndex(repo, 'sub')
    })
    await h.ws.dispatch('unlink', '/repo/sub/keep.md')
    const [code, , err] = await h.run('checkout plain')
    expect([code, err]).toEqual([0, "Switched to branch 'plain'\n"])
    const drained = await h.drain()
    expect(existsSync(join(drained, 'sub'))).toBe(false)
  })

  it('warns on a branch switch that cannot empty it', async () => {
    const h = await harness((repo) => {
      git(repo, ['branch', 'plain'])
      gitlinkIndex(repo, 'sub')
    })
    const [code, , err] = await h.run('checkout plain')
    expect([code, err]).toEqual([
      0,
      "warning: unable to rmdir 'sub': Directory not empty\nSwitched to branch 'plain'\n",
    ])
    expect(await h.read('/repo/sub/keep.md')).not.toBeNull()
  })

  it('still refuses an untracked file where it lands', async () => {
    // The other half of git's rule: the directory cannot be made without
    // deleting the file, so this one is named and refused.
    const h = await harness((repo) => {
      gitlinkBranch(repo, 'linked', 'sub')
    })
    await h.ws.shell("printf 'mine\\n' > /repo/sub")
    const [code, , err] = await h.run('checkout linked')
    expect(code).toBe(1)
    expect(err).toContain('would be overwritten by checkout:\n\tsub\n')
  })
})

describe('a peel in the middle of a revision', () => {
  it('walks on from the commit it peeled to', async () => {
    // A peel used to be read only at the end of a revision, so every chain
    // that went on after one was refused although git takes it.
    const h = await harness()
    expect(await h.run('tag chained HEAD^{commit}~1')).toEqual([0, '', ''])
    expect(await h.run('tag plain HEAD~1')).toEqual([0, '', ''])
    const drained = await h.drain()
    expect(git(drained, ['rev-parse', 'chained'])).toBe(git(drained, ['rev-parse', 'plain']))
  })

  it('peels what a step arrived at', async () => {
    const h = await harness()
    expect(await h.run('tag treeish HEAD~1^{commit}')).toEqual([0, '', ''])
    const drained = await h.drain()
    expect(git(drained, ['rev-parse', 'treeish'])).toBe(git(drained, ['rev-parse', 'HEAD~1']))
  })

  it('refuses a step off something that is no commit', async () => {
    // git dies here too: a tree has no parent, so the step has nothing to
    // walk.
    const h = await harness()
    expect((await h.run('tag broken HEAD^{tree}~1'))[0]).toBe(128)
    expect(await h.run('tag -l')).toEqual([0, '', ''])
  })
})

describe('an ancestry suffix that is not a step', () => {
  it('writes no tag', async () => {
    // Every character used to count as another first-parent hop, so `HEAD^x`
    // resolved to `HEAD^^` and the tag landed on a commit nobody named.
    const h = await harness()
    expect(await h.run('tag release HEAD^x')).toEqual([
      128,
      '',
      "fatal: Failed to resolve 'HEAD^x' as a valid ref.\n",
    ])
    expect(await h.run('tag -l')).toEqual([0, '', ''])
    // The unicode digit is the same refusal: the count scans ASCII only, so
    // what is left over is not another step either.
    expect((await h.run('tag release main~٣'))[0]).toBe(128)
  })

  it('still takes the steps git does take', async () => {
    const h = await harness()
    expect(await h.run('tag first HEAD^')).toEqual([0, '', ''])
    expect(await h.run('tag here HEAD^0')).toEqual([0, '', ''])
    expect(await h.run('tag mixed HEAD^~')).toEqual([0, '', ''])
    expect(await h.run('tag -l')).toEqual([0, 'first\nhere\nmixed\n', ''])
  })
})

describe('a mount met halfway through a worktree pass', () => {
  it('stops the switch before the first path is written', async () => {
    // The refusal lives in the removal that meets the mount, which the write
    // loop reaches one entry at a time. A branch that changes an earlier path
    // too would have had that path written already, so the fatal left the
    // working tree on the target's content with HEAD and the index still on
    // the branch being left.
    const h = await harness(undefined, '/repo/slot/data')
    await h.ws.dispatch('rmdir', '/repo/slot')
    await write(h, '.gitignore', 'ignored.txt\n')
    expect((await h.run('add .gitignore'))[0]).toBe(0)
    expect((await h.run('commit -m ignores'))[0]).toBe(0)
    expect((await h.run('checkout -b slotted'))[0]).toBe(0)
    await write(h, 'numbers.txt', 'edited\n')
    await h.ws.shell("printf 'v2\\n' > /repo/slot")
    expect((await h.run('add numbers.txt slot'))[0]).toBe(0)
    expect((await h.run('commit -m two'))[0]).toBe(0)
    expect((await h.run('checkout main'))[0]).toBe(0)
    // Only ignored content, so no collision list names the directory and the
    // write loop is what would meet the mount.
    await h.ws.dispatch('mkdir', '/repo/slot')
    await h.ws.shell("printf 'x\\n' > /repo/slot/ignored.txt")
    const before = await h.read('/repo/numbers.txt')
    const [code, , err] = await h.run('checkout slotted')
    expect([code, err]).toEqual([
      128,
      "fatal: cannot remove '/repo/slot': '/repo/slot/data' is a mount root\n",
    ])
    // Nothing moved: the earlier path still holds what it held.
    expect(await h.read('/repo/numbers.txt')).toEqual(before)
    expect(await h.run('status --porcelain')).toEqual([0, '', ''])
  })

  it('leaves the index alone when -SW cannot finish', async () => {
    // -SW stages first and restores after, so a refusal in the second pass
    // used to leave the index moved and the working tree exactly as it was: a
    // fatal that changed something, which this verb has no wording for.
    const h = await harness(undefined, '/repo/slot/data')
    await write(h, 'slot/data/precious.md', 'precious\n')
    await h.ws.dispatch('rmdir', '/repo/slot')
    await h.ws.shell("printf 'i am a file\\n' > /repo/slot")
    expect((await h.run('add slot'))[0]).toBe(0)
    expect((await h.run('commit -m slotted'))[0]).toBe(0)
    await h.ws.dispatch('unlink', '/repo/slot')
    await h.ws.dispatch('mkdir', '/repo/slot')
    expect((await h.run('rm --cached slot'))[0]).toBe(0)
    const before = (await h.run('status --porcelain'))[1]
    expect(before).toContain('D  slot\n')
    const [code, , err] = await h.run('restore -SW slot')
    expect([code, err]).toEqual([
      128,
      "fatal: cannot remove '/repo/slot': '/repo/slot/data' is a mount root\n",
    ])
    expect((await h.run('status --porcelain'))[1]).toBe(before)
    expect(await h.read('/repo/slot/data/precious.md')).not.toBeNull()
  })

  it('lets --staged through, since it never touches the working tree', async () => {
    const h = await harness(undefined, '/repo/slot/data')
    await h.ws.dispatch('rmdir', '/repo/slot')
    await h.ws.shell("printf 'i am a file\\n' > /repo/slot")
    expect((await h.run('add slot'))[0]).toBe(0)
    expect((await h.run('commit -m slotted'))[0]).toBe(0)
    await h.ws.dispatch('unlink', '/repo/slot')
    await h.ws.dispatch('mkdir', '/repo/slot')
    expect((await h.run('rm --cached slot'))[0]).toBe(0)
    expect(await h.run('restore --staged slot')).toEqual([0, '', ''])
    expect((await h.run('status --porcelain'))[1]).toContain(' D slot\n')
  })
})

describe('git rm meeting a link above the tracked path', () => {
  it('refuses it as a local modification', async () => {
    // The walk lstats, so the link hides the tracked file and the path reads
    // as deleted, which is what git's own status says too. git rm does not
    // read it that way: its lstat resolves the leading component and finds
    // another file entirely.
    const h = await harness()
    await h.ws.shell('mkdir /repo/slot')
    await write(h, 'slot/child', 'tracked\n')
    await h.ws.shell('mkdir /repo/away')
    await h.ws.shell("printf 'other\n' > /repo/away/child")
    expect((await h.run('add slot/child'))[0]).toBe(0)
    expect((await h.run('commit -m slotted'))[0]).toBe(0)
    await h.ws.shell('rm -rf /repo/slot')
    await h.ws.shell('ln -s /repo/away /repo/slot')
    expect((await h.run('status --short'))[1]).toContain(' D slot/child\n')
    const [code, , err] = await h.run('rm slot/child')
    expect([code, err]).toEqual([
      1,
      'error: the following file has local modifications:\n' +
        '    slot/child\n' +
        '(use --cached to keep the file, or -f to force removal)\n',
    ])
    expect(await h.read('/repo/away/child')).not.toBeNull()
  })

  it('removes it when the link points past it', async () => {
    // Nothing at the other end, so git has nothing to lose and stages the
    // deletion.
    const h = await harness()
    await h.ws.shell('mkdir /repo/slot')
    await write(h, 'slot/child', 'tracked\n')
    await h.ws.shell('mkdir /repo/away')
    expect((await h.run('add slot/child'))[0]).toBe(0)
    expect((await h.run('commit -m slotted'))[0]).toBe(0)
    await h.ws.shell('rm -rf /repo/slot')
    await h.ws.shell('ln -s /repo/away /repo/slot')
    expect(await h.run('rm slot/child')).toEqual([0, "rm 'slot/child'\n", ''])
  })
})

describe('git tag -n with a count git reserves', () => {
  it('refuses anything below the sentinel', async () => {
    const h = await harness()
    await h.run('tag v1')
    expect(await h.run('tag -n-2')).toEqual([
      128,
      '',
      'fatal: positive value expected contents:lines=-2\n',
    ])
    // The format is parsed before any ref is read, so a pattern matching
    // nothing does not get the line off the hook.
    expect((await h.run('tag -n-5 nosuch'))[0]).toBe(128)
    // And the list-mode refusal still outranks it.
    expect((await h.run('tag -d -n-2 v1'))[2]).toBe(
      "fatal: the '-n' option is only allowed in list mode\n",
    )
  })

  it('reads -n-1 as no -n at all', async () => {
    const h = await harness()
    await h.run('tag v1')
    expect((await h.run('tag -d -n-1 v1'))[0]).toBe(0)
    expect(await h.run('tag -n-1 -a later -m m')).toEqual([0, '', ''])
    expect(await h.run('tag -n-1')).toEqual([0, 'later\n', ''])
  })
})

describe('a restore source spelled as a tree expression', () => {
  it('takes a tree peel', async () => {
    // git's own help says --source <tree-ish>, and a peel is the ordinary way
    // to spell one. Probed on git 2.50.1: exit 0.
    const h = await harness()
    await write(h, 'letters.txt', 'edited\n')
    expect(await h.run('restore --source=HEAD^{tree} letters.txt')).toEqual([0, '', ''])
  })

  it('takes a tag peel', async () => {
    const h = await harness((repo) => {
      git(repo, ['tag', 'v1'])
    })
    await write(h, 'letters.txt', 'edited\n')
    expect(await h.run('restore --source=v1^{tree} letters.txt')).toEqual([0, '', ''])
  })

  it('takes a subtree named at a path', async () => {
    const h = await harness((repo) => {
      mkdirSync(join(repo, 'sub'))
      writeFileSync(join(repo, 'sub', 'letters.txt'), 'nested\n')
      git(repo, ['add', 'sub'])
      git(repo, ['commit', '-m', 'nested'])
    })
    expect(await h.run('restore --source=HEAD:sub letters.txt')).toEqual([0, '', ''])
    expect(DEC.decode((await h.read('/repo/letters.txt')) ?? undefined)).toBe('nested\n')
  })

  it('names the object by its id when it is no tree', async () => {
    // git reports the object it reached, not the spelling: the name resolved
    // fine and what it found was the problem.
    const h = await harness()
    const [code, , err] = await h.run('restore --source=HEAD:letters.txt letters.txt')
    expect(code).toBe(128)
    expect(err).toMatch(/^fatal: unable to read tree \([0-9a-f]{40}\)\n$/)
  })

  it('names the spelling when the peel resolves to nothing', async () => {
    const h = await harness()
    const [code, , err] = await h.run('restore --source=nosuch^{tree} letters.txt')
    expect(code).toBe(128)
    expect(err).toBe('fatal: could not resolve nosuch^{tree}\n')
  })
})

describe('a restore writing a file over an occupied directory', () => {
  it('replaces the directory, untracked child and all', async () => {
    // The source keeps letters.txt as a file, the index keeps
    // letters.txt/child, and an untracked letters.txt/keep holds the
    // directory open. git replaces the whole directory here and exits 0
    // (probed on git 2.50.1); the write would otherwise fail with the index
    // already changed.
    const h = await harness()
    const tree = (await h.run('rev-parse HEAD^{tree}'))[1].trim()
    await h.run('rm --cached letters.txt')
    await h.ws.dispatch('unlink', '/repo/letters.txt')
    await write(h, 'letters.txt/child', 'inner\n')
    await h.run('add letters.txt/child')
    await write(h, 'letters.txt/keep', 'untracked\n')
    expect(await h.run(`restore --source=${tree} -SW letters.txt`)).toEqual([0, '', ''])
    expect(DEC.decode((await h.read('/repo/letters.txt')) ?? undefined)).toBe(
      'alpha\nbeta\ngamma\ndelta\n',
    )
  })
})

describe('a switch while the index is unmerged', () => {
  it('refuses before it moves anything', async () => {
    const h = await harness((repo) => {
      git(repo, ['branch', 'sidebar'])
      conflictIndex(repo, 'letters.txt')
    })
    expect(await h.run('switch sidebar')).toEqual([
      1,
      'letters.txt: needs merge\n',
      'error: you need to resolve your current index first\n',
    ])
    const drained = await h.drain()
    expect(git(drained, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('main\n')
    expect(git(drained, ['status', '--porcelain'])).toBe('UU letters.txt\n')
  })

  it('refuses a detach at the commit HEAD already names', async () => {
    const h = await harness((repo) => {
      conflictIndex(repo, 'letters.txt')
    })
    const [code, out] = await h.run('switch --detach HEAD')
    expect([code, out]).toEqual([1, 'letters.txt: needs merge\n'])
  })

  it('lets a branch created here through, because nothing moves', async () => {
    const h = await harness((repo) => {
      conflictIndex(repo, 'letters.txt')
    })
    expect(await h.run('switch -c sidebar')).toEqual([
      0,
      '',
      "Switched to a new branch 'sidebar'\n",
    ])
    const drained = await h.drain()
    expect(git(drained, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('sidebar\n')
    expect(git(drained, ['status', '--porcelain'])).toBe('UU letters.txt\n')
  })

  it('refuses the same branch once a start point is named', async () => {
    const h = await harness((repo) => {
      conflictIndex(repo, 'letters.txt')
    })
    const [code, out] = await h.run('switch -c sidebar HEAD')
    expect([code, out]).toEqual([1, 'letters.txt: needs merge\n'])
  })

  it('refuses the branch HEAD already names', async () => {
    // The shortcut moves nothing, which is not the same as having nothing to
    // check: git reads the index before it answers, so "Already on" cannot be
    // read as proof the repository is in a state anything can be built on.
    const clean = await harness()
    expect(await clean.run('switch main')).toEqual([0, '', "Already on 'main'\n"])
    const h = await harness((repo) => {
      conflictIndex(repo, 'letters.txt')
    })
    expect(await h.run('switch main')).toEqual([
      1,
      'letters.txt: needs merge\n',
      'error: you need to resolve your current index first\n',
    ])
  })

  it('refuses a checkout of the branch HEAD already names', async () => {
    const h = await harness((repo) => {
      conflictIndex(repo, 'letters.txt')
    })
    expect(await h.run('checkout main')).toEqual([
      1,
      'letters.txt: needs merge\n',
      'error: you need to resolve your current index first\n',
    ])
  })
})

describe('a name that swaps between file and directory across branches', () => {
  it('switches from the file to the directory', async () => {
    const h = await harness((repo) => {
      // Both trees are built with the real binary, because a swap this
      // shape is exactly what the verbs under test used to get wrong.
      writeFileSync(join(repo, 'slot'), 'flat\n')
      git(repo, ['add', 'slot'])
      git(repo, ['commit', '-m', 'flat'])
      git(repo, ['checkout', '-q', '-b', 'other'])
      git(repo, ['rm', '-q', 'slot'])
      mkdirSync(join(repo, 'slot'))
      writeFileSync(join(repo, 'slot', 'child'), 'deep\n')
      git(repo, ['add', 'slot'])
      git(repo, ['commit', '-m', 'deep'])
      git(repo, ['checkout', '-q', 'main'])
    })
    expect(await h.run('switch other')).toEqual([0, '', "Switched to branch 'other'\n"])
    const drained = await h.drain()
    expect(readFileSync(join(drained, 'slot', 'child'), 'utf8')).toBe('deep\n')
    expect(git(drained, ['status', '--porcelain'])).toBe('')
  })

  it('switches from the directory back to the file', async () => {
    const h = await harness((repo) => {
      mkdirSync(join(repo, 'slot'))
      writeFileSync(join(repo, 'slot', 'child'), 'deep\n')
      git(repo, ['add', 'slot'])
      git(repo, ['commit', '-m', 'deep'])
      git(repo, ['checkout', '-q', '-b', 'other'])
      git(repo, ['rm', '-q', 'slot/child'])
      writeFileSync(join(repo, 'slot'), 'flat\n')
      git(repo, ['add', 'slot'])
      git(repo, ['commit', '-m', 'flat'])
      git(repo, ['checkout', '-q', 'main'])
    })
    expect(await h.run('switch other')).toEqual([0, '', "Switched to branch 'other'\n"])
    const drained = await h.drain()
    expect(readFileSync(join(drained, 'slot'), 'utf8')).toBe('flat\n')
    expect(git(drained, ['status', '--porcelain'])).toBe('')
  })
})

describe('a restore naming an unmerged path', () => {
  it('refuses when the source holds nothing to put back', async () => {
    const h = await harness((repo) => {
      // Added on this side only, so HEAD holds nothing to restore from
      // and the index holds no stage 0 either.
      writeFileSync(join(repo, 'fresh.txt'), 'mine\n')
      git(repo, ['add', 'fresh.txt'])
      conflictIndex(repo, 'fresh.txt', [2, 3])
    })
    expect(await h.run('restore --staged fresh.txt')).toEqual([
      1,
      '',
      "error: path 'fresh.txt' is unmerged\n",
    ])
    expect(git(await h.drain(), ['ls-files', '-u'])).not.toBe('')
  })

  it('refuses a working-tree restore, whose source is the index', async () => {
    const h = await harness((repo) => {
      conflictIndex(repo, 'letters.txt')
    })
    expect(await h.run('restore letters.txt')).toEqual([
      1,
      '',
      "error: path 'letters.txt' is unmerged\n",
    ])
  })

  it('names every one it cannot restore', async () => {
    const h = await harness((repo) => {
      conflictIndex(repo, 'letters.txt')
      conflictIndex(repo, 'numbers.txt')
    })
    const [code, , err] = await h.run('restore letters.txt numbers.txt')
    expect([code, err]).toEqual([
      1,
      "error: path 'letters.txt' is unmerged\nerror: path 'numbers.txt' is unmerged\n",
    ])
  })
})

describe('a tag target spelled as an object expression', () => {
  it('takes a tree', async () => {
    const h = await harness()
    expect(await h.run('tag treetag HEAD^{tree}')).toEqual([0, '', ''])
    const drained = await h.drain()
    expect(git(drained, ['cat-file', '-t', 'treetag']).trim()).toBe('tree')
    expect(git(drained, ['rev-parse', 'treetag'])).toBe(git(drained, ['rev-parse', 'HEAD^{tree}']))
  })

  it('takes a blob at a path', async () => {
    const h = await harness()
    expect(await h.run('tag blobtag HEAD:letters.txt')).toEqual([0, '', ''])
    const drained = await h.drain()
    expect(git(drained, ['cat-file', '-t', 'blobtag']).trim()).toBe('blob')
    expect(git(drained, ['rev-parse', 'blobtag'])).toBe(
      git(drained, ['rev-parse', 'HEAD:letters.txt']),
    )
  })

  it('records the type on an annotated tag', async () => {
    const h = await harness()
    expect((await h.run('tag -a -m msg noted HEAD:letters.txt'))[0]).toBe(0)
    expect(git(await h.drain(), ['cat-file', '-p', 'noted'])).toContain('type blob')
  })

  it('refuses one that resolves to nothing', async () => {
    const h = await harness()
    expect(await h.run('tag missed HEAD:nosuch')).toEqual([
      128,
      '',
      "fatal: Failed to resolve 'HEAD:nosuch' as a valid ref.\n",
    ])
  })
})

/**
 * What `.git/HEAD` holds, read back through the mount.
 *
 * A repository with no commits cannot be drained and handed to the real binary:
 * `git init` leaves `objects` and `refs` empty, the drain copies files rather
 * than directories, and git reads the result as no repository at all. So the
 * unborn cases assert against the mount, which is where the state they are
 * about lives.
 */
async function headOf(h: Harness): Promise<string> {
  const raw = await h.read('/repo/.git/HEAD')
  return raw === null ? '' : DEC.decode(raw).trim()
}

/**
 * Replace a built fixture with a repository that has no commits.
 *
 * Used as a `prepare` callback: the builder's whole job is to produce
 * history, so an unborn HEAD is reached by discarding what it made rather
 * than by keeping a second builder in step with the first.
 */
function unborn(repo: string): void {
  for (const name of readdirSync(repo)) rmSync(join(repo, name), { recursive: true, force: true })
  execFileSync('git', ['init', '-q', '-b', 'main', repo], { stdio: 'ignore' })
}

describe('git switch on an unborn HEAD', () => {
  it('creates the branch with no start point', async () => {
    const h = await harness(unborn)
    expect(await h.run('switch -c topic')).toEqual([0, '', "Switched to a new branch 'topic'\n"])
    expect(await headOf(h)).toBe('ref: refs/heads/topic')
    // No ref and no reflog: a branch with no commit is a name and nothing
    // else, which is why git can make one here at all.
    expect(await h.read('/repo/.git/refs/heads/topic')).toBe(null)
    expect(await h.read('/repo/.git/logs/HEAD')).toBe(null)
  })

  it('refuses a start point', async () => {
    const h = await harness(unborn)
    expect(await h.run('switch -c topic main')).toEqual([
      128,
      '',
      'fatal: invalid reference: main\n',
    ])
    expect(await headOf(h)).toBe('ref: refs/heads/main')
  })

  it('refuses an invalid branch name', async () => {
    const h = await harness(unborn)
    const [code, , err] = await h.run('switch -c ../../evil')
    expect(code).toBe(128)
    expect(err.startsWith("fatal: '../../evil' is not a valid branch name\n")).toBe(true)
    expect(await headOf(h)).toBe('ref: refs/heads/main')
  })

  it('is not already on the branch HEAD names', async () => {
    // HEAD names it, but the ref has never been written, so there is no
    // commit to be on. Reading the name alone answered "Already on" at exit
    // 0; git resolves it first and dies, which is what leaves `switch -c` as
    // the only line an unborn HEAD accepts.
    const h = await harness(unborn)
    expect(await h.run('switch main')).toEqual([128, '', 'fatal: invalid reference: main\n'])
    expect(await headOf(h)).toBe('ref: refs/heads/main')
  })

  it('refuses the branch it just created, for the same reason', async () => {
    const h = await harness(unborn)
    expect((await h.run('switch -c topic'))[0]).toBe(0)
    expect(await h.run('switch topic')).toEqual([128, '', 'fatal: invalid reference: topic\n'])
  })
})

describe('staged work carried across a switch', () => {
  it('keeps a staged addition staged', async () => {
    const h = await harness()
    expect((await h.run('branch other'))[0]).toBe(0)
    await h.ws.shell('echo new > /repo/added.txt')
    expect((await h.run('add added.txt'))[0]).toBe(0)
    expect(await h.run('switch other')).toEqual([
      0,
      'A\tadded.txt\n',
      "Switched to branch 'other'\n",
    ])
    expect(git(await h.drain(), ['status', '--porcelain'])).toBe('A  added.txt\n')
  })

  it('keeps a staged deletion staged', async () => {
    const h = await harness()
    expect((await h.run('branch other'))[0]).toBe(0)
    expect((await h.run('rm --cached letters.txt'))[0]).toBe(0)
    expect(await h.run('switch other')).toEqual([
      0,
      'D\tletters.txt\n',
      "Switched to branch 'other'\n",
    ])
    // The file itself stays where it is, now untracked: git carries the
    // staged deletion rather than writing the branch's copy back over it.
    expect(git(await h.drain(), ['status', '--porcelain'])).toBe('D  letters.txt\n?? letters.txt\n')
  })

  it('letters a carried worktree edit by where it stands', async () => {
    const h = await harness()
    expect((await h.run('branch other'))[0]).toBe(0)
    await h.ws.shell('echo edited > /repo/letters.txt')
    expect(await h.run('switch other')).toEqual([
      0,
      'M\tletters.txt\n',
      "Switched to branch 'other'\n",
    ])
  })
})

describe('git restore before the first commit', () => {
  it('refuses to restore the index', async () => {
    const h = await harness(unborn)
    await h.ws.shell('echo hi > /repo/f.txt')
    expect((await h.run('add f.txt'))[0]).toBe(0)
    expect(await h.run('restore --staged f.txt')).toEqual([
      128,
      '',
      'fatal: could not resolve HEAD\n',
    ])
    // The refusal comes before the index is touched: reading the unborn
    // HEAD as an empty tree unstaged the path and said nothing.
    expect(await h.run('status --short')).toEqual([0, 'A  f.txt\n', ''])
  })

  it('refuses both targets together the same way', async () => {
    const h = await harness(unborn)
    await h.ws.shell('echo hi > /repo/f.txt')
    expect((await h.run('add f.txt'))[0]).toBe(0)
    expect(await h.run('restore -SW f.txt')).toEqual([128, '', 'fatal: could not resolve HEAD\n'])
  })

  it('still restores the working tree from the index', async () => {
    const h = await harness(unborn)
    await h.ws.shell('echo hi > /repo/f.txt')
    expect((await h.run('add f.txt'))[0]).toBe(0)
    await h.ws.shell('echo edited > /repo/f.txt')
    expect(await h.run('restore f.txt')).toEqual([0, '', ''])
    expect(DEC.decode((await h.ws.shell('cat /repo/f.txt')).stdout)).toBe('hi\n')
  })
})

describe('blockingRef', () => {
  it('finds a ref above the new one, at any depth', () => {
    const known = new Set(['refs/tags/foo', 'refs/heads/main'])
    expect(blockingRef(known, 'refs/tags/foo/bar')).toBe('refs/tags/foo')
    expect(blockingRef(known, 'refs/tags/foo/bar/baz')).toBe('refs/tags/foo')
  })

  it('finds a ref below the new one, in an ordered walk', () => {
    // git names one ref, so the answer must not depend on iteration order.
    const known = new Set(['refs/tags/foo/c', 'refs/tags/foo/a'])
    expect(blockingRef(known, 'refs/tags/foo')).toBe('refs/tags/foo/a')
  })

  it('leaves a ref with no collision alone', () => {
    const known = new Set(['refs/tags/foo', 'refs/heads/main'])
    expect(blockingRef(known, 'refs/tags/other')).toBeNull()
    // A prefix that is not a whole path segment is not a collision, and the
    // ref itself existing is a different refusal.
    expect(blockingRef(known, 'refs/tags/foobar')).toBeNull()
    expect(blockingRef(known, 'refs/tags/foo')).toBeNull()
  })
})

/** The session's files over a fake dispatcher, a mount table and a hide list. */
function filesOver(dispatch: CallerDispatchFn, roots: string[] = [], hidden: string[] = []): Files {
  const vis = hidden.length === 0 ? null : { ...DEFAULT_VISIBILITY, paths: classifyPaths(hidden) }
  return new Files(dispatch, readers(['/', ...roots.map((root) => `${root}/`)], null, vis))
}

/** A dispatcher that records every op and lists nothing. */
function quiet(): { calls: [string, string][]; dispatch: CallerDispatchFn } {
  const calls: [string, string][] = []
  const dispatch: CallerDispatchFn = (op, path) => {
    calls.push([op, path.virtual])
    if (op === 'readdir') return Promise.resolve([[], new IOResult()])
    return Promise.resolve([null, new IOResult()])
  }
  return { calls, dispatch }
}

/** A file at /repo/slot with the bits it was given, or nothing there, under directories; it records each setattr. */
function holding(present: boolean, mode: number | null) {
  const state = { present, mode, set: [] as number[] }
  const dispatch: CallerDispatchFn = (op, path, _args, kwargs) => {
    const where = path.virtual
    if (op === 'stat') {
      if (where !== '/repo/slot') {
        const name = where.slice(where.lastIndexOf('/') + 1)
        return Promise.resolve([new FileStat({ name, type: FileType.DIRECTORY }), new IOResult()])
      }
      if (!state.present) {
        return Promise.reject(Object.assign(new Error(where), { code: 'ENOENT' }))
      }
      return Promise.resolve([
        new FileStat({ name: 'slot', type: FileType.FILE, mode: state.mode }),
        new IOResult(),
      ])
    }
    if (op === 'write') state.present = true
    if (op === 'setattr') {
      const bits = Number(kwargs?.mode)
      state.set.push(bits)
      state.mode = bits
      return Promise.resolve([{}, new IOResult()])
    }
    return Promise.resolve([null, new IOResult()])
  }
  return { state, dispatch }
}

// A checkout writes thousands of files: the setattr after each runs only when
// it changes the bits, a new file rendering 644 and a write keeping what a file
// had.
describe('restoreEntry', () => {
  it.each([
    [false, null, '100644', []],
    [false, null, '100755', [0o755]],
    [true, null, '100644', []],
    [true, 0o755, '100644', [0o644]],
    [true, 0o644, '100755', [0o755]],
    [true, 0o755, '100755', []],
  ] as const)(
    'present %s with bits %s restored as %s sets %j',
    async (present, had, mode, want) => {
      const { state, dispatch } = holding(present, had)
      const files = filesOver(dispatch)
      const slot = PathSpec.fromStrPath('/repo/slot')
      await restoreEntry(files, slot, mode, new Uint8Array([120]), await lstat(files, slot))
      expect(state.set).toEqual(want)
    },
  )
})

// git's lstat cache: a checkout asks each leading directory once, not once
// per entry under it, and nothing under one it made or found missing.
describe('LeadingDirs', () => {
  it('asks each leading directory once and nothing under one made or missing', async () => {
    const asked: string[] = []
    const dispatch: CallerDispatchFn = (op, path) => {
      if (op === 'mkdir') return Promise.resolve([null, new IOResult()])
      asked.push(path.virtual)
      if (path.virtual.startsWith('/repo/gone')) {
        return Promise.reject(Object.assign(new Error(path.virtual), { code: 'ENOENT' }))
      }
      const name = path.virtual.slice(path.virtual.lastIndexOf('/') + 1)
      return Promise.resolve([new FileStat({ name, type: FileType.DIRECTORY }), new IOResult()])
    }
    const files = filesOver(dispatch)
    const repo = PathSpec.fromStrPath('/repo')
    const dirs = new LeadingDirs()
    for (const name of ['a/b/one', 'a/b/two', 'a/three', 'gone/x/four', 'gone/y']) {
      expect(await blockingAncestor(files, repo, name, dirs)).toBeNull()
    }
    expect(asked).toEqual(['/repo/a', '/repo/a/b', '/repo/gone'])
    dirs.made(repo.join('new'))
    expect(await blockingAncestor(files, repo, 'new/deep/five', dirs)).toBeNull()
    expect(asked).toEqual(['/repo/a', '/repo/a/b', '/repo/gone'])
    expect(dirs.mayHold(repo.join('new/deep/five'))).toBe(false)
    expect(dirs.mayHold(repo.join('gone/x/four'))).toBe(false)
    expect(dirs.mayHold(repo.join('a/b/one'))).toBe(true)
    // What the pass wrote is looked at when a tree names the place again,
    // and is in the way of an entry the tree puts below it.
    dirs.made(repo.join('new/deep'))
    dirs.taken(repo.join('new/deep/five'))
    expect(dirs.mayHold(repo.join('new/deep/five'))).toBe(true)
    const below = await blockingAncestor(files, repo, 'new/deep/five/six', dirs)
    expect(below?.virtual).toBe('/repo/new/deep/five')
    expect(asked).toEqual(['/repo/a', '/repo/a/b', '/repo/gone'])
    // A directory made below one the pass never looked at is not kept: that
    // one may yet be taken away, a link replaced by a real directory.
    await ensureDir(files, repo.join('gone/x'), dirs)
    expect(dirs.mayHold(repo.join('gone/x/four'))).toBe(false)
    const unseen = new LeadingDirs()
    await ensureDir(files, repo.join('gone/x'), unseen)
    expect(unseen.mayHold(repo.join('gone/x/four'))).toBe(true)
  })
})

describe('removeTree meeting a link', () => {
  /** A dispatcher that lists one link and records every op it is asked for. */
  function recorder(): { calls: [string, string][]; dispatch: CallerDispatchFn } {
    const calls: [string, string][] = []
    const dispatch: CallerDispatchFn = (op, path, _args, kwargs) => {
      const where = path.virtual
      calls.push([op, where])
      if (op === 'stat') {
        const name = where.slice(where.lastIndexOf('/') + 1)
        const linked = kwargs?.nofollow === true && where === '/repo/slot/link'
        return Promise.resolve([
          new FileStat({ name, type: linked ? FileType.SYMLINK : FileType.DIRECTORY }),
          new IOResult(),
        ])
      }
      if (op === 'readdir') {
        if (where === '/repo/slot') return Promise.resolve([['/repo/slot/link'], new IOResult()])
        // readdir answers through the link the way the real one does, so
        // listing the link lists what it points at.
        if (where === '/repo/slot/link') {
          return Promise.resolve([['/repo/outside/keep.txt'], new IOResult()])
        }
        return Promise.resolve([[], new IOResult()])
      }
      if (op === 'rmdir' && where !== '/repo/slot') {
        return Promise.reject(Object.assign(new Error(where), { code: 'ENOTDIR' }))
      }
      return Promise.resolve([null, new IOResult()])
    }
    return { calls, dispatch }
  }

  it('unlinks it without descending', async () => {
    const { calls, dispatch } = recorder()
    await removeTree(filesOver(dispatch), PathSpec.fromStrPath('/repo/slot'))
    expect(calls).toContainEqual(['unlink', '/repo/slot/link'])
    // The whole point: readdir dereferences, so listing the link at all is the
    // walk stepping outside the directory being replaced.
    expect(calls).not.toContainEqual(['readdir', '/repo/slot/link'])
    expect(calls.every(([, where]) => !where.startsWith('/repo/outside'))).toBe(true)
  })
})

describe('a removal meeting a mount boundary', () => {
  const SLOT = PathSpec.fromStrPath('/repo/slot')

  it('refuses the mount root itself', () => {
    expect(() => {
      refuseMount(filesOver(quiet().dispatch, ['/repo/slot']), SLOT)
    }).toThrow("cannot remove '/repo/slot': it is a mount root")
  })

  it('names a nested mount, in order', () => {
    expect(() => {
      refuseMount(filesOver(quiet().dispatch, ['/repo/slot/z', '/repo/slot/a']), SLOT)
    }).toThrow("cannot remove '/repo/slot': '/repo/slot/a' is a mount root")
  })

  it('refuses a hidden mount without naming it', () => {
    // Avoiding a boundary and naming one are two different questions, and a
    // hidden mount's name is what the hide exists to withhold.
    expect(() => {
      refuseMount(filesOver(quiet().dispatch, ['/repo/slot/data'], ['/repo/slot/data']), SLOT)
    }).toThrow("cannot remove '/repo/slot': it holds a mount root")
  })

  it('does not name a hidden mount deeper down either', () => {
    expect(() => {
      refuseMount(
        filesOver(quiet().dispatch, ['/repo/slot/a/data'], ['/repo/slot/a/data']),
        PathSpec.fromStrPath('/repo'),
      )
    }).toThrow("cannot remove '/repo': it holds a mount root")
  })

  it('lets an unobstructed path through', () => {
    expect(() => {
      refuseMount(filesOver(quiet().dispatch, ['/other/mount']), SLOT)
    }).not.toThrow()
  })

  it('refuses before the walk deletes anything', async () => {
    const { calls, dispatch } = quiet()
    await expect(removeTree(filesOver(dispatch, ['/repo/slot/data']), SLOT)).rejects.toThrow(
      'is a mount root',
    )
    // Nothing at all: the refusal is the first thing the walk does, so the
    // directory is still whole when the caller hears about it.
    expect(calls).toEqual([])
  })

  it('stops pruning empty parents at a mount root', async () => {
    const { calls, dispatch } = quiet()
    await removeEmptyParents(
      filesOver(dispatch, ['/repo/slot/data']),
      PathSpec.fromStrPath('/repo/slot/data/x.txt'),
      PathSpec.fromStrPath('/repo'),
    )
    expect(calls).not.toContainEqual(['rmdir', '/repo/slot/data'])
    expect(calls).not.toContainEqual(['rmdir', '/repo/slot'])
  })

  it('still prunes an ordinary directory', async () => {
    const { calls, dispatch } = quiet()
    await removeEmptyParents(
      filesOver(dispatch),
      PathSpec.fromStrPath('/repo/docs/x.txt'),
      PathSpec.fromStrPath('/repo'),
    )
    expect(calls).toContainEqual(['rmdir', '/repo/docs'])
  })
})

describe('a staged path inside a directory the branch replaces', () => {
  it('is refused, and the staged blob stays the only copy', async () => {
    const h = await harness()
    expect((await h.run('checkout -b filebranch'))[0]).toBe(0)
    await write(h, 'slot', 'FILE\n')
    expect((await h.run('add slot'))[0]).toBe(0)
    expect((await h.run('commit -m file'))[0]).toBe(0)
    expect((await h.run('checkout main'))[0]).toBe(0)
    await h.ws.shell('rm /repo/slot')
    await write(h, 'slot/child', 'c\n')
    expect((await h.run('add slot/child'))[0]).toBe(0)
    const [code, , err] = await h.run('checkout filebranch')
    expect(code).toBe(1)
    expect(err).toContain('slot/child')
    expect(DEC.decode((await h.ws.shell('cat /repo/slot/child')).stdout)).toBe('c\n')
  })
})

describe('a peel naming the object type', () => {
  it('keeps whatever type it finds, unwrapping nothing', async () => {
    const h = await harness()
    expect((await h.run('tag -a v1 -m annotated'))[0]).toBe(0)
    // `^{object}` is an existence check, not a type: every object reports a
    // concrete type name, so comparing one against the word would refuse every
    // expression that spells it.
    expect(await h.run('tag copy HEAD^{object}')).toEqual([0, '', ''])
    expect(await h.run('tag wrapped v1^{object}')).toEqual([0, '', ''])
    const drained = await h.drain()
    expect(git(drained, ['cat-file', '-t', 'copy']).trim()).toBe('commit')
    // The one thing that separates it from `^{}`: the named object comes back,
    // so a tag stays a tag rather than being unwrapped.
    expect(git(drained, ['cat-file', '-t', 'wrapped']).trim()).toBe('tag')
    expect(git(drained, ['rev-parse', 'wrapped'])).toBe(git(drained, ['rev-parse', 'v1']))
  })

  it('is still a commit-ish where a commit is what is wanted', async () => {
    const h = await harness()
    expect((await h.run('tag -a v1 -m annotated'))[0]).toBe(0)
    expect(await h.run('branch nb v1^{object}')).toEqual([0, '', ''])
    const drained = await h.drain()
    expect(git(drained, ['rev-parse', 'nb'])).toBe(git(drained, ['rev-parse', 'HEAD']))
  })
})

describe('a ref whose path another ref already holds', () => {
  it('refuses a tag below one that exists', async () => {
    const h = await harness()
    expect((await h.run('tag foo'))[0]).toBe(0)
    expect(await h.run('tag foo/bar')).toEqual([
      128,
      '',
      "fatal: cannot lock ref 'refs/tags/foo/bar': 'refs/tags/foo' exists; " +
        "cannot create 'refs/tags/foo/bar'\n",
    ])
  })

  it('refuses a tag above one that exists', async () => {
    const h = await harness()
    expect((await h.run('tag baz/qux'))[0]).toBe(0)
    expect(await h.run('tag baz')).toEqual([
      128,
      '',
      "fatal: cannot lock ref 'refs/tags/baz': 'refs/tags/baz/qux' exists; " +
        "cannot create 'refs/tags/baz'\n",
    ])
  })

  it('is not opened by -f, since the obstacle is the path', async () => {
    const h = await harness()
    expect((await h.run('tag foo'))[0]).toBe(0)
    expect((await h.run('tag -f foo/bar'))[0]).toBe(128)
  })

  it('refuses a branch below one that exists', async () => {
    const h = await harness()
    expect((await h.run('branch bb'))[0]).toBe(0)
    expect(await h.run('branch bb/cc')).toEqual([
      128,
      '',
      "fatal: cannot lock ref 'refs/heads/bb/cc': 'refs/heads/bb' exists; " +
        "cannot create 'refs/heads/bb/cc'\n",
    ])
  })

  it('refuses switch -c before the working tree moves', async () => {
    const h = await harness()
    expect((await h.run('branch bb'))[0]).toBe(0)
    expect((await h.run('switch -c bb/cc'))[0]).toBe(128)
    expect(git(await h.drain(), ['rev-parse', '--abbrev-ref', 'HEAD']).trim()).toBe('main')
  })

  it('reports a bad start point first, since the lock is taken last', async () => {
    const h = await harness()
    expect((await h.run('branch bb'))[0]).toBe(0)
    const [, , err] = await h.run('branch bb/cc nosuchrev')
    expect(err).not.toContain('cannot lock ref')
  })
})

describe('mv given a directory and something inside it', () => {
  async function withOverlap(): Promise<Harness> {
    const h = await harness()
    await write(h, 'dir/file', 'z\n')
    await write(h, 'dest/keep.txt', 'k\n')
    await h.run('add dir dest')
    await h.run('commit -m dir')
    return h
  }

  it('is refused before anything moves', async () => {
    const h = await withOverlap()
    expect(await h.run('mv dir dir/file dest')).toEqual([
      128,
      '',
      "fatal: cannot move both 'dir/file' and its parent directory 'dir'\n",
    ])
    expect(git(await h.drain(), ['status', '--porcelain'])).toBe('')
  })

  it('names the child first whatever the order', async () => {
    const h = await withOverlap()
    const [, , err] = await h.run('mv dir/file dir dest')
    expect(err).toBe("fatal: cannot move both 'dir/file' and its parent directory 'dir'\n")
  })

  it('is not skipped by -k', async () => {
    const h = await withOverlap()
    expect((await h.run('mv -k dir dir/file dest'))[0]).toBe(128)
  })

  it("lets a source's own fault outrank it", async () => {
    const h = await withOverlap()
    const [, , err] = await h.run('mv dir dir/file nosuch dest')
    expect(err).toBe('fatal: bad source, source=nosuch, destination=dest/nosuch\n')
  })

  it('is not reached for a source -k already took out', async () => {
    const h = await withOverlap()
    await write(h, 'dir/other', 'o\n')
    expect(await h.run('mv -k dir dir/other dest')).toEqual([0, '', ''])
    expect(git(await h.drain(), ['status', '--porcelain'])).toBe(
      'R  dir/file -> dest/dir/file\n?? dest/dir/other\n',
    )
  })
})

describe('a peel naming the tag type', () => {
  it('stops at the tag object itself', async () => {
    const h = await harness()
    expect((await h.run('tag -a v1 -m annotated'))[0]).toBe(0)
    expect(await h.run('tag nested v1^{tag}')).toEqual([0, '', ''])
    const drained = await h.drain()
    expect(git(drained, ['cat-file', '-t', 'nested']).trim()).toBe('tag')
    expect(git(drained, ['rev-parse', 'nested'])).toBe(git(drained, ['rev-parse', 'v1']))
  })

  it('still unwraps the tag for a bare peel', async () => {
    const h = await harness()
    expect((await h.run('tag -a v1 -m annotated'))[0]).toBe(0)
    expect((await h.run('tag inner v1^{}'))[0]).toBe(0)
    const drained = await h.drain()
    expect(git(drained, ['cat-file', '-t', 'inner']).trim()).toBe('commit')
  })

  it('refuses a lightweight tag, which has no tag object to stop at', async () => {
    const h = await harness()
    expect((await h.run('tag light'))[0]).toBe(0)
    expect((await h.run('tag nested light^{tag}'))[0]).toBe(128)
  })
})

describe('git rm over a directory', () => {
  it('refuses the path and leaves the index as it stood', async () => {
    const h = await harness()
    await h.ws.shell('rm /repo/numbers.txt && mkdir /repo/numbers.txt')
    await write(h, 'numbers.txt/keep', 'k\n')
    const [code, out, err] = await h.run('rm numbers.txt')
    expect(code).toBe(128)
    expect(err).toBe("fatal: git rm: 'numbers.txt': Is a directory\n")
    // git prints the line for every selected path before it deletes
    // anything, so it is printed whether the line goes through or not.
    expect(out).toBe("rm 'numbers.txt'\n")
    // The index is written last, so the entry is still staged.
    expect(git(await h.drain(), ['ls-files', 'numbers.txt'])).toBe('numbers.txt\n')
  })

  it('tolerates the refusal once a deletion has been made', async () => {
    const h = await harness()
    await h.ws.shell('rm /repo/numbers.txt && mkdir /repo/numbers.txt')
    await write(h, 'numbers.txt/keep', 'k\n')
    // letters.txt sorts first and goes, so numbers.txt's failure is
    // swallowed and the whole line succeeds with both entries unstaged.
    const [code, out, err] = await h.run('rm -f letters.txt numbers.txt')
    expect([code, err]).toEqual([0, ''])
    expect(out).toBe("rm 'letters.txt'\nrm 'numbers.txt'\n")
    const drained = await h.drain()
    expect(git(drained, ['ls-files', 'letters.txt', 'numbers.txt'])).toBe('')
  })

  it('stands when nothing has gone yet', async () => {
    const h = await harness()
    await h.ws.shell('rm /repo/letters.txt && mkdir /repo/letters.txt')
    const [code, , err] = await h.run('rm -f letters.txt numbers.txt')
    expect(code).toBe(128)
    expect(err).toBe("fatal: git rm: 'letters.txt': Is a directory\n")
    // numbers.txt is never reached, in the working tree or the index.
    expect(await h.read('/repo/numbers.txt')).not.toBeNull()
  })

  it('unstages a directory under --cached without touching it', async () => {
    const h = await harness()
    await h.ws.shell('rm /repo/numbers.txt && mkdir /repo/numbers.txt')
    await write(h, 'numbers.txt/keep', 'k\n')
    expect(await h.run('rm --cached numbers.txt')).toEqual([0, "rm 'numbers.txt'\n", ''])
    expect(await h.read('/repo/numbers.txt/keep')).not.toBeNull()
  })

  it('removes a tracked link to a directory as the link it is', async () => {
    const h = await harness()
    await h.ws.shell('ln -s docs /repo/slot')
    expect((await h.run('add -A'))[0]).toBe(0)
    expect((await h.run('commit -m linked'))[0]).toBe(0)
    expect(await h.run('rm slot')).toEqual([0, "rm 'slot'\n", ''])
    // The link went; the directory it pointed at stayed.
    expect(await h.read('/repo/docs/readme.md')).not.toBeNull()
  })
})

describe('restore across a symlink ancestor', () => {
  it('replaces a link standing where a directory belongs', async () => {
    const h = await harness()
    await h.ws.shell('mkdir /repo/elsewhere')
    await write(h, 'elsewhere/readme.md', 'old\n')
    await h.ws.shell('rm -r /repo/docs && ln -s elsewhere /repo/docs')
    expect(await h.run('restore docs/readme.md')).toEqual([0, '', ''])
    // Writing through the link would have landed the content in
    // elsewhere/readme.md, a file no branch named, and left the link.
    const restored = await h.read('/repo/docs/readme.md')
    expect(restored === null ? '' : DEC.decode(restored)).toBe('notes\n')
    const other = await h.read('/repo/elsewhere/readme.md')
    expect(other === null ? '' : DEC.decode(other)).toBe('old\n')
    // A link is namespace state, so whether it is gone is a question
    // for the namespace rather than for the drained copy.
    expect((await h.ws.shell('readlink /repo/docs')).exitCode).not.toBe(0)
  })

  it('attempts no removal through one', async () => {
    const h = await harness()
    await h.ws.shell('mkdir /repo/elsewhere')
    await write(h, 'elsewhere/readme.md', 'old\n')
    await h.ws.shell('rm -r /repo/docs && ln -s elsewhere /repo/docs')
    // HEAD~2 predates the entry, so restoring from it removes the path;
    // the unlink would resolve past the link and delete a file inside
    // whatever it points at. git checks the leading path and removes
    // nothing, link and target both left as they stand.
    expect(await h.run('restore --source=HEAD~2 docs/readme.md')).toEqual([0, '', ''])
    const other = await h.read('/repo/elsewhere/readme.md')
    expect(other === null ? '' : DEC.decode(other)).toBe('old\n')
    const told = await h.ws.shell('readlink /repo/docs')
    expect([told.exitCode, DEC.decode(told.stdout)]).toEqual([0, 'elsewhere\n'])
  })
})

describe('a tag named by a bare id', () => {
  it('is the tag object, not the commit behind it', async () => {
    const h = await harness()
    expect((await h.run('tag -a v1 -m annotated'))[0]).toBe(0)
    const held = git(await h.drain(), ['rev-parse', 'v1']).trim()
    expect((await h.run(`tag -a nested -m x ${held}`))[0]).toBe(0)
    const drained = await h.drain()
    // git reads a bare id as that exact object, so the new tag points
    // at the tag rather than at the commit behind it.
    expect(git(drained, ['cat-file', '-p', 'nested']).split('\n')[1]).toBe('type tag')
    expect(git(drained, ['fsck'])).toBe('')
  })

  it('still names a source tree for restore', async () => {
    const h = await harness()
    expect((await h.run('tag -a v1 -m annotated'))[0]).toBe(0)
    const held = git(await h.drain(), ['rev-parse', 'v1']).trim()
    await write(h, 'letters.txt', 'edited\n')
    // The id names the tag object itself, which is no tree-ish; a
    // source unwraps it, so this reads what `--source=v1` reads.
    expect(await h.run(`restore --source=${held} letters.txt`)).toEqual([0, '', ''])
    const back = await h.read('/repo/letters.txt')
    expect(back === null ? '' : DEC.decode(back)).toBe('alpha\nbeta\ngamma\ndelta\n')
  })
})

describe('a lightweight tag as an annotated tag target', () => {
  it('keeps the blob type it points at', async () => {
    const h = await harness()
    expect((await h.run('tag blobtag HEAD:letters.txt'))[0]).toBe(0)
    expect(await h.run('tag -a release -m x blobtag')).toEqual([0, '', ''])
    const drained = await h.drain()
    // `type commit` beside a blob id is a tag object git show and git
    // fsck both reject.
    expect(git(drained, ['cat-file', '-p', 'release']).split('\n')[1]).toBe('type blob')
    expect(git(drained, ['fsck'])).toBe('')
    expect(git(drained, ['show', 'release'])).toContain('alpha')
  })

  it('keeps the tree type it points at', async () => {
    const h = await harness()
    expect((await h.run('tag treetag HEAD^{tree}'))[0]).toBe(0)
    expect(await h.run('tag -a treerel -m x treetag')).toEqual([0, '', ''])
    const drained = await h.drain()
    expect(git(drained, ['cat-file', '-p', 'treerel']).split('\n')[1]).toBe('type tree')
    expect(git(drained, ['fsck'])).toBe('')
  })

  it('still records a commit for a lightweight tag on one', async () => {
    const h = await harness()
    expect((await h.run('tag light'))[0]).toBe(0)
    expect(await h.run('tag -a fromlight -m x light')).toEqual([0, '', ''])
    const drained = await h.drain()
    expect(git(drained, ['cat-file', '-p', 'fromlight']).split('\n')[1]).toBe('type commit')
  })
})

describe('git tag -d given a display option', () => {
  it('refuses -n and leaves the tag standing', async () => {
    const h = await harness()
    expect((await h.run('tag v'))[0]).toBe(0)
    expect(await h.run('tag -d -n1 v')).toEqual([
      128,
      '',
      "fatal: the '-n' option is only allowed in list mode\n",
    ])
    expect(await h.run('tag -l')).toEqual([0, 'v\n', ''])
  })

  it('still reads -n alone as a listing', async () => {
    // The refusal above is about -d having already chosen the mode:
    // with nothing else on the line -n makes it a listing, so an
    // operand is a pattern and one that matches nothing exits 0.
    const h = await harness()
    expect((await h.run('tag v'))[0]).toBe(0)
    expect(await h.run('tag -n1 nosuch')).toEqual([0, '', ''])
    expect(await h.run('tag -l')).toEqual([0, 'v\n', ''])
  })
})

describe('git tag -d naming one tag twice', () => {
  it('deletes nothing at all', async () => {
    const h = await harness()
    expect((await h.run('tag v'))[0]).toBe(0)
    expect((await h.run('tag w'))[0]).toBe(0)
    // One ref transaction holds every deletion on the line, and two
    // updates for one ref are refused before any of them applies.
    expect(await h.run('tag -d v w v')).toEqual([
      1,
      '',
      "error: could not delete references: multiple updates for ref 'refs/tags/v' not allowed\n",
    ])
    expect(await h.run('tag -l')).toEqual([0, 'v\nw\n', ''])
  })

  it('reports a name that is not there before the conflict', async () => {
    const h = await harness()
    expect((await h.run('tag v'))[0]).toBe(0)
    expect(await h.run('tag -d v v nosuch')).toEqual([
      1,
      '',
      "error: tag 'nosuch' not found.\n" +
        "error: could not delete references: multiple updates for ref 'refs/tags/v' not allowed\n",
    ])
    expect(await h.run('tag -l')).toEqual([0, 'v\n', ''])
  })

  it('blames the first ref in ref order, not the first typed', async () => {
    const h = await harness()
    expect((await h.run('tag v'))[0]).toBe(0)
    expect((await h.run('tag w'))[0]).toBe(0)
    expect((await h.run('tag -d w w v v'))[2]).toBe(
      "error: could not delete references: multiple updates for ref 'refs/tags/v' not allowed\n",
    )
  })
})

describe('a moved path that the node table knows about', () => {
  it('carries a link below a moved directory', async () => {
    const h = await harness()
    await h.ws.shell('mkdir /repo/notes && echo t > /repo/t.txt')
    await h.ws.shell('ln -s /repo/t.txt /repo/notes/link')
    expect((await h.run('add notes'))[0]).toBe(0)
    expect(await h.run('mv notes moved')).toEqual([0, '', ''])
    // A link is namespace state, so the question goes to the namespace
    // rather than to the drained copy, which never holds one.
    const told = await h.ws.shell('readlink /repo/moved/link')
    expect([told.exitCode, DEC.decode(told.stdout)]).toEqual([0, '/repo/t.txt\n'])
    expect((await h.ws.shell('readlink /repo/notes/link')).exitCode).not.toBe(0)
  })
})

describe('a component on the way that is not a directory', () => {
  it('replaces a regular file standing where a directory belongs', async () => {
    // The symlink case's other half, and the commoner one. git unlinks any
    // leading non-directory and makes the directory, so the restore succeeds
    // and the file is gone. Left
    // unhandled, the write failed with a raw ENOTDIR.
    const h = await harness()
    await h.ws.shell('rm -r /repo/docs && echo untracked > /repo/docs')
    expect(await h.run('restore docs/readme.md')).toEqual([0, '', ''])
    const back = await h.read('/repo/docs/readme.md')
    expect(back === null ? '' : DEC.decode(back)).toBe('notes\n')
  })

  it('attempts no removal through one', async () => {
    // The removal direction takes it the other way, exactly as it takes a
    // link: git checks the leading path and removes nothing.
    const h = await harness()
    await h.ws.shell('rm -r /repo/docs && echo untracked > /repo/docs')
    expect(await h.run('restore --source=HEAD~2 docs/readme.md')).toEqual([0, '', ''])
    const kept = await h.read('/repo/docs')
    expect(kept === null ? '' : DEC.decode(kept)).toBe('untracked\n')
  })
})

describe('a switch onto a branch recording a directory', () => {
  it('replaces an ignored link rather than writing through it', async () => {
    // An ignored path is in neither tree and in no collision list, so it
    // reaches the write. Writing through the link landed the blob in the
    // link's target, corrupting a path no branch named while the link
    // survived; git replaces the link instead.
    const h = await harness()
    await write(h, '.gitignore', 'slot\n')
    expect((await h.run('add .gitignore'))[0]).toBe(0)
    expect((await h.run('commit -m ignore'))[0]).toBe(0)
    expect((await h.run('switch -c other'))[0]).toBe(0)
    await write(h, 'slot/child', 'kid\n')
    expect((await h.run('add -f slot/child'))[0]).toBe(0)
    expect((await h.run('commit -m child'))[0]).toBe(0)
    expect((await h.run('switch main'))[0]).toBe(0)
    await write(h, 'away/child', 'outside\n')
    await h.ws.shell('ln -s /repo/away /repo/slot')
    expect((await h.run('switch other'))[0]).toBe(0)
    const kid = await h.read('/repo/slot/child')
    expect(kid === null ? '' : DEC.decode(kid)).toBe('kid\n')
    // The link's target tree is untouched, and the link itself is gone.
    const other = await h.read('/repo/away/child')
    expect(other === null ? '' : DEC.decode(other)).toBe('outside\n')
    expect((await h.ws.shell('readlink /repo/slot')).exitCode).not.toBe(0)
  })

  it('replaces an ignored regular file the same way', async () => {
    const h = await harness()
    await write(h, '.gitignore', 'slot\n')
    expect((await h.run('add .gitignore'))[0]).toBe(0)
    expect((await h.run('commit -m ignore'))[0]).toBe(0)
    expect((await h.run('switch -c other'))[0]).toBe(0)
    await write(h, 'slot/child', 'kid\n')
    expect((await h.run('add -f slot/child'))[0]).toBe(0)
    expect((await h.run('commit -m child'))[0]).toBe(0)
    expect((await h.run('switch main'))[0]).toBe(0)
    await write(h, 'slot', 'ignored\n')
    expect((await h.run('switch other'))[0]).toBe(0)
    const kid = await h.read('/repo/slot/child')
    expect(kid === null ? '' : DEC.decode(kid)).toBe('kid\n')
    expect((await h.run('status --short'))[1]).toBe('')
  })

  it('still refuses an untracked file standing in the way', async () => {
    // Untracked and not ignored is the case git does refuse, with its own
    // wording: the replacement above must not reach it.
    const h = await harness()
    expect((await h.run('switch -c other'))[0]).toBe(0)
    await write(h, 'slot/child', 'kid\n')
    expect((await h.run('add slot/child'))[0]).toBe(0)
    expect((await h.run('commit -m child'))[0]).toBe(0)
    expect((await h.run('switch main'))[0]).toBe(0)
    await write(h, 'slot', 'untracked\n')
    expect(await h.run('switch other')).toEqual([
      1,
      '',
      'error: The following untracked working tree files would be overwritten by checkout:\n' +
        '\tslot\n' +
        'Please move or remove them before you switch branches.\nAborting\n',
    ])
    const kept = await h.read('/repo/slot')
    expect(kept === null ? '' : DEC.decode(kept)).toBe('untracked\n')
  })

  it('refuses a staged file standing in the way', async () => {
    // git allows this and discards the staged addition in silence; this
    // refuses and names it. What must not happen either way is the old
    // answer: a raw ENOTDIR after earlier entries were already written.
    const h = await harness()
    expect((await h.run('switch -c other'))[0]).toBe(0)
    await write(h, 'slot/child', 'kid\n')
    expect((await h.run('add slot/child'))[0]).toBe(0)
    expect((await h.run('commit -m child'))[0]).toBe(0)
    expect((await h.run('switch main'))[0]).toBe(0)
    await write(h, 'slot', 'staged\n')
    expect((await h.run('add slot'))[0]).toBe(0)
    expect(await h.run('switch other')).toEqual([
      1,
      '',
      'error: Your local changes to the following files would be overwritten by checkout:\n' +
        '\tslot\n' +
        'Please commit your changes or stash them before you switch branches.\nAborting\n',
    ])
    expect((await h.run('status --short'))[1]).toBe('A  slot\n')
  })
})

describe('a directory standing where the target records a file', () => {
  it('takes an ignored one with it', async () => {
    // It holds only ignored files, so the check that refuses a directory is
    // silent (it is about the untracked files one would lose), and git
    // updates ignored files by default.
    const h = await harness()
    await write(h, '.gitignore', 'slot/\n')
    expect((await h.run('add .gitignore'))[0]).toBe(0)
    expect((await h.run('commit -m ignore'))[0]).toBe(0)
    expect((await h.run('switch -c other'))[0]).toBe(0)
    await write(h, 'slot', 'asfile\n')
    expect((await h.run('add -f slot'))[0]).toBe(0)
    expect((await h.run('commit -m file'))[0]).toBe(0)
    expect((await h.run('switch main'))[0]).toBe(0)
    await write(h, 'slot/keep', 'keep\n')
    expect((await h.run('switch other'))[0]).toBe(0)
    const landed = await h.read('/repo/slot')
    expect(landed === null ? '' : DEC.decode(landed)).toBe('asfile\n')
  })

  it('refuses one holding untracked files', async () => {
    // The other side of the same split, and the reason the removal above
    // cannot be unconditional.
    const h = await harness()
    expect((await h.run('switch -c other'))[0]).toBe(0)
    await write(h, 'slot', 'asfile\n')
    expect((await h.run('add slot'))[0]).toBe(0)
    expect((await h.run('commit -m file'))[0]).toBe(0)
    expect((await h.run('switch main'))[0]).toBe(0)
    await write(h, 'slot/keep', 'keep\n')
    expect(await h.run('switch other')).toEqual([
      1,
      '',
      'error: Updating the following directories would lose untracked files in them:\n' +
        '\tslot\n\nAborting\n',
    ])
    const kept = await h.read('/repo/slot/keep')
    expect(kept === null ? '' : DEC.decode(kept)).toBe('keep\n')
  })
})

describe('the executable bit a tree entry records', () => {
  it('comes back with the content on restore', async () => {
    // git records exactly one permission bit and restores it. Writing the
    // bytes alone left the file unrunnable and left status calling it
    // modified for ever, since the mode is half of what the index staged.
    const h = await harness()
    await write(h, 's.sh', '#!/bin/sh\n')
    await h.ws.shell('chmod 755 /repo/s.sh')
    expect((await h.run('add s.sh'))[0]).toBe(0)
    expect((await h.run('commit -m script'))[0]).toBe(0)
    await h.ws.shell('chmod 644 /repo/s.sh')
    expect((await h.run('status --short'))[1]).toBe(' M s.sh\n')
    expect(await h.run('restore s.sh')).toEqual([0, '', ''])
    expect((await h.run('status --short'))[1]).toBe('')
    expect(git(await h.drain(), ['ls-files', '-s', 's.sh']).trim()).toMatch(/^100755 /)
  })

  it('is cleared the other way too', async () => {
    const h = await harness()
    await write(h, 'p.txt', 'plain\n')
    expect((await h.run('add p.txt'))[0]).toBe(0)
    expect((await h.run('commit -m plain'))[0]).toBe(0)
    await h.ws.shell('chmod 755 /repo/p.txt')
    expect((await h.run('status --short'))[1]).toBe(' M p.txt\n')
    expect(await h.run('restore p.txt')).toEqual([0, '', ''])
    expect((await h.run('status --short'))[1]).toBe('')
  })

  it('survives a branch switch', async () => {
    const h = await harness()
    expect((await h.run('switch -c other'))[0]).toBe(0)
    await write(h, 's.sh', '#!/bin/sh\n')
    await h.ws.shell('chmod 755 /repo/s.sh')
    expect((await h.run('add s.sh'))[0]).toBe(0)
    expect((await h.run('commit -m script'))[0]).toBe(0)
    expect((await h.run('switch main'))[0]).toBe(0)
    expect((await h.run('switch other'))[0]).toBe(0)
    expect((await h.run('status --short'))[1]).toBe('')
  })
})

describe('an object the store cannot read', () => {
  // Only a missing object reads as no object; a damaged one surfaces as the
  // error the read raised, as it does on the Python host.
  it('fails the line rather than reading as an unknown name', async () => {
    const h = await harness()
    const damaged = `de${'a'.repeat(38)}`
    await write(h, `.git/objects/de/${'a'.repeat(38)}`, 'garbage')
    const [code, out, err] = await h.run(`cat-file -t ${damaged}`)
    expect([code, out, err.startsWith('git cat-file: ')]).toEqual([1, '', true])
    expect(await h.run(`cat-file -t ${'1'.repeat(40)}`)).toEqual([
      128,
      '',
      `fatal: Not a valid object name ${'1'.repeat(40)}\n`,
    ])
  })

  it('names a path under a missing subtree as one the revision lacks', async () => {
    const h = await harness((repo) => {
      const body = Buffer.concat([Buffer.from('40000 dir\0'), Buffer.from('1'.repeat(40), 'hex')])
      const tree = execFileSync(
        'git',
        ['-C', repo, 'hash-object', '-w', '-t', 'tree', '--literally', '--stdin'],
        { input: body, encoding: 'utf8' },
      ).trim()
      git(repo, [
        'update-ref',
        'refs/heads/gone',
        git(repo, ['commit-tree', tree, '-m', 'gone']).trim(),
      ])
    })
    expect(await h.run('show gone:dir/file')).toEqual([
      128,
      '',
      "fatal: path 'dir/file' does not exist in 'gone'\n",
    ])
  })
})

/**
 * Write a branch whose tree holds exactly the given paths, recorded verbatim,
 * leaving HEAD alone.
 *
 * Built with `hash-object --literally` because git's own commands refuse the
 * names the callers need: each `/`-separated part becomes its own tree entry,
 * whatever it is called. Nothing of HEAD's tree is carried over, so every file
 * HEAD has and the branch lacks is a removal. A gitlink names HEAD's commit;
 * any other mode records the text as a blob.
 */
function branchWithPaths(
  repo: string,
  branch: string,
  paths: Record<string, string>,
  modes: Record<string, string> = {},
): void {
  interface Leaf {
    mode: string
    text: string
  }
  type Node = Map<string, Node | Leaf>
  const root: Node = new Map()
  for (const [path, text] of Object.entries(paths)) {
    const parts = path.split('/')
    let node = root
    for (const part of parts.slice(0, -1)) {
      let next = node.get(part)
      if (!(next instanceof Map)) {
        next = new Map()
        node.set(part, next)
      }
      node = next
    }
    node.set(parts.at(-1) ?? '', { mode: modes[path] ?? REGULAR_MODE, text })
  }
  const store = (args: string[], input: string | Buffer): string =>
    execFileSync('git', ['-C', repo, 'hash-object', '-w', ...args, '--stdin'], {
      input,
      encoding: 'utf8',
    }).trim()
  const head = git(repo, ['rev-parse', 'HEAD']).trim()
  const build = (node: Node): string => {
    const entries = [...node].map(([name, child]) =>
      child instanceof Map
        ? { key: `${name}/`, head: `40000 ${name}`, oid: build(child) }
        : {
            key: name,
            head: `${child.mode} ${name}`,
            oid: child.mode === GITLINK_MODE ? head : store([], child.text),
          },
    )
    entries.sort((a, b) => Buffer.compare(Buffer.from(a.key), Buffer.from(b.key)))
    const body = Buffer.concat(
      entries.map((e) => Buffer.concat([Buffer.from(`${e.head}\0`), Buffer.from(e.oid, 'hex')])),
    )
    return store(['-t', 'tree', '--literally'], body)
  }
  const commit = git(repo, ['commit-tree', build(root), '-p', head, '-m', branch]).trim()
  git(repo, ['update-ref', `refs/heads/${branch}`, commit])
}

const INVALID = {
  '../above.txt': 'above\n',
  'sub/.git/config': '[core]\n',
  'fresh.txt': 'fresh\n',
}

describe('a chain of symbolic refs that circles', () => {
  const circle = (repo: string): void => {
    writeFileSync(join(repo, '.git/refs/heads/a'), 'ref: refs/heads/b\n')
    writeFileSync(join(repo, '.git/refs/heads/b'), 'ref: refs/heads/a\n')
  }

  it('reads as a ref that is not there', async () => {
    const h = await harness(circle)
    expect(await h.run('rev-parse --verify a')).toEqual([
      128,
      '',
      'fatal: Needed a single revision\n',
    ])
    expect((await h.run('log -1 a'))[0]).toBe(128)
  })

  it('is left out of a clone', async () => {
    const h = await harness(circle)
    const result = await h.ws.shell(
      "cd /repo && git clone -q . dst && git -C dst for-each-ref --format='%(refname)' refs/heads",
    )
    expect([result.exitCode, DEC.decode(result.stdout)]).toEqual([0, 'refs/heads/main\n'])
  })
})

describe('a tree path git rejects', () => {
  it('refuses the whole checkout and names every one', async () => {
    const h = await harness((repo) => {
      branchWithPaths(repo, 'odd', INVALID)
    })
    expect(await h.run('checkout odd')).toEqual([
      1,
      '',
      "error: invalid path '../above.txt'\nerror: invalid path 'sub/.git/config'\n",
    ])
    expect(await h.read('/above.txt')).toBeNull()
    expect(await h.read('/repo/sub/.git/config')).toBeNull()
    expect(await h.read('/repo/fresh.txt')).toBeNull()
    expect((await h.run('rev-parse --abbrev-ref HEAD'))[1]).toBe('main\n')
    expect((await h.run('ls-files'))[1]).toBe('docs/readme.md\nletters.txt\nnumbers.txt\n')
  })

  it('leaves alone one both branches hold unchanged', async () => {
    const h = await harness((repo) => {
      const held = {
        'letters.txt': readFileSync(join(repo, 'letters.txt'), 'utf8'),
        'sub/.git/config': '[core]\n',
      }
      branchWithPaths(repo, 'bad1', held)
      git(repo, ['symbolic-ref', 'HEAD', 'refs/heads/bad1'])
      branchWithPaths(repo, 'bad2', { ...held, 'new.txt': 'n\n' })
    })
    expect(await h.run('switch bad2')).toEqual([
      0,
      'A\tdocs/readme.md\nA\tnumbers.txt\nD\tsub/.git/config\n',
      "Switched to branch 'bad2'\n",
    ])
    expect(DEC.decode((await h.read('/repo/new.txt')) ?? undefined)).toBe('n\n')
    expect(await h.read('/repo/sub/.git/config')).toBeNull()
  })

  it.each([
    ['.git/config', REGULAR_MODE],
    ['.GiT/config', REGULAR_MODE],
    ['./fresh.txt', REGULAR_MODE],
    ['deep/../fresh.txt', REGULAR_MODE],
    ['..', GITLINK_MODE],
    ['sub/.git', GITLINK_MODE],
    ['git~1/config', REGULAR_MODE],
    ['.gitmodules', SYMLINK_MODE],
  ])('refuses %s (mode %s)', async (path, mode) => {
    const h = await harness((repo) => {
      branchWithPaths(repo, 'odd', { [path]: 'x\n' }, { [path]: mode })
    })
    const config = await h.read('/repo/.git/config')
    expect(await h.run('checkout odd')).toEqual([1, '', `error: invalid path '${path}'\n`])
    expect(await h.read('/repo/.git/config')).toEqual(config)
    expect((await h.run('rev-parse --abbrev-ref HEAD'))[1]).toBe('main\n')
  })

  it('refuses a switch the same way', async () => {
    const h = await harness((repo) => {
      branchWithPaths(repo, 'odd', { 'sub/.git/config': 'x\n' })
    })
    expect(await h.run('switch odd')).toEqual([1, '', "error: invalid path 'sub/.git/config'\n"])
    expect(await h.read('/repo/sub/.git/config')).toBeNull()
    expect((await h.run('rev-parse --abbrev-ref HEAD'))[1]).toBe('main\n')
  })

  it.each(['restore --source=odd .', 'checkout odd -- .'])(
    'skips each one under %s and restores the rest',
    async (line) => {
      const h = await harness((repo) => {
        branchWithPaths(repo, 'odd', INVALID)
      })
      expect(await h.run(line)).toEqual([
        0,
        '',
        "error: invalid path '../above.txt'\nerror: invalid path 'sub/.git/config'\n",
      ])
      expect(await h.read('/above.txt')).toBeNull()
      expect(await h.read('/repo/sub/.git/config')).toBeNull()
      expect(DEC.decode((await h.read('/repo/fresh.txt')) ?? new Uint8Array())).toBe('fresh\n')
      const fresh = line.startsWith('checkout') ? 'fresh.txt\n' : ''
      expect(await h.run('ls-files')).toEqual([
        0,
        `docs/readme.md\n${fresh}letters.txt\nnumbers.txt\n`,
        '',
      ])
    },
  )

  it.each(["restore --source=odd . ':!sub'", "checkout odd -- . ':!sub/*'"])(
    'does not name one that is left out under %s',
    async (line) => {
      const h = await harness((repo) => {
        branchWithPaths(repo, 'odd', { 'letters.txt': 'restored\n', 'sub/.git/config': 'x\n' })
      })
      expect(await h.run(line)).toEqual([0, '', ''])
      expect(DEC.decode((await h.read('/repo/letters.txt')) ?? undefined)).toBe('restored\n')
    },
  )

  it.each([
    [
      'restore --source=odd sub letters.txt',
      "error: invalid path 'sub/.git/config'\nerror: pathspec 'sub' did not match any file(s) known to git\n",
    ],
    [
      'checkout odd -- sub letters.txt',
      "error: invalid path 'sub/.git/config'\nerror: pathspec 'sub' did not match any file(s) known to git\n",
    ],
    [
      'restore --source=odd nosuch sub',
      "error: invalid path 'sub/.git/config'\nerror: pathspec 'nosuch' did not match any file(s) known to git\nerror: pathspec 'sub' did not match any file(s) known to git\n",
    ],
  ])('treats an operand left with only rejected paths as unmatched under %s', async (line, err) => {
    const h = await harness((repo) => {
      branchWithPaths(repo, 'odd', { 'letters.txt': 'restored\n', 'sub/.git/config': '[core]\n' })
    })
    await write(h, 'letters.txt', 'local\n')
    expect(await h.run(line)).toEqual([1, '', err])
    expect(DEC.decode((await h.read('/repo/letters.txt')) ?? new Uint8Array())).toBe('local\n')
    expect(await h.read('/repo/sub/.git/config')).toBeNull()
    expect((await h.run('ls-files'))[1]).toBe('docs/readme.md\nletters.txt\nnumbers.txt\n')
  })

  it('leaves a clone behind with nothing checked out', async () => {
    const h = await harness((repo) => {
      branchWithPaths(repo, 'odd', INVALID)
    })
    const result = await h.ws.shell('cd /repo && git clone -b odd . dst')
    expect([result.exitCode, DEC.decode(result.stderr)]).toEqual([
      128,
      "Cloning into 'dst'...\n" +
        'done.\n' +
        "error: invalid path '../above.txt'\n" +
        'fatal: unable to checkout working tree\n' +
        'warning: Clone succeeded, but checkout failed.\n' +
        "You can inspect what was checked out with 'git status'\n" +
        "and retry with 'git restore --source=HEAD :/'\n\n",
    ])
    expect(await h.read('/repo/above.txt')).toBeNull()
    expect(await readNames(h.dispatch, PathSpec.fromStrPath('/repo/dst'))).toEqual([
      '/repo/dst/.git',
    ])
    const log = await h.ws.shell('git -C /repo/dst log --format=%s -1')
    expect(DEC.decode(log.stdout)).toBe('odd\n')
  })

  it('restores the rest with the retry a refused clone suggests', async () => {
    const h = await harness((repo) => {
      branchWithPaths(repo, 'odd', { 'a.txt': 'a\n', 'sub/.git/config': '[core]\n' })
    })
    await h.ws.shell('cd /repo && git clone -b odd . dst')
    const result = await h.ws.shell('cd /repo/dst && git restore --source=HEAD :/')
    expect([result.exitCode, DEC.decode(result.stderr)]).toEqual([
      0,
      "error: invalid path 'sub/.git/config'\n",
    ])
    expect(DEC.decode((await h.read('/repo/dst/a.txt')) ?? new Uint8Array())).toBe('a\n')
    expect(await h.read('/repo/dst/sub/.git/config')).toBeNull()
    const staged = await h.ws.shell('cd /repo/dst && git ls-files')
    expect(DEC.decode(staged.stdout)).toBe('')
  })

  it('reads one through the verbs that only look', async () => {
    const h = await harness((repo) => {
      branchWithPaths(repo, 'odd', INVALID)
    })
    expect(await h.run('show odd:fresh.txt')).toEqual([0, 'fresh\n', ''])
    expect(await h.run('show odd:sub/.git/config')).toEqual([0, '[core]\n', ''])
    expect(await h.run('cat-file -t odd:sub')).toEqual([0, 'tree\n', ''])
    const [code, listing] = await h.run("cat-file -p 'odd^{tree}'")
    expect(code).toBe(0)
    expect(listing).toContain('\t..\n')
    expect((await h.run("show 'odd^{tree}'"))[0]).toBe(0)
  })

  it('refuses a reset that would stage one', async () => {
    const h = await harness((repo) => {
      const readme = readFileSync(join(repo, 'docs/readme.md'), 'utf8')
      branchWithPaths(repo, 'odd', {
        'docs/readme.md': readme,
        'letters.txt': 'x\n',
        'git~1/x': 'x\n',
      })
      git(repo, ['symbolic-ref', 'HEAD', 'refs/heads/odd'])
    })
    expect(await h.run('reset')).toEqual([
      128,
      '',
      "error: invalid path 'git~1/x'\nfatal: make_cache_entry failed for path 'git~1/x'\n",
    ])
    expect((await h.run('ls-files'))[1]).toBe('docs/readme.md\nletters.txt\nnumbers.txt\n')
  })

  it('still stages a path git accepts', async () => {
    const h = await harness((repo) => {
      branchWithPaths(repo, 'odd', { fresh: 'f\n', 'git~1/x': 'x\n' })
      git(repo, ['symbolic-ref', 'HEAD', 'refs/heads/odd'])
    })
    expect((await h.run('reset -q -- fresh'))[0]).toBe(0)
    expect((await h.run('ls-files'))[1]).toBe('docs/readme.md\nfresh\nletters.txt\nnumbers.txt\n')
  })

  it('names only the first path git rejects', async () => {
    const h = await harness((repo) => {
      branchWithPaths(repo, 'odd', { 'git~1/x': 'x\n', '.git/y': 'x\n', z: 'z\n' })
      git(repo, ['symbolic-ref', 'HEAD', 'refs/heads/odd'])
    })
    expect(await h.run('reset -q')).toEqual([
      128,
      '',
      "error: invalid path '.git/y'\nfatal: make_cache_entry failed for path '.git/y'\n",
    ])
    expect((await h.run('ls-files'))[1]).toBe('docs/readme.md\nletters.txt\nnumbers.txt\n')
  })

  it.each([
    [REGULAR_MODE, 'x\n', 0, 'docs/readme.md\ngit~1\n'],
    ['100755', 'x\n', 128, 'docs/readme.md\ngit~1\nletters.txt\nnumbers.txt\n'],
    [REGULAR_MODE, 'y\n', 128, 'docs/readme.md\ngit~1\nletters.txt\nnumbers.txt\n'],
  ])(
    'checks only an entry a reset changes (HEAD mode %s, staged %j)',
    async (headMode, staged, code, listed) => {
      const h = await harness((repo) => {
        const readme = readFileSync(join(repo, 'docs/readme.md'), 'utf8')
        branchWithPaths(
          repo,
          'odd',
          { 'docs/readme.md': readme, 'git~1': 'x\n' },
          { 'git~1': headMode },
        )
        const blob = execFileSync('git', ['-C', repo, 'hash-object', '-w', '--stdin'], {
          input: staged,
          encoding: 'utf8',
        }).trim()
        git(repo, [
          '-c',
          'core.protectNTFS=false',
          'update-index',
          '--add',
          '--cacheinfo',
          `${REGULAR_MODE},${blob},git~1`,
        ])
        git(repo, ['symbolic-ref', 'HEAD', 'refs/heads/odd'])
      })
      expect((await h.run('reset -q'))[0]).toBe(code)
      expect((await h.run('ls-files'))[1]).toBe(listed)
    },
  )

  it('still reads in history', async () => {
    const h = await harness((repo) => {
      branchWithPaths(repo, 'odd', INVALID)
    })
    expect(await h.run('log --format=%s -1 odd')).toEqual([0, 'odd\n', ''])
    expect(await h.run('ls-tree -r --name-only odd')).toEqual([
      0,
      '../above.txt\nfresh.txt\nsub/.git/config\n',
      '',
    ])
  })
})

const EMPTY_NAMED: Record<string, Record<string, string>> = {
  root: { '/x.txt': 'x\n', 'a.txt': 'a\n' },
  nested: { 'sub//x.txt': 'x\n', 'a.txt': 'a\n' },
}
const EMPTY_NAME = 'fatal: empty filename in tree entry\n'

describe('a tree entry with an empty name', () => {
  it.each([
    ['root', 'ls-tree odd'],
    ['root', 'ls-tree odd a.txt'],
    ['root', 'cat-file -p odd^{tree}'],
    ['root', 'show odd^{tree}'],
    ['root', 'rev-parse odd:a.txt'],
    ['root', 'show odd:a.txt'],
    ['root', 'restore --source odd a.txt'],
    ['root', 'diff-tree odd'],
    ['nested', 'ls-tree -r odd'],
    ['nested', 'ls-tree odd sub/'],
    ['nested', 'cat-file -p odd:sub'],
    ['nested', 'rev-parse odd:sub/x.txt'],
    ...Object.keys(EMPTY_NAMED).flatMap((shape) =>
      [
        'show odd',
        'show --stat odd',
        'log -p odd',
        'log --stat odd',
        'log --name-only odd',
        'diff HEAD odd',
        'diff --stat HEAD odd',
        'diff odd HEAD',
        'grep x odd',
        'checkout odd',
        'switch odd',
        'restore --source odd .',
      ].map((line) => [shape, line]),
    ),
  ])('is fatal to %s: %s', async (shape, line) => {
    const h = await harness((repo) => {
      branchWithPaths(repo, 'odd', EMPTY_NAMED[shape] ?? {})
    })
    const letters = await h.read('/repo/letters.txt')
    const [code, , stderr] = await h.run(line)
    expect([code, stderr]).toEqual([128, EMPTY_NAME])
    expect(await h.read('/repo/letters.txt')).toEqual(letters)
    expect(await h.read('/repo/x.txt')).toBeNull()
    expect((await h.run('rev-parse --abbrev-ref HEAD'))[1]).toBe('main\n')
  })

  it.each(
    Object.keys(EMPTY_NAMED).flatMap((shape) =>
      ['reset', 'reset -- a.txt', 'status'].map((line) => [shape, line]),
    ),
  )('is fatal on HEAD to %s: %s', async (shape, line) => {
    const h = await harness((repo) => {
      branchWithPaths(repo, 'odd', EMPTY_NAMED[shape] ?? {})
      git(repo, ['symbolic-ref', 'HEAD', 'refs/heads/odd'])
    })
    const index = await h.read('/repo/.git/index')
    expect(await h.run(line)).toEqual([128, '', EMPTY_NAME])
    expect(await h.read('/repo/.git/index')).toEqual(index)
  })

  it('shows a tag alone when its tree is one the session cannot see', async () => {
    const h = await harness((repo) => {
      branchWithPaths(repo, 'odd', { 'cellar/inner//x.txt': 'x\n', 'a.txt': 'a\n' })
      git(repo, ['tag', '-a', '-m', 'points at a tree', 'ttag', 'odd:cellar/inner'])
    })
    expect(await h.run('show ttag')).toEqual([128, '', EMPTY_NAME])
    await h.ws.setSessionProfile(
      h.ws.defaultSessionId,
      SessionProfile({ paths: { hide: ['/repo/cellar'] } }, 'cellared'),
    )
    const [code, out, err] = await h.run('show ttag')
    expect([code, out.startsWith('tag ttag\n'), err]).toEqual([0, true, ''])
  })

  it.each([
    ['root', 'log --oneline odd'],
    ['root', 'cat-file -t odd^{tree}'],
    ['root', 'cat-file -s odd^{tree}'],
    ['root', 'rev-parse odd:'],
    ['nested', 'ls-tree odd'],
    ['nested', 'cat-file -p odd^{tree}'],
    ['nested', 'rev-parse odd:a.txt'],
    ['nested', 'diff-tree odd'],
  ])('lets %s: %s read on', async (shape, line) => {
    const h = await harness((repo) => {
      branchWithPaths(repo, 'odd', EMPTY_NAMED[shape] ?? {})
    })
    const [code, , stderr] = await h.run(line)
    expect([code, stderr]).toEqual([0, ''])
  })

  it('is named by fsck', async () => {
    const h = await harness((repo) => {
      branchWithPaths(repo, 'odd', EMPTY_NAMED.root ?? {})
    })
    const tree = (await h.run('rev-parse odd^{tree}'))[1].trim()
    const [code, , stderr] = await h.run('fsck')
    expect([code, stderr]).toEqual([1, `error: object ${tree}: empty filename in tree entry\n`])
  })

  it('leaves a clone behind with nothing checked out', async () => {
    const h = await harness((repo) => {
      branchWithPaths(repo, 'odd', EMPTY_NAMED.root ?? {})
    })
    const result = await h.ws.shell('cd /repo && git clone -b odd . dst')
    expect([result.exitCode, DEC.decode(result.stderr)]).toEqual([
      128,
      "Cloning into 'dst'...\n" +
        'done.\n' +
        EMPTY_NAME +
        'warning: Clone succeeded, but checkout failed.\n' +
        "You can inspect what was checked out with 'git status'\n" +
        "and retry with 'git restore --source=HEAD :/'\n\n",
    ])
    expect(await readNames(h.dispatch, PathSpec.fromStrPath('/repo/dst'))).toEqual([
      '/repo/dst/.git',
    ])
    const log = await h.ws.shell('git -C /repo/dst log --format=%s -1')
    expect(DEC.decode(log.stdout)).toBe('odd\n')
  })
})
