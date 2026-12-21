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

import { GraphQLError, Kind, parse, valueFromASTUntyped } from 'graphql'
import type {
  DirectiveNode,
  DocumentNode,
  FieldNode,
  FragmentDefinitionNode,
  OperationDefinitionNode,
  SelectionNode,
} from 'graphql'
import type { JsonValue, Reply } from '../../engine/types.ts'

const MAX_DEPTH = 32

const SCALAR = { kind: 'scalar' } as const

type FieldSpec =
  | typeof SCALAR
  | { readonly kind: 'object'; readonly type: ShapeName }
  | { readonly kind: 'list'; readonly type: ShapeName }

function obj(type: ShapeName): FieldSpec {
  return { kind: 'object', type }
}

function list(type: ShapeName): FieldSpec {
  return { kind: 'list', type }
}

export type ShapeName =
  | 'PageInfo'
  | 'WorkflowState'
  | 'StateRef'
  | 'WorkflowStateList'
  | 'TeamRef'
  | 'TeamNode'
  | 'TeamConnection'
  | 'TeamMembersRoot'
  | 'TeamIssuesRoot'
  | 'TeamProjectsRoot'
  | 'TeamCyclesRoot'
  | 'TeamLabelsRoot'
  | 'UserNode'
  | 'UserRef'
  | 'PersonRef'
  | 'SearchAssignee'
  | 'UserLookupNode'
  | 'LeadRef'
  | 'UserConnection'
  | 'UserLookupConnection'
  | 'ProjectStatus'
  | 'ProjectRef'
  | 'ProjectNode'
  | 'ProjectConnection'
  | 'CycleRef'
  | 'CycleNode'
  | 'CycleConnection'
  | 'LabelRef'
  | 'LabelNode'
  | 'LabelList'
  | 'LabelConnection'
  | 'DocumentNode'
  | 'DocumentConnection'
  | 'IssueSummary'
  | 'RelationIssue'
  | 'SearchIssue'
  | 'IssueNode'
  | 'IssueConnection'
  | 'IssueLookupConnection'
  | 'IssueSearchConnection'
  | 'IssueCommentsRoot'
  | 'IssueHistoryRoot'
  | 'IssueRelationsRoot'
  | 'IssueOutgoingRelationsRoot'
  | 'IssueIncomingRelationsRoot'
  | 'CommentParentRef'
  | 'CommentNode'
  | 'CommentById'
  | 'CommentSummary'
  | 'CommentConnection'
  | 'IssueHistoryNode'
  | 'IssueHistoryConnection'
  | 'IssueRelationNode'
  | 'IssueRelationConnection'
  | 'IssuePayload'
  | 'CommentPayload'
  | 'IssueRelationPayload'
  | 'DeletePayload'

interface ShapeDef {
  readonly graphqlName: string
  readonly fields: Readonly<Record<string, FieldSpec>>
}

