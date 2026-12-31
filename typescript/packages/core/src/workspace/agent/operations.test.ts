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

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { MemoryExhausted } from '../../io/errors.ts'
import { functionsCli } from '../../commands/cli/functions/index.ts'
import { setCurrentSession } from '../../context/session_context.ts'
import { MachineHandle } from '../../machine/handle.ts'
import type { Policy } from '../../policy/base.ts'
import { ALL_COMMANDS } from '../../policy/constants.ts'
import { SessionProfile } from '../../policy/profile.ts'
import type { Route, VfsContext } from '../../policy/types.ts'
import type { OutputFn, RunResult } from '../../runtime/types.ts'
import { render } from '../../test-utils.ts'
import { FileStat, FileType, Limit, MountMode, type PathSpec } from '../../types.ts'
import { MontyRuntime } from '../../runtime/python/monty/index.ts'
import { PyodideRuntime } from '../../runtime/python/pyodide/runtime.ts'
import type { ByteSource } from '../../io/types.ts'
import { VFS } from '../../vfs/base.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import { Files } from '../files.ts'
import { RAMWorkspaceStateStore } from '../store/ram.ts'
import { Session, Workspace } from '../workspace/workspace.ts'
import { TOOL_NAMES } from '../tools/constants.ts'
import { READ_BYTES } from './constants.ts'
import { codeMode, MirageToolOperations } from './operations.ts'

const DEC = new TextDecoder()
const ENC = new TextEncoder()

class Box extends MachineHandle {
  static override readonly provider = 'box'

  connect(): Promise<void> {
    return Promise.resolve()
  }

  protected override async execArgv(
    _argv: unknown,
    _stdin: unknown,
    _env: unknown,
    _cwd: unknown,
    output: OutputFn,
  ): Promise<RunResult> {
    await output(ENC.encode(`${this.name}\n`))
    return { exitCode: 0 }
  }
}

class OnBox implements Policy {
  preExecute(): Route {
    return { kind: 'route', machine: 'box' }
  }
}

// The tools a workspace with no machine offers: every one but
// code_execute and code_wait, which require a sandbox.
const FILE_TOOLS = TOOL_NAMES.slice(0, -2)

let ws: Workspace
let ops: MirageToolOperations

beforeEach(() => {
  ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.WRITE })
  ops = ws.tools
})

it('reads the bytes the agent can edit', async () => {
  const ram = new RAMVFS()
  render(ram, '.tally', () => Promise.resolve(ENC.encode('header:view')))
  const own = new Workspace(
    { '/data': ram },
    {
      mode: MountMode.WRITE,
      profiles: { review: SessionProfile({ mounts: { '/data': 'read' } }) },
    },
  )
  try {
    const path = '/data/file.tally'
    await own.vfs.write(path, 'header:stored')
    const reviewer = await own.session('reader', { profile: 'review' })
    expect(textOf(await reviewer.tools.read(path))).toBe('     1\theader:view')
    expect(textOf(await reviewer.tools.read(path, -1))).toContain('header:view')
    expect(textOf(await own.tools.read(path))).toBe('     1\theader:stored')
    expect((await own.tools.edit(path, 'header', 'new')).isError).toBeUndefined()
    expect(DEC.decode(await own.vfs.read(path, { raw: true }))).toBe('new:stored')
    await own.vfs.write(path, 'changed')
    expect((await own.tools.write(path, 'overwrite')).isError).toBe(true)
  } finally {
    await own.close()
  }
})

it('keeps the last writable version through a read-only preview', async () => {
  const path = '/notes.txt'
  const agent = await ws.session('agent')
  await ws.vfs.write(path, 'old\n')
  expect(textOf(await agent.tools.read(path))).toBe('     1\told\n')
  await ws.vfs.write(path, 'new\ntail\n')
  await ws.setSessionProfile('agent', SessionProfile({ mounts: { '/': 'read' } }))
  expect(textOf(await agent.tools.read(path, 0, 1))).toBe('     1\tnew\n')

  await ws.setSessionProfile('agent', {})
  const stale = await agent.tools.edit(path, 'new', 'edited')
  expect(stale.isError).toBe(true)
  expect(textOf(stale)).toContain('changed since it was read')
  await agent.tools.read(path)
  expect((await agent.tools.edit(path, 'new', 'edited')).isError).toBeUndefined()
  expect(DEC.decode(await ws.vfs.read(path))).toBe('edited\ntail\n')
})

it('keeps the last writable version through a read-only extensionless preview', async () => {
  const path = '/notes'
  const agent = await ws.session('agent')
  await ws.vfs.write(path, 'old\n')
  await agent.tools.readMedia(path)
  await ws.vfs.write(path, 'new\ntail\n')
  await ws.setSessionProfile('agent', SessionProfile({ mounts: { '/': 'read' } }))
  expect(await agent.tools.readMedia(path, 0, 1)).toMatchObject({
    content: [{ text: '     1\tnew\n' }],
  })

  await ws.setSessionProfile('agent', {})
  const stale = await agent.tools.edit(path, 'new', 'edited')
  expect(stale.isError).toBe(true)
  expect(textOf(stale)).toContain('changed since it was read')
  expect(DEC.decode(await ws.vfs.read(path))).toBe('new\ntail\n')
  await agent.tools.readMedia(path, 0, 1)
  expect((await agent.tools.edit(path, 'new', 'edited')).isError).toBeUndefined()
  expect(DEC.decode(await ws.vfs.read(path))).toBe('edited\ntail\n')
  expect((await agent.tools.write(path, 'replacement')).isError).toBe(true)
})

it('does not authorize overwrites after a read-only media attachment', async () => {
  const path = '/paper.pdf'
  const agent = await ws.session('agent')
  await ws.vfs.write(path, '%PDF-1.7\nbody\n')
  await ws.setSessionProfile('agent', SessionProfile({ mounts: { '/': 'read' } }))
  const attachment = await agent.tools.readMedia(path)
  const data = ENC.encode('%PDF-1.7\nbody\n')
  expect(attachment).toMatchObject({ kind: 'file', data })
  if (!(attachment.data instanceof Uint8Array)) throw new Error('Expected attachment bytes')
  attachment.data[0] = 0
  expect(await ws.vfs.read(path, { raw: true })).toEqual(data)
  await ws.setSessionProfile('agent', {})
  expect((await agent.tools.write(path, 'replacement')).isError).toBe(true)
  await agent.tools.readMedia(path)
  expect((await agent.tools.write(path, 'replacement')).isError).toBeUndefined()
})

