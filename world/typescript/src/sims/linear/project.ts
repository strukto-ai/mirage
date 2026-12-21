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
  ArgumentNode,
  DirectiveNode,
  DocumentNode,
  FieldNode,
  FragmentDefinitionNode,
  OperationDefinitionNode,
  SelectionNode,
  TypeNode,
  ValueNode,
  VariableDefinitionNode,
} from 'graphql'
import type { JsonValue } from '../../engine/types.ts'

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

const NODE_SHAPE: ShapeDef = {
  graphqlName: 'Node',
  fields: { id: SCALAR },
}

const NODE_IMPLEMENTORS: ReadonlySet<string> = new Set([
  'Team',
  'WorkflowState',
  'User',
  'Project',
  'Cycle',
  'IssueLabel',
  'Document',
  'Issue',
  'Comment',
  'IssueHistory',
  'IssueRelation',
  'IssueSearchResult',
])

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
    graphqlName: 'IssueSearchResult',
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
    graphqlName: 'IssueSearchPayload',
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
  'Node',
  ...Object.values(SHAPES).map((shape) => shape.graphqlName),
])

// Union of fields across all shapes that share a GraphQL type name, used to
// validate standalone fragment definitions independently of any root op.
const UNION_SHAPES: ReadonlyMap<string, ShapeDef> = (() => {
  const map = new Map<string, Record<string, FieldSpec>>()
  const register = (name: string, fields: Readonly<Record<string, FieldSpec>>): void => {
    const existing = map.get(name) ?? (Object.create(null) as Record<string, FieldSpec>)
    for (const [k, v] of Object.entries(fields)) {
      if (!Object.hasOwn(existing, k)) existing[k] = v
    }
    map.set(name, existing)
  }
  register('Node', NODE_SHAPE.fields)
  register('Query', {
    teams: obj('TeamConnection'),
    team: obj('TeamNode'),
    documents: obj('DocumentConnection'),
    issue: obj('IssueNode'),
    comment: obj('CommentById'),
    issues: obj('IssueLookupConnection'),
    users: obj('UserLookupConnection'),
    viewer: obj('UserNode'),
    searchIssues: obj('IssueSearchConnection'),
  })
  register('Mutation', {
    issueCreate: obj('IssuePayload'),
    issueUpdate: obj('IssuePayload'),
    commentCreate: obj('CommentPayload'),
    commentUpdate: obj('CommentPayload'),
    issueRelationCreate: obj('IssueRelationPayload'),
    issueRelationDelete: obj('DeletePayload'),
  })
  for (const shape of Object.values(SHAPES)) {
    register(shape.graphqlName, shape.fields)
  }
  const out = new Map<string, ShapeDef>()
  for (const [graphqlName, fields] of map) out.set(graphqlName, { graphqlName, fields })
  return out
})()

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

export type RootPlanEntry =
  | { readonly kind: 'typename'; readonly responseKey: string; readonly value: string }
  | {
      readonly kind: 'call'
      readonly responseKey: string
      readonly opKey: string
      readonly rootField: string
      readonly vars: JsonValue | undefined
      readonly children: readonly CompiledField[]
    }

export interface ParsedOperation {
  readonly name: string | null
  readonly kind: 'query' | 'mutation'
  readonly operation: OperationDefinitionNode
  readonly fragments: ReadonlyMap<string, FragmentDefinitionNode>
  readonly varDefs: ReadonlyMap<string, VariableDefinitionNode>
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

function nullRecord<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>
}

function isPlainObject(value: unknown): value is Record<string, JsonValue> {
  return (
    typeof value === 'object' && value !== null && !Array.isArray(value) && !Buffer.isBuffer(value)
  )
}

function typesOverlap(parentType: string, conditionType: string): boolean {
  if (parentType === conditionType) return true
  if (conditionType === 'Node' && NODE_IMPLEMENTORS.has(parentType)) return true
  if (parentType === 'Node' && NODE_IMPLEMENTORS.has(conditionType)) return true
  return false
}

function formatType(typeNode: TypeNode): string {
  if (typeNode.kind === Kind.NON_NULL_TYPE) return `${formatType(typeNode.type)}!`
  if (typeNode.kind === Kind.LIST_TYPE) return `[${formatType(typeNode.type)}]`
  return typeNode.name.value
}

function isBooleanType(typeNode: TypeNode): boolean {
  const inner = typeNode.kind === Kind.NON_NULL_TYPE ? typeNode.type : typeNode
  return inner.kind === Kind.NAMED_TYPE && inner.name.value === 'Boolean'
}

function astValueKey(value: ValueNode): string {
  switch (value.kind) {
    case Kind.VARIABLE:
      return `$${value.name.value}`
    case Kind.INT:
      return `I:${value.value}`
    case Kind.FLOAT:
      return `F:${value.value}`
    case Kind.STRING:
      return `S:${JSON.stringify(value.value)}`
    case Kind.BOOLEAN:
      return `B:${String(value.value)}`
    case Kind.NULL:
      return 'N'
    case Kind.ENUM:
      return `E:${value.value}`
    case Kind.LIST:
      return `[${value.values.map(astValueKey).join(',')}]`
    case Kind.OBJECT: {
      const sorted = [...value.fields].sort((a, b) => a.name.value.localeCompare(b.name.value))
      return `{${sorted.map((f) => `${JSON.stringify(f.name.value)}:${astValueKey(f.value)}`).join(',')}}`
    }
  }
}

