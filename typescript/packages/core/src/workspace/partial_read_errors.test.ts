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
import { MountMode } from '../types.ts'
import { RAMVFS } from '../vfs/ram/ram.ts'
import { Workspace } from './workspace/workspace.ts'

async function makeWs(): Promise<Workspace> {
  const a = new RAMVFS()
  const b = new RAMVFS()
  const ws = new Workspace({ '/a': a, '/b': b }, { mode: MountMode.WRITE })
  await ws.shell('echo aaa > /a/f.txt')
  return ws
}

async function makeNumberedWs(): Promise<Workspace> {
  const a = new RAMVFS()
  const ws = new Workspace({ '/a': a }, { mode: MountMode.WRITE })
  await ws.shell("printf '1\\n2\\n' > /a/f.txt && printf '3\\n4\\n' > /a/g.txt")
  await ws.shell("printf 'hello\\n' > /a/h.txt")
  return ws
}

async function run(
  make: () => Promise<Workspace>,
  command: string,
  setup?: string,
): Promise<[string, string, number]> {
  const ws = await make()
  try {
    if (setup !== undefined) await ws.shell(setup)
    const result = await ws.shell(command)
    return [result.stdoutText, result.stderrText, result.exitCode]
  } finally {
    await ws.close()
  }
}

describe.each(['/a/missing.txt', '/b/missing.txt'])('good operand followed by %s', (missing) => {
  it.each([
    ['cat', 'aaa\n', `cat: ${missing}`],
    ['wc -l', '1 /a/f.txt\n1 total\n', `wc: ${missing}`],
    ['head -n 1', '==> /a/f.txt <==\naaa\n', `head: cannot open '${missing}' for reading`],
    ['tail -n 1', '==> /a/f.txt <==\naaa\n', `tail: cannot open '${missing}' for reading`],
  ])('%s keeps partial output', async (command, stdout, error) => {
    expect(await run(makeWs, `${command} /a/f.txt ${missing}`)).toEqual([
      stdout,
      `${error}: No such file or directory\n`,
      1,
    ])
  })
})

describe('single-mount missing operands', () => {
  it('cat missing then good keeps partial output', async () => {
    expect(await run(makeWs, 'cat /a/missing.txt /a/f.txt')).toEqual([
      'aaa\n',
      'cat: /a/missing.txt: No such file or directory\n',
      1,
    ])
  })

  it('head missing first has no leading blank line', async () => {
    expect(await run(makeWs, 'head -n 1 /a/missing.txt /a/f.txt')).toEqual([
      '==> /a/f.txt <==\naaa\n',
      "head: cannot open '/a/missing.txt' for reading: No such file or directory\n",
      1,
    ])
  })

  it('single missing operand unchanged', async () => {
    expect(await run(makeWs, 'cat /a/missing.txt')).toEqual([
      '',
      'cat: /a/missing.txt: No such file or directory\n',
      1,
    ])
  })

  it.each([
    ['cat', 'cat', '', makeWs],
    ['wc -l', 'wc', '0 total\n', makeWs],
    ['nl', 'nl', '', makeNumberedWs],
  ] as const)('%s reports each missing operand', async (command, name, stdout, make) => {
    expect(await run(make, `${command} /a/m1.txt /a/m2.txt`)).toEqual([
      stdout,
      `${name}: /a/m1.txt: No such file or directory\n` +
        `${name}: /a/m2.txt: No such file or directory\n`,
      1,
    ])
  })
})

