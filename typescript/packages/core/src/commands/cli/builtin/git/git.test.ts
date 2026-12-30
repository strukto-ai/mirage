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

import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, assert, beforeAll, describe, expect, it, vi } from 'vitest'

import { RAMVFS } from '../../../../vfs/ram/ram.ts'
import { MountMode, PathSpec } from '../../../../types.ts'
import { Workspace } from '../../../../workspace/workspace/workspace.ts'
import { Files } from '../../../../workspace/files.ts'
import { GIT } from './index.ts'
import * as gitFsModule from './fs.ts'
import { ensureDir } from './io.ts'
import { commitFacts, openRepo } from './repo.ts'
import { presetBlock, readsCommit, renderTemplate, subject } from './format.ts'
import type { CommitFacts } from './types.ts'

const BUILDER = fileURLToPath(
  new URL('../../../../../../../../integ/fixtures/git/build.sh', import.meta.url),
)
const DEC = new TextDecoder()

let tmp: string
let repoPath: string
let ws: Workspace
let metadataCommit: string

const MESSAGE_CASES = ['', '\n'].flatMap((ending) =>
  [true, false].map((hasBody) => ({
    id: `${hasBody ? 'body' : 'empty-body'}-${ending ? 'terminated' : 'unterminated'}`,
    ending,
    hasBody,
    newline: '\n',
    prefix: '',
    continuation: false,
    blank: '',
  })),
)
MESSAGE_CASES.push(
  ...['', '\r\n'].map((ending) => ({
    id: `crlf-${ending ? 'terminated' : 'unterminated'}`,
    ending,
    hasBody: true,
    newline: '\r\n',
    prefix: '',
    continuation: false,
    blank: '',
  })),
  ...['\n', '\r\n'].map((newline) => ({
    id: `leading-${newline === '\n' ? 'lf' : 'crlf'}`,
    ending: '',
    hasBody: true,
    newline,
    prefix: newline + newline,
    continuation: false,
    blank: '',
  })),
  {
    id: 'multiline-crlf',
    ending: '\r\n',
    hasBody: true,
    newline: '\r\n',
    prefix: '',
    continuation: true,
    blank: '',
  },
)
MESSAGE_CASES.push(
  ...[' ', '\t', ' \t\r'].map((blank) => ({
    id: `blank-${JSON.stringify(blank)}`,
    ending: '',
    hasBody: true,
    newline: '\n',
    prefix: '',
    continuation: false,
    blank,
  })),
  ...['\n', '\r\n'].map((newline) => ({
    id: `leading-whitespace-${newline === '\n' ? 'lf' : 'crlf'}`,
    ending: '',
    hasBody: true,
    newline,
    prefix: ` \t${newline}\t ${newline}`,
    continuation: false,
    blank: ' \t',
  })),
  {
    id: 'multiline-spaces',
    ending: '',
    hasBody: true,
    newline: '\n',
    prefix: '',
    continuation: true,
    blank: ' \t',
  },
  {
    id: 'trailing-blank-line-without-newline',
    ending: '\n \t',
    hasBody: true,
    newline: '\n',
    prefix: '',
    continuation: false,
    blank: '',
  },
)
const messageCommits = new Map<string, string[]>()

function walk(root: string, base = root): string[] {
  const out: string[] = []
  for (const entry of readdirSync(root)) {
    const full = join(root, entry)
    if (statSync(full).isDirectory()) out.push(...walk(full, base))
    else out.push(relative(base, full).split(sep).join('/'))
  }
  return out
}

/** What the real git binary prints for the same line, as the truth to match. */
function realGit(args: string[]): string {
  return execFileSync('git', ['-C', repoPath, ...args], { encoding: 'utf8' })
}

