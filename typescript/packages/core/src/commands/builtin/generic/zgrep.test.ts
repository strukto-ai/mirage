import { expect, it } from 'vitest'
import { closeQuietly, ensureStream } from '../../../io/stream.ts'
import { MountMode, PathSpec } from '../../../types.ts'
import { RAMVFS } from '../../../vfs/ram/ram.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import { zgrepGeneric } from './zgrep.ts'
import { gzip } from '../../../../tests/fixtures/gzip.ts'

const ENC = new TextEncoder()

it.each([
  [{ count: true }, '2\n'],
  [{ files_with_matches: true }, '/f.gz\n'],
  [{ only_matching: true }, 'hello\n'],
] as const)('settles status and closes the reader on early close: %j', async (flags, expected) => {
  let closed = false
  let reads = 0
  const compressed = await gzip(ENC.encode('hello\n'))
  async function* read(): AsyncGenerator<Uint8Array> {
    try {
      for (let i = 0; i < 2; i++) {
        reads += 1
        yield await Promise.resolve(compressed)
      }
    } finally {
      closed = true
    }
  }
  const result = await zgrepGeneric(
    [PathSpec.fromStrPath('/f.gz')],
    ['hello'],
    { flags, stdin: null, cwd: PathSpec.fromStrPath('/') },
    read,
  )
  if (result === null) throw new Error('zgrep returned no result')
  const [body, io] = result
  const output = ensureStream(body ?? new Uint8Array())[Symbol.asyncIterator]()
  try {
    expect((await output.next()).value).toEqual(ENC.encode(expected))
  } finally {
    await closeQuietly(output)
  }
  expect(io.exitCode).toBe(0)
  expect(await io.stderrStr()).toBe('')
  expect(closed).toBe(true)
  expect(reads).toBe('count' in flags ? 2 : 1)
})

it('keeps a trailer failure and its diagnostic on early close', async () => {
  const compressed = await gzip(ENC.encode('hello\n'))
  const damaged = compressed.map((byte, index) =>
    index === compressed.length - 8 ? byte ^ 1 : byte,
  )
  async function* read(): AsyncGenerator<Uint8Array> {
    yield await Promise.resolve(damaged)
  }
  const result = await zgrepGeneric(
    [PathSpec.fromStrPath('/f.gz')],
    ['hello'],
    { flags: { count: true }, stdin: null, cwd: PathSpec.fromStrPath('/') },
    read,
  )
  if (result === null) throw new Error('zgrep returned no result')
  const [body, io] = result
  const output = ensureStream(body ?? new Uint8Array())[Symbol.asyncIterator]()
  try {
    expect((await output.next()).value).toEqual(ENC.encode('1\n'))
  } finally {
    await closeQuietly(output)
  }
  expect(io.exitCode).toBe(2)
  expect(await io.stderrStr()).toContain('crc error')
})

// Outputs from gzip 1.13 and grep 3.11 (debian:stable-slim), each line in a
// fresh directory. Mirrors test_zgrep.py.
it.each([
  ["printf 'a\\nb\\n' > f; gzip f; zgrep b f.gz", 'b\n', '', 0],
  ["printf 'a\\nb\\n' > f; gzip f; zgrep -c '' f.gz", '2\n', '', 0],
  ["printf 'a\\nb\\n' > f; gzip -k f; zgrep -H b f.gz f", 'f.gz:b\nf:b\n', '', 0],
  ["printf 'a\\nb\\n' > f; gzip f; zgrep nope f.gz; echo rc=$?", 'rc=1\n', '', 0],
  [
    "printf 'ab\\n' > f; printf 'ok\\n(\\n[a\\n' > p; : > none; zgrep -E -e '[' -f p f; zgrep -c -f none f; echo rc=$?; zgrep -vc '' f; echo rc=$?; zgrep -c -m0 ab f; echo rc=$?; zgrep -P -e ab -e ab f",
    'rc=1\nrc=1\nrc=1\nab\n',
    'grep: Invalid regular expression\ngrep: p:2: Unmatched ( or \\(\ngrep: p:3: Unmatched [, [^, [:, [., or [=\n',
    0,
  ],
  ['zgrep a nope.gz; echo rc=$?', 'rc=2\n', 'gzip: nope.gz: No such file or directory\n', 0],
  [
    'echo x | gzip > a.gz; echo y > b; zgrep -H -h x a.gz b; zgrep -l -L x a.gz b; zgrep -L -q x a.gz b; echo $?',
    'x\na.gz\nb\n0\n',
    '',
    0,
  ],
  [
    'echo x | gzip > a.gz; echo y > b; zgrep -L nosuch a.gz b; echo $?; zgrep -P -G x a.gz b; echo $?',
    'a.gz\nb\n1\n2\n',
    'grep: conflicting matchers specified\ngrep: conflicting matchers specified\n',
    0,
  ],
])('answers %s as gzip does', async (line, stdout, stderr, status) => {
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
