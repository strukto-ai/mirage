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

import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { graphqlSync } from 'graphql/graphql.js'
import { buildSchema } from 'graphql/utilities/buildASTSchema.js'

/** The bearer token a path starting with /private takes. */
export const TOKEN = 'sk-live-GRAPHQL-TOKEN'

// Mirrors python's SDL in tests/fixtures/graphql_server.py.
export const SDL = `
type Query {
  "Find issues."
  issues("How many." first: Int = 2, filter: IssueFilter): IssueConnection!
  issue(id: ID!): Issue
  version: String!
}

type Mutation {
  "Create an issue."
  createIssue(input: CreateIssue!): IssuePayload!
}

type IssueConnection {
  nodes: [Issue!]!
  pageInfo: PageInfo!
}

type PageInfo {
  hasNextPage: Boolean!
}

type Issue {
  id: ID!
  title: String!
  state: State!
  parent: Issue
}

type IssuePayload {
  success: Boolean!
  issue: Issue
}

enum State {
  OPEN
  DONE
}

"Which issues to find."
input IssueFilter {
  state: State
  "Part of the title."
  title: String
}

input CreateIssue {
  title: String!
  state: State! = OPEN
}
`

interface Issue {
  id: string
  title: string
  state: string
  parent?: Issue
}

const CRASH: Issue = { id: 'i1', title: 'Crash on start', state: 'OPEN' }
const ISSUES: readonly Issue[] = [
  CRASH,
  { id: 'i2', title: 'Slow search', state: 'DONE', parent: CRASH },
  { id: 'i3', title: 'Crash on exit', state: 'OPEN' },
]

const ROOT = {
  issues: ({ first, filter }: { first: number; filter?: { state?: string; title?: string } }) => {
    const found = ISSUES.filter(
      ({ state, title }) =>
        (filter?.state ?? state) === state && title.includes(filter?.title ?? ''),
    )
    return { nodes: found.slice(0, first), pageInfo: { hasNextPage: found.length > first } }
  },
  issue: ({ id }: { id: string }) => {
    const found = ISSUES.find((issue) => issue.id === id)
    if (found === undefined) throw new Error(`no issue ${id}`)
    return found
  },
  version: () => '7',
  createIssue: ({ input }: { input: { title: string; state: string } }) => ({
    success: true,
    issue: { id: 'i4', ...input },
  }),
}

/** A served GraphQL API over `ISSUES`. A path starting with /closed refuses introspection, and one starting with /private any call without `TOKEN`. */
export interface FakeGraphQL {
  /** Where the server listens; `/graphql` is its open endpoint. */
  url: string
  requests: { path: string; query: string; variables: Record<string, unknown> }[]
  close: () => Promise<void>
}

export async function servedGraphQL(): Promise<FakeGraphQL> {
  const schema = buildSchema(SDL)
  const fake: FakeGraphQL = { url: '', requests: [], close: () => Promise.resolve() }
  const http = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk as Buffer)
      const { query, operationName, variables } = JSON.parse(
        Buffer.concat(chunks).toString('utf8'),
      ) as { query: string; operationName: string; variables: Record<string, unknown> }
      const path = req.url ?? '/'
      fake.requests.push({ path, query, variables })
      const answer = (status: number, body: unknown): void => {
        res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
      }
      const sent = req.headers.authorization ?? ''
      if (path.startsWith('/private') && sent !== `Bearer ${TOKEN}`) {
        answer(401, { errors: [{ message: `not signed in as ${sent}` }] })
      } else if (path.startsWith('/closed') && query.includes('__schema')) {
        answer(400, { errors: [{ message: 'introspection is not allowed' }] })
      } else {
        answer(
          200,
          graphqlSync({
            schema,
            source: query,
            rootValue: ROOT,
            operationName,
            variableValues: variables,
          }),
        )
      }
    })()
  })
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve))
  fake.url = `http://127.0.0.1:${String((http.address() as AddressInfo).port)}`
  fake.close = async () => {
    http.closeAllConnections()
    await new Promise<void>((resolve) =>
      http.close(() => {
        resolve()
      }),
    )
  }
  return fake
}
