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

import type { ByteSource, IOResult } from '../io/types.ts'
import type { ExecutionNode } from '../workspace/types.ts'
import type { JobConsole } from '../shell/console/index.ts'
import type { PathSpec } from '../types.ts'
import type { Redirect } from '../shell/types.ts'

/** Runs a prepared command under ordered redirects, gating each target. */
export type RedirectResult = [ByteSource | null, IOResult, ExecutionNode]
export type RedirectRun = (
  stdin: ByteSource | null,
  sink: JobConsole | undefined,
  paths: readonly PathSpec[],
) => Promise<RedirectResult>
/** The gate is shown the redirect that opens the last target, null when no one redirect does. */
export type RedirectGuard = (
  paths: readonly PathSpec[],
  stdin: ByteSource | null,
  opening: Redirect | null,
) => Promise<RedirectResult | null>
export type RedirectRunner = (
  run: RedirectRun,
  guard: RedirectGuard | undefined,
  name: string,
  args: readonly string[],
) => Promise<RedirectResult>

/** Whether this read may use a listing and whether it did. */
export interface ListingRead {
  /**
   * Ask the service, for what it holds now, past what the running command
   * keeps of its earlier answers.
   */
  readonly direct: boolean
  readonly path?: string
  reused: boolean
}
