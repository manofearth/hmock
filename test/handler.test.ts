import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { createHandler } from '../src/handler.ts'

const admin = '/__hmock/expectations'
const jsonHeaders = { 'content-type': 'application/json; charset=utf-8' }
const orders = "method == 'POST' && url.endsWith('/orders') && body.json().hasField('orderId')"
const fixed = { when: "url == '/ok'", respond: { status: 200, body: 'ok' } }

function request(method: string, url: string, body: string | Buffer = '', headers = {}) {
  return Object.assign(Readable.from([Buffer.from(body)]), { method, url, headers })
}

function register(handle: ReturnType<typeof createHandler>, rule: unknown) {
  return handle(request('POST', admin, JSON.stringify(rule), jsonHeaders))
}

const journalPath = '/__hmock/requests'

async function journal(handle: ReturnType<typeof createHandler>, when?: string, bodyEncoding?: string) {
  const params = new URLSearchParams()
  if (when !== undefined) params.set('when', when)
  if (bodyEncoding !== undefined) params.set('bodyEncoding', bodyEncoding)
  const reply = await handle(request('GET', params.size ? journalPath + '?' + params : journalPath))
  assert.equal(reply.status, 200)
  assert.equal(reply.headers['content-type'], 'application/json')
  return JSON.parse(reply.body.toString())
}

test('records each application request with its original target, headers and UTF-8 text', async () => {
  const handle = createHandler()
  await register(handle, fixed)
  assert.deepEqual(await journal(handle), { count: 0, requests: [] })
  const ok = { method: 'GET', url: '/ok?q=%2B', headers: {}, body: '', bodyEncoding: 'utf8' }
  const miss = { method: 'POST', url: '/miss', headers: { 'x-note': 'test' }, body: 'кофе\n', bodyEncoding: 'utf8' }
  for (let i = 0; i < 2; i++) assert.equal((await handle(request('GET', ok.url))).status, 200)
  assert.equal((await handle(request('POST', miss.url, miss.body, { 'X-Note': 'test' }))).status, 404)
  assert.deepEqual(await journal(handle), { count: 3, requests: [ok, ok, miss] })
  assert.deepEqual(await journal(handle, undefined, 'utf8'), await journal(handle))
  assert.deepEqual(await journal(createHandler()), { count: 0, requests: [] })
})

test('filters journal entries using the same conditions as expectations', async () => {
  const handle = createHandler()
  const when = "method == 'POST' && url == '/orders' && headers.contains('X-ID') && body.json().items[0].qty == 2"
  await register(handle, { when, respond: { status: 201 } })
  const body = '{ "items": [{"qty": 2}] }'
  const headers = { 'x-id': '' }
  const url = '/orders?retry=1'
  assert.equal((await handle(request('POST', url, body, headers))).status, 201)
  assert.equal((await handle(request('POST', url, body))).status, 404)
  assert.equal((await handle(request('POST', url, 'broken', headers))).status, 404)
  assert.deepEqual(await journal(handle, when), { count: 1, requests: [{ method: 'POST', url, headers, body, bodyEncoding: 'utf8' }] })
  assert.deepEqual(await journal(handle, "method == 'DELETE'"), { count: 0, requests: [] })
  assert.equal((await journal(handle)).count, 3)
})

test('matches text bodies in rules and journal filters', async () => {
  const handle = createHandler()
  const when = 'body.text().matches(/^кофе/)'
  assert.equal((await register(handle, { when, respond: { status: 202 } })).status, 201)
  assert.equal((await handle(request('PUT', '/', 'кофе + молоко'))).status, 202)
  assert.equal((await handle(request('PUT', '/', 'чай'))).status, 404)
  assert.equal((await journal(handle, when)).count, 1)
  assert.equal((await journal(handle, "body.text() == 'кофе + молоко'")).count, 1)
  assert.equal((await register(handle, { ...fixed, when: 'body.text(1)' })).status, 400)
})

