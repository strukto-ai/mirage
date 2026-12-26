import { HttpError } from '../errors.ts'
import * as constants from './constants.ts'
import { SandboxNotRunning } from './errors.ts'
import { isLive, type SandboxRecord } from './sandbox.ts'

export type AccessHeaders = Readonly<Record<string, string | readonly string[] | undefined>>

/** Whether two tokens match, in time that depends only on their length. */
function sameToken(expected: string, presented: string): boolean {
  const left = new TextEncoder().encode(expected)
  const right = new TextEncoder().encode(presented)
  if (left.length !== right.length) return false
  let difference = 0
  left.forEach((byte, i) => {
    difference |= byte ^ (right[i] ?? 0)
  })
  return difference === 0
}

/** The sandbox a data request's routing headers name, or null. */
export function sandboxIdOf(headers: AccessHeaders): string | null {
  const id = headers['e2b-sandbox-id']
  if (typeof id !== 'string' || id === '' || headers['e2b-sandbox-port'] !== constants.ENVD_PORT) {
    return null
  }
  return id
}

/** Refuse a data request that `record`, the sandbox its headers name, does not admit. */
export function verifyAccess(
  headers: AccessHeaders,
  record: SandboxRecord | null,
): asserts record is SandboxRecord {
  const id = sandboxIdOf(headers)
  if (id === null) throw new HttpError('invalid_request', 'invalid sandbox routing headers')
  const token = headers['x-access-token']
  if (typeof token !== 'string' || token === '') {
    throw new HttpError('unauthorized', 'invalid sandbox access token')
  }
  if (record?.sandboxId !== id || !isLive(record)) throw new SandboxNotRunning()
  if (!sameToken(record.accessToken, token)) {
    throw new HttpError('unauthorized', 'invalid sandbox access token')
  }
  const authorization = headers.authorization
  if (
    typeof authorization === 'string' &&
    /^basic /i.test(authorization) &&
    authorization.slice(6) !== 'dXNlcjo='
  ) {
    throw new HttpError('invalid_request', 'only the default sandbox user is supported')
  }
}

/** Resolve a live entry for the routing headers before admitting its workspace. */
export function requireSandbox<T extends { readonly record: SandboxRecord }>(
  headers: AccessHeaders,
  active: (id: string) => T | null,
): T {
  const id = sandboxIdOf(headers)
  const held = id === null ? null : active(id)
  verifyAccess(headers, held?.record ?? null)
  if (held === null) throw new SandboxNotRunning()
  return held
}
