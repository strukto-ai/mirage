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
import type { ConfigOf } from '../../vfs/secrets.ts'
import { parseConfigWithSchema, secretStr } from '../../vfs/secrets.ts'
import { HEADER_NAME, HEADER_VALUE } from '../api/constants.ts'

/**
 * How a request authenticates, as one flat block: `bearer` sends
 * `Authorization: Bearer <token>`, `header` sends `<name>: <token>`, `query`
 * adds `<name>=<token>`, `basic` sends `<username>:<token>` as basic auth.
 *
 * One flat strict object, not a union: the snapshot redaction never walks a
 * union's members, so a union would save the token.
 */
export const OpenAPIAuth = z
  .strictObject({
    type: z.enum(['bearer', 'header', 'query', 'basic']),
    token: secretStr(),
    name: z.string().nullish(),
    username: z.string().nullish(),
  })
  .superRefine((auth, ctx) => {
    const named = auth.type === 'header' || auth.type === 'query'
    const hasName = auth.name !== undefined && auth.name !== null
    if (named !== hasName) {
      ctx.addIssue({
        code: 'custom',
        path: ['name'],
        message: named ? `${auth.type} auth needs a name` : `${auth.type} auth takes no name`,
      })
    }
    const basic = auth.type === 'basic'
    if (basic !== (auth.username !== undefined && auth.username !== null)) {
      ctx.addIssue({
        code: 'custom',
        path: ['username'],
        message: basic ? 'basic auth needs a username' : `${auth.type} auth takes no username`,
      })
    }
    if ((auth.type === 'bearer' || auth.type === 'header') && !HEADER_VALUE.test(auth.token)) {
      ctx.addIssue({
        code: 'custom',
        path: ['token'],
        message: 'the token holds a character no header carries',
      })
    }
    if (auth.username?.includes(':') === true) {
      ctx.addIssue({
        code: 'custom',
        path: ['username'],
        message: "a basic auth username cannot hold ':'",
      })
    }
    if (auth.type === 'header' && hasName && !HEADER_NAME.test(auth.name ?? '')) {
      ctx.addIssue({
        code: 'custom',
        path: ['name'],
        message: `'${String(auth.name)}' is not a header name`,
      })
    }
  })

export type OpenAPIAuth = ConfigOf<typeof OpenAPIAuth>

/**
 * Where an API's spec is (an http(s) URL, or in YAML a path), where every
 * request goes (`baseUrl` plus the operation's path; the spec's `servers` are
 * never used), which operations to select, and how requests authenticate.
 */
export const OpenAPIConfig = z
  .strictObject({
    spec: z.string(),
    baseUrl: z.string().refine(
      (value) => {
        if (!URL.canParse(value)) return false
        const url = new URL(value)
        return (
          (url.protocol === 'http:' || url.protocol === 'https:') &&
          url.hostname !== '' &&
          url.search === '' &&
          url.hash === '' &&
          url.username === '' &&
          url.password === ''
        )
      },
      {
        message:
          'base_url must be an http(s) URL with a host and no query, fragment or credentials',
      },
    ),
    tags: z.array(z.string()).readonly().nullish(),
    operations: z.array(z.string()).readonly().nullish(),
    /** Headers every call and the spec fetch carry, such as a User-Agent; auth wins over one of the same name. */
    headers: z
      .record(z.string(), secretStr())
      .superRefine((headers, ctx) => {
        for (const [name, value] of Object.entries(headers)) {
          if (!HEADER_NAME.test(name)) {
            ctx.addIssue({
              code: 'custom',
              path: [name],
              message: `'${name}' is not a header name`,
            })
          } else if (!HEADER_VALUE.test(value)) {
            ctx.addIssue({
              code: 'custom',
              path: [name],
              message: `header '${name}' holds a character no header carries`,
            })
          }
        }
      })
      .nullish(),
    auth: OpenAPIAuth.nullish(),
    /** Each subcommand takes one option per argument; false takes one JSON object instead. */
    flags: z.boolean().default(true),
    /** What a selected operation that cannot become a command does: `skip` leaves it out, `refuse` refuses the whole spec. */
    unsupported: z.enum(['skip', 'refuse']).default('skip'),
  })
  .superRefine((config, ctx) => {
    if (!URL.canParse(config.baseUrl)) return
    const url = new URL(config.baseUrl)
    const host = url.hostname.replace(/^\[|\]$/g, '')
    const local = ['localhost', '127.0.0.1', '::1'].includes(host) || host.endsWith('.localhost')
    const sends =
      (config.auth !== undefined && config.auth !== null) ||
      Object.keys(config.headers ?? {}).length > 0
    if (url.protocol === 'http:' && !local && sends) {
      ctx.addIssue({
        code: 'custom',
        path: ['baseUrl'],
        message: 'auth and headers need an https base_url unless its host is local',
      })
    }
  })

export type OpenAPIConfig = ConfigOf<typeof OpenAPIConfig>

/** `config` checked against OpenAPIConfig, as every config is parsed; ZodError for one it refuses. */
export function parseOpenAPIConfig(config: Record<string, unknown>): OpenAPIConfig {
  return parseConfigWithSchema(OpenAPIConfig, config)
}
