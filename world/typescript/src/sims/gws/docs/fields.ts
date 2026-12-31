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

const DIMENSION: Fields = [
  ['magnitude', 'double'],
  ['unit', oneOf('Dimension.Unit', 'UNIT_UNSPECIFIED PT')],
]
const RGB: Fields = [
  ['red', 'float'],
  ['green', 'float'],
  ['blue', 'float'],
]
const COLOR: Fields = [['color', [['rgbColor', RGB]]]]
const LINK_TARGET: Fields = [
  ['id', 'string'],
  ['tabId', 'string'],
]

/** How text looks: every property it can be given, in the order Docs answers them. */
export const TEXT_STYLE: Fields = [
  ['bold', 'bool'],
  ['italic', 'bool'],
  ['underline', 'bool'],
  ['strikethrough', 'bool'],
  ['smallCaps', 'bool'],
  ['backgroundColor', COLOR],
  ['foregroundColor', COLOR],
  ['fontSize', DIMENSION],
  [
    'weightedFontFamily',
    [
      ['fontFamily', 'string'],
      ['weight', 'int32'],
    ],
  ],
  [
    'baselineOffset',
    oneOf('TextStyle.BaselineOffset', 'BASELINE_OFFSET_UNSPECIFIED NONE SUPERSCRIPT SUBSCRIPT'),
  ],
  [
    'link',
    [
      ['url', 'string'],
      ['tabId', 'string'],
      ['bookmarkId', 'string'],
      ['headingId', 'string'],
      ['bookmark', LINK_TARGET],
      ['heading', LINK_TARGET],
    ],
  ],
]

const UPDATE_TEXT_STYLE: Fields = [
  ['textStyle', TEXT_STYLE],
  ['range', RANGE],
  ['fields', 'string'],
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
  'updateTableCellStyle updateTableColumnProperties updateTableRowStyle'

const REQUEST: Fields = unionOf('request', [
  ['insertText', INSERT_TEXT],
  ['deleteContentRange', [['range', RANGE]]],
  ['replaceAllText', REPLACE_ALL_TEXT],
  ['updateTextStyle', UPDATE_TEXT_STYLE],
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

const TAB_PROPERTIES: Fields = [
  ['tabId', 'string'],
  ['title', 'string'],
  ['parentTabId', 'string'],
  ['index', 'int32'],
  ['nestingLevel', 'int32'],
  ['iconEmoji', 'string'],
]

// A mask may name any Docs response, even one the batch cannot produce.
const RESPONSE: Fields = [
  ['replaceAllText', [['occurrencesChanged', 'int32']]],
  ['createNamedRange', [['namedRangeId', 'string']]],
  ['insertInlineImage', [['objectId', 'string']]],
  ['insertInlineSheetsChart', [['objectId', 'string']]],
  ['createHeader', [['headerId', 'string']]],
  ['createFooter', [['footerId', 'string']]],
  ['createFootnote', [['footnoteId', 'string']]],
  ['addDocumentTab', [['tabProperties', TAB_PROPERTIES]]],
  ['insertComment', unread('commentThread')],
  ['addCommentReply', unread('post')],
  ['createDropdownDefinition', unread('dropdownDefinition')],
  ['insertDropdown', unread('dropdown')],
]

const SUGGESTION_RESPONSE = unread(
  'createdSuggestionIds deletedSuggestionIds acceptedSuggestionIds rejectedSuggestionIds ' +
    'updatedSummarySuggestionIds',
)

/** The answer to documents.batchUpdate. */
export const BATCH_REPLY: Fields = [
  ['replies', { list: RESPONSE }],
  ['writeControl', WRITE_CONTROL],
  ['documentId', 'string'],
  ['suggestionResponses', { list: SUGGESTION_RESPONSE }],
  ['commentUpdateState', 'string'],
]

const VIEW_MODES: Fields = [
  [
    'suggestionsViewMode',
    oneOf(
      'SuggestionsViewMode',
      'DEFAULT_FOR_CURRENT_ACCESS SUGGESTIONS_INLINE PREVIEW_SUGGESTIONS_ACCEPTED PREVIEW_WITHOUT_SUGGESTIONS',
    ),
  ],
  [
    'commentsViewMode',
    oneOf(
      'CommentsViewMode',
      'COMMENTS_VIEW_MODE_UNSPECIFIED COMMENTS_VIEW_MODE_DEFAULT_FOR_CURRENT_ACCESS ' +
        'COMMENTS_VIEW_MODE_OMITTED COMMENTS_VIEW_MODE_INCLUDED',
    ),
  ],
]

/** The query of documents.get. */
export const GET: Fields = [...VIEW_MODES, ['includeTabsContent', 'bool']]

const BORDER: Fields = [
  ['color', COLOR],
  ['width', DIMENSION],
  ['padding', DIMENSION],
  ['dashStyle', null],
]
const PARAGRAPH_STYLE: Fields = [
  ...unread(
    'headingId namedStyleType alignment lineSpacing direction spacingMode keepLinesTogether ' +
      'keepWithNext avoidWidowAndOrphan pageBreakBefore',
  ),
  ['spaceAbove', DIMENSION],
  ['spaceBelow', DIMENSION],
  ['borderBetween', BORDER],
  ['borderTop', BORDER],
  ['borderBottom', BORDER],
  ['borderLeft', BORDER],
  ['borderRight', BORDER],
  ['indentFirstLine', DIMENSION],
  ['indentStart', DIMENSION],
  ['indentEnd', DIMENSION],
  [
    'tabStops',
    {
      list: [
        ['offset', DIMENSION],
        ['alignment', null],
      ],
    },
  ],
  ['shading', [['backgroundColor', COLOR]]],
]

const PARAGRAPH_ELEMENT: Fields = [
  ['startIndex', 'int32'],
  ['endIndex', 'int32'],
  [
    'textRun',
    [
      ['content', 'string'],
      ['textStyle', TEXT_STYLE],
      ...unread('suggestedInsertionIds suggestedDeletionIds suggestedTextStyleChanges'),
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
      ['paragraphStyle', PARAGRAPH_STYLE],
      ...unread(
        'suggestedParagraphStyleChanges bullet suggestedBulletChanges ' +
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

// A child has the same fields as its parent at every depth.
const TAB: Fields = [
  ['tabProperties', TAB_PROPERTIES],
  [
    'childTabs',
    {
      get list(): Fields {
        return TAB
      },
    },
  ],
  ['documentTab', DOCUMENT_TAB],
]

/** A document, as a body creates one and a mask names one: what is null is not looked into. */
export const DOCUMENT: Fields = [
  ['title', 'string'],
  ...DOCUMENT_TAB.filter(([key]) => !['dropdownDefinitions', 'commentAnchors'].includes(key)),
  ['revisionId', 'string'],
  ...VIEW_MODES,
  ['documentId', 'string'],
  ['tabs', { list: TAB }],
  ...unread('comments suggestions'),
]
