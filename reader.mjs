import { fork } from 'node:child_process'

export function createReader(root, idle = 300000) {
  let worker, timer, serial = 0
  const jobs = new Map()
  function stop(error = Error('Процесс чтения остановлен')) {
    clearTimeout(timer)
    worker?.kill()
    worker = null
    for (const job of jobs.values()) job.reject(error)
    jobs.clear()
  }
  function speak(text) {
    if (typeof text !== 'string' || text.length > 360 || !text.trim())
      throw Error('Нужен текст до 360 символов')
    if (jobs.size >= 6) throw Error('Очередь чтения заполнена')
    if (!worker) {
      const child = worker = fork(new URL('./reader-worker.mjs', import.meta.url), [root], {
        execArgv: [], windowsHide: true,
      })
      child.on('error', e => { if (child === worker) stop(e) })
      child.on('exit', () => { if (child === worker) stop() })
      child.on('message', ({ id, error, audio }) => {
        if (child !== worker) return
        if (error) return stop(Error(error))
        jobs.get(id)?.resolve(audio)
        jobs.delete(id)
        if (!jobs.size) {
          clearTimeout(timer)
          timer = setTimeout(stop, idle)
        }
      })
    }
    clearTimeout(timer)
    timer = setTimeout(() => stop(Error('Превышено время подготовки речи')), 240000)
    return new Promise((resolve, reject) => {
      const id = ++serial
      jobs.set(id, { resolve, reject })
      worker.send({ id, text })
    })
  }
  return { speak, stop, running: () => !!worker }
}
