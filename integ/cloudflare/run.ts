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

import assert from 'node:assert/strict'
import { type ChildProcess, spawn } from 'node:child_process'
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { on, once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import {
  bindMount,
  compare,
  runCase,
  type Case,
  type ExecWorkspace,
} from '../runners/typescript/execution.ts'
import { requestBudget } from '../runners/typescript/request_budget.ts'
import { GWS_TOKEN, seedGwsWorld } from '../runners/typescript/adapters/gws.ts'
import {
  loadCases,
  loadTargets,
  seedFixture,
  seedMountRoot,
  type Target,
} from '../runners/typescript/harness.ts'

// The integ corpus on the Cloudflare host: the same cases and goldens the node
// battery runs, each line sent to a Cloudflare worker (workerd, through
// `wrangler dev`) over the server API, its mounts and CLIs built from a
// config the way the node adapters build their instances. A case that needs
// more of a workspace than its shell (sessions, policy checks, faults, stat
// checks, a node process's RSS) is skipped and counted.

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')
const cloudflare = resolve(root, '../typescript/packages/cloudflare')
const TOKEN = 'cloudflare-test-token'

// Keep the Hub port in sync with the CLI job. The hf goldens include its URL.
const FAKES = {
  'hf-hub': { port: 5086 },
  mail: { port: 5085, imapPort: 3143, smtpPort: 3025 },
  slack: { port: 5097 },
  linear: { port: 5094 },
  // Off CI's 5098, which a local github fake may already hold; no golden names it.
  github: { port: 5198, fixture: 'cli' },
  discord: { port: 5090 },
  trello: { port: 5095 },
  airtable: { port: 5101 },
  notion: { port: 5091 },
  tavily: { port: 5111 },
  hubspot: { port: 5113 },
  gws: { port: 19999 },
}
// The mcp CLI's fake, a process of its own as CI runs it.
const MCP_PORT = 5110

type Config = Record<string, unknown>

// How long the Cloudflare worker may take over one request: past the corpus's
// slowest line, a 300,000-pass shell loop that takes over two minutes on a
// CI runner, and short of the five minutes Node's fetch waits for headers,
// as the shell route answers once its line ends. A line that hangs the
// worker, or a worker that never built (wrangler dev holds a request until
// one does), then fails the run rather than holding it to the job's limit.
const ANSWER_MS = 280_000

/** The Cloudflare worker left a request unanswered past its limit. */
class NoAnswer extends Error {}

/** A fetch our limit ended, or Node's own wait for headers or a body. */
function timedOut(e: unknown): boolean {
  if (e instanceof DOMException && e.name === 'TimeoutError') return true
  const code = (e as { cause?: { code?: unknown } } | null)?.cause?.code
  return code === 'UND_ERR_HEADERS_TIMEOUT' || code === 'UND_ERR_BODY_TIMEOUT'
}

/** A request of the Cloudflare worker's, failing once it has not answered in `ms`. */
async function cloudflareFetch(
  url: string,
  init: RequestInit = {},
  ms = ANSWER_MS,
): Promise<Response> {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(ms) })
  } catch (e) {
    if (timedOut(e)) {
      throw new NoAnswer(`${url}: the Cloudflare worker did not answer in ${String(ms / 1000)} s`, {
        cause: e,
      })
    }
    throw e
  }
}

/** A fresh id per open, the shape the adapters' `runId` has. */
function runId(): string {
  return randomUUID().replace(/-/g, '').slice(0, 8)
}

function env(name: string): string {
  const value = process.env[name] ?? ''
  if (value === '') throw new Error(`the Cloudflare battery needs ${name}`)
  return value.replace(/\/+$/, '')
}

async function reset(url: string, body?: unknown): Promise<void> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  if (!response.ok) throw new Error(`${url} answered ${String(response.status)}`)
}

/**
 * The mounts a target names, `ram` ones as they are and the rest by `build`,
 * each under the mode the target gives it.
 */
function mounts(target: Target, build: (m: Target['mounts'][number]) => Config): Config {
  return Object.fromEntries(
    target.mounts.map((m) => [
      m.path,
      {
        ...(m.vfs === 'ram' ? { vfs: 'ram' } : { vfs: m.vfs, config: build(m) }),
        ...(m.mode !== undefined ? { mode: m.mode } : {}),
      },
    ]),
  )
}

/** The CLIs the workspace itself carries, which reach no service. */
function localClis(target: Target): Config {
  const names = (target.clis ?? []).filter((name) =>
    ['git', 'office', 'officecli', 'pdfinfo', 'pdftotext'].includes(name),
  )
  return names.length === 0
    ? {}
    : {
        tools: Object.fromEntries(names.map((name) => [name, { source: { cli: name } }])),
      }
}

/** A fake's base scoped to a run of its own, through its `/_run/<id>` segment. */
async function scopedRun(name: string, body: unknown = {}): Promise<string> {
  const scoped = `${env(name)}/_run/${runId()}`
  await reset(`${scoped}/reset`, body)
  return scoped
}

// The credential the `gh` install rides: the fixed token, or, for a target
// with `auth: 'app'`, a GitHub App installation whose key is PKCS#1, as
// GitHub downloads one, made here and signed with inside the Worker. The
// fake checks a JWT's shape, not its signature.
function ghCredential(target: Target): Record<string, unknown> {
  if (target.auth !== 'app') return { token: 'ghp-integ' }
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  })
  return { app: { app_id: 1, private_key: privateKey, installation_id: 1 } }
}

// Keep the simulator recorder on the same run and tenant as the mount.
type Opened = Config & { simulator?: string }

