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

import { afterEach, describe, expect, it, vi } from 'vitest'
import { context } from '../../../../../tests/workspace/fixtures/context.ts'
import { GitHubAccount } from '../../../../accessor/github.ts'
import type { ApiResponse } from '../../../../core/api/client.ts'
import {
  GitHubApiError,
  GitHubConnectionError,
  type GitHubTransport,
} from '../../../../core/github/client.ts'
import type { GhConfig } from '../../../../core/github/config.ts'
import { MemoryExhausted } from '../../../../io/errors.ts'
import { MemoryBudget, runWithMemory } from '../../../../io/memory.ts'
import { materialize, type IOResult } from '../../../../io/types.ts'
import { MountMode, PathSpec } from '../../../../types.ts'
import { RAMVFS } from '../../../../vfs/ram/ram.ts'
import { Workspace } from '../../../../workspace/workspace/workspace.ts'
import type { Context } from '../../../config.ts'
import { CommandSpec } from '../../../spec/types.ts'
import { GhHost, checkHost, readCliFile, runLeaf, webOrigin } from './host.ts'

const DEC = new TextDecoder()
const ENC = new TextEncoder()
const UPLOAD = {
  op: 'upload_attachment',
  name: 'a & b.png',
  content_type: 'image/png',
  repository_id: '42',
}

class FakeTransport implements GitHubTransport {
  readonly calls: [string, string][] = []

  constructor(private readonly reply: unknown) {}

  get(): Promise<unknown> {
    return Promise.reject(new Error('expected a raw call'))
  }

  request(): Promise<unknown> {
    return Promise.reject(new Error('expected a raw call'))
  }

