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

import { asArray, isRecord } from '../../utils/records.ts'
import { rstripSlash } from '../../stdlib/str.ts'
import { maskValues } from '../../secrets/summary.ts'
import { apiRequest } from '../api/client.ts'
import { ApiError } from '../api/errors.ts'
import type { TrelloConfig } from './config.ts'
import { TRELLO_API } from './constants.ts'

export class TrelloApiError extends ApiError {
  constructor(message: string, status: number | null = null) {
    super(message, status)
    this.name = 'TrelloApiError'
  }
}

export class HttpTrelloTransport {
  constructor(private readonly config: TrelloConfig) {}

  async call(method: string, path: string, params?: Record<string, string>): Promise<unknown> {
    const { apiKey, apiToken, baseUrl, timeout } = this.config
    return apiRequest(method, `${rstripSlash(baseUrl ?? TRELLO_API)}${path}`, {
      timeout,
      // auth first, so a caller's params can overwrite key/token
      params: { key: apiKey, token: apiToken, ...params },
      errorOf: (response, text) =>
        new TrelloApiError(
          `Trello API error (${path}): HTTP ${String(response.status)}: ${maskValues(text, [apiKey, apiToken])}`,
          response.status,
        ),
    })
  }
}

function asObject(value: unknown, detail: string): Record<string, unknown> {
  if (!isRecord(value)) throw new TrelloApiError(detail)
  return value
}

export async function listWorkspaces(
  transport: HttpTrelloTransport,
): Promise<Record<string, unknown>[]> {
  const result = await transport.call('GET', '/members/me/organizations')
  return asArray(result) as Record<string, unknown>[]
}

export async function listWorkspaceBoards(
  transport: HttpTrelloTransport,
  workspaceId: string,
): Promise<Record<string, unknown>[]> {
  const result = await transport.call('GET', `/organizations/${workspaceId}/boards`, {
    filter: 'open',
  })
  return asArray(result) as Record<string, unknown>[]
}

export async function getBoard(
  transport: HttpTrelloTransport,
  boardId: string,
): Promise<Record<string, unknown>> {
  const result = await transport.call('GET', `/boards/${boardId}`)
  return asObject(result, `unexpected response for board ${boardId}`)
}

export async function listBoardLists(
  transport: HttpTrelloTransport,
  boardId: string,
): Promise<Record<string, unknown>[]> {
  const result = await transport.call('GET', `/boards/${boardId}/lists`, { filter: 'open' })
  return asArray(result) as Record<string, unknown>[]
}

export async function getList(
  transport: HttpTrelloTransport,
  listId: string,
): Promise<Record<string, unknown>> {
  const result = await transport.call('GET', `/lists/${listId}`)
  return asObject(result, `unexpected response for list ${listId}`)
}

export async function listBoardMembers(
  transport: HttpTrelloTransport,
  boardId: string,
): Promise<Record<string, unknown>[]> {
  const result = await transport.call('GET', `/boards/${boardId}/members`)
  return asArray(result) as Record<string, unknown>[]
}

export async function listBoardLabels(
  transport: HttpTrelloTransport,
  boardId: string,
): Promise<Record<string, unknown>[]> {
  const result = await transport.call('GET', `/boards/${boardId}/labels`)
  return asArray(result) as Record<string, unknown>[]
}

export async function listListCards(
  transport: HttpTrelloTransport,
  listId: string,
): Promise<Record<string, unknown>[]> {
  const result = await transport.call('GET', `/lists/${listId}/cards`, {
    members: 'true',
    member_fields: 'id,username,fullName',
  })
  return asArray(result) as Record<string, unknown>[]
}

export async function getCard(
  transport: HttpTrelloTransport,
  cardId: string,
): Promise<Record<string, unknown>> {
  const result = await transport.call('GET', `/cards/${cardId}`, {
    members: 'true',
    member_fields: 'id,username,fullName',
  })
  return asObject(result, `unexpected response for card ${cardId}`)
}

export async function listCardComments(
  transport: HttpTrelloTransport,
  cardId: string,
): Promise<Record<string, unknown>[]> {
  const result = await transport.call('GET', `/cards/${cardId}/actions`, {
    filter: 'commentCard',
  })
  return asArray(result) as Record<string, unknown>[]
}

export async function cardCreate(
  transport: HttpTrelloTransport,
  input: { listId: string; name: string; desc?: string | null },
): Promise<Record<string, unknown>> {
  const params: Record<string, string> = { idList: input.listId, name: input.name }
  if (input.desc !== undefined && input.desc !== null && input.desc !== '') {
    params.desc = input.desc
  }
  const result = await transport.call('POST', '/cards', params)
  const created = asObject(result, 'unexpected response from card create')
  const id = created.id
  if (typeof id !== 'string') throw new TrelloApiError('card create returned no id')
  return getCard(transport, id)
}

export async function cardUpdate(
  transport: HttpTrelloTransport,
  input: {
    cardId: string
    name?: string | null
    desc?: string | null
    closed?: boolean | null
    due?: string | null
  },
): Promise<Record<string, unknown>> {
  const params: Record<string, string> = {}
  if (input.name !== undefined && input.name !== null) params.name = input.name
  if (input.desc !== undefined && input.desc !== null) params.desc = input.desc
  if (input.closed !== undefined && input.closed !== null) {
    params.closed = input.closed ? 'true' : 'false'
  }
  if (input.due !== undefined && input.due !== null) params.due = input.due
  if (Object.keys(params).length === 0) {
    throw new Error('no updates provided')
  }
  await transport.call('PUT', `/cards/${input.cardId}`, params)
  return getCard(transport, input.cardId)
}

export async function cardMove(
  transport: HttpTrelloTransport,
  cardId: string,
  listId: string,
): Promise<Record<string, unknown>> {
  await transport.call('PUT', `/cards/${cardId}`, { idList: listId })
  return getCard(transport, cardId)
}

export async function cardAssign(
  transport: HttpTrelloTransport,
  cardId: string,
  memberId: string,
): Promise<Record<string, unknown>> {
  await transport.call('POST', `/cards/${cardId}/idMembers`, { value: memberId })
  return getCard(transport, cardId)
}

export async function cardAddLabel(
  transport: HttpTrelloTransport,
  cardId: string,
  labelId: string,
): Promise<Record<string, unknown>> {
  await transport.call('POST', `/cards/${cardId}/idLabels`, { value: labelId })
  return getCard(transport, cardId)
}

export async function cardRemoveLabel(
  transport: HttpTrelloTransport,
  cardId: string,
  labelId: string,
): Promise<Record<string, unknown>> {
  await transport.call('DELETE', `/cards/${cardId}/idLabels/${labelId}`)
  return getCard(transport, cardId)
}

export async function commentCreate(
  transport: HttpTrelloTransport,
  cardId: string,
  text: string,
): Promise<Record<string, unknown>> {
  const result = await transport.call('POST', `/cards/${cardId}/actions/comments`, { text })
  return asObject(result, 'unexpected response from comment create')
}

export async function commentUpdate(
  transport: HttpTrelloTransport,
  cardId: string,
  commentId: string,
  text: string,
): Promise<Record<string, unknown>> {
  const result = await transport.call('PUT', `/cards/${cardId}/actions/${commentId}/comments`, {
    text,
  })
  return asObject(result, 'unexpected response from comment update')
}
