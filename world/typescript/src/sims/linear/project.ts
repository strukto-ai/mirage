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

import {
  GraphQLError,
  Kind,
  buildSchema,
  getNamedType,
  isCompositeType,
  isEnumType,
  isInputObjectType,
  isInputType,
  isInterfaceType,
  isLeafType,
  isListType,
  isNonNullType,
  isObjectType,
  isScalarType,
  parse,
  print,
  typeFromAST,
  validate,
} from 'graphql'
import type {
  DirectiveNode,
  DocumentNode,
  FieldNode,
  FragmentDefinitionNode,
  GraphQLArgument,
  GraphQLCompositeType,
  GraphQLInputType,
  GraphQLObjectType,
  OperationDefinitionNode,
  SelectionNode,
  ValueNode,
  VariableDefinitionNode,
} from 'graphql'
import { obj } from '../../engine/json.ts'
import type { Ctx } from '../../engine/route.ts'
import type { JsonValue, Reply } from '../../engine/types.ts'
import { dateBound } from './filter.ts'
import { connection, cycleNode } from './nodes.ts'
import {
  activeCycle,
  commentById,
  commentCreate,
  commentUpdate,
  createRelation,
  cycleStatus,
  dataReply,
  deleteRelation,
  errorsReply,
  incomingRelations,
  issue,
  issueChildren,
  issueComments,
  issueCreate,
  issueHistory,
  issueLookup,
  issueSearch,
  issueUpdate,
  loadCommentNode,
  loadTeamNode,
  loadUserNode,
  outgoingRelations,
  resolveIssueSummary,
  teamCycles,
  teamDocuments,
  teamIssues,
  teamLabels,
  teamMembers,
  teamProjects,
  teams,
  userLookup,
  viewer,
} from './ops.ts'
import { pyKey } from './pyval.ts'

const MAX_DEPTH = 32
const MAX_PREFLIGHT_VISITS = 4_096
const ABSENT = Symbol('absent')
const TEAM_REF_ID = Symbol('teamRefId')
const HYDRATED = Symbol('hydrated')

