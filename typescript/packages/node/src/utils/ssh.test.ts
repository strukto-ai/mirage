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
import { createHmac } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import ssh2 from 'ssh2'
import type { AnyAuthMethod, BaseAgent, ParsedKey } from 'ssh2'
import { connectOptions, hostKeyError } from './ssh.ts'

/**
 * A fresh ed25519 key pair ssh2 can read back. Its generator strips every
 * leading zero byte from the public key, so one pair in 256 comes out a byte
 * short and ssh2 refuses it as malformed; such a pair is minted again, as the
 * server's `mintKeyPair` does.
 */
function edKeyPair(): ReturnType<typeof ssh2.utils.generateKeyPairSync> {
  for (;;) {
    const pair = ssh2.utils.generateKeyPairSync('ed25519')
    if (!(ssh2.utils.parseKey(pair.private) instanceof Error)) return pair
  }
}

// Node names only these exports of the CommonJS ssh2, where vitest names all.
vi.mock('ssh2', async (importOriginal) => {
  const { default: whole } = await importOriginal<{ default: typeof ssh2 }>()
  const { AgentProtocol, BaseAgent, Client, createAgent } = whole
  return { default: whole, AgentProtocol, BaseAgent, Client, createAgent }
})
vi.mock('node:fs/promises', () => ({ readFile: vi.fn() }))
vi.mock('node:os', () => ({ homedir: () => '/test-home', userInfo: () => ({ username: 'agent' }) }))
const read = vi.mocked(readFile)
beforeEach(() => {
  read.mockReset()
})
it('tries default keys and preserves the connection deadline', async () => {
  read.mockRejectedValue(Object.assign(new Error('missing'), { code: 'ENOENT' }))
  read.mockResolvedValueOnce(Buffer.from('key'))
  const options = await connectOptions({ host: 'alias', hostname: 'host', port: 2222, timeout: 3 })
  expect(options).toMatchObject({ host: 'host', port: 2222, username: 'agent', readyTimeout: 3000 })
  expect(read.mock.calls.map(([path]) => path)).toEqual(
    ['id_ed25519', 'id_ecdsa', 'id_rsa', 'id_dsa'].map((name) => '/test-home/.ssh/' + name),
  )
  expect(options.authHandler).toContainEqual({
    type: 'publickey',
    username: 'agent',
    key: Buffer.from('key'),
  })
})
it('skips unreadable default keys but not a missing explicit one', async () => {
  read.mockRejectedValue(Object.assign(new Error('denied'), { code: 'EACCES' }))
  const options = await connectOptions({ host: 'host' })
  expect((options.authHandler as { type: string }[]).map((method) => method.type)).not.toContain(
    'publickey',
  )
  read.mockRejectedValue(Object.assign(new Error('missing'), { code: 'ENOENT' }))
  await expect(connectOptions({ host: 'host', identityFile: '~/key' })).rejects.toThrow('missing')
  expect(read).toHaveBeenLastCalledWith('/test-home/key')
})
it('uses the alias when the hostname is empty', async () => {
  const options = await connectOptions({ host: 'alias', hostname: '' })
  expect(options.host).toBe('alias')
})
it('offers a private key given as its text, and reads no default key', async () => {
  const options = await connectOptions({ host: 'host', privateKey: 'key-text' })
  expect(read).not.toHaveBeenCalled()
  expect(options.authHandler).toContainEqual({
    type: 'publickey',
    username: 'agent',
    key: 'key-text',
  })
})
it('offers an inline key after the expanded identity file', async () => {
  read.mockResolvedValue(Buffer.from('file-key'))
  const options = await connectOptions({
    host: 'host',
    identityFile: '~/key',
    privateKey: 'key-text',
  })
  expect(read.mock.calls).toEqual([['/test-home/key']])
  expect(options.authHandler).toEqual([
    { type: 'none', username: 'agent' },
    { type: 'publickey', username: 'agent', key: Buffer.from('file-key') },
    { type: 'publickey', username: 'agent', key: 'key-text' },
  ])
})
it("limits the agent to the identity file's own key when its public half sits beside it", async () => {
  const own = edKeyPair()
  const other = edKeyPair()
  read.mockImplementation((path) =>
    Promise.resolve(Buffer.from((path as string).endsWith('.pub') ? own.public : own.private)),
  )
  vi.spyOn(ssh2.OpenSSHAgent.prototype, 'getIdentities').mockImplementation((cb) => {
    cb(
      undefined,
      [other.public, own.public].map((key) => ssh2.utils.parseKey(key) as ParsedKey),
    )
  })
  vi.stubEnv('SSH_AUTH_SOCK', '/tmp/agent.sock')
  try {
    const options = await connectOptions({ host: 'host', identityFile: '~/key' })
    const method = (options.authHandler as AnyAuthMethod[]).find((m) => m.type === 'agent')
    expect(read).toHaveBeenCalledWith('/test-home/key.pub')
    const agent = (method as { agent: BaseAgent<ParsedKey> }).agent
    const offered = await new Promise<ParsedKey[]>((resolve, reject) => {
      agent.getIdentities((err, keys) => {
        if (err) reject(err)
        else resolve((keys ?? []) as ParsedKey[])
      })
    })
    expect(offered.map((key) => key.getPublicSSH())).toEqual([
      (ssh2.utils.parseKey(own.public) as ParsedKey).getPublicSSH(),
    ])
  } finally {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  }
})
it('offers the whole agent when the identity file has no public half beside it', async () => {
  read.mockImplementation((path) =>
    (path as string).endsWith('.pub')
      ? Promise.reject(Object.assign(new Error('missing'), { code: 'ENOENT' }))
      : Promise.resolve(Buffer.from('key')),
  )
  vi.stubEnv('SSH_AUTH_SOCK', '/tmp/agent.sock')
  try {
    const options = await connectOptions({ host: 'host', identityFile: '~/key' })
    expect(options.authHandler).toContainEqual({
      type: 'agent',
      username: 'agent',
      agent: '/tmp/agent.sock',
    })
  } finally {
    vi.unstubAllEnvs()
  }
})
it("hands the identity file's own key to the agent to sign", async () => {
  const own = edKeyPair()
  read.mockImplementation((path) =>
    Promise.resolve(Buffer.from((path as string).endsWith('.pub') ? own.public : own.private)),
  )
  const sign = vi.spyOn(ssh2.OpenSSHAgent.prototype, 'sign').mockImplementation(() => true)
  vi.stubEnv('SSH_AUTH_SOCK', '/tmp/agent.sock')
  try {
    const options = await connectOptions({ host: 'host', identityFile: '~/key' })
    const method = (options.authHandler as AnyAuthMethod[]).find((m) => m.type === 'agent')
    const agent = (method as { agent: BaseAgent<ParsedKey> }).agent
    const key = ssh2.utils.parseKey(own.public) as ParsedKey
    const data = Buffer.from('challenge')
    const done = vi.fn()
    agent.sign(key, data, { hash: 'sha256' }, done)
    expect(sign).toHaveBeenCalledWith(key, data, { hash: 'sha256' }, done)
  } finally {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  }
})
it('fails on a public key beside the identity file that does not parse', async () => {
  read.mockImplementation((path) =>
    Promise.resolve(Buffer.from((path as string).endsWith('.pub') ? 'not a key' : 'key')),
  )
  vi.stubEnv('SSH_AUTH_SOCK', '/tmp/agent.sock')
  try {
    await expect(connectOptions({ host: 'host', identityFile: '~/key' })).rejects.toThrow(
      '/test-home/key.pub',
    )
  } finally {
    vi.unstubAllEnvs()
  }
})

