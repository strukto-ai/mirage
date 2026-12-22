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

import type { TrelloAccessor } from '../../../accessor/trello.ts'
import { ContentType, FileStat, FileType } from '../../../types.ts'
import { unsearchedText } from '../../../utils/record_search.ts'
import { pickNumberOrNull, stringOf as pickString } from '../../../utils/records.ts'
import { rstripSlash } from '../../../utils/slash.ts'
import { makeReaddir } from '../../hierarchy/fs/readdir.ts'
import type { ScopeMatch } from '../../hierarchy/scope.ts'
import { entryStat } from '../../hierarchy/fs/stat.ts'
import { jsonBytes } from '../../render/json.ts'
import { listBoardLabels, listBoardLists, listBoardMembers, listListCards } from '../client.ts'
import {
  normalizeBoard,
  normalizeCard,
  normalizeLabel,
  normalizeList,
  normalizeMember,
  normalizeWorkspace,
  SEARCHED_FIELDS,
} from '../normalize.ts'
import {
  boardDirname,
  cardDirname,
  labelFilename,
  listDirname,
  memberFilename,
  workspaceDirname,
} from '../pathing.ts'
import { detectScope, filteredBoards, filteredWorkspaces } from '../scope.ts'

export const WORKSPACE = entryStat('workspace_id', FileType.DIRECTORY)
export const WORKSPACE_JSON = entryStat('workspace_id', ContentType.JSON)
export const BOARD = entryStat('board_id', FileType.DIRECTORY)
export const BOARD_JSON = entryStat('board_id', ContentType.JSON)
export const MEMBER = entryStat('member_id', ContentType.JSON)
export const LABEL = entryStat('label_id', ContentType.JSON)
export const LIST = entryStat('list_id', FileType.DIRECTORY)
export const LIST_JSON = entryStat('list_id', ContentType.JSON)
export const CARD = entryStat('card_id', FileType.DIRECTORY)
export const CARD_JSON = entryStat('card_id', ContentType.JSON)
export const COMMENTS = entryStat('card_id', ContentType.TEXT)

function dir(name: string): FileStat {
  return new FileStat({ name, type: FileType.DIRECTORY })
}

async function listWorkspacesDir(
  accessor: TrelloAccessor,
  _match: ScopeMatch,
): Promise<FileStat[]> {
  // workspace.json renders the workspace object this listing already
  // fetched, so its exact size rides the directory's row for the child
  // listing to read back without another call.
  return (await filteredWorkspaces(accessor)).map((workspace) =>
    WORKSPACE(workspaceDirname(workspace), pickString(workspace, 'id'), {
      extra: { json_size: jsonBytes(normalizeWorkspace(workspace)).byteLength },
    }),
  )
}

function listWorkspace(
  _accessor: TrelloAccessor,
  match: ScopeMatch,
  entry: FileStat,
): Promise<FileStat[]> {
  return Promise.resolve([
    WORKSPACE_JSON('workspace.json', match.slots.workspace_id ?? '', {
      size: pickNumberOrNull(entry.extra, 'json_size'),
    }),
    dir('boards'),
  ])
}

async function listBoards(
  accessor: TrelloAccessor,
  match: ScopeMatch,
  _entry: FileStat,
): Promise<FileStat[]> {
  // board.json's normalizer only uses fields the board listing already
  // carries, so its exact size is free here.
  return (await filteredBoards(accessor, match.slots.workspace_id ?? '')).map((board) =>
    BOARD(boardDirname(board), pickString(board, 'id'), {
      modified: pickString(board, 'dateLastActivity'),
      extra: { json_size: jsonBytes(normalizeBoard(board)).byteLength },
    }),
  )
}

function listBoard(
  _accessor: TrelloAccessor,
  match: ScopeMatch,
  entry: FileStat,
): Promise<FileStat[]> {
  return Promise.resolve([
    BOARD_JSON('board.json', match.slots.board_id ?? '', {
      size: pickNumberOrNull(entry.extra, 'json_size'),
      modified: entry.modified,
    }),
    dir('members'),
    dir('labels'),
    dir('lists'),
  ])
}

async function listMembers(
  accessor: TrelloAccessor,
  match: ScopeMatch,
  _entry: FileStat,
): Promise<FileStat[]> {
  const members = await listBoardMembers(accessor.transport, match.slots.board_id ?? '')
  return members.map((member) =>
    MEMBER(memberFilename(member), pickString(member, 'id'), {
      size: jsonBytes(normalizeMember(member)).byteLength,
    }),
  )
}

async function listLabels(
  accessor: TrelloAccessor,
  match: ScopeMatch,
  _entry: FileStat,
): Promise<FileStat[]> {
  const labels = await listBoardLabels(accessor.transport, match.slots.board_id ?? '')
  return labels.map((label) =>
    LABEL(labelFilename(label), pickString(label, 'id'), {
      size: jsonBytes(normalizeLabel(label)).byteLength,
    }),
  )
}

async function listLists(
  accessor: TrelloAccessor,
  match: ScopeMatch,
  _entry: FileStat,
): Promise<FileStat[]> {
  const lists = await listBoardLists(accessor.transport, match.slots.board_id ?? '')
  // list.json's normalizer only uses fields the list listing already
  // carries, so its exact size is free here.
  return lists.map((lst) =>
    LIST(listDirname(lst), pickString(lst, 'id'), {
      extra: { json_size: jsonBytes(normalizeList(lst)).byteLength },
    }),
  )
}

function listList(
  _accessor: TrelloAccessor,
  match: ScopeMatch,
  entry: FileStat,
): Promise<FileStat[]> {
  return Promise.resolve([
    LIST_JSON('list.json', match.slots.list_id ?? '', {
      size: pickNumberOrNull(entry.extra, 'json_size'),
    }),
    dir('cards'),
  ])
}

async function listCards(
  accessor: TrelloAccessor,
  match: ScopeMatch,
  _entry: FileStat,
): Promise<FileStat[]> {
  const keep = accessor.bodies.collector()
  const cards = await listListCards(accessor.transport, match.slots.list_id ?? '')
  // card.json's normalizer only uses fields the card listing already
  // carries, so its exact size is free here.
  return cards.map((card) => {
    const name = cardDirname(card)
    const value = normalizeCard(card)
    const body = jsonBytes(value)
    keep(`${rstripSlash(match.vfsPath)}/${name}/card.json`, body)
    return CARD(name, pickString(card, 'id'), {
      modified: pickString(card, 'dateLastActivity'),
      extra: {
        json_size: body.byteLength,
        ...(accessor.capped()
          ? { unsearched: unsearchedText(Object.entries(value), SEARCHED_FIELDS) }
          : {}),
      },
    })
  })
}

function listCard(
  _accessor: TrelloAccessor,
  match: ScopeMatch,
  entry: FileStat,
): Promise<FileStat[]> {
  // comments.jsonl needs a per-card actions call and stays size-unknown.
  const cardId = match.slots.card_id ?? ''
  return Promise.resolve([
    CARD_JSON('card.json', cardId, {
      size: pickNumberOrNull(entry.extra, 'json_size'),
      modified: entry.modified,
    }),
    COMMENTS('comments.jsonl', cardId, { modified: entry.modified }),
  ])
}

export const readdir = makeReaddir<TrelloAccessor>(detectScope, {
  listers: {
    workspaces: listWorkspacesDir,
  },
  entryListers: {
    workspace: listWorkspace,
    boards: listBoards,
    board: listBoard,
    members: listMembers,
    labels: listLabels,
    lists: listLists,
    list: listList,
    cards: listCards,
    card: listCard,
  },
  staticRoot: ['workspaces'],
})
