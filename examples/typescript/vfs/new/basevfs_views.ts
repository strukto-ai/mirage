import {
  BackendClient,
  VFS,
  CLI,
  CLIHandler,
  CommandSpec,
  ContentType,
  type Context,
  eisdir,
  enoent,
  enotdir,
  FileStat,
  FileType,
  IOResult,
  MountMode,
  Argument,
  PathSpec,
  RuntimeFiles,
  Workspace,
} from '@struktoai/mirage-node'
import { strict as assert } from 'node:assert'

const ENC = new TextEncoder()

class NotesClient extends BackendClient {
  readonly pages: ReadonlyMap<string, string>
  readCalls = 0
  searchCalls = 0

  constructor(pages: Record<string, string>) {
    super()
    this.pages = new Map(Object.entries(pages))
  }
}

function pageBytes(client: NotesClient, path: PathSpec): Uint8Array {
  const key = path.vfsPath.replace(/^\/+|\/+$/g, '')
  if (key === '') throw eisdir(path)
  if (key.includes('/') && client.pages.has(key.split('/')[0])) {
    throw enotdir(path)
  }
  const page = client.pages.get(key)
  if (page === undefined) throw enoent(path)
  return ENC.encode(page)
}

/** A flat, read-only collection of UTF-8 pages. */
class NotesVFS extends VFS<NotesClient> {
  constructor(pages: Record<string, string>) {
    super({
      name: 'notes',
      client: new NotesClient(pages),
      vfsMd: 'Read-only notes rendered as UTF-8 text files.',
      sizesAlwaysKnown: true,
    })
  }