const SHAPES: Readonly<Record<ShapeName, ShapeDef>> = {
  PageInfo: {
    graphqlName: 'PageInfo',
    fields: { hasNextPage: SCALAR, endCursor: SCALAR },
  },
  WorkflowState: {
    graphqlName: 'WorkflowState',
    fields: { id: SCALAR, name: SCALAR, type: SCALAR },
  },
  StateRef: {
    graphqlName: 'WorkflowState',
    fields: { id: SCALAR, name: SCALAR },
  },
  WorkflowStateList: {
    graphqlName: 'WorkflowStateConnection',
    fields: { nodes: list('WorkflowState') },
  },
  TeamRef: {
    graphqlName: 'Team',
    fields: { id: SCALAR, key: SCALAR, name: SCALAR },
  },
  TeamNode: {
    graphqlName: 'Team',
    fields: {
      id: SCALAR,
      key: SCALAR,
      name: SCALAR,
      description: SCALAR,
      timezone: SCALAR,
      updatedAt: SCALAR,
      states: obj('WorkflowStateList'),
    },
  },
  TeamConnection: {
    graphqlName: 'TeamConnection',
    fields: { nodes: list('TeamNode'), pageInfo: obj('PageInfo') },
  },
  TeamMembersRoot: {
    graphqlName: 'Team',
    fields: { members: obj('UserConnection') },
  },
  TeamIssuesRoot: {
    graphqlName: 'Team',
    fields: { issues: obj('IssueConnection') },
  },
  TeamProjectsRoot: {
    graphqlName: 'Team',
    fields: { projects: obj('ProjectConnection') },
  },
  TeamCyclesRoot: {
    graphqlName: 'Team',
    fields: { cycles: obj('CycleConnection') },
  },
  TeamLabelsRoot: {
    graphqlName: 'Team',
    fields: { labels: obj('LabelConnection') },
  },
  UserNode: {
    graphqlName: 'User',
    fields: {
      id: SCALAR,
      name: SCALAR,
      displayName: SCALAR,
      email: SCALAR,
      active: SCALAR,
      admin: SCALAR,
      url: SCALAR,
      updatedAt: SCALAR,
    },
  },
  UserRef: {
    graphqlName: 'User',
    fields: { id: SCALAR, name: SCALAR, displayName: SCALAR, email: SCALAR },
  },
  PersonRef: {
    graphqlName: 'User',
    fields: { id: SCALAR, name: SCALAR, email: SCALAR },
  },
  SearchAssignee: {
    graphqlName: 'User',
    fields: { id: SCALAR, displayName: SCALAR, email: SCALAR },
  },
  UserLookupNode: {
    graphqlName: 'User',
    fields: { id: SCALAR, email: SCALAR, name: SCALAR },
  },
  LeadRef: {
    graphqlName: 'User',
    fields: { id: SCALAR },
  },
  UserConnection: {
    graphqlName: 'UserConnection',
    fields: { nodes: list('UserNode'), pageInfo: obj('PageInfo') },
  },
  UserLookupConnection: {
    graphqlName: 'UserConnection',
    fields: { nodes: list('UserLookupNode') },
  },
  ProjectStatus: {
    graphqlName: 'ProjectStatus',
    fields: { type: SCALAR },
  },
  ProjectRef: {
    graphqlName: 'Project',
    fields: { id: SCALAR, name: SCALAR },
  },
  ProjectNode: {
    graphqlName: 'Project',
    fields: {
      id: SCALAR,
      name: SCALAR,
      description: SCALAR,
      status: obj('ProjectStatus'),
      url: SCALAR,
      updatedAt: SCALAR,
      lead: obj('LeadRef'),
    },
  },
  ProjectConnection: {
    graphqlName: 'ProjectConnection',
    fields: { nodes: list('ProjectNode'), pageInfo: obj('PageInfo') },
  },
  CycleRef: {
    graphqlName: 'Cycle',
    fields: { id: SCALAR, name: SCALAR, number: SCALAR },
  },
  CycleNode: {
    graphqlName: 'Cycle',
    fields: {
      id: SCALAR,
      name: SCALAR,
      number: SCALAR,
      startsAt: SCALAR,
      endsAt: SCALAR,
      updatedAt: SCALAR,
      url: SCALAR,
    },
  },
  CycleConnection: {
    graphqlName: 'CycleConnection',
    fields: { nodes: list('CycleNode'), pageInfo: obj('PageInfo') },
  },
  LabelRef: {
    graphqlName: 'IssueLabel',
    fields: { id: SCALAR, name: SCALAR },
  },
  LabelNode: {
    graphqlName: 'IssueLabel',
    fields: { id: SCALAR, name: SCALAR, color: SCALAR },
  },
  LabelList: {
    graphqlName: 'IssueLabelConnection',
    fields: { nodes: list('LabelRef') },
  },
  LabelConnection: {
    graphqlName: 'IssueLabelConnection',
    fields: { nodes: list('LabelNode'), pageInfo: obj('PageInfo') },
  },
  DocumentNode: {
    graphqlName: 'Document',
    fields: {
      id: SCALAR,
      title: SCALAR,
      content: SCALAR,
      url: SCALAR,
      createdAt: SCALAR,
      updatedAt: SCALAR,
      project: obj('ProjectRef'),
      creator: obj('PersonRef'),
    },
  },
  DocumentConnection: {
    graphqlName: 'DocumentConnection',
    fields: { nodes: list('DocumentNode'), pageInfo: obj('PageInfo') },
  },
  IssueSummary: {
    graphqlName: 'Issue',
    fields: { id: SCALAR, identifier: SCALAR },
  },
  RelationIssue: {
    graphqlName: 'Issue',
    fields: { id: SCALAR, identifier: SCALAR, title: SCALAR },
  },
  SearchIssue: {
    graphqlName: 'Issue',
    fields: {
      id: SCALAR,
      identifier: SCALAR,
      title: SCALAR,
      state: obj('StateRef'),
      assignee: obj('SearchAssignee'),
      url: SCALAR,
    },
  },
  IssueNode: {
    graphqlName: 'Issue',
    fields: {
      id: SCALAR,
      identifier: SCALAR,
      title: SCALAR,
      description: SCALAR,
      priority: SCALAR,
      dueDate: SCALAR,
      parent: obj('IssueSummary'),
      url: SCALAR,
      createdAt: SCALAR,
      updatedAt: SCALAR,
      team: obj('TeamRef'),
      state: obj('StateRef'),
      project: obj('ProjectRef'),
      cycle: obj('CycleRef'),
      assignee: obj('PersonRef'),
      creator: obj('PersonRef'),
      labels: obj('LabelList'),
    },
  },
  IssueConnection: {
    graphqlName: 'IssueConnection',
    fields: { nodes: list('IssueNode'), pageInfo: obj('PageInfo') },
  },
  IssueLookupConnection: {
    graphqlName: 'IssueConnection',
    fields: { nodes: list('IssueSummary') },
  },
  IssueSearchConnection: {
    graphqlName: 'IssueSearchResult',
    fields: { nodes: list('SearchIssue') },
  },
  IssueCommentsRoot: {
    graphqlName: 'Issue',
    fields: { comments: obj('CommentConnection') },
  },
  IssueHistoryRoot: {
    graphqlName: 'Issue',
    fields: { id: SCALAR, history: obj('IssueHistoryConnection') },
  },
  IssueRelationsRoot: {
    graphqlName: 'Issue',
    fields: {
      id: SCALAR,
      identifier: SCALAR,
      title: SCALAR,
      relations: obj('IssueRelationConnection'),
      inverseRelations: obj('IssueRelationConnection'),
    },
  },
  IssueOutgoingRelationsRoot: {
    graphqlName: 'Issue',
    fields: { relations: obj('IssueRelationConnection') },
  },
  IssueIncomingRelationsRoot: {
    graphqlName: 'Issue',
    fields: { inverseRelations: obj('IssueRelationConnection') },
  },
  CommentParentRef: {
    graphqlName: 'Comment',
    fields: { id: SCALAR },
  },
  CommentNode: {
    graphqlName: 'Comment',
    fields: {
      id: SCALAR,
      body: SCALAR,
      url: SCALAR,
      createdAt: SCALAR,
      updatedAt: SCALAR,
      user: obj('UserRef'),
      parent: obj('CommentParentRef'),
    },
  },
  CommentById: {
    graphqlName: 'Comment',
    fields: {
      id: SCALAR,
      body: SCALAR,
      url: SCALAR,
      createdAt: SCALAR,
      updatedAt: SCALAR,
      user: obj('UserRef'),
      parent: obj('CommentParentRef'),
      issue: obj('IssueSummary'),
    },
  },
  CommentSummary: {
    graphqlName: 'Comment',
    fields: { id: SCALAR, issue: obj('IssueSummary') },
  },
  CommentConnection: {
    graphqlName: 'CommentConnection',
    fields: { nodes: list('CommentNode'), pageInfo: obj('PageInfo') },
  },
  IssueHistoryNode: {
    graphqlName: 'IssueHistory',
    fields: {
      id: SCALAR,
      createdAt: SCALAR,
      fromState: obj('StateRef'),
      toState: obj('StateRef'),
      actor: obj('UserRef'),
    },
  },
  IssueHistoryConnection: {
    graphqlName: 'IssueHistoryConnection',
    fields: { nodes: list('IssueHistoryNode'), pageInfo: obj('PageInfo') },
  },
  IssueRelationNode: {
    graphqlName: 'IssueRelation',
    fields: {
      id: SCALAR,
      type: SCALAR,
      issue: obj('RelationIssue'),
      relatedIssue: obj('RelationIssue'),
    },
  },
  IssueRelationConnection: {
    graphqlName: 'IssueRelationConnection',
    fields: { nodes: list('IssueRelationNode'), pageInfo: obj('PageInfo') },
  },
  IssuePayload: {
    graphqlName: 'IssuePayload',
    fields: { success: SCALAR, issue: obj('IssueSummary') },
  },
  CommentPayload: {
    graphqlName: 'CommentPayload',
    fields: { success: SCALAR, comment: obj('CommentSummary') },
  },
  IssueRelationPayload: {
    graphqlName: 'IssueRelationPayload',
    fields: { success: SCALAR, issueRelation: obj('IssueRelationNode') },
  },
  DeletePayload: {
    graphqlName: 'DeletePayload',
    fields: { success: SCALAR },
  },
}

