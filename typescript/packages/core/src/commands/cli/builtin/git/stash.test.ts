import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { RAMVFS } from '../../../../vfs/ram/ram.ts'
import { MountMode } from '../../../../types.ts'
import { Workspace } from '../../../../workspace/workspace/workspace.ts'
import { GIT } from './index.ts'

function workspace(): Workspace {
  const ws = new Workspace({ '/repo': new RAMVFS() }, { mode: MountMode.WRITE })
  ws.registerCli('git', GIT)
  return ws
}
async function load(ws: Workspace, root: string, relative = ''): Promise<void> {
  for (const entry of readdirSync(join(root, relative), { withFileTypes: true })) {
    const name = relative ? `${relative}/${entry.name}` : entry.name
    if (entry.isDirectory()) {
      await ws.dispatch('mkdir', `/repo/${name}`)
      await load(ws, root, name)
    } else await ws.dispatch('write', `/repo/${name}`, [readFileSync(join(root, name))])
  }
}
function native(root: string, args: string[]): string {
  return execFileSync(
    'git',
    ['-C', root, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args],
    { encoding: 'utf8' },
  )
}

describe.each([false, true])('reads native stashes (packed=%s)', (packed) => {
  let root: string
  let ws: Workspace

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'mirage-1330-'))
    ws = workspace()
    native(root, ['init', '-q', '-b', 'main'])
    writeFileSync(join(root, 'a.txt'), 'before\n')
    native(root, ['add', '.'])
    native(root, ['commit', '-qm', 'first'])
    writeFileSync(join(root, 'a.txt'), 'before\nafter\n')
    native(root, ['stash', 'push', '-m', 'saved'])
    native(root, ['checkout', '-qb', 'other'])
    native(root, ['checkout', '-q', 'main'])
    if (packed) native(root, ['gc', '--prune=now'])
    await load(ws, root)
  })

  afterAll(async () => {
    try {
      await ws.close()
    } finally {
      if (root) rmSync(root, { recursive: true, force: true })
    }
  })

  async function compare(args: string[]): Promise<void> {
    const result = await ws.shell('git -C /repo ' + args.join(' '))
    expect(result.stderrText).toBe('')
    expect(result.exitCode).toBe(0)
    expect(result.stdoutText).toBe(native(root, args))
  }

  for (const args of [
    ['stash', 'list'],
    ['stash', 'list', 'HEAD'],
    ['stash', 'list', '--', 'HEAD'],
    ['stash', 'list', 'main'],
    ['stash', 'list', 'refs/heads/main'],
    ['stash', 'list', 'HEAD', 'main'],
    ['stash', 'list', 'HEAD^0'],
    ['stash', 'list', 'HEAD@{0}'],
    ['stash', 'list', '@{0}'],
    ['stash', 'list', 'stash@{0}'],
    ['stash', 'list', '@'],
    ['stash', 'list', '@{-1}'],
    ['stash', 'list', '@{-1}@{0}'],
    ['stash', 'list', 'HEAD@{1}^0'],
    ['stash', 'list', 'HEAD^{tree}'],
    ['stash', 'list', 'HEAD:'],
    ['stash', 'list', 'HEAD:a.txt'],
    ['stash', 'show'],
    ['stash', 'show', '-p'],
    ['stash', 'show', '--name-only', 'stash@{0}'],
    ['stash', 'show', '--name-only', '0'],
    ['stash', 'show', '--name-only', '--', '0'],
    ['stash', 'show', '-U0'],
    ['stash', 'show', '-s'],
    ['stash', 'show', '--binary', '--no-renames'],
    ['stash', 'list', '--stat'],
    ['stash', 'list', '-p', '-1'],
    ['stash', 'list', '--cc', '--name-only'],
    ['stash', 'list', '--date=iso'],
    ['stash', 'list', '--format=%gd%x09%H%x09%gs%x09%gn'],
    ['stash', 'list', '--oneline', 'main'],
  ]) {
    it(args.join(' '), () => compare(args))
  }

  it('stash list with tree and blob IDs', async () => {
    const ids = native(root, ['rev-parse', 'HEAD^{tree}', 'HEAD:a.txt']).trim().split('\n')
    await compare(['stash', 'list', ...ids])
  })

  it.each([
    ['list --bogus', 128, 'fatal: unrecognized argument: --bogus\n'],
    ['list missing', 128, "fatal: bad revision 'missing'\n"],
    ['list HEAD missing', 128, "fatal: bad revision 'missing'\n"],
    ['list HEAD:missing', 128, "fatal: bad revision 'HEAD:missing'\n"],
    ['list HEAD:a.txt/', 128, "fatal: bad revision 'HEAD:a.txt/'\n"],
    ['list HEAD:/a.txt', 128, "fatal: bad revision 'HEAD:/a.txt'\n"],
    ['list HEAD:a.txt//', 128, "fatal: bad revision 'HEAD:a.txt//'\n"],
    ['list @{-3}', 128, "fatal: bad revision '@{-3}'\n"],
    ['show --bogus', 129, 'usage: git stash show '],
    ['show --bogus 0', 129, 'usage: git stash show '],
    ['show --bogus 1', 128, "fatal: log for 'refs/stash' only has 1 entries\n"],
    ['show 0 1', 128, "Too many revisions specified: '0' '1'\n"],
    ['show 0 -- a.txt', 128, "Too many revisions specified: '0' 'a.txt'\n"],
    ['show -- absent', 128, 'error: absent is not a valid reference\n'],
  ] as const)('rejects stash %s', async (command, code, diagnostic) => {
    const result = await ws.shell('git -C /repo stash ' + command)
    expect(result.exitCode).toBe(code)
    expect(result.stdoutText).toBe('')
    expect(result.stderrText.startsWith(diagnostic)).toBe(true)
  })
})

it('skips blank stash reflog rows as git does', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mirage-blank-'))
  const ws = workspace()
  try {
    native(root, ['init', '-q', '-b', 'main'])
    writeFileSync(join(root, 'a.txt'), 'before\n')
    native(root, ['add', '.'])
    native(root, ['commit', '-qm', 'first'])
    for (const change of ['first stash\n', 'second stash\n']) {
      writeFileSync(join(root, 'a.txt'), `before\n${change}`)
      native(root, ['stash', 'push', '-q'])
    }
    const log = join(root, '.git/logs/refs/stash')
    const rows = readFileSync(log, 'utf8').split('\n').filter(Boolean)
    writeFileSync(log, `${rows.join('\n\n')}\n\n`)
    await load(ws, root)
    for (const args of [
      ['stash', 'list'],
      ['stash', 'list', 'stash@{1}'],
      ['stash', 'show'],
      ['stash', 'show', 'stash@{1}'],
      ['stash', 'show', '1'],
      ['stash', 'show', 'stash@{2}'],
    ]) {
      const expected = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' })
      const result = await ws.shell('git -C /repo ' + args.join(' '))
      expect([
        result.exitCode,
        new TextDecoder().decode(result.stdout),
        new TextDecoder().decode(result.stderr),
      ]).toEqual([expected.status, expected.stdout, expected.stderr])
    }
  } finally {
    await ws.close()
    rmSync(root, { recursive: true, force: true })
  }
})
