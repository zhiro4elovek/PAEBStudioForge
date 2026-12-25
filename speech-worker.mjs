// Дочерний процесс распознавания речи. Синхронный decode() не блокирует сервер Forge.
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { RATE, split } from './speech.mjs'

const dir = process.argv[2]
process.on('disconnect', () => process.exit(0))
let recognizer
try {
  const sherpa = createRequire(import.meta.url)('sherpa-onnx-node')
  recognizer = new sherpa.OfflineRecognizer({
    featConfig: { sampleRate: RATE, featureDim: 80 },
    modelConfig: {
      transducer: {
        encoder: join(dir, 'encoder.int8.onnx'),
        decoder: join(dir, 'decoder.int8.onnx'),
        joiner: join(dir, 'joiner.int8.onnx'),
      },
      tokens: join(dir, 'tokens.txt'),
      numThreads: Math.max(1, Number(process.env.FORGE_STT_THREADS) || 2),
      provider: 'cpu',
      modelType: 'nemo_transducer',
      debug: 0,
    },
  })
} catch (e) {
  process.send({ fatal: 'Не удалось загрузить распознавание: ' + e.message })
  process.exit(1)
}
process.send({ ready: true })

function recognize(samples) {
  const stream = recognizer.createStream()
  stream.acceptWaveform({ samples, sampleRate: RATE })
  recognizer.decode(stream)
  return recognizer.getResult(stream).text.trim()
}
process.on('message', ({ id, pcm }) => {
  try {
    const bytes = new Uint8Array(pcm)
    const ints = new Int16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >> 1)
    const samples = new Float32Array(ints.length)
    for (let i = 0; i < ints.length; i++) samples[i] = ints[i] / 32768
    const text = split(samples).map(recognize).filter(Boolean).join(' ')
    process.send({ id, text })
  } catch (e) {
    process.send({ id, error: e.message })
  }
})
