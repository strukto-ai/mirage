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
import { eacces, fsError } from '../../../../errors/fs.ts'
import { captureLogs } from '../../../../test-utils.ts'
import { PolicyDenied } from '../../../../policy/errors.ts'
import type { DispatchFn } from '../../../../runtime/types.ts'
import { FileStat, FileType, MountMode, PathSpec } from '../../../../types.ts'
import { RAMVFS } from '../../../../vfs/ram/ram.ts'
import type { Namespace } from '../../../mount/namespace/namespace.ts'
import type { SessionState } from '../../../session/session.ts'
import { Workspace } from '../../../workspace/workspace.ts'
import { CondError } from './errors.ts'
import { evalFlat } from './flat.ts'
import { type CondContext } from './types.ts'

// Mirrors python/tests/workspace/executor/builtins/condition/test_flat.py.

function ctx(): CondContext {
  return {
    dispatch: (() => Promise.reject(new Error('no dispatch'))) as unknown as DispatchFn,
    namespace: {} as Namespace,
    session: { cwd: '/data' } as unknown as SessionState,
    name: 'test',
  }
}

/** A context whose every stat fails as `fail` builds it. */
function failingStat(fail: (path: PathSpec) => Error): CondContext {
  const same = (path: string): string => path
  return {
    dispatch: ((op: string, path: PathSpec) =>
      op === 'stat'
        ? Promise.reject(fail(path))
        : Promise.reject(new Error(`unexpected ${op}`))) as unknown as DispatchFn,
    namespace: {
      sessionLinks: () => ({ follow: same, followParent: same }),
    } as unknown as Namespace,
    session: { cwd: '/data' } as unknown as SessionState,
    name: 'test',
  }
}

/** `n` terms joined by `-a`, every one `x` but the last. */
function chain(n: number, last: string): string[] {
  return ['x', ...Array.from({ length: n - 2 }, () => ['-a', 'x']).flat(), '-a', last]
}

