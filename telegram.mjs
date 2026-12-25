import './runtime.mjs'
// Telegram-бот: пульт Forge с телефона.
// Бот работает на этом ПК рядом с Forge и сам опрашивает Telegram (long polling),
// поэтому порт Forge остаётся закрытым для сети. Отвечает только владельцу.
//
//   node telegram.mjs --setup   настройка: токен, привязка аккаунта, автозапуск
//   node telegram.mjs           запуск (второй экземпляр завершается, если бот не старее файла)
//   node telegram.mjs --start   запуск в фоне без окна (telegram-start.bat)
//   node telegram.mjs --stop    остановка запущенного бота
import { spawn } from 'node:child_process'
import { createServer, connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isWindows, dataDir, autostartFile } from './paths.mjs'
import { randomUUID, randomInt } from 'node:crypto'
import { createInterface } from 'node:readline/promises'
import { setTimeout as pause } from 'node:timers/promises'
import {
  readFileSync,
  writeFileSync,
  renameSync,
  mkdirSync,
  appendFileSync,
  statSync,
  rmSync,
  existsSync,
} from 'node:fs'

const here = dirname(fileURLToPath(import.meta.url))
const port = Number(process.env.FORGE_PORT || 4387)
const forge = 'http://127.0.0.1:' + port
const dir = dataDir()
const configFile = join(dir, 'telegram.json')
const logFile = join(dir, 'telegram.log')
const api = (process.env.FORGE_TELEGRAM_API || 'https://api.telegram.org').replace(/\/+$/, '')
const pipe = isWindows
  ? '\\\\.\\pipe\\forge-telegram-' + port
  : join(tmpdir(), 'forge-telegram-' + port + '.sock')
const LIMIT = 3500 // сырой текст одного сообщения, с запасом до 4096 после разметки
const EDIT_GAP = 1500
const STALE = 15 * 60 * 1000
const PAGE = 8
const ECHO_TTL = 3 * 60 * 1000
mkdirSync(dir, { recursive: true })

let config = {}
try {
  config = JSON.parse(readFileSync(configFile, 'utf8'))
} catch {}
function save() {
  const tmp = configFile + '.tmp'
  writeFileSync(tmp, JSON.stringify(config, null, 2))
  renameSync(tmp, configFile)
}
function log(...args) {
  let line = new Date().toISOString() + ' ' + args.map((a) => (a instanceof Error ? a.stack || a.message : typeof a === 'string' ? a : JSON.stringify(a))).join(' ')
  if (config.token) line = line.split(config.token).join('<token>')
  try {
    if (statSync(logFile, { throwIfNoEntry: false })?.size > 2 * 1024 * 1024)
      renameSync(logFile, logFile + '.old')
    appendFileSync(logFile, line + '\n')
  } catch {}
  if (process.stdout.isTTY) console.log(line)
}

