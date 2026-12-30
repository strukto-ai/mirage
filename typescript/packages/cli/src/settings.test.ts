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

import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { resolveAuthConfig } from '@struktoai/mirage-server/auth/config'
import { DaemonConfigError, readDaemonTable } from '@struktoai/mirage-server/daemon_config'
import { loginPath } from './credentials.ts'
import { writeContext, writeCurrent, writeLogin, type Login } from './credentials.ts'
import {
  getConfig,
  header,
  isLocalUrl,
  listConfig,
  loadDaemonSettings,
  resolvedConfig,
  setConfig,
  unsetConfig,
} from './settings.ts'
import { DEFAULT_DAEMON_URL } from './constants.ts'

const ABSENT_FILE = '/nonexistent/auth_token'

function storedLogin(url: string): Login {
  return {
    url,
    access_token: 'from-login',
    logged_in_at: Date.now() / 1000,
    refresh_token: null,
    expires_at: null,
    client_id: null,
    token_endpoint: null,
  }
}

describe('loadDaemonSettings', () => {
  it('returns defaults when env unset and no file', () => {
    const s = loadDaemonSettings({
      env: {},
      configPath: '/nonexistent/config.toml',
      tokenFile: ABSENT_FILE,
    })
    expect(s.url).toBe(DEFAULT_DAEMON_URL)
    expect(s.authToken).toBe('')
  })

  it('MIRAGE_DAEMON_URL overrides default', () => {
    const s = loadDaemonSettings({
      env: { MIRAGE_DAEMON_URL: 'http://10.0.0.1:9000' },
      configPath: '/nonexistent/config.toml',
      tokenFile: ABSENT_FILE,
    })
    expect(s.url).toBe('http://10.0.0.1:9000')
  })

  it('MIRAGE_TOKEN populates authToken', () => {
    const s = loadDaemonSettings({
      env: { MIRAGE_TOKEN: 'secret' },
      configPath: '/nonexistent/config.toml',
      tokenFile: ABSENT_FILE,
    })
    expect(s.authToken).toBe('secret')
  })

  it('falls back to token file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-cli-settings-'))
    try {
      const tokenFile = join(dir, 'auth_token')
      writeFileSync(tokenFile, 'from-file')
      const s = loadDaemonSettings({
        env: { MIRAGE_HOME: dir },
        configPath: '/nonexistent/config.toml',
        tokenFile,
      })
      expect(s.authToken).toBe('from-file')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('a remote URL never takes the token file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-cli-settings-'))
    try {
      const tokenFile = join(dir, 'auth_token')
      writeFileSync(tokenFile, 'from-file')
      const s = loadDaemonSettings({
        env: { MIRAGE_DAEMON_URL: 'https://mirage.example.com' },
        configPath: '/nonexistent/config.toml',
        tokenFile,
      })
      expect(s.authToken).toBe('')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('takes a login made for this URL before the token file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-cli-settings-'))
    try {
      const tokenFile = join(dir, 'auth_token')
      writeFileSync(tokenFile, 'from-file')
      writeLogin(storedLogin('http://127.0.0.1:8765'), loginPath('local', { MIRAGE_HOME: dir }))
      const s = loadDaemonSettings({
        env: { MIRAGE_HOME: dir, MIRAGE_DAEMON_URL: 'http://127.0.0.1:8765/' },
        configPath: '/nonexistent/config.toml',
        tokenFile,
      })
      expect(s.authToken).toBe('')
      expect(s.login?.access_token).toBe('from-login')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('never sends a login to another server', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-cli-settings-'))
    try {
      writeLogin(storedLogin('https://other.example.com'), loginPath('local', { MIRAGE_HOME: dir }))
      const s = loadDaemonSettings({
        env: { MIRAGE_HOME: dir, MIRAGE_DAEMON_URL: 'https://mirage.example.com' },
        configPath: '/nonexistent/config.toml',
        tokenFile: ABSENT_FILE,
      })
      expect(s.authToken).toBe('')
      expect(s.login).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('takes a set token before the login', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-cli-settings-'))
    try {
      writeLogin(
        storedLogin('https://mirage.example.com'),
        loginPath('local', { MIRAGE_HOME: dir }),
      )
      const s = loadDaemonSettings({
        env: {
          MIRAGE_HOME: dir,
          MIRAGE_DAEMON_URL: 'https://mirage.example.com',
          MIRAGE_TOKEN: 'from-env',
        },
        configPath: '/nonexistent/config.toml',
        tokenFile: ABSENT_FILE,
      })
      expect(s.authToken).toBe('from-env')
      expect(s.login).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it.each([
    ['http://127.0.0.1:8765', true],
    ['http://localhost:9100', true],
    ['http://[::1]:8765', true],
    ['https://mirage.example.com', false],
    ['http://10.0.0.5:8765', false],
    ['not a url', false],
  ])('isLocalUrl(%s) is %s', (url, local) => {
    expect(isLocalUrl(url)).toBe(local)
  })

  it('reports a daemon config error for malformed explicit files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-cli-settings-'))
    try {
      const configPath = join(dir, 'custom.toml')
      writeFileSync(configPath, '[daemon]\nnot toml\n')
      expect(() => loadDaemonSettings({ env: {}, configPath })).toThrow(DaemonConfigError)
      expect(() => listConfig(configPath)).toThrow(DaemonConfigError)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('reads the exact configPath even when the basename is not config.toml', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-cli-settings-'))
    try {
      const configPath = join(dir, 'custom.toml')
      writeFileSync(configPath, '[daemon]\nurl = "http://127.0.0.1:8888"\n')
      const s = loadDaemonSettings({ env: {}, configPath, tokenFile: ABSENT_FILE })
      expect(s.url).toBe('http://127.0.0.1:8888')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('reads config.toml and token file under MIRAGE_HOME', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-cli-settings-'))
    try {
      writeFileSync(join(dir, 'config.toml'), '[daemon]\nurl = "http://127.0.0.1:9999"\n')
      writeFileSync(join(dir, 'auth_token'), 'home-token')
      const s = loadDaemonSettings({ env: { MIRAGE_HOME: dir } })
      expect(s.url).toBe('http://127.0.0.1:9999')
      expect(s.authToken).toBe('home-token')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('config writer', () => {
  function tmpConfigPath(): { dir: string; path: string } {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-cli-config-'))
    return { dir, path: join(dir, 'config.toml') }
  }

  it('setConfig creates the file and [daemon] header when missing', () => {
    const { dir, path } = tmpConfigPath()
    try {
      setConfig('url', 'http://127.0.0.1:9000', path)
      const text = readFileSync(path, 'utf-8')
      expect(text).toBe('[daemon]\nurl = "http://127.0.0.1:9000"\n')
      expect(getConfig('url', path)).toBe('http://127.0.0.1:9000')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('setConfig updates an existing key in place without duplicating', () => {
    const { dir, path } = tmpConfigPath()
    try {
      writeFileSync(path, '[daemon]\nurl = "http://old:1"\n')
      setConfig('url', 'http://new:2', path)
      const text = readFileSync(path, 'utf-8')
      expect(text).toBe('[daemon]\nurl = "http://new:2"\n')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('setConfig preserves comments and unrelated keys, appending inside [daemon]', () => {
    const { dir, path } = tmpConfigPath()
    try {
      writeFileSync(
        path,
        '# a comment\n[daemon]\n# keep me\nurl = "http://old:1"\n\n[other]\nfoo = "bar"\n',
      )
      setConfig('auth_token', 'secret', path)
      const text = readFileSync(path, 'utf-8')
      expect(text).toBe(
        '# a comment\n[daemon]\n# keep me\nurl = "http://old:1"\n\nauth_token = "secret"\n[other]\nfoo = "bar"\n',
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('numeric idle_grace_seconds is written bare (unquoted)', () => {
    const { dir, path } = tmpConfigPath()
    try {
      setConfig('idle_grace_seconds', '45', path)
      const text = readFileSync(path, 'utf-8')
      expect(text).toBe('[daemon]\nidle_grace_seconds = 45\n')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('string values escape backslashes and quotes', () => {
    const { dir, path } = tmpConfigPath()
    try {
      setConfig('auth_token', 'a\\b"c', path)
      const text = readFileSync(path, 'utf-8')
      expect(text).toBe('[daemon]\nauth_token = "a\\\\b\\"c"\n')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('setConfig adds a [daemon] table after the others', () => {
    const { dir, path } = tmpConfigPath()
    try {
      writeFileSync(path, '[other]\nfoo = "bar"\n')
      setConfig('url', 'http://a:1', path)
      expect(readFileSync(path, 'utf-8')).toBe(
        '[other]\nfoo = "bar"\n\n[daemon]\nurl = "http://a:1"\n',
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("unsetConfig leaves another table's key", () => {
    const { dir, path } = tmpConfigPath()
    try {
      writeFileSync(path, '[daemon]\nurl = "http://a:1"\n[other]\nurl = "b"\n')
      unsetConfig('url', path)
      expect(readFileSync(path, 'utf-8')).toBe('[daemon]\n[other]\nurl = "b"\n')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('unsetConfig removes the key', () => {
    const { dir, path } = tmpConfigPath()
    try {
      writeFileSync(path, '[daemon]\nurl = "http://old:1"\nauth_token = "secret"\n')
      unsetConfig('url', path)
      expect(getConfig('url', path)).toBeUndefined()
      expect(getConfig('auth_token', path)).toBe('secret')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('unsetConfig leaves exactly one trailing newline', () => {
    const { dir, path } = tmpConfigPath()
    try {
      writeFileSync(path, '[daemon]\nurl = "http://old:1"\nlogin_client_id = "mirage-cli"\n')
      unsetConfig('login_client_id', path)
      expect(readFileSync(path, 'utf-8')).toBe('[daemon]\nurl = "http://old:1"\n')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('unsetConfig is a no-op when the file is absent', () => {
    const { dir, path } = tmpConfigPath()
    try {
      expect(() => {
        unsetConfig('url', path)
      }).not.toThrow()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('listConfig returns every written key', () => {
    const { dir, path } = tmpConfigPath()
    try {
      setConfig('url', 'http://127.0.0.1:9000', path)
      setConfig('idle_grace_seconds', '10', path)
      expect(listConfig(path)).toEqual({
        url: 'http://127.0.0.1:9000',
        idle_grace_seconds: '10',
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('listConfig returns {} when the file is absent', () => {
    const { dir, path } = tmpConfigPath()
    try {
      expect(listConfig(path)).toEqual({})
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('getConfig returns undefined when the key is unset', () => {
    const { dir, path } = tmpConfigPath()
    try {
      setConfig('url', 'http://127.0.0.1:9000', path)
      expect(getConfig('auth_token', path)).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('round-trips a backslash-containing value through setConfig/getConfig', () => {
    const { dir, path } = tmpConfigPath()
    try {
      setConfig('jwt_pubkey_file', 'C:\\keys\\mirage.pem', path)
      expect(getConfig('jwt_pubkey_file', path)).toBe('C:\\keys\\mirage.pem')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('round-trips a value through a non-config.toml path', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-cli-config-'))
    try {
      const path = join(dir, 'custom.toml')
      setConfig('url', 'http://x:1', path)
      expect(getConfig('url', path)).toBe('http://x:1')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('round-trips a multi-line key through the file', () => {
    const { dir, path } = tmpConfigPath()
    try {
      const pem = '-----BEGIN PUBLIC KEY-----\nMIIB\n-----END PUBLIC KEY-----\n'
      setConfig('jwt_pubkey', pem, path)
      expect(readFileSync(path, 'utf-8').trimEnd().split('\n')).toHaveLength(2)
      expect(getConfig('jwt_pubkey', path)).toBe(pem)
      const cfg = resolveAuthConfig({
        env: {},
        table: { ...readDaemonTable(dir), auth_mode: 'jwt', jwt_alg: 'RS256' },
      })
      expect(cfg.jwt?.key).toBe(pem.trim())
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rejects a key outside ALLOWED_KEYS', () => {
    const { dir, path } = tmpConfigPath()
    try {
      expect(() => {
        setConfig('MIRAGE_HOME', '/tmp', path)
      }).toThrow(/unknown config key/)
      expect(() => {
        getConfig('MIRAGE_HOME', path)
      }).toThrow(/unknown config key/)
      expect(() => {
        unsetConfig('MIRAGE_HOME', path)
      }).not.toThrow()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('config writer hardening', () => {
  it('setConfig chmods the file to 0600', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-cli-config-'))
    try {
      const path = join(dir, 'config.toml')
      setConfig('auth_token', 's3cret', path)
      expect(statSync(path).mode & 0o777).toBe(0o600)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('unsetConfig chmods the file to 0600', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-cli-config-'))
    try {
      const path = join(dir, 'config.toml')
      writeFileSync(path, '[daemon]\nurl = "http://a:1"\nlogin_client_id = "mirage-cli"\n')
      unsetConfig('login_client_id', path)
      expect(statSync(path).mode & 0o777).toBe(0o600)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('unsetConfig accepts unknown keys so a broken file can be repaired', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-cli-config-'))
    try {
      const path = join(dir, 'config.toml')
      writeFileSync(path, '[daemon]\ntypo_key = "x"\nurl = "http://a:1"\n')
      unsetConfig('typo_key', path)
      const text = readFileSync(path, 'utf-8')
      expect(text).not.toContain('typo_key')
      expect(text).toContain('url = "http://a:1"')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('resolvedConfig', () => {
  it('reports env, file, and default origins', () => {
    const home = mkdtempSync(join(tmpdir(), 'mirage-cli-resolved-'))
    try {
      writeFileSync(join(home, 'config.toml'), '[daemon]\nport = 9001\nurl = "http://f:1"\n')
      const env = { MIRAGE_HOME: home, MIRAGE_DAEMON_PORT: '9314', MIRAGE_POLICY_FILE: '/p.yaml' }
      const resolved = resolvedConfig(env)
      expect(resolved.port).toEqual(['9314', 'env MIRAGE_DAEMON_PORT'])
      expect(resolved.url).toEqual(['http://f:1', 'file'])
      expect(resolved.policy_file).toEqual(['/p.yaml', 'env MIRAGE_POLICY_FILE'])
      expect(resolved.idle_grace_seconds).toEqual(['30', 'default'])
      expect(resolvedConfig({ ...env, MIRAGE_MAX_ENV: '64KB' }).max_env).toEqual([
        '64KB',
        'env MIRAGE_MAX_ENV',
      ])
      expect(resolved.max_processes).toEqual(['', 'default'])
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('drops the file key sources when env gives the jwt key', () => {
    const home = mkdtempSync(join(tmpdir(), 'mirage-cli-resolved-'))
    try {
      writeFileSync(
        join(home, 'config.toml'),
        '[daemon]\njwt_pubkey = "TABLE"\njwt_alg = "RS256"\n',
      )
      const resolved = resolvedConfig({ MIRAGE_HOME: home, MIRAGE_JWT_PUBKEY_FILE: '/env.pem' })
      expect(resolved.jwt_pubkey_file).toEqual(['/env.pem', 'env MIRAGE_JWT_PUBKEY_FILE'])
      expect(resolved.jwt_pubkey).toEqual(['', 'default'])
      expect(resolved.jwt_alg).toEqual(['RS256', 'file'])
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('yields defaults when nothing is set', () => {
    const home = mkdtempSync(join(tmpdir(), 'mirage-cli-resolved-'))
    try {
      const env = { MIRAGE_HOME: home }
      const resolved = resolvedConfig(env)
      expect(resolved.url).toEqual([DEFAULT_DAEMON_URL, 'default'])
      expect(resolved.idle_grace_seconds).toEqual(['30', 'default'])
      expect(resolved.policy_file).toEqual(['', 'default'])
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})

describe('resolvedConfig rate limits', () => {
  it('shows the default and an explicit empty value from the file', () => {
    const home = mkdtempSync(join(tmpdir(), 'mirage-cli-resolved-'))
    try {
      expect(resolvedConfig({ MIRAGE_HOME: home }).rate_limits).toEqual([
        'ip=1000/minute',
        'default',
      ])
      writeFileSync(join(home, 'config.toml'), '[daemon]\nrate_limits = ""\n')
      expect(resolvedConfig({ MIRAGE_HOME: home }).rate_limits).toEqual(['', 'file'])
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})

describe('resolvedConfig port', () => {
  it('defaults to 8765 and honors MIRAGE_DAEMON_PORT', () => {
    const home = mkdtempSync(join(tmpdir(), 'mirage-cli-resolved-'))
    try {
      expect(resolvedConfig({ MIRAGE_HOME: home }).port).toEqual(['8765', 'default'])
      expect(resolvedConfig({ MIRAGE_HOME: home, MIRAGE_DAEMON_PORT: '9100' }).port).toEqual([
        '9100',
        'env MIRAGE_DAEMON_PORT',
      ])
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})

describe('resolvedConfig ssh entry point', () => {
  it('reports the ssh keys with their defaults and env overrides', () => {
    const home = mkdtempSync(join(tmpdir(), 'mir-settings-'))
    try {
      const resolved = resolvedConfig({ MIRAGE_HOME: home })
      expect(resolved.ssh_port).toEqual(['', 'default'])
      expect(resolved.ssh_host).toEqual(['127.0.0.1', 'default'])
      expect(resolved.ssh_authorized_keys).toEqual([
        join(home, 'ssh', 'authorized_keys'),
        'default',
      ])
      expect(resolvedConfig({ MIRAGE_HOME: home, MIRAGE_SSH_PORT: '2222' }).ssh_port).toEqual([
        '2222',
        'env MIRAGE_SSH_PORT',
      ])
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})

describe('header', () => {
  it('names the context and its team on a terminal', () => {
    const home = mkdtempSync(join(tmpdir(), 'mir-settings-'))
    vi.stubEnv('MIRAGE_HOME', home)
    vi.stubEnv('MIRAGE_CONTEXT', undefined)
    const tty = process.stderr.isTTY
    const err: string[] = []
    try {
      writeContext('dev', { url: 'https://dev.example', team: 'acme' })
      writeCurrent('dev')
      process.stderr.isTTY = true
      vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
        err.push(String(chunk))
        return true
      })
      header('created w')
      header('deleted w', 'local')
    } finally {
      process.stderr.isTTY = tty
      vi.restoreAllMocks()
      vi.unstubAllEnvs()
      rmSync(home, { recursive: true, force: true })
    }
    expect(err.join('')).toBe('dev · team acme · created w\nlocal · deleted w\n')
  })
})
