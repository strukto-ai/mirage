import { describe, expect, it, vi } from 'vitest'
import { IOResult, materialize } from '../../../io/types.ts'
import { RAMVFS } from '../../../vfs/ram/ram.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import { FileStat, FileType, MountMode, PathSpec } from '../../../types.ts'
import type { DispatchFn } from '../../../runtime/types.ts'
import { flagOccurrences } from '../../spec/flag_view.ts'
import { prepareProgram, programFileRefusal, readProgramFile } from './program.ts'

describe('program file routing', () => {
  it.each([
    ['grep', '-rn pattern', ['-rn', 'pattern']],
    ['sed', '-n p', ['-n', 'p']],
    ['awk', '-F : program', ['-F', ':', 'program']],
    ['jq', '-r .a', ['-r', '.a']],
  ])('leaves inline %s arguments to the mount spec', async (name, args, texts) => {
    const ws = new Workspace(
      { '/data': new RAMVFS() },
      {
        mode: MountMode.EXEC,
      },
    )
    try {
      const mount = ws.registry.mountFor('/data')
      vi.spyOn(mount, 'specFor').mockReturnValue(null)
      const execute = vi.spyOn(mount, 'runCommand').mockResolvedValue([null, new IOResult()])
      const result = await ws.shell(`${name} ${args} /data/input`)
      expect(result.exitCode).toBe(0)
      expect(execute).toHaveBeenCalledOnce()
      expect(execute.mock.calls[0]?.[2]).toEqual(texts)
      expect(execute.mock.calls[0]?.[3]).toEqual({})
    } finally {
      await ws.close()
    }
  })
})

function typed(raw: string): PathSpec {
  const virtual = raw.startsWith('/') ? raw : `/${raw}`
  return new PathSpec({ virtual, directory: '/', vfsPath: '', resolved: true, rawPath: raw })
}

const noDispatch = ((op: string, path: PathSpec) => {
  throw new Error(`stdin only, but ${op} ${path.virtual} was dispatched`)
}) as unknown as DispatchFn

const ENC = new TextEncoder()

describe('pattern files from stdin', () => {
  it('lowers a -f - to --regexp', async () => {
    const [texts, flags, rest, error] = await prepareProgram(
      'rg',
      ['/in'],
      { file: [typed('-')], regexp: ['c'] },
      ENC.encode('a\nb\n'),
      noDispatch,
    )
    expect(error).toBeNull()
    expect([texts, flags]).toEqual([['/in'], { file: [], regexp: ['a', 'b', 'c'] }])
    expect(await materialize(rest)).toEqual(new Uint8Array())
  })

  it('keeps where each pattern of grep is from', async () => {
    // Each line of an -e value is a pattern too, so it takes a place.
    const [, flags] = await prepareProgram(
      'grep',
      ['/in'],
      { file: [typed('-')], regexp: ['c\nd'] },
      ENC.encode('a\nb\n'),
      noDispatch,
    )
    expect(flags).toEqual({ file: ['-:1', '-:2', '', ''], regexp: ['a', 'b', 'c\nd'] })
  })
})

describe('grep exclude-from lists', () => {
  it('trims trailing ASCII whitespace from each glob', async () => {
    const [, flags, , error] = await prepareProgram(
      'grep',
      ['/in'],
      { exclude_from: [typed('-')] },
      ENC.encode('*.log \t\v\f\r\n \t\n\tkeep\u00a0\n'),
      noDispatch,
    )
    expect(error).toBeNull()
    expect(flags.exclude_from).toEqual(['*.log', '\tkeep\u00a0'])
  })

  it('spreads each list where it was typed', async () => {
    const bag = { exclude_from: [typed('-'), typed('-')], include: ['a'], devices: 'read' }
    flagOccurrences(bag).push(
      ['devices', 'skip'],
      ['exclude_from', '-'],
      ['include', 'a'],
      ['exclude_from', '-'],
      ['devices', 'read'],
    )
    const [, flags, rest, error] = await prepareProgram(
      'grep',
      ['foo'],
      bag,
      ENC.encode('a\n\nb\n'),
      noDispatch,
    )
    expect(error).toBeNull()
    expect(await materialize(rest)).toEqual(new Uint8Array())
    expect(flags.exclude_from).toEqual(['a', 'b'])
    expect(flagOccurrences(flags)).toEqual([
      ['devices', 'skip'],
      ['exclude_from', 'a'],
      ['exclude_from', 'b'],
      ['include', 'a'],
      ['devices', 'read'],
    ])
    expect(flagOccurrences(bag)[1]).toEqual(['exclude_from', '-'])
  })

  it('reads a long run of tabs in linear time', async () => {
    const [, flags] = await prepareProgram(
      'grep',
      ['/in'],
      { exclude_from: [typed('-')] },
      ENC.encode(`${'\t'.repeat(200_000)}x`),
      noDispatch,
    )
    expect((flags.exclude_from as string[])[0]?.length).toBe(200_001)
  })
})

