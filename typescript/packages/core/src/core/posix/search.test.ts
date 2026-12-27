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
import { PathSpec } from '../../types.ts'
import { GREP } from './constants.ts'
import { filesContaining } from './search.ts'
import type { RunFn } from './types.ts'

const ENC = new TextEncoder()

function answers(status: number, out: Uint8Array, err = '') {
  return vi.fn<RunFn>(() => Promise.resolve([status, out, ENC.encode(err)]))
}

function scope(vfsPath = ''): PathSpec {
  const virtual = vfsPath === '' ? '/s' : `/s/${vfsPath}`
  return new PathSpec({ virtual, directory: virtual, vfsPath })
}

describe('filesContaining', () => {
  it('quotes the text and scope', async () => {
    const run = answers(1, new Uint8Array())
    await filesContaining(run, 'data', "it's", scope('a b'), true)
    expect(run).toHaveBeenCalledWith(
      'env LC_ALL=C grep --dereference-recursive --devices=skip -lF --null ' +
        '-e "$(printf \'\\377\\376\\n\\376\\377\')" ' +
        "-i -e 'it'\\''s' -- 'data/a b'",
    )
  })

  it.each<[string, string, string, string, string[]]>([
    ['/', '', "'/'", '/a.txt\0/sub/c.txt\0', ['/s/a.txt', '/s/sub/c.txt']],
    ['data', 'sub', "'data/sub'", 'data/sub/c.txt\0', ['/s/sub/c.txt']],
    ['/srv/data/', '', "'/srv/data'", '/srv/data/x\0', ['/s/x']],
    ['data', '', "'data'", '', []],
  ])('names what grep lists under root %j', async (root, under, quoted, out, want) => {
    const run = answers(out === '' ? 1 : 0, ENC.encode(out))
    const hits = await filesContaining(run, root, 'hello', scope(under), false)
    expect(hits?.map((hit) => hit.virtual)).toEqual(want)
    expect(run.mock.calls).toEqual([[`${GREP} -e 'hello' -- ${quoted}`]])
  })

  // Only a clean run answers: a file grep could not read (exit 2, which the
  // walk then reports), a grep refusing an option (busybox exits 1 for one),
  // text where names belong, output cut short, a signal, and a name outside
  // the root or not UTF-8 all leave every file to be read.
  it.each<[string, number, Uint8Array, string]>([
    ['exit 2', 2, ENC.encode('/data/a.txt\0'), ''],
    ['stderr', 1, new Uint8Array(), 'grep: unrecognized option\n'],
    ['text', 1, ENC.encode('This account is not available.\n'), ''],
    ['cut short', 0, ENC.encode('/data/a.txt\0/data/b'), ''],
    ['a signal', 143, ENC.encode('/data/a.txt\0'), ''],
    ['outside', 0, ENC.encode('/elsewhere/a\0'), ''],
    ['not utf-8', 0, new Uint8Array([0x2f, 0x64, 0x61, 0x74, 0x61, 0x2f, 0xff, 0]), ''],
  ])('leaves an unclean run to the scan: %s', async (_label, status, out, err) => {
    const run = answers(status, out, err)
    expect(await filesContaining(run, '/data', 'hello', scope(), false)).toBeNull()
  })
})