// ---------- Telegram ----------
async function tg(method, body = {}, { form, timeout = 30000 } = {}) {
  for (let attempt = 0; ; attempt++) {
    let r
    try {
      const res = await fetch(`${api}/bot${config.token}/${method}`, {
        method: 'POST',
        ...(form
          ? { body: form }
          : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(timeout),
      })
      r = await res.json()
    } catch (e) {
      if (attempt >= 2 || method === 'getUpdates') throw Error('Telegram недоступен: ' + (e.cause?.code || e.message))
      await pause(1500 * (attempt + 1))
      continue
    }
    if (r.ok) return r.result
    if (r.error_code === 429 && attempt < 4) {
      await pause((r.parameters?.retry_after ?? 1) * 1000 + 200)
      continue
    }
    const err = Error(r.description || 'Ошибка Telegram')
    err.code = r.error_code
    throw err
  }
}
async function download(fileId) {
  const f = await tg('getFile', { file_id: fileId })
  const res = await fetch(`${api}/file/bot${config.token}/${f.file_path}`, {
    signal: AbortSignal.timeout(120000),
  })
  if (!res.ok) throw Error('Не удалось скачать файл из Telegram')
  return Buffer.from(await res.arrayBuffer())
}

// Все отправки в чат идут по очереди, чтобы сообщения не перемешивались.
let queue = Promise.resolve()
function enqueue(fn) {
  const p = queue.then(fn)
  queue = p.catch((e) => log('send', e))
  return p
}
const chat = () => config.owner
async function sendRaw(text, { html, silent, markup } = {}) {
  const body = {
    chat_id: chat(),
    text,
    disable_notification: !!silent,
    link_preview_options: { is_disabled: true },
  }
  if (html) body.parse_mode = 'HTML'
  if (markup) body.reply_markup = markup
  return tg('sendMessage', body)
}
// HTML с откатом на простой текст, если Telegram не принял разметку.
async function send(text, opts = {}) {
  text = clip(text)
  try {
    return await sendRaw(opts.html ? opts.html : text, { ...opts, html: !!opts.html })
  } catch (e) {
    if (!opts.html || e.code !== 400) throw e
    return sendRaw(text, { ...opts, html: false })
  }
}
const say = (text, opts) => enqueue(() => send(text, opts))
async function edit(id, text, opts = {}) {
  text = clip(text)
  const body = { chat_id: chat(), message_id: id, link_preview_options: { is_disabled: true } }
  try {
    try {
      await tg('editMessageText', opts.html ? { ...body, text: opts.html, parse_mode: 'HTML' } : { ...body, text })
    } catch (e) {
      if (!opts.html || e.code !== 400 || /not modified/.test(e.message)) throw e
      await tg('editMessageText', { ...body, text })
    }
  } catch (e) {
    if (/not modified/.test(e.message)) return id
    if (/not found|can't be edited/.test(e.message)) return (await send(text, { silent: true })).message_id
    throw e
  }
  return id
}
const clip = (t) => (t.length > 4096 ? t.slice(0, 4090) + '…' : t) || '…'

// ---------- Разметка: markdown агента → HTML Telegram ----------
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const fenceRe = /^\s*```\s*([\w+#.-]*)/
function fences(text, open) {
  for (const line of text.split('\n')) if (fenceRe.test(line)) open = !open
  return open
}
export function html(md, open = false) {
  let out = [],
    code = open ? [] : null,
    lang = ''
  const pre = (t) =>
    lang ? `<pre><code class="language-${esc(lang)}">${esc(t)}</code></pre>` : `<pre>${esc(t)}</pre>`
  for (const line of md.split('\n')) {
    const fence = fenceRe.exec(line)
    if (fence) {
      if (code === null) {
        code = []
        lang = fence[1]
      } else {
        out.push(pre(code.join('\n')))
        code = null
        lang = ''
      }
      continue
    }
    if (code !== null) code.push(line)
    else out.push(block(line))
  }
  if (code !== null) out.push(pre(code.join('\n')))
  return out.join('\n').trim()
}
function block(line) {
  const h = /^\s{0,3}#{1,6}\s+(.*)$/.exec(line)
  if (h) return '<b>' + spans(h[1].replace(/\*\*/g, '')) + '</b>'
  if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) return '──────────'
  const q = /^\s*>\s?(.*)$/.exec(line)
  if (q) return '┃ <i>' + spans(q[1]) + '</i>'
  return spans(line.replace(/^(\s*)[-*+]\s+/, '$1• '))
}
function spans(s) {
  return s
    .split(/(`[^`\n]+`)/)
    .map((p, i) => (i % 2 ? '<code>' + esc(p.slice(1, -1)) + '</code>' : styles(esc(p))))
    .join('')
}
function styles(s) {
  return s
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, (_, t, u) => `<a href="${u.replace(/"/g, '&quot;')}">${t}</a>`)
    .replace(/\*\*(?=\S)(.+?)(?<=\S)\*\*/g, '<b>$1</b>')
    .replace(/(^|[^\w*])\*(?=[^\s*])([^*]+?)(?<=\S)\*(?![\w*])/g, '$1<i>$2</i>')
    .replace(/~~(?=\S)(.+?)(?<=\S)~~/g, '<s>$1</s>')
}
// Деление длинного ответа: границы прошлых частей не сдвигаются при дописывании.
export function chunks(text, limit = LIMIT) {
  const out = []
  let start = 0
  while (text.length - start > limit) {
    const w = text.slice(start, start + limit)
    let cut = w.lastIndexOf('\n\n')
    if (cut < limit / 2) cut = w.lastIndexOf('\n')
    if (cut < limit / 2) cut = w.lastIndexOf(' ')
    if (cut < limit / 2) cut = limit
    out.push(text.slice(start, start + cut))
    start += cut
  }
  out.push(text.slice(start))
  return out
}

// ---------- Forge ----------
async function call(action, b = {}) {
  const res = await fetch(forge + '/' + action, {
    method: 'POST',
    headers: { Origin: forge, 'Content-Type': 'application/json', 'X-Forge': '1' },
    body: JSON.stringify(b),
  })
  const data = await res.json()
  if (!res.ok) throw Error(data.error || 'Ошибка Forge')
  return data
}
async function alive() {
  try {
    const res = await fetch(forge, { signal: AbortSignal.timeout(1500) })
    return (await res.text()).includes('<title>Forge</title>')
  } catch {
    return false
  }
}
let starting = null
// Запрос с телефона поднимает Forge, если его выключили или ПК перезагрузился.
async function ensureForge() {
  if (await alive()) return
  starting ??= (async () => {
    await say('Forge не запущен, запускаю…', { silent: true })
    spawn(process.execPath, [join(here, 'launch.mjs'), '--no-browser'], {
      cwd: here,
      windowsHide: true,
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, FORGE_PORT: String(port) },
    }).unref()
    for (let i = 0; i < 60; i++) {
      await pause(500)
      if (await alive()) return
    }
    throw Error('Forge не запустился. Проверь компьютер: node server.mjs покажет причину')
  })().finally(() => (starting = null))
  await starting
}

let state = { projects: [], sessions: [], models: [] }
const statuses = new Map()
// Переключатель в окне Forge: пока ты за компьютером, бот сам ничего не присылает.
// Ход, начатый с телефона, всё равно отвечает в Telegram, пока в эту сессию не напишут с компьютера.
let push = true
const phone = new Set()
const quiet = (sid) => !push && !phone.has(sid)
const PUSH_ON = '📱 Результаты снова приходят в Telegram'
const PUSH_OFF = '🖥 Ты за компьютером: результаты в Telegram не приходят, кроме ответов на сообщения отсюда.\n/push — включить снова'
let synced = false
async function sync() {
  state = await call('state')
  push = state.telegram?.push !== false
  for (const s of state.sessions) {
    const before = statuses.get(s.id)
    statuses.set(s.id, s.status)
    if (!synced || before !== 'running' || s.status === 'running') continue
    finished(s).catch((e) => log('finished', e))
  }
  synced = true
}
let syncTimer
function resync() {
  clearTimeout(syncTimer)
  syncTimer = setTimeout(() => sync().catch((e) => log('sync', e)), 250)
}
const session = (id) => state.sessions.find((s) => s.id === id)
const projectOf = (s) => state.projects.find((p) => p.id === s?.project)
const describe = (s) =>
  [s.agent, s.model || 'модель по умолчанию', s.effort, projectOf(s)?.name].filter(Boolean).join(' · ')