it('preserves bytes in text edits or refuses the entire batch', async () => {
  const original = new Uint8Array([...ENC.encode('prefix:payload'), 255, 10])
  await ws.vfs.write('/text', '\ufeffprefix')
  await ws.vfs.write('/binary', original)
  const result = await ops.batchEdit([
    ['/text', 'prefix', 'new', false],
    ['/binary', 'prefix', 'new', false],
  ])
  expect(result.isError).toBe(true)
  expect(textOf(result)).toBe("Error: file '/binary' is not valid UTF-8")
  expect(await ws.vfs.read('/binary')).toEqual(original)
  expect(await ws.vfs.read('/text')).toEqual(ENC.encode('\ufeffprefix'))
  expect((await ops.edit('/text', 'prefix', 'new')).isError).toBeUndefined()
  expect(await ws.vfs.read('/text')).toEqual(ENC.encode('\ufeffnew'))
})

class Lines extends VFS {
  override readonly name = 'lines'
  override readonly cachesReads = true
  pulls = 0
  closed = 0

  override read(): Promise<ByteSource> {
    return Promise.resolve(this.parts())
  }

  private async *parts(): AsyncIterable<Uint8Array> {
    const data = ENC.encode('skip\né\r\n\nlast')
    try {
      for (const part of [data.slice(0, 6), data.slice(6, 10), data.slice(10)]) {
        this.pulls++
        yield await Promise.resolve(part)
      }
    } finally {
      this.closed++
    }
  }
}

it('stops a read-only preview without caching a partial file', async () => {
  const lines = new Lines()
  const own = new Workspace({
    '/logs': [lines, MountMode.READ],
    '/tmp': [new RAMVFS(), MountMode.WRITE],
  })
  expect((await own.shell('ln -s /logs/a /tmp/alias')).exitCode).toBe(0)
  const preview = await own.tools.read('/tmp/alias', 1, 2)
  expect(textOf(preview)).toBe('     2\té\r\n     3\t\n')
  expect([lines.pulls, lines.closed]).toEqual([2, 1])
  expect(textOf(await own.tools.read('/logs/a'))).toBe(
    '     1\tskip\n     2\té\r\n     3\t\n     4\tlast',
  )
  expect([lines.pulls, lines.closed]).toEqual([5, 2])
  expect(textOf(await own.tools.read('/logs/a', 10))).toBe('')
  expect(textOf(await own.tools.read('/logs/a', 0, 0))).toBe('')
})

it('streams text previews for media-aware agents and keeps extensionless media whole', async () => {
  const lines = new Lines()
  const own = new Workspace(
    {
      '/logs': [lines, MountMode.READ],
      '/tmp': [new RAMVFS(), MountMode.WRITE],
    },
    { profiles: { review: SessionProfile({ mounts: { '/tmp': 'read' } }) } },
  )
  try {
    const reviewer = await own.session('reader', { profile: 'review' })
    expect(await reviewer.tools.readMedia('/logs/a.txt', 1, 2)).toMatchObject({
      content: [{ text: '     2\té\r\n     3\t\n' }],
    })
    expect([lines.pulls, lines.closed]).toEqual([2, 1])
    await own.vfs.write('/tmp/paper', '%PDF-1.7\nbody\n')
    expect(await reviewer.tools.readMedia('/tmp/paper', 0, 1)).toMatchObject({
      kind: 'file',
      data: ENC.encode('%PDF-1.7\nbody\n'),
    })
  } finally {
    await own.close()
  }
})

it('never counts a negative offset as a full read', async () => {
  await ws.vfs.write('/a.txt', 'top\nbottom\n')
  await ops.read('/a.txt', -1)
  expect((await ops.write('/a.txt', 'replace')).isError).toBe(true)
})

it('shares full media reads and text previews with the write guard', async () => {
  await ws.vfs.write('/paper.pdf', '%PDF-1.7\nbody\n')
  expect(await ops.readMedia('paper.pdf')).toMatchObject({
    kind: 'file',
    mimeType: 'application/pdf',
  })
  expect((await ops.write('/paper.pdf', 'replacement')).isError).toBeUndefined()
  await ws.vfs.write('/note.txt', 'a\nold\n')
  await ops.readMedia('/note.txt')
  await ws.vfs.write('/note.txt', 'a\nnew\n')
  expect(await ops.readMedia('/note.txt', 0, 1)).toMatchObject({
    content: [{ text: '     1\ta\n' }],
  })
  expect((await ops.write('/note.txt', 'replacement')).isError).toBe(true)
  expect(await ops.readMedia('/missing')).toMatchObject({ isError: true })
})

it('runs file actions on the same shell and files as the session', async () => {
  await ops.call('shell', { command: "printf 'axb\\na.b\\na.b\\n' > /log" })
  const result = await ops.call('grep', {
    path: '/log',
    pattern: 'a.b',
    fixed_strings: true,
    context: 1,
    max_count: 1,
  })
  expect(textOf(result)).toBe('1-axb\n2:a.b\n3-a.b\n')
})

describe('grep', () => {
  it('reports matches as a success', async () => {
    await ws.vfs.write('/search.txt', 'hello world\ngoodbye world\n')
    const result = await ops.grep('hello', '/')
    expect(result.content[0]).toMatchObject({ text: expect.stringContaining('hello') as string })
    expect(result.isError).toBeUndefined()
  })

  it('reports no match as a success', async () => {
    // grep exits 1 when nothing matched. That is the empty answer, not
    // a broken search, so the agent must not be told the call failed.
    await ws.vfs.write('/search.txt', 'hello world\n')
    const result = await ops.grep('nothing-matches-this', '/')
    expect(result.isError).toBeUndefined()
  })

  it('reports a real failure as an error', async () => {
    // An unreadable path exits 2. Reported as a success, the diagnostic
    // would read to the agent like a search that found nothing.
    const result = await ops.grep('hello', '/nope.txt')
    expect(result.isError).toBe(true)
  })
})

describe('edit', () => {
  it('keeps a UTF-8 byte order mark', async () => {
    const encoder = new TextEncoder()
    await ws.vfs.write('/bom.txt', encoder.encode('\uFEFFhello world'))
    const result = await ops.edit('/bom.txt', 'world', 'there')
    expect(result.isError).toBeUndefined()
    expect(await ws.vfs.read('/bom.txt', { raw: true })).toEqual(
      encoder.encode('\uFEFFhello there'),
    )
  })

  it('refuses an edit to a file that changed since it was read', async () => {
    await ws.vfs.write('/a.txt', 'hello world')
    await ops.read('/a.txt')
    await ws.vfs.write('/a.txt', 'hello there')
    const result = await ops.edit('/a.txt', 'hello', 'goodbye')
    expect(result.isError).toBe(true)
    expect(DEC.decode(await ws.vfs.read('/a.txt'))).toBe('hello there')
  })

  it('overwrites when stale-write protection is off', async () => {
    const unchecked = new MirageToolOperations(new Session(ws, ws.defaultSessionId), false)
    await ws.vfs.write('/a.txt', 'hello world')
    await unchecked.read('/a.txt')
    await ws.vfs.write('/a.txt', 'hello there')
    const result = await unchecked.edit('/a.txt', 'hello', 'goodbye')
    expect(result.isError).toBeUndefined()
    expect(DEC.decode(await ws.vfs.read('/a.txt'))).toBe('goodbye there')
  })
})