const OPENERS: Record<string, (target: Target) => Promise<Opened>> = {
  'hf-hub': async (target) => {
    const endpoint = env('HF_HUB_URL')
    const token = `integ-hfhub-${runId()}`
    await reset(`${endpoint}/reset`, { tenants: [token], fixture: 'v1' })
    return {
      simulator: `${endpoint}?_tenant=${token}`,
      mounts: mounts(target, (m) => ({
        repo_id: m.repo,
        token,
        endpoint,
        ...(m.prefix !== undefined ? { key_prefix: m.prefix } : {}),
      })),
      ...(target.clis?.includes('hf') === true
        ? { tools: { hf: { source: { cli: 'hf' }, config: { token, endpoint } } } }
        : {}),
    }
  },
  email: async (target) => {
    const base = env('MAIL_URL')
    const imap = new URL(env('MAIL_IMAP_URL'))
    const smtp = new URL(env('MAIL_SMTP_URL'))
    const password = runId()
    await reset(`${base}/_run/${password}/reset`, {
      tenants: ['integ', 'alpha', 'beta'],
      ...(target.mail !== undefined
        ? { extras: { manifest: target.mail.replace(/^email\//, '') } }
        : {}),
    })
    const account = (username: string): Config => ({
      imap_host: imap.hostname,
      imap_port: Number(imap.port),
      smtp_host: smtp.hostname,
      smtp_port: Number(smtp.port),
      username,
      password,
      use_ssl: false,
      trash_folder: 'Trash',
    })
    const installs: Record<string, string> = {
      himalaya: 'integ@example.com',
      h1: 'alpha@example.com',
      h2: 'beta@example.com',
    }
    return {
      mounts: mounts(target, () => ({ ...account('integ@example.com'), max_messages: 200 })),
      tools: Object.fromEntries(
        (target.clis ?? []).map((name) => {
          const user = installs[name]
          if (user === undefined) throw new Error(`email target: unknown cli ${name}`)
          return [name, { source: { cli: 'himalaya' }, config: account(user) }]
        }),
      ),
    }
  },
  slack: async (target) => {
    const base = env('SLACK_URL')
    const workspace = `integ-${runId()}`
    await reset(`${base}/reset`, { tenants: [workspace], fixture: target.dataset ?? 'v1' })
    const auth = {
      token: `xoxb-${workspace}`,
      search_token: `xoxp-${workspace}`,
      base_url: `${base}/api`,
    }
    return {
      simulator: `${base}?_tenant=${workspace}`,
      mounts: mounts(target, (m) => ({ ...(m.config ?? {}), ...auth })),
      ...(target.clis?.includes('slack') === true
        ? { tools: { slack: { source: { cli: 'slack' }, config: auth } } }
        : {}),
    }
  },
  // RAM mounts, and git on them: nothing to reach.
  '': (target) =>
    Promise.resolve({
      mounts: mounts(target, () => ({})),
      ...localClis(target),
      ...(target.system_time !== undefined ? { system_time: target.system_time } : {}),
    }),
  github: async (target) => {
    const base = await scopedRun('GITHUB_URL', { fixture: 'cli' })
    return {
      simulator: base,
      mounts: mounts(target, () => ({})),
      tools: {
        gh: {
          source: { cli: 'gh' },
          config: {
            ...ghCredential(target),
            base_url: base,
            repo: 'integ/repo-cli',
            // Use a non-default branch to catch accidental fallback.
            branch: 'dev',
          },
        },
      },
    }
  },
  discord: async (target) => {
    const base = env('DISCORD_URL')
    await reset(`${base}/reset`, { fixture: target.dataset ?? 'v1' })
    const auth = { token: 'integ-bot-token', base_url: `${base}/api/v10` }
    return {
      mounts: mounts(target, (m) => ({ ...(m.config ?? {}), ...auth })),
      ...(target.clis?.includes('discord') === true
        ? { tools: { discord: { source: { cli: 'discord' }, config: auth } } }
        : {}),
    }
  },
  trello: async (target) => {
    const base = env('TRELLO_URL')
    await reset(`${base}/reset`)
    const auth = { api_key: 'integ-key', api_token: 'integ-token', base_url: base }
    return {
      simulator: base,
      mounts: mounts(target, () => ({})),
      tools: {
        trello: { source: { cli: 'trello' }, config: { ...auth, ...target.trello_scope } },
      },
    }
  },
  airtable: async (target) => {
    const simulator = await scopedRun('AIRTABLE_URL')
    const base = `${simulator}/v0`
    // maxReadRecords sits below the fixture's 25-record Backlog, as on node.
    const bounds = { max_read_records: 20, requests_per_second: 50 }
    const token = 'patIntegFullAccess.fake'
    return {
      simulator,
      mounts: mounts(target, (m) => ({
        token,
        base_url: base,
        ...(m.base_ids !== undefined ? { base_ids: m.base_ids } : {}),
        ...bounds,
      })),
      ...(target.clis?.includes('airtable') === true
        ? {
            tools: {
              airtable: {
                source: { cli: 'airtable' },
                config: {
                  token,
                  base_url: base,
                  base_ids: ['appRoadmapBase001', 'appOpsFinance0002'],
                  ...bounds,
                },
              },
            },
          }
        : {}),
    }
  },
  notion: async (target) => {
    // One fixed token, as on node.
    const token = 'integ-test'
    const base = await scopedRun('NOTION_URL', { tenants: [token] })
    const auth = { api_key: token, base_url: `${base}/v1` }
    return {
      simulator: `${base}?_tenant=${token}`,
      mounts: mounts(target, () => auth),
      ...(target.clis?.includes('ntn') === true
        ? { tools: { ntn: { source: { cli: 'ntn' }, config: auth } } }
        : {}),
    }
  },
  mcp: (target) => {
    const url = env('MCP_URL')
    const auth =
      target.mounts[0]?.config?.auth ??
      (target.cli_door === 'yaml'
        ? { type: 'header', name: 'X-Api-Key', token: 'integ-token' }
        : { type: 'bearer', token: 'integ-token' })
    return Promise.resolve({
      mounts: mounts(target, (m) => ({
        url,
        auth: { type: 'bearer', token: 'integ-token' },
        ...m.config,
      })),
      tools: Object.fromEntries(
        (target.clis ?? []).map((name) => [
          name,
          {
            source: { mcp: name === 'public' ? `${url}/public` : url },
            interfaces: { cli: true, mcp: false },
            config: name === 'public' ? {} : { auth },
          },
        ]),
      ),
    })
  },
  // The Tavily fake answers from canned rows and writes nothing, so there is
  // no world to reset; the key is the one it accepts.
  tavily: async (target) => {
    const config = { api_key: 'tvly-integ-key', base_url: env('TAVILY_URL') }
    return {
      mounts: mounts(target, () => ({})),
      ...(target.clis?.includes('tvly') === true
        ? { tools: { tvly: { source: { cli: 'tvly' }, config } } }
        : {}),
    }
  },
  hubspot: async (target) => {
    const config = { token: 'pat-integ', base_url: env('HUBSPOT_URL') }
    return {
      mounts: mounts(target, () => ({})),
      ...(target.clis?.includes('hubspot') === true
        ? { tools: { hubspot: { source: { cli: 'hubspot' }, config } } }
        : {}),
    }
  },
  gws: async (target) => {
    const { base, folderIds } = await seedGwsWorld(target)
    const auth = {
      client_id: 'integ',
      client_secret: 'integ',
      refresh_token: GWS_TOKEN,
      api_base: base,
    }
    const scope = target.cli_scope
    return {
      simulator: base,
      mounts: mounts(target, (m) =>
        m.vfs === 'gdrive' ? { ...auth, folder_id: folderIds[m.path] } : auth,
      ),
      ...(target.clis?.includes('gws') === true
        ? {
            tools: {
              gws: {
                source: { cli: 'gws' },
                config: {
                  ...auth,
                  ...(scope !== undefined ? { folder_id: folderIds[scope] } : {}),
                },
              },
            },
          }
        : {}),
    }
  },
  linear: async (target) => {
    const origin = env('LINEAR_URL')
    await reset(`${origin}/reset`)
    const auth = { api_key: 'integ-key', base_url: `${origin}/graphql` }
    const tools: Config = {}
    if (target.clis?.includes('linear') === true)
      tools.linear = { source: { cli: 'linear' }, config: auth }
    if (target.clis?.includes('tracker') === true) {
      tools.tracker = {
        source: { graphql: readFileSync(join(root, 'tools/graphql/team-issues.graphql'), 'utf8') },
        config: { base_url: auth.base_url, headers: { Authorization: auth.api_key } },
      }
    }
    return { simulator: origin, mounts: mounts(target, () => ({})), tools }
  },
}

// Cases whose object outgrows a Worker's 128 MB, where jq or awk refuses it as
// it refuses one past a workspace's max_memory: they pass only with that refusal.
const OVER_ISOLATE_MEMORY = new Set([
  'jq_from_entries_builds_a_large_object',
  'jq_del_of_every_key',
  'awk_a_large_array_leaves_the_next_stream_whole',
])
// Like cold request counts, these reads need a size unknown until first read.
const COLD_SIZE = new Set([
  'notion_head_does_not_populate_render_cache',
  'notion_unknown_size_find_direct_and_walk',
  'notion_grep_early_then_full_read',
  'sz_notion_page_json_is_size_unknown_until_read',
  'g_native_tree_walk_sizes_from_the_read',
])

function needsMore(c: Case): boolean {
  return (
    c.check !== undefined ||
    c.answer !== undefined ||
    c.faults !== undefined ||
    c.read !== undefined ||
    c.mount_capacity !== undefined ||
    c.scenario !== undefined ||
    c.expect.rss !== undefined
  )
}

/**
 * Put each session a case names under the profile it gives, creating the
 * session first when the workspace has none by that id. The profile goes
 * as the case states it: a parsed profile does not read back as one.
 */
async function applyProfiles(
  base: string,
  id: string,
  profiles: Record<string, unknown>,
): Promise<void> {
  const auth = { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` }
  const sessions = `${base}/v1/workspaces/${id}/sessions`
  for (const [sid, profile] of Object.entries(profiles)) {
    const { items: listed } = (await (
      await cloudflareFetch(sessions, { headers: auth })
    ).json()) as {
      items: { session_id: string }[]
    }
    if (!listed.some((s) => s.session_id === sid)) {
      const created = await cloudflareFetch(sessions, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({ session_id: sid }),
      })
      if (created.status !== 201) throw new Error(`session ${sid}: ${await created.text()}`)
    }
    const set = await cloudflareFetch(`${sessions}/${encodeURIComponent(sid)}`, {
      method: 'PATCH',
      headers: auth,
      body: JSON.stringify({ profile }),
    })
    if (!set.ok) throw new Error(`session ${sid} profile: ${await set.text()}`)
  }
}

function unsupported(name: string): never {
  throw new Error(`a Cloudflare workspace over the API has no ${name} here`)
}

/** A workspace on the Cloudflare worker, its lines sent over the server API. */
function cloudflareWorkspace(base: string, id: string): ExecWorkspace {
  const enc = new TextEncoder()
  const shell: ExecWorkspace['shell'] = async (command, opts) => {
    const request = JSON.stringify({ command })
    const init: RequestInit =
      opts?.stdin === undefined
        ? { body: request, headers: { 'Content-Type': 'application/json' } }
        : (() => {
            const form = new FormData()
            form.append('request', new Blob([request], { type: 'application/json' }))
            form.append('stdin', new Blob([opts.stdin as Uint8Array<ArrayBuffer>]))
            return { body: form }
          })()
    const query =
      opts?.sessionId === undefined ? '' : `?session_id=${encodeURIComponent(opts.sessionId)}`
    const response = await cloudflareFetch(`${base}/v1/workspaces/${id}/shell${query}`, {
      ...init,
      method: 'POST',
      headers: {
        ...(init.headers as Record<string, string> | undefined),
        Authorization: `Bearer ${TOKEN}`,
      },
    })
    const text = await response.text()
    let answer: {
      stdout?: string
      stderr?: string
      exit_code?: number
      error?: { message?: string }
    }
    try {
      answer = JSON.parse(text) as typeof answer
    } catch {
      // workerd answers in plain text when it ends the isolate.
      throw new Error(`${command}: ${String(response.status)} ${text.slice(0, 300)}`)
    }
    if (!response.ok)
      throw new Error(`${command}: ${String(response.status)} ${String(answer.error?.message)}`)
    return {
      stdout: enc.encode(answer.stdout ?? ''),
      stderr: enc.encode(answer.stderr ?? ''),
      exitCode: answer.exit_code ?? -1,
    } as Awaited<ReturnType<ExecWorkspace['shell']>>
  }
  // A document a case reads, or puts at `path` for its session's shell to find.
  const document = async (
    kind: 'vfs' | 'skill',
    path: string | undefined,
    sessionId: string | undefined,
  ): Promise<string> => {
    const scope = sessionId === undefined ? '' : `/sessions/${encodeURIComponent(sessionId)}`
    const response = await cloudflareFetch(`${base}/v1/workspaces/${id}${scope}/${kind}-md`, {
      method: path === undefined ? 'GET' : 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
      ...(path === undefined ? {} : { body: JSON.stringify({ path }) }),
    })
    const text = await response.text()
    if (!response.ok)
      throw new Error(`${kind}-md ${path ?? ''}: ${String(response.status)} ${text}`)
    return text
  }
  return {
    shell,
    vfs: { records: [] },
    env: {},
    dispatch: () => unsupported('dispatch'),
    cache: { clear: () => unsupported('cache') },
    mounts: () => unsupported('mounts'),
    createSession: () => unsupported('sessions'),
    listSessions: () => [],
    setSessionProfile: () => unsupported('sessions'),
    vfsMd: (path?: string, options?: { sessionId?: string }) =>
      document('vfs', path, options?.sessionId),
    skillMd: (path?: string, options?: { sessionId?: string }) =>
      document('skill', path, options?.sessionId),
    decisions: { pending: () => [], answer: () => unsupported('decisions') },
    explain: () => unsupported('explain'),
    close: async () => {
      await cloudflareFetch(`${base}/v1/workspaces/${id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${TOKEN}` },
      })
    },
  } as unknown as ExecWorkspace
}

async function codeReply(
  client: Client,
  name: 'code_execute' | 'code_wait',
  args: Config,
  failed = false,
): Promise<string> {
  const reply = await client.callTool({ name, arguments: args })
  assert.equal(reply.isError === true, failed, JSON.stringify(reply))
  assert.equal(reply.structuredContent, undefined, JSON.stringify(reply))
  assert(Array.isArray(reply.content) && reply.content.length === 1)
  const [item] = reply.content
  assert(item?.type === 'text' && typeof item.text === 'string')
  return item.text
}

async function yieldedCode(
  client: Client,
  args: Config,
  output: string,
  previews?: string[],
): Promise<string> {
  const reply = await client.callTool(
    { name: 'code_execute', arguments: args },
    undefined,
    previews ? { onprogress: ({ message }) => previews.push(message ?? '') } : undefined,
  )
  const cell = (reply.structuredContent as { cell_id?: string } | undefined)?.cell_id
  assert(cell, JSON.stringify(reply))
  assert.deepEqual(reply.content, [
    { type: 'text', text: `Script running with cell ID ${cell}\n${output}` },
  ])
  return cell
}

async function checkCodeLimits(client: Client): Promise<void> {
  const execute = (code: string) => codeReply(client, 'code_execute', { code })
  assert.equal(
    await execute(
      'print(await list_items())\ntry:\n    await fail_always()\nexcept RuntimeError as e:\n    print(e)',
    ),
    'apple\nbanana\nboom\n',
  )
  const cases = {
    CONCURRENT_CALLS_EXCEEDED: 'await asyncio.gather(list_items(), list_items())',
    TOTAL_CALLS_EXCEEDED: 'for i in range(3): await list_items()',
    REQUEST_BYTES_EXCEEDED: "await echo_query(query='π' * 80)",
    TOTAL_REQUEST_BYTES_EXCEEDED: "for i in range(2): await echo_query(query='x' * 100)",
    RESPONSE_BYTES_EXCEEDED: 'await repeat_x(count=1500)',
    TOTAL_RESPONSE_BYTES_EXCEEDED: 'for i in range(2): await repeat_x(count=700)',
  }
  for (const [reason, call] of Object.entries(cases)) {
    const result = await execute(
      `import asyncio\ntry:\n    ${call}\nexcept RuntimeError:\n    print('caught')`,
    )
    assert(
      result.startsWith('caught\n') && result.includes(`: ${reason} (`),
      `${reason}: ${result}`,
    )
    assert(
      result.includes(reason.includes('RESPONSE') ? 'response was withheld' : 'Call never started'),
      result,
    )
  }
  assert.equal(await execute('print(await list_items())'), 'apple\nbanana\n')
}

async function checkCodeCells(
  client: Client,
  workspace: string,
  headers: Record<string, string>,
): Promise<void> {
  const execute = (code: string) => codeReply(client, 'code_execute', { code })
  assert.equal(
    await execute(
      [
        "hit = (await tool_search(query='list_items', limit=1))['tools'][0]",
        "print(hit in ALL_TOOLS, 'inputSchema' in hit, hit['annotations']['readOnlyHint'])",
        "print('mcp__demo__add_item' in [t['name'] for t in ALL_TOOLS])",
        "try:\n    await mcp__demo__add_item(name='denied')\nexcept NameError:\n    print('hidden')",
        'failed = await mcp__demo__fail_always()',
        "print(failed['isError'], failed['content'][0]['text'])",
        "store('catalog', hit['name'])",
        'exit()',
        "print('unreachable')",
      ].join('\n'),
    ),
    'True True True\nFalse\nhidden\nTrue boom\n',
  )
  assert.equal(await execute("print(load('catalog'))"), 'mcp__demo__list_items\n')
  const code = [
    "matches = await tool_search(query='list_items')",
    "name = matches['tools'][0]['name']",
    'notify(name)',
    'yield_control()',
    'reply = await tools[name]()',
    "notify('catalog loaded')",
    "print(reply['content'][0]['text'])",
  ].join('\n')
  const previews: string[] = []
  const cell = await yieldedCode(
    client,
    { code },
    '[Notification] mcp__demo__list_items\n',
    previews,
  )
  assert.deepEqual(previews, ['[Notification] mcp__demo__list_items'])
  assert.equal(
    await codeReply(client, 'code_wait', { cell_id: cell }),
    'Script completed\n[Notification] catalog loaded\napple\nbanana\n',
  )
  assert.equal(
    await codeReply(client, 'code_wait', { cell_id: cell }, true),
    'code_wait: cell not found\n',
  )
  const failure = await codeReply(
    client,
    'code_execute',
    { code: "notify('starting')\nraise ValueError('bad input')" },
    true,
  )
  assert(
    failure.startsWith('[Notification] starting\n') && failure.includes('ValueError: bad input'),
    failure,
  )
  const limited = await yieldedCode(
    client,
    { code: "print('abcdefgh')\nyield_control()\nprint('123456')", max_output_tokens: 1 },
    'abcd\n[Code Mode output truncated, 5 bytes omitted]\n',
  )
  assert.equal(
    await codeReply(client, 'code_wait', { cell_id: limited, max_tokens: 1 }),
    'Script completed\n1234\n[Code Mode output truncated, 3 bytes omitted]\n',
  )
  const pending = await yieldedCode(
    client,
    { code: 'while True:\n    await mcp__demo__list_items()', yield_time_ms: 0 },
    '',
  )
  assert.equal(
    await codeReply(client, 'code_wait', { cell_id: pending, terminate: true }),
    'Script terminated\n',
  )
  assert.equal(
    await codeReply(client, 'code_wait', { cell_id: pending }, true),
    'code_wait: cell not found\n',
  )
  // Neither another session nor a new session with its old ID inherits the key.
  for (let i = 0; i < 2; i++) {
    const another = await cloudflareFetch(`${workspace}/sessions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ session_id: 'other' }),
    })
    assert.equal(another.status, 201, await another.text())
    const isolated = await cloudflareFetch(`${workspace}/tools/code_execute?session_id=other`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ code: "print(load('catalog'))\nstore('catalog', 'private')" }),
    })
    assert.deepEqual(await isolated.json(), { text: 'None\n', is_error: false })
    const closed = await cloudflareFetch(`${workspace}/sessions/other`, {
      method: 'DELETE',
      headers,
    })
    assert.equal(closed.status, 200, await closed.text())
  }
  assert.equal(await execute("print(load('catalog'))"), 'mcp__demo__list_items\n')
}