function argumentsKey(args: readonly ArgumentNode[] | undefined): string {
  if (args === undefined || args.length === 0) return ''
  const sorted = [...args].sort((a, b) => a.name.value.localeCompare(b.name.value))
  return sorted.map((a) => `${a.name.value}=${astValueKey(a.value)}`).join('&')
}

function validateValueVariables(
  value: ValueNode,
  varDefs: ReadonlyMap<string, VariableDefinitionNode>,
): Result<void> {
  if (value.kind === Kind.VARIABLE) {
    if (!varDefs.has(value.name.value)) {
      return fail(`Variable "$${value.name.value}" is not defined.`)
    }
    return ok(undefined)
  }
  if (value.kind === Kind.LIST) {
    for (const item of value.values) {
      const res = validateValueVariables(item, varDefs)
      if (!res.ok) return res
    }
    return ok(undefined)
  }
  if (value.kind === Kind.OBJECT) {
    for (const field of value.fields) {
      const res = validateValueVariables(field.value, varDefs)
      if (!res.ok) return res
    }
    return ok(undefined)
  }
  return ok(undefined)
}

function validateNonSelectionDirectives(
  directives: readonly DirectiveNode[] | undefined,
  location: string,
): Result<void> {
  if (directives === undefined || directives.length === 0) return ok(undefined)
  const dir = directives[0]!
  const name = dir.name.value
  if (name === 'include' || name === 'skip') {
    return fail(`Directive "@${name}" may not be used on ${location}.`)
  }
  return fail(`Unknown directive "@${name}".`)
}

function validateSelectionDirectives(
  directives: readonly DirectiveNode[] | undefined,
  varDefs: ReadonlyMap<string, VariableDefinitionNode> | null,
): Result<void> {
  if (directives === undefined || directives.length === 0) return ok(undefined)
  const seen = new Set<string>()
  for (const dir of directives) {
    const name = dir.name.value
    if (name !== 'include' && name !== 'skip') {
      return fail(`Unknown directive "@${name}".`)
    }
    if (seen.has(name)) {
      return fail(`The directive "@${name}" can only be used once at this location.`)
    }
    seen.add(name)
    const args = dir.arguments ?? []
    const ifArg = args.find((a) => a.name.value === 'if')
    if (ifArg === undefined || args.length !== 1) {
      return fail(`Directive "@${name}" requires a single boolean "if" argument.`)
    }
    if (ifArg.value.kind === Kind.BOOLEAN) continue
    if (ifArg.value.kind === Kind.VARIABLE) {
      if (varDefs !== null) {
        const def = varDefs.get(ifArg.value.name.value)
        if (def === undefined) {
          return fail(`Variable "$${ifArg.value.name.value}" is not defined.`)
        }
        if (!isBooleanType(def.type)) {
          return fail(
            `Variable "$${ifArg.value.name.value}" of type "${formatType(def.type)}" used in position expecting type "Boolean!".`,
          )
        }
      }
      continue
    }
    return fail(`Directive "@${name}" argument "if" must be a boolean.`)
  }
  return ok(undefined)
}