describe('glob', () => {
  // Twin of test_glob_past_the_walk_limit_says_why.
  it('says why past the walk_limit', async () => {
    const limited = new Workspace(
      { '/': [new RAMVFS(), MountMode.WRITE, { [ALL_COMMANDS]: new Limit({ walkLimit: 2 }) }] },
      { mode: MountMode.WRITE },
    ).tools
    for (const name of ['a', 'b', 'c']) await limited.write(`/${name}.py`, 'x')
    const result = await limited.glob('*.py', '/')
    expect([result.content[0]?.text, result.isError]).toEqual([
      '/*.py: matches more than 2 files (walk_limit); narrow the path',
      true,
    ])
  })

  it('finds files by name under a path', async () => {
    await ops.write('/src/a.ts', 'a')
    await ops.write('/src/deep/b.ts', 'b')
    await ops.write('/src/c.txt', 'c')
    const result = await ops.glob('**/*.ts', '/src')
    expect((result.content[0]?.text ?? '').split(/\s+/).filter(Boolean)).toEqual([
      '/src/a.ts',
      '/src/deep/b.ts',
    ])
    expect(result.isError).not.toBe(true)
  })

  it('matches a pattern with directories in it', async () => {
    await ops.write('/src/deep/b.ts', 'b')
    const result = await ops.glob('src/**/*.ts')
    expect((result.content[0]?.text ?? '').trim()).toBe('/src/deep/b.ts')
  })

  it('follows a link to a file', async () => {
    await ops.write('/src/a.ts', 'a')
    await ops.shell('ln -s /src/a.ts /src/link.ts')
    await ops.shell('ln -s /src/none.ts /src/dangling.ts')
    const result = await ops.glob('*.ts', '/src')
    expect((result.content[0]?.text ?? '').split(/\s+/).filter(Boolean)).toEqual([
      '/src/a.ts',
      '/src/link.ts',
    ])
  })

  it('skips directories', async () => {
    await ops.write('/cache.ts/inner.txt', 'x')
    await ops.write('/src/a.ts', 'a')
    const result = await ops.glob('**/*.ts')
    expect((result.content[0]?.text ?? '').trim()).toBe('/src/a.ts')
  })

  it('matches only the named level', async () => {
    await ops.write('/src/a.ts', 'a')
    await ops.write('/src/deep/b.ts', 'b')
    const result = await ops.glob('*.ts', '/src')
    expect((result.content[0]?.text ?? '').trim()).toBe('/src/a.ts')
  })
})

describe('grep options', () => {
  it('takes the GNU flags', async () => {
    await ops.write('/src/a.py', 'Needle\nhay\n')
    await ops.write('/src/b.txt', 'needle\n')
    const loose = await ops.grep('needle', '/src', { ignoreCase: true, include: '*.py' })
    const names = await ops.grep('needle', '/src', { filesWithMatches: true })
    const counted = await ops.grep('e', '/src/a.py', { count: true })
    const literal = await ops.grep('-dash', '/src')
    expect(loose.content[0]?.text).toBe('/src/a.py:1:Needle\n')
    expect(names.content[0]?.text).toBe('/src/b.txt\n')
    expect(counted.content[0]?.text).toBe('1\n')
    expect(literal.isError).not.toBe(true)
  })
})

describe('write', () => {
  it('refuses an unread file', async () => {
    await ws.vfs.write('/exists.txt', 'first')
    const result = await ops.write('/exists.txt', 'second')
    expect(result.isError).toBe(true)
    expect(result.content[0]?.text).toContain('read all of it before overwriting it')
    expect(DEC.decode(await ws.vfs.read('/exists.txt'))).toBe('first')
  })

  it('refuses a partly read file', async () => {
    await ws.vfs.write('/three.txt', '1\n2\n3\n')
    await ops.read('/three.txt', 0, 1)
    const result = await ops.write('/three.txt', 'x')
    expect(result.isError).toBe(true)
    expect(result.content[0]?.text).toContain('read all of it before overwriting it')
    expect(DEC.decode(await ws.vfs.read('/three.txt'))).toBe('1\n2\n3\n')
  })

  it('requires a new full read after a preview of a changed file', async () => {
    await ws.vfs.write('/a.txt', 'top\nold\n')
    expect((await ws.shell('ln -s /a.txt /alias')).exitCode).toBe(0)
    await ops.read('/a.txt')
    await ws.vfs.write('/a.txt', 'top\nnew\n')
    expect((await ops.read('/alias', 0, 1)).content[0]?.text).toBe('     1\ttop\n')
    const result = await ops.batchWrite([
      ['/other', 'ok'],
      ['/a.txt', 'replace'],
    ])
    expect(result.isError).toBe(true)
    expect(result.content[0]?.text).toContain('read all of it before overwriting it')
    expect(await ws.vfs.exists('/other')).toBe(false)
    expect(DEC.decode(await ws.vfs.read('/a.txt'))).toBe('top\nnew\n')
    await ops.read('/alias')
    expect((await ops.write('/a.txt', 'replace')).isError).not.toBe(true)
  })

  it('keeps a full read when previewing the same version', async () => {
    await ws.vfs.write('/a.txt', 'top\nold\n')
    await ops.read('/a.txt')
    await ops.read('/a.txt', 0, 1)
    expect((await ops.edit('/a.txt', 'top', 'heading')).isError).not.toBe(true)
    expect((await ops.write('/a.txt', 'replace')).isError).not.toBe(true)
  })

  it('does not grant overwrite after an edit to a previewed version', async () => {
    await ops.write('/a.txt', 'top\nold\n')
    await ws.vfs.write('/a.txt', 'top\nnew\n')
    await ops.read('/a.txt', 0, 1)
    expect((await ops.edit('/a.txt', 'top', 'heading')).isError).not.toBe(true)
    expect((await ops.write('/a.txt', 'replace')).isError).toBe(true)
    expect(DEC.decode(await ws.vfs.read('/a.txt'))).toBe('heading\nnew\n')
  })

  it('overwrites a read file', async () => {
    await ws.vfs.write('/exists.txt', 'first')
    await ops.read('/exists.txt')
    const result = await ops.write('/exists.txt', 'second')
    expect(result.isError).not.toBe(true)
    expect(DEC.decode(await ws.vfs.read('/exists.txt'))).toBe('second')
  })

  it('refuses a file changed since it was read', async () => {
    await ws.vfs.write('/exists.txt', 'first')
    await ops.read('/exists.txt')
    await ws.vfs.write('/exists.txt', 'moved')
    const result = await ops.write('/exists.txt', 'second')
    expect(result.isError).toBe(true)
    expect(result.content[0]?.text).toContain('changed since it was read')
    expect(DEC.decode(await ws.vfs.read('/exists.txt'))).toBe('moved')
  })
})