/** A remote agent reaches the demo server only through the Worker's Monty sandbox. */
async function checkCodeMode(base: string): Promise<void> {
  const headers = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }
  const create = (id: string, config: Config) =>
    cloudflareFetch(`${base}/v1/workspaces`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ id, config }),
    })
  const refused = await create(`integ-js-${runId()}`, {
    mounts: {},
    mode: 'exec',
    machines: { js: { provider: 'in_process', runtime: 'quickjs' } },
  })
  assert.equal(refused.status, 400)
  assert.match(await refused.text(), /runtime 'quickjs' does not run on Cloudflare/)
  for (const code_mode of ['codex', 'claude_code']) {
    const id = `integ-code-${runId()}`
    const created = await create(id, {
      mounts: {},
      mode: 'exec',
      machines: { py: { provider: 'in_process', runtime: 'monty' } },
      code_mode,
      ...(code_mode === 'codex'
        ? {
            profiles: { guest: { commands: { demo: { add_item: 'deny' } } } },
            profile: 'guest',
          }
        : {
            code_mode_limits: {
              max_calls: 2,
              max_concurrent_calls: 1,
              max_request_bytes: 128,
              max_total_request_bytes: 150,
              max_response_bytes: 1024,
              max_total_response_bytes: 1240,
            },
          }),
      tools: {
        demo: {
          source: { mcp: env('MCP_URL') },
          interfaces: { cli: false, mcp: false, code_mode: true },
          config: { auth: { type: 'bearer', token: 'integ-token' } },
        },
      },
    })
    assert.equal(created.status, 201, await created.text())
    const client = new Client({ name: 'mirage-integ', version: '1' })
    try {
      const workspace = `${base}/v1/workspaces/${id}`
      const transport = new StreamableHTTPClientTransport(new URL(`${workspace}/mcp`), {
        requestInit: { headers },
      })
      await client.connect(transport as Transport)
      const { tools } = await client.listTools()
      const names = tools.map((tool) => tool.name)
      assert(names.includes('code_execute') && names.includes('code_wait'))
      assert(!names.some((name) => name.startsWith('mcp__demo__') || name === 'list_items'))
      if (code_mode === 'codex') await checkCodeCells(client, workspace, headers)
      else await checkCodeLimits(client)
    } finally {
      await client.close()
      await cloudflareWorkspace(base, id).close()
    }
  }
}

