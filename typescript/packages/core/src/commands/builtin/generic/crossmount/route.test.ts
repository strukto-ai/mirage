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

import { describe, expect, it, vi } from 'vitest'
import { IOResult, materialize, SizedInput } from '../../../../io/types.ts'
import { ContentType, FileStat, FileType, MountMode, PathSpec } from '../../../../types.ts'
import { RAMVFS } from '../../../../vfs/ram/ram.ts'
import { Workspace } from '../../../../workspace/workspace/workspace.ts'
import { enoent, exdev } from '../../../../errors/fs.ts'
import { isStdin, stdinFstat, stdinTarget } from '../../utils/stream.ts'
import { handleCrossMount, type RunSingle } from './index.ts'

function decode(b: Uint8Array | null): string {
  if (b === null) return ''
  return new TextDecoder().decode(b)
}

const runSingleNoop: RunSingle = () => Promise.resolve([null, new IOResult()])

it('binds repeated search stdin operands to one cursor and keeps descriptor metadata', async () => {
  const contents = new TextEncoder().encode('hit\n')
  const stat = new FileStat({ name: 'source', size: contents.length, type: FileType.FILE })
  let readers = 0
  const input = new SizedInput(
    {
      async *[Symbol.asyncIterator]() {
        readers++
        yield await Promise.resolve(contents)
      },
    },
    () => Promise.resolve(stat),
    '/source',
  )
  const given: Uint8Array[] = []
  const delegated: string[] = []
  const native: RunSingle = async (_name, paths, _texts, _flags, opts) => {
    delegated.push(...paths.map((path) => path.rawPath))
    const stdin = opts?.stdin ?? null
    const path = paths[0]
    if (path !== undefined && isStdin(path)) {
      expect(await stdinFstat(stdin)).toBe(stat)
      expect(stdinTarget(stdin)).toBe('/source')
      given.push(await materialize(stdin))
    } else expect(stdin).toBeNull()
    return [null, new IOResult()]
  }
  const paths = ['-', '/ram/log', '-'].map((word) => PathSpec.fromStrPath(word))
  const [out] = await handleCrossMount(
    'grep',
    paths,
    ['hit'],
    {},
    () => {
      throw new Error('grep with explicit nonrecursive operands calls only the native runner')
    },
    native,
    input,
  )
  await materialize(out)
  expect(delegated).toEqual(['-', '/ram/log', '-'])
  expect(readers).toBe(1)
  expect(given.map(decode)).toEqual(['hit\n', ''])
})

function fileStat(name: string): FileStat {
  return new FileStat({ name, size: 0, type: FileType.FILE, content: ContentType.TEXT })
}

function dirStat(name: string): FileStat {
  return new FileStat({ name, size: 0, type: FileType.DIRECTORY })
}

