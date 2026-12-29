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

import { oneOf as enumOf, unionOf } from '../sheets/fields.ts'
import type { Enumerated, Fields } from '../sheets/fields.ts'

const oneOf = (type: string, values: string): Enumerated => ({
  ...enumOf(type, values),
  service: 'docs.v1',
})

// Fields a request or a mask may name and this sim does not read.
const unread = (names: string): Fields => names.split(' ').map((name) => [name, null] as const)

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
  ...unread(UNSUPPORTED),
])

const WRITE_CONTROL: Fields = unionOf(
  'control',
  [
    ['requiredRevisionId', 'string'],
    ['targetRevisionId', 'string'],
    ['writeMode', oneOf('WriteControl.WriteMode', 'WRITE_MODE_UNSPECIFIED EDIT SUGGEST')],
  ],
  ['requiredRevisionId', 'targetRevisionId'],
)

/** The body of documents.batchUpdate. */
export const BATCH_UPDATE: Fields = [
  ['requests', { list: REQUEST }],
  ['writeControl', WRITE_CONTROL],
]

/** The answer to documents.batchUpdate. */
export const BATCH_REPLY: Fields = [
  ['replies', null],
  ['writeControl', WRITE_CONTROL],
  ['documentId', 'string'],
  ['suggestionResponses', null],
  ['commentUpdateState', 'string'],
]

/** The query of documents.get. */
export const GET: Fields = [
  [
    'suggestionsViewMode',
    oneOf(
      'SuggestionsViewMode',
      'DEFAULT_FOR_CURRENT_ACCESS SUGGESTIONS_INLINE PREVIEW_SUGGESTIONS_ACCEPTED PREVIEW_WITHOUT_SUGGESTIONS',
    ),
  ],
  ['includeTabsContent', 'bool'],
  [
    'commentsViewMode',
    oneOf(
      'CommentsViewMode',
      'COMMENTS_VIEW_MODE_UNSPECIFIED COMMENTS_VIEW_MODE_DEFAULT_FOR_CURRENT_ACCESS ' +
        'COMMENTS_VIEW_MODE_OMITTED COMMENTS_VIEW_MODE_INCLUDED',
    ),
  ],
]

const PARAGRAPH_ELEMENT: Fields = [
  ['startIndex', 'int32'],
  ['endIndex', 'int32'],
  [
    'textRun',
    [
      ['content', 'string'],
      ...unread('textStyle suggestedInsertionIds suggestedDeletionIds suggestedTextStyleChanges'),
    ],
  ],
  ...unread(
    'autoText pageBreak columnBreak footnoteReference horizontalRule equation inlineObjectElement ' +
      'person richLink dateElement dropdown',
  ),
]

const STRUCTURAL_ELEMENT: Fields = [
  ['startIndex', 'int32'],
  ['endIndex', 'int32'],
  [
    'paragraph',
    [
      ['elements', { list: PARAGRAPH_ELEMENT }],
      ...unread(
        'paragraphStyle suggestedParagraphStyleChanges bullet suggestedBulletChanges ' +
          'positionedObjectIds suggestedPositionedObjectIds',
      ),
    ],
  ],
  ...unread('sectionBreak table tableOfContents'),
]

/** What a tab holds, and a document that is asked for without its tabs. */
export const DOCUMENT_TAB: Fields = [
  ['body', [['content', { list: STRUCTURAL_ELEMENT }]]],
  ...unread(
    'headers footers footnotes documentStyle suggestedDocumentStyleChanges namedStyles ' +
      'suggestedNamedStylesChanges lists namedRanges inlineObjects positionedObjects ' +
      'dropdownDefinitions commentAnchors',
  ),
]

/** A document, as a body creates one and a mask names one: what is null is not looked into. */
export const DOCUMENT: Fields = [
  ['title', 'string'],
  ...DOCUMENT_TAB.filter(([key]) => !['dropdownDefinitions', 'commentAnchors'].includes(key)),
  ['revisionId', 'string'],
  ['suggestionsViewMode', 'string'],
  ['documentId', 'string'],
  [
    'tabs',
    {
      list: [
        [
          'tabProperties',
          [
            ['tabId', 'string'],
            ['title', 'string'],
            ['parentTabId', 'string'],
            ['index', 'int32'],
            ['nestingLevel', 'int32'],
            ['iconEmoji', 'string'],
          ],
        ],
        ['childTabs', null],
        ['documentTab', DOCUMENT_TAB],
      ],
    },
  ],
  ['commentsViewMode', 'string'],
  ...unread('comments suggestions'),
]