function servicesFor(targets: Target[]): { fakes: Config; mcp: boolean } {
  const names = new Set(targets.map(({ service }) => (service === 'email' ? 'mail' : service)))
  return {
    fakes: Object.fromEntries(Object.entries(FAKES).filter(([name]) => names.has(name))),
    mcp: names.has('mcp'),
  }
}

/** The fakes' launcher, its announced URLs put in this process's env. */
async function startFakes(dir: string, fakes: Config): Promise<ChildProcess> {
  const config = join(dir, 'fakes.json')
  writeFileSync(config, JSON.stringify(fakes))
  const child = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      join(root, '../world/typescript/src/cli.ts'),
      'launch',
      '--config',
      config,
      '--fixture-root',
      join(root, 'fixtures'),
    ],
    {
      cwd: root,
      stdio: ['ignore', 'pipe', 'inherit'],
    },
  )
  const lines = createInterface({ input: child.stdout! })
  const wanted = new Set(
    Object.keys(fakes).map((name) => `${name.toUpperCase().replaceAll('-', '_')}_URL`),
  )
  if ('mail' in fakes) {
    wanted.add('MAIL_IMAP_URL')
    wanted.add('MAIL_SMTP_URL')
  }
  // Only this child's announcements count: a URL already exported names
  // another run's fake.
  for await (const line of lines) {
    const at = line.indexOf('=')
    if (at > 0) {
      process.env[line.slice(0, at)] = line.slice(at + 1)
      wanted.delete(line.slice(0, at))
    }
    if (wanted.size === 0) return child
  }
  child.kill()
  throw new Error(`the fakes exited before announcing ${[...wanted].join(', ')}`)
}