describe('every operand is processed', () => {
  it.each([
    ['cut -c1', '1\n2\n3\n4\n'],
    ['tac', '2\n1\n4\n3\n'],
    ['nl', '     1\t1\n     2\t2\n     3\t3\n     4\t4\n'],
  ])('%s processes both files', async (command, stdout) => {
    expect(await run(makeNumberedWs, `${command} /a/f.txt /a/g.txt`)).toEqual([stdout, '', 0])
  })

  it('strings scans all operands', async () => {
    const setup = "printf 'worlds\\n' > /a/h2.txt"
    expect(await run(makeNumberedWs, 'strings /a/h.txt /a/h2.txt', setup)).toEqual([
      'hello\nworlds\n',
      '',
      0,
    ])
  })

  it('zcat concatenates all operands', async () => {
    const setup =
      "printf 'z\\n' > /a/z1.txt && printf 'y\\n' > /a/z2.txt && gzip /a/z1.txt /a/z2.txt"
    expect(await run(makeNumberedWs, 'zcat /a/z1.txt.gz /a/z2.txt.gz', setup)).toEqual([
      'z\ny\n',
      '',
      0,
    ])
  })
})

// The cross-mount fetch uses cat. Its name and exit code must not
// replace the command's own. GNU sed and sort exit 2 on an open error.
describe.each([
  ['/a/missing.txt', makeNumberedWs, '/a/f.txt', undefined],
  ['/b/missing.txt', makeWs, '/a/n.txt', "printf '1\\n2\\n' > /a/n.txt"],
] as const)('command errors with %s', (missing, make, file, setup) => {
  it.each([
    ['nl', '     1\t1\n     2\t2\n', 'nl:', 1],
    ['md5', `6ddb4095eb719e2a9f0a3f95677d24e0  ${file}\n`, 'md5:', 1],
    ['sed s/1/X/', 'X\n2\n', "sed: can't read", 2],
  ] as const)('%s preserves its own error', async (command, stdout, error, status) => {
    expect(await run(make, `${command} ${file} ${missing}`, setup)).toEqual([
      stdout,
      `${error} ${missing}: No such file or directory\n`,
      status,
    ])
  })

  it('sort aborts on missing', async () => {
    expect(await run(make, `sort /a/f.txt ${missing}`)).toEqual([
      '',
      `sort: cannot read: ${missing}: No such file or directory\n`,
      2,
    ])
  })
})

describe('rest of the read family keeps partial output past missing', () => {
  it.each([
    [
      'sha256sum',
      'a6e2b7a040683432de03a18fd8a1939a2fdf82585b364bfc874bdd4095c4cae1  /a/f.txt\n',
      'sha256sum: /a/missing.txt',
    ],
    ['tac', '2\n1\n', "tac: failed to open '/a/missing.txt' for reading"],
    ['rev', '1\n2\n', 'rev: cannot open /a/missing.txt'],
    ['cut -c1', '1\n2\n', 'cut: /a/missing.txt'],
    ['expand', '1\n2\n', 'expand: /a/missing.txt'],
    ['unexpand', '1\n2\n', 'unexpand: /a/missing.txt'],
    ['fold', '1\n2\n', 'fold: /a/missing.txt'],
    ['fmt', '1 2\n', "fmt: cannot open '/a/missing.txt' for reading"],
  ])('%s keeps partial output', async (command, stdout, error) => {
    expect(await run(makeNumberedWs, `${command} /a/f.txt /a/missing.txt`)).toEqual([
      stdout,
      `${error}: No such file or directory\n`,
      1,
    ])
  })

  it('strings keeps partial output', async () => {
    expect(await run(makeNumberedWs, 'strings /a/h.txt /a/missing.txt')).toEqual([
      'hello\n',
      "strings: '/a/missing.txt': No such file\n",
      1,
    ])
  })

  it('zcat keeps partial output', async () => {
    const setup = "printf 'z\\n' > /a/z1.txt && gzip /a/z1.txt"
    expect(await run(makeNumberedWs, 'zcat /a/z1.txt.gz /a/missing.gz', setup)).toEqual([
      'z\n',
      'gzip: /a/missing.gz: No such file or directory\n',
      1,
    ])
  })

  it('stat keeps the good row past missing', async () => {
    const [out, err, code] = await run(makeNumberedWs, 'stat /a/f.txt /a/missing.txt')
    expect(out).toContain('File: /a/f.txt')
    expect(err).toBe("stat: cannot statx '/a/missing.txt': No such file or directory\n")
    expect(code).toBe(1)
  })
})
