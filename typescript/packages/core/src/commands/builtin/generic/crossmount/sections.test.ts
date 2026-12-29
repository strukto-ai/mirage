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
import { enoent } from '../../../../errors/fs.ts'
import { IOResult, materialize } from '../../../../io/types.ts'
import type { DispatchFn } from '../../../../runtime/types.ts'
import { captureLogs } from '../../../../test-utils.ts'
import { FileStat, FileType, PathSpec } from '../../../../types.ts'
import { flagBag, flagOccurrences } from '../../../spec/flag_view.ts'
import type { FlagValue } from '../../../spec/types.ts'
import { listsApart, runListings } from './sections.ts'
import type { RunSingle } from './types.ts'

const ENC = new TextEncoder()
const DEC = new TextDecoder()
const NESTED = ['/b/.hidden', '/b/.hidden/deep', '/b/skip', '/b/skip/in', '/b/in']
const FOLDERS = new Set(['/a', '/b', '/empty', ...NESTED])

const dispatch: DispatchFn = (op, path, _args, options) => {
  expect(op).toBe('stat')
  if (path.virtual === '/gone') return Promise.reject(enoent(path))
  let type: FileStat['type'] = FOLDERS.has(path.virtual) ? FileType.DIRECTORY : FileType.FILE
  if (path.virtual === '/link')
    type = options?.nofollow === true ? FileType.SYMLINK : FileType.DIRECTORY
  return Promise.resolve([new FileStat({ name: path.virtual, type }), new IOResult()])
}

const run: RunSingle = (_name, paths) => {
  if (paths[0]?.virtual === '/gone')
    return Promise.resolve([null, new IOResult({ exitCode: 2, stderr: ENC.encode('ls: gone\n') })])
  if (paths[0]?.virtual === '/empty') return Promise.resolve([null, new IOResult()])
  const printed = paths.map((path) => `<${path.rawPath}>\n`).join('')
  return Promise.resolve([ENC.encode(printed), new IOResult()])
}

const startsBelow = (path: PathSpec): PathSpec[] =>
  path.virtual === '/b' ? [path, PathSpec.fromStrPath('/b/in')] : [path]

const nested = (path: PathSpec): PathSpec[] => [
  path,
  ...NESTED.filter((p) => p.startsWith(path.virtual + '/')).map((p) => PathSpec.fromStrPath(p)),
]

function bag(...names: string[]): Record<string, FlagValue> {
  const flags = flagBag(Object.fromEntries(names.map((name) => [name, true])))
  for (const name of names) flagOccurrences(flags).push([name, true])
  return flags
}

async function listed(
  names: string[],
  flags: string[] | Record<string, FlagValue> = [],
  starts?: (path: PathSpec) => PathSpec[],
): Promise<[string, string, number]> {
  const paths = names.map((name) => PathSpec.fromStrPath(name))
  const [out, io] = await runListings(
    paths,
    Array.isArray(flags) ? bag(...flags) : flags,
    dispatch,
    run,
    undefined,
    undefined,
    starts,
  )
  const printed = DEC.decode(await materialize(out))
  return [printed, DEC.decode(await materialize(io.stderr)), io.exitCode]
}

describe('runListings', () => {
  it.each<[string, string[], string[], string]>([
    ['names first', ['/b', '/f', '/a'], [], '</f>\n\n/a:\n</a>\n\n/b:\n</b>\n'],
    ['reversed', ['/b', '/a'], ['reverse'], '/b:\n</b>\n\n/a:\n</a>\n'],
    ['themselves', ['/b', '/a'], ['directory'], '</a>\n</b>\n'],
    ['empty', ['/a', '/empty'], [], '/a:\n</a>\n\n/empty:\n'],
    ['a link to a folder', ['/link', '/f'], [], '</f>\n\n/link:\n</link>\n'],
    ['a link itself', ['/link', '/f'], ['args_l'], '</f>\n</link>\n'],
    ['a link itself without its owner', ['/link', '/a'], ['g'], '</link>\n\n/a:\n</a>\n'],
    ['quoted headings', ['/a', '/empty'], ['quote_name'], '"/a":\n</a>\n\n"/empty":\n'],
    ['one', ['/a'], [], '</a>\n'],
    ['recursive', ['/b', '/a'], ['recursive'], '</a>\n\n</b>\n'],
  ])('joins them as one ls prints them: %s', async (_name, names, flags, printed) => {
    expect(await listed(names, flags)).toEqual([printed, '', 0])
  })

  it('lists the others where one operand fails', async () => {
    const logs = captureLogs()
    try {
      expect(await listed(['/gone', '/a'])).toEqual(['/a:\n</a>\n', 'ls: gone\n', 2])
    } finally {
      logs.restore()
    }
    expect(logs.records.map(({ level, message }) => [level, message])).toEqual([
      ['debug', expect.stringContaining('ls: /gone is listed as a name, not looked into')],
    ])
  })

  it('goes on into the starts below under -R', async () => {
    expect(await listed(['/b', '/a'], ['recursive'], startsBelow)).toEqual([
      '</a>\n\n</b>\n\n</b/in>\n',
      '',
      0,
    ])
    expect(await listed(['/b'], [], startsBelow)).toEqual(['</b>\n', '', 0])
  })

  it.each<[string[], Record<string, FlagValue>, string[]]>([
    [['/b'], {}, ['/b', '/b/skip', '/b/skip/in', '/b/in']],
    [['/b'], { all: true }, ['/b', ...NESTED]],
    [['/b'], { hide: ['skip'] }, ['/b', '/b/in']],
    [
      ['/b'],
      { almost_all: true, hide: ['skip'], ignore: ['.hidden'] },
      ['/b', '/b/skip', '/b/skip/in', '/b/in'],
    ],
    [
      ['/b/.hidden', '/b/skip'],
      { hide: ['skip'] },
      ['/b/.hidden', '/b/.hidden/deep', '/b/skip', '/b/skip/in'],
    ],
  ])('applies recursive filters only below operands %j %j', async (names, flags, expected) => {
    const found = await listed(names, { recursive: true, ...flags }, nested)
    expect(found).toEqual([expected.map((path) => `<${path}>\n`).join('\n'), '', 0])
  })
})

it.each([
  [[], true],
  [['all'], true],
  [['t'], false],
])('listsApart(%j)', (flags, apart) => {
  expect(listsApart(bag(...flags))).toBe(apart)
})