test('matches binary uploads by their Base64 string in rules and journal filters', async () => {
  const handle = createHandler()
  const exact = "body.base64() == 'AP+A'"
  const prefix = "body.base64().startsWith('AP+A')"
  for (const [when, status] of [[exact, 201], [prefix, 202], ["body.base64() == ''", 204]] as const) {
    assert.equal((await register(handle, { when, respond: { status } })).status, 201)
  }
  const bytes = Buffer.from([0x00, 0xff, 0x80])
  assert.equal((await handle(request('PUT', '/', bytes))).status, 201)
  assert.equal((await handle(request('PUT', '/', Buffer.from([...bytes, 0x01])))).status, 202)
  assert.equal((await handle(request('PUT', '/', Buffer.from([0x00, 0xfe, 0x80])))).status, 404)
  assert.equal((await handle(request('PUT', '/'))).status, 204)
  const matches = await journal(handle, exact, 'base64')
  assert.deepEqual(matches, {
    count: 1,
    requests: [{ method: 'PUT', url: '/', headers: {}, body: 'AP+A', bodyEncoding: 'base64' }],
  } as const)
  assert.deepEqual(Buffer.from(matches.requests[0].body, matches.requests[0].bodyEncoding), bytes)
  assert.equal((await journal(handle, exact)).requests[0].body, bytes.toString('utf8'))
  assert.equal((await journal(handle, prefix)).count, 2)
  assert.equal((await register(handle, { ...fixed, when: 'body.base64(1)' })).status, 400)
})

test('serves the decoded binary body of a registered response', async () => {
  const handle = createHandler()
  const headers = { 'content-type': 'application/octet-stream' }
  assert.equal((await register(handle, { ...fixed, respond: { status: 200, headers, body: 'AP+A/w==', bodyEncoding: 'base64' } })).status, 201)
  assert.deepEqual(await handle(request('GET', '/ok')), { status: 200, headers, body: Buffer.from([0, 255, 128, 255]) })
  assert.deepEqual(await handle(request('HEAD', '/ok')), { status: 200, headers, body: '' })
  assert.equal((await register(handle, { when: "url == '/empty'", respond: { status: 204, bodyEncoding: 'base64' } })).status, 201)
  assert.equal((await handle(request('GET', '/empty'))).body.length, 0)
})

test('matches URL paths with rx patterns in expectations and journal filters', async () => {
  const handle = createHandler()
  const when = "url.matches(rx`^/files/my%20reports/\\d+\\.pdf$`, 'ig')"
  assert.equal((await register(handle, { when, respond: { status: 204 } })).status, 201)
  for (let i = 0; i < 2; i++) {
    assert.equal((await handle(request('GET', '/files/My%20Reports/42.pdf?download=1'))).status, 204)
  }
  const miss = await handle(request('GET', '/files/My%20Reports/42xpdf'))
  assert.equal(miss.status, 404)
  assert.ok(JSON.parse(miss.body.toString()).error.includes(when))
  assert.equal((await journal(handle, when)).count, 2)
})

test('preserves regex backreferences and accepts an escaped backtick in rx patterns', async () => {
  const handle = createHandler()
  const when = 'body.text().matches(rx`^(.)\\1\\`$`)'
  assert.equal((await register(handle, { when, respond: { status: 204 } })).status, 201)
  assert.equal((await handle(request('POST', '/', 'aa`'))).status, 204)
  assert.equal((await handle(request('POST', '/', 'ab`'))).status, 404)
})

test('rejects malformed rx patterns and flags at registration', async () => {
  const handle = createHandler()
  for (const when of [
    'url.matches(rx`^/api/)', 'url.matches(rx`[`)', 'url.matches(rx`${method}`)',
    "url.matches(rx`x`, 'ii')", "url.matches(rx`x`, 'z')", 'url.matches(rx`x`, method)',
    "url.matches(rx`x`, 'i', 'g')", "url.matches(/x/, 'i')", 'url.matches(other`x`)',
  ]) {
    assert.equal((await register(handle, { ...fixed, when })).status, 400, when)
  }
})