// The slice of Linear's GraphQL schema modeled by the sim. Validating every
// document against this schema enforces standard GraphQL rules (argument names,
// uniqueness, required arguments, defaults, directives, variable positions,
// fragment type conditions, Node interface spreads, and overlapping fields)
// across all operations before any handler runs.
export const SCHEMA = buildSchema(`
  interface Node {
    id: ID!
  }

  type PageInfo {
    hasNextPage: Boolean!
    endCursor: String
  }

  type WorkflowState implements Node {
    id: ID!
    position: Float!
    name: String!
    type: String!
    color: String
  }

  type WorkflowStateConnection {
    nodes: [WorkflowState!]!
  }

  type Team implements Node {
    id: ID!
    key: String!
    name: String!
    description: String
    timezone: String
    updatedAt: String
    states: WorkflowStateConnection!
    cyclesEnabled: Boolean!
    activeCycle: Cycle
    members(first: Int, after: String): UserConnection!
    issues(first: Int, after: String, filter: IssueFilter): IssueConnection!
    projects(first: Int, after: String): ProjectConnection!
    cycles(first: Int, after: String): CycleConnection!
    labels(first: Int, after: String): IssueLabelConnection!
  }

  type TeamConnection {
    nodes: [Team!]!
    pageInfo: PageInfo!
  }

  type User implements Node {
    id: ID!
    name: String
    displayName: String
    initials: String!
    email: String
    active: Boolean
    admin: Boolean
    url: String
    updatedAt: String
  }

  type UserConnection {
    nodes: [User!]!
    pageInfo: PageInfo!
  }

  type ProjectStatus {
    type: String
  }

  type Project implements Node {
    id: ID!
    name: String!
    description: String
    status: ProjectStatus
    url: String
    updatedAt: String
    lead: User
  }

  type ProjectConnection {
    nodes: [Project!]!
    pageInfo: PageInfo!
  }

  type Cycle implements Node {
    id: ID!
    name: String
    number: Int
    isActive: Boolean!
    isNext: Boolean!
    isPrevious: Boolean!
    isFuture: Boolean!
    isPast: Boolean!
    startsAt: String
    endsAt: String
    updatedAt: String
    url: String
  }

  type CycleConnection {
    nodes: [Cycle!]!
    pageInfo: PageInfo!
  }

  type IssueLabel implements Node {
    id: ID!
    name: String!
    color: String
  }

  type IssueLabelConnection {
    nodes: [IssueLabel!]!
    pageInfo: PageInfo!
  }

  type Document implements Node {
    id: ID!
    title: String!
    slugId: String
    content: String
    url: String
    createdAt: String
    updatedAt: String
    project: Project
    creator: User
  }

  type DocumentConnection {
    nodes: [Document!]!
    pageInfo: PageInfo!
  }

  type Attachment implements Node {
    id: ID!
    title: String
    url: String
    subtitle: String
    sourceType: String
    metadata: String
    createdAt: String
  }

  type AttachmentConnection {
    nodes: [Attachment!]!
    pageInfo: PageInfo!
  }

  enum PaginationOrderBy {
    createdAt
  }

  type ProjectMilestone {
    id: ID!
    name: String!
  }

  type Issue implements Node {
    id: ID!
    identifier: String!
    branchName: String!
    title: String
    description: String
    priority: Int
    priorityLabel: String!
    estimate: Float
    dueDate: String
    url: String
    createdAt: String
    updatedAt: String
    startedAt: String
    completedAt: String
    canceledAt: String
    parent: Issue
    team: Team
    state: WorkflowState
    project: Project
    projectMilestone: ProjectMilestone
    cycle: Cycle
    assignee: User
    delegate: User
    creator: User
    labels(first: Int, after: String): IssueLabelConnection!
    children(first: Int, after: String): IssueConnection!
    attachments(first: Int, after: String): AttachmentConnection!
    documents(first: Int, after: String): DocumentConnection!
    comments(first: Int, after: String, orderBy: PaginationOrderBy): CommentConnection!
    history(first: Int, after: String): IssueHistoryConnection!
    relations(first: Int, after: String): IssueRelationConnection!
    inverseRelations(first: Int, after: String): IssueRelationConnection!
  }

  type IssueConnection {
    nodes: [Issue!]!
    pageInfo: PageInfo!
  }

  type IssueSearchResult implements Node {
    id: ID!
    identifier: String!
    title: String
    state: WorkflowState
    assignee: User
    url: String
  }

  type IssueSearchPayload {
    nodes: [IssueSearchResult!]!
  }

  type Comment implements Node {
    id: ID!
    body: String
    url: String
    createdAt: String
    updatedAt: String
    user: User
    externalUser: User
    botActor: Actor
    quotedText: String
    editedAt: String
    resolvedAt: String
    resolvingCommentId: String
    resolvingUser: User
    parent: Comment
    issue: Issue
  }

  type Actor implements Node {
    id: ID!
    name: String
    type: String
    subType: String
  }

  type CommentConnection {
    nodes: [Comment!]!
    pageInfo: PageInfo!
  }

  type IssueHistory implements Node {
    id: ID!
    createdAt: String
    fromState: WorkflowState
    toState: WorkflowState
    actor: User
  }

  type IssueHistoryConnection {
    nodes: [IssueHistory!]!
    pageInfo: PageInfo!
  }

  enum IssueRelationType {
    blocks
    duplicate
    related
    similar
  }

  type IssueRelation implements Node {
    id: ID!
    type: String!
    issue: Issue
    relatedIssue: Issue
  }

  type IssueRelationConnection {
    nodes: [IssueRelation!]!
    pageInfo: PageInfo!
  }

  type IssuePayload {
    success: Boolean!
    issue: Issue
  }

  type CommentPayload {
    success: Boolean!
    comment: Comment
  }

  type IssueRelationPayload {
    success: Boolean!
    issueRelation: IssueRelation
  }

  type DeletePayload {
    success: Boolean!
  }

  input IDComparator {
    eq: ID
    in: [ID!]
  }

  input StringComparator {
    eq: String
    eqIgnoreCase: String
    in: [String!]
  }

  input NumberComparator {
    eq: Float
  }

  input BooleanComparator {
    eq: Boolean
  }

  input TeamFilter {
    id: IDComparator
    key: StringComparator
    name: StringComparator
    or: [TeamFilter!]
  }

  input ProjectFilter {
    id: IDComparator
  }

  input DocumentFilter {
    team: TeamFilter
  }

  scalar DateTimeOrDuration

  input DateComparator {
    gte: DateTimeOrDuration
  }

  input WorkflowStateFilter {
    id: IDComparator
    type: StringComparator
  }

  input IssueLabelFilter {
    id: IDComparator
    name: StringComparator
  }

  input IssueLabelCollectionFilter {
    and: [IssueLabelCollectionFilter!]
    some: IssueLabelFilter
    id: IDComparator
    name: StringComparator
  }

  input NullableUserFilter {
    id: IDComparator
    null: Boolean
    isMe: BooleanComparator
  }

  input NullableCycleFilter {
    id: IDComparator
  }

  enum PaginationSortOrder { Ascending Descending }
  enum PaginationNulls { first last }

  input IssueSort {
    order: PaginationSortOrder
    nulls: PaginationNulls
  }

  input IssueSortInput {
    workflowState: IssueSort
    priority: IssueSort
    manual: IssueSort
  }

  input IssueFilter {
    team: TeamFilter
    number: NumberComparator
    project: ProjectFilter
    state: WorkflowStateFilter
    assignee: NullableUserFilter
    cycle: NullableCycleFilter
    labels: IssueLabelCollectionFilter
    createdAt: DateComparator
    updatedAt: DateComparator
  }

  input UserFilter {
    email: StringComparator
  }

  input IssueCreateInput {
    teamId: String!
    title: String
    description: String
    stateId: String
    assigneeId: String
    priority: Int
    estimate: Int
    projectId: String
    cycleId: String
    creatorId: String
    dueDate: String
    parentId: String
    labelIds: [String!]
  }

  input IssueUpdateInput {
    title: String
    description: String
    stateId: String
    assigneeId: String
    priority: Int
    estimate: Int
    projectId: String
    dueDate: String
    parentId: String
    labelIds: [String!]
  }

  input CommentCreateInput {
    issueId: String
    parentId: String
    body: String
  }

  input CommentUpdateInput {
    body: String
  }

  input IssueRelationCreateInput {
    id: String
    issueId: String!
    relatedIssueId: String!
    type: IssueRelationType!
  }

  type Query {
    teams(first: Int, after: String, filter: TeamFilter): TeamConnection!
    team(id: String!): Team
    documents(filter: DocumentFilter, first: Int, after: String): DocumentConnection!
    issue(id: String!): Issue
    comment(id: String): Comment
    issues(filter: IssueFilter, sort: [IssueSortInput!], first: Int, after: String): IssueConnection!
    users(filter: UserFilter, first: Int, after: String): UserConnection!
    viewer: User!
    searchIssues(term: String!, first: Int, after: String, filter: IssueFilter, includeComments: Boolean): IssueSearchPayload!
  }

  type Mutation {
    issueCreate(input: IssueCreateInput!): IssuePayload!
    issueUpdate(id: String!, input: IssueUpdateInput!): IssuePayload!
    commentCreate(input: CommentCreateInput!): CommentPayload!
    commentUpdate(id: String!, input: CommentUpdateInput!): CommentPayload!
    issueRelationCreate(input: IssueRelationCreateInput!): IssueRelationPayload!
    issueRelationDelete(id: String!): DeletePayload!
  }
`)