const KNOWN_GRAPHQL_TYPES: ReadonlySet<string> = new Set([
  'Query',
  'Mutation',
  ...Object.values(SHAPES).map((shape) => shape.graphqlName),
])

export type CompiledField =
  | { readonly kind: 'typename'; readonly responseKey: string; readonly value: string }
  | { readonly kind: 'scalar'; readonly responseKey: string; readonly fieldName: string }
  | {
      readonly kind: 'object'
      readonly responseKey: string
      readonly fieldName: string
      readonly children: readonly CompiledField[]
    }
  | {
      readonly kind: 'list'
      readonly responseKey: string
      readonly fieldName: string
      readonly children: readonly CompiledField[]
    }

export interface ParsedOperation {
  readonly name: string
  readonly kind: 'query' | 'mutation'
  readonly operation: OperationDefinitionNode
  readonly fragments: ReadonlyMap<string, FragmentDefinitionNode>
}

export type Result<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly message: string }

function ok<T>(value: T): Result<T> {
  return { ok: true, value }
}

function fail(message: string): Result<never> {
  return { ok: false, message }
}

function isPlainObject(value: unknown): value is Record<string, JsonValue> {
  return (
    typeof value === 'object' && value !== null && !Array.isArray(value) && !Buffer.isBuffer(value)
  )
}

