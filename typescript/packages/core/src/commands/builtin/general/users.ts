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

import type { PathSpec } from '../../../types.ts'
import type { BackendClient } from '../../../core/api/base.ts'
import { IOResult } from '../../../io/types.ts'
import { command } from '../../registry.ts'
import { specOf } from '../../spec/builtins.ts'
import { extraOperandError } from '../../spec/usage.ts'
import type { CommandFnResult, Context } from '../../types.ts'

// Nobody logs in to a workspace, so the list is empty.
function users(
  _client: BackendClient,
  _paths: PathSpec[],
  texts: string[],
  _ctx: Context,
): CommandFnResult {
  const extra = texts[1]
  if (extra !== undefined) throw extraOperandError('users', extra)
  return [null, new IOResult()]
}

export const GENERAL_USERS = command({ name: 'users', vfs: null, spec: specOf('users'), fn: users })
