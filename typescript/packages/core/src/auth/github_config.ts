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
import { secretStr } from '../secrets/schema.ts'

/**
 * A GitHub App installation that mirage mints tokens for. Each token lasts an
 * hour; mirage mints the next one before the last expires, so a long-lived
 * VFS or `gh` install keeps working.
 */
export const GitHubAppAuth = z.preprocess(
  (input: unknown): unknown => {
    if (input === null || typeof input !== 'object' || Array.isArray(input)) return input
    // The snake_case spellings an `app` block arrives in from yaml or
    // python. The config loader renames only top-level keys, so the nested
    // block does its own, as `AWSSMConfig` does.
    const camels: Readonly<Record<string, string>> = {
      app_id: 'appId',
      private_key: 'privateKey',
      installation_id: 'installationId',
    }
    const out: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(input)) {
      const camel = camels[key]
      // Both spellings of one field is refused rather than settled by
      // insertion order: the snake key stays and the strict object
      // reports it, as python reports the camel one.
      if (camel === undefined || Object.hasOwn(input, camel)) out[key] = value
      else out[camel] = value
    }
    return out
  },
  z.strictObject({
    appId: z.union([z.number().int(), z.string()]).describe("The App's ID, or its client ID."),
    privateKey: secretStr().describe(
      "The App's private key, PEM, PKCS#1 as GitHub downloads it or PKCS#8.",
    ),
    installationId: z.number().int().describe('The installation the tokens act for.'),
    repositories: z
      .array(z.string())
      .optional()
      .describe(
        'Repository names the tokens are narrowed to. Unset reaches every repository the installation does.',
      ),
    permissions: z
      .record(z.string(), z.string())
      .optional()
      .describe(
        'Permissions the tokens are narrowed to, such as `{ contents: "read" }`. Unset grants all the installation has.',
      ),
  }),
)

export type GitHubAppAuth = z.infer<typeof GitHubAppAuth>
