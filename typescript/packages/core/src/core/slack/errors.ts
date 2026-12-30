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

import { ApiError } from '../api/errors.ts'
import type { SlackResponse } from './types.ts'

export class SlackApiError extends ApiError {
  constructor(
    public readonly endpoint: string,
    public readonly slackError: string,
    public readonly needed: string | null = null,
    public readonly provided: string | null = null,
    status: number | null = null,
    public readonly payload: SlackResponse | null = null,
  ) {
    super(formatSlackErrorMessage(endpoint, slackError, needed, provided), status)
    this.name = 'SlackApiError'
  }
}

export function formatSlackErrorMessage(
  endpoint: string,
  slackError: string,
  needed: string | null,
  provided: string | null,
): string {
  const base = `Slack API error (${endpoint}): ${slackError}`
  if (slackError !== 'missing_scope' || needed === null || needed === '') return base
  const providedRepr = provided !== null && provided !== '' ? provided : '(none)'
  return `${base} (needed: ${needed}; provided: ${providedRepr})`
}
