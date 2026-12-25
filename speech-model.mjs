// Скачивает модель голосового ввода (~490 МБ архив, ~640 МБ на диске) в папку данных Forge.
import { createWriteStream, mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { join, resolve } from 'node:path'
import { isWindows, dataDir, findExecutable } from './paths.mjs'
import { MODEL, MODEL_URL, modelReady } from './speech.mjs'

const root = join(dataDir(), 'models')
const target = join(root, MODEL)
if (modelReady(target)) {
  console.log('Модель уже установлена:', target)
  process.exit(0)
}
mkdirSync(root, { recursive: true })
const temp = mkdtempSync(join(root, '.download-'))
try {
  const res = await fetch(MODEL_URL)
  if (!res.ok) throw Error('HTTP ' + res.status)
  const total = Number(res.headers.get('content-length')) || 0
  let got = 0,
    shown = -1
  const body = Readable.fromWeb(res.body)
  body.on('data', (chunk) => {
    got += chunk.length
    const pct = total ? Math.floor((got / total) * 100) : -1
    if (pct !== shown && pct % 5 === 0) {
      shown = pct
      process.stdout.write(`\rЗагрузка ${pct}% (${(got / 2 ** 20).toFixed(0)} МБ)`)
    }
  })
  const archive = join(temp, 'model.tar.bz2')
  await pipeline(body, createWriteStream(archive))
  console.log('\nРаспаковка…')
  // Системный tar Windows: tar из Git принимает «C:» за адрес удалённой машины.
  if (!isWindows && !findExecutable('bzip2'))
    throw Error('Не найдена программа bzip2. Установите её: sudo apt install bzip2')
  const tar = isWindows
    ? join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
    : 'tar'
  execFileSync(tar, ['-xjf', archive, '-C', temp], { stdio: 'inherit', windowsHide: true })
  const unpacked = join(temp, MODEL_URL.split('/').pop().replace('.tar.bz2', ''))
  if (!modelReady(unpacked)) throw Error('В архиве нет файлов модели')
  rmSync(target, { recursive: true, force: true })
  renameSync(unpacked, target)
  console.log('Готово:', target)
} finally {
  rmSync(temp, { recursive: true, force: true })
}
