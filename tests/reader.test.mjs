import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { createReader } from '../reader.mjs'

test('invalid input does not start the reader', () => {
  const reader = createReader('.')
  for (const text of [null, '', '  ', 'a'.repeat(361)])
    assert.throws(() => reader.speak(text))
  assert.equal(reader.running(), false)
})

const root = join(process.env.FORGE_DATA || join(process.env.LOCALAPPDATA || '.', 'Forge'), 'models')
const installed = existsSync(join(root, 'vits-piper-ru_RU-irina-medium', 'ru_RU-irina-medium.onnx'))
test('local reader returns speech and exits after idle timeout', {
  skip: process.platform !== 'win32' || !installed,
}, async t => {
  const reader = createReader(root, 100)
  t.after(() => reader.stop())
  assert.equal(reader.running(), false)
  const pending = reader.speak('Проверка чтения.')
  assert.equal(reader.running(), true)
  const { rate, pcm } = await pending
  assert.equal(rate, 22050)
  const bytes = Buffer.from(pcm,'base64')
  assert.ok(bytes.length > 1000 && bytes.some(v => v !== 0))
  await wait(300)
  assert.equal(reader.running(), false)
})
