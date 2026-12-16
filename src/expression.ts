import { parseExpressionAt } from 'acorn'
import type { AnyNode, CallExpression, Expression } from 'acorn'

type Scalar = null | boolean | number | string
export type Json = Scalar | Json[] | { [key: string]: Json }
export const invalidJson = Symbol('invalid JSON')
type Value = Json | undefined | typeof invalidJson
type Result = boolean | typeof invalidJson

export interface RequestData {
  method: string
  url: string
  headers: ReadonlyMap<string, string>
  text: () => string
  base64: () => string
  json: () => Json | typeof invalidJson
}

export interface Condition {
  text: string
  matches: (request: RequestData) => boolean
}

interface Operand {
  kind: 'string' | 'json'
  read: (request: RequestData) => Value
}

type Predicate = (request: RequestData) => Result

function isScalar(value: unknown): value is Scalar {
  return value === null || typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string'
}

function scalar(node: AnyNode | null): Scalar | undefined {
  if (node?.type === 'ParenthesizedExpression') return scalar(node.expression)
  if (node?.type === 'UnaryExpression' && node.operator === '-' &&
      node.argument.type === 'Literal' && typeof node.argument.value === 'number') {
    return -node.argument.value
  }
  if (node?.type !== 'Literal') return undefined
  if (isScalar(node.value)) return node.value
}