/** The mcp CLI's fake, its URL put in this process's env. */
async function startMcp(): Promise<ChildProcess> {
  const child = spawn(
    process.execPath,
    ['--import', 'tsx', join(root, 'server/mcp/main.ts'), '--port', String(MCP_PORT)],
    { cwd: root, stdio: ['ignore', 'pipe', 'inherit'] },
  )
  for await (const line of createInterface({ input: child.stdout! })) {
    if (!line.startsWith('MCP_URL=')) continue
    process.env.MCP_URL = `http://127.0.0.1:${String(MCP_PORT)}/mcp`
    return child
  }
  child.kill()
  throw new Error('the mcp fake exited before announcing its URL')
}

/**
 * Whether a session's inline permissions layer onto the target's default
 * profile, as a node workspace layers them. The API names a session's
 * profile and takes no inline document, so such a target stays on node.
 */
function layersSessions(t: Target): boolean {
  const base = t.profile ?? ('default' in (t.profiles ?? {}) ? 'default' : undefined)
  return (
    base !== undefined &&
    Object.values(t.sessions ?? {}).some(
      (spec) => typeof spec === 'object' && spec !== null && Object.keys(spec).length > 0,
    )
  )
}

/**
 * Whether the battery runs a target here: a service it opens, or RAM mounts
 * alone, with no secrets channel and no policy program on Pyodide, which a
 * Workers isolate cannot load.
 */