async function run(line: string): Promise<[number, string, string]> {
  const result = await ws.shell(`git -C /repo ${line}`)
  return [result.exitCode, DEC.decode(result.stdout), DEC.decode(result.stderr)]
}

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'mirage-git-'))
  repoPath = join(tmp, 'repo')
  execFileSync('bash', [BUILDER, repoPath], { stdio: 'ignore' })

  const tree = realGit(['rev-parse', 'HEAD^{tree}']).trim()
  const parents = [realGit(['rev-parse', 'HEAD']).trim(), realGit(['rev-parse', 'HEAD~1']).trim()]
  metadataCommit = execFileSync(
    'git',
    ['-C', repoPath, 'hash-object', '-t', 'commit', '-w', '--stdin'],
    {
      encoding: 'utf8',
      input: `tree ${tree}\n${parents.map((oid) => `parent ${oid}\n`).join('')}author Exämple <author@example.invalid> 123456789 +0530\ncommitter Other <committer@example.invalid> 987654321 -0230\ngpgsig test\n author Decoy <decoy@example.invalid> 0 +0000\n\nmetadata\n\nbody`,
    },
  ).trim()
  for (const { id, ending, hasBody, newline, prefix, continuation, blank } of MESSAGE_CASES) {
    const commits: string[] = []
    for (const subject of ['one', 'two']) {
      const title = subject + (continuation ? `${newline}continued` : '')
      const message =
        prefix + title + (hasBody ? `${newline}${blank}${newline}body ${subject}${ending}` : ending)
      const parent = commits.at(-1)
      const oid = execFileSync(
        'git',
        ['-C', repoPath, 'commit-tree', tree, ...(parent ? ['-p', parent] : [])],
        { input: message, encoding: 'utf8' },
      ).trim()
      commits.push(oid)
    }
    messageCommits.set(id, commits)
  }

  const ram = new RAMVFS()
  ws = new Workspace({ '/repo': ram }, { mode: MountMode.WRITE })
  const dispatch = ws.vfs
  for (const rel of walk(repoPath)) {
    const target = `/repo/${rel}`
    await ensureDir(dispatch, PathSpec.fromStrPath(target).parent)
    await ws.dispatch('write', target, [new Uint8Array(readFileSync(join(repoPath, rel)))])
  }
  ws.registerCli('git', GIT)
})

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true })
})

describe.each(MESSAGE_CASES)(
  'message endings match git 2.51.2: $id',
  ({ id, ending, hasBody, newline, prefix, continuation, blank }) => {
    it.each(
      [1, 2].flatMap((count) =>
        ['show', 'log'].flatMap((verb) =>
          ['subject=%s%nbody=%b', 'raw=%B', 'body=%b|subject=%s'].map((template) => ({
            count,
            verb,
            template,
          })),
        ),
      ),
    )('$verb $count commits --format=$template', async ({ count, verb, template }) => {
      const commits = messageCommits.get(id)
      assert(commits)
      const newest = commits[1]
      assert(newest)
      const revisions = verb === 'show' ? commits.slice(-count).reverse() : [newest]
      const options = verb === 'show' ? ['-s'] : [`-${String(count)}`]
      const args = [verb, ...options, `--format=${template}`, ...revisions]
      const expected = ['one', 'two']
        .slice(-count)
        .reverse()
        .map((subject) => {
          const body = hasBody ? `body ${subject}${ending}` : ''
          const title = subject + (continuation ? ' continued' : '')
          const storedTitle = subject + (continuation ? `${newline}continued` : '')
          const message =
            prefix + storedTitle + (hasBody ? `${newline}${blank}${newline}${body}` : ending)
          return {
            'subject=%s%nbody=%b': `subject=${title}\nbody=${body}\n`,
            'raw=%B': `raw=${message}\n`,
            'body=%b|subject=%s': `body=${body}|subject=${title}\n`,
          }[template]
        })
        .join('')
      expect(realGit(args)).toBe(expected)
      expect(await run(args.map((arg) => `'${arg}'`).join(' '))).toEqual([0, expected, ''])
    })
    it('keeps the message correct in every preset', async () => {
      const commits = messageCommits.get(id)
      assert(commits)
      const oid = commits[1]
      assert(oid)
      const filename = ['show', '-s', '--format=%f', oid]
      expect(await run(filename.join(' '))).toEqual([0, realGit(filename), ''])
      for (const verb of ['show', 'log']) {
        for (const preset of ['oneline', 'short', 'medium', 'raw']) {
          const args = [verb, verb === 'show' ? '-s' : '-1', `--pretty=${preset}`, oid]
          expect(await run(args.join(' '))).toEqual([0, realGit(args), ''])
        }
      }
      expect(await run(`shortlog ${oid}`)).toEqual([0, realGit(['shortlog', oid]), ''])
    })
  },
)

