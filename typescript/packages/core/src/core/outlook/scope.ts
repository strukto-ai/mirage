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

import { Codec, DATE } from '../hierarchy/codec.ts'
import { makeDetectScope, Scope, Slot } from '../hierarchy/scope.ts'
import { ContentType } from '../../types.ts'

export const OUTLOOK_JSON = new Codec({ suffix: '.outlook.json' })

// A mail folder nests child folders to any depth, so the folder is a run of
// segments; a day under it is the segment after the run.
const FOLDER = [new Slot('folder', undefined, null, true)] as const
const DAY = [...FOLDER, new Slot('day', DATE)] as const
// A subject is sanitized, which collapses every run of underscores, while a
// Graph id may hold "__" itself: the name splits on its first "__".
const ATTACHMENT_DIR = new Slot('attachment_dir', undefined, 'message_id', false, 'first')

// One description of the tree: readdir, stat, read and search all classify
// through it. A folder's run matches any path, so it is declared last, and a
// child folder whose name reads as a date is listed with its id, so a date
// segment below a folder is always a day.
export const SCOPES: readonly Scope[] = [
  new Scope({
    kind: 'message',
    segments: [...DAY, new Slot('message', OUTLOOK_JSON, 'message_id', false, 'first')],
    leaf: true,
    filetype: ContentType.JSON,
  }),
  new Scope({ kind: 'attachment_dir', segments: [...DAY, ATTACHMENT_DIR] }),
  new Scope({
    kind: 'attachment',
    segments: [...DAY, ATTACHMENT_DIR, new Slot('filename')],
    leaf: true,
  }),
  new Scope({ kind: 'day', segments: DAY }),
  new Scope({ kind: 'folder', segments: FOLDER }),
]

export const detectScope = makeDetectScope(SCOPES)

// The message files the search answers for, one glob per folder depth up to
// three folders deep, each spelled in the VFS.md an agent reads; a message
// below a deeper folder is read as usual.
export const SEARCHABLE: readonly string[] = Array.from(
  { length: 3 },
  (_, i) => `${Array.from({ length: i + 2 }, () => '*').join('/')}/*.outlook.json`,
)