type Result<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly message: string }
type ResolveOutcome =
  | { readonly ok: true; readonly value: SourceValue }
  | { readonly ok: false; readonly reply: Reply }

interface SourceRecord {
  [key: string]: JsonValue | undefined
  [TEAM_REF_ID]?: string
  [HYDRATED]?: boolean
}

type SourceValue = JsonValue | SourceRecord | undefined

function ok<T>(value: T): Result<T> {
  return { ok: true, value }
}

function fail<T>(message: string): Result<T> {
  return { ok: false, message }
}

function nullRecord<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>
}

function isPlainObject(value: unknown): value is Record<string, JsonValue> {
  return (
    value !== null && typeof value === 'object' && !Array.isArray(value) && !Buffer.isBuffer(value)
  )
}

function isDataReply(
  reply: Reply,
): reply is { status: 200; body: { data: Record<string, JsonValue> } } {
  return reply.status === 200 && isPlainObject(reply.body) && isPlainObject(reply.body.data)
}

function idOf(value: JsonValue | undefined): string | null {
  const key = pyKey(value)
  return typeof key === 'string' ? key : null
}

// Bounded O(V + E) depth check covering both field nesting and fragment-spread chains
// across every operation in the document. Aborts as soon as MAX_DEPTH is exceeded and
// runs before validate() with cycle protection.
function checkDocumentDepth(
  document: DocumentNode,
  fragments: ReadonlyMap<string, FragmentDefinitionNode>,
): Result<void> {
  const fragDepth = new Map<string, number>()
  const visiting = new Set<string>()

  const selectionDepth = (selections: readonly SelectionNode[], currentDepth: number): number => {
    if (currentDepth > MAX_DEPTH) return currentDepth
    let best = 0
    for (const sel of selections) {
      let d = 1
      if (sel.kind === Kind.FIELD) {
        d =
          1 +
          (sel.selectionSet !== undefined
            ? selectionDepth(sel.selectionSet.selections, currentDepth + 1)
            : 0)
      } else if (sel.kind === Kind.INLINE_FRAGMENT) {
        d = 1 + selectionDepth(sel.selectionSet.selections, currentDepth + 1)
      } else {
        const name = sel.name.value
        let cached = fragDepth.get(name)
        if (cached === undefined) {
          if (visiting.has(name)) {
            cached = 0
          } else {
            visiting.add(name)
            const def = fragments.get(name)
            cached =
              def !== undefined ? selectionDepth(def.selectionSet.selections, currentDepth + 1) : 0
            visiting.delete(name)
            if (currentDepth + 1 + cached <= MAX_DEPTH) fragDepth.set(name, cached)
          }
        }
        d = 1 + cached
      }
      if (d > best) best = d
      if (currentDepth + best > MAX_DEPTH) return best
    }
    return best
  }

  for (const def of document.definitions) {
    if (def.kind === Kind.OPERATION_DEFINITION) {
      if (selectionDepth(def.selectionSet.selections, 0) > MAX_DEPTH) {
        return fail('Selection depth exceeds limit.')
      }
    }
  }
  return ok(undefined)
}

function selectOperation(
  document: DocumentNode,
  operationName: string | undefined,
): Result<OperationDefinitionNode> {
  const ops: OperationDefinitionNode[] = []
  for (const def of document.definitions) {
    if (def.kind === Kind.OPERATION_DEFINITION) ops.push(def)
  }
  if (ops.length === 0) return fail('Document does not contain any operations.')
  if (operationName === undefined) {
    if (ops.length === 1) return ok(ops[0]!)
    return fail('Must provide operation name if query contains multiple operations.')
  }
  const match = ops.find((op) => op.name?.value === operationName)
  if (match === undefined) return fail(`Unknown operation named "${operationName}".`)
  return ok(match)
}

// Mutation input objects that feed raw.ts verbatim storage must not have their
// variable-supplied fields reshaped (e.g. non-list labelIds stored verbatim).
const RAW_VERBATIM_INPUTS = new Set([
  'IssueCreateInput',
  'IssueUpdateInput',
  'CommentCreateInput',
  'CommentUpdateInput',
])