function runsHere(t: Target): boolean {
  if (layersSessions(t)) return false
  if (t.service !== undefined) return OPENERS[t.service] !== undefined
  return (
    t.mounts.every((m) => m.vfs === 'ram' && (m.backend ?? 'memory') === 'memory') &&
    t.secrets === undefined &&
    !JSON.stringify(t.profiles ?? {}).includes('"runtime":"pyodide"')
  )
}

type Group = 'ram' | 'gdrive' | 'gdrive-folder' | 'rest'

const GROUPS: Group[] = ['ram', 'gdrive', 'gdrive-folder', 'rest']

function groupOf(target: Target): Group {
  switch (target.id) {
    case 'ram':
    case 'gdrive':
    case 'gdrive-folder':
      return target.id
    default:
      return 'rest'
  }
}

function selectTargets(runnable: Target[], args: string[]): Target[] {
  let targets: Target[]
  if (args[0] === '--group') {
    const group = args[1]
    if (args.length !== 2) throw new Error('--group needs exactly one group name')
    switch (group) {
      case 'ram':
      case 'gdrive':
      case 'gdrive-folder':
      case 'rest':
        targets = runnable.filter((target) => groupOf(target) === group)
        break
      default:
        throw new Error(`unknown Cloudflare group: ${String(group)}`)
    }
  } else {
    const unknown = args.filter((id) => !runnable.some((target) => target.id === id))
    if (unknown.length > 0)
      throw new Error(`the Cloudflare host runs no target ${unknown.join(', ')}`)
    targets = runnable.filter((target) => args.length === 0 || args.includes(target.id))
  }
  if (targets.length === 0) throw new Error('the Cloudflare selection contains no targets')
  return targets
}

/**
 * The selections that run side by side, each on a worker of its own: one a
 * `--group` when the arguments are groups and nothing else, otherwise the
 * one selection the arguments are.
 */
function lanes(args: string[]): string[][] {
  const groups = args.filter((_, at) => at % 2 === 1)
  const paired =
    args.length > 2 &&
    args.length % 2 === 0 &&
    args.every((arg, at) => at % 2 === 1 || arg === '--group')
  if (!paired) return [args]
  if (new Set(groups).size !== groups.length) throw new Error('a Cloudflare group is named twice')
  return groups.map((group) => ['--group', group])
}

function plan(
  runnable: Target[],
  cases: Case[],
  args: string[],
): { target: Target; cases: Case[] }[] {
  return selectTargets(runnable, args).map((target) => ({
    target,
    cases: cases.filter((c) => c.targets.includes(target.id)),
  }))
}

function checkGroups(runnable: Target[], cases: Case[]): void {
  assert.deepEqual(selectTargets(runnable, []), runnable)
  assert.deepEqual(servicesFor(runnable), { fakes: FAKES, mcp: true })
  assert.deepEqual(servicesFor(selectTargets(runnable, ['ram'])), { fakes: {}, mcp: false })
  assert.deepEqual(servicesFor(selectTargets(runnable, ['ram', 'gdrive'])), {
    fakes: { gws: FAKES.gws },
    mcp: false,
  })
  assert.deepEqual(servicesFor(selectTargets(runnable, ['cli-mcp'])), { fakes: {}, mcp: true })
  assert.deepEqual(
    selectTargets(runnable, ['gdrive-folder', 'ram']),
    runnable.filter((target) => target.id === 'ram' || target.id === 'gdrive-folder'),
  )
  for (const args of [
    ['--group'],
    ['--group', ''],
    ['--group', 'unknown'],
    ['--group', 'ram', 'gdrive'],
    ['--group', 'ram', '--group', 'rest'],
    ['unknown'],
  ]) {
    assert.throws(() => selectTargets(runnable, args))
  }
  assert.throws(() =>
    selectTargets(
      runnable.filter((target) => target.id !== 'ram'),
      ['--group', 'ram'],
    ),
  )
  assert.throws(() => selectTargets([], []))
  assert.deepEqual(lanes([]), [[]])
  assert.deepEqual(lanes(['ram', 'gdrive']), [['ram', 'gdrive']])
  assert.deepEqual(lanes(['--group', 'ram']), [['--group', 'ram']])
  assert.deepEqual(lanes(['--group', 'ram', '--group', 'rest']), [
    ['--group', 'ram'],
    ['--group', 'rest'],
  ])
  assert.throws(() => lanes(['--group', 'ram', '--group', 'ram']))
  const targetIds = new Set<string>()
  const inventory = new Map<string, string[]>()
  for (const group of GROUPS) {
    const selected = plan(runnable, cases, ['--group', group])
    let executable = 0
    let skipped = 0
    for (const { target, cases: targetCases } of selected) {
      assert(!targetIds.has(target.id), `target occurs in multiple groups: ${target.id}`)
      targetIds.add(target.id)
      inventory.set(
        target.id,
        targetCases.map((c) => c.id),
      )
      executable += targetCases.filter((c) => !needsMore(c)).length
      skipped += targetCases.filter(needsMore).length
    }
    assert(executable > 0, `Cloudflare group ${group} has no executable cases`)
    console.log(
      `${group}: ${String(selected.length)} targets, ${String(executable)} executable, ${String(skipped)} skipped`,
    )
  }
  assert.deepEqual(targetIds, new Set(runnable.map((target) => target.id)))
  for (const target of runnable) {
    assert.deepEqual(
      inventory.get(target.id),
      cases.filter((c) => c.targets.includes(target.id)).map((c) => c.id),
      `Cloudflare group changes the ordered case inventory for ${target.id}`,
    )
  }
  console.log(
    'Cloudflare groups: disjoint and exhaustive targets and ordered cases; default selection unchanged',
  )
}

