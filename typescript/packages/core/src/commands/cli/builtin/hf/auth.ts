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

import type { CommandFnResult, Context } from '../../../config.ts'
import type { PathSpec } from '../../../../types.ts'
import type { HfAccountClient } from '../../../../core/hf_hub/client.ts'
import { whoami } from '../../../../core/hf_hub/account.ts'
import { API_BASE } from '../../../../core/hf_hub/constants.ts'
import { FlagView } from '../../../spec/index.ts'
import { outputFormat, requireToken, resultText, textOut } from './client.ts'
import { rstripSlash } from '../../../../utils/slash.ts'

/** Print the account the configured token belongs to. */
export async function whoamiCmd(
  client: HfAccountClient,
  _paths: PathSpec[],
  _texts: string[],
  ctx: Context,
): Promise<CommandFnResult> {
  const mode = outputFormat(new FlagView(ctx.flags, ctx.spec))
  requireToken(client, 'auth whoami')
  const account = await whoami(client)
  const fields: Record<string, string> = {
    user: typeof account.name === 'string' ? account.name : '',
  }
  const orgs = account.orgs
  const members: string[] = []
  for (const org of Array.isArray(orgs) ? orgs : []) {
    if (typeof org === 'object' && org !== null) {
      const name = (org as { name?: unknown }).name
      if (typeof name === 'string') members.push(name)
    }
  }
  if (members.length > 0) fields.orgs = members.join(',')
  const endpoint = rstripSlash(client.endpoint)
  if (endpoint !== API_BASE) fields.endpoint = endpoint
  return textOut(resultText(mode, 'Logged in', fields))
}

/**
 * List the stored access tokens.
 *
 * A workspace has no token store: an install carries exactly one credential,
 * given to it by the embedding program. So this reports that one under
 * upstream's own two-column shape rather than pretending to a set it cannot
 * hold, and reports nothing when there is none.
 */
export async function listCmd(
  client: HfAccountClient,
  _paths: PathSpec[],
  _texts: string[],
  _ctx: Context,
): Promise<CommandFnResult> {
  const rows = ['NAME'.padEnd(20) + ' ' + 'TOKEN']
  if (client.token !== undefined && client.token !== '') {
    const account = await whoami(client)
    const name = typeof account.name === 'string' ? account.name : 'install'
    rows.push(name.padEnd(20) + ' ' + '*'.repeat(8))
  }
  return textOut(`${rows.join('\n')}\n`)
}
