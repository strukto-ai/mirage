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

// How a >= 400 API response and its body text become the backend's own
// error; the engine here calls it, each backend supplies one.
export type ErrorOf = (response: Response, body: string) => Error

export interface RetryPolicy {
  /** Response statuses worth retrying. */
  readonly statuses: ReadonlySet<number>
  /** Retries allowed after the first attempt. */
  readonly maxRetries: number
  /**
   * Ceiling on every inter-attempt wait, whether the server asked for it
   * or the exponential fallback chose it.
   */
  readonly maxBackoff: number
  /**
   * Where the wait between attempts comes from: 'header' reads Retry-After
   * and falls back to exponential backoff (Graph's convention); 'body'
   * reads a JSON `retry_after` field and falls back to 1s (Discord's).
   */
  readonly delaySource: 'header' | 'body'
  /**
   * Also retry connection-level failures, which never carry a response;
   * the wait for those is the exponential backoff.
   */
  readonly retryTransport?: boolean
  /**
   * A veto over a listed status, given the status and the body text, for
   * an API whose one status means two things. Airtable answers both "slow
   * down" and "monthly quota spent" with a 429, and only the first is worth
   * waiting for; a vetoed response maps through `errorOf` at once. Absent
   * retries every listed status.
   */
  readonly retryable?: (status: number, text: string) => boolean
  /**
   * Per-status floor under the wait, for an API that documents a penalty
   * window: after a 429, Airtable refuses every request for 30 seconds, so
   * a shorter backoff only spends the retries inside the window.
   * `maxBackoff` still caps the result.
   */
  readonly minDelays?: Readonly<Record<number, number>>
}

/**
 * How to read the reply: 'json' parses the body (an empty one reads as
 * null); 'none' ignores it; 'bytes' returns it raw, trimmed to the window
 * when the server ignored the Range; 'text' returns it as a string;
 * 'location' returns the Location header; 'response' returns the decoded body
 * with status and lower-cased headers; 'bytes_response' returns the 'bytes'
 * body with the same status and headers, for a caller that needs a content
 * token the response carries.
 */
export type ReadMode =
  | 'json'
  | 'none'
  | 'bytes'
  | 'bytes_response'
  | 'text'
  | 'location'
  | 'response'

/**
 * Asks a service a question that changes nothing: what the answer depends on,
 * and what sends the request and reads its answer decoded or as text
 * (`CommandAnswers.ask`).
 */
export type AskFn = (
  question: unknown,
  send: (read: 'json' | 'text') => Promise<unknown>,
) => Promise<unknown>

/** Decoded body plus the wire metadata cursor pagination reads. Mirrors
 * python's `ApiResponse`; a caller asking for `read: 'response'` gets this
 * rather than the bare body, because a `Link` header is the only thing that
 * says whether another page exists. */
export interface ApiResponse {
  data: unknown
  status: number
  /** Lower-cased, the way python's dump spells them, so one header is read
   * by one name in both languages. */
  headers: Record<string, string>
}
