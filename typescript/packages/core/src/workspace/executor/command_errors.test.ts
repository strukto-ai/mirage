import { expect, it } from 'vitest'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import { command } from '../../commands/registry.ts'
import { SPECS } from '../../commands/spec/index.ts'
import { CommandTimeoutError } from '../../errors/types.ts'
import { IOResult, materialize } from '../../io/types.ts'
import { type FileStat, PathSpec } from '../../types.ts'
import { eacces } from '../../errors/fs.ts'
import { MountEntry } from '../mount/mount.ts'
import { Workspace } from '../workspace/workspace.ts'

const DEC = new TextDecoder()
const ENC = new TextEncoder()

function failingCommand(name: string, error: Error, lazy = true) {
  async function* stream() {
    yield await Promise.resolve(ENC.encode('/bad/visible\n'))
    throw error
  }
  const spec = SPECS[name]
  if (spec === undefined) throw new Error(`Missing spec: ${name}`)
  return command({
    name,
    vfs: 'ram',
    spec,
    fn: () => {
      if (!lazy) throw error
      return [stream(), new IOResult()]
    },
  })
}

it.each([
  ['; echo after=$?', 'before\n/bad/visible\nafter=1\n'],
  [' | head -10; echo after=$?', 'before\n/bad/visible\nafter=0\n'],
  [' >/out/file; echo after=$?; cat /out/file', 'before\nafter=1\n/bad/visible\n'],
])('keeps lazy failures on the producer: %s', async (tail, expected) => {
  for (const error of [eacces('/bad/closed'), new Error('remote failure')]) {
    const bad = new RAMVFS()
    const ws = new Workspace({ '/bad': bad, '/out': new RAMVFS() }, { mode: 'exec' })
    for (const cmd of failingCommand('cat', error)) ws.registry.mountFor('/bad/f').register(cmd)
    try {
      await ws.shell('echo data >/bad/f')
      const result = await ws.shell('echo before; cat /bad/f 2>/dev/null' + tail)
      expect(DEC.decode(result.stdout)).toBe(expected)
      expect(DEC.decode(result.stderr)).toBe('')
      expect(result.exitCode).toBe(0)
      const failed = await ws.shell('cat /bad/f')
      expect(DEC.decode(failed.stdout)).toBe('/bad/visible\n')
      expect(DEC.decode(failed.stderr)).toMatch(/^cat: /)
      expect(failed.exitCode).toBe(1)
    } finally {
      await ws.close()
    }
  }
})

class FailingListing extends RAMVFS {
  override readdir(): Promise<FileStat[]> {
    return Promise.reject(new Error('remote failure'))
  }

  override readTree(): Promise<Map<string, FileStat> | null> {
    return Promise.reject(new Error('remote failure'))
  }
}

it.each(['find', 'du', 'ls -R'])('keeps nested %s failure inside the line', async (name) => {
  // find and du hand each mount's part to that mount's own command; ls -R
  // lists the nested mount through the dispatcher.
  const listing = name === 'ls -R'
  const ws = new Workspace(
    { '/bad': listing ? new FailingListing() : new RAMVFS(), '/good': new RAMVFS() },
    { mode: 'exec' },
  )
  if (!listing) {
    for (const cmd of failingCommand(name, new Error('remote failure'), false))
      ws.registry.mountFor('/bad/f').register(cmd)
  }
  try {
    await ws.shell('echo data >/good/file')
    const result = await ws.shell(`echo before; ${name} / >/dev/null 2>&1; echo after=$?`)
    expect(DEC.decode(result.stdout)).toBe('before\nafter=1\n')
    expect(DEC.decode(result.stderr)).toBe('')
    const failed = await ws.shell(`${name} /`)
    const said = listing ? "ls: cannot open directory '/bad'" : name
    expect(DEC.decode(failed.stderr)).toBe(`${said}: remote failure\n`)
    expect(failed.exitCode).toBe(1)
    // The mount fails alone; the other mounts answer.
    expect(DEC.decode(failed.stdout)).toContain('/good')
  } finally {
    await ws.close()
  }
})

// A command's own timeout ends a job as it ends a line: 124 and its message.
it("ends a job at its command's own timeout", async () => {
  const ws = new Workspace({ '/bad': new RAMVFS() }, { mode: 'exec' })
  for (const cmd of failingCommand('cat', new CommandTimeoutError('cat', 1), false))
    ws.registry.mountFor('/bad/f').register(cmd)
  try {
    await ws.shell('echo data >/bad/f')
    const result = await ws.shell('cat /bad/f & wait %1; echo status=$?')
    expect(DEC.decode(result.stdout)).toBe('status=124\n')
    expect(DEC.decode(result.stderr)).toBe('cat: timed out after 1s\n')
  } finally {
    await ws.close()
  }
})

it('does not convert a lazy timeout into a normal failure', async () => {
  const vfs = new RAMVFS()
  const mount = new MountEntry({ prefix: '/bad/', vfs })
  for (const cmd of failingCommand('cat', new CommandTimeoutError('cat', 1))) mount.register(cmd)
  const [out] = await mount.runCommand('cat', [PathSpec.fromStrPath('/bad/f')], [], {})
  await expect(materialize(out)).rejects.toBeInstanceOf(CommandTimeoutError)
})
