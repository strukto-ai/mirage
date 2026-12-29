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

import { unionOf } from '../sheets/fields.ts'
import type { Fields } from '../sheets/fields.ts'

const LOCATION: Fields = [
  ['segmentId', 'string'],
  ['index', 'int32'],
  ['tabId', 'string'],
]

const END_OF_SEGMENT: Fields = [
  ['segmentId', 'string'],
  ['tabId', 'string'],
]

const RANGE: Fields = [
  ['segmentId', 'string'],
  ['startIndex', 'int32'],
  ['endIndex', 'int32'],
  ['tabId', 'string'],
]

const INSERT_TEXT: Fields = unionOf(
  'insertion_location',
  [
    ['text', 'string'],
    ['location', LOCATION],
    ['endOfSegmentLocation', END_OF_SEGMENT],
  ],
  ['location', 'endOfSegmentLocation'],
)

const REPLACE_ALL_TEXT: Fields = [
  [
    'containsText',
    [
      ['text', 'string'],
      ['matchCase', 'bool'],
      ['searchByRegex', 'bool'],
    ],
  ],
  ['replaceText', 'string'],
  ['tabsCriteria', [['tabIds', { list: 'string' }]]],
]

// The kinds the API's discovery document lists and this sim does not apply.
const UNSUPPORTED =
  'acceptSuggestion addCommentReply addDocumentTab createDropdownDefinition createFooter createFootnote ' +
  'createHeader createNamedRange createParagraphBullets deleteComment deleteCommentReply ' +
  'deleteDropdownDefinition deleteFooter deleteHeader deleteNamedRange deleteParagraphBullets ' +
  'deletePositionedObject deleteSuggestion deleteTab deleteTableColumn deleteTableRow insertComment ' +
  'insertDate insertDropdown insertInlineImage insertPageBreak insertPerson insertRichLink ' +
  'insertSectionBreak insertTable insertTableColumn insertTableRow mergeTableCells pinTableHeaderRows ' +
  'rejectSuggestion replaceImage replaceNamedRangeContent unmergeTableCells updateCommentPost ' +
  'updateDocumentStyle updateDocumentTabProperties updateDropdownDefinitionProperties ' +
  'updateDropdownProperties updateNamedStyle updateParagraphStyle updateSectionStyle ' +
  'updateTableCellStyle updateTableColumnProperties updateTableRowStyle updateTextStyle'

const REQUEST: Fields = unionOf('request', [
  ['insertText', INSERT_TEXT],
  ['deleteContentRange', [['range', RANGE]]],
  ['replaceAllText', REPLACE_ALL_TEXT],
  ...UNSUPPORTED.split(' ').map((kind) => [kind, null] as const),
])

/** The body of documents.batchUpdate. */
export const BATCH_UPDATE: Fields = [
  ['requests', { list: REQUEST }],
  ['writeControl', null],
]