/** The port Wrangler bound when asked to listen on port zero. */
async function workerAddress(child: ChildProcess, signal: AbortSignal): Promise<string> {
  for await (const [message] of on(child, 'message', { signal, close: ['exit'] })) {
    if (typeof message !== 'string') continue
    const { event, port } = JSON.parse(message) as { event: string; port: number }
    if (event !== 'DEV_SERVER_READY') continue
    assert(
      Number.isInteger(port) && port > 0 && port <= 65535,
      'Wrangler announced an invalid port',
    )
    return `http://127.0.0.1:${String(port)}`
  }
  throw new Error('the Cloudflare worker exited before announcing its address')
}

/**
 * The address of the Cloudflare test worker, started under `wrangler dev`.
 * The worker keeps its D1 database and Durable Objects under `state`: two
 * workers side by side would share Wrangler's default directory. Its
 * inspector takes any free port. Wrangler otherwise looks for a free one
 * from 9229 up before it builds and binds it after, so two workers started
 * together chose the same port and the second ended on `Address already in
 * use`. The child joins `started` as it starts, so the run ends every worker
 * it started, whether or not that worker ever answered.
 */
async function startCloudflare(state: string, started: ChildProcess[]): Promise<string> {
  const child = spawn(
    join(cloudflare, 'node_modules/.bin/wrangler'),
    [
      'dev',
      'tests/corpus.ts',
      '--config',
      'tests/wrangler.toml',
      '--port',
      '0',
      '--ip',
      '127.0.0.1',
      '--inspector-port',
      '0',
      '--persist-to',
      state,
    ],
    {
      cwd: cloudflare,
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      env: { ...process.env, WRANGLER_SEND_METRICS: 'false' },
    },
  )
  started.push(child)
  // Two minutes in all, each probe five seconds of it: a worker that fails
  // to build leaves wrangler dev holding the probe.
  const startup = AbortSignal.timeout(120_000)
  try {
    const base = await workerAddress(child, startup)
    while (child.exitCode === null && child.signalCode === null) {
      const signal = AbortSignal.any([startup, AbortSignal.timeout(5_000)])
      try {
        if ((await fetch(`${base}/v1/health`, { signal })).ok) return base
      } catch {
        // Wrangler bound its port, but the worker may still be building.
      }
      await delay(500, undefined, { signal: startup })
    }
    throw new Error('the Cloudflare worker exited before it answered')
  } catch (error) {
    child.kill()
    if (startup.aborted) {
      throw new Error(
        'the Cloudflare worker did not start in two minutes; its build is in the log above',
        { cause: error },
      )
    }
    throw error
  }
}

/**
 * Ends a worker and returns once it has ended. Wrangler ends workerd before
 * it exits, in milliseconds; one that has not in ten seconds is killed.
 */