test('rejects invalid journal queries and omits administrative traffic', async () => {
  const handle = createHandler()
  for (const query of [
    'when=', 'when=method%20%3D%3D', 'when=url&when=method', 'whne=method',
    'bodyEncoding=', 'bodyEncoding=hex', 'bodyEncoding=utf8&bodyEncoding=base64',
  ]) {
    const reply = await handle(request('GET', journalPath + '?' + query))
    assert.equal(reply.status, 400, query)
    assert.ok(JSON.parse(reply.body.toString()).error)
  }
  const reply = await handle(request('POST', journalPath))
  assert.equal(reply.status, 405)
  assert.equal(reply.headers.allow, 'GET')
  assert.equal((await register(handle, {})).status, 400)
  assert.deepEqual(await journal(handle), { count: 0, requests: [] })
})

test('registers an expectation and sends its status, headers and UTF-8 body', async () => {
  const handle = createHandler()
  const registration = await register(handle, {
    when: orders,
    respond: { status: 201, headers: { 'Content-Type': 'text/plain' }, body: 'Заказ принят', bodyEncoding: 'utf8' },
  })
  assert.equal(registration.status, 201)
  const reply = await handle(request('POST', '/api/orders?trace=1', '{"orderId":null}'))
  assert.deepEqual(reply, { status: 201, headers: { 'content-type': 'text/plain' }, body: 'Заказ принят' })
  assert.equal((await handle(request('GET', '/api/orders', '{"orderId":1}'))).status, 404)
  assert.equal((await handle(request('POST', '/other?to=/orders', '{"orderId":1}'))).status, 404)
})

test('matches an own top-level JSON field and diagnoses the failed condition', async () => {
  const handle = createHandler()
  await register(handle, { when: orders, respond: { status: 200 } })
  for (const body of ['{}', '', 'invalid', '[]', 'null', '42', '{"nested":{"orderId":1}}']) {
    const reply = await handle(request('POST', '/orders', body))
    assert.equal(reply.status, 404, body)
    assert.match(JSON.parse(reply.body.toString()).error, /body\.json\(\)\.hasField\('orderId'\)/)
  }
  await register(handle, { when: "body.json().hasField('toString')", respond: { status: 202 } })
  assert.equal((await handle(request('POST', '/orders', '{}'))).status, 404)
  assert.equal((await handle(request('POST', '/orders', '{"toString":false}'))).status, 202)
})

test('matches in registration order, reuses rules, and falls back after malformed JSON', async () => {
  const handle = createHandler()
  await register(handle, { when: orders, respond: { status: 201 } })
  await register(handle, { when: "url == '/orders'", respond: { status: 202 } })
  for (const body of ['{}', 'invalid']) {
    assert.equal((await handle(request('POST', '/orders', body))).status, 202)
  }
  for (const body of ['{"orderId":0}', '{"orderId":null}']) {
    assert.equal((await handle(request('POST', '/orders', body))).status, 201)
  }
})

test('keeps rules in each handler instance', async () => {
  const one = createHandler()
  const two = createHandler()
  await register(one, fixed)
  assert.equal((await two(request('GET', '/ok'))).status, 404)
  assert.equal((await one(request('GET', '/ok'))).body, 'ok')
})

test('resets expectations and journal entries in one instance', async () => {
  const handle = createHandler()
  const other = createHandler()
  await register(other, fixed)
  await other(request('GET', '/ok'))
  await register(handle, fixed)
  await register(handle, { ...fixed, when: "url == '/other'" })
  assert.equal((await handle(request('GET', '/ok'))).body, 'ok')
  for (const removed of [{ expectations: 2, requests: 1 }, { expectations: 0, requests: 0 }]) {
    const reply = await handle(request('POST', '/__hmock/reset'))
    assert.equal(reply.status, 200)
    assert.deepEqual(JSON.parse(reply.body.toString()), removed)
    assert.deepEqual(await journal(handle), { count: 0, requests: [] })
  }
  for (const url of ['/ok', '/other']) assert.equal((await handle(request('GET', url))).status, 404)
  assert.equal((await journal(handle)).count, 2)
  assert.equal((await journal(other)).count, 1)
  assert.equal((await other(request('GET', '/ok'))).body, 'ok')
  await register(handle, fixed)
  assert.equal((await handle(request('GET', '/ok'))).body, 'ok')
})