describe('a list', () => {
  const text = (result: { content: { text?: string }[] }): string => result.content[0]?.text ?? ''

  it('writes every file', async () => {
    await ws.vfs.write('/old.txt', 'first')
    await ops.read('/old.txt')
    const result = await ops.call('write', {
      files: [
        { path: '/old.txt', content: 'second' },
        { path: '/new/deep.txt', content: 'made' },
      ],
    })
    expect(result.isError).toBeUndefined()
    expect(text(result)).toBe('Written: /old.txt\nWritten: /new/deep.txt\n')
    expect(DEC.decode(await ws.vfs.read('/old.txt'))).toBe('second')
    expect(DEC.decode(await ws.vfs.read('/new/deep.txt'))).toBe('made')
  })

  it('writes no file when one fails its check', async () => {
    // An unread file, a file changed since it was read and a file listed
    // twice each refuse the whole list before anything is written.
    await ws.vfs.write('/unread.txt', 'x')
    await ws.vfs.write('/moved.txt', 'x')
    await ops.read('/moved.txt')
    await ws.vfs.write('/moved.txt', 'y')
    const unread = await ops.batchWrite([
      ['/a.txt', 'a'],
      ['/unread.txt', 'b'],
    ])
    expect(unread.isError).toBe(true)
    expect(text(unread)).toContain('read all of it before overwriting it')
    const moved = await ops.batchWrite([
      ['/a.txt', 'a'],
      ['/moved.txt', 'b'],
    ])
    expect(moved.isError).toBe(true)
    expect(text(moved)).toContain('changed since it was read')
    const twice = await ops.batchWrite([
      ['/a.txt', 'a'],
      ['a.txt', 'b'],
    ])
    expect(twice).toEqual({
      content: [{ type: 'text', text: "Error: file '/a.txt' is listed twice" }],
      isError: true,
    })
    expect(await ws.vfs.exists('/a.txt')).toBe(false)
    expect(DEC.decode(await ws.vfs.read('/moved.txt'))).toBe('y')
  })

  it('applies edits in order across files', async () => {
    await ws.vfs.write('/one.txt', 'alpha beta')
    await ws.vfs.write('/two.txt', 'x x x')
    const result = await ops.call('edit', {
      edits: [
        { path: '/one.txt', old_string: 'alpha', new_string: 'gamma' },
        { path: '/two.txt', old_string: 'x', new_string: 'y', replace_all: true },
        { path: '/one.txt', old_string: 'gamma beta', new_string: 'done' },
      ],
    })
    expect(text(result)).toBe(
      'Edited: /one.txt (2 occurrence(s))\nEdited: /two.txt (3 occurrence(s))\n',
    )
    expect(DEC.decode(await ws.vfs.read('/one.txt'))).toBe('done')
    expect(DEC.decode(await ws.vfs.read('/two.txt'))).toBe('y y y')
  })

  it('writes no edit when one does not match', async () => {
    await ws.vfs.write('/one.txt', 'alpha')
    await ws.vfs.write('/two.txt', 'x x')
    const missing = await ops.batchEdit([
      ['/one.txt', 'alpha', 'gamma', false],
      ['/two.txt', 'zz', 'y', false],
    ])
    expect(text(missing)).toBe("Error: edit 2 (/two.txt): string not found in file: 'zz'")
    const twice = await ops.batchEdit([
      ['/one.txt', 'alpha', 'gamma', false],
      ['/two.txt', 'x', 'y', false],
    ])
    expect(text(twice)).toBe(
      'Error: edit 2 (/two.txt): string appears 2 times. Pass replace_all=true',
    )
    const gone = await ops.batchEdit([
      ['/one.txt', 'alpha', 'gamma', false],
      ['/nope.txt', 'a', 'b', false],
    ])
    expect(text(gone)).toBe("Error: file '/nope.txt' not found")
    expect(DEC.decode(await ws.vfs.read('/one.txt'))).toBe('alpha')
    expect(DEC.decode(await ws.vfs.read('/two.txt'))).toBe('x x')
  })

  it('names each file a store did not take', async () => {
    // A read-only mount refuses its file; the file on the writable mount
    // lands, and the call is a failure.
    const mixed = new Workspace({
      '/rw': [new RAMVFS(), MountMode.WRITE],
      '/ro': [new RAMVFS(), MountMode.READ],
    })
    const result = await mixed.tools.batchWrite([
      ['/rw/a.txt', 'a'],
      ['/ro/b.txt', 'b'],
    ])
    expect(result.isError).toBe(true)
    expect(text(result).startsWith('Written: /rw/a.txt\nNot written: /ro/b.txt (')).toBe(true)
    expect(DEC.decode(await mixed.vfs.read('/rw/a.txt'))).toBe('a')
  })

  it('takes one form or the list, not both', async () => {
    const both = await ops.call('write', {
      path: '/a',
      content: 'a',
      files: [{ path: '/b', content: 'b' }],
    })
    expect(text(both)).toBe('Error: pass files, or path and content, not both')
    const neither = await ops.call('write', { path: '/a' })
    expect(text(neither)).toBe('Error: pass path and content, or files')
    const mixed = await ops.call('edit', {
      replace_all: true,
      edits: [{ path: '/a', old_string: 'a', new_string: 'b' }],
    })
    expect(text(mixed)).toContain('not both')
    const short = await ops.call('edit', { path: '/a', old_string: 'a' })
    expect(text(short)).toBe('Error: pass path, old_string and new_string, or edits')
  })
})