  requestRaw(method: string, path: string): Promise<ApiResponse> {
    this.calls.push([method, path])
    if (this.reply instanceof Error) return Promise.reject(this.reply)
    return Promise.resolve({
      data: ENC.encode(JSON.stringify(this.reply)),
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }
}

class PagingTransport implements GitHubTransport {
  calls = 0

  constructor(
    private readonly next: (n: number) => string,
    private readonly pad = 0,
  ) {}

  get(): Promise<unknown> {
    return Promise.reject(new Error('expected a raw call'))
  }

  request(): Promise<unknown> {
    return Promise.reject(new Error('expected a raw call'))
  }

  requestRaw(): Promise<ApiResponse> {
    this.calls += 1
    return Promise.resolve({
      data: ENC.encode(JSON.stringify([{ n: this.calls, pad: 'x'.repeat(this.pad) }])),
      status: 200,
      headers: {
        'content-type': 'application/json',
        link: `<https://api.github.com${this.next(this.calls)}>; rel="next"`,
      },
    })
  }
}

function account(transport: GitHubTransport): GitHubAccount {
  return new GitHubAccount({ token: 't', repo: 'o/r' } as GhConfig, transport)
}

function ctx(flags: Context['flags'] = {}): Context {
  return { ...context(), flags, argv: [], spec: new CommandSpec({ name: 'leaf' }) }
}

async function run(
  transport: GitHubTransport,
  leaf: string,
  texts: string[],
  flags: Context['flags'] = {},
): Promise<[string, IOResult]> {
  const result = await runLeaf(leaf, account(transport), [], texts, ctx(flags))
  if (result === null) throw new Error('no answer')
  const [out, io] = result
  return [DEC.decode(await materialize(out)), io]
}

describe('the install origin', () => {
  function withBase(baseUrl: string | undefined): GitHubAccount {
    return new GitHubAccount(
      { token: 't', ...(baseUrl !== undefined ? { baseUrl } : {}) } as GhConfig,
      new FakeTransport({}),
    )
  }

  it.each([
    [undefined, 'https://github.com'],
    ['https://api.github.com/', 'https://github.com'],
    ['https://ghe.example/api/v3', 'https://ghe.example'],
    ['https://ghe.example:443/api/v3', 'https://ghe.example'],
    ['http://ghe.example:8080/api', 'http://ghe.example:8080'],
    ['http://[::1]:8080/api', 'http://[::1]:8080'],
  ])('follows the API base %s', (base, origin) => {
    expect(webOrigin(withBase(base))).toBe(origin)
  })

  it.each(['ftp://ghe.example/api', 'https:///api', 'http://[bad/api'])(
    'calls a base that is no http URL invalid (%s)',
    (base) => {
      expect(() => webOrigin(withBase(base))).toThrow('Invalid URL')
    },
  )

  it("takes GitHub's hosts and the install's own, and refuses any other", () => {
    const account = withBase('https://ghe.example/api/v3')
    for (const host of [null, 'github.com', 'GitHub.com', 'api.github.com', 'GHE.example']) {
      expect(() => {
        checkHost(account, host)
      }).not.toThrow()
    }
    expect(() => {
      checkHost(account, 'other.example')
    }).toThrow(
      'error connecting to other.example\ncheck your internet connection or https://githubstatus.com',
    )
  })
})

describe('PR artifact attachments', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('uses only the GitHub upload origin', async () => {
    const url = 'https://github.com/user-attachments/assets/be9b3920'
    const send = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(Response.json({ url }, { status: 201 }))
    const host = new GhHost(new GitHubAccount({ token: 't' } as GhConfig), ctx())
    const bytes = Uint8Array.of(0x89, 80, 78, 71, 0)
    const result = await host.serve(UPLOAD, bytes)
    expect(result.reply).toEqual({})
    expect(result.data).toEqual(ENC.encode(url))
    const first = send.mock.calls[0]
    if (first === undefined) throw new Error('missing attachment upload')
    const [input, init] = first
    const req = new Request(input, init)
    const target = new URL(req.url)
    expect(req.method).toBe('POST')
    expect(target.origin + target.pathname).toBe(
      'https://uploads.github.com/user-attachments/assets',
    )
    expect(Object.fromEntries(target.searchParams)).toEqual({
      name: 'a & b.png',
      content_type: 'image/png',
      repository_id: '42',
    })
    expect(req.headers.get('authorization')).toBe('Bearer t')
    expect(req.headers.get('content-type')).toBe('application/octet-stream')
    expect(req.redirect).toBe('manual')
    expect(new Uint8Array(await req.arrayBuffer())).toEqual(bytes)
    const config = { token: 'private', baseUrl: 'https://ghe.example/api/v3' } as GhConfig
    const refused = await new GhHost(new GitHubAccount(config), ctx()).serve(UPLOAD, bytes)
    expect(refused.reply.error).toContain('GitHub Enterprise Server')
    expect(send).toHaveBeenCalledTimes(1)
  })

  it.each([
    [307, 'redirect not followed'],
    [201, 'the server returned no valid asset URL'],
    [422, 'HTTP 422'],
    [404, 'attaching files requires write access to the repository'],
    [0, 'error connecting to uploads.github.com'],
  ] as const)('does not echo a failed upload (%i)', async (status, reason) => {
    const send = vi.spyOn(globalThis, 'fetch')
    if (status === 0) send.mockRejectedValue(new TypeError('secret'))
    else
      send.mockResolvedValue(
        Response.json({ url: 'https://other.example/secret', message: 'secret' }, { status }),
      )
    const host = new GhHost(new GitHubAccount({ token: 'secret' } as GhConfig), ctx())
    const result = await host.serve(UPLOAD, ENC.encode('content'))
    expect(result.reply).toEqual({ error: reason })
    expect(result.data).toBeUndefined()
    expect(send).toHaveBeenCalledTimes(1)
  })
})

// Twin of test_the_host_answers_the_clock_and_a_sleep_and_refuses_the_rest.
describe('the gh host', () => {
  it('answers the clock and a sleep, and refuses the rest', async () => {
    const host = new GhHost(account(new FakeTransport({})), ctx())
    const now = await host.serve({ op: 'now' }, new Uint8Array())
    expect(typeof now.reply.now).toBe('number')
    expect((await host.serve({ op: 'sleep', seconds: 0 }, new Uint8Array())).reply).toEqual({})
    expect(() => host.serve({ op: 'nope' }, new Uint8Array())).toThrow(
      /^gh: unknown host request nope$/,
    )
  })

  it('needs a transport that can make a raw call', async () => {
    const host = new GhHost(
      account({
        get: () => Promise.reject(new Error('unused')),
        request: () => Promise.reject(new Error('unused')),
      }),
      ctx(),
    )
    await expect(
      host.serve(
        { op: 'http', method: 'GET', path: '/x', params: [], headers: [] },
        new Uint8Array(),
      ),
    ).rejects.toThrow('gh: this transport cannot run gh')
  })
})

// Twin of test_a_file_option_refuses_a_value_that_is_no_path_or_no_workspace.
describe('readCliFile', () => {
  it('refuses a value that is no path, and a path outside a workspace', async () => {
    await expect(readCliFile(context(), true, '--body-file')).rejects.toThrow(
      /^--body-file expects a file$/,
    )
    await expect(readCliFile(context(), '/data/body.md', '--body-file')).rejects.toThrow(
      /^--body-file needs a workspace to read files from$/,
    )
  })

  it('words a missing file as gh does, and lets any other failure through', async () => {
    const ws = new Workspace({ '/data/': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      await ws.shell('mkdir -p /data/dir')
      const files = { ...context(), vfs: ws.vfs }
      await expect(readCliFile(files, '/data/absent.md', '--body-file')).rejects.toThrow(
        /^open \/data\/absent\.md: no such file or directory$/,
      )
      await expect(readCliFile(files, '/data/dir', '--body-file')).rejects.toThrow(/^\/data\/dir$/)
    } finally {
      await ws.close()
    }
  })
})

describe("gh's module on its first use", () => {
  it('is shared by commands started together, and an aborted one calls nothing', async () => {
    const { default: source } = await import('#mirage-gh-wasm')
    const module = source instanceof WebAssembly.Module ? source : await source()
    let arrive = (_module: WebAssembly.Module): void => undefined
    const compiling = new Promise<WebAssembly.Module>((resolve) => {
      arrive = resolve
    })
    let started = (): void => undefined
    const loading = new Promise<void>((resolve) => {
      started = resolve
    })
    const load = vi.fn(() => {
      started()
      return compiling
    })
    vi.doMock('#mirage-gh-wasm', () => ({ default: load, AHEAD: false }))
    vi.resetModules()
    const make = vi.spyOn(WebAssembly, 'instantiate')
    try {
      const cold = await import('./host.ts')
      const controller = new AbortController()
      const start = (signal?: AbortSignal) => {
        const transport = new FakeTransport({ a: 1 })
        const fields = signal === undefined ? ctx() : { ...ctx(), signal }
        return { transport, ran: cold.runLeaf('api', account(transport), [], ['/x'], fields) }
      }
      const stopped = start(controller.signal)
      const kept = [start(), start()]
      await loading
      controller.abort('stop')
      await expect(stopped.ran).rejects.toMatchObject({ name: 'AbortError', cause: 'stop' })
      arrive(module)
      for (const { transport, ran } of kept) {
        expect((await ran)?.[1].exitCode).toBe(0)
        expect(transport.calls).toEqual([['GET', '/x']])
      }
      expect(stopped.transport.calls).toEqual([])
      expect(make).toHaveBeenCalledTimes(1)
    } finally {
      make.mockRestore()
      vi.doUnmock('#mirage-gh-wasm')
      vi.resetModules()
    }
  }, 30_000)
})

describe('runLeaf', () => {
  it('runs a subcommand through the host call', async () => {
    const transport = new FakeTransport({
      data: { repository: { pullRequest: { number: 5, title: 't', state: 'OPEN', body: 'b' } } },
    })
    const [out] = await run(transport, 'pr view', ['5'])
    expect(out.split('\n')[0]).toBe('title:\tt')
    expect(transport.calls[0]).toEqual(['POST', 'graphql'])
  })

  it('surfaces a failed call as the error the leaf voice words', async () => {
    const transport = new FakeTransport(
      new GitHubApiError(
        'Not Found',
        404,
        '{"message": "Not Found"}',
        'https://api.github.com/graphql',
        { 'content-type': 'application/json' },
      ),
    )
    const [, io] = await run(transport, 'pr view', ['5'])
    expect(io.exitCode).toBe(1)
    expect(DEC.decode(io.stderr as Uint8Array)).toBe(
      'HTTP 404: Not Found (https://api.github.com/graphql)\n',
    )
  })

  it('surfaces a connection failure the same way', async () => {
    const transport = new FakeTransport(new GitHubConnectionError('no route'))
    const [, io] = await run(transport, 'pr view', ['5'])
    expect(DEC.decode(io.stderr as Uint8Array)).toBe('no route\n')
  })

  it('keeps a usage error in its own words', async () => {
    const transport = new FakeTransport({})
    const [, io] = await run(transport, 'repo delete', ['o/r'])
    expect(io.exitCode).toBe(1)
    expect(DEC.decode(io.stderr as Uint8Array)).toBe(
      '--yes required when not running interactively\n\nUsage:  gh repo delete [flags]\n',
    )
    expect(transport.calls).toEqual([])
  })

  it('keeps output printed before a jq failure', async () => {
    const transport = new FakeTransport({ a: 1 })
    const [out, io] = await run(transport, 'api', ['/x'], { jq: '.a, error("no")' })
    expect(out).toBe('1\n')
    expect(io.exitCode).toBe(1)
    expect(DEC.decode(io.stderr as Uint8Array)).toBe('error: no\n')
  })

  it('runs a leaf whose context carries no argv or env, for an install without a repo', async () => {
    const transport = new FakeTransport({ a: 1 })
    const result = await runLeaf(
      'api',
      new GitHubAccount({ token: 't' } as GhConfig, transport),
      [],
      ['/x'],
      {
        cwd: PathSpec.fromStrPath('/'),
        stdin: null,
        flags: { jq: '.a' },
        spec: new CommandSpec({ name: 'leaf' }),
      },
    )
    expect(DEC.decode(await materialize(result?.[0] ?? null))).toBe('1\n')
    expect(transport.calls).toEqual([['GET', '/x']])
  })

  it('lets a transport failure that is not GitHub answering through', async () => {
    await expect(run(new FakeTransport(new Error('boom')), 'api', ['/x'])).rejects.toThrow('boom')
  })

  it('refuses a jq program that does not compile before it prints', async () => {
    const transport = new FakeTransport({ a: 1 })
    const [out, io] = await run(transport, 'api', ['/x'], { jq: '.[' })
    expect([out, io.exitCode]).toEqual(['', 1])
    expect(DEC.decode(io.stderr as Uint8Array)).toBe(
      'jq: error: syntax error, unexpected end of file at <top-level>, line 1, column 2:\n' +
        '    .[\n     ^\njq: 1 compile error\n',
    )
  })

  it('warns on stderr and still succeeds', async () => {
    const issue = { __typename: 'Issue', number: 1, state: 'OPEN', title: 't' }
    const transport = new FakeTransport({
      data: { repository: { hasIssuesEnabled: true, issue } },
    })
    const [, io] = await run(transport, 'issue reopen', ['1'])
    expect(io.exitCode).toBe(0)
    expect(DEC.decode(io.stderr as Uint8Array)).toBe('! Issue o/r#1 (t) is already open\n')
  })

  it('stops --paginate on a next page it has already read', async () => {
    const transport = new PagingTransport(() => '/items?page=2')
    const [out, io] = await run(transport, 'api', ['/items'], { paginate: true })
    expect([io.exitCode, DEC.decode(await materialize(io.stderr))]).toEqual([
      1,
      'gh: next page repeats /items?page=2\n',
    ])
    expect(JSON.parse(out)).toEqual([
      { n: 1, pad: '' },
      { n: 2, pad: '' },
    ])
    expect(transport.calls).toBe(2)
  })

  it('holds --paginate pages to the workspace budget', async () => {
    const transport = new PagingTransport((n) => `/items?page=${String(n + 1)}`, 200_000)
    await expect(
      runWithMemory(new MemoryBudget(2_000_000, () => 0), () =>
        run(transport, 'api', ['/items'], { paginate: true }),
      ),
    ).rejects.toThrow(MemoryExhausted)
    expect(transport.calls).toBeLessThan(20)
  })

  it('stops graphql --paginate on a cursor it has already read', async () => {
    const transport = new FakeTransport({
      data: { viewer: { pageInfo: { hasNextPage: true, endCursor: 'c1' } } },
    })
    const query = 'query($endCursor: String) { viewer { pageInfo { hasNextPage endCursor } } }'
    const [, io] = await run(transport, 'api', ['graphql'], {
      paginate: true,
      raw_field: [`query=${query}`],
    })
    expect([io.exitCode, DEC.decode(await materialize(io.stderr))]).toEqual([
      1,
      'gh: next page repeats c1\n',
    ])
    expect(transport.calls.length).toBe(2)
  })

  it('counts empty --paginate pages toward the workspace budget', async () => {
    const transport = new PagingTransport(
      (n) => `/items?page=${String(n + 1)}&pad=${'x'.repeat(200)}`,
    )
    await expect(
      runWithMemory(new MemoryBudget(8192, () => 0), () =>
        run(transport, 'api', ['/items'], { paginate: true }),
      ),
    ).rejects.toThrow(MemoryExhausted)
    expect(transport.calls).toBeLessThan(200)
  })

  it('stops graphql --paginate on the cursor it was given', async () => {
    const transport = new FakeTransport({
      data: { viewer: { pageInfo: { hasNextPage: true, endCursor: 'c1' } } },
    })
    const query = 'query($endCursor: String) { viewer { pageInfo { hasNextPage endCursor } } }'
    const [, io] = await run(transport, 'api', ['graphql'], {
      paginate: true,
      raw_field: ['endCursor=c1', `query=${query}`],
    })
    expect([io.exitCode, DEC.decode(await materialize(io.stderr))]).toEqual([
      1,
      'gh: next page repeats c1\n',
    ])
    expect(transport.calls.length).toBe(1)
  })
})