test('rejects invalid reset requests and preserves expectations and journal entries', async () => {
  const handle = createHandler()
  await register(handle, fixed)
  await handle(request('GET', '/ok'))
  const before = await journal(handle)
  for (const query of [new URLSearchParams({ when: fixed.when }).toString(), 'v=1']) {
    const reply = await handle(request('POST', '/__hmock/reset?' + query))
    assert.equal(reply.status, 400, query)
  }
  const wrongMethod = await handle(request('GET', '/__hmock/reset'))
  assert.equal(wrongMethod.status, 405)
  assert.equal(wrongMethod.headers.allow, 'POST')
  assert.deepEqual(await journal(handle), before)
  assert.equal((await handle(request('GET', '/ok'))).body, 'ok')
})

test('reserves the expectations route and reports HTTP errors', async () => {
  const handle = createHandler()
  const methodError = await handle(request('DELETE', admin))
  assert.equal(methodError.status, 405)
  assert.equal(methodError.headers.allow, 'POST')
  assert.equal((await handle(request('POST', admin, '{}'))).status, 415)
  assert.equal((await handle(request('POST', admin, '{', jsonHeaders))).status, 400)
  assert.equal((await handle(request('POST', admin + '?v=1', JSON.stringify(fixed), jsonHeaders))).status, 201)
})

test('rejects invalid expressions at registration and preserves previously registered rules', async () => {
  const handle = createHandler()
  await register(handle, fixed)
  for (const when of [
    '', 'url ==', "url == '/ok'; true", 'true', 'url == 1', "method !== 'POST'",
    "body.json().hasFiled('id')", 'url.endsWith(1)', "body.json(1).hasField('id')",
    'url.startsWith(1)', 'url.startsWith()', "url.startsWith('/api', 1)",
    "body['json']().hasField('id')", "body.json().hasField('id', 2)", "url?.endsWith('/ok')",
    "method == 'POST' ||", 'process.exit()', 'x'.repeat(2049),
  ]) {
    const reply = await register(handle, { when, respond: { status: 202 } })
    assert.equal(reply.status, 400, when)
    assert.ok(JSON.parse(reply.body.toString()).error, when)
    if (when.includes('hasFiled')) assert.match(reply.body.toString(), /hasFiled/)
  }
  assert.equal((await handle(request('GET', '/ok'))).body, 'ok')
  assert.equal((await handle(request('POST', '/anything'))).status, 404)
})

test('supports parentheses and quoted strings containing operator characters', async () => {
  const handle = createHandler()
  const when = `(url == "/a&&b" && (method == 'GET'))`
  assert.equal((await register(handle, { when, respond: { status: 204 } })).status, 201)
  assert.equal((await handle(request('GET', '/a&&b'))).status, 204)
})

const jsonCases: { when: string; matches: string[]; misses: string[] }[] = [
  {
    when: "body.json().id.startsWith('42')",
    matches: ['{"id":"42-abc"}', '{"id":"42"}'],
    misses: ['{"id":"x42"}', '{"id":42}', '{}', 'invalid'],
  },
  {
    when: "body.json().items[0]['unit-price'] != -2",
    matches: ['{"items":[{"unit-price":0}]}', '{"items":[{"unit-price":"-2"}]}'],
    misses: ['{"items":[{"unit-price":-2}]}', '{"items":[]}', '{"items":null}', '{}', 'invalid'],
  },
  {
    when: 'body.json().id == null',
    matches: ['{"id":null}'],
    misses: ['{}', '{"id":false}', 'null', 'invalid'],
  },
  {
    when: "body.json().customer.hasField('email')",
    matches: ['{"customer":{"email":null}}', '{"customer":{"email":""}}'],
    misses: ['{}', '{"customer":[]}', '{"customer":{}}', 'invalid'],
  },
  {
    when: 'body.json().customer.email',
    matches: ['{"customer":{"email":"0"}}', '{"customer":{"email":[]}}', '{"customer":{"email":{}}}'],
    misses: ['{}', '{"customer":null}', '{"customer":{"email":""}}', '{"customer":{"email":0}}',
      '{"customer":{"email":false}}', '{"customer":{"email":null}}', 'invalid'],
  },
  {
    when: "body.json().status.oneOf(['new', 1, false, null])",
    matches: ['{"status":"new"}', '{"status":1}', '{"status":false}', '{"status":null}'],
    misses: ['{"status":"1"}', '{"status":[]}', '{}', 'invalid'],
  },
  {
    when: "body.json().roles.contains('admin')",
    matches: ['{"roles":["user","admin"]}'],
    misses: ['{"roles":["superadmin"]}', '{"roles":"admin"}', '{}', 'invalid'],
  },
  {
    when: 'body.json().id.matches(/^ord-[0-9]+$/ig)',
    matches: ['{"id":"ORD-9"}', '{"id":"ORD-9"}'],
    misses: ['{"id":"Xord-9"}', '{"id":9}', '{}', 'invalid'],
  },
  {
    when: "(body.json().customer.tier ?? 'guest') == 'guest'",
    matches: ['{}', '{"customer":{"tier":null}}', '{"customer":{"tier":"guest"}}'],
    misses: ['{"customer":{"tier":""}}', '{"customer":{"tier":false}}', '{"customer":{"tier":0}}', 'invalid'],
  },
  {
    when: '!body.json().email',
    matches: ['{}', '{"email":null}', '{"email":""}'],
    misses: ['{"email":"a@b"}', 'invalid'],
  },
  {
    when: '!(body.json().active || body.json().admin)',
    matches: ['{}', '{"active":false,"admin":false}'],
    misses: ['{"admin":true}', 'invalid'],
  },
  {
    when: "body.json() == 'hello'",
    matches: ['"hello"'],
    misses: ['"HELLO"', 'hello'],
  },
  {
    when: 'body.json().toString',
    matches: ['{"toString":true}'],
    misses: ['{}', '[]', '"text"'],
  },
]

