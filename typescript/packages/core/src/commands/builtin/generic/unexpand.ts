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

import { specOf } from '../../spec/builtins.ts'
import { FlagView } from '../../spec/flag_view.ts'
import type { FlagValue } from '../../spec/types.ts'
import type { CommandOutput } from '../../../io/types.ts'
import type { PathSpec, ReadStreamFn } from '../../../types.ts'
import type { Context } from '../../config.ts'
import { convertTabs } from './expand.ts'

interface UnexpandFlags {
  readonly tabs: readonly string[]
  readonly allSpaces: boolean
}

export function parseFlags(bag: Record<string, FlagValue>): UnexpandFlags {
  const fl = new FlagView(bag, specOf('unexpand'))
  const tabs = fl.asList('tabs')
  return { tabs, allSpaces: (fl.asBool('all') || tabs.length > 0) && !fl.asBool('first_only') }
}

export async function unexpandGeneric(
  paths: PathSpec[],
  ctx: Context,
  stream: ReadStreamFn,
): Promise<CommandOutput> {
  const parsed = parseFlags(ctx.flags)
  return convertTabs('unexpand', parsed.tabs, paths, ctx, stream, { all: parsed.allSpaces })
}
