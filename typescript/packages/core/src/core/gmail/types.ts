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

export interface GmailLabel {
  id: string
  name?: string
  type?: string
}

interface GmailBody {
  data?: string
  size?: number
  attachmentId?: string
}

export interface GmailPayload {
  mimeType?: string
  body?: GmailBody
  headers?: { name?: string; value?: string }[]
  filename?: string
  parts?: GmailPayload[]
}

export interface GmailMessageRaw {
  id?: string
  threadId?: string
  internalDate?: string
  labelIds?: string[]
  snippet?: string
  sizeEstimate?: number
  payload?: GmailPayload
}

export interface GmailMessageStub {
  id: string
  threadId?: string
}

/** One file a message carries. */
export interface GmailAttachment {
  filename: string
  mimeType: string
  data: Uint8Array
}

/**
 * What a message carries beyond its body: more recipients, as comma-separated
 * addresses, and files.
 */
export interface GmailExtras {
  to: string
  cc: string
  bcc: string
  attachments: GmailAttachment[]
}