describe('handleCrossMount — cp / mv', () => {
  it('cp reads src then writes dst', async () => {
    const dispatch = vi.fn<
      (
        op: string,
        p: PathSpec,
        args?: readonly unknown[],
        kw?: Record<string, unknown>,
      ) => Promise<[unknown, IOResult]>
    >((op, p) => {
      if (op === 'copy') return Promise.reject(exdev(p))
      if (op === 'stat') {
        // dst does not exist yet; src is an existing file. The mount root
        // stats as a directory, like every real mount: cp probes the
        // destination's parent before creating anything under it.
        if (p.virtual === '/disk/b') return Promise.reject(enoent(p))
        if (p.virtual === '/disk')
          return Promise.resolve<[unknown, IOResult]>([dirStat('disk'), new IOResult()])
        return Promise.resolve<[unknown, IOResult]>([fileStat('a'), new IOResult()])
      }
      if (op === 'read')
        return Promise.resolve<[unknown, IOResult]>([
          new TextEncoder().encode('payload'),
          new IOResult(),
        ])
      return Promise.resolve<[unknown, IOResult]>([null, new IOResult()])
    })
    const paths = [PathSpec.fromStrPath('/ram/a'), PathSpec.fromStrPath('/disk/b')]
    const [, io] = await handleCrossMount('cp', paths, [], {}, dispatch, runSingleNoop, null)
    expect(io.exitCode).toBe(0)
    const ops = dispatch.mock.calls.map((c) => c[0])
    expect(ops).toContain('read')
    expect(ops).toContain('write')
    expect(ops.indexOf('read')).toBeLessThan(ops.indexOf('write'))
  })

  it('cp -r recurses a directory: mkdir dst, then copy each file', async () => {
    const dispatch = vi.fn<
      (
        op: string,
        p: PathSpec,
        args?: readonly unknown[],
        kw?: Record<string, unknown>,
      ) => Promise<[unknown, IOResult]>
    >((op, p) => {
      if (op === 'copy') return Promise.reject(exdev(p))
      if (op === 'stat') {
        // The mount root stats as a directory, like every real mount: cp
        // probes the destination's parent before creating anything under it.
        if (p.virtual === '/disk')
          return Promise.resolve<[unknown, IOResult]>([dirStat('disk'), new IOResult()])
        if (p.virtual === '/disk/b' || p.virtual.startsWith('/disk/'))
          return Promise.reject(enoent(p))
        if (p.virtual === '/ram/dir')
          return Promise.resolve<[unknown, IOResult]>([dirStat('dir'), new IOResult()])
        return Promise.resolve<[unknown, IOResult]>([fileStat('f'), new IOResult()])
      }
      if (op === 'readdir')
        return Promise.resolve<[unknown, IOResult]>([['/ram/dir/a.txt'], new IOResult()])
      if (op === 'read')
        return Promise.resolve<[unknown, IOResult]>([new TextEncoder().encode('x'), new IOResult()])
      return Promise.resolve<[unknown, IOResult]>([null, new IOResult()])
    })
    const paths = [PathSpec.fromStrPath('/ram/dir'), PathSpec.fromStrPath('/disk/b')]
    const [, io] = await handleCrossMount(
      'cp',
      paths,
      [],
      { recursive: true },
      dispatch,
      runSingleNoop,
      null,
    )
    expect(io.exitCode).toBe(0)
    const ops = dispatch.mock.calls.map((c) => c[0])
    expect(ops).toContain('mkdir')
    expect(ops).toContain('write')
  })

  it('mv reads src, writes dst, then unlinks src', async () => {
    const dispatch = vi.fn<
      (
        op: string,
        p: PathSpec,
        args?: readonly unknown[],
        kw?: Record<string, unknown>,
      ) => Promise<[unknown, IOResult]>
    >((op, p) => {
      if (op === 'copy') return Promise.reject(exdev(p))
      if (op === 'stat') {
        if (p.virtual === '/disk/b') return Promise.reject(enoent(p))
        // The destination's parent is a mount root, which every mount
        // answers as a directory; mv walks the chain of a missing target
        // and a file there would refuse the move as `Not a directory`.
        if (p.virtual === '/disk') {
          return Promise.resolve<[unknown, IOResult]>([dirStat('disk'), new IOResult()])
        }
        return Promise.resolve<[unknown, IOResult]>([fileStat('a'), new IOResult()])
      }
      if (op === 'read')
        return Promise.resolve<[unknown, IOResult]>([
          new TextEncoder().encode('data'),
          new IOResult(),
        ])
      return Promise.resolve<[unknown, IOResult]>([null, new IOResult()])
    })
    const paths = [PathSpec.fromStrPath('/ram/a'), PathSpec.fromStrPath('/disk/b')]
    await handleCrossMount('mv', paths, [], {}, dispatch, runSingleNoop, null)
    const ops = dispatch.mock.calls.map((c) => c[0]).filter((o) => o !== 'stat')
    expect(ops).toEqual(['copy', 'read', 'write', 'unlink'])
  })
})