// Поток событий Forge: новые строки чата, дописывание ответа, смена статусов.
async function events() {
  for (;;) {
    try {
      const res = await fetch(forge + '/events', {
        headers: { 'sec-fetch-site': 'same-origin', Accept: 'text/event-stream' },
      })
      if (!res.ok) throw Error('HTTP ' + res.status)
      log('Подключён к Forge')
      const decoder = new TextDecoder()
      let buf = ''
      for await (const part of res.body) {
        buf += decoder.decode(part, { stream: true })
        let at
        while ((at = buf.indexOf('\n\n')) >= 0) {
          const line = buf.slice(0, at)
          buf = buf.slice(at + 2)
          if (!line.startsWith('data: ')) continue
          try {
            onEvent(JSON.parse(line.slice(6)))
          } catch (e) {
            log('event', e)
          }
        }
      }
    } catch {}
    synced = false
    await pause(3000)
  }
}

// ---------- Живой показ текущей сессии ----------
let view = null // { sid, entries: Map(rowId → entry), progress }
const echoes = new Map()
function remember(text) {
  const now = Date.now()
  for (const [k, t] of echoes) if (now - t > ECHO_TTL) echoes.delete(k)
  echoes.set(text.trim(), now)
}
function entry(kind, text = '') {
  return { kind, text, sent: [], at: 0, timer: null, final: false }
}
function schedule(e) {
  if (e.timer) return
  e.timer = setTimeout(() => flush(e), Math.max(0, e.at + EDIT_GAP - Date.now()))
}
function finalize(e) {
  if (e.final) return
  e.final = true
  clearTimeout(e.timer)
  flush(e)
}
function flush(e) {
  e.timer = null
  return enqueue(async () => {
    const parts = e.kind === 'answer' ? chunks(e.text) : [e.text]
    let open = false
    for (let i = 0; i < parts.length; i++) {
      const raw = parts[i].replace(/^\n+/, '')
      const last = i === parts.length - 1
      const rich = e.kind === 'answer' && (e.final || !last)
      const text = raw + (last && !e.final && e.kind === 'answer' ? ' ▍' : '')
      const markup = rich ? html(raw, open) : undefined
      open = fences(parts[i], open)
      if (!raw.trim()) continue
      const key = (markup ?? '') + '\u0000' + text
      const sent = e.sent[i]
      if (sent?.key === key) continue
      if (!sent) {
        const m = await send(text, { html: markup, silent: !(e.loud && i === 0) })
        e.sent[i] = { id: m.message_id, key }
      } else {
        sent.id = await edit(sent.id, text, { html: markup })
        sent.key = key
      }
    }
    e.at = Date.now()
  })
}
function closeView() {
  if (!view) return
  for (const e of view.entries.values()) finalize(e)
  if (view.progress) finalize(view.progress)
  view = null
}
function onEvent(d) {
  if (d.telegramPush !== undefined) {
    const was = push
    push = d.telegramPush
    if (push && !was) say(PUSH_ON, { silent: true }).catch((e) => log('push', e))
    return
  }
  if (d.refresh) return resync()
  // Сообщение, набранное на компьютере, возвращает сессию под общий переключатель.
  if (d.sid && d.row?.role === 'user' && !echoes.has((d.row.body || '').trim())) phone.delete(d.sid)
  if (!d.sid || !view || d.sid !== view.sid || quiet(d.sid)) return
  if (d.row) return onRow(d.row)
  if (d.delta !== undefined && config.verbose) {
    const e = view.entries.get(d.id)
    if (e) {
      e.text += d.delta
      return schedule(e)
    }
    // Подключились посреди ответа: берём уже написанное из истории.
    const sid = view.sid
    call('history', { id: sid })
      .then((rows) => {
        const r = rows.find((x) => x.id === d.id)
        if (r && view?.sid === sid && !view.entries.has(d.id)) onRow(r)
      })
      .catch((e) => log('history', e))
  }
}
function echo(r) {
  const body = (r.body || '').trim()
  if (echoes.has(body)) return echoes.delete(body)
  return say('🖥 ' + (body || 'Скриншот'), { silent: true })
}
function onRow(r) {
  // Обычный режим: ход работы не показывается, итог придёт в конце хода.
  if (!config.verbose) {
    if (r.role === 'error') return say('⚠️ ' + r.body)
    if (r.role === 'user') return echo(r)
    return
  }
  for (const e of view.entries.values()) finalize(e)
  view.entries.clear()
  if (r.role === 'assistant') {
    if (view.progress) finalize(view.progress)
    view.progress = null
    const e = entry('answer', r.body)
    view.entries.set(r.id, e)
    return schedule(e)
  }
  if (r.role === 'tool') {
    const [head, ...rest] = r.body.split('\n')
    const name = head.split('\u001f')[0]
    const detail = rest.find((l) => l.trim())?.trim().slice(0, 140) || ''
    const p = (view.progress ??= Object.assign(entry('progress'), { count: 0 }))
    p.count++
    p.text = `🔧 ${p.count} · ${name}${detail ? '\n' + detail : ''}`
    return schedule(p)
  }
  if (view.progress) finalize(view.progress)
  view.progress = null
  if (r.role === 'media') return sendMedia(r).catch((e) => log('media', e))
  if (r.role === 'error') return say('⚠️ ' + r.body)
  if (r.role === 'user') return echo(r)
}
async function sendMedia(r) {
  const m = JSON.parse(r.body)
  const res = await fetch(forge + '/media/' + m.id, { headers: { 'sec-fetch-site': 'same-origin' } })
  if (!res.ok) return
  const size = Number(res.headers.get('content-length') || 0)
  if (size > 49 * 1024 * 1024) {
    await res.body?.cancel()
    return say(`📎 ${m.name}: файл больше 50 МБ, открой его на компьютере`, { silent: true })
  }
  const buf = Buffer.from(await res.arrayBuffer())
  const kind =
    /^image\/(png|jpeg|webp|bmp)$/.test(m.mime) && buf.length < 10 * 1024 * 1024
      ? ['sendPhoto', 'photo']
      : m.mime === 'image/gif'
        ? ['sendAnimation', 'animation']
        : m.mime === 'video/mp4'
          ? ['sendVideo', 'video']
          : /^audio\/(mpeg|mp4)$/.test(m.mime)
            ? ['sendAudio', 'audio']
            : ['sendDocument', 'document']
  const upload = (method, field) => {
    const form = new FormData()
    form.append('chat_id', String(chat()))
    form.append('disable_notification', 'true')
    form.append(field, new Blob([buf], { type: m.mime }), m.name)
    return tg(method, {}, { form, timeout: 180000 })
  }
  await enqueue(async () => {
    try {
      await upload(...kind)
    } catch (e) {
      if (kind[0] === 'sendDocument') throw e
      await upload('sendDocument', 'document')
    }
  })
}
// Итог хода: ответ агента после последнего вызова инструмента и медиа этого хода.
export function outcome(rows) {
  const turn = rows.slice(rows.findLastIndex((r) => r.role === 'user') + 1)
  const text = []
  for (let i = turn.length - 1; i >= 0; i--) {
    const r = turn[i]
    if (r.role === 'assistant') text.unshift(r.body)
    else if (r.role !== 'media' && r.role !== 'error') break
  }
  return { text: text.join('\n\n').trim(), media: turn.filter((r) => r.role === 'media') }
}
async function report(s, rows) {
  const { text, media } = outcome(rows)
  if (text) {
    const e = Object.assign(entry('answer', text), { final: true, loud: true })
    await flush(e)
  }
  for (const r of media) await sendMedia(r).catch((e) => log('media', e))
  if (s.status !== 'done') await say('❌ Завершено с ошибкой')
  else if (!text) await say('✅ Готово')
}
async function finished(s) {
  if (view?.sid === s.id) {
    closeView()
    view = { sid: s.id, entries: new Map(), progress: null }
    if (quiet(s.id)) return
    if (!config.verbose) return report(s, await call('history', { id: s.id }))
    await say(s.status === 'done' ? '✅ Готово' : '❌ Завершено с ошибкой')
    return
  }
  if (config.notify === false || quiet(s.id)) return
  const { text } = outcome(await call('history', { id: s.id }))
  const head = `${s.status === 'done' ? '✅' : '❌'} «${s.title}» ${s.status === 'done' ? 'готово' : 'ошибка'}\n${describe(s)}`
  const preview = text ? short(text, 600) : ''
  await say(head + (preview ? '\n\n' + preview : ''), {
    html: esc(head) + (preview ? '\n\n' + html(preview) : ''),
    markup: { inline_keyboard: [[{ text: 'Открыть', callback_data: 'o:' + s.id }]] },
  })
}

