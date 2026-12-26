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

import type { SlackAccessor } from '../../../../accessor/slack.ts'
import { compactJsonText } from '../../../../core/render/json.ts'
import { SlackApiError } from '../../../../core/slack/client.ts'
import { IOResult } from '../../../../io/types.ts'
import type { JsonValue } from '../../../../types.ts'
import type { CommandFnResult, Context } from '../../../config.ts'
import { UsageError } from '../../../errors.ts'
import { FlagView } from '../../../spec/flag_view.ts'
import { jsonObject } from '../../operand.ts'
import { encodeText } from '../../../../shell/bytes.ts'

function parameters(
  texts: string[],
  fl: FlagView,
): [Record<string, string>, false] | [Record<string, JsonValue>, true] {
  const json = fl.asStr('json')
  const data = fl.asStr('data')
  if (json !== undefined && data !== undefined) {
    throw new UsageError(
      'if any flags in the group [json data] are set none of the others can be; [data json] were all set',
      1,
    )
  }
  if (data !== undefined) return [Object.fromEntries(new URLSearchParams(`?${data}`)), false]
  const first = texts[0] ?? ''
  if (
    json !== undefined ||
    (texts.length === 1 && (first.startsWith('{') || first.startsWith('[')))
  ) {
    try {
      return [jsonObject([json ?? first]), true]
    } catch {
      throw new UsageError('expected a JSON object', 1)
    }
  }
  const fields = Object.fromEntries(
    texts.map((word): [string, string] => {
      const at = word.indexOf('=')
      if (at < 0)
        throw new UsageError(
          `invalid parameter ${JSON.stringify(word)}: must be in key=value format (invalid_arguments)`,
          1,
        )
      return [word.slice(0, at), word.slice(at + 1)]
    }),
  )
  return [fields, false]
}

export async function api(
  method: string,
  accessor: SlackAccessor,
  texts: string[],
  ctx: Context,
): Promise<CommandFnResult> {
  const transport = accessor.transport
  const render = (text: string): Uint8Array => encodeText(transport.mask?.(text) ?? text)
  try {
    const fl = new FlagView(ctx.flags, ctx.spec)
    const [fields, json] = parameters(texts, fl)
    if (Object.hasOwn(fields, 'token')) throw new UsageError('token is managed by the workspace', 1)
    const verb = fl.asStr('method', 'POST').toUpperCase()
    if (verb !== 'GET' && verb !== 'POST')
      throw new UsageError('expected GET or POST for --method', 1)
    let payload
    if (verb === 'GET') {
      if (json) throw new UsageError('GET does not accept a JSON body', 1)
      payload = await transport.call(method, fields)
    } else {
      payload = await transport.call(method, undefined, json ? fields : new URLSearchParams(fields))
    }
    return [render(compactJsonText(payload)), new IOResult()]
  } catch (error) {
    if (error instanceof UsageError)
      return [new Uint8Array(), new IOResult({ exitCode: 1, stderr: render(`${error.message}\n`) })]
    if (!(error instanceof SlackApiError)) throw error
    const stderr = render(
      `The following error was returned by the ${method} Slack API method\n\n${error.slackError}\n`,
    )
    const out = error.payload === null ? null : render(compactJsonText(error.payload))
    return [out, new IOResult({ exitCode: 1, stderr })]
  }
}