describe('a program file the command cannot read', () => {
  it.each([
    ['sed', true],
    ['grep', false],
  ])('reads a directory as %s reads it', async (name, empty) => {
    // sed 4.9 reads a directory as an empty script; everyone else fails its
    // read, which the stat tells from a keyed store's plain miss.
    const dispatch: DispatchFn = (op, path) => {
      if (op !== 'stat') throw new Error(`${op} ${path.virtual} was dispatched`)
      return Promise.resolve([
        new FileStat({ name: 'dir', type: FileType.DIRECTORY }),
        new IOResult(),
      ])
    }
    const read = readProgramFile(name, typed('dir'), dispatch)
    if (empty) expect((await read).byteLength).toBe(0)
    else await expect(read).rejects.toMatchObject({ code: 'EISDIR' })
  })
})

describe('programFileRefusal', () => {
  // Mirrors test_program.py.
  it('names an error that has no POSIX phrase', () => {
    const path = new PathSpec({
      virtual: '/p.sed',
      directory: '/',
      vfsPath: '',
      resolved: true,
      rawPath: 'p.sed',
    })
    expect(programFileRefusal('sed', path, new Error('backend exploded'))).toEqual([
      "sed: couldn't open file p.sed: backend exploded\n",
      4,
    ])
  })
})

// Outputs from grep 3.11, ripgrep 14.1.1, gzip 1.13, awk and sed 4.9
// (debian:stable-slim), each line in a fresh directory. Mirrors
// test_program.py.
it.each([
  ["printf 'a\\n' > f; mkdir d; grep -f d f; echo rc=$?", 'rc=2\n', 'grep: d: Is a directory\n', 0],
  [
    "printf 'a\\n' > f; grep -f '' f; echo rc=$?; rg -f '' f; echo rc=$?; sed -f '' f; echo rc=$?",
    'rc=2\nrc=2\nrc=4\n',
    "grep: : No such file or directory\nrg: : No such file or directory (os error 2)\nsed: couldn't open file : No such file or directory\n",
    0,
  ],
  [
    "printf 'a\\n' > f; grep -f nope f; echo rc=$?",
    'rc=2\n',
    'grep: nope: No such file or directory\n',
    0,
  ],
  ["printf 'a\\n' > f; printf 'a\\n' > p; grep -f p f", 'a\n', '', 0],
  ["printf 'a\\n' > f; printf '' > p; grep -f p f; echo rc=$?", 'rc=1\n', '', 0],
  ["printf 'a\\n' > f; printf 'a\\n' | grep -f - f", 'a\n', '', 0],
  ["printf 'a\\n' > f; printf 'a\\n' | grep -f - -; echo rc=$?", 'rc=1\n', '', 0],
  [
    "printf 'a\\nb\\n' > f; printf 'a\\n' > p; printf 'b\\n' > q; grep -f p -f q f",
    'a\nb\n',
    '',
    0,
  ],
  ["printf 'a\\nb\\n' > f; printf 'a\\n' > p; grep -f p -e b f", 'a\nb\n', '', 0],
  [
    "printf 'a\\n' > f; mkdir d; rg -f d f; echo rc=$?",
    'rc=2\n',
    'rg: d:Is a directory (os error 21)\n',
    0,
  ],
  [
    "printf 'a\\n' > f; rg -f nope f; echo rc=$?",
    'rc=2\n',
    'rg: nope: No such file or directory (os error 2)\n',
    0,
  ],
  ["printf 'a\\n' > f; printf 'a\\n' > p; rg -f p f", 'a\n', '', 0],
  ["printf 'a\\n' > f; printf 'a\\n' | rg -f - f", 'a\n', '', 0],
  [
    "printf 'a\\n' > f; printf 'a\\n' | rg -f - -; echo rc=$?",
    'rc=2\n',
    'rg: error: attempted to read patterns from stdin while also searching stdin\n',
    0,
  ],
  [
    "printf 'a\\n' > f; gzip f; zgrep -f nope f.gz; echo rc=$?",
    'rc=2\n',
    'cat: nope: No such file or directory\n',
    0,
  ],
  ["printf 'a\\n' > f; gzip f; printf 'a\\n' > p; zgrep -f p f.gz", 'a\n', '', 0],
  [
    "printf 'a\\n' > f; awk -f nope f; echo rc=$?",
    'rc=2\n',
    'awk: cannot open "nope" (No such file or directory)\n',
    0,
  ],
  [
    "printf 'a\\n' > f; mkdir d; awk -f d f; echo rc=$?",
    'rc=2\n',
    'awk: read error (Is a directory)\n',
    0,
  ],
  ["printf 'a\\n' > f; printf '{print \"x\" $0}\\n' > p; awk -f p f", 'xa\n', '', 0],
  ["printf 'a\\n' > f; printf '{print \"x\" $0}\\n' | awk -f - f", 'xa\n', '', 0],
  ["printf 'a\\n' > f; printf 's/a/b/\\n' | sed -f - f", 'b\n', '', 0],
  ["printf 'a\\n' > f; printf 's/a/b/\\n' | sed -f - -; echo rc=$?", 'rc=0\n', '', 0],
  [
    'printf a > f; realpath; echo rc=$?',
    'rc=1\n',
    "realpath: missing operand\nTry 'realpath --help' for more information.\n",
    0,
  ],
])('answers %s as the reference tools do', async (line, stdout, stderr, status) => {
  const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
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