describe('a relative path', () => {
  it('resolves against the session cwd', async () => {
    await ops.shell('mkdir -p /w && cd /w')
    const wrote = await ops.write('a.txt', 'hello\n')
    const read = await ops.read('a.txt')
    const edited = await ops.edit('a.txt', 'hello', 'hi')
    expect(wrote.content[0]?.text).toBe('Written: /w/a.txt')
    expect(read.content[0]?.text).toBe('     1\thello\n')
    expect(edited.content[0]?.text).toBe('Edited: /w/a.txt (1 occurrence(s))')
    expect(DEC.decode(await ws.vfs.read('/w/a.txt'))).toBe('hi\n')
    expect(await ws.vfs.exists('/a.txt')).toBe(false)
  })

  it('follows a link before its dots', async () => {
    await ops.shell(
      'mkdir -p /data/dir /src && echo far > /data/config.txt' +
        ' && echo near > /src/config.txt && ln -s /data/dir /src/link && cd /src',
    )
    const read = await ops.read('link/../config.txt')
    expect(read.content[0]?.text).toBe('     1\tfar\n')
  })

  it('keeps the read history through another spelling', async () => {
    await ops.shell('mkdir -p /w && cd /w && echo one > a.txt && echo two > b.txt')
    await ops.read('a.txt')
    await ops.read('b.txt')
    await ws.vfs.write('/w/a.txt', 'moved\n')
    const stale = await ops.edit('./a.txt', 'moved', 'x')
    const rewritten = await ops.write('/w/./b.txt', 'three\n')
    expect(stale.isError).toBe(true)
    expect(stale.content[0]?.text).toContain('changed since it was read')
    expect(rewritten.isError).not.toBe(true)
  })

  it('keeps the read history through a link spelling', async () => {
    await ops.shell(
      'mkdir -p /w /data/dir && cd /w && echo far > /data/config.txt && ln -s /data/dir /w/link',
    )
    await ops.read('/data/config.txt')
    await ws.vfs.write('/data/config.txt', 'moved\n')
    const linked = await ops.edit('link/../config.txt', 'moved', 'x')
    expect(linked.isError).toBe(true)
    expect(linked.content[0]?.text).toContain('changed since it was read')
  })
})

async function guardedWs(): Promise<Workspace> {
  const ws = new Workspace(
    { '/': new RAMVFS(), '/vault': new RAMVFS(), '/ro': new RAMVFS() },
    {
      mode: MountMode.WRITE,
      profiles: {
        guarded: SessionProfile({
          paths: { hide: ['/vault'] },
          mounts: { '/ro': { mode: 'r' } },
        }),
      },
    },
  )
  await ws.shell('echo key > /vault/key.txt && echo r > /ro/r.txt')
  ws.createSession('agent', { profile: 'guarded' })
  return ws
}

const textOf = (result: { content: { text: string }[] }): string =>
  result.content.map((c) => c.text).join('')

describe('a session', () => {
  it('confines every tool to its profile', async () => {
    const guarded = await guardedWs()
    const ops = new Session(guarded, 'agent').tools
    const read = await ops.call('read', { path: '/vault/key.txt' })
    const listed = await ops.call('ls', { path: '/' })
    const globbed = await ops.call('glob', { pattern: '/*/*.txt' })
    const found = await ops.call('grep', { pattern: 'key', path: '/vault' })
    const shown = await ops.call('read', { path: '/ro/r.txt' })
    const fallback = await guarded.tools.call('read', {
      path: '/vault/key.txt',
    })
    await guarded.close()
    expect(textOf(read)).toBe("Error: file '/vault/key.txt' not found")
    expect(textOf(listed)).not.toContain('vault')
    expect(textOf(globbed)).toBe('/ro/r.txt\n')
    expect(found.isError).toBe(true)
    expect(textOf(shown)).toBe('     1\tr\n')
    expect(textOf(fallback)).toBe('     1\tkey\n')
  })

  it('answers a refused write or edit as a tool error', async () => {
    const guarded = await guardedWs()
    const ops = new Session(guarded, 'agent').tools
    await ops.call('read', { path: '/ro/r.txt' })
    const written = await ops.call('write', { path: '/ro/r.txt', content: 'x' })
    const edited = await ops.call('edit', { path: '/ro/r.txt', old_string: 'r', new_string: 'R' })
    const hidden = await ops.call('write', { path: '/vault/new/n.txt', content: 'x' })
    await guarded.close()
    for (const result of [written, edited, hidden]) {
      expect(result.isError).toBe(true)
      expect(textOf(result)).toMatch(/^Error: /)
    }
  })

  it('answers a file refused down to its stat as a tool error', async () => {
    await ws.shell('mkdir /d && echo l > /d/locked.txt && echo o > /d/open.txt')
    const lockedFile: Policy = {
      preVfs(ctx: VfsContext) {
        return ctx.path.virtual === '/d/locked.txt' ? { kind: 'deny', reason: 'locked' } : null
      },
    }
    ws.policies.add(lockedFile)
    const read = await ops.call('read', { path: '/d/locked.txt' })
    const written = await ops.call('write', { path: '/d/locked.txt', content: 'x' })
    const edited = await ops.call('edit', {
      path: '/d/locked.txt',
      old_string: 'l',
      new_string: 'm',
    })
    const globbed = await ops.call('glob', { pattern: '/d/*.txt' })
    const literal = await ops.call('glob', { pattern: '/d/locked.txt' })
    for (const result of [read, edited]) {
      expect(result.isError).toBe(true)
      expect(textOf(result)).not.toContain('not found')
    }
    expect(written.isError).toBe(true)
    expect(textOf(written)).toMatch(/^Error: /)
    expect(textOf(globbed)).toBe('/d/open.txt\n')
    expect(textOf(literal)).toBe('')
    expect(literal.isError).not.toBe(true)
  })

  it('answers a probe that runs out of memory with the read error', async () => {
    const spy = vi.spyOn(Files.prototype, 'exists').mockRejectedValue(new MemoryExhausted())
    try {
      const read = await ops.call('read', { path: '/gone.txt' })
      expect(read.isError).toBe(true)
      expect(textOf(read)).toBe('Error: /gone.txt: No such file or directory')
    } finally {
      spy.mockRestore()
    }
  })

  it('answers a probe that fails with the tool error', async () => {
    // A backend that cannot answer the existence probe proves nothing, so
    // the tool reports the failure as its result instead of raising it.
    await ws.shell('mkdir /d')
    const spy = vi
      .spyOn(Files.prototype, 'exists')
      .mockRejectedValue(Object.assign(new Error('Input/output error'), { code: 'EIO' }))
    try {
      const read = await ops.call('read', { path: '/d/flaky.txt' })
      const written = await ops.call('write', { path: '/d/flaky.txt', content: 'x' })
      // The read's own error stands, never the probe's.
      expect(read.isError).toBe(true)
      expect(textOf(read)).toBe('Error: /d/flaky.txt: No such file or directory')
      expect(written.isError).toBe(true)
      expect(textOf(written)).toContain('Input/output error')
    } finally {
      spy.mockRestore()
    }
  })

  it('keeps a session already bound rather than widening it', async () => {
    const guarded = await guardedWs()
    const wide = guarded.tools
    const read = await setCurrentSession(guarded.getSession('agent'), () =>
      wide.call('read', { path: '/vault/key.txt' }),
    )
    await guarded.close()
    expect(textOf(read)).toBe("Error: file '/vault/key.txt' not found")
  })

  it('serves a stored session on the first call', async () => {
    const store = new RAMWorkspaceStateStore()
    const ram = new RAMVFS()
    const open = (): Workspace =>
      new Workspace({ '/': ram }, { mode: MountMode.WRITE, workspaceId: 'shared', store })
    const writer = open()
    writer.createSession('agent')
    await writer.ensureSessionsLoaded()
    await writer.flushSessions()
    const attached = open()
    try {
      const tools = new Session(attached, 'agent').tools
      expect(tools.names()).toEqual(FILE_TOOLS)
      const written = await tools.call('write', {
        path: '/a.txt',
        content: 'x\n',
      })
      expect(textOf(written)).toBe('Written: /a.txt')
    } finally {
      await writer.close()
      await attached.close()
    }
  })
})