it.each(['multiline-crlf', 'multiline-spaces'])(
  'checkout folds both detached summaries: %s',
  async (id) => {
    const commits = messageCommits.get(id)
    assert(commits)
    const oid = commits[1]
    assert(oid)
    const branch = 'review-checkout'
    realGit(['branch', branch, oid])
    expect((await run(`branch ${branch} ${oid}`))[0]).toBe(0)
    try {
      for (const args of [
        ['checkout', '--detach', oid],
        ['checkout', 'main'],
      ]) {
        const native = spawnSync('git', ['-C', repoPath, ...args], { encoding: 'utf8' })
        expect(native.status).toBe(0)
        expect(await run(args.join(' '))).toEqual([0, native.stdout, native.stderr])
      }
    } finally {
      realGit(['checkout', '-q', 'main'])
      realGit(['branch', '-D', branch])
      await run('checkout -q main')
      await run(`branch -D ${branch}`)
    }
  },
)

it.each([
  ['  title \t\n \t\nbody', '  title', 'body'],
  ['\u00a0title\n\nbody', '\u00a0title', 'body'],
  ['title\v\n\nbody', 'title\v', 'body'],
  ['title\n\v\nbody', 'title \v body', ''],
  ['one\n\n \t', 'one', ''],
  ['one\n \n \t', 'one', ''],
  ['one\n\n\r', 'one', ''],
])('uses Git whitespace rules for subjects: %j', async (message, title, body) => {
  const commits = messageCommits.get('body-unterminated')
  assert(commits)
  const oid = commits[1]
  assert(oid)
  const root = PathSpec.fromStrPath('/repo')
  const gitdir = root.join('.git')
  const repo = await openRepo(ws.vfs, {
    gitdir,
    commondir: gitdir,
    worktree: root,
    mountRoot: root,
  })
  const commit = { ...(await commitFacts(repo, oid)), message }
  expect(subject(commit)).toBe(title)
  expect(renderTemplate('%s|%b|%B', commit, (id) => id.slice(0, 7), null)).toBe(
    `${title}|${body}|${message}`,
  )
})

it('takes an open color for text in linear time', () => {
  const commit: CommitFacts = {
    oid: 'a',
    tree: 'b',
    message: 'm',
    authorName: 'A',
    authorEmail: 'a@b',
    authorTime: 0,
    authorTimezoneMinutes: 0,
    committerName: 'A',
    committerEmail: 'a@b',
    committerTime: 0,
    committerTimezoneMinutes: 0,
    parents: [],
  }
  const render = (template: string): string => renderTemplate(template, commit, (id) => id, null)
  const template = '%C('.repeat(100_000)
  const started = performance.now()
  expect(render(template)).toBe(template)
  expect(readsCommit({ kind: 'format', template })).toBe(true)
  expect(render(`%C(${template})%C(red`)).toBe('%C(red')
  expect(readsCommit({ kind: 'format', template: `${template})%gd` })).toBe(false)
  expect(performance.now() - started).toBeLessThan(2000)
})

it('reads a loose commit once when loading its facts', async () => {
  const commits = messageCommits.get('body-unterminated')
  assert(commits)
  const oid = commits[1]
  assert(oid)
  const root = PathSpec.fromStrPath('/repo')
  const gitdir = root.join('.git')
  const target = gitdir.join('objects', oid.slice(0, 2), oid.slice(2)).virtual
  let reads = 0
  const files = new Files(async (op, path, args, kwargs) => {
    if (op === 'read' && path.virtual === target) reads++
    return ws.vfs.dispatch(op, path, args, kwargs)
  })
  const repo = await openRepo(files, { gitdir, commondir: gitdir, worktree: root, mountRoot: root })
  const facts = await commitFacts(repo, oid)
  expect(facts.message).toBe('two\n\nbody two')
  expect(facts.parents).toEqual([commits[0]])
  expect(reads).toBe(1)
})

