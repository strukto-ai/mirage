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

import type { JsonValue, Reply } from '../../engine/index.ts'

const INACTIVE =
  "Something you're trying to use has been made inactive. Check the fields with accounts, customers, items, vendors or employees."

// One refusal, as the API's Fault body states it.
export class Fault extends Error {
  constructor(
    readonly code: string,
    readonly title: string,
    readonly detail: string,
    readonly element?: string,
    // A failure of the service itself, which it answers with status 200.
    readonly system = false,
  ) {
    super(detail)
  }

  body(): Record<string, JsonValue> {
    const error: Record<string, JsonValue> = {
      Message: this.title,
      Detail: this.detail,
      code: this.code,
    }
    if (this.element !== undefined) error.element = this.element
    return {
      Fault: { Error: [error], type: this.system ? 'SystemFault' : 'ValidationFault' },
    }
  }
}

export function missing(field: string, element = field): Fault {
  return new Fault(
    '2020',
    'Required param missing, need to supply the required value for the API',
    `Required parameter ${field} is missing in the request`,
    element,
  )
}

// A body QuickBooks can't read: a field it doesn't have, or a value of the
// wrong kind, such as a word for a number. It never says which.
export function unreadable(): Fault {
  return badProperty(
    'Property Name:failed to parse json object; a property specified is unsupported or invalid',
  )
}

export function badProperty(
  detail = 'Request has invalid or unsupported property',
  element?: string,
): Fault {
  return new Fault('2010', 'Request has invalid or unsupported property', detail, element)
}

export function notFound(what = INACTIVE, element = ''): Fault {
  return new Fault('610', 'Object Not Found', `Object Not Found : ${what}`, element)
}

export function badReference(path: string): Fault {
  return new Fault('2500', 'Invalid Reference Id', `Invalid Reference Id : ${path}`, path)
}

// A reference to a name, or an account, that is not there.
export function noElement(list: 'Names' | 'Accounts', id: string): Fault {
  const detail = `Invalid Reference Id : ${list} element id ${id} not found`
  return new Fault('2500', 'Invalid Reference Id', detail, 'Reference Id')
}

// A reference to something made inactive, or what QuickBooks says of it.
export function inactiveReference(what = INACTIVE): Fault {
  return new Fault('2500', 'Invalid Reference Id', `Invalid Reference Id : ${what}`, '')
}

export function restore(what: string, name: string): Fault {
  return inactiveReference(
    `${what} assigned to this transaction has been deleted. Before you can modify this transaction, you must restore ${name}.`,
  )
}

export function invalidNumber(field: string, value: string): Fault {
  return new Fault('2090', 'Invalid Number', `Invalid Number : ${value}`, field)
}

export function outOfRange(field: string, value: number): Fault {
  const [least, most] = field === 'TotalAmt' ? [0, 999_999_999] : [-99_999_999_999, 99_999_999_999]
  const say = (one: number): string => one.toLocaleString('en-US')
  return new Fault(
    '2240',
    'Number out of range',
    `The number is not within supported range. Min:${say(least)} Max:${say(most)} supported. Supplied value:${say(value)}`,
    field,
  )
}

// A vendor and an account say it in words of their own.
export function tooLong(kind: string, field: string, limit: number, length: number): Fault {
  if (kind === 'Vendor')
    return badProperty(
      `Field '${field}' exceeds the maximum length of ${String(limit)} characters : ${field}`,
      field,
    )
  const say = (one: number): string => one.toLocaleString('en-US')
  const [least, supplied] = kind === 'Account' ? ['1', '{2}'] : ['0', say(length)]
  return new Fault(
    '2050',
    'String length is either shorter or longer than supported by specification',
    `String length specified does not match the supported length. Min:${least} Max:${say(limit)} supported. Supplied length:${supplied}`,
    field,
  )
}

export function wrongAccount(
  detail = 'Check your account details before you continue. You may need to select a different type of account for your transaction.',
): Fault {
  return new Fault('6430', 'Invalid account type used', `Invalid account type: ${detail}`, '')
}

export function duplicateName(
  detail: string,
  element?: string,
  title = 'Duplicate Name Exists Error',
): Fault {
  return new Fault('6240', title, detail, element)
}

export function stale(kind: string): Fault {
  const said =
    'You and another user were working on this at the same time. Another user finished before you did, so your work was not saved.'
  if (kind === 'Account') return new Fault('5010', said, said)
  if (kind === 'Vendor')
    return new Fault(
      '',
      'StaleObjectError',
      'You and were working on this at the same time. finished before you did, so your work was not saved',
      '',
    )
  return new Fault('5010', 'Stale Object Error', `Stale Object Error : ${said}`, '')
}

export function business(detail: string, element = ''): Fault {
  return new Fault(
    '6000',
    'A business validation error has occurred while processing your request',
    `Business Validation Error: ${detail}`,
    element,
  )
}

// What the real API refuses in these words is a path that names no operation.
// The sim says the same of what QuickBooks has and the sim doesn't, so that no
// caller takes a wrong answer for a right one.
export function unsupported(what: string, element?: string): Fault {
  return new Fault('500', 'Unsupported Operation', `Operation ${what} is not supported.`, element)
}

// A refused token or company answers another body, in lower case and with its
// time in milliseconds.
export function denied(status: 401 | 403, ms: number): Reply {
  const [name, code, type, detail] =
    status === 401
      ? ['AuthenticationFailed', '3200', 'AUTHENTICATION', '']
      : ['ApplicationAuthorizationFailed', '3100', 'SERVICE', null]
  return {
    status,
    body: {
      warnings: null,
      intuitObject: null,
      fault: {
        error: [
          {
            message: `message=${String(name)}; errorCode=00${String(code)}; statusCode=${String(status)}`,
            detail: detail ?? null,
            code: code ?? null,
            element: null,
          },
        ],
        type: type ?? null,
      },
      report: null,
      queryResponse: null,
      batchItemResponse: [],
      attachableResponse: [],
      syncErrorResponse: null,
      requestId: null,
      time: ms,
      status: null,
      cdcresponse: [],
    },
  }
}