function evalDirectives(
  directives: readonly DirectiveNode[] | undefined,
  variables: Readonly<Record<string, JsonValue>>,
): Result<boolean> {
  if (directives === undefined || directives.length === 0) return ok(true)
  let include = true
  for (const dir of directives) {
    const name = dir.name.value
    const ifArg = dir.arguments?.find((a) => a.name.value === 'if')
    if (ifArg === undefined) return fail(`Directive "@${name}" requires a boolean "if" argument.`)
    let flag: unknown
    if (ifArg.value.kind === Kind.BOOLEAN) {
      flag = ifArg.value.value
    } else if (ifArg.value.kind === Kind.VARIABLE) {
      flag = Object.hasOwn(variables, ifArg.value.name.value)
        ? variables[ifArg.value.name.value]
        : undefined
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

function validateFragmentCycles(
  fragments: ReadonlyMap<string, FragmentDefinitionNode>,
): Result<void> {
  const state = new Map<string, 'visiting' | 'done'>()
  const visitSelections = (selections: readonly SelectionNode[], stack: string[]): Result<void> => {
    for (const sel of selections) {
      if (sel.kind === Kind.FIELD) {
        if (sel.selectionSet !== undefined) {
          const inner = visitSelections(sel.selectionSet.selections, stack)
          if (!inner.ok) return inner
        }
        continue
      }
      if (sel.kind === Kind.INLINE_FRAGMENT) {
        const inner = visitSelections(sel.selectionSet.selections, stack)
        if (!inner.ok) return inner
        continue
      }
      const target = sel.name.value
      const frag = fragments.get(target)
      if (frag === undefined) return fail(`Unknown fragment "${target}".`)
      if (state.get(target) === 'visiting') {
        return fail(`Cannot spread fragment "${target}" within itself.`)
      }
      if (state.get(target) === 'done') continue
      state.set(target, 'visiting')
      stack.push(target)
      const inner = visitSelections(frag.selectionSet.selections, stack)
      stack.pop()
      state.set(target, 'done')
      if (!inner.ok) return inner
    }
    return ok(undefined)
  }
  for (const [name, frag] of fragments) {
    if (state.get(name) === 'done') continue
    state.set(name, 'visiting')
    const res = visitSelections(frag.selectionSet.selections, [name])
    state.set(name, 'done')
    if (!res.ok) return res
  }
  return ok(undefined)
}

function validateFragmentDefinitions(
  fragments: ReadonlyMap<string, FragmentDefinitionNode>,
): Result<void> {
  for (const frag of fragments.values()) {
    const dirCheck = validateNonSelectionDirectives(frag.directives, 'FRAGMENT_DEFINITION')
    if (!dirCheck.ok) return dirCheck
    const typeName = frag.typeCondition.name.value
    if (!KNOWN_GRAPHQL_TYPES.has(typeName)) {
      return fail(`Unknown type "${typeName}".`)
    }
  }
  const cycleCheck = validateFragmentCycles(fragments)
  if (!cycleCheck.ok) return cycleCheck
  for (const frag of fragments.values()) {
    const shape = UNION_SHAPES.get(frag.typeCondition.name.value)
    if (shape === undefined) return fail(`Unknown type "${frag.typeCondition.name.value}".`)
    const bodyCheck = validateSelections(frag.selectionSet.selections, shape, fragments, null, 0)
    if (!bodyCheck.ok) return bodyCheck
  }
  return ok(undefined)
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
  const seenOpNames = new Set<string>()
  const fragments = new Map<string, FragmentDefinitionNode>()
  for (const def of document.definitions) {
    if (def.kind === Kind.OPERATION_DEFINITION) {
      if (def.operation === 'subscription') {
        return fail('Subscription operations are not supported.')
      }
      const dirCheck = validateNonSelectionDirectives(
        def.directives,
        def.operation === 'query' ? 'QUERY' : 'MUTATION',
      )
      if (!dirCheck.ok) return dirCheck
      if (def.name !== undefined) {
        if (seenOpNames.has(def.name.value)) {
          return fail(`There can be only one operation named "${def.name.value}".`)
        }
        seenOpNames.add(def.name.value)
      }
      const seenVars = new Set<string>()
      for (const vdef of def.variableDefinitions ?? []) {
        const vdirCheck = validateNonSelectionDirectives(vdef.directives, 'VARIABLE_DEFINITION')
        if (!vdirCheck.ok) return vdirCheck
        const vname = vdef.variable.name.value
        if (seenVars.has(vname)) {
          return fail(`There can be only one variable named "$${vname}".`)
        }
        seenVars.add(vname)
      }
      operations.push(def)
      continue
    }
    if (def.kind === Kind.FRAGMENT_DEFINITION) {
      if (fragments.has(def.name.value)) {
        return fail(`There can be only one fragment named "${def.name.value}".`)
      }
      fragments.set(def.name.value, def)
      continue
    }
    return fail('Document must contain only executable definitions.')
  }
  if (operations.length === 0) return fail('Must provide an operation.')
  if (operations.length > 1 && operations.some((op) => op.name === undefined)) {
    return fail('This anonymous operation must be the only defined operation.')
  }
  const fragCheck = validateFragmentDefinitions(fragments)
  if (!fragCheck.ok) return fragCheck
  let selected: OperationDefinitionNode
  if (wantedName === null) {
    if (operations.length > 1) {
      return fail('Must provide operation name if query contains multiple operations.')
    }
    selected = operations[0]!
  } else {
    const match = operations.find((op) => op.name?.value === wantedName)
    if (match === undefined) return fail(`Unknown operation named "${wantedName}".`)
    selected = match
  }
  const varDefs = new Map<string, VariableDefinitionNode>()
  for (const vdef of selected.variableDefinitions ?? []) {
    varDefs.set(vdef.variable.name.value, vdef)
  }
  const kind = selected.operation as 'query' | 'mutation'
  return ok({ name: selected.name?.value ?? null, kind, operation: selected, fragments, varDefs })
}

export interface CoercedVariables {
  readonly coerced: Readonly<Record<string, JsonValue>>
  readonly legacyRawVars: JsonValue | undefined
  readonly isLegacyNonObject: boolean
}

function toNullRecordValue(value: unknown): JsonValue {
  if (Array.isArray(value)) return value.map(toNullRecordValue)
  if (isPlainObject(value)) {
    const copy = nullRecord<JsonValue>()
    for (const [k, v] of Object.entries(value)) copy[k] = toNullRecordValue(v)
    return copy
  }
  return value as JsonValue
}

// Coerce GraphQL §6.1.2 variables against operation variableDefinitions.
// Legacy non-object `variables` (for example `[1]`) pass through unchanged so
// pyval edge behavior stays intact, while object/null/undefined variables
// enforce defaults and non-null variable requirements.
export function coerceVariables(
  varDefs: ReadonlyMap<string, VariableDefinitionNode>,
  rawVariables: JsonValue | undefined,
): Result<CoercedVariables> {
  if (rawVariables !== undefined && rawVariables !== null && !isPlainObject(rawVariables)) {
    return ok({
      coerced: nullRecord<JsonValue>(),
      legacyRawVars: rawVariables,
      isLegacyNonObject: true,
    })
  }
  const coerced = nullRecord<JsonValue>()
  const provided = isPlainObject(rawVariables) ? rawVariables : null
  for (const [varName, def] of varDefs) {
    const hasProvided =
      provided !== null && Object.hasOwn(provided, varName) && provided[varName] !== undefined
    if (!hasProvided) {
      if (def.defaultValue !== undefined) {
        coerced[varName] = toNullRecordValue(valueFromASTUntyped(def.defaultValue))
      } else if (def.type.kind === Kind.NON_NULL_TYPE) {
        return fail(
          `Variable "$${varName}" of required type "${formatType(def.type)}" was not provided.`,
        )
      }
      continue
    }
    const val = provided[varName]!
    if (val === null && def.type.kind === Kind.NON_NULL_TYPE) {
      return fail(
        `Variable "$${varName}" of non-null type "${formatType(def.type)}" must not be null.`,
      )
    }
    coerced[varName] = val
  }
  return ok({ coerced, legacyRawVars: undefined, isLegacyNonObject: false })
}

interface StaticGroup {
  readonly fieldName: string
  readonly argsKey: string
  readonly nodes: FieldNode[]
  readonly effectiveShape: ShapeDef
}

function collectStaticGroups(
  selections: readonly SelectionNode[],
  shape: ShapeDef,
  fragments: ReadonlyMap<string, FragmentDefinitionNode>,
  varDefs: ReadonlyMap<string, VariableDefinitionNode> | null,
  visitedFragments: Set<string>,
  groups: Map<string, StaticGroup>,
): Result<void> {
  for (const sel of selections) {
    if (sel.kind === Kind.FIELD) {
      const dirCheck = validateSelectionDirectives(sel.directives, varDefs)
      if (!dirCheck.ok) return dirCheck
      if (varDefs !== null) {
        for (const arg of sel.arguments ?? []) {
          const argCheck = validateValueVariables(arg.value, varDefs)
          if (!argCheck.ok) return argCheck
        }
      }
      const responseKey = sel.alias?.value ?? sel.name.value
      const fieldName = sel.name.value
      const key = argumentsKey(sel.arguments)
      const existing = groups.get(responseKey)
      if (existing === undefined) {
        groups.set(responseKey, { fieldName, argsKey: key, nodes: [sel], effectiveShape: shape })
      } else {
        if (existing.fieldName !== fieldName) {
          return fail(
            `Fields "${responseKey}" conflict because "${existing.fieldName}" and "${fieldName}" are different fields.`,
          )
        }
        if (existing.argsKey !== key) {
          return fail(`Fields "${responseKey}" conflict because they have differing arguments.`)
        }
        existing.nodes.push(sel)
      }
      continue
    }
    if (sel.kind === Kind.INLINE_FRAGMENT) {
      const dirCheck = validateSelectionDirectives(sel.directives, varDefs)
      if (!dirCheck.ok) return dirCheck
      const typeName = sel.typeCondition?.name.value
      let innerShape = shape
      if (typeName !== undefined) {
        if (!KNOWN_GRAPHQL_TYPES.has(typeName)) return fail(`Unknown type "${typeName}".`)
        if (!typesOverlap(shape.graphqlName, typeName)) {
          return fail(
            `Fragment cannot be spread here as objects of type "${shape.graphqlName}" can never be of type "${typeName}".`,
          )
        }
        if (typeName === 'Node') innerShape = NODE_SHAPE
      }
      const inner = collectStaticGroups(
        sel.selectionSet.selections,
        innerShape,
        fragments,
        varDefs,
        visitedFragments,
        groups,
      )
      if (!inner.ok) return inner
      continue
    }
    const dirCheck = validateSelectionDirectives(sel.directives, varDefs)
    if (!dirCheck.ok) return dirCheck
    const fragName = sel.name.value
    const fragment = fragments.get(fragName)
    if (fragment === undefined) return fail(`Unknown fragment "${fragName}".`)
    const fragType = fragment.typeCondition.name.value
    if (!KNOWN_GRAPHQL_TYPES.has(fragType)) return fail(`Unknown type "${fragType}".`)
    if (!typesOverlap(shape.graphqlName, fragType)) {
      return fail(
        `Fragment "${fragName}" cannot be spread here as objects of type "${shape.graphqlName}" can never be of type "${fragType}".`,
      )
    }
    if (visitedFragments.has(fragName)) continue
    visitedFragments.add(fragName)
    const innerShape = fragType === 'Node' ? NODE_SHAPE : shape
    const inner = collectStaticGroups(
      fragment.selectionSet.selections,
      innerShape,
      fragments,
      varDefs,
      visitedFragments,
      groups,
    )
    if (!inner.ok) return inner
  }
  return ok(undefined)
}

function validateSelections(
  selections: readonly SelectionNode[],
  shape: ShapeDef,
  fragments: ReadonlyMap<string, FragmentDefinitionNode>,
  varDefs: ReadonlyMap<string, VariableDefinitionNode> | null,
  depth: number,
): Result<void> {
  if (depth > MAX_DEPTH) {
    return fail(`Selection depth exceeds maximum of ${String(MAX_DEPTH)}.`)
  }
  const groups = new Map<string, StaticGroup>()
  const collected = collectStaticGroups(
    selections,
    shape,
    fragments,
    varDefs,
    new Set<string>(),
    groups,
  )
  if (!collected.ok) return collected
  for (const group of groups.values()) {
    const { fieldName, nodes, effectiveShape } = group
    if (fieldName === '__typename') {
      if (nodes.some((n) => n.selectionSet !== undefined)) {
        return fail('Field "__typename" must not have a selection since type is scalar.')
      }
      continue
    }
    const spec = Object.hasOwn(effectiveShape.fields, fieldName)
      ? effectiveShape.fields[fieldName]
      : undefined
    if (spec === undefined) {
      return fail(`Cannot query field "${fieldName}" on type "${effectiveShape.graphqlName}".`)
    }
    if (spec.kind === 'scalar') {
      if (nodes.some((n) => n.selectionSet !== undefined)) {
        return fail(`Field "${fieldName}" must not have a selection since type is scalar.`)
      }
      continue
    }
    const childShape = SHAPES[spec.type]
    if (nodes.some((n) => n.selectionSet === undefined)) {
      return fail(
        `Field "${fieldName}" of type "${childShape.graphqlName}" must have a selection of subfields.`,
      )
    }
    const mergedSelections = nodes.flatMap((n) => n.selectionSet?.selections ?? [])
    const inner = validateSelections(mergedSelections, childShape, fragments, varDefs, depth + 1)
    if (!inner.ok) return inner
  }
  return ok(undefined)
}

interface ActiveGroup {
  readonly fieldName: string
  readonly nodes: FieldNode[]
}

function collectActiveGroups(
  selections: readonly SelectionNode[],
  shape: ShapeDef,
  fragments: ReadonlyMap<string, FragmentDefinitionNode>,
  variables: Readonly<Record<string, JsonValue>>,
  visitedFragments: Set<string>,
  groups: Map<string, ActiveGroup>,
): Result<void> {
  for (const sel of selections) {
    const dir = evalDirectives(sel.directives, variables)
    if (!dir.ok) return dir
    if (!dir.value) continue
    if (sel.kind === Kind.FIELD) {
      const responseKey = sel.alias?.value ?? sel.name.value
      const fieldName = sel.name.value
      const existing = groups.get(responseKey)
      if (existing === undefined) {
        groups.set(responseKey, { fieldName, nodes: [sel] })
      } else {
        existing.nodes.push(sel)
      }
      continue
    }
    if (sel.kind === Kind.INLINE_FRAGMENT) {
      const typeName = sel.typeCondition?.name.value
      if (typeName !== undefined && !typesOverlap(shape.graphqlName, typeName)) continue
      const inner = collectActiveGroups(
        sel.selectionSet.selections,
        shape,
        fragments,
        variables,
        visitedFragments,
        groups,
      )
      if (!inner.ok) return inner
      continue
    }
    const fragName = sel.name.value
    if (visitedFragments.has(fragName)) continue
    visitedFragments.add(fragName)
    const fragment = fragments.get(fragName)
    if (fragment === undefined) return fail(`Unknown fragment "${fragName}".`)
    if (!typesOverlap(shape.graphqlName, fragment.typeCondition.name.value)) continue
    const inner = collectActiveGroups(
      fragment.selectionSet.selections,
      shape,
      fragments,
      variables,
      visitedFragments,
      groups,
    )
    if (!inner.ok) return inner
  }
  return ok(undefined)
}

function compileActiveSelections(
  selections: readonly SelectionNode[],
  shape: ShapeDef,
  fragments: ReadonlyMap<string, FragmentDefinitionNode>,
  variables: Readonly<Record<string, JsonValue>>,
  depth: number,
): Result<CompiledField[]> {
  if (depth > MAX_DEPTH) {
    return fail(`Selection depth exceeds maximum of ${String(MAX_DEPTH)}.`)
  }
  const groups = new Map<string, ActiveGroup>()
  const collected = collectActiveGroups(
    selections,
    shape,
    fragments,
    variables,
    new Set<string>(),
    groups,
  )
  if (!collected.ok) return collected
  const compiled: CompiledField[] = []
  for (const [responseKey, group] of groups) {
    const { fieldName, nodes } = group
    if (fieldName === '__typename') {
      compiled.push({ kind: 'typename', responseKey, value: shape.graphqlName })
      continue
    }
    const spec = Object.hasOwn(shape.fields, fieldName) ? shape.fields[fieldName] : undefined
    if (spec === undefined) {
      return fail(`Cannot query field "${fieldName}" on type "${shape.graphqlName}".`)
    }
    if (spec.kind === 'scalar') {
      compiled.push({ kind: 'scalar', responseKey, fieldName })
      continue
    }
    const childShape = SHAPES[spec.type]
    const mergedSelections = nodes.flatMap((n) => n.selectionSet?.selections ?? [])
    const children = compileActiveSelections(
      mergedSelections,
      childShape,
      fragments,
      variables,
      depth + 1,
    )
    if (!children.ok) return children
    compiled.push({ kind: spec.kind, responseKey, fieldName, children: children.value })
  }
  return ok(compiled)
}

function evalArguments(
  args: readonly ArgumentNode[] | undefined,
  variables: Readonly<Record<string, JsonValue>>,
): Record<string, JsonValue> {
  const out = nullRecord<JsonValue>()
  if (args === undefined) return out
  for (const arg of args) {
    const evaluated = valueFromASTUntyped(arg.value, variables)
    if (evaluated !== undefined) out[arg.name.value] = toNullRecordValue(evaluated)
  }
  return out
}

function nestedStringPath(
  objVal: JsonValue | undefined,
  path: readonly string[],
): JsonValue | undefined {
  let cur: JsonValue | undefined = objVal
  for (const key of path) {
    if (!isPlainObject(cur) || !Object.hasOwn(cur, key)) return undefined
    cur = cur[key]
  }
  return cur
}

function activeChildFields(
  nodes: readonly FieldNode[],
  shape: ShapeDef,
  fragments: ReadonlyMap<string, FragmentDefinitionNode>,
  variables: Readonly<Record<string, JsonValue>>,
): Result<Map<string, ActiveGroup>> {
  const groups = new Map<string, ActiveGroup>()
  const merged = nodes.flatMap((n) => n.selectionSet?.selections ?? [])
  const res = collectActiveGroups(merged, shape, fragments, variables, new Set<string>(), groups)
  if (!res.ok) return res
  return ok(groups)
}

function collectStaticFieldNames(
  nodes: readonly FieldNode[],
  shape: ShapeDef,
  fragments: ReadonlyMap<string, FragmentDefinitionNode>,
): Set<string> {
  const names = new Set<string>()
  const visited = new Set<string>()
  const walk = (selections: readonly SelectionNode[]): void => {
    for (const sel of selections) {
      if (sel.kind === Kind.FIELD) {
        if (sel.name.value !== '__typename') names.add(sel.name.value)
      } else if (sel.kind === Kind.INLINE_FRAGMENT) {
        const typeName = sel.typeCondition?.name.value
        if (typeName === undefined || typesOverlap(shape.graphqlName, typeName)) {
          walk(sel.selectionSet.selections)
        }
      } else if (!visited.has(sel.name.value)) {
        visited.add(sel.name.value)
        const frag = fragments.get(sel.name.value)
        if (frag !== undefined && typesOverlap(shape.graphqlName, frag.typeCondition.name.value)) {
          walk(frag.selectionSet.selections)
        }
      }
    }
  }
  for (const node of nodes) {
    if (node.selectionSet !== undefined) walk(node.selectionSet.selections)
  }
  return names
}

function bindRootArguments(
  rootField: string,
  opKey: string,
  rootNodes: readonly FieldNode[],
  rootShape: ShapeDef,
  fragments: ReadonlyMap<string, FragmentDefinitionNode>,
  coercedVars: CoercedVariables,
): Result<JsonValue | undefined> {
  if (coercedVars.isLegacyNonObject) return ok(coercedVars.legacyRawVars)
  const vars = coercedVars.coerced
  const rootArgs = evalArguments(rootNodes[0]?.arguments, vars)
  const bound = nullRecord<JsonValue>()

  if (rootField === 'teams') {
    if (Object.hasOwn(rootArgs, 'first')) bound.first = rootArgs.first!
    if (Object.hasOwn(rootArgs, 'after')) bound.after = rootArgs.after!
    return ok(bound)
  }
  if (rootField === 'team') {
    if (Object.hasOwn(rootArgs, 'id')) bound.teamId = rootArgs.id!
    const childGroups = activeChildFields(rootNodes, rootShape, fragments, vars)
    if (!childGroups.ok) return childGroups
    const seenConnArgs = new Map<string, string>()
    for (const group of childGroups.value.values()) {
      if (group.fieldName === '__typename') continue
      const key = argumentsKey(group.nodes[0]?.arguments)
      const prev = seenConnArgs.get(group.fieldName)
      if (prev !== undefined && prev !== key) {
        return fail(
          `Field "${group.fieldName}" cannot be selected multiple times with differing arguments under one team.`,
        )
      }
      seenConnArgs.set(group.fieldName, key)
      const cargs = evalArguments(group.nodes[0]?.arguments, vars)
      if (Object.hasOwn(cargs, 'first')) bound.first = cargs.first!
      if (Object.hasOwn(cargs, 'after')) bound.after = cargs.after!
      if (Object.hasOwn(cargs, 'filter')) bound.filter = cargs.filter!
    }
    return ok(bound)
  }
  if (rootField === 'documents') {
    if (Object.hasOwn(rootArgs, 'first')) bound.first = rootArgs.first!
    if (Object.hasOwn(rootArgs, 'after')) bound.after = rootArgs.after!
    const teamId = nestedStringPath(rootArgs.filter, ['team', 'id', 'eq'])
    if (teamId !== undefined) bound.teamId = teamId
    return ok(bound)
  }
  if (rootField === 'issue') {
    if (Object.hasOwn(rootArgs, 'id')) {
      bound.issueId = rootArgs.id!
      bound.id = rootArgs.id!
    }
    if (
      opKey === 'issuecomments' ||
      opKey === 'issuehistory' ||
      opKey === 'getoutgoingrelationspage' ||
      opKey === 'getincomingrelationspage' ||
      opKey === 'findissuerelation' ||
      opKey === 'listissuerelations'
    ) {
      const childGroups = activeChildFields(rootNodes, rootShape, fragments, vars)
      if (!childGroups.ok) return childGroups
      const seenConnArgs = new Map<string, string>()
      for (const group of childGroups.value.values()) {
        if (
          group.fieldName !== 'comments' &&
          group.fieldName !== 'history' &&
          group.fieldName !== 'relations' &&
          group.fieldName !== 'inverseRelations'
        ) {
          continue
        }
        const key = argumentsKey(group.nodes[0]?.arguments)
        const prev = seenConnArgs.get(group.fieldName)
        if (prev !== undefined && prev !== key) {
          return fail(
            `Field "${group.fieldName}" cannot be selected multiple times with differing arguments under one issue.`,
          )
        }
        seenConnArgs.set(group.fieldName, key)
        const cargs = evalArguments(group.nodes[0]?.arguments, vars)
        if (opKey === 'listissuerelations') {
          const sub = nullRecord<JsonValue>()
          if (Object.hasOwn(bound, 'issueId')) sub.issueId = bound.issueId!
          if (Object.hasOwn(cargs, 'first')) sub.first = cargs.first!
          if (Object.hasOwn(cargs, 'after')) sub.after = cargs.after!
          bound[group.fieldName === 'relations' ? 'relationsVars' : 'inverseRelationsVars'] = sub
        } else {
          if (Object.hasOwn(cargs, 'first')) bound.first = cargs.first!
          if (Object.hasOwn(cargs, 'after')) bound.after = cargs.after!
        }
      }
    }
    return ok(bound)
  }
  if (rootField === 'comment') {
    if (Object.hasOwn(rootArgs, 'id')) bound.id = rootArgs.id!
    return ok(bound)
  }
  if (rootField === 'issues') {
    const teamKey = nestedStringPath(rootArgs.filter, ['team', 'key', 'eq'])
    const num = nestedStringPath(rootArgs.filter, ['number', 'eq'])
    if (teamKey !== undefined) bound.teamKey = teamKey
    if (num !== undefined) bound.number = num
    return ok(bound)
  }
  if (rootField === 'users') {
    const email = nestedStringPath(rootArgs.filter, ['email', 'eq'])
    if (email !== undefined) bound.email = email
    return ok(bound)
  }
  if (rootField === 'searchIssues') {
    if (Object.hasOwn(rootArgs, 'term')) bound.term = rootArgs.term!
    if (Object.hasOwn(rootArgs, 'first')) bound.first = rootArgs.first!
    return ok(bound)
  }
  if (
    rootField === 'issueCreate' ||
    rootField === 'commentCreate' ||
    rootField === 'issueRelationCreate'
  ) {
    if (Object.hasOwn(rootArgs, 'input')) bound.input = rootArgs.input!
    return ok(bound)
  }
  if (rootField === 'issueUpdate' || rootField === 'commentUpdate') {
    if (Object.hasOwn(rootArgs, 'id')) bound.id = rootArgs.id!
    if (Object.hasOwn(rootArgs, 'input')) bound.input = rootArgs.input!
    return ok(bound)
  }
  if (rootField === 'issueRelationDelete') {
    if (Object.hasOwn(rootArgs, 'id')) bound.id = rootArgs.id!
    return ok(bound)
  }
  return ok(bound)
}

export interface RootTarget {
  readonly opKey: string
  readonly kind: 'query' | 'mutation'
  readonly rootField: string
  readonly rootShape: ShapeName
}

function inferAnonymousTarget(
  kind: 'query' | 'mutation',
  rootField: string,
  nodes: readonly FieldNode[],
  fragments: ReadonlyMap<string, FragmentDefinitionNode>,
): Result<RootTarget> {
  if (kind === 'mutation') {
    const mutationMap: Readonly<Record<string, [string, ShapeName]>> = {
      issueCreate: ['issuecreate', 'IssuePayload'],
      issueUpdate: ['issueupdate', 'IssuePayload'],
      commentCreate: ['commentcreate', 'CommentPayload'],
      commentUpdate: ['commentupdate', 'CommentPayload'],
      issueRelationCreate: ['createissuerelation', 'IssueRelationPayload'],
      issueRelationDelete: ['deleteissuerelation', 'DeletePayload'],
    }
    const found = Object.hasOwn(mutationMap, rootField) ? mutationMap[rootField] : undefined
    if (found === undefined) return fail(`Cannot query field "${rootField}" on type "Mutation".`)
    return ok({ opKey: found[0], kind, rootField, rootShape: found[1] })
  }
  const directQueryMap: Readonly<Record<string, [string, ShapeName]>> = {
    teams: ['teams', 'TeamConnection'],
    documents: ['teamdocuments', 'DocumentConnection'],
    comment: ['comment', 'CommentById'],
    issues: ['issuelookup', 'IssueLookupConnection'],
    users: ['userlookup', 'UserLookupConnection'],
    viewer: ['viewer', 'UserNode'],
    searchIssues: ['issuesearch', 'IssueSearchConnection'],
  }
  if (Object.hasOwn(directQueryMap, rootField)) {
    const [opKey, rootShape] = directQueryMap[rootField]!
    return ok({ opKey, kind, rootField, rootShape })
  }
  if (rootField === 'team') {
    const childNames = collectStaticFieldNames(nodes, UNION_SHAPES.get('Team')!, fragments)
    const teamChildMap: Readonly<Record<string, [string, ShapeName]>> = {
      members: ['teammembers', 'TeamMembersRoot'],
      issues: ['teamissues', 'TeamIssuesRoot'],
      projects: ['teamprojects', 'TeamProjectsRoot'],
      cycles: ['teamcycles', 'TeamCyclesRoot'],
      labels: ['teamlabels', 'TeamLabelsRoot'],
    }
    const matched = [...childNames].filter((c) => Object.hasOwn(teamChildMap, c))
    if (matched.length === 1 && childNames.size === 1) {
      const [opKey, rootShape] = teamChildMap[matched[0]!]!
      return ok({ opKey, kind, rootField, rootShape })
    }
    return fail('Cannot route anonymous team query across multiple or unsupported child fields.')
  }
  if (rootField === 'issue') {
    const childNames = collectStaticFieldNames(nodes, UNION_SHAPES.get('Issue')!, fragments)
    if (childNames.has('comments') && childNames.size === 1) {
      return ok({ opKey: 'issuecomments', kind, rootField, rootShape: 'IssueCommentsRoot' })
    }
    if (childNames.has('history') && [...childNames].every((c) => c === 'id' || c === 'history')) {
      return ok({ opKey: 'issuehistory', kind, rootField, rootShape: 'IssueHistoryRoot' })
    }
    if (childNames.has('relations') && childNames.size === 1) {
      return ok({
        opKey: 'getoutgoingrelationspage',
        kind,
        rootField,
        rootShape: 'IssueOutgoingRelationsRoot',
      })
    }
    if (childNames.has('inverseRelations') && childNames.size === 1) {
      return ok({
        opKey: 'getincomingrelationspage',
        kind,
        rootField,
        rootShape: 'IssueIncomingRelationsRoot',
      })
    }
    if (
      (childNames.has('relations') || childNames.has('inverseRelations')) &&
      [...childNames].every((c) =>
        ['id', 'identifier', 'title', 'relations', 'inverseRelations'].includes(c),
      )
    ) {
      return ok({ opKey: 'listissuerelations', kind, rootField, rootShape: 'IssueRelationsRoot' })
    }
    return ok({ opKey: 'issue', kind, rootField, rootShape: 'IssueNode' })
  }
  return fail(`Cannot query field "${rootField}" on type "Query".`)
}

export function compileOperation(
  parsed: ParsedOperation,
  namedTarget: RootTarget | null,
  coercedVars: CoercedVariables,
): Result<RootPlanEntry[]> {
  const rootTypeName = parsed.kind === 'query' ? 'Query' : 'Mutation'
  const rootUnionShape: ShapeDef =
    namedTarget !== null
      ? {
          graphqlName: rootTypeName,
          fields: { [namedTarget.rootField]: obj(namedTarget.rootShape) },
        }
      : UNION_SHAPES.get(rootTypeName)!

  // Pass 1: static validation across ALL root selections (active AND skipped).
  const staticGroups = new Map<string, StaticGroup>()
  const collectedStatic = collectStaticGroups(
    parsed.operation.selectionSet.selections,
    rootUnionShape,
    parsed.fragments,
    parsed.varDefs,
    new Set<string>(),
    staticGroups,
  )
  if (!collectedStatic.ok) return collectedStatic

  const targetByResponseKey = new Map<string, RootTarget>()
  for (const [responseKey, group] of staticGroups) {
    if (group.fieldName === '__typename') {
      if (group.nodes.some((n) => n.selectionSet !== undefined)) {
        return fail('Field "__typename" must not have a selection since type is scalar.')
      }
      continue
    }
    let target: RootTarget
    if (namedTarget !== null) {
      if (group.fieldName !== namedTarget.rootField) {
        return fail(`Cannot query field "${group.fieldName}" on type "${rootTypeName}".`)
      }
      target = namedTarget
    } else {
      const inferred = inferAnonymousTarget(
        parsed.kind,
        group.fieldName,
        group.nodes,
        parsed.fragments,
      )
      if (!inferred.ok) return inferred
      target = inferred.value
    }
    const shape = SHAPES[target.rootShape]
    if (group.nodes.some((n) => n.selectionSet === undefined)) {
      return fail(
        `Field "${group.fieldName}" of type "${shape.graphqlName}" must have a selection of subfields.`,
      )
    }
    const mergedSelections = group.nodes.flatMap((n) => n.selectionSet?.selections ?? [])
    const valid = validateSelections(mergedSelections, shape, parsed.fragments, parsed.varDefs, 1)
    if (!valid.ok) return valid
    targetByResponseKey.set(responseKey, target)
  }

  // Pass 2: collect ONLY active root fields in first-active order and bind arguments.
  const activeGroups = new Map<string, ActiveGroup>()
  const collectedActive = collectActiveGroups(
    parsed.operation.selectionSet.selections,
    rootUnionShape,
    parsed.fragments,
    coercedVars.coerced,
    new Set<string>(),
    activeGroups,
  )
  if (!collectedActive.ok) return collectedActive

  const entries: RootPlanEntry[] = []
  for (const [responseKey, group] of activeGroups) {
    if (group.fieldName === '__typename') {
      entries.push({ kind: 'typename', responseKey, value: rootTypeName })
      continue
    }
    const target = targetByResponseKey.get(responseKey)!
    const shape = SHAPES[target.rootShape]
    const mergedActive = group.nodes.flatMap((n) => n.selectionSet?.selections ?? [])
    const children = compileActiveSelections(
      mergedActive,
      shape,
      parsed.fragments,
      coercedVars.coerced,
      1,
    )
    if (!children.ok) return children
    const bound = bindRootArguments(
      target.rootField,
      target.opKey,
      group.nodes,
      shape,
      parsed.fragments,
      coercedVars,
    )
    if (!bound.ok) return bound
    entries.push({
      kind: 'call',
      responseKey,
      opKey: target.opKey,
      rootField: target.rootField,
      vars: bound.value,
      children: children.value,
    })
  }
  return ok(entries)
}

export function projectObject(
  source: Record<string, JsonValue>,
  plan: readonly CompiledField[],
): Record<string, JsonValue> {
  const out = nullRecord<JsonValue>()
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

export function projectRootValue(
  raw: JsonValue | undefined,
  children: readonly CompiledField[],
): JsonValue {
  if (raw === null || raw === undefined) return null
  return isPlainObject(raw) ? projectObject(raw, children) : null
}

export function isDataReply(reply: {
  status: number
  body?: Buffer | JsonValue
}): reply is { status: 200; body: { data: Record<string, JsonValue> } } {
  return reply.status === 200 && isPlainObject(reply.body) && isPlainObject(reply.body.data)
}

export function createNullRecord(): Record<string, JsonValue> {
  return nullRecord<JsonValue>()
}