it.each([false, true])(
  'displays long whitespace runs in linear time: prefix=%s',
  async (prefix) => {
    const commits = messageCommits.get('body-unterminated')
    assert(commits)
    const oid = commits[1]
    assert(oid)
    const root = PathSpec.fromStrPath('/repo')
    const gitdir = root.join('.git')
    const repo = await openRepo(ws.vfs, {
      gitdir,
      commondir: gitdir,
      worktree: root,
      mountRoot: root,
    })
    const padding = ' '.repeat(128_000)
    const title = prefix ? padding + 'title' : 'title'
    const body = prefix ? 'body' : 'body' + padding
    const commit = { ...(await commitFacts(repo, oid)), message: `${title}\n\n${body}` }
    const started = performance.now()
    const block = presetBlock(commit, 'medium', (id) => id.slice(0, 7))
    const renderedSubject = subject(commit)
    const elapsed = performance.now() - started
    expect(block.slice(3)).toEqual([`    ${title}`, '    ', '    body'])
    expect(renderedSubject).toBe(title)
    expect(elapsed).toBeLessThan(2000)
  },
)

it('keeps parents, timestamps, offsets and identities when reading raw metadata', async () => {
  const root = PathSpec.fromStrPath('/repo')
  const gitdir = root.join('.git')
  const repo = await openRepo(ws.vfs, {
    gitdir,
    commondir: gitdir,
    worktree: root,
    mountRoot: root,
  })
  const facts = await commitFacts(repo, metadataCommit)
  expect(facts.authorTime).toBe(123456789)
  expect(facts.authorTimezoneMinutes).toBe(330)
  expect(facts.committerTimezoneMinutes).toBe(-150)
  expect(facts.parents).toHaveLength(2)
  const template = '%T|%P|%an|%ae|%at|%aI|%cn|%ce|%ct|%cI|%B'
  const args = ['show', '-s', `--format=${template}`, metadataCommit]
  expect(await run(args.map((arg) => `'${arg}'`).join(' '))).toEqual([0, realGit(args), ''])
})

it.each([
  'remote -v',
  'config --get user.name',
  'show-ref',
  'rev-list --all --count',
  'rev-list HEAD',
  'rev-list --graph --oneline --abbrev=5 -2 HEAD',
  'rev-list --parents --oneline -2 HEAD',
  'rev-list --abbrev-commit -1 HEAD',
  'rev-list --oneline --no-abbrev-commit -1 HEAD',
  'rev-list --format=%s -2 HEAD',
  'rev-list --no-commit-header --pretty=format:%h/%s -2 HEAD',
  'rev-list --pretty=short -1 HEAD',
  'rev-list --pretty=short --count HEAD',
  'rev-list --boundary HEAD~2..HEAD',
  'rev-list --quiet HEAD',
  'grep --name-only alpha',
  'grep --untracked alpha letters.txt',
  'grep -w --column -e alpha -e gamma -- letters.txt',
  'grep --column -e pha -e al -- letters.txt',
  'grep --only-matching -n --column pha -- letters.txt',
  'grep -on --column -e a -e alpha -m1 -- letters.txt',
  'grep -Fon --column -e ph -e pha -- letters.txt',
  'grep -Foc -e a -e alpha -- letters.txt',
  'grep -on --column -e ^al -e pha -- letters.txt',
  'grep -Eon -e a+ -e m+ -- letters.txt',
  'grep -o -C2 -e alpha -e delta -- letters.txt',
  'grep -o --column -m1 -A2 -e ph -e eta -- letters.txt',
  'grep -n --no-line-number --column -A1 pha -- letters.txt',
  'grep -o -n ^ -- letters.txt',
  'grep -v -o alpha -- letters.txt',
  'grep -ow --cached -e alpha -e gamma',
  'grep --heading --break -n -B1 -e delta -e two HEAD',
  'log -1 --date=iso --format=%ad',
  'log -1 --date=iso-strict --format=%ad',
  'log -1 --format=%aI%n%ai%n%cI%n%ci',
  'log -1 --pretty=raw',
  'log --oneline --decorate -2',
  'log --decorate -1',
  'log --graph --oneline -z -2 --name-status',
  'log --graph --format=%s -z -1 --numstat',
  'log --graph --oneline -z -1 --raw',
  'log --graph -z -1 --name-only',
  'log -2 --format=%h/%f/%N',
  'log -1 --pretty=reference',
  'log --no-abbrev --abbrev=5 -1 --oneline --raw',
  'log --diff-filter=m --format=%s --name-only -1',
  'log -1 -R --format= --name-status HEAD^',
  'branch -a -vv',
  'show --name-status --format= HEAD',
  'show --summary --format=%h HEAD~1',
  'show -s --pretty=reference --date=unix HEAD',
  'show --format= -z --numstat HEAD',
  'show --abbrev=4 --format=%h/%p --raw HEAD',
  'show -s --abbrev=5 --no-abbrev --format=%h',
  'diff-tree --no-commit-id --name-only -r HEAD',
  'diff-tree HEAD',
  'diff-tree -r HEAD',
])('read command matches native Git: %s', async (command) => {
  expect(await run(command)).toEqual([0, realGit(command.split(' ')), ''])
})