export function parseOperation(
  query: string,
  operationName: JsonValue | undefined,
): Result<ParsedOperation> {
  if (operationName !== undefined && operationName !== null && typeof operationName !== 'string') {
    return fail('operationName must be a string')
  }
  const wantedName = typeof operationName === 'string' ? operationName : null
  let document: DocumentNode
  try {
    document = parse(query, { noLocation: true })
  } catch (err: unknown) {
    return fail(err instanceof GraphQLError ? err.message : String(err))
  }
  const operations: OperationDefinitionNode[] = []
  const fragments = new Map<string, FragmentDefinitionNode>()
  for (const def of document.definitions) {
    if (def.kind === Kind.OPERATION_DEFINITION) {
      operations.push(def)
    } else if (def.kind === Kind.FRAGMENT_DEFINITION) {
      if (fragments.has(def.name.value)) {
        return fail(`There can be only one fragment named "${def.name.value}".`)
      }
      fragments.set(def.name.value, def)
    }
  }
  if (operations.length === 0) return fail('Must provide an operation.')
  let selected: OperationDefinitionNode
  if (wantedName === null) {
    if (operations.length > 1) {
      return fail('Must provide operation name if query contains multiple operations.')
    }
    selected = operations[0]!
  } else {
    const matches = operations.filter((op) => op.name?.value === wantedName)
    if (matches.length === 0) return fail(`Unknown operation named "${wantedName}".`)
    if (matches.length > 1) return fail(`There can be only one operation named "${wantedName}".`)
    selected = matches[0]!
  }
  if (selected.operation === 'subscription') {
    return fail('Subscription operations are not supported.')
  }
  const name = selected.name?.value
  if (name === undefined) return fail('could not parse operation')
  return ok({ name, kind: selected.operation, operation: selected, fragments })
}

// Merge GraphQL §6.1.2 variable defaults with request variables. Non-object
// variables (for example `[1]`) pass through unchanged to the handler so pyval
// edge behavior stays intact, while directives see an empty map.
export function resolveVariables(
  operation: OperationDefinitionNode,
  rawVariables: JsonValue | undefined,
): { effectiveVars: JsonValue | undefined; directiveVars: Readonly<Record<string, JsonValue>> } {
  const defaults: Record<string, JsonValue> = {}
  let hasDefaults = false
  for (const def of operation.variableDefinitions ?? []) {
    if (def.defaultValue === undefined) continue
    defaults[def.variable.name.value] = valueFromASTUntyped(def.defaultValue) as JsonValue
    hasDefaults = true
  }
  if (isPlainObject(rawVariables)) {
    if (!hasDefaults) return { effectiveVars: rawVariables, directiveVars: rawVariables }
    const merged: Record<string, JsonValue> = { ...rawVariables }
    for (const [key, value] of Object.entries(defaults)) {
      if (!Object.hasOwn(merged, key) || merged[key] === undefined) merged[key] = value
    }
    return { effectiveVars: merged, directiveVars: merged }
  }
  if (rawVariables === undefined || rawVariables === null) {
    if (!hasDefaults) return { effectiveVars: rawVariables, directiveVars: {} }
    return { effectiveVars: defaults, directiveVars: defaults }
  }
  return { effectiveVars: rawVariables, directiveVars: {} }
}