// Schema-driven runtime variable coercion (GraphQL §6.1.2 / §3.5.5 / §3.11) with
// an explicit exemption for RAW_VERBATIM_INPUTS so raw.ts verbatim mutation overlays
// (e.g. non-scalar title or non-list labelIds) pass through unchanged.
function coerceRuntimeValue(
  value: JsonValue,
  expectedType: GraphQLInputType,
  path: string,
  preserveVerbatimInputs = true,
): Result<JsonValue> {
  if (isNonNullType(expectedType)) {
    if (value === null) {
      return fail(`Variable "${path}" of non-null type "${String(expectedType)}" must not be null.`)
    }
    return coerceRuntimeValue(value, expectedType.ofType, path, preserveVerbatimInputs)
  }
  if (value === null) return ok(null)

  if (isListType(expectedType)) {
    const items = Array.isArray(value) ? value : [value]
    const out: JsonValue[] = []
    for (let i = 0; i < items.length; i++) {
      const coerced = coerceRuntimeValue(
        items[i]!,
        expectedType.ofType,
        `${path}[${String(i)}]`,
        preserveVerbatimInputs,
      )
      if (!coerced.ok) return coerced
      out.push(coerced.value)
    }
    return ok(out)
  }

  if (isInputObjectType(expectedType)) {
    if (!isPlainObject(value)) {
      return fail(`Variable "${path}" expected value of type "${expectedType.name}".`)
    }
    if (preserveVerbatimInputs && RAW_VERBATIM_INPUTS.has(expectedType.name)) return ok(value)
    const fields = expectedType.getFields()
    const out = nullRecord<JsonValue>()
    for (const key of Object.keys(value)) {
      const fieldDef = fields[key]
      if (fieldDef === undefined) {
        return fail(`Field "${key}" is not defined by type "${expectedType.name}".`)
      }
      const coerced = coerceRuntimeValue(
        value[key]!,
        fieldDef.type,
        `${path}.${key}`,
        preserveVerbatimInputs,
      )
      if (!coerced.ok) return coerced
      out[key] = coerced.value
    }
    for (const [fieldName, fieldDef] of Object.entries(fields)) {
      if (isNonNullType(fieldDef.type) && !Object.hasOwn(out, fieldName)) {
        return fail(
          `Field "${expectedType.name}.${fieldName}" of required type "${String(fieldDef.type)}" was not provided.`,
        )
      }
    }
    return ok(out)
  }

  if (isEnumType(expectedType)) {
    if (typeof value !== 'string' || expectedType.getValue(value) === undefined) {
      return fail(`Variable "${path}" got invalid value for enum "${expectedType.name}".`)
    }
    return ok(value)
  }

  if (isScalarType(expectedType)) {
    switch (expectedType.name) {
      case 'Boolean':
        return typeof value === 'boolean'
          ? ok(value)
          : fail(
              `Variable "${path}" got invalid value; Boolean cannot represent a non-boolean value.`,
            )
      case 'Int':
        return typeof value === 'number' &&
          Number.isInteger(value) &&
          value >= -2_147_483_648 &&
          value <= 2_147_483_647
          ? ok(value)
          : fail(`Variable "${path}" got invalid value; Int cannot represent non-integer value.`)
      case 'Float':
        return typeof value === 'number' && Number.isFinite(value)
          ? ok(value)
          : fail(`Variable "${path}" got invalid value; Float cannot represent non-numeric value.`)
      case 'DateTimeOrDuration':
      case 'String':
        return typeof value === 'string'
          ? ok(value)
          : fail(
              `Variable "${path}" got invalid value; String cannot represent a non-string value.`,
            )
      case 'ID':
        if (typeof value === 'string') return ok(value)
        if (typeof value === 'number' && Number.isInteger(value)) return ok(String(value))
        return fail(`Variable "${path}" got invalid value; ID cannot represent value.`)
    }
  }

  return ok(value)
}

// GraphQL §3.5.5 ID coercion & §3.11 singleton-to-list coercion for variable values
// at argument binding, leaving RAW_VERBATIM_INPUTS untouched.
function coerceInputValue(value: JsonValue, expectedType: GraphQLInputType | undefined): JsonValue {
  if (expectedType === undefined || value === null) return value
  const nullable = isNonNullType(expectedType) ? expectedType.ofType : expectedType
  if (isScalarType(nullable) && nullable.name === 'ID') {
    return typeof value === 'number' && Number.isInteger(value) ? String(value) : value
  }
  if (isListType(nullable)) {
    const items = Array.isArray(value) ? value : [value]
    return items.map((item) => coerceInputValue(item, nullable.ofType))
  }
  if (isInputObjectType(nullable) && isPlainObject(value)) {
    if (RAW_VERBATIM_INPUTS.has(nullable.name)) return value
    const inputFields = nullable.getFields()
    const out = nullRecord<JsonValue>()
    for (const key of Object.keys(value)) {
      const fieldDef = inputFields[key]
      out[key] = coerceInputValue(value[key]!, fieldDef?.type)
    }
    return out
  }
  return value
}

function evalValueNode(
  node: ValueNode,
  coercedVars: Readonly<Record<string, JsonValue>>,
  expectedType?: GraphQLInputType,
): JsonValue | typeof ABSENT {
  const nullable =
    expectedType !== undefined && isNonNullType(expectedType) ? expectedType.ofType : expectedType

  if (node.kind === Kind.VARIABLE) {
    const name = node.name.value
    if (!Object.hasOwn(coercedVars, name)) return ABSENT
    return coerceInputValue(coercedVars[name]!, expectedType)
  }

  if (nullable !== undefined && isListType(nullable)) {
    if (node.kind === Kind.NULL) return null
    if (node.kind === Kind.LIST) {
      return node.values.map((item) => {
        const value = evalValueNode(item, coercedVars, nullable.ofType)
        return value === ABSENT ? null : value
      })
    }
    const single = evalValueNode(node, coercedVars, nullable.ofType)
    return single === ABSENT ? ABSENT : [single]
  }

  switch (node.kind) {
    case Kind.INT:
      return nullable !== undefined && isScalarType(nullable) && nullable.name === 'ID'
        ? node.value
        : Number(node.value)
    case Kind.FLOAT:
      return Number(node.value)
    case Kind.STRING:
    case Kind.ENUM:
      return node.value
    case Kind.BOOLEAN:
      return node.value
    case Kind.NULL:
      return null
    case Kind.LIST:
      return node.values.map((item) => {
        const value = evalValueNode(item, coercedVars)
        return value === ABSENT ? null : value
      })
    case Kind.OBJECT: {
      // GraphQL §3.10 Input Objects: an omitted variable omits the input field
      // rather than setting it to undefined/null, while explicit null is preserved.
      const inputFields =
        nullable !== undefined && isInputObjectType(nullable) ? nullable.getFields() : undefined
      const out = nullRecord<JsonValue>()
      for (const field of node.fields) {
        const value = evalValueNode(field.value, coercedVars, inputFields?.[field.name.value]?.type)
        if (value !== ABSENT) out[field.name.value] = value
      }
      return out
    }
  }
}