describe('the tool list', () => {
  it.each([
    [null, MountMode.WRITE, FILE_TOOLS],
    [null, MountMode.READ, ['shell', 'read', 'ls', 'grep', 'glob']],
    [
      { commands: { '*': 'deny', cat: 'allow' } },
      MountMode.WRITE,
      ['shell', 'read', 'write', 'edit', 'glob'],
    ],
    [{ commands: { '*': 'deny' } }, MountMode.WRITE, ['read', 'write', 'edit', 'glob']],
    [
      { commands: { grep: { decision: 'deny', reason: 'no' } } },
      MountMode.WRITE,
      ['shell', 'read', 'write', 'edit', 'ls', 'glob'],
    ],
    [{ mounts: { '/': 'read' } }, MountMode.WRITE, ['shell', 'read', 'ls', 'grep', 'glob']],
    [{ mounts: { '/': 'read' }, paths: { show: { '/out': 'rw' } } }, MountMode.WRITE, FILE_TOOLS],
  ] as const)('follows the profile: %j on %s', (profile, mode, names) => {
    const own = new Workspace({ '/': new RAMVFS() }, { mode })
    if (profile !== null) own.createSession('agent', { profile: SessionProfile(profile) })
    const session = new Session(own, profile === null ? null : 'agent')
    expect(session.tools.names()).toEqual(names)
  })

  // `deny: [ls]` under /data refuses ls on a line inside /data only, so the
  // ls tool still runs elsewhere; under / it is every line.
  it('a deny written under one mount keeps the tool', () => {
    const own = new Workspace(
      { '/': new RAMVFS(), '/data': new RAMVFS() },
      { mode: MountMode.WRITE },
    )
    const noLs = { commands: { ls: { decision: 'deny', reason: 'no' } } }
    own.createSession('scoped', { profile: SessionProfile({ mounts: { '/data': noLs } }) })
    own.createSession('rooted', { profile: SessionProfile({ mounts: { '/': noLs } }) })
    expect(new Session(own, 'scoped').tools.names()).toContain('ls')
    expect(new Session(own, 'rooted').tools.names()).not.toContain('ls')
  })

  it('a tool the profile does not offer is no tool', async () => {
    const own = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.WRITE })
    own.createSession('ro', { profile: SessionProfile({ mounts: { '/': 'read' } }) })
    await expect(
      new Session(own, 'ro').tools.call('write', { path: '/x', content: 'y' }),
    ).rejects.toThrow(/unknown tool: write/)
  })
})

