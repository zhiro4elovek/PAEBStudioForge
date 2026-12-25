import { createRequire } from 'node:module'
const tts = process.platform === 'win32' ? 'forge-tts-win' : 'forge-tts-linux'
const sherpa = createRequire(import.meta.url)(tts + '/sherpa-onnx.node')
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { findExecutable } from './paths.mjs'

const root = process.argv[2]
const name = 'vits-piper-ru_RU-irina-medium'
const dir = join(root, name)
const model = join(dir, 'ru_RU-irina-medium.onnx')
process.on('disconnect', () => process.exit())

async function install() {
  mkdirSync(root, { recursive: true })
  const tmp = mkdtempSync(join(root, '.irina-'))
  try {
    const url = 'https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/' + name + '.tar.bz2'
    const res = await fetch(url, { signal: AbortSignal.timeout(180000) })
    if (!res.ok) throw Error('HTTP ' + res.status)
    const data = Buffer.from(await res.arrayBuffer())
    if (createHash('sha256').update(data).digest('hex') !== '1fc0f54e5e084fe287c07909f2f6e0ba6d857864cf800e3ab80286a4e8233008')
      throw Error('Контрольная сумма архива не совпадает')
    const file = join(tmp, 'voice.tar.bz2')
    writeFileSync(file, data)
    if (process.platform !== 'win32' && !findExecutable('bzip2'))
      throw Error('Не найдена программа bzip2. Установите её: sudo apt install bzip2')
    execFileSync('tar', ['-xf', file, '-C', tmp], { windowsHide: true })
    if (!existsSync(model)) renameSync(join(tmp, name), dir)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

async function load() {
  if (!existsSync(model)) await install()
  return sherpa.createOfflineTts({ model: { numThreads: 2, provider: 'cpu',
    vits: { model, tokens: join(dir, 'tokens.txt'), dataDir: join(dir, 'espeak-ng-data') }
  } })
}
const ready = load()
ready.catch(e => process.send({ error: 'Не удалось загрузить голос Ирина. ' + e.message }))
process.on('message', async ({ id, text }) => {
  try {
    const tts = await ready
    const { samples, sampleRate } = sherpa.offlineTtsGenerate(tts, { text, sid: 0, speed: 1 })
    const pcm = Buffer.alloc(samples.length * 2)
    for (let i = 0; i < samples.length; i++)
      pcm.writeInt16LE(Math.round(Math.min(1, Math.max(-1, samples[i])) * 32767), i * 2)
    process.send({ id, audio: { rate: sampleRate, pcm: pcm.toString('base64') } })
  } catch (e) {
    process.send({ id, error: 'Ошибка чтения. ' + e.message })
  }
})
