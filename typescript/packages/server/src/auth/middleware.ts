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

import { timingSafeEqual } from 'node:crypto'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { createRemoteJWKSet } from 'jose'

import { AuthMode, PROTECTED_RESOURCE_PATH, type AuthConfig } from './config.ts'
import { JWTVerificationError, verifyJwt } from './jwt.ts'
import { errorResponse, HttpError } from '../errors.ts'
import { getLogger } from '@struktoai/mirage-core/utils/log'

const logger = getLogger('mirage.server.auth.middleware')

declare module 'fastify' {
  interface FastifyRequest {
    /**
     * Who the request runs as: the JWT's `sub` in jwt mode, null when
     * the mode names no account (local or shared token), which may use
     * every workspace.
     */
    account: string | null
    /** Aborted when the client goes away before its answer has finished. */
    closed: AbortSignal
  }
}

const BEARER_PREFIX = 'Bearer '
export const PUBLIC_PATHS: ReadonlySet<string> = new Set([
  '/v1/health',
  '/v1/daemon/ready',
  PROTECTED_RESOURCE_PATH,
])
const JWT_SHAPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/

function extractBearer(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string' || !raw.startsWith(BEARER_PREFIX)) return undefined
  const value = raw.slice(BEARER_PREFIX.length).trim()
  return value.length > 0 ? value : undefined
}

type CredentialVerifier = (
  authorization: string | undefined,
) => Promise<{ account: string | null } | string>

/**
 * The check `config` asks of each request, on any host: given the
 * request's `Authorization` header it answers the account the request
 * runs as (null when the mode names none), or why it is refused. Null
 * when the mode checks nothing, a local daemon with no token.
 */
export function authenticator(config: AuthConfig): CredentialVerifier | null {
  if (config.mode === AuthMode.Local && config.localToken === undefined) return null
  // The issuer's published keys, cached and fetched again for a key id
  // they do not hold, so a key rotation needs no restart.
  const keySet =
    config.jwt?.jwksUrl !== undefined ? createRemoteJWKSet(new URL(config.jwt.jwksUrl)) : undefined
  return async (authorization) => {
    const token = extractBearer(authorization)
    if (token === undefined) return 'missing bearer token'
    if (config.mode === AuthMode.Jwt) {
      if (config.jwt === undefined || !JWT_SHAPE.test(token)) return 'token shape is not a JWT'
      try {
        const claims = await verifyJwt(token, config.jwt, keySet)
        // verifyJwt refuses a token without one; null would be refused
        // too, since jwt mode requires an account.
        return { account: claims.sub ?? null }
      } catch (e) {
        return e instanceof JWTVerificationError ? e.message : String(e)
      }
    }
    const expected = config.mode === AuthMode.Local ? config.localToken : config.bearerToken
    const given = Buffer.from(token)
    const wanted = Buffer.from(expected ?? '')
    if (expected === undefined || given.length !== wanted.length) return 'bearer mismatch'
    if (!timingSafeEqual(given, wanted)) return 'bearer mismatch'
    return { account: null }
  }
}

async function unauthorized(reply: FastifyReply, reason: string): Promise<void> {
  logger.warn?.(`rejecting request from ${reply.request.ip}: ${reason}`)
  await errorResponse(
    reply,
    new HttpError('unauthorized', 'unauthorized', { headers: { 'WWW-Authenticate': 'Bearer' } }),
  )
}

export function registerAuth(
  app: FastifyInstance,
  config: AuthConfig,
  check = authenticator(config),
): void {
  app.decorateRequest('account', null)
  if (check === null) {
    logger.warn?.(
      'daemon starting without bearer auth; anyone who can reach it can drive it. ' +
        'Set MIRAGE_AUTH_TOKEN or use a non-local MIRAGE_AUTH_MODE to enforce authentication.',
    )
  }
  app.addHook('onRequest', async (req, reply) => {
    if (PUBLIC_PATHS.has(req.url.split('?', 1)[0] ?? '')) return
    if (check === null) return
    const answer = await check(req.headers.authorization)
    if (typeof answer === 'string') {
      await unauthorized(reply, answer)
      return
    }
    req.account = answer.account
  })
}

export function registerE2BAuth(
  app: FastifyInstance,
  check: CredentialVerifier | null,
  lifecycle: (request: FastifyRequest) => boolean,
  sandboxAccount: (request: FastifyRequest) => string | null,
): void {
  app.decorateRequest('account', null)
  app.addHook('onRequest', async (req, reply) => {
    if (!lifecycle(req)) {
      req.account = sandboxAccount(req)
      return
    }
    const key = req.headers['x-api-key']
    const answer =
      check === null || typeof key !== 'string' || key.trim() === ''
        ? 'missing or unconfigured API key'
        : await check(`${BEARER_PREFIX}${key}`)
    if (typeof answer === 'string') {
      logger.warn?.(`rejecting request from ${req.ip}: ${answer}`)
      void reply.code(401).send({ code: 401, message: 'unauthorized' })
      return
    }
    req.account = answer.account
  })
}
