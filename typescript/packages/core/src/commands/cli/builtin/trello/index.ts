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

import { TrelloAccessor } from '../../../../accessor/trello.ts'
import { HttpTrelloTransport } from '../../../../core/trello/client.ts'
import { TrelloConfig } from '../../../../core/trello/config.ts'
import { Argument, CommandSpec } from '../../../spec/types.ts'
import { CLI, CLIHandler, lazyVerb } from '../../types.ts'

const BOARD = new Argument('BOARD_ID', { help: 'Trello board ID' })

const LIST = new Argument('LIST_ID', { help: 'Trello list ID' })

const CARD = new Argument('CARD_ID', { help: 'Trello card ID' })

const CARD_ID = new Argument('--card_id', { help: 'Trello card ID' })

const LIST_ID = new Argument('--list_id', { help: 'Trello list ID' })

const LABEL_ID = new Argument('--label_id', { help: 'Trello label ID' })

const DESC = new Argument('--desc', { help: 'Inline description text' })

const DESC_FILE = new Argument('--desc_file', {
  type: 'path',
  help: 'Path to file containing description',
})

const TEXT = new Argument('--text', { help: 'Inline comment text' })

const TEXT_FILE = new Argument('--text_file', {
  type: 'path',
  help: 'Path to file containing text',
})

export const TRELLO = new CLI({
  spec: new CommandSpec({
    name: 'trello',
    description: 'Custom Trello CLI for Mirage',
    epilog: 'List your boards with trello board list.',
    subcommands: [
      new CommandSpec({
        name: 'board',
        description: 'Read boards',
        subcommands: [
          new CommandSpec({ name: 'list', description: 'List the boards in scope as JSON' }),
          new CommandSpec({ name: 'show', description: 'Get one board by ID', arguments: [BOARD] }),
          new CommandSpec({
            name: 'members',
            description: "List a board's members",
            arguments: [BOARD],
          }),
        ],
      }),
      new CommandSpec({
        name: 'list',
        description: 'Read lists',
        subcommands: [
          new CommandSpec({
            name: 'list',
            description: "List a board's lists",
            arguments: [BOARD],
          }),
        ],
      }),
      new CommandSpec({
        name: 'label',
        description: 'Read labels',
        subcommands: [
          new CommandSpec({
            name: 'list',
            description: "List a board's labels",
            arguments: [BOARD],
          }),
        ],
      }),
      new CommandSpec({
        name: 'card',
        description: 'Manage cards',
        subcommands: [
          new CommandSpec({
            name: 'list',
            description: 'List the cards in a list',
            arguments: [LIST],
          }),
          new CommandSpec({ name: 'show', description: 'Get one card by ID', arguments: [CARD] }),
          new CommandSpec({
            name: 'comments',
            description: "List a card's comments",
            arguments: [CARD],
          }),
          new CommandSpec({
            name: 'create',
            description: 'Create a new card',
            arguments: [LIST_ID, new Argument('--name', { help: 'Card name' }), DESC, DESC_FILE],
          }),
          new CommandSpec({
            name: 'update',
            description: 'Update an existing card',
            arguments: [
              CARD_ID,
              new Argument('--name', { help: 'New card name' }),
              DESC,
              DESC_FILE,
              new Argument('--due', { help: 'Due date' }),
              new Argument('--closed', { help: 'Archive card (true/false)' }),
            ],
          }),
          new CommandSpec({
            name: 'move',
            description: 'Move a card to a different list',
            arguments: [CARD_ID, LIST_ID],
          }),
          new CommandSpec({
            name: 'assign',
            description: 'Assign a member to a card',
            arguments: [CARD_ID, new Argument('--member_id', { help: 'Trello member ID' })],
          }),
          new CommandSpec({
            name: 'label',
            description: 'Add a label to a card',
            arguments: [CARD_ID, LABEL_ID],
          }),
          new CommandSpec({
            name: 'unlabel',
            description: 'Remove a label from a card',
            arguments: [CARD_ID, LABEL_ID],
          }),
          new CommandSpec({
            name: 'comment',
            description: 'Add a comment to a card',
            arguments: [CARD_ID, TEXT, TEXT_FILE],
          }),
          new CommandSpec({
            name: 'comment-update',
            description: 'Update an existing comment',
            arguments: [
              CARD_ID,
              new Argument('--comment_id', { help: 'Trello comment ID' }),
              TEXT,
              TEXT_FILE,
            ],
          }),
        ],
      }),
    ],
  }),
  handlers: {
    'board list': new CLIHandler({
      fn: lazyVerb(async () => (await import('./reads.ts')).boardList),
    }),
    'board show': new CLIHandler({
      fn: lazyVerb(async () => (await import('./reads.ts')).boardShow),
    }),
    'board members': new CLIHandler({
      fn: lazyVerb(async () => (await import('./reads.ts')).boardMembers),
    }),
    'list list': new CLIHandler({
      fn: lazyVerb(async () => (await import('./reads.ts')).listList),
    }),
    'label list': new CLIHandler({
      fn: lazyVerb(async () => (await import('./reads.ts')).labelList),
    }),
    'card list': new CLIHandler({
      fn: lazyVerb(async () => (await import('./reads.ts')).cardList),
    }),
    'card show': new CLIHandler({
      fn: lazyVerb(async () => (await import('./reads.ts')).cardShow),
    }),
    'card comments': new CLIHandler({
      fn: lazyVerb(async () => (await import('./reads.ts')).cardComments),
    }),
    'card create': new CLIHandler({
      fn: lazyVerb(async () => (await import('./card/create.ts')).create),
      write: true,
    }),
    'card update': new CLIHandler({
      fn: lazyVerb(async () => (await import('./card/update.ts')).update),
      write: true,
    }),
    'card move': new CLIHandler({
      fn: lazyVerb(async () => (await import('./card/move.ts')).move),
      write: true,
    }),
    'card assign': new CLIHandler({
      fn: lazyVerb(async () => (await import('./card/assign.ts')).assign),
      write: true,
    }),
    'card label': new CLIHandler({
      fn: lazyVerb(async () => (await import('./card/label.ts')).label),
      write: true,
    }),
    'card unlabel': new CLIHandler({
      fn: lazyVerb(async () => (await import('./card/unlabel.ts')).unlabel),
      write: true,
    }),
    'card comment': new CLIHandler({
      fn: lazyVerb(async () => (await import('./card/comment.ts')).comment),
      write: true,
    }),
    'card comment-update': new CLIHandler({
      fn: lazyVerb(async () => (await import('./card/comment_update.ts')).commentUpdate),
      write: true,
    }),
  },
  configModel: TrelloConfig,
  // The install's accessor, built once from its validated config.
  accessor: (config) => {
    const cfg = config as TrelloConfig
    const transport = new HttpTrelloTransport({
      apiKey: cfg.apiKey,
      apiToken: cfg.apiToken,
      ...(cfg.baseUrl !== undefined ? { baseUrl: cfg.baseUrl } : {}),
      ...(cfg.timeout !== undefined ? { timeout: cfg.timeout } : {}),
    })
    return new TrelloAccessor(transport, {
      ...(cfg.workspaceId !== undefined ? { workspaceId: cfg.workspaceId } : {}),
      ...(cfg.boardIds !== undefined ? { boardIds: cfg.boardIds } : {}),
    })
  },
})
