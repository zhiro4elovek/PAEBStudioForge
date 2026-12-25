// Голосовой ввод: Parakeet TDT 0.6B v3 (sherpa-onnx) в отдельном процессе Node.
// Процесс запускается по первому нажатию микрофона и завершается после простоя,
// поэтому в остальное время распознавание не занимает ни памяти, ни процессора.
import { fork } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const RATE = 16000
export const MODEL = 'parakeet-tdt-0.6b-v3-int8'
export const MODEL_URL =
  'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8.tar.bz2'
export const MAX_SECONDS = 300
const FILES = ['encoder.int8.onnx', 'decoder.int8.onnx', 'joiner.int8.onnx', 'tokens.txt']

export const modelReady = (dir) => FILES.every((f) => existsSync(join(dir, f)))

// Длинную запись режем на куски до ~25 с по самому тихому месту, чтобы кодировщику
// не приходилось держать в памяти внимание на всю запись целиком.
export function split(samples, rate = RATE, max = 25, search = 5) {
  const parts = []
  const frame = Math.round(rate * 0.05)
  let start = 0
  while (samples.length - start > (max + search) * rate) {
    let best = start + max * rate,
      quiet = Infinity
    for (let at = start + (max - search) * rate; at + frame <= start + max * rate; at += frame) {
      let energy = 0
      for (let i = at; i < at + frame; i++) energy += samples[i] * samples[i]
      if (energy < quiet) {
        quiet = energy
        best = at + (frame >> 1)
      }
    }
    parts.push(samples.subarray(start, best))
    start = best
  }
  parts.push(samples.subarray(start))
  return parts
}

// Сколько грузилась модель в прошлый раз: по этому времени интерфейс показывает проценты.
const loadFile = (dir) => join(dir, '.load-ms')
function expectedLoad(dir) {
  try {
    const ms = Number(readFileSync(loadFile(dir), 'utf8'))
    if (ms > 0 && ms < 600000) return ms
  } catch {}
  return 3000
}

export function createSpeech({ dir, threads = 2, idle = 5 * 60 * 1000, onChange = () => {} }) {
  let child = null,
    ready = null,
    timer = null,
    seq = 0,
    status = { state: 'off' }
  const waiting = new Map()
  const set = (next) => {
    status = next
    onChange(status)
  }
  const fail = (err) => {
    for (const { reject } of waiting.values()) reject(err)
    waiting.clear()
  }
  function stop() {
    clearTimeout(timer)
    timer = null
    if (child) child.kill()
    child = ready = null
  }
  function touch() {
    clearTimeout(timer)
    timer = setTimeout(() => (waiting.size ? touch() : stop()), idle)
    timer.unref()
  }
  function start() {
    if (ready) {
      if (timer) touch()
      return ready
    }
    if (!modelReady(dir))
      return Promise.reject(
        Error('Модель распознавания не найдена. Выполни npm run speech-model в папке Forge'),
      )
    const proc = fork(new URL('./speech-worker.mjs', import.meta.url), [dir], {
      serialization: 'advanced',
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      windowsHide: true,
      env: { ...process.env, FORGE_STT_THREADS: String(threads) },
    })
    const began = Date.now()
    let log = ''
    proc.stderr.on('data', (d) => (log = (log + d).slice(-2000)))
    child = proc
    set({ state: 'loading', expected: expectedLoad(dir), since: began, elapsed: 0 })
    ready = new Promise((resolve, reject) => {
      proc.on('message', (m) => {
        if (m.ready) {
          const ms = Date.now() - began
          try {
            writeFileSync(loadFile(dir), String(ms))
          } catch {}
          if (child === proc) set({ state: 'ready' })
          return resolve()
        }
        if (m.fatal) return reject(Error(m.fatal))
        const job = waiting.get(m.id)
        if (!job) return
        waiting.delete(m.id)
        if (m.error) job.reject(Error(m.error))
        else job.resolve(m.text)
      })
      proc.on('exit', (code) => {
        const err = Error(
          'Распознавание остановилось' + (code ? ` (код ${code})` : '') + (log.trim() ? ': ' + log.trim().split('\n').pop() : ''),
        )
        reject(err)
        fail(err)
        if (child === proc) {
          clearTimeout(timer)
          child = ready = null
          set({ state: 'off' })
        }
      })
    })
    // Отсчёт простоя начинается только после загрузки модели.
    ready.then(() => child === proc && touch(), () => {})
    return ready
  }
  async function transcribe(pcm) {
    await start()
    const proc = child,
      id = ++seq
    if (!proc) throw Error('Распознавание остановилось, попробуй ещё раз')
    const text = await new Promise((resolve, reject) => {
      waiting.set(id, { resolve, reject })
      proc.send({ id, pcm })
    })
    touch()
    return text
  }
  // Для страницы, открытой посреди загрузки: сколько уже прошло.
  const current = () =>
    status.state === 'loading' ? { ...status, elapsed: Date.now() - status.since } : status
  return { warm: start, transcribe, stop, status: current, running: () => !!child }
}