const ED = edKeyPair().public
const OTHER = edKeyPair().public
const RSA = ssh2.utils.generateKeyPairSync('rsa', { bits: 1024 }).public
const blob = (line: string): Buffer => Buffer.from(line.split(' ')[1] ?? '', 'base64')
const hashed = (name: string): string => {
  const salt = Buffer.from('0123456789abcdef0123')
  const hash = createHmac('sha1', salt).update(name).digest('base64')
  return `|1|${salt.toString('base64')}|${hash}`
}
async function checks(
  knownHosts: string,
  host = 'host',
  port?: number,
): Promise<{ trusts: (line: string) => boolean; keyTypes: unknown }> {
  read.mockImplementation(((path: string) =>
    path === '/test-home/.ssh/known_hosts'
      ? Promise.resolve(Buffer.from(knownHosts))
      : Promise.reject(Object.assign(new Error('missing'), { code: 'ENOENT' }))) as never)
  const options = await connectOptions({
    host: 'alias',
    hostname: host,
    ...(port === undefined ? {} : { port }),
    privateKey: 'key-text',
    knownHosts: '~/.ssh/known_hosts',
  })
  const verify = options.hostVerifier as (key: Buffer) => boolean
  return {
    trusts: (line) => verify(blob(line)),
    keyTypes: options.algorithms?.serverHostKey,
  }
}

