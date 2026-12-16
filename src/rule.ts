import { validateHeaderName, validateHeaderValue } from 'node:http'
import { compileExpression } from './expression.ts'

export interface HttpReply {
  status: number
  headers: Record<string, string>
  body: string | Buffer
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function onlyKeys(value: Record<string, unknown>, keys: string[]) {
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) throw new Error(`Unknown field: ${key}`)
  }
}

function responseHeaders(value: unknown): Record<string, string> {
  if (!record(value)) throw new Error('headers must be an object')
  const headers: Record<string, string> = Object.create(null)
  for (const [name, content] of Object.entries(value)) {
    const key = name.toLowerCase()
    validateHeaderName(name)
    if (typeof content !== 'string') throw new Error(`Header ${name} must be a string`)
    validateHeaderValue(name, content)
    if (['content-length', 'transfer-encoding', 'trailer'].includes(key)) {
      throw new Error(`HTTP framing header is managed by the server: ${name}`)
    }
    if (key in headers) throw new Error(`Duplicate header: ${name}`)
    headers[key] = content
  }
  return headers
}

export function parseBodyEncoding(value: unknown = 'utf8'): 'utf8' | 'base64' {
  if (value === 'utf8' || value === 'base64') return value
  throw new Error('bodyEncoding must be utf8 or base64')
}

function responseBody(respond: Record<string, unknown>): string | Buffer {
  const encoding = parseBodyEncoding(respond.bodyEncoding)
  const { body = '' } = respond
  if (typeof body !== 'string') throw new Error('body must be a string')
  if (encoding === 'utf8') return body
  const bytes = Buffer.from(body, encoding)
  if (bytes.toString(encoding) !== body) throw new Error('body must be canonical Base64')
  return bytes
}

export function parseRule(json: string) {
  const rule: unknown = JSON.parse(json)
  if (!record(rule) || typeof rule.when !== 'string' || !record(rule.respond)) {
    throw new Error('Expected a when expression and a respond object')
  }
  onlyKeys(rule, ['when', 'respond'])
  onlyKeys(rule.respond, ['status', 'headers', 'body', 'bodyEncoding', 'delayMs'])
  const { status, headers = {}, delayMs = 0 } = rule.respond
  if (typeof status !== 'number' || !Number.isInteger(status) || status < 200 || status > 599) {
    throw new Error('status must be an integer between 200 and 599')
  }
  const body = responseBody(rule.respond)
  if (body.length && [204, 205, 304].includes(status)) throw new Error(`Status ${status} requires an empty body`)
  if (typeof delayMs !== 'number' || !Number.isInteger(delayMs) || delayMs < 0 || delayMs > 2_147_483_647) {
    throw new Error('delayMs must be an integer between 0 and 2147483647 milliseconds')
  }
  return {
    conditions: compileExpression(rule.when),
    reply: { status, headers: responseHeaders(headers), body },
    delayMs,
  }
}