// ---------- Команды ----------
const keyboard = {
  keyboard: [[{ text: '📋 Сессии' }, { text: '➕ Новая' }, { text: '⏹ Стоп' }]],
  resize_keyboard: true,
  is_persistent: true,
}
const help = `Forge на связи.

Просто пиши — сообщение уйдёт в текущую сессию. Пока агент работает, сообщение станет уточнением. В конце хода придёт итоговый ответ без промежуточных шагов.
Фото уходят как скриншоты, голосовые распознаются локально.

/sessions — список сессий
/new — новая сессия
/stop — остановить агента
/last — последний ответ ещё раз
/status — что сейчас работает
/model [id] [effort] — модель текущей сессии (default — по умолчанию)
/notify — уведомления о других сессиях вкл/выкл
/verbose — показывать ход работы в реальном времени вкл/выкл
/push — результаты в Telegram вкл/выкл (то же, что кнопка в окне Forge)
Другие команды со слешем (/review, /compact…) уходят агенту.`
const commands = {
  start: () => say(help, { markup: keyboard }),
  help: () => say(help, { markup: keyboard }),
  sessions: () => list(0),
  new: () => chooseProject(),
  stop: () => stop(),
  last: () => last(),
  status: () => status(),
  model: (arg) => model(arg),
  notify: async () => {
    config.notify = config.notify === false
    save()
    await say(config.notify ? '🔔 Уведомления о других сессиях включены' : '🔕 Уведомления о других сессиях выключены')
  },
}
commands.verbose = async () => {
  config.verbose = !config.verbose
  save()
  closeView()
  if (config.current) view = { sid: config.current, entries: new Map(), progress: null }
  await say(config.verbose
    ? '📜 Подробный режим: ответ и вызовы инструментов показываются по ходу работы'
    : '🎯 Только итог: в конце хода придёт финальный ответ агента')
}
commands.push = async () => {
  const v = !push
  push = v
  try {
    await call('telegram', { push: v })
  } catch (e) {
    push = !v
    throw e
  }
  await say(v ? PUSH_ON : PUSH_OFF)
}
const buttons = { '📋 Сессии': 'sessions', '➕ Новая': 'new', '⏹ Стоп': 'stop' }

