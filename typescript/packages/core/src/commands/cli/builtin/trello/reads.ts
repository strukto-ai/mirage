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

import { jsonBytes } from '../../../../core/render/json.ts'
import type { TrelloAccessor } from '../../../../accessor/trello.ts'
import {
  getBoard,
  getCard,
  listBoardLabels,
  listBoardLists,
  listBoardMembers,
  listCardComments,
  listListCards,
} from '../../../../core/trello/client.ts'
import { filteredBoards, filteredWorkspaces } from '../../../../core/trello/scope.ts'
import {
  normalizeBoard,
  normalizeCard,
  normalizeComment,
  normalizeLabel,
  normalizeList,
  normalizeMember,
} from '../../../../core/trello/normalize.ts'
import { IOResult } from '../../../../io/types.ts'
import type { PathSpec } from '../../../../types.ts'
import type { CommandFnResult, Context } from '../../../config.ts'
import { requireBoard, requireCard, requireList } from './scope.ts'
import { UsageError } from '../../../errors.ts'

function readId(texts: string[], label: string): string {
  if (texts.length !== 1 || !texts[0]) throw new UsageError(`expected one ${label}`)
  return texts[0]
}

export async function boardList(
  accessor: TrelloAccessor,
  _paths: PathSpec[],
  texts: string[],
  _ctx: Context,
): Promise<CommandFnResult> {
  if (texts.length > 0) throw new UsageError('expected no arguments')
  const boards: unknown[] = []
  for (const workspace of await filteredWorkspaces(accessor)) {
    const workspaceId = typeof workspace.id === 'string' ? workspace.id : ''
    for (const board of await filteredBoards(accessor, workspaceId)) {
      boards.push(normalizeBoard(board))
    }
  }
  return [jsonBytes(boards), new IOResult()]
}

export async function boardShow(
  accessor: TrelloAccessor,
  _paths: PathSpec[],
  texts: string[],
  _ctx: Context,
): Promise<CommandFnResult> {
  const boardId = readId(texts, 'board id')
  await requireBoard(accessor, boardId)
  const board = await getBoard(accessor.transport, boardId)
  return [jsonBytes(normalizeBoard(board)), new IOResult()]
}

export async function boardMembers(
  accessor: TrelloAccessor,
  _paths: PathSpec[],
  texts: string[],
  _ctx: Context,
): Promise<CommandFnResult> {
  const boardId = readId(texts, 'board id')
  await requireBoard(accessor, boardId)
  const members = await listBoardMembers(accessor.transport, boardId)
  return [jsonBytes(members.map((member) => normalizeMember(member))), new IOResult()]
}

export async function listList(
  accessor: TrelloAccessor,
  _paths: PathSpec[],
  texts: string[],
  _ctx: Context,
): Promise<CommandFnResult> {
  const boardId = readId(texts, 'board id')
  await requireBoard(accessor, boardId)
  const lists = await listBoardLists(accessor.transport, boardId)
  return [jsonBytes(lists.map((lst) => normalizeList(lst))), new IOResult()]
}

export async function labelList(
  accessor: TrelloAccessor,
  _paths: PathSpec[],
  texts: string[],
  _ctx: Context,
): Promise<CommandFnResult> {
  const boardId = readId(texts, 'board id')
  await requireBoard(accessor, boardId)
  const labels = await listBoardLabels(accessor.transport, boardId)
  return [jsonBytes(labels.map((label) => normalizeLabel(label))), new IOResult()]
}

export async function cardList(
  accessor: TrelloAccessor,
  _paths: PathSpec[],
  texts: string[],
  _ctx: Context,
): Promise<CommandFnResult> {
  const listId = readId(texts, 'list id')
  await requireList(accessor, listId)
  const cards = await listListCards(accessor.transport, listId)
  return [jsonBytes(cards.map((card) => normalizeCard(card))), new IOResult()]
}

export async function cardShow(
  accessor: TrelloAccessor,
  _paths: PathSpec[],
  texts: string[],
  _ctx: Context,
): Promise<CommandFnResult> {
  const cardId = readId(texts, 'card id')
  await requireCard(accessor, cardId)
  const card = await getCard(accessor.transport, cardId)
  return [jsonBytes(normalizeCard(card)), new IOResult()]
}

export async function cardComments(
  accessor: TrelloAccessor,
  _paths: PathSpec[],
  texts: string[],
  _ctx: Context,
): Promise<CommandFnResult> {
  const cardId = readId(texts, 'card id')
  await requireCard(accessor, cardId)
  const comments = await listCardComments(accessor.transport, cardId)
  return [jsonBytes(comments.map((comment) => normalizeComment(comment, cardId))), new IOResult()]
}