function evalArgumentsChecked(
  field: FieldNode,
  argDefs: readonly GraphQLArgument[],
  coercedVars: Readonly<Record<string, JsonValue>>,
): Result<Record<string, JsonValue>> {
  const typeByName = new Map(argDefs.map((arg) => [arg.name, arg.type]))
  const out = nullRecord<JsonValue>()
  for (const arg of field.arguments ?? []) {
    const argName = arg.name.value
    const argType = typeByName.get(argName)
    const value = evalValueNode(arg.value, coercedVars, argType)
    if (value === ABSENT) continue
    if (argType !== undefined) {
      const checked = coerceRuntimeValue(
        value,
        argType,
        `${field.name.value}.${argName}`,
        arg.value.kind === Kind.VARIABLE,
      )
      if (!checked.ok) return checked
      out[argName] = checked.value
    } else {
      out[argName] = value
    }
  }
  for (const argDef of argDefs) {
    if (isNonNullType(argDef.type) && !Object.hasOwn(out, argDef.name)) {
      return fail(
        `Argument "${field.name.value}(${argDef.name}:)" of required type "${String(argDef.type)}" was not provided.`,
      )
    }
  }
  return ok(out)
}

function coerceVariables(
  varDefs: readonly VariableDefinitionNode[],
  rawVariables: JsonValue | undefined,
): Result<Record<string, JsonValue>> {
  let provided = rawVariables
  if (typeof provided === 'string') {
    try {
      provided = JSON.parse(provided) as JsonValue
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error
      return fail(
        '`variables` in a POST body should be provided as an object, not a recursively JSON-encoded string.',
      )
    }
  }
  if (provided != null && !isPlainObject(provided)) {
    return fail('`variables` in a POST body must be an object if provided.')
  }
  const coerced = nullRecord<JsonValue>()
  const emptyVars = nullRecord<JsonValue>()
  for (const def of varDefs) {
    const name = def.variable.name.value
    const resolvedType = typeFromAST(SCHEMA, def.type)
    const varType =
      resolvedType !== undefined && isInputType(resolvedType) ? resolvedType : undefined
    const hasValue = provided != null && Object.hasOwn(provided, name)
    if (!hasValue) {
      if (def.defaultValue !== undefined) {
        const value = evalValueNode(def.defaultValue, emptyVars, varType)
        if (value !== ABSENT) coerced[name] = value
      } else if (def.type.kind === Kind.NON_NULL_TYPE) {
        return fail(`Variable "$${name}" of required type "${print(def.type)}" was not provided.`)
      }
      continue
    }
    const value = provided![name]!
    if (varType !== undefined) {
      const checked = coerceRuntimeValue(value, varType, `$${name}`)
      if (!checked.ok) return checked
      coerced[name] = checked.value
    } else {
      if (value === null && def.type.kind === Kind.NON_NULL_TYPE) {
        return fail(`Variable "$${name}" of non-null type "${print(def.type)}" must not be null.`)
      }
      coerced[name] = value
    }
  }
  return ok(coerced)
}

function shouldInclude(
  directives: readonly DirectiveNode[] | undefined,
  coercedVars: Readonly<Record<string, JsonValue>>,
): Result<boolean> {
  if (directives === undefined || directives.length === 0) return ok(true)
  let included = true
  for (const dir of directives) {
    const name = dir.name.value
    if (name !== 'include' && name !== 'skip') continue
    const ifArg = dir.arguments?.find((arg) => arg.name.value === 'if')
    if (ifArg === undefined) return fail(`Directive "@${name}" argument "if" is required.`)
    const value = evalValueNode(ifArg.value, coercedVars)
    if (typeof value !== 'boolean') {
      return fail(`Directive "@${name}" argument "if" must be a Boolean.`)
    }
    if (name === 'include' && !value) included = false
    if (name === 'skip' && value) included = false
  }
  return ok(included)
}

// Preflight every directive, disallow introspection on active root selections,
// and validate/bind field arguments for active selections before any root
// resolver or mutation executes, enforcing a total visit budget so repeated
// fragment fan-out across nested fields cannot cause exponential work.
function preflightSelections(
  parentType: GraphQLCompositeType,
  selections: readonly SelectionNode[],
  fragments: ReadonlyMap<string, FragmentDefinitionNode>,
  coercedVars: Readonly<Record<string, JsonValue>>,
  visitedActiveFragments: Set<string>,
  visitedInactiveFragments: Set<string>,
  atQueryRoot: boolean,
  active: boolean,
  boundArgs: Map<FieldNode, Record<string, JsonValue>>,
  budget: { visits: number },
): Result<void> {
  const fields =
    isObjectType(parentType) || isInterfaceType(parentType) ? parentType.getFields() : null
  for (const sel of selections) {
    budget.visits += 1
    if (budget.visits > MAX_PREFLIGHT_VISITS) {
      return fail('Selection complexity exceeds limit.')
    }
    const included = shouldInclude(sel.directives, coercedVars)
    if (!included.ok) return included
    const selActive = active && included.value
    if (sel.kind === Kind.FIELD) {
      if (
        selActive &&
        atQueryRoot &&
        (sel.name.value === '__schema' || sel.name.value === '__type')
      ) {
        return fail('Introspection is not supported by the Linear simulator.')
      }
      const schemaField = fields?.[sel.name.value]
      if (schemaField !== undefined) {
        if (selActive) {
          const checked = evalArgumentsChecked(sel, schemaField.args, coercedVars)
          if (!checked.ok) return checked
          boundArgs.set(sel, checked.value)
        }
        if (sel.selectionSet !== undefined) {
          const named = getNamedType(schemaField.type)
          if (isCompositeType(named)) {
            const inner = preflightSelections(
              named,
              sel.selectionSet.selections,
              fragments,
              coercedVars,
              new Set<string>(),
              new Set<string>(),
              false,
              selActive,
              boundArgs,
              budget,
            )
            if (!inner.ok) return inner
          }
        }
      }
      continue
    }
    if (sel.kind === Kind.INLINE_FRAGMENT) {
      const condName = sel.typeCondition?.name.value
      const condType = condName !== undefined ? SCHEMA.getType(condName) : undefined
      const nextType = condType !== undefined && isCompositeType(condType) ? condType : parentType
      const inner = preflightSelections(
        nextType,
        sel.selectionSet.selections,
        fragments,
        coercedVars,
        visitedActiveFragments,
        visitedInactiveFragments,
        atQueryRoot,
        selActive,
        boundArgs,
        budget,
      )
      if (!inner.ok) return inner
      continue
    }
    const fragName = sel.name.value
    const visited = selActive ? visitedActiveFragments : visitedInactiveFragments
    if (visited.has(fragName)) continue
    visited.add(fragName)
    const frag = fragments.get(fragName)
    if (frag === undefined) continue
    const condType = SCHEMA.getType(frag.typeCondition.name.value)
    const nextType = condType !== undefined && isCompositeType(condType) ? condType : parentType
    const inner = preflightSelections(
      nextType,
      frag.selectionSet.selections,
      fragments,
      coercedVars,
      visitedActiveFragments,
      visitedInactiveFragments,
      atQueryRoot,
      selActive,
      boundArgs,
      budget,
    )
    if (!inner.ok) return inner
  }
  return ok(undefined)
}