const icon = (s) => (s.status === 'running' ? '⏳' : s.status === 'error' ? '⚠️' : '💬')
const ago = (t) => {
  const m = Math.round((Date.now() - t) / 60000)
  return m < 1 ? 'сейчас' : m < 60 ? m + ' мин' : m < 1440 ? Math.round(m / 60) + ' ч' : Math.round(m / 1440) + ' дн'
}
const short = (t, n) => (t.length > n ? t.slice(0, n - 1) + '…' : t)
async function list(page, messageId) {
  await sync()
  const all = state.sessions.filter((s) => !s.archived)
  if (!all.length) return say('Сессий пока нет. /new создаст первую.')
  const pages = Math.ceil(all.length / PAGE)
  page = Math.max(0, Math.min(page, pages - 1))
  const items = all.slice(page * PAGE, page * PAGE + PAGE)
  const text =
    `Сессии ${page + 1}/${pages}:\n\n` +
    items
      .map((s) => `${s.id === config.current ? '▶ ' : ''}${icon(s)} ${short(s.title, 60)}\n    ${describe(s)} · ${ago(s.updated)}`)
      .join('\n')
  const rows = items.map((s) => [{ text: `${s.id === config.current ? '▶ ' : ''}${icon(s)} ${short(s.title, 40)}`, callback_data: 'o:' + s.id }])
  const nav = []
  if (page > 0) nav.push({ text: '« Назад', callback_data: 'pg:' + (page - 1) })
  if (page < pages - 1) nav.push({ text: 'Ещё »', callback_data: 'pg:' + (page + 1) })
  if (nav.length) rows.push(nav)
  const markup = { inline_keyboard: rows }
  if (messageId)
    return enqueue(() => tg('editMessageText', { chat_id: chat(), message_id: messageId, text, reply_markup: markup }).catch(() => {}))
  return say(text, { markup })
}
async function open(id) {
  await sync()
  const s = session(id)
  if (!s) return say('Сессия не найдена')
  closeView()
  config.current = id
  config.draft = null
  save()
  view = { sid: id, entries: new Map(), progress: null }
  await say(`${icon(s)} ${s.title}\n${describe(s)}\n${projectOf(s)?.path || ''}`)
  const rows = await call('history', { id })
  if (s.status === 'running') {
    const answer = rows.at(-1)
    if (config.verbose && answer?.role === 'assistant') onRow(answer)
    await say(`⏳ Агент работает, ${config.verbose ? 'ответ появится здесь' : 'пришлю результат'}. Сообщение сейчас станет уточнением.`, { silent: true })
  } else if (outcome(rows).text) {
    await flush(Object.assign(entry('answer', outcome(rows).text), { final: true }))
  } else await say('Пока пусто. Напиши задачу.', { silent: true })
}
async function chooseProject() {
  await sync()
  const current = projectOf(session(config.current))
  const projects = [...state.projects].sort((a, b) => (b.id === current?.id) - (a.id === current?.id))
  if (projects.length === 1) return chooseAgent(projects[0].id)
  return say('Новая сессия — в каком проекте?', {
    markup: { inline_keyboard: projects.map((p) => [{ text: short(p.name, 40), callback_data: 'np:' + p.id }]) },
  })
}
async function chooseAgent(project) {
  const p = state.projects.find((x) => x.id === project)
  const row = ['Codex', 'Claude'].map((a) => ({ text: a, callback_data: `na:${project}:${a}` }))
  if (state.models.length) row.push({ text: 'Pi', callback_data: 'pi:' + project })
  return say(`Проект ${p?.name}. Какой агент?`, { markup: { inline_keyboard: [row] } })
}
function choosePi(project) {
  return say('Модель Pi:', {
    markup: {
      inline_keyboard: state.models.slice(0, 20).map((m, i) => [
        { text: short(m.url ? m.model : `${m.provider}/${m.model}`, 48), callback_data: `nm:${project}:${i}` },
      ]),
    },
  })
}
// Сессия создаётся при первом сообщении, как в окне Forge.
async function draft(project, agent, m) {
  const prior = agent === 'Pi' ? null : state.sessions.find((s) => s.agent === agent)
  closeView()
  config.current = null
  config.draft = {
    project,
    agent,
    provider: m?.provider || '',
    model: m ? m.model : prior?.model || '',
    effort: prior?.effort || '',
  }
  save()
  const p = state.projects.find((x) => x.id === project)
  await say(`Новая сессия: ${[agent, config.draft.model, config.draft.effort, p?.name].filter(Boolean).join(' · ')}\nНапиши задачу.`)
}
async function stop() {
  const id = config.current
  if (!id) return say('Сессия не выбрана')
  await sync()
  if (session(id)?.status !== 'running') return say('Агент сейчас не работает')
  await call('stop', { id })
  await say('⏹ Останавливаю…', { silent: true })
}
async function last() {
  if (!config.current) return say('Сессия не выбрана')
  const { text } = outcome(await call('history', { id: config.current }))
  if (!text) return say('Ответов пока нет')
  await flush(Object.assign(entry('answer', text), { final: true }))
}
async function status() {
  await sync()
  const s = session(config.current)
  const running = state.sessions.filter((x) => x.status === 'running')
  let text = push ? '' : '🖥 Результаты в Telegram выключены, /push — включить\n\n'
  text += s ? `Текущая: ${icon(s)} ${s.title}\n${describe(s)}` : config.draft ? 'Текущая: новая, ещё не начата' : 'Сессия не выбрана'
  text += running.length
    ? '\n\nРаботают:\n' + running.map((x) => `⏳ ${short(x.title, 50)} · ${x.agent}`).join('\n')
    : '\n\nСейчас ничего не работает'
  const rows = running.map((x) => [{ text: `Открыть: ${short(x.title, 32)}`, callback_data: 'o:' + x.id }])
  await say(text, rows.length ? { markup: { inline_keyboard: rows } } : {})
}
async function model(arg) {
  const s = session(config.current)
  if (!s) return say('Сначала выбери сессию')
  if (s.agent === 'Pi') return say('Модель Pi задаётся при создании сессии')
  if (!arg) return say(`Модель: ${s.model || 'по умолчанию'}${s.effort ? ' · ' + s.effort : ''}\nСменить: /model <id> [effort], сброс: /model default`)
  let [m, effort = s.effort] = arg.split(/\s+/)
  if (m === 'default') m = ''
  await call('settings', { id: s.id, model: m, effort })
  await sync()
  await say(`Со следующего сообщения: ${m || 'модель по умолчанию'}${effort ? ' · ' + effort : ''}`)
}

