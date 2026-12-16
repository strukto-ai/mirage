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

/** One file a skill's manifest names (SEP-2640): its URI and byte size. */
export const SkillFile = z.looseObject({
  uri: z.string(),
  size: z.number().int().nullish(),
})

export type SkillFile = z.infer<typeof SkillFile>

/**
 * One skill `skills/list` answers (SEP-2640): its SKILL.md's URI, and every
 * file of the skill, or `dynamic` for a skill whose files the server does not
 * list.
 */
export const Skill = z.looseObject({
  uri: z.string(),
  resources: z.union([z.array(SkillFile), z.string()]).default('dynamic'),
})

export type Skill = z.infer<typeof Skill>

/** The skills extension's listing request, from a cursor or from the start. */
export interface ListSkillsRequest {
  method: 'skills/list'
  params?: { cursor: string }
}

/** One page of `skills/list`. */
export const ListSkillsResult = z.looseObject({
  skills: z.array(Skill).default([]),
  nextCursor: z.string().nullish(),
})
