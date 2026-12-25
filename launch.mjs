import './runtime.mjs'
import { spawn, spawnSync } from 'node:child_process'
import { setTimeout as pause } from 'node:timers/promises'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isWindows, isMac, dataDir, findExecutable } from './paths.mjs'
const here = dirname(fileURLToPath(import.meta.url))
const port = Number(process.env.FORGE_PORT || 4387)
const url = 'http://127.0.0.1:' + port
async function ready() {
  try {
    const res = await fetch(url, { headers: { Connection: 'close' }, signal: AbortSignal.timeout(900) })
    if (!(await res.text()).includes('<title>Forge</title>'))
      throw Error('Порт ' + port + ' занят')
    return true
  } catch (e) {
    if (e.cause?.code === 'ECONNREFUSED') return false
    throw e
  }
}
if (process.argv.includes('--open-only')) {
  if (!(await ready())) throw Error('Forge не запущен. Нажмите «Запустить».')
  process.exit(0)
}
const restart = process.argv.includes('--restart')
if (restart || process.argv.includes('--stop')) {
  if (await ready()) {
    const r = await fetch(url + '/shutdown', {
      method: 'POST',
      headers: {
        Origin: url,
        Connection: 'close',
        'Content-Type': 'application/json',
        'X-Forge': '1',
      },
      body: '{}',
    })
    const result = await r.json()
    if (!r.ok) throw Error(result.error)
  }
  // Forge выключен — бот уходит вместе с ним. Отдельно его запускает telegram-start.bat.
  const bot = spawnSync(process.execPath, [join(here, 'telegram.mjs'), '--stop'], { stdio: 'inherit', windowsHide: true })
  if (bot.status !== 0) throw bot.error || Error('Не удалось остановить бота')
  if (!restart) process.exit(0)
  for (let i = 0; await ready(); i++) {
    if (i >= 30) throw Error('Сервер не завершил работу')
    await pause(100)
  }
}
async function start() {
  if (!(await ready())) {
    const child = spawn(process.execPath, ['server.mjs'], {
      windowsHide: true,
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, FORGE_PORT: String(port) },
    })
    child.unref()
    for (let count = 0; !(await ready()); count++) {
      if (count > 15) throw Error('Run node server.mjs to diagnose startup')
      await pause(150)
    }
  }
  // Telegram-бот поднимается вместе с Forge, если настроен. Второй экземпляр сам завершится.
  try {
    const dir = dataDir()
    const bot = JSON.parse(readFileSync(join(dir, 'telegram.json'), 'utf8'))
    if (bot.token && bot.owner)
      spawn(process.execPath, ['telegram.mjs'], {
        windowsHide: true,
        detached: true,
        stdio: 'ignore',
      }).unref()
  } catch {}
  if (!process.argv.includes('--no-browser')) {
    if (isWindows) {
      const browser = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        `$ErrorActionPreference='Stop'; Start-Process '${url}'`], { windowsHide: true })
      if (browser.status !== 0) throw Error('Откройте в браузере ' + url)
    } else {
      const program = isMac ? 'open' : findExecutable('xdg-open')
      if (!program) {
        console.log('Откройте в браузере ' + url)
        return
      }
      const browser = spawnSync(program, [url], { stdio: 'ignore' })
      if (browser.error || browser.status !== 0)
        console.log('Откройте в браузере ' + url)
    }
  }
}
await start()
