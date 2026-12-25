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

import type { AskFn } from '../api/client.ts'
import { type TokenManager, gmailBase, googleGet } from '../google/client.ts'

export interface GmailLabel {
  id: string
  name?: string
  type?: string
}

export async function listLabels(tokenManager: TokenManager, ask?: AskFn): Promise<GmailLabel[]> {
  const url = `${gmailBase(tokenManager)}/users/me/labels`
  const data = (await googleGet(tokenManager, url, undefined, ask)) as {
    labels?: GmailLabel[]
  }
  return data.labels ?? []
}