describe('evalFlat', () => {
  it('reads a long chain in a loop', async () => {
    // test reads -a and -o chains in a loop, so a chain's length costs no
    // stack: 3000 terms read and evaluate as 3 do.
    expect(await evalFlat(ctx(), chain(3000, 'x'))).toBe(true)
    expect(
      await evalFlat(ctx(), ['x', ...Array.from({ length: 2999 }, () => ['-o', '']).flat()]),
    ).toBe(true)
    expect(await evalFlat(ctx(), chain(3000, ''))).toBe(false)
  })

  // Mirrors python's test_string_operators_read_a_path_word_as_typed. bash
  // compares the words, not the files: `[ ./a.txt = a.txt ]` is false though
  // both name /data/a.txt, and a glob's match compares by the name it
  // expanded to. Only a file operator reads the path.
  it('reads a path word as typed under a string operator', async () => {
    const typed = PathSpec.fromStrPath('./a.txt', undefined, '/data')
    expect(typed.virtual).toBe('/data/a.txt')
    expect(await evalFlat(ctx(), [typed, '=', './a.txt'])).toBe(true)
    expect(await evalFlat(ctx(), [typed, '=', '/data/a.txt'])).toBe(false)
    expect(await evalFlat(ctx(), [typed, '!=', 'a.txt'])).toBe(true)
    expect(await evalFlat(ctx(), ['./b.txt', '>', typed])).toBe(true)
    expect(await evalFlat(ctx(), ['-n', typed])).toBe(true)
    expect(await evalFlat(ctx(), [typed])).toBe(true)
  })

  // Mirrors python's test_string_operators_match_bash. Pinned against GNU
  // bash 5.2: a string operator compares the words, so two spellings of one
  // file differ, a glob's match compares by the name it expanded to and an
  // unmatched glob by the word as typed; -ef still reads the files, and two
  // matches are too many arguments.
  it.each([
    ['[ /w/d/a.txt = ./d/a.txt ]', 1],
    ['[ d/a.txt = ./d/a.txt ]', 1],
    ['[ d/a.txt != ./d/a.txt ]', 0],
    ['[ d/a.txt = d/a.txt ]', 0],
    ['[ d/a.tx? = d/a.txt ]', 0],
    ['[ d/a.txt = d/a.tx? ]', 0],
    ["[ '*.nope' = *.nope ]", 0],
    ["[ 'd/*.nope' = d/*.nope ]", 0],
    ['test d/a.txt = d/a.txt -a /w/d/a.txt != d/a.txt', 0],
    ['[ d/b.txt \\> d/a.txt ]', 0],
    ['[ ./d/a.txt \\< d/a.txt ]', 0],
    ['[ -z d/*.nope ]', 1],
    ['[ d/a.txt -ef ./d/a.txt ]', 0],
    ['[ d/*.txt = d/a.txt ]', 2],
  ] as const)('compares strings as bash does: %s', async (line, expected) => {
    const ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      await ws.shell('mkdir -p /w/d; printf a > /w/d/a.txt; printf bb > /w/d/b.txt; cd /w')
      expect((await ws.shell(line)).exitCode).toBe(expected)
    } finally {
      await ws.close()
    }
  })

  // Mirrors python's test_integer_operands_match_bash. Pinned against GNU
  // bash 5.2 beside a file named `1_0`: an integer is decimal digits with a
  // sign perhaps, any whitespace ahead of it and only spaces or tabs after,
  // within 64 bits. A glob's match is read by the same rule, so the name
  // `1_0` is no integer. Leading zeros are free, so 5000 digits that come to
  // 10 are an integer and 5000 nines are not.
  it.each([
    ["[ ' 10 ' -eq 10 ]", 0, ''],
    ["[ $'\\n10\\t' -eq 10 ]", 0, ''],
    ['[ +010 -eq 10 ]', 0, ''],
    ['[ -9223372036854775808 -lt 9223372036854775807 ]', 0, ''],
    ['[ 1_0 -eq 10 ]', 2, 'bash: line 1: [: 1_0: integer expression expected\n'],
    ["[ $'10\\n' -eq 10 ]", 2, 'bash: line 1: [: 10\n: integer expression expected\n'],
    ['[ 0x10 -eq 16 ]', 2, 'bash: line 1: [: 0x10: integer expression expected\n'],
    [
      '[ 9223372036854775808 -eq 0 ]',
      2,
      'bash: line 1: [: 9223372036854775808: integer expression expected\n',
    ],
    ['[ [0-9]* -eq 10 ]', 2, 'bash: line 1: [: 1_0: integer expression expected\n'],
    ['test 10 -ge [0-9]_0', 2, 'bash: line 1: test: 1_0: integer expression expected\n'],
    ['z=$(printf \'%05000d\' 10); [ "-$z" -eq -10 ]', 0, ''],
    ['z=$(printf \'%05000d\' 0); [ "${z}x" -eq 0 ] 2>/dev/null', 2, ''],
    ['n=$(printf \'9%.0s\' $(seq 5000)); [ "$n" -eq 0 ] 2>/dev/null', 2, ''],
  ] as const)('reads integers as bash does: %s', async (line, code, err) => {
    const ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      await ws.shell('mkdir -p /w; cd /w; printf x > 1_0')
      const io = await ws.shell(line)
      expect([io.exitCode, io.stderrText]).toEqual([code, err])
    } finally {
      await ws.close()
    }
  })

  // Mirrors python's test_a_refused_stat_reads_as_absent.
  it.each([
    [['-e', '/data/b'], false],
    [['-f', '/data/b'], false],
    [['-r', '/data/b'], false],
    [['-s', '/data/b'], false],
    [['!', '-e', '/data/b'], true],
    [['/data/a', '-nt', '/data/b'], false],
  ] as const)('reads a refused stat as absent: %j', async (expr, expected) => {
    expect(await evalFlat(failingStat(eacces), [...expr])).toBe(expected)
  })

  // Mirrors python's test_s_unknown_size_reads_one_chunk_and_closes_the_read.
  it('answers -s on a size-unknown file from one chunk and closes the read', async () => {
    const pulled: string[] = []
    let closed = false
    async function* body(): AsyncGenerator<Uint8Array> {
      await Promise.resolve()
      try {
        for (const part of ['x'.repeat(10), 'y'.repeat(10)]) {
          pulled.push(part)
          yield new TextEncoder().encode(part)
        }
      } finally {
        closed = true
      }
    }
    const unsized: CondContext = {
      dispatch: ((op: string) =>
        op === 'stat'
          ? Promise.resolve([new FileStat({ name: 'zt.txt', type: FileType.FILE }), null])
          : op === 'read'
            ? Promise.resolve([body(), null])
            : Promise.reject(new Error(`unexpected ${op}`))) as unknown as DispatchFn,
      namespace: { sessionLinks: () => ({ follow: (v: string) => v }) } as unknown as Namespace,
      session: { cwd: '/data' } as unknown as SessionState,
      name: 'test',
    }
    expect(await evalFlat(unsized, ['-s', '/data/zt.txt'])).toBe(true)
    expect(pulled).toEqual(['x'.repeat(10)])
    expect(closed).toBe(true)
  })

  // Mirrors python's test_a_refused_stat_is_told_at_debug.
  it.each([
    ['-e', 'no stat for'],
    ['-h', 'no link at'],
  ])('tells a refused stat at debug: %s', async (op, told) => {
    const logs = captureLogs()
    try {
      const busy = failingStat((path) => fsError(path, 'EBUSY'))
      expect(await evalFlat(busy, [op, '/data/b'])).toBe(false)
    } finally {
      logs.restore()
    }
    expect(logs.records).toHaveLength(1)
    expect(logs.records[0]?.level).toBe('debug')
    expect(logs.records[0]?.message).toContain(`file test: ${told} /data/b: `)
  })

  // Mirrors python's test_a_stat_refused_eperm_reads_as_absent.
  it('reads a stat refused EPERM as absent', async () => {
    expect(
      await evalFlat(
        failingStat((path) => fsError(path, 'EPERM')),
        ['-e', '/data/b'],
      ),
    ).toBe(false)
  })

  // Mirrors python's test_a_policy_refusal_stays_loud. A store's refusal reads
  // as false; a policy's keeps its own line.
  it('keeps a policy refusal loud', async () => {
    await expect(
      evalFlat(
        failingStat((path) => new PolicyDenied('Permission denied', path.virtual)),
        ['-e', '/data/b'],
      ),
    ).rejects.toBeInstanceOf(PolicyDenied)
  })

  // Mirrors python's test_a_failing_stat_other_than_a_refusal_still_raises.
  it('still raises a failing stat other than a refusal', async () => {
    await expect(
      evalFlat(
        failingStat((path) => fsError(path, 'EIO')),
        ['-e', '/data/b'],
      ),
    ).rejects.toMatchObject({
      code: 'EIO',
    })
  })

  it('reaches a term before a grammar error after it', async () => {
    const run = evalFlat(ctx(), ['1', '-eq', 'x', '-a'])
    await expect(run).rejects.toBeInstanceOf(CondError)
    await expect(run).rejects.toThrow('x: integer expression expected')
  })
})
