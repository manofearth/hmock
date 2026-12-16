import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readPort } from '../src/cli.ts'

test('uses the CLI port, then PORT, then an OS-assigned port', () => {
  assert.equal(readPort(['--port', '8080'], '9000'), 8080)
  assert.equal(readPort(['--port=65535']), 65535)
  assert.equal(readPort(['--port', '0'], '9000'), 0)
  assert.equal(readPort([], '9000'), 9000)
  assert.equal(readPort([], ''), 0)
  assert.equal(readPort([]), 0)
})

test('rejects invalid ports and incomplete options before listening', () => {
  for (const value of ['65536', '-1', '1.5', '0x10', 'abc']) {
    assert.throws(() => readPort([`--port=${value}`]), /Invalid port/)
    assert.throws(() => readPort([], value), /Invalid port/)
  }
  assert.throws(() => readPort(['--port='], '9000'), /Invalid port/)
  assert.throws(() => readPort(['--port']))
  assert.throws(() => readPort(['--prot', '8080']))
})
