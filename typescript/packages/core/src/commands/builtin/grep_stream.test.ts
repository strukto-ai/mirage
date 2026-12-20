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
import { CHUNK_SIZE } from '../../io/cooperative.ts'
import { CAPACITY } from '../../io/pipe.ts'
import { IOResult, materialize } from '../../io/types.ts'
import { MountMode } from '../../types.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import { Workspace } from '../../workspace/workspace/workspace.ts'
import { UsageError } from '../errors.ts'
import { specOf } from '../spec/builtins.ts'
import { FlagView } from '../spec/flag_view.ts'
import type { FlagValue } from '../spec/types.ts'
import { parseFlags } from './generic/grep.ts'
import { PROBE_BLOCK_BYTES, type GrepFlags } from './grep_binary.ts'
import { openGrep, streamConfig, streamInput } from './grep_stream.ts'

const ENC = new TextEncoder()
const DEC = new TextDecoder()

function flagsOf(raw: Record<string, FlagValue>): GrepFlags {
  return parseFlags(new FlagView(raw, specOf('grep')))
}

// Mirrors test_grep_stream.py.
describe('grep stream', () => {
  it('carries each pattern as its bytes', () => {
    const config = streamConfig(flagsOf({ fixed_strings: true }), 'é\nb', false)
    expect([config.syntax, config.patterns, config.separator]).toEqual([
      'fixed',
      ['\xc3\xa9', 'b'],
      null,
    ])
  })

  it('separates groups only with context', () => {
    expect(streamConfig(flagsOf({ after_context: '0' }), 'a', false).separator).toBe('--\n')
    expect(streamConfig(flagsOf({}), null, false).patterns).toEqual([])
  })

  // A pattern the stream refuses is a usage error in grep's words, exit 2.
  it('refuses a pattern as a usage error', async () => {
    const refused = openGrep(streamConfig(flagsOf({}), '\\(', false))
    await expect(refused).rejects.toBeInstanceOf(UsageError)
    await expect(refused).rejects.toThrow(/^grep: Unmatched \( or \\\($/)
  })

  // One open stream serves one input after another, whatever size the
  // backend's chunks are, each with its own count and status.
  it.each([1, 7, PROBE_BLOCK_BYTES * 2])(
    'serves input after input in %i-byte chunks',
    async (chunk) => {
      const [stream, warnings] = await openGrep(
        streamConfig(flagsOf({ count: true }), 'needle', false),
      )
      try {
        expect(warnings).toEqual(new Uint8Array())
        for (const [text, count, status] of [
          ['needle\nhay\n'.repeat(2000), 'f:2000\n', 0],
          ['hay\n', 'f:0\n', 1],
        ] as const) {
          const data = ENC.encode(text)
          async function* source(): AsyncIterable<Uint8Array> {
            await Promise.resolve()
            for (let offset = 0; offset < data.byteLength; offset += chunk) {
              yield data.subarray(offset, offset + chunk)
            }
          }
          const io = new IOResult({ exitCode: 1 })
          const out = await materialize(streamInput(source(), stream, 'f', true, io))
          expect([DEC.decode(out), io.exitCode]).toEqual([count, status])
        }
      } finally {
        stream.close()
      }
    },
  )

  // -m0 reads nothing, so a file it never selects in is listed by -L.
  it('reads nothing under -m0', async () => {
    const config = streamConfig(flagsOf({ max_count: '0', files_without_match: true }), 'a', false)
    const [stream] = await openGrep(config)
    try {
      const read: boolean[] = []
      async function* source(): AsyncIterable<Uint8Array> {
        await Promise.resolve()
        read.push(true)
        yield ENC.encode('a\n')
      }
      const io = new IOResult({ exitCode: 1 })
      const out = await materialize(streamInput(source(), stream, 'f', false, io))
      expect([DEC.decode(out), read, io.exitCode]).toEqual(['f\n', [], 1])
    } finally {
      stream.close()
    }
  })

  // A stray byte under UTF-8 hides the line, and the notice lands before a
  // read that fails after it.
  it('lands the notice before a failing read', async () => {
    const [stream] = await openGrep(streamConfig(flagsOf({}), 'a', true))
    try {
      async function* source(): AsyncIterable<Uint8Array> {
        await Promise.resolve()
        yield Uint8Array.of(0x61, 0xff, 0x0a)
        throw Object.assign(new Error('f'), { code: 'EACCES' })
      }
      const io = new IOResult({ exitCode: 1 })
      await expect(materialize(streamInput(source(), stream, 'f', false, io))).rejects.toThrow('f')
      expect([DEC.decode(io.stderr as Uint8Array), io.exitCode]).toEqual([
        'grep: f: binary file matches\n',
        0,
      ])
    } finally {
      stream.close()
    }
  })
})

// GNU grep 3.11: -m leaves standard input read from a file just past its last
// selected line, so the next command reads on from there; a pattern file -f
// cannot read is named, exit 2.
it.each([
  ['{ grep -m1 a; cat; } < /data/f', 'a\nb\na\nc\n', '', 0],
  ['grep -f /data/nope a /data/f', '', 'grep: /data/nope: No such file or directory\n', 2],
])('answers %s as GNU grep does', async (line, stdout, stderr, status) => {
  const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    await ws.shell("printf 'a\\nb\\na\\nc\\n' > /data/f")
    const io = await ws.shell(line)
    expect([DEC.decode(io.stdout), DEC.decode(io.stderr), io.exitCode]).toEqual([
      stdout,
      stderr,
      status,
    ])
  } finally {
    await ws.close()
  }
})

const ROWS = ['hit first\n', ...Array<string>(14).fill('miss\n'), 'hit last\n']
// A shell writer may fill the pipe past the chunk its reader accepted.
const PIPE_PULLS = 1 + CAPACITY / CHUNK_SIZE

class StreamedRAM extends RAMVFS {
  override readonly readsRanges = false
  pulled = 0
  closed = false
  eof = false

  override async *read(): AsyncGenerator<Uint8Array> {
    try {
      for (const row of ROWS) {
        this.pulled++
        yield await Promise.resolve(ENC.encode(row.padEnd(CHUNK_SIZE - 1, 'x') + '\n'))
      }
      this.eof = true
    } finally {
      this.closed = true
    }
  }
}

it.each([
  ['head -n 1 /data/log', 'hit first\n', 1],
  ['grep -m 1 hit /data/log', 'hit first\n', 1],
  ['cat /data/log | head -n 1', 'hit first\n', PIPE_PULLS],
  ['cat /data/log | grep -m 1 hit', 'hit first\n', PIPE_PULLS],
  ['cat /data/log | grep -q hit', '', PIPE_PULLS],
  ['cat /data/log | grep hit', 'hit first\nhit last\n', null],
] as const)('closes the backend when the reader stops in %s', async (line, stdout, bound) => {
  const files = new StreamedRAM()
  const ws = new Workspace({ '/data': files }, { mode: MountMode.WRITE })
  try {
    await ws.shell(`truncate -s ${String(ROWS.length * CHUNK_SIZE)} /data/log`)
    const io = await ws.shell(line)
    expect([DEC.decode(io.stdout), DEC.decode(io.stderr), io.exitCode]).toEqual([stdout, '', 0])
    expect(files.closed).toBe(true)
    if (bound === null) {
      expect(files.eof).toBe(true)
      expect(files.pulled).toBe(ROWS.length)
    } else {
      expect(files.eof).toBe(false)
      expect(files.pulled).toBeGreaterThan(0)
      expect(files.pulled).toBeLessThanOrEqual(bound)
    }
  } finally {
    await ws.close()
  }
})