// ---------- Отправка в сессию ----------
async function deliver(text, pngs = []) {
  await ensureForge()
  if (!synced) await sync()
  let id = config.current
  if (!id && config.draft) {
    id = await call('new', config.draft)
    config.current = id
    config.draft = null
    save()
    closeView()
    view = { sid: id, entries: new Map(), progress: null }
  }
  if (!id) {
    await say('Сначала выбери сессию или создай новую.')
    return list(0)
  }
  if (!view || view.sid !== id) view = { sid: id, entries: new Map(), progress: null }
  remember(text)
  phone.add(id)
  await call('send', { id, text, pngs })
  // Даже очень быстрый ответ должен закончиться сообщением «Готово».
  statuses.set(id, 'running')
  typing()
}
function typing() {
  tg('sendChatAction', { chat_id: chat(), action: 'typing' }).catch(() => {})
}

function ffmpeg(args) {
  return new Promise((ok, fail) => {
    const p = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin', ...args], { windowsHide: true })
    const out = []
    let err = ''
    p.stdout.on('data', (d) => out.push(d))
    p.stderr.on('data', (d) => (err = (err + d).slice(-1000)))
    p.on('error', (e) => fail(e.code === 'ENOENT' ? Error('Для фото и голосовых нужен ffmpeg в PATH') : e))
    p.on('close', (code) => (code ? fail(Error('ffmpeg: ' + (err.trim() || code))) : ok(Buffer.concat(out))))
  })
}
async function withFile(buf, ext, fn) {
  const path = join(tmpdir(), 'forge-tg-' + randomUUID() + ext)
  writeFileSync(path, buf)
  try {
    return await fn(path)
  } finally {
    rmSync(path, { force: true })
  }
}
// Forge принимает PNG, длинная сторона до 2560 — как при вставке в окне.
const toPng = (buf) =>
  withFile(buf, '.img', (path) =>
    ffmpeg(['-i', path, '-frames:v', '1', '-vf', "scale='min(iw,2560)':'min(ih,2560)':force_original_aspect_ratio=decrease", '-f', 'image2pipe', '-c:v', 'png', 'pipe:1']),
  )
const toPcm = (buf) =>
  withFile(buf, '.audio', (path) => ffmpeg(['-i', path, '-t', '300', '-ac', '1', '-ar', '16000', '-f', 's16le', 'pipe:1']))