it('trusts only the keys known_hosts lists for the host it reaches', async () => {
  const { trusts } = await checks(
    `# a comment\n\nother ${OTHER}\nalias ${OTHER}\nhost,peer ${ED}\n`,
  )
  expect(read).toHaveBeenCalledWith('/test-home/.ssh/known_hosts')
  expect(trusts(ED)).toBe(true)
  expect(trusts(OTHER)).toBe(false)
})
it('refuses every key of a host known_hosts does not list', async () => {
  const { trusts, keyTypes } = await checks(`other ${ED}\n`)
  expect(trusts(ED)).toBe(false)
  expect(keyTypes).toBeUndefined()
})
it('matches wildcards and honours a negated pattern', async () => {
  expect((await checks(`*.example.com ${ED}\n`, 'a.example.com')).trusts(ED)).toBe(true)
  expect((await checks(`?.example.com ${ED}\n`, 'ab.example.com')).trusts(ED)).toBe(false)
  const negated = await checks(`!bad.example.com,*.example.com ${ED}\n`, 'bad.example.com')
  expect(negated.trusts(ED)).toBe(false)
})
it('matches [host]:port on that port, falling back to the bare name', async () => {
  const both = `[host]:2222 ${ED}\nhost ${OTHER}\n`
  expect((await checks(both, 'host', 2222)).trusts(ED)).toBe(true)
  expect((await checks(both, 'host', 2222)).trusts(OTHER)).toBe(false)
  expect((await checks(both, 'host')).trusts(ED)).toBe(false)
  expect((await checks(`host ${OTHER}\n`, 'host', 2222)).trusts(OTHER)).toBe(true)
})
it('matches hashed host names', async () => {
  expect((await checks(`${hashed('host')} ${ED}\n`)).trusts(ED)).toBe(true)
  expect((await checks(`${hashed('[host]:2222')} ${ED}\n`, 'host', 2222)).trusts(ED)).toBe(true)
  expect((await checks(`${hashed('peer')} ${ED}\n`)).trusts(ED)).toBe(false)
})
it('refuses a revoked key and does not trust a certificate authority as a host key', async () => {
  expect((await checks(`host ${ED}\n@revoked * ${ED}\n`)).trusts(ED)).toBe(false)
  expect((await checks(`@cert-authority host ${ED}\n`)).trusts(ED)).toBe(false)
})
it('offers the server only the key types known_hosts lists for the host', async () => {
  expect((await checks(`host ${RSA}\nother ${ED}\n`)).keyTypes).toEqual([
    'rsa-sha2-512',
    'rsa-sha2-256',
    'ssh-rsa',
  ])
  expect((await checks(`host ${ED}\n`)).keyTypes).toEqual(['ssh-ed25519'])
})
it('checks no host key without known_hosts', async () => {
  const options = await connectOptions({ host: 'host' })
  expect(options.hostVerifier).toBeUndefined()
})
it('skips a line whose key does not parse, as asyncssh does', async () => {
  const { trusts } = await checks(`host ssh-ed25519\nhost ssh-ed25519 AAAA\nhost ${ED}\n`)
  expect(trusts(ED)).toBe(true)
})
it("words ssh2's host-key refusal as asyncssh does and passes any other error through", () => {
  expect(hostKeyError(new Error('Host denied (verification failed)'), 'h').message).toBe(
    'Host key is not trusted for host h',
  )
  const other = new Error('All configured authentication methods failed')
  expect(hostKeyError(other, 'h')).toBe(other)
})
it('does not offer the type of a revoked key, so the server presents another listed one', async () => {
  const { keyTypes } = await checks(`host ${ED}\nhost ${RSA}\n@revoked * ${ED}\n`)
  expect(keyTypes).toEqual(['rsa-sha2-512', 'rsa-sha2-256', 'ssh-rsa'])
})
it('skips a port entry whose key has a type and no key bytes, so the bare name still answers', async () => {
  const type = Buffer.from('ssh-ed25519')
  const typeOnly = Buffer.concat([Buffer.from([0, 0, 0, type.length]), type]).toString('base64')
  const { trusts } = await checks(`[host]:2222 ssh-ed25519 ${typeOnly}\nhost ${ED}\n`, 'host', 2222)
  expect(trusts(ED)).toBe(true)
})
it('keeps a key revoked for a port revoked when the bare name answers', async () => {
  const file = `host ${ED}\n@revoked [host]:2222 ${ED}\n`
  expect((await checks(file, 'host', 2222)).trusts(ED)).toBe(false)
  expect((await checks(file, 'host')).trusts(ED)).toBe(true)
})
