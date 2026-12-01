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

import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { MountMode } from '../../../../types.ts'
import { RAMVFS } from '../../../../vfs/ram/ram.ts'
import { Workspace } from '../../../../workspace/workspace/workspace.ts'
import { GitHubAccount } from '../../../../accessor/github.ts'
import type { GhConfig } from '../../../../core/github/config.ts'
import { GH } from './index.ts'
import { tokenHeader } from './repo.ts'

const DEC = new TextDecoder()

interface Sent {
  method: string
  url: string
  body: unknown
}

let ws: Workspace
let sent: Sent[]

beforeEach(() => {
  sent = []
  vi.stubGlobal(
    'fetch',
    vi.fn((input: unknown, init?: RequestInit) => {
      sent.push({
        method: init?.method ?? 'GET',
        url: String(input),
        body: typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined,
      })
      return Promise.resolve(
        new Response(JSON.stringify({ number: 5 }), {
          headers: { 'Content-Type': 'application/json' },
        }),
      )
    }),
  )
  ws = new Workspace({ '/data/': new RAMVFS() }, { mode: MountMode.WRITE })
  ws.registerCli('gh', GH, { token: 't', repo: 'o/r' })
})

afterEach(async () => {
  await ws.close()
  vi.unstubAllGlobals()
})

async function line(text: string): Promise<[number, string, string]> {
  const io = await ws.shell(text)
  return [io.exitCode, DEC.decode(io.stdout), DEC.decode(io.stderr)]
}

it('reads the pipe for a file option of a dash', async () => {
  const [code] = await line("printf 'piped body' | gh api -X PATCH repos/o/r/issues/5 -F body=@-")
  expect(code).toBe(0)
  expect(sent[0]?.method).toBe('PATCH')
  expect(sent[0]?.url.endsWith('/repos/o/r/issues/5')).toBe(true)
  expect(sent[0]?.body).toEqual({ body: 'piped body' })
  expect(await line('gh issue edit 5 --body-file -')).toEqual([
    1,
    '',
    '--body-file needs standard input\n',
  ])
  expect(await line('gh issue edit 5 --body-file /data/absent.md')).toEqual([
    1,
    '',
    'open /data/absent.md: no such file or directory\n',
  ])
})

it('prints the root help and names an unknown topic', async () => {
  const [, root] = await line('gh help | head -1')
  const [, topic] = await line('gh help environment | head -1')
  const [, group] = await line('gh help repo nosuch | head -1')
  const [, , unknown] = await line('gh help nosuch')
  expect(root.startsWith('usage: gh [-h] {auth,help,version (--version)')).toBe(true)
  expect(topic).toBe(
    'This gh reads no environment variables: `GH_TOKEN`, `GITHUB_TOKEN`, `GH_HOST`, `GH_REPO`\n',
  )
  expect(group.startsWith('usage: gh repo [-h] {list (ls),clone,')).toBe(true)
  expect(
    unknown.startsWith(
      'Unknown help topic [`nosuch`]\nUsage:  gh <command> <subcommand> [flags]\n\n' +
        'Available commands:\n  api\n  auth\n',
    ),
  ).toBe(true)
})

it("hands git the install's token as a Basic password", async () => {
  const account = new GitHubAccount({ token: 'secret' } as GhConfig, {
    get: () => Promise.reject(new Error('unused')),
    request: () => Promise.reject(new Error('unused')),
    requestRaw: () => Promise.reject(new Error('unused')),
  })
  expect(await tokenHeader(account)).toEqual({
    Authorization: `Basic ${btoa('x-access-token:secret')}`,
  })
})

it('runs a search through the host call', async () => {
  await line('gh search repos widget')
  expect(sent[0]?.method).toBe('GET')
  expect(sent[0]?.url).toContain('/search/repositories?')
})

it('refuses a clone before git runs', async () => {
  const [bareCode, , bare] = await line('gh repo clone')
  expect(bareCode).toBe(1)
  expect(
    bare.startsWith(
      'cannot clone: repository argument required\n\n' +
        'Usage:  gh repo clone <repository> [<directory>] [-- <gitflags>...]\n',
    ),
  ).toBe(true)
  expect(await line('gh repo clone other.example/o/r /data/c')).toEqual([
    1,
    '',
    'error connecting to other.example\ncheck your internet connection or https://githubstatus.com\n',
  ])
  const [gistCode, , gist] = await line('gh gist clone')
  expect(gistCode).toBe(1)
  expect(gist.startsWith('cannot clone: gist argument required\n')).toBe(true)
  expect(sent).toEqual([])
})