function isObject(value: Value): value is { [key: string]: Json } {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function lookup(value: Value, key: string | number): Value {
  if (value === invalidJson) return invalidJson
  if (typeof key === 'number') return Array.isArray(value) ? value[key] : undefined
  if (isObject(value) && Object.hasOwn(value, key)) return value[key]
}

function namedCall(node: CallExpression) {
  const member = node.callee
  if (!node.optional && member.type === 'MemberExpression' && !member.optional &&
      !member.computed && member.property.type === 'Identifier' && member.object.type !== 'Super') {
    return { receiver: member.object, name: member.property.name }
  }
}

export function compileExpression(source: string): Condition[] {
  if (source.length > 2048) throw new SyntaxError('when exceeds 2048 characters')
  const root = parseExpressionAt(source, 0, { ecmaVersion: 2020, preserveParens: true })
  if (source.slice(root.end).trim()) throw new SyntaxError(`Unexpected input at offset ${root.end}`)

  function unsupported(node: AnyNode): never {
    throw new SyntaxError(`Unsupported condition at offset ${node.start}: ${source.slice(node.start, node.end)}`)
  }

  function operand(node: AnyNode): Operand {
    if (node.type === 'ParenthesizedExpression') return operand(node.expression)
    if (node.type === 'Identifier' && (node.name === 'method' || node.name === 'url')) {
      const name = node.name
      return { kind: 'string', read: request => request[name] }
    }
    if (node.type === 'CallExpression') {
      const call = namedCall(node)
      if (call?.receiver.type === 'Identifier' &&
          call.receiver.name === 'body' && node.arguments.length === 0) {
        if (call.name === 'json') return { kind: 'json', read: request => request.json() }
        if (call.name === 'text') return { kind: 'string', read: request => request.text() }
        if (call.name === 'base64') return { kind: 'string', read: request => request.base64() }
      }
    }
    if (node.type === 'MemberExpression' && !node.optional && node.object.type !== 'Super') {
      const prop = node.property
      const key = !node.computed && prop.type === 'Identifier' ? prop.name : scalar(prop)
      if (node.object.type === 'Identifier' && node.object.name === 'headers') {
        if (!node.computed || typeof key !== 'string') return unsupported(node)
        const name = key.toLowerCase()
        return { kind: 'string', read: request => request.headers.get(name) }
      }
      const parent = operand(node.object)
      if (parent.kind === 'json' && (typeof key === 'string' ||
          (typeof key === 'number' && Number.isSafeInteger(key) && key >= 0))) {
        return { kind: 'json', read: request => lookup(parent.read(request), key) }
      }
    }
    if (node.type === 'LogicalExpression' && node.operator === '??') {
      const left = operand(node.left)
      const literal = scalar(node.right)
      const right = literal === undefined ? operand(node.right).read : () => literal
      return { kind: 'json', read: request => left.read(request) ?? right(request) }
    }
    return unsupported(node)
  }

  function methodPredicate(node: CallExpression): Predicate {
    const call = namedCall(node)
    const arg = node.arguments[0]
    if (!call || !arg) return unsupported(node)
    const { receiver, name } = call
    if (name !== 'matches' && node.arguments.length !== 1) return unsupported(node)
    const literal = scalar(arg)
    if (receiver.type === 'Identifier' && receiver.name === 'headers' &&
        name === 'contains' && typeof literal === 'string') {
      const header = literal.toLowerCase()
      return request => request.headers.has(header)
    }
    const target = operand(receiver)
    let check: (value: Value) => boolean
    if ((name === 'startsWith' || name === 'endsWith') && typeof literal === 'string') {
      check = value => typeof value === 'string' && value[name](literal)
    } else if (name === 'matches') {
      const regex = matchPattern(node)
      check = value => {
        regex.lastIndex = 0
        return typeof value === 'string' && regex.test(value)
      }
    } else if (name === 'hasField' && target.kind === 'json' && typeof literal === 'string') {
      check = value => isObject(value) && Object.hasOwn(value, literal)
    } else if (name === 'contains' && target.kind === 'json' && literal !== undefined) {
      check = value => Array.isArray(value) && value.includes(literal)
    } else if (name === 'oneOf' && arg.type === 'ArrayExpression') {
      const options = new Set<Scalar>()
      for (const element of arg.elements) {
        const item = scalar(element)
        if (item === undefined) return unsupported(arg)
        options.add(item)
      }
      check = value => isScalar(value) && options.has(value)
    } else {
      return unsupported(node)
    }
    return request => {
      const value = target.read(request)
      return value === invalidJson ? invalidJson : check(value)
    }
  }

  function matchPattern(node: CallExpression): RegExp {
    const [pattern, flags] = node.arguments
    if (pattern.type === 'Literal' && pattern.value instanceof RegExp && node.arguments.length === 1) {
      return pattern.value
    }
    if (pattern.type !== 'TaggedTemplateExpression' || pattern.tag.type !== 'Identifier' ||
        pattern.tag.name !== 'rx' || pattern.quasi.expressions.length || node.arguments.length > 2) {
      return unsupported(node)
    }
    const flagText = flags ? scalar(flags) : ''
    if (typeof flagText !== 'string') return unsupported(node)
    const raw = pattern.quasi.quasis[0].value.raw
    return new RegExp(raw.replace(/\\`/g, '`'), flagText)
  }

  function predicate(node: Expression): Predicate {
    if (node.type === 'ParenthesizedExpression') return predicate(node.expression)
    if (node.type === 'LogicalExpression' && node.operator !== '??') {
      const left = predicate(node.left)
      const right = predicate(node.right)
      if (node.operator === '&&') {
        return request => {
          const first = left(request)
          return first === true ? right(request) : first
        }
      }
      return request => {
        const first = left(request)
        if (first === true) return true
        const second = right(request)
        // A matching alternative succeeds. Otherwise keep a parse failure through negation.
        return second === false ? first : second
      }
    }
    if (node.type === 'UnaryExpression' && node.operator === '!') {
      const inner = predicate(node.argument)
      return request => {
        const result = inner(request)
        return result === invalidJson ? invalidJson : !result
      }
    }
    if (node.type === 'BinaryExpression' && (node.operator === '==' || node.operator === '!=')) {
      const left = operand(node.left)
      const expected = scalar(node.right)
      if (expected === undefined || (left.kind === 'string' && typeof expected !== 'string')) {
        return unsupported(node)
      }
      return request => {
        const value = left.read(request)
        if (value === invalidJson) return invalidJson
        if (!isScalar(value)) return false
        return node.operator === '==' ? value === expected : value !== expected
      }
    }
    if (node.type === 'CallExpression' && !['json', 'text', 'base64'].includes(namedCall(node)?.name ?? '')) {
      return methodPredicate(node)
    }
    const value = operand(node)
    return request => {
      const result = value.read(request)
      return result === invalidJson ? invalidJson : Boolean(result)
    }
  }

  // Keep the first failing conjunct in the HTTP diagnostic.
  const conditions: Condition[] = []
  function visit(node: Expression) {
    if (node.type === 'ParenthesizedExpression') {
      visit(node.expression)
    } else if (node.type === 'LogicalExpression' && node.operator === '&&') {
      visit(node.left)
      visit(node.right)
    } else {
      const evaluate = predicate(node)
      conditions.push({ text: source.slice(node.start, node.end), matches: request => evaluate(request) === true })
    }
  }
  visit(root)
  return conditions
}