async function stop(child: ChildProcess): Promise<void> {
  if (!child.kill()) return
  const limit = setTimeout(() => child.kill('SIGKILL'), 10_000)
  await once(child, 'exit')
  clearTimeout(limit)
}

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  const runnable = [...loadTargets(root).values()].filter(runsHere)
  if (args[0] === '--check-groups') {
    if (args.length !== 1) throw new Error('--check-groups takes no other arguments')
    checkGroups(runnable, loadCases(root))
    return
  }
  const corpus = loadCases(root)
  const planned = lanes(args).map((lane) => plan(runnable, corpus, lane))
  const dir = mkdtempSync(join(tmpdir(), 'mirage-integ-cloudflare-'))
  let fakes: ChildProcess | null = null
  let mcp: ChildProcess | null = null
  const workers: ChildProcess[] = []
  let passed = 0
  let failed = 0
  let skipped = 0
  let lost = 0
  let heavy = 0
  // One lane: its targets, one after another, on the worker at `base`. The
  // lanes share the fakes. Google Workspace's is the one two groups reach,
  // and each target opens a run of its own there.
  const runLane = async (selected: ReturnType<typeof plan>, base: string): Promise<void> => {
    for (const { target, cases } of selected) {
      if (target.id === 'cli-mcp') {
        await checkCodeMode(base)
        console.log('ok cloudflare MCP Code Mode')
      }
      const { simulator, ...config } = await OPENERS[target.service ?? '']!(target)
      // A session's inline permissions document rides in as a profile of its
      // own, the one way the API names what a session runs under.
      const profiles: Config = { ...(target.profiles ?? {}) }
      const sessions = Object.entries(target.sessions ?? {}).map(([sid, spec]) => {
        if (typeof spec === 'string') return [sid, spec] as const
        if (spec === null || Object.keys(spec).length === 0) return [sid, null] as const
        profiles[`session-${sid}`] = spec
        return [sid, `session-${sid}`] as const
      })
      if (Object.keys(profiles).length > 0) config.profiles = profiles
      if (target.profile !== undefined) config.profile = target.profile
      if (target.env !== undefined) config.env = target.env
      if (target.max_memory !== undefined) config.max_memory = target.max_memory
      // The corpus's python3 cases run on Monty, named since no machine runs it by default.
      config.machines = { py: { provider: 'in_process', runtime: 'monty' } }
      // The corpus pins what a cache serves, and a workspace keeps no file
      // content unless its config asks, so every target asks, as the runners'.
      config.cache = { type: 'ram' }
      const id = `integ-${target.id}-${runId()}`
      const ws = cloudflareWorkspace(base, id)
      const auth = { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` }
      const create = async (workspaceId: string): Promise<void> => {
        const created = await cloudflareFetch(`${base}/v1/workspaces`, {
          method: 'POST',
          headers: auth,
          body: JSON.stringify({ id: workspaceId, config }),
        })
        if (created.status !== 201) {
          throw new Error(`create answered ${String(created.status)} ${await created.text()}`)
        }
        for (const [sid, profile] of sessions) {
          const opened = await cloudflareFetch(`${base}/v1/workspaces/${workspaceId}/sessions`, {
            method: 'POST',
            headers: auth,
            body: JSON.stringify({ session_id: sid, ...(profile !== null ? { profile } : {}) }),
          })
          if (opened.status !== 201) throw new Error(`session ${sid}: ${await opened.text()}`)
        }
      }
      // Seed once, and again if workerd ends the isolate.
      const open = async (): Promise<void> => {
        await create(id)
        for (const mount of target.mounts) {
          for (const [relative, text] of Object.entries(mount.files ?? {})) {
            const dest = `${mount.path.replace(/\/+$/, '')}/${relative}`
            await ws.shell(`mkdir -p ${dest.slice(0, dest.lastIndexOf('/'))}`)
            await ws.shell(`tee ${dest} > /dev/null`, { stdin: new TextEncoder().encode(text) })
          }
          await seedFixture(ws, mount.fixture, mount.path, root)
          if (mount.seed_root) await seedMountRoot(ws, mount.path)
        }
      }
      const alive = async (): Promise<boolean> =>
        (await cloudflareFetch(`${base}/v1/workspaces/${id}`, { headers: auth })).status !== 404
      try {
        await open()
      } catch (e) {
        if (e instanceof NoAnswer) throw e
        failed++
        console.log(`FAIL ${target.id}: ${String(e)}`)
        continue
      }
      try {
        for (const c of cases) {
          if (needsMore(c)) {
            skipped++
            continue
          }
          const { session_profiles: profiles, ...bound } = {
            ...bindMount(c, target.mounts[0]!.path),
            clear_cache: false,
            explain: false,
          }
          let diffs: string[]
          // The API has no cache flush. Measure cold reads in a fresh workspace
          // on the same simulator data, without resetting the target or its RAM.
          const cold =
            c.clear_cache === true && (c.expect.requests !== undefined || COLD_SIZE.has(c.id))
          const caseId = cold ? `${id}-cold-${runId()}` : id
          const current = cold ? cloudflareWorkspace(base, caseId) : ws
          try {
            if (cold) await create(caseId)
            if (profiles !== undefined) await applyProfiles(base, caseId, profiles)
            const { exitCode, out, err, elapsed, notes } = await runCase(
              current,
              bound,
              [],
              simulator,
              undefined,
              simulator === undefined ? undefined : requestBudget,
            )
            diffs = compare(bound, exitCode, out, err, elapsed, null, notes)
          } catch (e) {
            // A line the worker never answered leaves it wedged, failing
            // every line after it, so the run ends at that one.
            if (e instanceof NoAnswer) {
              throw new Error(`${target.id}/${bound.id}: ${bound.command}`, { cause: e })
            }
            diffs = [String(e)]
            if (!(await alive())) {
              lost++
              console.log(`LOST ${target.id}/${c.id}: the isolate ended; reopening`)
              await open()
            }
          } finally {
            if (cold) await current.close()
          }
          if (diffs.length === 0) {
            passed++
          } else if (
            OVER_ISOLATE_MEMORY.has(c.id) &&
            diffs.some(
              (d) => d.includes('jq: memory exhausted') || d.includes('awk: out of memory'),
            )
          ) {
            heavy++
          } else {
            failed++
            console.log(`FAIL ${target.id}/${bound.id}: ${bound.command}\n  ${diffs.join('\n  ')}`)
          }
        }
      } finally {
        await ws.close()
      }
      console.log(`ok ${target.id}`)
    }
  }
  let lanesEnded: PromiseSettledResult<void>[] = []
  try {
    const services = servicesFor(planned.flat().map(({ target }) => target))
    if (Object.keys(services.fakes).length > 0) fakes = await startFakes(dir, services.fakes)
    if (services.mcp) mcp = await startMcp()
    // Each lane runs to its end, as it did in a job of its own: one that
    // fails takes nothing from the other's results, and none is still
    // running when the workers go.
    lanesEnded = await Promise.allSettled(
      planned.map(async (selected, lane) => {
        await runLane(selected, await startCloudflare(join(dir, `state-${String(lane)}`), workers))
      }),
    )
  } finally {
    // A worker writes its state under `dir` until it ends, so the directory
    // goes after it has.
    await Promise.all(workers.map(stop))
    mcp?.kill()
    fakes?.kill()
    rmSync(dir, { recursive: true, force: true })
  }
  const errors = lanesEnded.flatMap((lane) => (lane.status === 'rejected' ? [lane.reason] : []))
  if (errors.length === 1) throw errors[0]
  if (errors.length > 1) throw new AggregateError(errors, 'the Cloudflare lanes failed')
  console.log(
    `\ncloudflare: ${String(passed)} passed, ${String(failed)} failed, ${String(skipped)} skipped, ` +
      `${String(heavy)} refused past the isolate's memory, ${String(lost)} isolates lost`,
  )
  // A run that passed nothing proved nothing.
  if (failed > 0 || passed === 0) process.exitCode = 1
}

await main()