for (const { when, matches, misses } of jsonCases) {
  test(when, async () => {
    const handle = createHandler()
    assert.equal((await register(handle, { when, respond: { status: 204 } })).status, 201)
    for (const body of matches) assert.equal((await handle(request('POST', '/', body))).status, 204, body)
    for (const body of misses) assert.equal((await handle(request('POST', '/', body))).status, 404, body)
  })
}

test('looks up header names case-insensitively and preserves empty values', async () => {
  const handle = createHandler()
  const when = "headers.contains('X-Trace') && headers['X-Version'].oneOf(['v1', 'v2'])"
  assert.equal((await register(handle, { when, respond: { status: 204 } })).status, 201)
  for (const [headers, status] of [
    [{ 'x-trace': '', 'X-VERSION': 'v2' }, 204],
    [{ 'X-Version': 'v2' }, 404],
    [{ 'X-Trace': '' }, 404],
    [{ 'X-Trace': 'yes', 'x-version': 'V2' }, 404],
  ] as const) {
    assert.equal((await handle(request('GET', '/', '', headers))).status, status)
  }
})

test('combines independent alternatives, nested groups and negation', async () => {
  const handle = createHandler()
  const when = "method != 'HEAD' && (body.json().active || (url == '/ping' && !headers.contains('skip')))"
  assert.equal((await register(handle, { when, respond: { status: 204 } })).status, 201)
  assert.equal((await handle(request('GET', '/ping', 'invalid'))).status, 204)
  assert.equal((await handle(request('GET', '/ping', 'invalid', { skip: '' }))).status, 404)
  assert.equal((await handle(request('GET', '/', '{"active":true}'))).status, 204)
  assert.equal((await handle(request('GET', '/', '{}'))).status, 404)
  assert.equal((await handle(request('HEAD', '/ping', '{"active":true}'))).status, 404)
})

test('rejects malformed operations and dynamic access at registration', async () => {
  const handle = createHandler()
  for (const when of [
    'body.json().x !=', 'body.json().x === null', 'body.json().x != {}', 'body.json().x?.y',
    'body.json().x[]', 'body.json()[method]', 'body.json()[-1]', 'body.json()[1.5]',
    'body.json().x ~= /x/', "body.json().matches('x')", 'body.json().matches(/[/)',
    "body.json().oneOf('x')", 'body.json().oneOf([method])', 'body.json().oneOf([,])',
    'body.json().contains()', 'body.json().x.hasField(1)', 'headers.contains(2)', 'headers[1]',
    'body.json().x ??', 'body.json().x ?? null || method', '!', '(method || (url)',
    'with body.json() do (x)', 'body.json().constructor()', 'body.json().x || process.exit()',
  ]) {
    assert.equal((await register(handle, { when, respond: { status: 204 } })).status, 400, when)
  }
})

