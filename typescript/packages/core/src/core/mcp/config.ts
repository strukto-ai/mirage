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

import * as z from 'zod'
import { checkHeaders, OAuthConfig } from '../api/config.ts'
import { HEADER_NAME, HEADER_VALUE } from '../api/constants.ts'
import type { ConfigOf } from '../../vfs/secrets.ts'
import { parseConfigWithSchema, secretStr } from '../../vfs/secrets.ts'

/**
 * How a request to the server authenticates: one header. `bearer` sends
 * `Authorization: Bearer <token>`; `header` sends `<name>: <token>`; `basic`
 * sends `<username>:<token>` as basic auth.
 *
 * One flat strict object, not a union: the snapshot redaction never walks a
 * union's members, so a union would save the token.
 */
export const MCPAuth = z
  .strictObject({
    type: z.enum(['bearer', 'header', 'basic']),
    token: secretStr(),
    name: z.string().nullish(),
    username: z.string().nullish(),
  })
  .superRefine((auth, ctx) => {
    const basic = auth.type === 'basic'
    if (!basic && !HEADER_VALUE.test(auth.token)) {
      ctx.addIssue({
        code: 'custom',
        path: ['token'],
        message: 'the token holds a character no header carries',
      })
    }
    const username = auth.username ?? null
    if (basic !== (username !== null)) {
      ctx.addIssue({
        code: 'custom',
        path: ['username'],
        message: basic ? 'basic auth needs a username' : `${auth.type} auth takes no username`,
      })
    }
    if (username?.includes(':') === true) {
      ctx.addIssue({
        code: 'custom',
        path: ['username'],
        message: "a basic auth username cannot hold ':'",
      })
    }
    if (auth.type !== 'header' && (auth.name ?? null) !== null) {
      ctx.addIssue({
        code: 'custom',
        path: ['name'],
        message: `${auth.type} auth sends Authorization; it takes no name`,
      })
    }
    if (auth.type === 'header') {
      if (auth.name === undefined || auth.name === null) {
        ctx.addIssue({
          code: 'custom',
          path: ['name'],
          message: "header auth needs the header's name",
        })
      } else if (!HEADER_NAME.test(auth.name)) {
        ctx.addIssue({
          code: 'custom',
          path: ['name'],
          message: `'${auth.name}' is not a header name`,
        })
      }
    }
  })

export type MCPAuth = ConfigOf<typeof MCPAuth>

/**
 * Where an MCP server is and how to authenticate to it; no auth for a public
 * server. `headers` go on every request, such as a second key; auth wins over
 * one of the same name.
 */
export const MCPConfig = z
  .strictObject({
    url: z.string().describe("The server's Streamable HTTP endpoint."),
    headers: z
      .record(z.string(), secretStr())
      .superRefine(checkHeaders)
      .nullish()
      .describe(
        'Headers every request carries, such as a second key; `auth` wins over one of the same name.',
      ),
    auth: MCPAuth.nullish().describe(
      'The one header that authenticates every request: `bearer` with a `token`, `header` with a `name` and a `token`, or `basic` with a `username` and a `token`.',
    ),
    oauth: OAuthConfig.nullish().describe(
      'OAuth 2 credentials traded for the bearer token every request carries: `client_id`, and `client_secret`, `refresh_token` or both.',
    ),
  })
  .superRefine((config, ctx) => {
    if ((config.auth ?? null) !== null && (config.oauth ?? null) !== null) {
      ctx.addIssue({ code: 'custom', message: 'set auth or oauth, not both' })
    }
  })

export type MCPConfig = ConfigOf<typeof MCPConfig>

/**
 * An MCP server mounted as files: the server, and what the mount shows of it.
 * `view: all` shows `resources/` and `skills/`; `view: skills` shows only the
 * skills, each one's directory at the mount's root.
 */
export const MCPMountConfig = MCPConfig.safeExtend({
  view: z
    .enum(['all', 'skills'])
    .default('all')
    .describe(
      "What the mount shows: `all`, the `resources/` and `skills/` directories; `skills`, only the skills, each at the mount's root.",
    ),
})

export type MCPMountConfig = ConfigOf<typeof MCPMountConfig>

/** `config` checked against MCPConfig, as every config is parsed; ZodError for one it refuses. */
export function parseMCPConfig(config: Record<string, unknown>): MCPConfig {
  return parseConfigWithSchema(MCPConfig, config)
}
