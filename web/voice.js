// Запись с микрофона для голосового ввода. Браузер пишет сжатый звук, после остановки
// он пересчитывается в 16 кГц моно 16 бит и уходит на сервер одним запросом.
const RATE = 16000
// Ниже этого пика запись считается тишиной: микрофон не передаёт звук.
const SILENT = 10 ** (-50 / 20)

// Сырой звук без обработки браузера: эхоподавление и шумодав на виртуальных
// устройствах (Voicemeeter и подобных) могут вырезать речь целиком.
async function open(deviceId) {
  const audio = {
    channelCount: 1,
    echoCancellation: false,
    noiseSuppression: false,
    autoGainControl: false,
  }
  if (deviceId && deviceId !== 'default')
    try {
      return await navigator.mediaDevices.getUserMedia({
        audio: { ...audio, deviceId: { exact: deviceId } },
      })
    } catch (e) {
      if (!['OverconstrainedError', 'NotFoundError', 'NotReadableError'].includes(e.name)) throw e
    }
  return navigator.mediaDevices.getUserMedia({ audio })
}

// Уровень сигнала 0…1 по шкале −60…0 дБ.
function analyse(stream) {
  const ctx = new AudioContext(),
    node = ctx.createAnalyser(),
    buf = new Float32Array(1024)
  node.fftSize = 1024
  ctx.createMediaStreamSource(stream).connect(node)
  return {
    ctx,
    level() {
      node.getFloatTimeDomainData(buf)
      let peak = 0
      for (const v of buf) peak = Math.max(peak, Math.abs(v))
      return Math.max(0, Math.min(1, 1 + Math.log10(peak || 1e-9) / 3))
    },
  }
}

export async function inputs() {
  return (await navigator.mediaDevices.enumerateDevices()).filter(
    (d) => d.kind === 'audioinput' && d.deviceId !== 'communications',
  )
}

// Живой уровень для окна выбора микрофона.
export async function meter(deviceId) {
  const stream = await open(deviceId),
    a = analyse(stream)
  return {
    label: stream.getAudioTracks()[0]?.label || '',
    level: a.level,
    close() {
      stream.getTracks().forEach((t) => t.stop())
      a.ctx.close()
    },
  }
}

export async function record(deviceId) {
  const stream = await open(deviceId)
  let rec
  try {
    rec = new MediaRecorder(stream)
  } catch (e) {
    stream.getTracks().forEach((t) => t.stop())
    throw e
  }
  const a = analyse(stream)
  const chunks = []
  rec.ondataavailable = (e) => e.data.size && chunks.push(e.data)
  const done = new Promise((resolve) => (rec.onstop = resolve))
  const release = () => stream.getTracks().forEach((t) => t.stop())
  rec.start(1000)
  return {
    started: Date.now(),
    label: stream.getAudioTracks()[0]?.label || 'микрофон',
    level: a.level,
    cancel() {
      if (rec.state !== 'inactive') rec.stop()
      release()
      a.ctx.close()
    },
    async stop() {
      if (rec.state !== 'inactive') rec.stop()
      await done
      release()
      try {
        return await pcm(a.ctx, new Blob(chunks, { type: rec.mimeType }))
      } finally {
        a.ctx.close()
      }
    },
  }
}

async function pcm(ctx, blob) {
  if (!blob.size) return { pcm: '', silent: true }
  const audio = await ctx.decodeAudioData(await blob.arrayBuffer())
  const length = Math.ceil(audio.duration * RATE)
  if (!length) return { pcm: '', silent: true }
  const off = new OfflineAudioContext(1, length, RATE)
  const source = off.createBufferSource()
  source.buffer = audio
  source.connect(off.destination)
  source.start()
  const data = (await off.startRendering()).getChannelData(0)
  const ints = new Int16Array(data.length)
  let peak = 0
  for (let i = 0; i < data.length; i++) {
    const v = Math.max(-1, Math.min(1, data[i]))
    peak = Math.max(peak, Math.abs(v))
    ints[i] = v * 0x7fff
  }
  if (peak < SILENT) return { pcm: '', silent: true }
  const url = await new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result)
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(new Blob([ints.buffer]))
  })
  return { pcm: url.slice(url.indexOf(',') + 1), silent: false }
}