describe('handleCrossMount — stream/fanout via runSingle', () => {
  const noDispatch = vi.fn<
    (
      op: string,
      p: PathSpec,
      args?: readonly unknown[],
      kw?: Record<string, unknown>,
    ) => Promise<[unknown, IOResult]>
  >(() => Promise.resolve<[unknown, IOResult]>([null, new IOResult()]))

  // Per-operand [stdout, exit, stderr?]; stderr present only when the fake
  // operand run actually errored (a grep no-match is exit 1 with no stderr).
  const runSingleFrom =
    (
      perOperand: Record<string, [string, number, string?]>,
      calls: Record<string, unknown>[],
    ): RunSingle =>
    (cmdName, paths, texts, flagKwargs, ctx) => {
      calls.push({
        cmd: cmdName,
        paths: paths.map((p) => p.virtual),
        texts: [...texts],
        flags: { ...flagKwargs },
        resolveHint: ctx?.resolveHint?.virtual ?? null,
      })
      const key = paths[0]?.virtual ?? ''
      const entry = perOperand[key] ?? ['', 0]
      const io = new IOResult({ exitCode: entry[1] })
      if (entry[2] !== undefined) io.stderr = new TextEncoder().encode(entry[2])
      return Promise.resolve([new TextEncoder().encode(entry[0]), io])
    }

  it('plain cat concatenates per-operand pushdown reads without a final run', async () => {
    const calls: Record<string, unknown>[] = []
    const rs = runSingleFrom({ '/ram/a': ['hello\n', 0], '/disk/b': ['world\n', 0] }, calls)
    const paths = [PathSpec.fromStrPath('/ram/a'), PathSpec.fromStrPath('/disk/b')]
    const [out, io] = await handleCrossMount('cat', paths, [], {}, noDispatch, rs, null)
    expect(decode(await materialize(out))).toBe('hello\nworld\n')
    expect(io.exitCode).toBe(0)
    expect(calls.map((c) => c.cmd)).toEqual(['cat', 'cat'])
  })

  it('sort relays independent inputs without native cat sub-runs', async () => {
    const dispatch = vi.fn((op: string, path: PathSpec): Promise<[unknown, IOResult]> =>
      Promise.resolve([
        op === 'stat'
          ? fileStat(path.virtual)
          : new TextEncoder().encode(path.virtual === '/ram/a' ? 'b' : 'a'),
        new IOResult(),
      ]),
    )
    const native = vi.fn(runSingleNoop)
    const paths = [PathSpec.fromStrPath('/ram/a'), PathSpec.fromStrPath('/disk/b')]
    const [out, io] = await handleCrossMount('sort', paths, [], {}, dispatch, native, null)
    expect(io.exitCode).toBe(0)
    expect(decode(await materialize(out))).toBe('a\nb\n')
    expect(dispatch.mock.calls.map(([op]) => op)).toEqual([
      'stat',
      'batch_read',
      'read',
      'stat',
      'read',
    ])
    expect(native).not.toHaveBeenCalled()
  })
})