// code_execute runs a program, so it is offered where a sandbox runs one
// and the profile lets the session run that sandbox's command.
describe('code_execute', () => {
  const textOf = (result: { content: { text: string }[] }): string => result.content[0]?.text ?? ''

  it.each([
    [null, true],
    [{ commands: { python3: { decision: 'deny', reason: 'no' } } }, false],
    [{ commands: { '*': 'deny' } }, false],
    [{ commands: { node: { decision: 'deny', reason: 'no' } } }, true],
  ] as const)('is offered where a program can run: %j', (profile, offered) => {
    const own = new Workspace(
      { '/': new RAMVFS() },
      { mode: MountMode.EXEC, machines: [new MontyRuntime()] },
    )
    if (profile !== null) own.createSession('agent', { profile: SessionProfile(profile) })
    const session = new Session(own, profile === null ? null : 'agent')
    expect(own.codeRuntimes()).toEqual(['monty'])
    expect(session.tools.names().includes('code_execute')).toBe(offered)
    expect(session.tools.codeTool() !== undefined).toBe(offered)
    expect(session.tools.codeTool('quickjs')).toBeUndefined()
  })

  it('is not offered where python3 cannot call functions', () => {
    const own = new Workspace(
      { '/': new RAMVFS() },
      { mode: MountMode.EXEC, machines: [new PyodideRuntime()] },
    )
    expect(own.codeRuntimes()).toEqual([])
    expect(own.tools.names()).not.toContain('code_execute')
  })

  it('binds codeMode to a workspace or one session', async () => {
    const own = new Workspace(
      { '/': new RAMVFS() },
      { mode: MountMode.EXEC, machines: [new MontyRuntime()] },
    )
    try {
      const code = codeMode(own)
      expect(code.name).toBe('code_execute')
      expect(code.inputSchema.required).toEqual(['code'])
      await code.execute({ code: "store('n', 42)" })
      const read = { code: "print(load('n'))" }
      expect(textOf(await codeMode(own, 'monty').execute(read))).toBe('42\n')
      const other = codeMode(await own.session('other'))
      expect(textOf(await other.execute(read))).toBe('None\n')
      expect(() => codeMode(own, 'quickjs')).toThrow(/code_execute is unavailable/)
    } finally {
      await own.close()
    }
  })

  it('describes and runs only the session commands for an SDK', async () => {
    const own = new Workspace(
      { '/': new RAMVFS() },
      { mode: MountMode.EXEC, machines: [new MontyRuntime()], codeMode: 'claude_code' },
    )
    try {
      own.registerCli(
        'orders',
        functionsCli(`
def quote(weight: int):
    """Price a shipment."""
    return {"price": weight * 5}

def cancel():
    """Cancel a shipment."""
    return "cancelled"
`),
      )
      const session = await own.session('agent', {
        profile: SessionProfile({ commands: { orders: { cancel: 'deny' } } }),
      })
      const code = session.tools.codeTool()
      if (code === undefined) throw new Error('missing code tool')
      expect(code.name).toBe('code_execute')
      expect(code.inputSchema.required).toEqual(['code'])
      expect(code.description).toContain('mcp__orders__quote')
      expect(code.description).not.toContain('mcp__orders__cancel')
      expect(code.description).toContain('await tool_search(')
      const searched = await code.execute({
        code: `
rows = (await tool_search(query="shipment"))["tools"]
print(len(rows), rows[0]["name"], rows[0]["inputSchema"]["required"])
print((await tool_search(query="cancel"))["tools"])
print((await tool_search(query="WEIGHT", limit=1))["tools"][0]["name"])
for args in [
    {"query": 1}, {"query": "", "limit": True},
    {"query": "", "limit": 21}, {"query": "", "extra": True},
]:
    try:
        await tool_search(args)
    except RuntimeError as error:
        print(str(error).split(":")[0])
`,
      })
      expect(textOf(searched)).toBe(`1 mcp__orders__quote ['weight']
[]
mcp__orders__quote
tool_search
tool_search
tool_search
tool_search
`)
      expect(code.description).not.toContain('JavaScript')
      expect((await code.execute({})).isError).toBe(true)
      expect((await code.execute({ code: 'print(2)', runtime: 'quickjs' })).isError).toBe(true)
      expect(
        (
          await code.execute({
            code: "store('price', (await mcp__orders__quote(weight=3))['price'])",
          })
        ).isError,
      ).not.toBe(true)
      const args = { code: "print(load('price'))" }
      expect(textOf(await session.tools.call('code_execute', args))).toBe('15\n')
      expect(textOf(await own.tools.call('code_execute', args))).toBe('None\n')
      await session.shell('python3() { echo replaced; }')
      expect((await code.execute({ code: 'print(2)' })).isError).toBe(true)
    } finally {
      await own.close()
    }
  }, 30_000)

  it('keeps code_wait available for a cell after its interpreter is shadowed', async () => {
    const own = new Workspace(
      { '/': new RAMVFS() },
      { mode: MountMode.EXEC, machines: [new MontyRuntime()] },
    )
    try {
      const session = await own.session('owner')
      const code = codeMode(session)
      const started = await code.execute({ code: "yield_control()\nprint('end')" })
      expect(started.cellId).toBeTruthy()
      await session.shell('python3() { echo replaced; }')
      const offered = await session.tools.offered()
      expect(offered).not.toContain('code_execute')
      expect(offered).toContain('code_wait')
      const done = await session.tools.call('code_wait', { cell_id: started.cellId })
      expect(textOf(done)).toBe('Script completed\nend\n')
      expect(await session.tools.offered()).not.toContain('code_wait')
    } finally {
      await own.close()
    }
  })

  it('runs a python program as the line an agent types', async () => {
    const own = new Workspace(
      { '/': new RAMVFS() },
      { mode: MountMode.EXEC, machines: [new MontyRuntime()] },
    )
    try {
      const code = "print('a b', 1 + 1)\nopen('/out.txt', 'w').write(\"x'y\")\n"
      const said = await own.tools.call('code_execute', { runtime: 'monty', code })
      expect([textOf(said), said.isError]).toEqual(['a b 2\n', undefined])
      expect(DEC.decode(await own.vfs.read('/out.txt'))).toBe("x'y")
      const failed = await own.tools.call('code_execute', { runtime: 'monty', code: '1 / 0' })
      expect(failed.isError).toBe(true)
      expect(textOf(failed)).toContain('ZeroDivisionError')
      const history = DEC.decode((await own.shell('history')).stdout)
      expect(history).toContain("python3 -c '1 / 0'")
    } finally {
      await own.close()
    }
  }, 30_000)

  it('keeps a program on its sandbox when a route policy moves the line', async () => {
    const own = new Workspace(
      { '/': new RAMVFS() },
      {
        mode: MountMode.EXEC,
        machines: { py: new MontyRuntime(), box: new Box('box', { captures: ['python3'] }) },
        policies: [new OnBox()],
      },
    )
    try {
      expect(own.codeMachine('monty')).toBe('py')
      expect(DEC.decode((await own.shell("python3 -c 'print(1)'")).stdout)).toBe('box\n')
      const said = await own.tools.codeExecute('monty', "store('k', 1)\nprint('py')")
      expect([textOf(said), said.isError]).toEqual(['py\n', undefined])
    } finally {
      await own.close()
    }
  }, 30_000)

  it('hands a stored value to a later program of the same session', async () => {
    const own = new Workspace(
      { '/': new RAMVFS() },
      { mode: MountMode.EXEC, machines: [new MontyRuntime()], maxEnv: 4096 },
    )
    own.createSession('other')
    const other = new Session(own, 'other')
    try {
      const kept = await own.tools.codeExecute('monty', "store('rows', [{'id': 1}, {'id': 2}])")
      expect([textOf(kept), kept.isError]).toEqual(['', undefined])
      const read = "print(load('rows'), load('none'))"
      expect(textOf(await own.tools.codeExecute('monty', read))).toBe(
        "[{'id': 1}, {'id': 2}] None\n",
      )
      expect(textOf(await other.tools.codeExecute('monty', read))).toBe('None None\n')
      for (const value of ['print', "{(1, 2): 'a'}"]) {
        const refused = await own.tools.codeExecute('monty', `store('f', ${value})`)
        expect(refused.isError).toBe(true)
        expect(textOf(refused)).toContain('Only plain serializable objects can be stored')
      }
      const big =
        "try:\n    store('big', 'x' * 5000)\n" +
        'except ValueError as error:\n    print(type(error).__name__, error)'
      expect(textOf(await own.tools.codeExecute('monty', big))).toBe(
        'ValueError store: the stored values would pass 4096 bytes\n',
      )
      await own.closeSession('other')
      expect(own.registry.stored.has('other')).toBe(false)
    } finally {
      await own.close()
    }
  }, 30_000)

  it("drops a closed session's values when its record fails to go", async () => {
    const own = new Workspace(
      { '/': new RAMVFS() },
      { mode: MountMode.EXEC, machines: [new MontyRuntime()] },
    )
    own.createSession('other')
    try {
      await new Session(own, 'other').tools.codeExecute('monty', "store('k', 1)")
      expect(own.registry.stored.has('other')).toBe(true)
      const manager = (
        own as unknown as { sessionManager: { sessionStore: { delete: () => Promise<void> } } }
      ).sessionManager
      vi.spyOn(manager.sessionStore, 'delete').mockRejectedValueOnce(
        new Error('the disk went away'),
      )
      await expect(own.closeSession('other')).rejects.toThrow('the disk went away')
      expect(own.registry.stored.has('other')).toBe(false)
    } finally {
      await own.close()
    }
  }, 30_000)

  it('names a runtime its workspace does not run', async () => {
    const own = new Workspace(
      { '/': new RAMVFS() },
      { mode: MountMode.EXEC, machines: [new MontyRuntime()] },
    )
    try {
      const said = await own.tools.call('code_execute', { runtime: 'quickjs', code: '1' })
      expect(said.isError).toBe(true)
      expect(textOf(said)).toBe(
        "code_execute: runtime 'quickjs' is not one of this workspace's: monty\n",
      )
    } finally {
      await own.close()
    }
  })
})

