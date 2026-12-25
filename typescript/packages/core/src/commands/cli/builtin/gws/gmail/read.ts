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

import { FlagView } from '../../../../spec/flag_view.ts'
import {
  type GmailPayload,
  base64UrlDecodeToBytes,
  decodeBody,
  extractHeader,
  getMessageProcessed,
  getMessageRaw,
} from '../../../../../core/gmail/messages.ts'
import type { GoogleApiAccessor } from '../../../../../accessor/google_api.ts'
import { IOResult } from '../../../../../io/types.ts'
import type { CommandFnResult, Context } from '../../../../config.ts'
import type { PathSpec } from '../../../../../types.ts'
import { jsonText } from '../../../../../core/render/json.ts'

const ENC = new TextEncoder()
const TEXT_WARNING = ENC.encode(
  "warning: unknown output format 'text'; falling back to json (valid options: json, table, yaml, csv)\n",
)

function htmlBody(payload: GmailPayload): string {
  if (payload.mimeType === 'text/html')
    return new TextDecoder().decode(base64UrlDecodeToBytes(payload.body?.data ?? ''))
  for (const part of payload.parts ?? []) {
    const html = htmlBody(part)
    if (html) return html
  }
  return ''
}

function previewMessage(messageId: string) {
  return {
    thread_id: 'thread-' + messageId,
    message_id: messageId + '@example.com',
    references: [],
    from: { name: null, email: 'sender@example.com' },
    reply_to: null,
    to: [{ name: null, email: 'you@example.com' }],
    cc: null,
    subject: 'Original subject',
    date: 'Thu, 1 Jan 2026 00:00:00 +0000',
    body_text: 'Original message body',
    body_html: '<p>Original message body</p>',
  }
}

export async function read(
  accessor: GoogleApiAccessor,
  _paths: PathSpec[],
  _texts: string[],
  ctx: Context,
): Promise<CommandFnResult> {
  const fl = new FlagView(ctx.flags, ctx.spec)
  const messageId = fl.asStr('id', '')
  const preview = fl.asBool('dry_run') ? previewMessage(messageId) : undefined
  if (fl.asStr('format', 'text') === 'json') {
    const message = preview ?? (await getMessageProcessed(accessor.tokenManager, messageId))
    return [ENC.encode(jsonText(message) + '\n'), new IOResult()]
  }
  let headers: GmailPayload['headers']
  let body: string
  if (preview !== undefined) {
    headers = [
      { name: 'From', value: preview.from.email },
      { name: 'To', value: preview.to[0]?.email ?? '' },
      { name: 'Subject', value: preview.subject },
      { name: 'Date', value: preview.date },
    ]
    body = fl.asBool('html') ? preview.body_html : preview.body_text
  } else {
    const raw = await getMessageRaw(accessor.tokenManager, messageId)
    const payload = raw.payload ?? {}
    headers = payload.headers
    body = fl.asBool('html') ? htmlBody(payload) : decodeBody(payload)
  }
  const lines = []
  if (fl.asBool('headers')) {
    for (const name of ['From', 'To', 'Subject', 'Date'])
      lines.push(name + ': ' + extractHeader(headers, name))
    lines.push('---')
  }
  lines.push(body)
  return [ENC.encode(lines.join('\n') + '\n'), new IOResult({ stderr: TEXT_WARNING })]
}