it.each([
  'rev-list --all --count',
  'log --all --format=%H',
  'show --stat --format=%s HEAD~1',
  'diff HEAD~2 HEAD~1',
])(
  'reads packs and indexes in ranges, each index header once per invocation: %s',
  async (command) => {
    const reads: { path: string; ranged: boolean; offset: unknown }[] = []
    const original = gitFsModule.gitFs
    const spy = vi.spyOn(gitFsModule, 'gitFs').mockImplementation((vfs, location) =>
      original(
        new Files(async (op, path, args, kwargs) => {
          if (op === 'read' && (path.virtual.endsWith('.pack') || path.virtual.endsWith('.idx'))) {
            reads.push({
              path: path.virtual,
              ranged: kwargs?.size !== undefined,
              offset: kwargs?.offset,
            })
          }
          return vfs.dispatch(op, path, args, kwargs)
        }),
        location,
      ),
    )
    try {
      for (let invocation = 0; invocation < 2; invocation++) {
        reads.length = 0
        expect(await run(command)).toEqual([0, realGit(command.split(' ')), ''])
        expect(reads.length).toBeGreaterThan(0)
        expect(reads.filter((read) => !read.ranged)).toEqual([])
        expect(
          reads.filter((read) => read.path.endsWith('.idx') && read.offset === 0),
        ).toHaveLength(1)
      }
    } finally {
      spy.mockRestore()
    }
  },
)