function matchesTypeCondition(objectType: GraphQLObjectType, typeName: string): boolean {
  if (objectType.name === typeName) return true
  return objectType.getInterfaces().some((iface) => iface.name === typeName)
}

function collectFields(
  objectType: GraphQLObjectType,
  selections: readonly SelectionNode[],
  fragments: ReadonlyMap<string, FragmentDefinitionNode>,
  coercedVars: Readonly<Record<string, JsonValue>>,
  visitedFragments: Set<string>,
  grouped: Map<string, FieldNode[]>,
): Result<void> {
  for (const sel of selections) {
    const included = shouldInclude(sel.directives, coercedVars)
    if (!included.ok) return included
    if (!included.value) continue

    if (sel.kind === Kind.FIELD) {
      const responseKey = sel.alias?.value ?? sel.name.value
      const existing = grouped.get(responseKey)
      if (existing === undefined) grouped.set(responseKey, [sel])
      else existing.push(sel)
      continue
    }

    if (sel.kind === Kind.INLINE_FRAGMENT) {
      const cond = sel.typeCondition?.name.value
      if (cond !== undefined && !matchesTypeCondition(objectType, cond)) continue
      const inner = collectFields(
        objectType,
        sel.selectionSet.selections,
        fragments,
        coercedVars,
        visitedFragments,
        grouped,
      )
      if (!inner.ok) return inner
      continue
    }

    const fragName = sel.name.value
    if (visitedFragments.has(fragName)) continue
    visitedFragments.add(fragName)
    const frag = fragments.get(fragName)
    if (frag === undefined) continue
    if (!matchesTypeCondition(objectType, frag.typeCondition.name.value)) continue
    const inner = collectFields(
      objectType,
      frag.selectionSet.selections,
      fragments,
      coercedVars,
      visitedFragments,
      grouped,
    )
    if (!inner.ok) return inner
  }
  return ok(undefined)
}

function unwrapDataField(reply: Reply, rootKey: string, nestedKey?: string): ResolveOutcome {
  if (!isDataReply(reply)) return { ok: false, reply }
  const first = Object.hasOwn(reply.body.data, rootKey) ? reply.body.data[rootKey] : null
  if (nestedKey === undefined) return { ok: true, value: first }
  if (!isPlainObject(first)) return { ok: true, value: null }
  return { ok: true, value: Object.hasOwn(first, nestedKey) ? first[nestedKey] : null }
}

async function resolveRootField(
  ctx: Ctx,
  typeName: 'Query' | 'Mutation',
  fieldName: string,
  vars: Record<string, JsonValue>,
): Promise<ResolveOutcome> {
  if (typeName === 'Query') {
    switch (fieldName) {
      case 'teams':
        return unwrapDataField(await teams(ctx, vars), 'teams')
      case 'team': {
        const lookupId = idOf(vars.id)
        const loaded = await loadTeamNode(ctx, lookupId)
        if (loaded === null) return { ok: true, value: null }
        const source: SourceRecord = Object.assign(nullRecord<JsonValue>(), loaded, {
          [TEAM_REF_ID]: String(loaded.id),
          [HYDRATED]: true,
        })
        return { ok: true, value: source }
      }
      case 'documents':
        return unwrapDataField(await teamDocuments(ctx, vars), 'documents')
      case 'issue': {
        const lookupId = idOf(vars.id)
        const summary = await resolveIssueSummary(ctx, lookupId)
        if (summary === null) return { ok: true, value: null }
        const source: SourceRecord = Object.assign(nullRecord<JsonValue>(), {
          id: summary.id,
          identifier: summary.identifier,
          title: summary.title,
        })
        return { ok: true, value: source }
      }
      case 'comment':
        return unwrapDataField(await commentById(ctx, vars), 'comment')
      case 'issues':
        return unwrapDataField(await issueLookup(ctx, vars), 'issues')
      case 'users':
        return unwrapDataField(await userLookup(ctx, vars), 'users')
      case 'viewer':
        return unwrapDataField(await viewer(ctx, vars), 'viewer')
      case 'searchIssues':
        return unwrapDataField(await issueSearch(ctx, vars), 'searchIssues')
    }
  } else {
    switch (fieldName) {
      case 'issueCreate':
        return unwrapDataField(await issueCreate(ctx, vars), 'issueCreate')
      case 'issueUpdate':
        return unwrapDataField(await issueUpdate(ctx, vars), 'issueUpdate')
      case 'commentCreate':
        return unwrapDataField(await commentCreate(ctx, vars), 'commentCreate')
      case 'commentUpdate':
        return unwrapDataField(await commentUpdate(ctx, vars), 'commentUpdate')
      case 'issueRelationCreate':
        return unwrapDataField(await createRelation(ctx, vars), 'issueRelationCreate')
      case 'issueRelationDelete':
        return unwrapDataField(await deleteRelation(ctx, vars), 'issueRelationDelete')
    }
  }
  return { ok: true, value: null }
}