function evalDirectives(
  directives: readonly DirectiveNode[] | undefined,
  variables: Readonly<Record<string, JsonValue>>,
): Result<boolean> {
  if (directives === undefined || directives.length === 0) return ok(true)
  let include = true
  for (const dir of directives) {
    const name = dir.name.value
    if (name !== 'include' && name !== 'skip') {
      return fail(`Unknown directive "@${name}".`)
    }
    const args = dir.arguments ?? []
    const ifArg = args.find((a) => a.name.value === 'if')
    if (ifArg === undefined || args.length !== 1) {
      return fail(`Directive "@${name}" requires a single boolean "if" argument.`)
    }
    let flag: unknown
    if (ifArg.value.kind === Kind.BOOLEAN) {
      flag = ifArg.value.value
    } else if (ifArg.value.kind === Kind.VARIABLE) {
      flag = variables[ifArg.value.name.value]
    } else {
      return fail(`Directive "@${name}" argument "if" must be a boolean.`)
    }
    if (typeof flag !== 'boolean') {
      return fail(`Directive "@${name}" argument "if" must be a boolean.`)
    }
    if (name === 'include' && !flag) include = false
    if (name === 'skip' && flag) include = false
  }
  return ok(include)
}

interface GroupedField {
  readonly fieldName: string
  readonly nodes: FieldNode[]
  active: boolean
}

function collectSelections(
  selections: readonly SelectionNode[],
  shape: ShapeDef,
  fragments: ReadonlyMap<string, FragmentDefinitionNode>,
  variables: Readonly<Record<string, JsonValue>>,
  visitedFragments: Set<string>,
  groups: Map<string, GroupedField>,
  parentActive: boolean,
): Result<void> {
  for (const sel of selections) {
    if (sel.kind === Kind.FIELD) {
      const dir = evalDirectives(sel.directives, variables)
      if (!dir.ok) return dir
      const isActive = parentActive && dir.value
      const responseKey = sel.alias?.value ?? sel.name.value
      const fieldName = sel.name.value
      const existing = groups.get(responseKey)
      if (existing === undefined) {
        groups.set(responseKey, { fieldName, nodes: [sel], active: isActive })
      } else {
        if (existing.fieldName !== fieldName) {
          return fail(
            `Fields "${responseKey}" conflict because "${existing.fieldName}" and "${fieldName}" are different fields.`,
          )
        }
        existing.nodes.push(sel)
        if (isActive) existing.active = true
      }
      continue
    }
    if (sel.kind === Kind.INLINE_FRAGMENT) {
      const typeName = sel.typeCondition?.name.value
      if (typeName !== undefined && !KNOWN_GRAPHQL_TYPES.has(typeName)) {
        return fail(`Unknown type "${typeName}".`)
      }
      const dir = evalDirectives(sel.directives, variables)
      if (!dir.ok) return dir
      if (typeName !== undefined && typeName !== shape.graphqlName) continue
      const inner = collectSelections(
        sel.selectionSet.selections,
        shape,
        fragments,
        variables,
        visitedFragments,
        groups,
        parentActive && dir.value,
      )
      if (!inner.ok) return inner
      continue
    }
    const fragName = sel.name.value
    const fragment = fragments.get(fragName)
    if (fragment === undefined) return fail(`Unknown fragment "${fragName}".`)
    const fragType = fragment.typeCondition.name.value
    if (!KNOWN_GRAPHQL_TYPES.has(fragType)) return fail(`Unknown type "${fragType}".`)
    if (visitedFragments.has(fragName)) {
      return fail(`Cannot spread fragment "${fragName}" within itself.`)
    }
    const dir = evalDirectives(sel.directives, variables)
    if (!dir.ok) return dir
    if (fragType !== shape.graphqlName) continue
    visitedFragments.add(fragName)
    const inner = collectSelections(
      fragment.selectionSet.selections,
      shape,
      fragments,
      variables,
      visitedFragments,
      groups,
      parentActive && dir.value,
    )
    visitedFragments.delete(fragName)
    if (!inner.ok) return inner
  }
  return ok(undefined)
}