async function onMessage(m) {
  const text = (m.text ?? m.caption ?? '').trim()
  const cmd = /^\/([a-z_]+)(?:@\w+)?(?:\s+([\s\S]*))?$/i.exec(text)
  const name = cmd ? cmd[1].toLowerCase() : buttons[text]
  if (name && Object.hasOwn(commands, name) && !m.photo) {
    await ensureForge()
    return commands[name](cmd?.[2]?.trim())
  }
  const image =
    m.photo?.at(-1)?.file_id ||
    (m.document?.mime_type?.startsWith('image/') && m.document.file_id) ||
    (m.sticker && !m.sticker.is_animated && !m.sticker.is_video && m.sticker.file_id)
  if (image) {
    const png = await toPng(await download(image))
    return deliver(text, [png.toString('base64')])
  }
  const audio = m.voice || m.audio || m.video_note
  if (audio) {
    await ensureForge()
    tg('sendChatAction', { chat_id: chat(), action: 'typing' }).catch(() => {})
    const pcm = await toPcm(await download(audio.file_id))
    const heard = String(await call('speech', { pcm: pcm.toString('base64') })).trim()
    if (!heard) return say('🎤 Не расслышал, попробуй ещё раз')
    await say('🎤 ' + heard, { silent: true })
    return deliver(heard)
  }
  if (!text) return say('Такое пока не умею: пришли текст, фото или голосовое')
  return deliver(text)
}
async function onCallback(q) {
  tg('answerCallbackQuery', { callback_query_id: q.id }).catch(() => {})
  await ensureForge()
  const [kind, a, b] = q.data.split(':')
  if (kind === 'o') return open(a)
  if (kind === 'pg') return list(Number(a), q.message?.message_id)
  if (kind === 'np') {
    await sync()
    return chooseAgent(a)
  }
  if (kind === 'na') return draft(a, b)
  if (kind === 'pi') return choosePi(a)
  if (kind === 'nm') {
    await sync()
    const m = state.models[Number(b)]
    if (!m) return say('Модель не найдена, открой /new ещё раз')
    return draft(a, 'Pi', m)
  }
}
async function onUpdate(u) {
  const m = u.message
  const q = u.callback_query
  const from = m?.from || q?.from
  // Чужие сообщения молча игнорируются.
  if (!from || from.id !== config.owner || (m && m.chat.type !== 'private')) return
  try {
    if (q) return await onCallback(q)
    if (!m) return
    if (Date.now() / 1000 - m.date > STALE / 1000)
      return say(`Сообщение «${short(m.text || 'вложение', 40)}» пришло, пока компьютер был недоступен. Отправь заново, если ещё нужно.`)
    await onMessage(m)
  } catch (e) {
    log('update', e)
    await say('⚠️ ' + e.message).catch(() => {})
  }
}

let work = Promise.resolve()
async function poll() {
  for (;;) {
    let updates
    try {
      updates = await tg('getUpdates', { offset: config.offset || 0, timeout: 50, allowed_updates: ['message', 'callback_query'] }, { timeout: 65000 })
    } catch (e) {
      if (e.code === 401) {
        log('Токен отклонён Telegram. Запусти ' + (isWindows ? 'telegram-setup.bat' : 'forge telegram'))
        process.exit(1)
      }
      if (e.code === 409) log('Этот бот уже опрашивается в другом месте')
      else log(e.message)
      await pause(5000)
      continue
    }
    if (!updates.length) continue
    // Смещение сохраняется заранее: после сбоя задача не запустится второй раз.
    config.offset = updates.at(-1).update_id + 1
    save()
    // По одному, чтобы сообщения уходили агенту в том же порядке.
    for (const u of updates) work = work.then(() => onUpdate(u))
  }
}

// ---------- Запуск, настройка, остановка ----------
// Версия кода, с которой запущен процесс: после правки telegram.mjs
// новый запуск заменяет старый бот, а не завершается сам.
const version = statSync(fileURLToPath(import.meta.url)).mtimeMs
function single() {
  return new Promise((ok) => {
    const listen = () => {
      const server = createServer((c) =>
        c.on('data', (d) => {
          const [cmd, arg] = String(d).trim().split(' ')
          if (cmd === 'ping') c.end('pong')
          else if (cmd === 'stop') {
            log('Остановлен командой --stop')
            c.end('ok', () => process.exit(0))
          } else if (cmd === 'replace') {
            if (!(Number(arg) > version)) return c.end('keep')
            log('Заменён новой версией бота')
            c.end('ok', () => process.exit(0))
          }
        }),
      )
      server.on('error', () => ok(false))
      if (!isWindows) {
        try {
          rmSync(pipe, { force: true })
        } catch {}
      }
      server.listen(pipe, () => ok(true))
    }
    if (isWindows) return listen()
    // На POSIX сокет остаётся после остановки процесса. Проверяем, жив ли бот.
    const probe = connect(pipe)
    const timer = setTimeout(() => {
      probe.destroy()
      listen()
    }, 300)
    probe.on('connect', () => {
      clearTimeout(timer)
      probe.destroy()
      ok(false)
    })
    probe.on('error', () => {
      clearTimeout(timer)
      listen()
    })
  })
}
function ask(message, timeout = 3000) {
  return new Promise((ok) => {
    let answer = ''
    const c = connect(pipe, () => c.write(message))
    const timer = setTimeout(() => (c.destroy(), ok(null)), timeout)
    c.on('data', (d) => (answer += d))
    c.on('error', () => (clearTimeout(timer), ok(false)))
    c.on('close', () => (clearTimeout(timer), ok(answer.trim() || true)))
  })
}
const stopOther = () => ask('stop').then(Boolean)
const running = async () => (await ask('ping', 1500)) === 'pong'
// Ручной запуск: бот уходит в фон, окно консоли можно закрыть.
async function start() {
  if (!config.token || !config.owner) {
    console.log('Бот не настроен. Запусти ' + (isWindows ? 'telegram-setup.bat' : 'forge telegram'))
    process.exit(1)
  }
  const was = await running()
  spawn(process.execPath, [fileURLToPath(import.meta.url)], {
    cwd: here,
    windowsHide: true,
    detached: true,
    stdio: 'ignore',
  }).unref()
  for (let i = 0; i < 40; i++) {
    await pause(250)
    if (await running()) {
      // Даём новому процессу время заменить старую версию, если она работала.
      if (was) await pause(1000)
      return console.log(was ? 'Бот уже запущен' : 'Бот запущен')
    }
  }
  console.log('Бот не запустился, подробности в ' + logFile)
  process.exit(1)
}
// Запущен ли уже бот: если он со старым кодом, останавливаем его и занимаем место.
async function claim() {
  if (await single()) return true
  const answer = await ask('replace ' + version)
  if (answer === 'keep') return false
  // Молчит — бот до появления замены, он заведомо старее.
  if (answer === null) await stopOther()
  for (let i = 0; i < 20; i++) {
    await pause(250)
    if (await single()) return true
  }
  return false
}