async function resolveObjectField(
  ctx: Ctx,
  objectType: GraphQLObjectType,
  fieldName: string,
  source: SourceRecord,
  args: Record<string, JsonValue>,
): Promise<ResolveOutcome> {
  if (objectType.name === 'Query' || objectType.name === 'Mutation') {
    return resolveRootField(ctx, objectType.name, fieldName, args)
  }

  if (objectType.name === 'Team') {
    const teamId = source[TEAM_REF_ID] ?? (typeof source.id === 'string' ? source.id : '')
    const connVars: JsonValue = { ...args, teamId }
    switch (fieldName) {
      case 'cyclesEnabled':
        return { ok: true, value: true }
      case 'activeCycle': {
        const active = activeCycle(ctx, teamId)
        return { ok: true, value: active === null ? null : cycleNode(active) }
      }
      case 'members':
        return unwrapDataField(await teamMembers(ctx, connVars), 'team', 'members')
      case 'issues':
        return unwrapDataField(await teamIssues(ctx, connVars), 'team', 'issues')
      case 'projects':
        return unwrapDataField(await teamProjects(ctx, connVars), 'team', 'projects')
      case 'cycles':
        return unwrapDataField(await teamCycles(ctx, connVars), 'team', 'cycles')
      case 'labels':
        return unwrapDataField(await teamLabels(ctx, connVars), 'team', 'labels')
    }
    if (!Object.hasOwn(source, fieldName) && !source[HYDRATED]) {
      source[HYDRATED] = true
      const loaded = await loadTeamNode(ctx, teamId)
      if (loaded !== null) Object.assign(source, loaded)
    }
  } else if (objectType.name === 'Issue') {
    const issueId = typeof source.id === 'string' ? source.id : ''
    const connVars: JsonValue = { ...args, issueId }
    switch (fieldName) {
      case 'children':
        return unwrapDataField(await issueChildren(ctx, { ...args, issueId }), 'issue', 'children')
      case 'attachments':
      case 'documents':
        return { ok: true, value: connection([]) }
      case 'comments':
        return unwrapDataField(await issueComments(ctx, connVars), 'issue', 'comments')
      case 'history':
        return unwrapDataField(await issueHistory(ctx, connVars), 'issue', 'history')
      case 'relations':
        return unwrapDataField(await outgoingRelations(ctx, connVars), 'issue', 'relations')
      case 'inverseRelations':
        return unwrapDataField(await incomingRelations(ctx, connVars), 'issue', 'inverseRelations')
    }
    if (!Object.hasOwn(source, fieldName) && !source[HYDRATED] && issueId !== '') {
      source[HYDRATED] = true
      const loaded = unwrapDataField(await issue(ctx, { id: issueId }), 'issue')
      if (!loaded.ok) return loaded
      if (isPlainObject(loaded.value)) Object.assign(source, loaded.value)
    }
    if (
      fieldName === 'labels' &&
      (args.first !== undefined || args.after !== undefined) &&
      isPlainObject(source.labels) &&
      Array.isArray(source.labels.nodes)
    ) {
      return { ok: true, value: connection(source.labels.nodes, args) }
    }
  } else if (
    objectType.name === 'Cycle' &&
    fieldName.startsWith('is') &&
    typeof source.id === 'string'
  ) {
    if (!Object.hasOwn(source, fieldName)) Object.assign(source, cycleStatus(ctx, source.id))
  } else if (objectType.name === 'User') {
    if (!Object.hasOwn(source, fieldName) && !source[HYDRATED] && typeof source.id === 'string') {
      source[HYDRATED] = true
      const loaded = await loadUserNode(ctx, source.id)
      if (loaded !== null) Object.assign(source, loaded)
    }
  } else if (objectType.name === 'Comment') {
    if (!Object.hasOwn(source, fieldName) && !source[HYDRATED] && typeof source.id === 'string') {
      source[HYDRATED] = true
      const loaded = await loadCommentNode(ctx, source.id)
      if (loaded !== null) Object.assign(source, loaded)
    }
  }

  return { ok: true, value: Object.hasOwn(source, fieldName) ? source[fieldName] : null }
}

type SelectionOutcome =
  | { readonly ok: true; readonly value: Record<string, JsonValue> }
  | { readonly ok: false; readonly reply: Reply }

// Linear distinguishes execution failures (HTTP 200, null data, a response
// path) from malformed documents and variables (HTTP 400).
function queryError(
  path: (string | number)[],
  message: string,
  code: string,
  userPresentableMessage?: string,
): SelectionOutcome {
  const extensions = {
    code,
    type: 'invalid input',
    userError: true,
    ...(userPresentableMessage === undefined ? {} : { userPresentableMessage }),
  }
  return {
    ok: false,
    reply: { status: 200, body: { data: null, errors: [{ message, path, extensions }] } },
  }
}