  override async readdir(path: PathSpec): Promise<FileStat[]> {
    if (path.vfsPath.replace(/^\/+|\/+$/g, '') !== '') {
      pageBytes(this.client, path)
      throw enotdir(path)
    }
    return [...this.client.pages.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(
        ([name, page]) =>
          new FileStat({
            name,
            type: FileType.FILE,
            content: ContentType.TEXT,
            size: ENC.encode(page).length,
          }),
      )
  }

  override async read(path: PathSpec): Promise<Uint8Array> {
    this.client.readCalls += 1
    return pageBytes(this.client, path)
  }

  override async stat(path: PathSpec): Promise<FileStat> {
    const name = path.virtual.replace(/\/+$/, '').split('/').pop() || '/'
    if (path.vfsPath.replace(/^\/+|\/+$/g, '') === '') {
      return new FileStat({ name, type: FileType.DIRECTORY, size: null })
    }
    return new FileStat({
      name,
      type: FileType.FILE,
      content: ContentType.TEXT,
      size: pageBytes(this.client, path).length,
    })
  }

  /**
   * The lines of one page holding `text`, so grep and rg skip the read. Declines
   * under -i, or for a page holding a NUL byte, which grep reports as binary.
   */
  override async linesContaining(
    path: PathSpec,
    text: string,
    opts: { ignoreCase: boolean },
  ): Promise<Uint8Array | null> {
    this.client.searchCalls += 1
    const page = new TextDecoder().decode(pageBytes(this.client, path))
    if (opts.ignoreCase || page.includes('\0')) return null
    const lines = page.split(/(?<=\n)/).filter((line) => line.includes(text))
    return ENC.encode(lines.join(''))
  }
}

async function noteInfo(
  _client: unknown,
  paths: PathSpec[],
  _texts: string[],
  ctx: Context,
): Promise<[Uint8Array, IOResult]> {
  const { vfs, session } = ctx
  if (vfs === undefined || session === undefined) {
    throw new Error('note-info needs workspace entry points')
  }
  const path = paths[0]
  const data = await vfs.read(path)
  let target = '/'
  const rest = path.virtual.split('/')
  for (let name = rest.shift(); name !== undefined; name = rest.shift()) {
    const step = PathSpec.fromStrPath(name, undefined, target).virtual
    if ((await vfs.stat(step, undefined, { nofollow: true })).type !== FileType.SYMLINK) {
      target = step
      continue
    }
    const link = await vfs.readlink(step)
    rest.unshift(...link.split('/'))
    if (link.startsWith('/')) target = '/'
  }
  const mount = vfs.mountOf(target)
  const reader = session.get('READER') || 'anonymous'
  const header = ENC.encode(`mount=${mount} reader=${reader} bytes=${data.length}\n`)
  const output = new Uint8Array(header.length + data.length)
  output.set(header)
  output.set(data, header.length)
  return [output, new IOResult()]
}

async function show(ws: Workspace, line: string): Promise<void> {
  const result = await ws.shell(line)
  if (result.exitCode !== 0) throw new Error(`${line}: ${result.stderrText}`)
  process.stdout.write(`$ ${line}\n${result.stdoutText}`)
}

async function showSearch(ws: Workspace, notes: NotesVFS): Promise<void> {
  for (const command of ['grep', 'rg']) {
    for (const [flags, pattern, calls] of [
      ['-F', 'VFS', [1, 0]],
      ['-nF', 'VFS', [1, 1]],
      ['-e', 'Base.*adapter', [1, 0]],
      ['-iF', 'ADAPTER', [1, 1]],
    ] as const) {
      const before = [notes.client.searchCalls, notes.client.readCalls]
      await show(ws, `${command} ${flags} '${pattern}' /notes/todo.txt`)
      assert.deepEqual(
        [notes.client.searchCalls - before[0], notes.client.readCalls - before[1]],
        calls,
      )
    }
    const readsBefore = notes.client.readCalls
    const missing = await ws.shell(`${command} -F absent /notes/todo.txt`)
    assert.deepEqual([missing.exitCode, missing.stdoutText, missing.stderrText], [1, '', ''])
    assert.equal(notes.client.readCalls, readsBefore)
  }
  console.log('Native search and scan fallbacks verified for grep and rg.')
}

async function main(): Promise<void> {
  const notes = new NotesVFS({
    'welcome.txt': 'Hello, café.\n',
    'todo.txt': 'Review the VFS adapter.\n',
  })
  const ws = new Workspace(
    {
      '/notes': notes,
      '/notes/status': new NotesVFS({ 'health.txt': 'ok\n' }),
    },
    { mode: MountMode.WRITE },
  )
  try {
    ws.registerCli(
      'note-info',
      new CLI({
        spec: new CommandSpec({
          name: 'note-info',
          arguments: [new Argument('path', { type: 'path' })],
        }),
        handlers: { '': new CLIHandler({ fn: noteInfo }) },
      }),
    )
    for (const line of [
      'ln -s /notes/welcome.txt /latest',
      'ls -1 /notes',
      'cat /latest',
      'grep VFS /notes/todo.txt',
      'export READER=demo; note-info /latest',
      'note-info /notes/status/health.txt',
      'ln -s /notes /n; ln -s /n/status /alias',
      'note-info /alias/health.txt',
    ]) {
      await show(ws, line)
    }
    await showSearch(ws, notes)

    const expected = ENC.encode('Hello, café.\n')
    assert.deepEqual(await ws.vfs.read('/latest'), expected)
    assert.equal((await ws.vfs.stat('/latest')).size, expected.length)
    const reader = await ws.session('reader', {
      mounts: { '/notes': MountMode.READ },
    })
    assert.deepEqual(await reader.vfs.read('/latest'), expected)

    const runtime = new RuntimeFiles((op, path) => ws.dispatch(op, path))
    assert.deepEqual(await runtime.read('/latest'), expected)
    assert.equal((await runtime.stat('/latest')).isDir, false)
    const refused = await ws.shell('echo changed > /notes/welcome.txt')
    assert.notEqual(refused.exitCode, 0)
    assert.deepEqual(await ws.vfs.read('/latest'), expected)
    console.log('Filesystem, session and runtime views agree; writes are refused.')
  } finally {
    await ws.close()
  }
}

await main()