async function main() {
  if (!config.token || !config.owner) {
    log('Бот не настроен. Запусти ' + (isWindows ? 'telegram-setup.bat' : 'forge telegram'))
    process.exit(1)
  }
  if (!(await claim())) process.exit(0)
  process.on('unhandledRejection', (e) => log('unhandled', e))
  process.on('uncaughtException', (e) => log('uncaught', e))
  const me = await tg('getMe').catch((e) => (log(e.message), null))
  log('Бот запущен', me ? '@' + me.username : '')
  await tg('setMyCommands', {
    commands: [
      ['sessions', 'Список сессий'],
      ['new', 'Новая сессия'],
      ['stop', 'Остановить агента'],
      ['last', 'Последний ответ'],
      ['status', 'Что сейчас работает'],
      ['model', 'Модель текущей сессии'],
      ['notify', 'Уведомления вкл/выкл'],
      ['verbose', 'Ход работы вкл/выкл'],
      ['push', 'Результаты в Telegram вкл/выкл'],
      ['help', 'Справка'],
    ].map(([command, description]) => ({ command, description })),
  }).catch((e) => log('commands', e))
  if (config.current) view = { sid: config.current, entries: new Map(), progress: null }
  setInterval(() => {
    if (config.current && statuses.get(config.current) === 'running' && !quiet(config.current)) typing()
  }, 4500)
  events()
  poll()
}

async function setup() {
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  console.log('Настройка Telegram-бота Forge\n')
  console.log('1. Открой в Telegram @BotFather, отправь /newbot и скопируй токен.')
  config.owner = null
  for (;;) {
    config.token = (await rl.question('Токен бота: ')).trim()
    try {
      const me = await tg('getMe')
      await tg('deleteWebhook', { drop_pending_updates: false })
      console.log(`Бот найден: @${me.username}\n`)
      // Старые сообщения боту не должны выполниться после привязки.
      const old = await tg('getUpdates', { offset: -1, timeout: 0 })
      config.offset = old.length ? old.at(-1).update_id + 1 : 0
      const code = String(randomInt(100000, 1000000))
      console.log(`2. Открой https://t.me/${me.username} и отправь боту код: ${code}`)
      console.log('   Жду сообщение…')
      for (;;) {
        const updates = await tg('getUpdates', { offset: config.offset, timeout: 30, allowed_updates: ['message'] }, { timeout: 45000 }).catch(() => [])
        for (const u of updates) {
          config.offset = u.update_id + 1
          const m = u.message
          if (m?.chat.type === 'private' && m.text?.trim() === code) {
            config.owner = m.from.id
            console.log(`   Привязан аккаунт ${m.from.first_name || ''} (id ${m.from.id})\n`)
          }
        }
        if (config.owner && updates.some((u) => u.message?.from.id === config.owner)) break
      }
      break
    } catch (e) {
      console.log('Не подошёл: ' + e.message + '\n')
    }
  }
  config.notify ??= true
  delete config.current
  delete config.draft
  save()
  await tg('sendMessage', { chat_id: config.owner, text: 'Аккаунт привязан. Этот бот отвечает только тебе.' }).catch(() => {})
  const startup = autostartFile()
  const auto = (
    await rl.question(
      isWindows
        ? '3. Запускать Forge и бота при входе в Windows? [Y/n] '
        : '3. Запускать Forge и бота при входе в систему? [Y/n] ',
    )
  )
    .trim()
    .toLowerCase()
  if (auto !== 'n' && auto !== 'н') {
    mkdirSync(dirname(startup), { recursive: true })
    if (isWindows) {
      const q = (s) => s.replace(/"/g, '""')
      writeFileSync(
        startup,
        `Set sh = CreateObject("WScript.Shell")\r\nsh.CurrentDirectory = "${q(here)}"\r\nsh.Run """${q(process.execPath)}"" ""${q(join(here, 'launch.mjs'))}"" --no-browser", 0, False\r\n`,
      )
    } else {
      const q = (s) =>
        '"' +
        String(s)
          .replace(/([\\"`$])/g, '\\$1')
          .replace(/%/g, '%%') +
        '"'
      writeFileSync(
        startup,
        `[Desktop Entry]\nType=Application\nName=Forge\nComment=Forge server and Telegram bot\nExec=${q(process.execPath)} ${q(join(here, 'launch.mjs'))} --no-browser\nPath=${here}\nTerminal=false\nX-GNOME-Autostart-enabled=true\n`,
      )
    }
    console.log('   Автозапуск добавлен: ' + startup)
  } else if (existsSync(startup)) {
    rmSync(startup)
    console.log('   Автозапуск убран')
  }
  rl.close()
  await stopOther()
  await pause(300)
  spawn(process.execPath, [join(here, 'telegram.mjs')], {
    cwd: here,
    windowsHide: true,
    detached: true,
    stdio: 'ignore',
    env: process.env,
  }).unref()
  console.log('\nГотово, бот запущен. Напиши ему /start.')
  console.log('Журнал: ' + logFile)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--setup')) await setup()
  else if (process.argv.includes('--start')) await start()
  else if (process.argv.includes('--stop')) console.log((await stopOther()) ? 'Бот остановлен' : 'Бот не запущен')
  else await main()
}