test('validates the rule and action before storing either', async () => {
  const handle = createHandler()
  for (const rule of [null, [], {}, { ...fixed, extra: 1 }, { ...fixed, when: 42 }]) {
    assert.equal((await register(handle, rule)).status, 400)
  }
  for (const respond of [
    {}, { status: 100 }, { status: 600 }, { status: 200.5 }, { status: '200' },
    { status: 201, delayMs: -1 }, { status: 201, delayMs: 3.5 }, { status: 201, delayMs: 2147483648 },
    { status: 201, body: {} }, { status: 204, body: 'content' }, { status: 200, delay: 1 },
    { status: 200, bodyBase64: 'AA==' }, { status: 200, bodyEncoding: null },
    { status: 200, bodyEncoding: 'hex' }, { status: 200, body: 0, bodyEncoding: 'base64' },
    { status: 200, body: '/w$=', bodyEncoding: 'base64' }, { status: 200, body: '/w', bodyEncoding: 'base64' },
    { status: 200, body: '/x==', bodyEncoding: 'base64' }, { status: 204, body: 'AA==', bodyEncoding: 'base64' },
    { status: 205, body: 'AA==', bodyEncoding: 'base64' }, { status: 304, body: 'AA==', bodyEncoding: 'base64' },
    { status: 200, headers: [] }, { status: 200, headers: { header: 42 } },
    { status: 200, headers: { 'bad name': 'x' } }, { status: 200, headers: { name: 'x\ny' } },
    { status: 200, headers: { 'Content-Length': '999' } }, { status: 200, headers: { X: '1', x: '2' } },
  ]) {
    const reply = await register(handle, { ...fixed, respond })
    assert.equal(reply.status, 400, JSON.stringify(respond))
    assert.ok(JSON.parse(reply.body.toString()).error)
  }
  assert.equal((await handle(request('GET', '/ok'))).status, 404)
})

test('reads chunked UTF-8 input and enforces the byte limit on both routes', async () => {
  const handle = createHandler()
  const body = Buffer.from(JSON.stringify({ ...fixed, respond: { status: 200, body: '猫' } }))
  const split = body.indexOf(Buffer.from('猫')) + 1
  const stream = Readable.from([body.subarray(0, split), body.subarray(split)])
  const reply = await handle(Object.assign(stream, { method: 'POST', url: admin, headers: jsonHeaders }))
  assert.equal(reply.status, 201)
  const max = 1024 * 1024
  assert.equal((await handle(request('POST', '/ok', 'a'.repeat(max)))).body, '猫')
  for (const url of [admin, '/ok']) {
    const result = await handle(request('POST', url, 'é'.repeat(max / 2 + 1), jsonHeaders))
    assert.equal(result.status, 413)
  }
  assert.equal((await journal(handle)).count, 1)
})

test('omits response bodies for HEAD', async () => {
  const handle = createHandler()
  await register(handle, fixed)
  for (const [url, status] of [['/ok', 200], ['/missing', 404], [admin, 405]] as const) {
    const result = await handle(request('HEAD', url))
    assert.equal(result.status, status)
    assert.equal(result.body, '')
  }
})

test('another request completes while a delayed response waits', { timeout: 2000 }, async () => {
  const started = Promise.withResolvers<number>()
  const release = Promise.withResolvers<void>()
  const handle = createHandler(ms => {
    started.resolve(ms)
    return release.promise
  })
  await register(handle, { when: "url == '/slow'", respond: { status: 200, body: 'slow', delayMs: 500 } })
  await register(handle, fixed)
  let slowFinished = false
  const slow = handle(request('GET', '/slow')).then(reply => {
    slowFinished = true
    return reply
  })
  try {
    assert.equal(await started.promise, 500)
    assert.equal((await journal(handle, "url == '/slow'")).count, 1)
    assert.equal((await handle(request('GET', '/ok'))).body, 'ok')
    assert.equal(slowFinished, false)
  } finally {
    release.resolve()
  }
  assert.equal((await slow).body, 'slow')
})
