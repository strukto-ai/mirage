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
import { readFile } from 'node:fs/promises'
import type { AnyAuthMethod, BaseAgent, ParsedKey } from 'ssh2'
import { connectOptions } from './ssh.ts'

vi.mock('node:fs/promises', () => ({ readFile: vi.fn() }))
vi.mock('node:os', () => ({ homedir: () => '/test-home', userInfo: () => ({ username: 'agent' }) }))
const read = vi.mocked(readFile)
beforeEach(() => {
  read.mockReset()
})
it('tries default keys and preserves the connection deadline', async () => {
  read.mockRejectedValue(Object.assign(new Error('missing'), { code: 'ENOENT' }))
  read.mockResolvedValueOnce(Buffer.from('key'))
  const options = await connectOptions('alias', 'host', 2222, undefined, undefined, 3)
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
  const options = await connectOptions('host', undefined, undefined, undefined, undefined, 2)
  expect((options.authHandler as { type: string }[]).map((method) => method.type)).not.toContain(
    'publickey',
  )
  read.mockRejectedValue(Object.assign(new Error('missing'), { code: 'ENOENT' }))
  await expect(connectOptions('host', undefined, undefined, undefined, '~/key', 2)).rejects.toThrow(
    'missing',
  )
  expect(read).toHaveBeenLastCalledWith('/test-home/key')
})
it('offers a private key given as its text, with its passphrase, and reads no default key', async () => {
  const options = await connectOptions(
    'host',
    undefined,
    undefined,
    undefined,
    undefined,
    2,
    undefined,
    'pass',
    'key-text',
  )
  expect(read).not.toHaveBeenCalled()
  expect(options.authHandler).toContainEqual({
    type: 'publickey',
    username: 'agent',
    key: 'key-text',
    passphrase: 'pass',
  })
})
it("limits the agent to the identity file's own key when its public half sits beside it", async () => {
  const { OpenSSHAgent, utils } = await import('ssh2')
  const own = utils.generateKeyPairSync('ed25519')
  const other = utils.generateKeyPairSync('ed25519')
  read.mockImplementation((path) =>
    Promise.resolve(Buffer.from((path as string).endsWith('.pub') ? own.public : own.private)),
  )
  vi.spyOn(OpenSSHAgent.prototype, 'getIdentities').mockImplementation((cb) => {
    cb(
      undefined,
      [other.public, own.public].map((key) => utils.parseKey(key) as ParsedKey),
    )
  })
  vi.stubEnv('SSH_AUTH_SOCK', '/tmp/agent.sock')
  try {
    const options = await connectOptions('host', undefined, undefined, undefined, '~/key', 2)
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
      (utils.parseKey(own.public) as ParsedKey).getPublicSSH(),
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
    const options = await connectOptions('host', undefined, undefined, undefined, '~/key', 2)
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
  const { OpenSSHAgent, utils } = await import('ssh2')
  const own = utils.generateKeyPairSync('ed25519')
  read.mockImplementation((path) =>
    Promise.resolve(Buffer.from((path as string).endsWith('.pub') ? own.public : own.private)),
  )
  const sign = vi.spyOn(OpenSSHAgent.prototype, 'sign').mockImplementation(() => true)
  vi.stubEnv('SSH_AUTH_SOCK', '/tmp/agent.sock')
  try {
    const options = await connectOptions('host', undefined, undefined, undefined, '~/key', 2)
    const method = (options.authHandler as AnyAuthMethod[]).find((m) => m.type === 'agent')
    const agent = (method as { agent: BaseAgent<ParsedKey> }).agent
    const key = utils.parseKey(own.public) as ParsedKey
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
    await expect(
      connectOptions('host', undefined, undefined, undefined, '~/key', 2),
    ).rejects.toThrow('/test-home/key.pub')
  } finally {
    vi.unstubAllEnvs()
  }
})
