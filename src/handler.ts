import type { IncomingMessage } from 'node:http'
import { setTimeout } from 'node:timers/promises'
import { compileExpression, invalidJson, type Json, type RequestData } from './expression.ts'
import { parseBodyEncoding, parseRule, type HttpReply } from './rule.ts'

type HttpRequest = Pick<IncomingMessage, 'method' | 'url' | 'headers' | 'iterator'>
const expectationsPath = '/__hmock/expectations'
const journalPath = '/__hmock/requests'
const resetPath = '/__hmock/reset'
const maxBodyBytes = 1024 * 1024

function jsonReply(status: number, value: unknown): HttpReply {
  return { status, headers: { 'content-type': 'application/json' }, body: JSON.stringify(value) }
}

function problem(status: number, error: string): HttpReply {
  return jsonReply(status, { error })
}

async function readBody(request: HttpRequest): Promise<Buffer | undefined> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > maxBodyBytes) return undefined
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, size)
}

interface JournalEntry {
  method: string
  target: string
  url: string
  headers: ReadonlyMap<string, string>
  body: Buffer
}

function requestHeaders(incoming: HttpRequest['headers']) {
  const headers = new Map<string, string>()
  for (const [name, value] of Object.entries(incoming)) {
    if (value !== undefined) headers.set(name.toLowerCase(), Array.isArray(value) ? value.join(', ') : value)
  }

  return headers
}

function requestData(entry: JournalEntry): RequestData {
  let utf8: string | undefined
  let encoded: string | undefined
  const text = () => utf8 ??= entry.body.toString('utf8')
  const base64 = () => encoded ??= entry.body.toString('base64')
  let parsed: Json | typeof invalidJson | undefined
  function json(): Json | typeof invalidJson {
    if (parsed === undefined) {
      try { parsed = JSON.parse(text()) as Json } catch { parsed = invalidJson }
    }
    return parsed
  }
  return { method: entry.method, url: entry.url, headers: entry.headers, text, base64, json }
}

function readJournal(entries: JournalEntry[], query: string): HttpReply {
  const params = new URLSearchParams(query)
  const filters = params.getAll('when')
  const encodings = params.getAll('bodyEncoding')
  if (filters.length + encodings.length !== params.size || filters.length > 1 || encodings.length > 1) {
    return problem(400, 'Expected optional when and bodyEncoding parameters, each at most once')
  }
  let conditions
  let bodyEncoding
  try {
    bodyEncoding = parseBodyEncoding(encodings[0])
    conditions = filters.length ? compileExpression(filters[0]) : []
  } catch (error) {
    return problem(400, error instanceof Error ? error.message : 'Invalid journal query')
  }
  const requests = []
  for (const entry of entries) {
    const data = requestData(entry)
    if (conditions.every(condition => condition.matches(data))) {
      requests.push({
        method: entry.method,
        url: entry.target,
        headers: Object.fromEntries(entry.headers),
        body: bodyEncoding === 'base64' ? data.base64() : data.text(),
        bodyEncoding,
      })
    }
  }
  return jsonReply(200, { count: requests.length, requests })
}

export function createHandler(wait: (ms: number) => Promise<void> = setTimeout) {
  const rules: ReturnType<typeof parseRule>[] = []
  const journal: JournalEntry[] = []

  async function dispatch(request: HttpRequest): Promise<HttpReply> {
    const target = request.url ?? '/'
    const url = target.split('?', 1)[0]
    const method = request.method ?? 'GET'
    const registering = url === expectationsPath
    if (url === journalPath && method !== 'GET') {
      const reply = problem(405, 'Use GET to read the request journal')
      reply.headers.allow = 'GET'
      return reply
    }
    if ((registering || url === resetPath) && method !== 'POST') {
      const reply = problem(405, `Use POST for ${url}`)
      reply.headers.allow = 'POST'
      return reply
    }
    if (registering) {
      const mediaType = request.headers['content-type']?.split(';', 1)[0].trim().toLowerCase()
      if (mediaType !== 'application/json') return problem(415, 'Expected application/json')
    }

    const body = await readBody(request)
    if (body === undefined) return problem(413, 'Request body exceeds 1 MiB')
    const query = target.slice(url.length + 1)
    if (url === journalPath) return readJournal(journal, query)
    if (url === resetPath) {
      if (query) return problem(400, 'Reset does not accept query parameters')
      const removed = { expectations: rules.length, requests: journal.length }
      rules.length = 0
      journal.length = 0
      return jsonReply(200, removed)
    }
    if (registering) {
      try {
        rules.push(parseRule(body.toString('utf8')))
      } catch (error) {
        return problem(400, error instanceof Error ? error.message : 'Invalid expectation')
      }
      return { status: 201, headers: {}, body: '' }
    }

    const entry = { method, target, url, body, headers: requestHeaders(request.headers) }
    journal.push(entry)
    const data = requestData(entry)
    let firstMismatch: string | undefined
    for (const rule of rules) {
      const failed = rule.conditions.find(condition => !condition.matches(data))
      if (!failed) {
        if (rule.delayMs) await wait(rule.delayMs)
        return rule.reply
      }
      firstMismatch ??= failed.text
    }
    return problem(404, firstMismatch
      ? `No matching expectation. First rule failed at: ${firstMismatch}`
      : 'No registered expectations')
  }

  return async function handle(request: HttpRequest): Promise<HttpReply> {
    const reply = await dispatch(request)
    return { ...reply, headers: { ...reply.headers }, body: request.method === 'HEAD' ? '' : reply.body }
  }
}
