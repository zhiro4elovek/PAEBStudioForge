import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createSpeech, modelReady, split, MODEL, RATE } from '../speech.mjs'

test('split cuts long audio at the quietest frame and keeps every sample', () => {
  const samples = new Float32Array(RATE * 70).fill(0.5)
  samples.fill(0, RATE * 22, RATE * 22 + 800)
  const parts = split(samples)
  assert.ok(parts.length >= 2)
  assert.equal(parts.reduce((n, p) => n + p.length, 0), samples.length)
  assert.ok(Math.abs(parts[0].length - (RATE * 22 + 400)) <= 400)
  assert.ok(parts.every((p) => p.length <= RATE * 30))
  assert.equal(split(new Float32Array(RATE * 29)).length, 1)
})

const dir = join(process.env.FORGE_DATA || join(process.env.LOCALAPPDATA, 'Forge'), 'models', MODEL)
test('worker transcribes the bundled English sample', { skip: !modelReady(dir) && 'модель не установлена' }, async () => {
  // Образец из архива модели записан в 24 кГц: переводим в 16 кГц, как это делает браузер.
  const wav = readFileSync(join(dir, 'test_wavs', 'en.wav'))
  const rate = wav.readUInt32LE(24),
    start = wav.indexOf('data') + 8
  const src = new Int16Array(wav.buffer.slice(wav.byteOffset + start, wav.byteOffset + wav.length - ((wav.length - start) % 2)))
  const pcm = new Int16Array(Math.floor((src.length * RATE) / rate))
  for (let i = 0; i < pcm.length; i++) {
    const at = (i * rate) / RATE,
      j = Math.floor(at),
      k = Math.min(j + 1, src.length - 1)
    pcm[i] = src[j] + (src[k] - src[j]) * (at - j)
  }
  const speech = createSpeech({ dir, idle: 60000 })
  try {
    await speech.warm()
    const text = await speech.transcribe(Buffer.from(pcm.buffer))
    console.log('    ->', text)
    assert.match(text.toLowerCase(), /\w{3,}/)
    assert.equal(await speech.transcribe(Buffer.alloc(RATE * 2)), '')
    assert.ok(speech.running())
  } finally {
    speech.stop()
  }
  assert.ok(!speech.running())
})

test('idle worker exits by itself', { skip: !modelReady(dir) && 'модель не установлена' }, async () => {
  const speech = createSpeech({ dir, idle: 300 })
  await speech.warm()
  assert.ok(speech.running())
  await new Promise((r) => setTimeout(r, 800))
  assert.ok(!speech.running())
})