describe('a tool call on a staged mount', () => {
  it('lands as one unit', async () => {
    // The call is one unit: its files are held until every one is written,
    // then land in one request on a store that writes a batch.
    const ram = new RAMVFS()
    const staged = new Workspace({ '/d': [ram, MountMode.WRITE] }, { write: 'staged' })
    const requests: number[] = []
    const batchWrite = ram.batchWrite.bind(ram)
    ram.batchWrite = async (files) => {
      requests.push(files.length)
      await batchWrite(files)
    }
    try {
      const result = await staged.tools.batchWrite([
        ['/d/a.txt', 'a'],
        ['/d/b.txt', 'b'],
        ['/d/c.txt', 'c'],
      ])
      expect(result.isError).toBeUndefined()
      expect(requests).toEqual([3])
      await staged.tools.call('read', { path: '/d/a.txt' })
      const edited = await staged.tools.edit('/d/a.txt', 'a', 'z')
      expect(edited.isError).toBeUndefined()
      expect(new TextDecoder().decode(await staged.vfs.read('/d/a.txt'))).toBe('z')
    } finally {
      await staged.close()
    }
  })
})

/** One file of `size` bytes, made as it is pulled, in lines of `width`. */
class Long extends VFS {
  override readonly name = 'long'
  pulled = 0

  constructor(
    readonly size: number,
    readonly width = 16,
    readonly sized = true,
  ) {
    super()
  }

  override stat(path: PathSpec): Promise<FileStat> {
    return Promise.resolve(
      new FileStat({
        name: path.virtual.split('/').pop() ?? '',
        type: FileType.FILE,
        size: this.sized ? this.size : null,
      }),
    )
  }

  override read(): Promise<ByteSource> {
    return Promise.resolve(this.parts())
  }

  private async *parts(): AsyncIterable<Uint8Array> {
    for (let at = 0; at < this.size;) {
      const part = new Uint8Array(Math.min(65536, this.size - at)).fill(120)
      const first = this.width - 1 - (at % this.width)
      for (let i = first; i < part.byteLength; i += this.width) part[i] = 10
      at += part.byteLength
      this.pulled += part.byteLength
      yield await Promise.resolve(part)
    }
  }
}

describe.each([MountMode.READ, MountMode.WRITE])('a long file on a %s mount', (mode) => {
  const MIB = 1024 * 1024
  const line = 'x'.repeat(15)

  async function readOf(file: Long, offset?: number, limit?: number) {
    const own = new Workspace({ '/d': [file, mode] })
    try {
      return await own.tools.read('/d/f', offset, limit)
    } finally {
      await own.close()
    }
  }

  it.each([
    [READ_BYTES, true],
    [READ_BYTES + 1, true],
    [200 * MIB, true],
    [READ_BYTES, false],
    [READ_BYTES + 1, false],
    [200 * MIB, false],
  ])('shows the lines asked for: %i bytes, size known %s', async (size, sized) => {
    const file = new Long(size, 16, sized)
    const result = await readOf(file, 5000, 2)
    expect(textOf(result)).toBe(`  5001\t${line}\n  5002\t${line}\n`)
    const whole = mode === MountMode.WRITE && (!sized || size <= READ_BYTES)
    expect(file.pulled).toBeLessThanOrEqual(whole ? READ_BYTES + 65536 : 3 * 65536)
  })

  it.each([true, false])('names a line too long to show, size known %s', async (sized) => {
    const file = new Long(200 * MIB, 200 * MIB, sized)
    const result = await readOf(file)
    expect(result.isError).toBe(true)
    expect(textOf(result)).toBe(
      'Error: line 1 is over 8 MiB; read part of it in a command, as with cut -c',
    )
    expect(file.pulled).toBeLessThanOrEqual(READ_BYTES + 2 * 65536)
  })

  it('stays within the memory the workspace has', async () => {
    const own = new Workspace({ '/d': [new Long(MIB), mode] }, { maxMemory: '256KB' })
    try {
      const result = await own.tools.read('/d/f', 0, 1_000_000)
      expect(result.isError).toBe(true)
      expect(textOf(result)).toContain('memory exhausted')
    } finally {
      await own.close()
    }
  })

  it('reads a line of a long file with room for no more than the limit', async () => {
    const own = new Workspace(
      { '/d': [new Long(2 * READ_BYTES, 16, false), mode] },
      { maxMemory: READ_BYTES },
    )
    try {
      expect(textOf(await own.tools.read('/d/f', 0, 1))).toBe(`     1\t${line}\n`)
    } finally {
      await own.close()
    }
  })

  it('names a line whose newline is the byte past the limit', async () => {
    const result = await readOf(new Long(2 * (READ_BYTES + 1), READ_BYTES + 1), 1, 1)
    expect(textOf(result)).toContain('line 2 is over 8 MiB')
  })

  it('refuses more lines than it can hold', async () => {
    const file = new Long(200 * MIB)
    const result = await readOf(file, 0, 100_000_000)
    expect(result.isError).toBe(true)
    expect(textOf(result)).toBe('Error: the lines asked for are over 8 MiB; read fewer with limit')
    expect(file.pulled).toBeLessThanOrEqual(READ_BYTES + 2 * 65536)
  })
})

describe('a file grown too long to show whole', () => {
  it.each([
    ['tail\n'.repeat(READ_BYTES / 4), undefined],
    ['x'.repeat(READ_BYTES + 1), true],
  ])('edits it as it is after a read, and never writes over it', async (grown, refused) => {
    await ws.vfs.write('/a.txt', 'top\n')
    await ops.read('/a.txt')
    await ws.vfs.write('/a.txt', `mark${grown}`)
    expect((await ops.edit('/a.txt', 'mark', 'edit')).isError).toBe(true)
    expect((await ops.read('/a.txt', 0, 1)).isError).toBe(refused)
    const denied = await ops.write('/a.txt', 'gone')
    expect(textOf(denied)).toBe(
      "Error: file '/a.txt' was too long to read in full (over 8 MiB); overwrite it in a command",
    )
    expect((await ops.edit('/a.txt', 'mark', 'edit')).isError).toBeUndefined()
    expect((await ws.vfs.stat('/a.txt')).size).toBe(grown.length + 4)
    expect(textOf(await ops.write('/a.txt', 'gone'))).toBe(textOf(denied))
    await ws.vfs.write('/a.txt', 'short\n')
    await ops.read('/a.txt')
    expect((await ops.write('/a.txt', 'new')).isError).toBeUndefined()
  })

  it('shows the stored bytes the agent can edit', async () => {
    const ram = new RAMVFS()
    render(ram, '.tally', () => Promise.resolve(ENC.encode('view')))
    const own = new Workspace({ '/data': ram }, { mode: MountMode.WRITE })
    try {
      await own.vfs.write('/data/f.tally', 'stored\n'.repeat(READ_BYTES / 4))
      expect(textOf(await own.tools.read('/data/f.tally', 0, 1))).toBe('     1\tstored\n')
    } finally {
      await own.close()
    }
  })
})
