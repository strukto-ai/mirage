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

import type { DevicePipe } from './pipe.ts'

/** Opt-in capability for a RAM byte table with virtual pipe endpoints. */
export abstract class PipeFiles extends Map<string, Uint8Array> {
  abstract pipeOf(key: string): DevicePipe | null
  /**
   * Whether a pipe endpoint sits at `key`, or one a listing shows anywhere
   * below it. A stream the running command writes is in no listing, so it
   * counts at its own name alone.
   */
  abstract holdsPipe(key: string): boolean
}
