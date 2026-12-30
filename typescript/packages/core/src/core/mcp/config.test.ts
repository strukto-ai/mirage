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
import * as z from 'zod'
import { parseConfigWithSchema, redactedConfigDump, REDACTED_SECRET } from '../../vfs/secrets.ts'
import { MCPAuth, MCPConfig, MCPMountConfig } from './config.ts'

describe('MCPConfig', () => {
  it.each([
    [{ 'bad name': 'v' }, "'bad name' is not a header name"],
    [{ 'X-Key': 'a\nb' }, "header 'X-Key' holds a character no header carries"],
  ])('refuses a header no request can carry (%j)', (headers, message) => {
    expect(() => parseConfigWithSchema(MCPConfig, { url: 'http://x/mcp', headers })).toThrow(
      message,
    )
  })

  it('takes no auth', () => {
    expect(parseConfigWithSchema(MCPConfig, { url: 'http://x/mcp' }).auth).toBeUndefined()
  })

  it('reads the nulls a Python snapshot writes', () => {
    expect(parseConfigWithSchema(MCPConfig, { url: 'http://x/mcp', auth: null }).auth).toBeNull()
    const auth = { type: 'bearer', token: 't', name: null }
    expect(parseConfigWithSchema(MCPConfig, { url: 'https://x/mcp', auth }).auth).toEqual(auth)
  })

  it.each([
    { type: 'header', token: 't' },
    { type: 'query', name: 'key', token: 't' },
    { type: 'bearer', token: 't', name: 'x-api-key' },
    { type: 'header', name: 'x-api-key:', token: 't' },
    { type: 'header', name: 'x\r\nevil: 1', token: 't' },
    { type: 'basic', token: 't' },
    { type: 'basic', username: 'a:b', token: 't' },
    { type: 'basic', username: 'u', name: 'x-api-key', token: 't' },
    { type: 'bearer', username: 'u', token: 't' },
    { type: 'bearer', token: 't', extra: 1 },
  ])('refuses an auth block that cannot build one header: %j', (auth) => {
    expect(() => parseConfigWithSchema(MCPConfig, { url: 'https://x/mcp', auth })).toThrow(
      z.ZodError,
    )
  })

  it('takes basic auth with a username and keeps the token secret', () => {
    const auth = { type: 'basic', username: 'pk-lf', token: 'sk-lf' }
    const parsed = parseConfigWithSchema(MCPConfig, { url: 'https://x/mcp', auth }).auth
    expect(parsed?.username).toBe('pk-lf')
    expect(parsed?.token).toBe('sk-lf')
  })

  it.each(['', 's3cr3t\n', 's3cr3t\u0000', ' s3cr3t', 's3cr3t ', 's3cr3t\u007f', 'sécret'])(
    'refuses a token no header can carry: %j',
    (token) => {
      const auth = { type: 'bearer', token }
      expect(() => parseConfigWithSchema(MCPConfig, { url: 'https://x/mcp', auth })).toThrow(
        z.ZodError,
      )
    },
  )

  it('never prints a refused token', () => {
    const auth = { type: 'bearer', token: 's3cr3t\n' }
    expect(() => parseConfigWithSchema(MCPConfig, { url: 'https://x/mcp', auth })).toThrow(
      /^(?![\s\S]*s3cr3t)/,
    )
  })

  it('takes a token with a space inside', () => {
    const auth = { type: 'bearer', token: 'a b' }
    expect(parseConfigWithSchema(MCPConfig, { url: 'https://x/mcp', auth }).auth?.token).toBe('a b')
  })

  it('stays objects the redaction walk reaches', () => {
    expect(MCPConfig).toBeInstanceOf(z.ZodObject)
    expect(MCPAuth).toBeInstanceOf(z.ZodObject)
    const config = {
      url: 'https://x/mcp',
      headers: { 'DD-API-KEY': 'k' },
      auth: { type: 'header', name: 'x-api-key', token: 's' },
    }
    expect(redactedConfigDump(MCPConfig, config)).toEqual({
      url: 'https://x/mcp',
      headers: REDACTED_SECRET,
      auth: { type: 'header', name: 'x-api-key', token: REDACTED_SECRET },
    })
  })
})

describe('an MCP server a machine runs', () => {
  it('runs its command on a named machine', () => {
    const config = parseConfigWithSchema(MCPConfig, {
      command: 'server',
      args: ['--stdio'],
      machine: 'box',
    })
    expect([config.url, config.command, config.args, config.machine]).toEqual([
      undefined,
      'server',
      ['--stdio'],
      'box',
    ])
  })

  it('takes the folder and the environment its command starts with', () => {
    const config = parseConfigWithSchema(MCPConfig, {
      command: 'server',
      machine: 'box',
      cwd: '/srv',
      env: { TOKEN: 's3cr3t' },
    })
    expect([config.cwd, config.env]).toEqual(['/srv', { TOKEN: 's3cr3t' }])
  })

  it.each([
    [{}, 'set url or command'],
    [{ url: 'http://x/mcp', command: 'server', machine: 'box' }, 'set url or command'],
    [{ url: 'http://x/mcp', machine: 'box' }, 'go with a command'],
    [{ url: 'http://x/mcp', args: ['-v'] }, 'go with a command'],
    [{ url: 'http://x/mcp', cwd: '/srv' }, 'go with a command'],
    [{ url: 'http://x/mcp', env: { A: '1' } }, 'go with a command'],
    [{ command: 'server' }, 'named machine'],
    [{ command: 'server', machine: ' ' }, 'named machine'],
    [{ command: ' ', machine: 'box' }, 'must not be empty'],
    [{ command: '-a', machine: 'box' }, "must not start with '-'"],
    [{ command: 'srv\0name', machine: 'box' }, 'must not contain NUL'],
    [{ command: 'server', machine: 'box', args: ['a\0b'] }, 'must not contain NUL'],
    [{ command: 'server', machine: 'box', headers: { a: 'b' } }, 'go with a url'],
    [{ command: 'server', machine: 'box', auth: { type: 'bearer', token: 't' } }, 'go with a url'],
  ])('is a url or a command on a machine (%j)', (fields, message) => {
    expect(() => parseConfigWithSchema(MCPConfig, fields)).toThrow(message)
  })

  it('cannot be mounted without a url', () => {
    expect(() =>
      parseConfigWithSchema(MCPMountConfig, { command: 'server', machine: 'box' }),
    ).toThrow(/"url"/)
  })

  it.each([
    ['cwd', '/srv'],
    ['env', { A: '1' }],
  ])('takes no %s when mounted', (field, value) => {
    expect(() =>
      parseConfigWithSchema(MCPMountConfig, { url: 'http://x/mcp', [field]: value }),
    ).toThrow(field)
  })
})