describe('git log', () => {
  it('matches the real binary byte for byte', async () => {
    const [code, out] = await run('log')
    expect(code).toBe(0)
    expect(out).toBe(realGit(['log']))
  })

  it('matches --oneline byte for byte', async () => {
    const [, out] = await run('log --oneline')
    expect(out).toBe(realGit(['log', '--oneline']))
  })

  it('honours -n', async () => {
    const [, out] = await run('log --oneline -n 2')
    expect(out).toBe(realGit(['log', '--oneline', '-n', '2']))
  })

  it('honours --reverse', async () => {
    const [, out] = await run('log --oneline --reverse')
    expect(out).toBe(realGit(['log', '--oneline', '--reverse']))
  })

  it('walks from a revision with ancestry suffixes', async () => {
    const [, out] = await run('log --oneline HEAD~2')
    expect(out).toBe(realGit(['log', '--oneline', 'HEAD~2']))
  })

  it.each([
    'log --oneline --max-count=2',
    'log --oneline --max-count 2',
    'log --oneline --grep=delta --grep first',
    'log --oneline --grep=ADD -i --max-count=2 --reverse',
    'log --oneline --all --regexp-ignore-case --grep=^ADD --author=INTEG',
  ])('matches native Git for the message and count limits: %s', async (command) => {
    expect(await run(command)).toEqual([0, realGit(command.split(' ')), ''])
  })

  it('finds the commit that introduced a string with the pickaxe', async () => {
    const [, out] = await run('log --oneline -S delta')
    expect(out).toBe(realGit(['log', '--oneline', '-S', 'delta']))
  })

  it('refuses an unknown revision the way git words it', async () => {
    const [code, , err] = await run('log nosuchref')
    expect(code).toBe(128)
    expect(err.startsWith("fatal: ambiguous argument 'nosuchref':")).toBe(true)
  })

  it('refuses an option this build lacks rather than reading it as a revision', async () => {
    const [code, , err] = await run('log --simplify-by-decoration')
    expect(code).toBe(128)
    expect(err).toBe('fatal: unrecognized argument: --simplify-by-decoration\n')
  })

  it('matches --all byte for byte, topic branch included', async () => {
    const [, out] = await run('log --all --oneline')
    expect(out).toBe(realGit(['log', '--all', '--oneline']))
  })

  it('matches --format placeholder output byte for byte', async () => {
    const template = '%H|%h|%T|%t|%P|%p|%an|%ae|%ad|%at|%cn|%cd|%ct|%s'
    const [, out] = await run(`log --format='${template}'`)
    expect(out).toBe(realGit(['log', `--format=${template}`]))
  })

  it('matches format: separator semantics byte for byte', async () => {
    const [, out] = await run("log --pretty='format:%h %s'")
    expect(out).toBe(realGit(['log', '--pretty=format:%h %s']))
  })

  it('matches %d decorations byte for byte', async () => {
    const [, out] = await run("log --all --format='%h%d'")
    expect(out).toBe(realGit(['log', '--all', '--format=%h%d']))
  })

  it('matches every block preset byte for byte', async () => {
    for (const preset of ['oneline', 'short', 'medium', 'full', 'fuller']) {
      const [, out] = await run(`log --pretty=${preset}`)
      expect(out, preset).toBe(realGit(['log', `--pretty=${preset}`]))
    }
  })

  it('treats a bare --pretty as medium', async () => {
    const [, bare] = await run('log --pretty')
    const [, medium] = await run('log')
    expect(bare).toBe(medium)
  })

  it('prints nothing at all for an empty format', async () => {
    const [code, out] = await run('log --format=')
    expect(code).toBe(0)
    expect(out).toBe('')
  })

  it('keeps unknown placeholders verbatim like git', async () => {
    const [, out] = await run("log -n 1 --format='%q %zz'")
    expect(out).toBe(realGit(['log', '-n', '1', '--format=%q %zz']))
  })

  it('refuses an invalid pretty name the way git words it', async () => {
    const [code, , err] = await run('log --pretty=bogus')
    expect(code).toBe(128)
    expect(err).toBe('fatal: invalid --pretty format: bogus\n')
  })

  it('says unsupported for a real preset this build lacks', async () => {
    const [code, , err] = await run('log --pretty=email')
    expect(code).toBe(128)
    expect(err).toContain('unsupported --pretty format: email')
  })

  it('keeps empty format entries as separators byte for byte', async () => {
    const [, out] = await run('log --pretty=format:')
    expect(out).toBe(realGit(['log', '--pretty=format:']))
  })

  it('terminates empty tformat entries byte for byte', async () => {
    const [, out] = await run("log --format='%d'")
    expect(out).toBe(realGit(['log', '--format=%d']))
  })

  it('emits %xHH as a raw byte, not UTF-8 of the code point', async () => {
    const result = await ws.shell("git -C /repo log -n 1 --format='a%x80b'")
    const real = execFileSync('git', ['-C', repoPath, 'log', '-n', '1', '--format=a%x80b'])
    expect(Array.from(result.stdout)).toEqual(Array.from(real))
  })

  it('refuses a bare --format the way git does', async () => {
    const [code, , err] = await run('log --format')
    expect(code).toBe(128)
    expect(err).toBe('fatal: unrecognized argument: --format\n')
  })
})

it('peels a tag to what it tags under cat-file <type> <object>', async () => {
  const result = await ws.shell(
    'cd /repo && git tag -a v1 -m release && git cat-file -t v1 && ' +
      'git cat-file commit v1 | git hash-object -t commit --stdin && ' +
      'git cat-file tree v1 | git hash-object -t tree --stdin; git tag -d v1 > /dev/null',
  )
  expect(DEC.decode(result.stdout)).toBe(`tag\n${realGit(['rev-parse', 'HEAD', 'HEAD^{tree}'])}`)
})