async function executeSelectionSet(
  ctx: Ctx,
  objectType: GraphQLObjectType,
  source: SourceRecord,
  selections: readonly SelectionNode[],
  fragments: ReadonlyMap<string, FragmentDefinitionNode>,
  coercedVars: Readonly<Record<string, JsonValue>>,
  boundArgs: ReadonlyMap<FieldNode, Record<string, JsonValue>>,
  path: (string | number)[] = [],
): Promise<SelectionOutcome> {
  const grouped = new Map<string, FieldNode[]>()
  const collected = collectFields(
    objectType,
    selections,
    fragments,
    coercedVars,
    new Set<string>(),
    grouped,
  )
  if (!collected.ok) return { ok: false, reply: errorsReply(collected.message) }

  const fields = objectType.getFields()
  const out = nullRecord<JsonValue>()

  for (const [responseKey, fieldNodes] of grouped) {
    const firstNode = fieldNodes[0]!
    const fieldName = firstNode.name.value
    if (fieldName === '__typename') {
      out[responseKey] = objectType.name
      continue
    }
    const schemaField = fields[fieldName]
    if (schemaField === undefined) {
      return {
        ok: false,
        reply: errorsReply(`Cannot query field "${fieldName}" on type "${objectType.name}".`),
      }
    }

    const args = boundArgs.get(firstNode) ?? nullRecord<JsonValue>()
    if (fieldName === 'issues' || fieldName === 'searchIssues') {
      const filter = obj(args.filter)
      for (const field of ['createdAt', 'updatedAt']) {
        const comparison = obj(filter[field])
        if (typeof comparison.gte !== 'string') continue
        const bound = dateBound(comparison.gte, ctx.clock.lastIso())
        if (bound === null) {
          return { ok: false, reply: errorsReply('Unable to parse value into a valid date') }
        }
        comparison.gte = bound
      }
      const number = obj(filter.number).eq
      if (
        typeof number === 'number' &&
        (!Number.isInteger(number) || number <= 0 || number > 2_147_483_647)
      ) {
        return queryError(
          [...path, responseKey],
          'Argument Validation Error',
          'INVALID_INPUT',
          number > 2_147_483_647 ? undefined : 'number comparisons must use positive integers.',
        )
      }
    }
    const resolved = await resolveObjectField(ctx, objectType, fieldName, source, args)
    if (!resolved.ok) return resolved

    const raw = resolved.value
    if (objectType.name === 'Query' && fieldName === 'issue' && raw === null) {
      return queryError(
        [...path, responseKey],
        'Entity not found: Issue',
        'INPUT_ERROR',
        'Could not find referenced Issue.',
      )
    }
    const unwrapped = isNonNullType(schemaField.type) ? schemaField.type.ofType : schemaField.type
    const namedType = getNamedType(schemaField.type)

    // Leaf values pass through verbatim so raw.ts non-scalar overlay values
    // (such as a list stored in Issue.title) are preserved unchanged.
    if (isLeafType(namedType)) {
      out[responseKey] = (raw as JsonValue | undefined) ?? null
      continue
    }

    if (raw === null || raw === undefined) {
      out[responseKey] = null
      continue
    }

    const subSelections = fieldNodes.flatMap((node) => node.selectionSet?.selections ?? [])
    if (!isObjectType(namedType)) {
      out[responseKey] = null
      continue
    }

    if (isListType(unwrapped)) {
      if (!Array.isArray(raw)) {
        out[responseKey] = null
        continue
      }
      const items: JsonValue[] = []
      for (const item of raw) {
        if (isPlainObject(item)) {
          const projected = await executeSelectionSet(
            ctx,
            namedType,
            item as SourceRecord,
            subSelections,
            fragments,
            coercedVars,
            boundArgs,
            [...path, responseKey, items.length],
          )
          if (!projected.ok) return projected
          items.push((projected.value as JsonValue | undefined) ?? null)
        } else {
          items.push(item)
        }
      }
      out[responseKey] = items
      continue
    }

    if (!isPlainObject(raw)) {
      out[responseKey] = null
      continue
    }
    const projected = await executeSelectionSet(
      ctx,
      namedType,
      raw as SourceRecord,
      subSelections,
      fragments,
      coercedVars,
      boundArgs,
      [...path, responseKey],
    )
    if (!projected.ok) return projected
    out[responseKey] = (projected.value as JsonValue | undefined) ?? null
  }

  return { ok: true, value: out }
}

export async function executeGraphql(
  ctx: Ctx,
  query: string,
  rawOperationName: JsonValue | undefined,
  rawVariables: JsonValue | undefined,
): Promise<Reply> {
  let operationName: string | undefined
  if (rawOperationName === undefined || rawOperationName === null) {
    operationName = undefined
  } else if (typeof rawOperationName === 'string') {
    operationName = rawOperationName
  } else {
    return errorsReply('operationName must be a string')
  }

  let document: DocumentNode
  try {
    document = parse(query, { noLocation: true })
  } catch (err) {
    if (err instanceof GraphQLError) return errorsReply(err.message)
    throw err
  }

  for (const def of document.definitions) {
    if (def.kind === Kind.OPERATION_DEFINITION) {
      const defRoot = SCHEMA.getRootType(def.operation)
      if (defRoot === null || defRoot === undefined) {
        return errorsReply(`Schema is not configured for ${def.operation}s.`)
      }
    }
  }

  const fragments = new Map<string, FragmentDefinitionNode>()
  for (const def of document.definitions) {
    if (def.kind === Kind.FRAGMENT_DEFINITION) {
      fragments.set(def.name.value, def)
    }
  }

  const depthCheck = checkDocumentDepth(document, fragments)
  if (!depthCheck.ok) return errorsReply(depthCheck.message)

  const validationErrors = validate(SCHEMA, document)
  if (validationErrors.length > 0) {
    return errorsReply(validationErrors[0]!.message)
  }

  const selected = selectOperation(document, operationName)
  if (!selected.ok) return errorsReply(selected.message)

  const operation = selected.value
  const rootType = SCHEMA.getRootType(operation.operation)
  if (rootType === null || rootType === undefined) {
    return errorsReply(`Schema is not configured for ${operation.operation}s.`)
  }

  const coerced = coerceVariables(operation.variableDefinitions ?? [], rawVariables)
  if (!coerced.ok) return errorsReply(coerced.message)

  const boundArgs = new Map<FieldNode, Record<string, JsonValue>>()
  const preflight = preflightSelections(
    rootType,
    operation.selectionSet.selections,
    fragments,
    coerced.value,
    new Set<string>(),
    new Set<string>(),
    operation.operation === 'query',
    true,
    boundArgs,
    { visits: 0 },
  )
  if (!preflight.ok) return errorsReply(preflight.message)

  const result = await executeSelectionSet(
    ctx,
    rootType,
    nullRecord<JsonValue>(),
    operation.selectionSet.selections,
    fragments,
    coerced.value,
    boundArgs,
  )
  if (!result.ok) return result.reply
  return dataReply(result.value)
}