function compileSelections(
  selections: readonly SelectionNode[],
  shape: ShapeDef,
  fragments: ReadonlyMap<string, FragmentDefinitionNode>,
  variables: Readonly<Record<string, JsonValue>>,
  depth: number,
): Result<CompiledField[]> {
  if (depth > MAX_DEPTH) {
    return fail(`Selection depth exceeds maximum of ${String(MAX_DEPTH)}.`)
  }
  const groups = new Map<string, GroupedField>()
  const collected = collectSelections(
    selections,
    shape,
    fragments,
    variables,
    new Set<string>(),
    groups,
    true,
  )
  if (!collected.ok) return collected
  const compiled: CompiledField[] = []
  for (const [responseKey, group] of groups) {
    const { fieldName, nodes, active } = group
    if (fieldName === '__typename') {
      if (nodes.some((n) => n.selectionSet !== undefined)) {
        return fail('Field "__typename" must not have a selection since type is scalar.')
      }
      if (active) compiled.push({ kind: 'typename', responseKey, value: shape.graphqlName })
      continue
    }
    const spec = Object.hasOwn(shape.fields, fieldName) ? shape.fields[fieldName] : undefined
    if (spec === undefined) {
      return fail(`Cannot query field "${fieldName}" on type "${shape.graphqlName}".`)
    }
    if (spec.kind === 'scalar') {
      if (nodes.some((n) => n.selectionSet !== undefined)) {
        return fail(`Field "${fieldName}" must not have a selection since type is scalar.`)
      }
      if (active) compiled.push({ kind: 'scalar', responseKey, fieldName })
      continue
    }
    const childShape = SHAPES[spec.type]
    if (nodes.some((n) => n.selectionSet === undefined)) {
      return fail(
        `Field "${fieldName}" of type "${childShape.graphqlName}" must have a selection of subfields.`,
      )
    }
    const mergedSelections = nodes.flatMap((n) => n.selectionSet?.selections ?? [])
    const children = compileSelections(
      mergedSelections,
      childShape,
      fragments,
      variables,
      depth + 1,
    )
    if (!children.ok) return children
    if (active) {
      compiled.push({ kind: spec.kind, responseKey, fieldName, children: children.value })
    }
  }
  return ok(compiled)
}

export interface CompiledOperation {
  readonly plan: readonly CompiledField[]
  readonly hasRootCall: boolean
}

export function compileOperation(
  parsed: ParsedOperation,
  rootField: string,
  rootShape: ShapeName,
  variables: Readonly<Record<string, JsonValue>>,
): Result<CompiledOperation> {
  const rootDef: ShapeDef = {
    graphqlName: parsed.kind === 'query' ? 'Query' : 'Mutation',
    fields: { [rootField]: obj(rootShape) },
  }
  const compiled = compileSelections(
    parsed.operation.selectionSet.selections,
    rootDef,
    parsed.fragments,
    variables,
    0,
  )
  if (!compiled.ok) return compiled
  const activeRootCalls = compiled.value.filter((f) => f.kind !== 'typename')
  if (activeRootCalls.length > 1) {
    return fail(`Operation "${parsed.name}" supports only one root "${rootField}" selection.`)
  }
  return ok({ plan: compiled.value, hasRootCall: activeRootCalls.length === 1 })
}

export function projectObject(
  source: Record<string, JsonValue>,
  plan: readonly CompiledField[],
): Record<string, JsonValue> {
  const out: Record<string, JsonValue> = {}
  for (const field of plan) {
    if (field.kind === 'typename') {
      out[field.responseKey] = field.value
      continue
    }
    const raw = Object.hasOwn(source, field.fieldName) ? source[field.fieldName] : null
    if (field.kind === 'scalar') {
      out[field.responseKey] = raw ?? null
      continue
    }
    if (raw === null || raw === undefined) {
      out[field.responseKey] = null
      continue
    }
    if (field.kind === 'object') {
      out[field.responseKey] = isPlainObject(raw) ? projectObject(raw, field.children) : null
      continue
    }
    out[field.responseKey] = Array.isArray(raw)
      ? raw.map((item) => (isPlainObject(item) ? projectObject(item, field.children) : item))
      : null
  }
  return out
}

export function projectReply(reply: Reply, plan: readonly CompiledField[]): Reply {
  if (reply.status !== 200 || !isPlainObject(reply.body) || !isPlainObject(reply.body.data)) {
    return reply
  }
  return { ...reply, body: { ...reply.body, data: projectObject(reply.body.data, plan) } }
}
