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

import type { MCPAccessor } from '../../../accessor/mcp.ts'
import { IOResult, type CommandOutput } from '../../../io/types.ts'
import type { PathSpec } from '../../../types.ts'
import type { Context } from '../../config.ts'
import { FlagView } from '../../spec/flag_view.ts'
import { Argument, CommandSpec } from '../../spec/types.ts'
import { failed, listed, shown } from './call.ts'
import { GET_PROMPT, LIST_PROMPTS } from './constants.ts'
import { encodeText, lossyText } from '../../../shell/bytes.ts'

/**
 * The two subcommands a server's prompts become: one lists them and the
 * arguments each takes, one fills a prompt and prints it.
 */
export function promptLeaves(): [CommandSpec, CommandSpec] {
  return [
    new CommandSpec({
      name: LIST_PROMPTS,
      description:
        "List the server's prompts and the arguments each takes, one JSON object a line.",
    }),
    new CommandSpec({
      name: GET_PROMPT,
      description: 'Fill one prompt and print its messages.',
      arguments: [
        new Argument('NAME', { help: "the prompt's name" }),
        new Argument('--arg', {
          action: 'append',
          metavar: 'KEY=VALUE',
          help: 'one argument of the prompt; repeat for each',
        }),
      ],
      allowAbbrev: false,
    }),
  ]
}

/** Print every prompt as one compact JSON object a line, as the server lists them. */
export async function listPrompts(
  accessor: MCPAccessor,
  _paths: PathSpec[],
  _texts: string[],
  ctx: Context,
): Promise<CommandOutput> {
  let prompts
  try {
    prompts = await accessor.listPrompts(ctx.signal)
  } catch (error) {
    return failed(LIST_PROMPTS, error, ctx)
  }
  return [listed(prompts), new IOResult()]
}

/**
 * Fill one prompt with its `--arg` pairs and print each message as its role,
 * a colon and its content (text as it is, a binary block as a one-line note).
 */
export async function getPrompt(
  accessor: MCPAccessor,
  _paths: PathSpec[],
  texts: string[],
  ctx: Context,
): Promise<CommandOutput> {
  const args: Record<string, string> = {}
  for (const pair of new FlagView(ctx.flags, ctx.spec).asList('arg')) {
    const cut = pair.indexOf('=')
    if (cut < 1) {
      const message = `${GET_PROMPT}: --arg: expected KEY=VALUE, got '${pair}'\n`
      return [null, new IOResult({ exitCode: 2, stderr: encodeText(message) })]
    }
    args[lossyText(pair.slice(0, cut))] = lossyText(pair.slice(cut + 1))
  }
  let result
  try {
    result = await accessor.getPrompt(texts[0] ?? '', args, ctx.signal)
  } catch (error) {
    return failed(GET_PROMPT, error, ctx)
  }
  const text = result.messages
    .map((message) => `${message.role}: ${shown(message.content)}`)
    .join('\n')
  return [encodeText(text === '' || text.endsWith('\n') ? text : `${text}\n`), new IOResult()]
}
