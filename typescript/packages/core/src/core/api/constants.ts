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

// Seconds a network request may stall, waiting to connect or between two
// reads of its response, when its mount or account names no `timeout`.
export const DEFAULT_TIMEOUT = 30

// Seconds before an OAuth access token expires that a grant renews it, so a
// token never expires mid-request.
export const OAUTH_EARLY = 60

// A refusal a client may answer for a change that went through: one that
// retries a 503 (Graph's) answers with what its retry met, a 404 once the
// first attempt moved the item.
export const RETRIED_ANSWERS: ReadonlySet<number> = new Set([404])

// A header field name (RFC 9110 token) and a value with no control or
// non-ASCII byte and no edge whitespace: what a configured header may carry.
// The hosts a token endpoint may be reached at over plain http: this
// machine, where no network carries the credentials.
export const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '::1'])
export const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
export const HEADER_VALUE = /^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/

/** An http(s) URL, where a tool's source may be a document instead. */
export const HTTP_URL = /^https?:\/\/\S+$/i

/** Decoded bytes one OpenAPI or GraphQL response may carry. */
export const MAX_REPLY = 16 * 1024 * 1024

// The most of an error reply a client reads for its message.
export const ERROR_BODY_BYTES = 64 * 1024

/** The most characters of an error reply a tool's answer quotes. */
export const ERROR_CHARS = 1000

// A configured header this short is a setting, as a version is, and no
// credential to mask wherever its characters appear in an error.
export const MIN_SECRET_CHARS = 8
