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

import { beforeEach, expect, it, vi } from 'vitest'
import { GitHubClient } from '../../../../core/github/client.ts'
import type { GitHubTransport } from '../../../../core/github/transport.ts'
import type { GhConfig } from '../../../../core/github/config.ts'
import { IOResult } from '../../../../io/types.ts'
import { answeringFiles } from '../../../../test-utils.ts'
import { PathSpec } from '../../../../types.ts'
import type { Context } from '../../../config.ts'
import type * as CloneModule from '../git/clone.ts'
import { cloneCmd, gistCloneCmd, tokenHeader } from './repo.ts'

// What gh hands mirage's git clone: the operands, the line git parses and the
// headers its requests carry.
const cloned = vi.hoisted(() => [] as unknown[][])

vi.mock('../git/clone.ts', async (orig) => ({
  ...(await orig<typeof CloneModule>()),
  clone: (...args: unknown[]) => {
    cloned.push(args)
    return Promise.resolve([null, new IOResult()])
  },
}))

beforeEach(() => {
  cloned.length = 0
})

function account(
  config: Partial<GhConfig>,
  transport: Partial<GitHubTransport> = {},
): GitHubClient {
  const refuse = () => Promise.reject(new Error('unused'))
  return new GitHubClient(config as GhConfig, {
    get: refuse,
    request: refuse,
    requestRaw: refuse,
    ...transport,
  })
}

function ctx(argv: string[]): Context {
  return { argv, cwd: PathSpec.fromStrPath('/data'), flags: {}, stdin: null }
}

function basic(token: string): Record<string, string> {
  return { Authorization: `Basic ${btoa(`x-access-token:${token}`)}` }
}

it.each([
  'acme/tools',
  'github.com/acme/tools',
  'http://github.com/acme/tools/',
  'git://github.com/acme/tools',
  'git@github.com:acme/tools.git',
])('takes the owner and repository from %s', async (spec) => {
  await cloneCmd(account({ token: 't' }), [], [spec], ctx(['repo', 'clone', spec]))
  expect(cloned[0]?.[2]).toEqual(['https://github.com/acme/tools.git'])
})

it.each([
  ['a/b/c/d', 'OWNER/REPO'],
  ['acme/', 'OWNER/REPO'],
  ['/tools', 'OWNER/REPO'],
  ['https://github.com/a/b/c', 'invalid path: /a/b/c'],
  ['https://', 'no hostname detected'],
])('refuses an invalid repository %s before invoking git', async (spec, message) => {
  const [, io] =
    (await cloneCmd(account({ token: 't' }), [], [spec], ctx(['repo', 'clone', spec]))) ?? []
  expect(io?.exitCode).toBe(1)
  expect(new TextDecoder().decode(io?.stderr as Uint8Array)).toContain(message)
  expect(cloned).toEqual([])
})

it('hands git the URL, the directory after it and the git flags before it, with the token', async () => {
  await cloneCmd(
    account({ token: 't' }),
    [],
    ['octo/hello', 'dir', '--depth', '1'],
    ctx(['repo', 'clone', 'octo/hello', 'dir', '--', '--depth', '1']),
  )
  const [, , operands, git, headers] = cloned[0] ?? []
  expect(operands).toEqual(['https://github.com/octo/hello.git', 'dir'])
  expect((git as Context).argv).toEqual([
    'clone',
    '--depth',
    '1',
    'https://github.com/octo/hello.git',
    'dir',
  ])
  expect(headers).toEqual(basic('t'))
})

it("names a repository without an owner after the token's login", async () => {
  await cloneCmd(
    account({ token: 't' }, { get: () => Promise.resolve({ login: 'me' }) }),
    [],
    ['hello'],
    ctx(['repo', 'clone', 'hello']),
  )
  expect(cloned[0]?.[2]).toEqual(['https://github.com/me/hello.git'])
})

it.each([
  [{}, 'https://gist.github.com/abc123.git'],
  [{ baseUrl: 'https://ghe.example/api/v3' }, 'https://ghe.example/gist/abc123.git'],
])('clones a gist by its id from the install origin: %j', async (config, url) => {
  await gistCloneCmd(
    account({ token: 't', ...config }),
    [],
    ['https://gist.github.com/octo/abc123.git/'],
    ctx(['gist', 'clone', 'https://gist.github.com/octo/abc123.git/']),
  )
  expect([cloned[0]?.[2], cloned[0]?.[4]]).toEqual([[url], basic('t')])
})

it('refuses a clone without its operand in plain words when no grammar is at hand', async () => {
  const [, io] = (await cloneCmd(account({ token: 't' }), [], [], ctx([]))) ?? [null, null]
  expect([io?.exitCode, new TextDecoder().decode(io?.stderr as Uint8Array)]).toEqual([
    1,
    'cannot clone: repository argument required\n',
  ])
  expect(cloned).toEqual([])
})

it('keeps the token from a clone whose first operand is not the install origin', async () => {
  const env = { HOME: '/home/agent' }
  const vfs = answeringFiles({})
  await cloneCmd(account({ token: 't' }), [], ['o/r', 'dir', 'extra'], {
    ...ctx(['repo', 'clone', 'o/r', 'dir', '--', 'extra']),
    env,
    vfs,
  })
  const [, , operands, git, headers] = cloned[0] ?? []
  expect(operands).toEqual(['extra', 'https://github.com/o/r.git', 'dir'])
  expect([(git as Context).env, (git as Context).vfs, headers]).toEqual([env, vfs, {}])
})

it("hands git an App installation's current token", async () => {
  expect(await tokenHeader(account({}, { token: () => Promise.resolve('app') }))).toEqual(
    basic('app'),
  )
  expect(await tokenHeader(account({}, { token: () => Promise.resolve(null) }))).toEqual(basic(''))
  expect(await tokenHeader(account({}))).toEqual(basic(''))
})
