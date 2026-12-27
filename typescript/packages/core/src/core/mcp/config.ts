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
import { checkHeaders, HTTPAuth } from '../../auth/http.ts'
import { OAuthConfig, carriesCredentials } from '../../auth/oauth/config.ts'
import { type ConfigOf, parseConfigWithSchema, secretStr } from '../../vfs/secrets.ts'

/** An MCP server accepts credentials in a request header only. */
export const MCPAuth = HTTPAuth.safeExtend({ type: z.enum(['bearer', 'header', 'basic']) })

export type MCPAuth = ConfigOf<typeof MCPAuth>

/**
 * Where an MCP server is and how to authenticate to it: a URL, or a command a
 * machine runs that speaks MCP on its stdin and stdout; no auth for a public
 * server. `headers` go on every request, such as a second key; auth wins over
 * one of the same name.
 */
export const MCPConfig = z
  .strictObject({
    url: z.string().nullish().describe("The server's Streamable HTTP endpoint."),
    command: z
      .string()
      .nullish()
      .describe('A program that serves MCP on its stdin and stdout, which `machine` runs.'),
    args: z
      .array(z.string())
      .nullish()
      .describe("The command's arguments, each passed as one word."),
    cwd: z
      .string()
      .nullish()
      .describe(
        'The folder on the machine the command starts in; unset, it starts where the machine starts a command.',
      ),
    env: z
      .record(z.string(), secretStr())
      .nullish()
      .describe("The command's environment, such as its token, over the machine's own `env`."),
    machine: z
      .string()
      .nullish()
      .describe('The named machine that runs `command`, never the host.'),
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
    const refuse = (message: string): void => {
      ctx.addIssue({ code: 'custom', message })
    }
    const command = config.command ?? null
    const auth = config.auth ?? null
    const oauth = config.oauth ?? null
    if (((config.url ?? null) === null) === (command === null)) {
      refuse('set url or command, not both')
    } else if (command === null) {
      if (
        [config.args, config.cwd, config.env, config.machine].some(
          (value) => (value ?? null) !== null,
        )
      ) {
        refuse('args, cwd, env and machine go with a command')
      } else if (auth !== null && oauth !== null) {
        refuse('set auth or oauth, not both')
      } else if (
        (auth !== null || oauth !== null || Object.keys(config.headers ?? {}).length > 0) &&
        !carriesCredentials(config.url ?? '')
      ) {
        refuse('MCP auth requires HTTPS or a local HTTP URL')
      }
    } else if (command.trim() === '') {
      refuse('command must not be empty')
    } else if (command.startsWith('-')) {
      refuse("command must not start with '-', which exec can read as an option")
    } else if (command.includes('\0') || config.args?.some((arg) => arg.includes('\0'))) {
      refuse('command and args must not contain NUL')
    } else if ((config.machine ?? '').trim() === '') {
      refuse('a command runs on a named machine')
    } else if ((config.headers ?? null) !== null || auth !== null || oauth !== null) {
      refuse('headers, auth and oauth go with a url, not a command')
    }
  })

export type MCPConfig = ConfigOf<typeof MCPConfig>

/**
 * An MCP server mounted as files: the server, reached by its URL, and what the
 * mount shows of it. `view: all` shows `resources/` and `skills/`;
 * `view: skills` shows only the skills, each one's directory at the mount's
 * root. A mount runs no command, so it takes no `command`, `args`, `cwd`,
 * `env` or `machine`.
 */
export const MCPMountConfig = MCPConfig.safeExtend({
  url: z.string().describe("The server's Streamable HTTP endpoint."),
  command: z.null().nullish(),
  args: z.null().nullish(),
  cwd: z.null().nullish(),
  env: z.null().nullish(),
  machine: z.null().nullish(),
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