// Outputs from coreutils 9.7, tar, diffutils, sed, zip, unzip and tree
// (debian:stable-slim), each line in a fresh directory holding a directory m,
// which mirage mounts on its own: GNU answers the same across devices, but for
// hard links and renames. Mirrors test_route.py.
it.each([
  ["printf 'a\\n' > a; printf 'b\\n' > m/b; tar -cf m/t.tar a; tar -tf m/t.tar", 'a\n', '', 0],
  ["printf 'a\\n' > a; printf 'b\\n' > m/b; tar -cf t.tar a m/b; tar -tf t.tar", 'a\nm/b\n', '', 0],
  ["printf 'a\\n' > a; tar -cf t.tar a; tar -xf t.tar -C m; cat m/a", 'a\n', '', 0],
  ["printf 'a\\n' > a; tar -cf t.tar a; tar -xvf t.tar -C m; ls m", 'a\na\n', '', 0],
  ["mkdir d; printf 'a\\n' > d/f; tar -czf m/t.tgz d; tar -tzf m/t.tgz", 'd/\nd/f\n', '', 0],
  ["printf 'a\\n' > a; printf 'b\\n' > m/b; tar -cf - a m/b | tar -tf -", 'a\nm/b\n', '', 0],
  [
    "printf 'a\\n' > a; printf 'b\\n' > m/b; zip -q m/z.zip a; unzip -l m/z.zip | tail -1",
    '        2                     1 file\n',
    '',
    0,
  ],
  ["printf 'a\\n' > a; zip -q z.zip a; unzip -q z.zip -d m; cat m/a", 'a\n', '', 0],
  [
    "printf 'a\\n' > a; zip -q z.zip a; unzip z.zip -d m",
    'Archive:  z.zip\n extracting: m/a                     \n',
    '',
    0,
  ],
  [
    "mkdir d; printf 'a\\n' > d/f; zip -qr m/z.zip d; unzip -l m/z.zip | tail -1",
    '        2                     2 files\n',
    '',
    0,
  ],
  [
    "printf 'a\\n' > a; printf 'bb\\n' > m/b; du -a --apparent-size -b . | sort -k2",
    '5\t.\n2\t./a\n3\t./m\n3\t./m/b\n',
    '',
    0,
  ],
  ["printf 'a\\n' > a; printf 'bb\\n' > m/b; du -s --apparent-size -b m", '3\tm\n', '', 0],
  ["printf 'a\\n' > a; printf 'bb\\n' > m/b; du -b a m/b", '2\ta\n3\tm/b\n', '', 0],
  [
    "printf 'a\\n' > a; mkdir m/d; printf 'bb\\n' > m/d/b; du -ab m | sort -k2",
    '3\tm\n3\tm/d\n3\tm/d/b\n',
    '',
    0,
  ],
  ["printf 'a\\n' > a; printf 'bb\\n' > m/b; du -cb a m/b", '2\ta\n3\tm/b\n5\ttotal\n', '', 0],
  ["printf 'a\\n' > a; printf 'bb\\n' > m/b; find . -type f | sort", './a\n./m/b\n', '', 0],
  ["printf 'a\\n' > a; printf 'bb\\n' > m/b; find . -name b", './m/b\n', '', 0],
  ["printf 'a\\n' > a; printf 'bb\\n' > m/b; find . -size -2c -type f | sort", '', '', 0],
  ["printf 'a\\n' > a; printf 'bb\\n' > m/b; find m a -type f", 'm/b\na\n', '', 0],
  ["printf 'a\\n' > a; printf 'bb\\n' > m/b; find . -maxdepth 1 | sort", '.\n./a\n./m\n', '', 0],
  [
    "printf 'a\\n' > a; mkdir m/d; printf 'bb\\n' > m/d/b; find . -mindepth 2 | sort",
    './m/d\n./m/d/b\n',
    '',
    0,
  ],
  [
    "printf 'a\\n' > a; printf 'bb\\n' > m/b; find . -type f -exec cat {} \\; | sort",
    'a\nbb\n',
    '',
    0,
  ],
  ["printf 'a\\n' > a; printf 'bb\\n' > m/b; find . -empty | sort", '', '', 0],
  ["printf 'a\\n' > a; printf 'bb\\n' > m/b; find . -path './m/*' | sort", './m/b\n', '', 0],
  [
    "printf 'a\\n' > a; printf 'bb\\n' > m/b; find . -type f -printf '%s %p\\n' | sort",
    '2 ./a\n3 ./m/b\n',
    '',
    0,
  ],
  ["printf 'a\\n' > a; printf 'bb\\n' > m/b; find . -type d | sort", '.\n./m\n', '', 0],
  [
    "printf 'a\\n' > a; printf 'bb\\n' > m/b; find . -type f -delete; find . | sort",
    '.\n./m\n',
    '',
    0,
  ],
  ["printf 'a\\n' > a; printf 'bb\\n' > m/b; ls -R", '.:\na\nm\n\n./m:\nb\n', '', 0],
  ["printf 'a\\n' > a; printf 'bb\\n' > m/b; ls a m", 'a\n\nm:\nb\n', '', 0],
  ["printf 'a\\n' > a; printf 'bb\\n' > m/b; ls -d a m m/b", 'a\nm\nm/b\n', '', 0],
  ["printf 'a\\n' > a; printf 'bb\\n' > m/b; wc a m/b", '1 1 2 a\n1 1 3 m/b\n2 2 5 total\n', '', 0],
  ["printf 'a\\n' > a; printf 'bb\\n' > m/b; wc -l a m/b", '1 a\n1 m/b\n2 total\n', '', 0],
  ["printf 'a\\n' > a; printf 'bb\\n' > m/b; cat a m/b", 'a\nbb\n', '', 0],
  [
    "printf 'a\\n' > a; printf 'bb\\n' > m/b; head -n1 a m/b",
    '==> a <==\na\n\n==> m/b <==\nbb\n',
    '',
    0,
  ],
  [
    "printf 'a\\n' > a; printf 'bb\\n' > m/b; tail -n1 a m/b",
    '==> a <==\na\n\n==> m/b <==\nbb\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > a; printf 'a\\nc\\n' > m/b; diff a m/b; echo rc=$?",
    '2c2\n< b\n---\n> c\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > a; printf 'a\\nc\\n' > m/b; diff -u a m/b | tail -n +3",
    '@@ -1,2 +1,2 @@\n a\n-b\n+c\n',
    '',
    0,
  ],
  ["printf 'a\\nb\\n' > a; printf 'a\\nb\\n' > m/b; diff a m/b; echo rc=$?", 'rc=0\n', '', 0],
  [
    "mkdir d m/d; printf 'a\\n' > d/f; printf 'b\\n' > m/d/f; diff -r d m/d; echo rc=$?",
    'diff -r d/f m/d/f\n1c1\n< a\n---\n> b\nrc=1\n',
    '',
    0,
  ],
  [
    "mkdir d m/d; printf 'a\\n' > d/f; printf 'a\\n' > d/g; printf 'a\\n' > m/d/f; diff -r d m/d; echo rc=$?",
    'Only in d: g\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'abc\\n' > a; printf 'abd\\n' > m/b; cmp a m/b; echo rc=$?",
    'a m/b differ: char 3, line 1\nrc=1\n',
    '',
    0,
  ],
  ["printf 'abc\\n' > a; printf 'abc\\n' > m/b; cmp a m/b; echo rc=$?", 'rc=0\n', '', 0],
  [
    "printf 'abc\\n' > a; printf 'abd\\n' > m/b; cmp -l a m/b; echo rc=$?",
    '3 143 144\nrc=1\n',
    '',
    0,
  ],
  ["printf 'x\\n' | tee a m/b; cat a m/b", 'x\nx\nx\n', '', 0],
  [
    "printf 'x\\n' | tee -a a m/b > /dev/null; printf 'y\\n' | tee -a a m/b > /dev/null; cat a m/b",
    'x\ny\nx\ny\n',
    '',
    0,
  ],
  [
    "printf 'x\\n' | tee a m/nope/b; echo rc=$?",
    'x\nrc=1\n',
    'tee: m/nope/b: No such file or directory\n',
    0,
  ],
  ["printf 'a\\n' > m/b; sed -i 's/a/z/' m/b; cat m/b", 'z\n', '', 0],
  ["printf 'a\\n' > a; printf 'a\\n' > m/b; sed -i 's/a/z/' a m/b; cat a m/b", 'z\nz\n', '', 0],
  [
    "printf 'a\\n' > a; printf 'a\\n' > m/b; sed -i.bak 's/a/z/' m/b; cat m/b m/b.bak",
    'z\na\n',
    '',
    0,
  ],
  ["printf 'a\\n' > a; printf 'b\\n' > m/b; sed 's/^/x/' a m/b", 'xa\nxb\n', '', 0],
  ["printf 'b\\na\\n' > a; printf 'c\\n' > m/b; sort a m/b", 'a\nb\nc\n', '', 0],
  ["printf 'b\\na\\n' > a; sort a -o m/s; cat m/s", 'a\nb\n', '', 0],
  [
    "printf 'a\\n' > a; printf 'b\\n' > m/b; awk '{print FILENAME\": \"$0}' a m/b",
    'a: a\nm/b: b\n',
    '',
    0,
  ],
  ["printf 'a\\n' > a; printf 'b\\n' > m/b; paste a m/b", 'a\tb\n', '', 0],
  ["printf 'a\\nb\\n' > a; printf 'b\\nc\\n' > m/b; comm a m/b", 'a\n\t\tb\n\tc\n', '', 0],
  ["printf '1 a\\n' > a; printf '1 b\\n' > m/b; join a m/b", '1 a b\n', '', 0],
  [
    "printf 'a\\n' > a; printf 'b\\n' > m/b; md5sum a m/b",
    '60b725f10c9c85c70d97880dfe8191b3  a\n3b5d5c3712955042212316173ccf37be  m/b\n',
    '',
    0,
  ],
  [
    "printf 'a\\n' > a; printf 'b\\n' > m/b; md5sum a m/b > m/sums; md5sum -c m/sums",
    'a: OK\nm/b: OK\n',
    '',
    0,
  ],
  ["printf 'a\\n' > a; printf 'b\\n' > m/b; stat -c '%n %s' a m/b", 'a 2\nm/b 2\n', '', 0],
  ["printf 'a\\n' > a; printf 'b\\n' > m/b; cut -c1 a m/b", 'a\nb\n', '', 0],
  ["printf 'a\\n' > a; printf 'b\\n' > m/b; nl a m/b", '     1\ta\n     2\tb\n', '', 0],
  ["printf 'a\\n' > a; printf 'b\\n' > m/b; uniq a m/c; cat m/c", 'a\n', '', 0],
  ["printf 'a\\n' > a; gzip -c a > m/a.gz; gunzip -c m/a.gz", 'a\n', '', 0],
  ["printf 'a\\n' > m/a; gzip m/a; ls m; gunzip m/a.gz; cat m/a", 'a.gz\na\n', '', 0],
  ["printf 'a\\n' > a; printf 'b\\n' > m/b; grep -c '' a m/b", 'a:1\nm/b:1\n', '', 0],
  [
    "printf 'a\\n' > a; printf 'b\\n' > m/b; xxd a m/x; cat m/x",
    '00000000: 610a                                     a.\n',
    '',
    0,
  ],
  ["printf 'a\\n' > a; ln -s ../a m/l; cat m/l", 'a\n', '', 0],
  ["printf 'a\\n' > a; ln -s /data/a m/l; readlink m/l; cat m/l", '/data/a\na\n', '', 0],
  ["printf 'a\\n' > m/b; ln -s m/b l; cat l; rm l; ls m", 'a\nb\n', '', 0],
  ["printf 'a\\n' > a; printf 'b\\n' > m/b; rm a m/b; ls; ls m", 'm\n', '', 0],
  ["mkdir m/d; printf 'b\\n' > m/d/b; rm -r m/d; ls m", '', '', 0],
  [
    "printf 'a\\n' > a; printf 'b\\n' > m/b; truncate -s 0 a m/b; wc -c a m/b",
    '0 a\n0 m/b\n0 total\n',
    '',
    0,
  ],
  ["printf 'a\\n' > a; touch -r a m/b; ls m", 'b\n', '', 0],
  ["printf 'a\\n' > a; printf 'b\\n' > m/b; realpath a m/b", '/data/a\n/data/m/b\n', '', 0],
  ["printf 'a\\n' > a; printf 'b\\n' > m/b; base64 m/b", 'Ygo=\n', '', 0],
  [
    "printf 'a\\n' > a; printf 'b\\n' > m/b; tree --noreport .",
    '.\n|-- a\n`-- m\n    `-- b\n',
    '',
    0,
  ],
  ['printf a > a; printf bb > m/b; du -abx . | sort -k2', '1\t.\n1\t./a\n', '', 0],
  ['printf a > a; printf bb > m/b; du -sbx .', '1\t.\n', '', 0],
  ['printf a > a; printf bb > m/b; find . -xdev | sort', '.\n./a\n./m\n', '', 0],
  ['printf a > a; printf bb > m/b; find . -mount -type f | sort', './a\n', '', 0],
  ['printf a > a; printf bb > m/b; find m -xdev | sort', 'm\nm/b\n', '', 0],
  ['printf a > a; printf bb > m/b; ls -R', '.:\na\nm\n\n./m:\nb\n', '', 0],
])('answers %s across mounts as GNU coreutils does', async (line, stdout, stderr, status) => {
  const ws = new Workspace(
    { '/data': new RAMVFS(), '/data/m': new RAMVFS() },
    { mode: MountMode.WRITE },
  )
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