describe('git show', () => {
  it('matches the real binary on the header block', async () => {
    const [, out] = await run('show HEAD')
    const expected = realGit(['show', 'HEAD'])
    // Hunk bodies diverge from xdiff (see patch.ts); the header block does not.
    const upto = (text: string): string => text.slice(0, text.indexOf('diff --git'))
    expect(upto(out)).toBe(upto(expected))
  })

  it('names the changed file in its patch', async () => {
    const [, out] = await run('show HEAD')
    expect(out).toContain('diff --git a/numbers.txt b/numbers.txt')
    expect(out).toContain('+two')
  })

  it('matches --stat byte for byte', async () => {
    const [, out] = await run('show --stat HEAD')
    expect(out).toBe(realGit(['show', '--stat', 'HEAD']))
  })

  it('matches --name-only byte for byte', async () => {
    const [, out] = await run('show --name-only HEAD')
    expect(out).toBe(realGit(['show', '--name-only', 'HEAD']))
  })

  it('lets --name-only win over --stat like git', async () => {
    const [, out] = await run('show --stat --name-only HEAD')
    expect(out).toBe(realGit(['show', '--stat', '--name-only', 'HEAD']))
  })

  it('matches -s and --no-patch byte for byte', async () => {
    const [, dashed] = await run('show -s HEAD')
    expect(dashed).toBe(realGit(['show', '-s', 'HEAD']))
    const [, spelled] = await run('show --no-patch HEAD')
    expect(spelled).toBe(dashed)
  })

  it('suppresses the stat table under --no-patch like git', async () => {
    const [, out] = await run('show --stat --no-patch HEAD')
    expect(out).toBe(realGit(['show', '--stat', '--no-patch', 'HEAD']))
  })

  it('matches -s --format one-field output byte for byte', async () => {
    const [, out] = await run('show -s --format=%s HEAD')
    expect(out).toBe(realGit(['show', '-s', '--format=%s', 'HEAD']))
  })

  it('accepts --no-ext-diff without changing the output', async () => {
    const [code, flagged] = await run('show --no-ext-diff -s HEAD')
    const [, plain] = await run('show -s HEAD')
    expect(code).toBe(0)
    expect(flagged).toBe(plain)
  })

  it('refuses an option this build lacks', async () => {
    const [code, , err] = await run('show --word-diff HEAD')
    expect(code).toBe(128)
    expect(err).toBe('fatal: unrecognized argument: --word-diff\n')
  })

  it('prints a format: header with no trailing newline like git', async () => {
    const [, out] = await run("show -s --pretty='format:%h'")
    expect(out).toBe(realGit(['show', '-s', '--pretty=format:%h']))
    expect(out.endsWith('\n')).toBe(false)
  })

  it('terminates an empty tformat expansion byte for byte', async () => {
    const [, out] = await run("show -s --format='%b' HEAD~1")
    expect(out).toBe(realGit(['show', '-s', '--format=%b', 'HEAD~1']))
  })

  it('refuses a bare --format the way git does', async () => {
    const [code, , err] = await run('show --format HEAD')
    expect(code).toBe(128)
    expect(err).toBe('fatal: unrecognized argument: --format\n')
  })
})

describe('git diff', () => {
  it('renders a patch between two revisions', async () => {
    const [code, out] = await run('diff HEAD~1 HEAD')
    expect(code).toBe(0)
    expect(out).toContain('diff --git a/numbers.txt b/numbers.txt')
    expect(out).toContain('+two')
  })

  it('prints nothing with no operand', async () => {
    expect(await run('diff')).toEqual([0, '', ''])
  })
})

describe('git branch', () => {
  it('matches the real binary byte for byte', async () => {
    const [code, out] = await run('branch')
    expect(code).toBe(0)
    expect(out).toBe(realGit(['branch']))
  })

  it('creates a branch', async () => {
    expect(await run('branch shiny')).toEqual([0, '', ''])
    const [, out] = await run('branch')
    expect(out.split('\n')).toContain('  shiny')
  })

  it('refuses to create one that exists', async () => {
    await run('branch dupe')
    const [code, , err] = await run('branch dupe')
    expect(code).toBe(128)
    expect(err).toBe("fatal: a branch named 'dupe' already exists\n")
  })

  it('deletes a branch and says what it was', async () => {
    await run('branch doomed')
    const [code, out] = await run('branch -d doomed')
    expect(code).toBe(0)
    expect(out.startsWith('Deleted branch doomed (was ')).toBe(true)
  })

  it('refuses to delete the checked-out branch', async () => {
    const [code, , err] = await run('branch -d main')
    expect(code).toBe(1)
    expect(err).toBe("error: cannot delete branch 'main' used by worktree at '/repo'\n")
  })

  it('refuses an unknown branch', async () => {
    const [code, , err] = await run('branch -d nosuch')
    expect(code).toBe(1)
    expect(err).toBe("error: branch 'nosuch' not found\n")
  })
})

