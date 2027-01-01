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

import { route } from '../../engine/index.ts'
import type { Route } from '../../engine/index.ts'
import {
  conversationsOpen,
  scheduledDelete,
  scheduledList,
  scheduleMessage,
} from './conversations.ts'
import {
  apiTest,
  authTest,
  chatGetPermalink,
  clientUserBoot,
  conversationsHistory,
  conversationsInfo,
  conversationsList,
  conversationsMembers,
  conversationsReplies,
  download,
  emojiList,
  filesList,
  pinsList,
  reactionsGet,
  tokenError,
  usersInfo,
  usersList,
  usersLookupByEmail,
} from './reads.ts'
import { searchAll, searchFiles, searchMessages } from './search.ts'
import { fail } from './wire.ts'
import {
  chatDelete,
  chatUpdate,
  completeUpload,
  conversationsCreate,
  conversationsJoin,
  getUploadUrl,
  pins,
  postMessage,
  reactionsAdd,
  reactionsRemove,
  receiveUpload,
} from './writes.ts'

// A method refuses a bad token before it does anything else, as on Slack.
function method(entry: Route): Route {
  if (!entry.path.startsWith('/api/')) return entry
  const answer = entry.handler
  return {
    ...entry,
    handler: async (ctx) => {
      const refusal = await tokenError(ctx)
      return refusal === null ? await answer(ctx) : fail(refusal)
    },
  }
}

// Slack's Web API is method-per-path under /api, so the routes are a flat
// table rather than a tree. GET and POST are both accepted on the read
// methods, which is what the vendor does and what the client relies on.
export function slackRoutes(): Route[] {
  return [
    route('POST', '/api/chat.postMessage', postMessage, { write: true }),
    route('POST', '/api/chat.update', chatUpdate, { write: true }),
    route('POST', '/api/chat.delete', chatDelete, { write: true }),
    route('GET', '/api/chat.getPermalink', chatGetPermalink),
    route('POST', '/api/chat.getPermalink', chatGetPermalink),
    route('POST', '/api/chat.scheduleMessage', scheduleMessage, { write: true }),
    route('POST', '/api/chat.scheduledMessages.list', scheduledList),
    route('POST', '/api/chat.deleteScheduledMessage', scheduledDelete, { write: true }),
    route('POST', '/api/conversations.open', conversationsOpen, { write: true }),
    route('POST', '/api/conversations.create', conversationsCreate, { write: true }),
    route('POST', '/api/conversations.join', conversationsJoin, { write: true }),
    route('POST', '/api/reactions.add', reactionsAdd, { write: true }),
    route('POST', '/api/reactions.remove', reactionsRemove, { write: true }),
    route('POST', '/api/pins.add', pins(true), { write: true }),
    route('POST', '/api/pins.remove', pins(false), { write: true }),
    route('GET', '/api/pins.list', pinsList),
    route('POST', '/api/pins.list', pinsList),
    route('GET', '/api/reactions.get', reactionsGet),
    route('POST', '/api/reactions.get', reactionsGet),
    route('GET', '/api/emoji.list', emojiList),
    route('POST', '/api/emoji.list', emojiList),
    route('GET', '/api/conversations.list', conversationsList),
    route('POST', '/api/conversations.list', conversationsList),
    route('GET', '/api/conversations.info', conversationsInfo),
    route('POST', '/api/conversations.info', conversationsInfo),
    route('GET', '/api/conversations.members', conversationsMembers),
    route('POST', '/api/conversations.members', conversationsMembers),
    route('GET', '/api/files.list', filesList),
    route('POST', '/api/files.list', filesList),
    route('GET', '/api/conversations.history', conversationsHistory),
    route('POST', '/api/conversations.history', conversationsHistory),
    route('GET', '/api/conversations.replies', conversationsReplies),
    route('POST', '/api/conversations.replies', conversationsReplies),
    route('GET', '/api/api.test', apiTest),
    route('POST', '/api/api.test', apiTest),
    route('GET', '/api/auth.test', authTest),
    route('POST', '/api/auth.test', authTest),
    route('POST', '/api/client.userBoot', clientUserBoot),
    route('GET', '/api/users.list', usersList),
    route('POST', '/api/users.list', usersList),
    route('GET', '/api/users.info', usersInfo),
    route('POST', '/api/users.info', usersInfo),
    route('GET', '/api/users.lookupByEmail', usersLookupByEmail),
    route('POST', '/api/users.lookupByEmail', usersLookupByEmail),
    route('GET', '/api/search.all', searchAll),
    route('POST', '/api/search.all', searchAll),
    route('GET', '/api/search.messages', searchMessages),
    route('POST', '/api/search.messages', searchMessages),
    route('GET', '/api/search.files', searchFiles),
    route('POST', '/api/search.files', searchFiles),
    route('GET', '/files/download/:id', download),
    route('GET', '/api/files.getUploadURLExternal', getUploadUrl, { write: true }),
    route('POST', '/api/files.getUploadURLExternal', getUploadUrl, { write: true }),
    route('POST', '/upload/:id', receiveUpload, { write: true }),
    route('GET', '/api/files.completeUploadExternal', completeUpload, { write: true }),
    route('POST', '/api/files.completeUploadExternal', completeUpload, { write: true }),
  ].map(method)
}