describe('the git root', () => {
  it('refuses an unknown verb', async () => {
    const result = await ws.shell('git nosuchverb')
    expect(result.exitCode).toBe(1)
    expect(DEC.decode(result.stderr)).toBe(
      "git: 'nosuchverb' is not a git command. See 'git --help'.\n",
    )
  })

  it('reports a directory that is not a repository', async () => {
    const result = await ws.shell('git -C / log')
    expect(result.exitCode).toBe(128)
    expect(DEC.decode(result.stderr)).toBe(
      'fatal: not a git repository (or any of the parent directories): .git\n',
    )
  })

  // git tells the two apart: a directory it could not enter is not the same
  // complaint as a directory holding no repository.
  it('reports a directory that is not there as a chdir failure', async () => {
    const result = await ws.shell('git -C /repo/nowhere log')
    expect(result.exitCode).toBe(128)
    expect(DEC.decode(result.stderr)).toBe(
      "fatal: cannot change to '/repo/nowhere': No such file or directory\n",
    )
  })

  // A file is a path git cannot enter, and saying so matters more than it
  // looks: discovery walks upwards, so tolerating it would run in the
  // repository above and let a write verb mutate one nobody named.
  it('reports a file operand as a chdir failure too', async () => {
    const result = await ws.shell('git -C /repo/letters.txt log')
    expect(result.exitCode).toBe(128)
    expect(DEC.decode(result.stderr)).toBe(
      "fatal: cannot change to '/repo/letters.txt': Not a directory\n",
    )
  })
})

it('matches native remote URLs and tracking branches', async () => {
  const original = readFileSync(join(repoPath, '.git/config'))
  try {
    realGit(['remote', 'add', 'origin', 'https://example.com/org/repo.git'])
    realGit(['remote', 'set-url', '--push', 'origin', 'ssh://git@example.com/org/repo.git'])
    realGit(['update-ref', 'refs/remotes/origin/main', 'HEAD~1'])
    realGit(['branch', '--set-upstream-to=origin/main', 'main'])
    const ram = new RAMVFS()
    const remoteWs = new Workspace({ '/repo': ram }, { mode: MountMode.WRITE })
    const dispatch = remoteWs.vfs
    for (const rel of walk(repoPath)) {
      const target = `/repo/${rel}`
      await ensureDir(dispatch, PathSpec.fromStrPath(target).parent)
      await remoteWs.dispatch('write', target, [new Uint8Array(readFileSync(join(repoPath, rel)))])
    }
    remoteWs.registerCli('git', GIT)
    for (const command of [
      'remote',
      'remote -v',
      'config --get remote.origin.url',
      'branch -a -vv',
      'branch -v',
    ]) {
      const result = await remoteWs.shell(`git -C /repo ${command}`)
      expect([result.exitCode, DEC.decode(result.stdout), DEC.decode(result.stderr)]).toEqual([
        0,
        realGit(command.split(' ')),
        '',
      ])
    }
  } finally {
    writeFileSync(join(repoPath, '.git/config'), original)
    realGit(['update-ref', '-d', 'refs/remotes/origin/main'])
  }
})

// A verb that writes only under some of its options or operands (branch,
// config, symbolic-ref, hash-object -w) still counts, since policy and the
// cache read one answer for the whole verb.
it('declares every verb that can change the repository a write', () => {
  const writes = Object.entries(GIT.handlers)
    .filter(([, handler]) => handler.write)
    .map(([path]) => path)
    .sort()
  expect(writes).toEqual([
    'add',
    'branch',
    'checkout',
    'clone',
    'commit',
    'config',
    'fetch',
    'hash-object',
    'init',
    'mv',
    'reset',
    'restore',
    'rm',
    'switch',
    'symbolic-ref',
    'tag',
  ])
})
