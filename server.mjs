import { runTeam, resolveTeam } from './team.mjs'
import { createDispatcher } from './dispatcher.mjs'
import { runCouncil, resolveCouncil } from './council.mjs'
import { limits } from './limits.mjs'
import { DatabaseSync } from 'node:sqlite'
import { createServer } from 'node:http'
import { randomUUID as uuid, createHash } from 'node:crypto'
import { join, resolve, basename, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import {
  mkdirSync,
  statSync,
  existsSync,
  readFileSync,
  writeFileSync,
  rmSync,
} from 'node:fs'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { run, configured, catalog } from './agents.mjs'
import { createHistory } from './history.mjs'
import { createMedia } from './media.mjs'
import { readDocument, pagePath } from './document.mjs'
import { createReader } from './reader.mjs'
import { createSpeech, MODEL, RATE, MAX_SECONDS } from './speech.mjs'
import { isWindows, isMac, dataDir, findExecutable } from './paths.mjs'

const version = JSON.parse(
  readFileSync(new URL('./package.json', import.meta.url), 'utf8'),
).version
const updateManifest =
  process.env.FORGE_UPDATE_URL ||
  'https://github.com/zhiro4elovek/PAEBStudioForge/releases/latest/download/latest.json'
const port = Number(process.env.FORGE_PORT || 4387),
  host = '127.0.0.1:' + port,
  origin = 'http://' + host
const dir = dataDir()
mkdirSync(dir, { recursive: true })
const db = new DatabaseSync(join(dir, 'forge.sqlite'))
db.exec(`PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS projects(id TEXT PRIMARY KEY,path TEXT UNIQUE COLLATE NOCASE,name TEXT);
CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY,project TEXT,title TEXT,agent TEXT,provider TEXT,model TEXT,native TEXT,updated INTEGER,archived INTEGER DEFAULT 0,status TEXT);
CREATE TABLE IF NOT EXISTS tokens(id TEXT PRIMARY KEY,inputTokens INTEGER,outputTokens INTEGER);
CREATE TABLE IF NOT EXISTS agent_usage(
  sid TEXT, turn INTEGER, slot INTEGER, phase TEXT, agent TEXT, provider TEXT, model TEXT,
  inputTokens INTEGER, outputTokens INTEGER, PRIMARY KEY(sid,turn,slot,phase));
CREATE TABLE IF NOT EXISTS messages(id INTEGER PRIMARY KEY,sid TEXT,role TEXT,body TEXT,image TEXT);
CREATE INDEX IF NOT EXISTS history ON messages(sid,id);
CREATE TABLE IF NOT EXISTS dispatch_log(id INTEGER PRIMARY KEY,role TEXT,body TEXT,sid TEXT);
CREATE TABLE IF NOT EXISTS models(id TEXT PRIMARY KEY,url TEXT,model TEXT,key TEXT,vision INTEGER,context INTEGER);
CREATE TABLE IF NOT EXISTS schedules(sid TEXT PRIMARY KEY,minutes INTEGER,text TEXT,next INTEGER);
CREATE TABLE IF NOT EXISTS prefs(key TEXT PRIMARY KEY,value TEXT);`)
const sql = (q) => db.prepare(q)
const media = createMedia(db, dir)
const chatHistory = createHistory(sql)
const reader = createReader(join(dir, 'models'))
const speech = createSpeech({
  dir: join(dir, 'models', MODEL),
  threads: Number(process.env.FORGE_STT_THREADS) || 2,
  onChange: (status) => broadcast({ speech: status }),
})
if (
  !sql('PRAGMA table_info(sessions)')
    .all()
    .some((c) => c.name === 'effort')
)
  db.exec("ALTER TABLE sessions ADD COLUMN effort TEXT DEFAULT ''")
if (
  !sql('PRAGMA table_info(projects)')
    .all()
    .some((c) => c.name === 'rules')
)
  db.exec("ALTER TABLE projects ADD COLUMN rules TEXT DEFAULT ''")
// Время отправки в миллисекундах. У сообщений до этого обновления его нет.
for (const table of ['messages', 'dispatch_log'])
  if (!sql(`PRAGMA table_info(${table})`).all().some((c) => c.name === 'time'))
    db.exec(`ALTER TABLE ${table} ADD COLUMN time INTEGER`)
const sessions =
  `SELECT sessions.*, inputTokens, outputTokens,
   (SELECT sum(inputTokens) FROM agent_usage WHERE sid=sessions.id AND slot>0) AS workerInput,
   (SELECT sum(outputTokens) FROM agent_usage WHERE sid=sessions.id AND slot>0) AS workerOutput
   FROM sessions LEFT JOIN tokens USING(id)`
const jobs = new Map(),
  steers = new Map(),
  teamProjects = new Set(),
  clients = new Set()
function broadcast(data) {
  const msg = 'data: ' + JSON.stringify(data) + '\n\n'
  for (const r of clients)
    if (!r.write(msg) && r.writableLength > 1024 * 1024) r.destroy()
}
// Текстовый указатель чатов. Агент находит чат по ID обычным поиском
// по папке данных: строка содержит ID чата, агента и ID его сессии.
function writeChatIndex() {
  const cell = (v) => String(v ?? '').replace(/[\t\r\n]+/g, ' ')
  const rows = sql(
    `SELECT sessions.id, sessions.agent, sessions.native, sessions.archived,
     projects.path, projects.name, sessions.title
     FROM sessions LEFT JOIN projects ON projects.id=sessions.project
     ORDER BY sessions.updated DESC`,
  ).all()
  const lines = [
    '# id\tagent\tnative\tarchived\tproject path\tproject name\ttitle',
    ...rows.map((r) =>
      [r.id, r.agent, r.native, r.archived, r.path, r.name, r.title]
        .map(cell)
        .join('\t'),
    ),
  ]
  writeFileSync(join(dir, 'chats.index'), lines.join('\n') + '\n')
}
function changed() {
  writeChatIndex()
  broadcast({ refresh: true })
}
let updateInfo = null
// Сравнение версий: 1.2.10 больше 1.2.9.
function compareVersion(a, b) {
  const parts = (v) =>
    String(v || '')
      .split(/[-+]/)[0]
      .split('.')
      .map((x) => Number(x) || 0)
  const x = parts(a),
    y = parts(b)
  for (let i = 0; i < 3; i++) {
    const d = (x[i] || 0) - (y[i] || 0)
    if (d) return d > 0 ? 1 : -1
  }
  return 0
}
function validEntry(e) {
  return (
    e &&
    typeof e.url === 'string' &&
    e.url.startsWith('https://') &&
    /^[a-f0-9]{64}$/i.test(e.sha256 || '')
  )
}
// У манифеста общие поля для Windows и отдельные разделы linux, darwin.
function platformEntry(m) {
  if (isWindows)
    return { url: m.url, sha256: m.sha256, installer: !!m.installer }
  const key = isMac ? 'darwin' : 'linux'
  const e = m[key]
  if (!e || typeof e !== 'object') return null
  return { url: e.url, sha256: e.sha256, installer: !!e.installer }
}
function validManifest(m) {
  if (!m || typeof m.version !== 'string' || !/^\d+\.\d+\.\d+/.test(m.version))
    return false
  if (validEntry(m)) return true
  const e = platformEntry(m)
  return !!e && validEntry(e)
}
// Проверка обновления не блокирует работу. При ошибке сети остаётся прежний результат.
async function checkUpdate() {
  try {
    // Сброс кеша CDN GitHub: иначе после выпуска виден старый манифест.
    const url = updateManifest + (updateManifest.includes('?') ? '&' : '?') + 'cb=' + Date.now()
    const r = await fetch(url, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(8000),
    })
    if (!r.ok) return updateInfo
    const m = await r.json()
    if (!validManifest(m)) return updateInfo
    const entry = platformEntry(m)
    const next =
      compareVersion(m.version, version) > 0 && entry && validEntry(entry)
        ? {
            latest: m.version,
            notes: String(m.notes || ''),
            url: entry.url,
            sha256: entry.sha256.toLowerCase(),
            installer: !!entry.installer,
          }
        : null
    const changedInfo =
      JSON.stringify(next) !== JSON.stringify(updateInfo)
    updateInfo = next
    if (changedInfo) broadcast({ refresh: true })
  } catch {}
  return updateInfo
}
function assert(ok, msg = 'Некорректный запрос') {
  if (!ok) throw Error(msg)
}
function project(path) {
  assert(path && statSync(path).isDirectory(), 'Нужна существующая папка')
  path = resolve(path)
  sql('INSERT OR IGNORE INTO projects(id,path,name) VALUES(?,?,?)').run(
    uuid(),
    path,
    basename(path) || path,
  )
  return sql('SELECT * FROM projects WHERE path=?').get(path)
}
if (!sql('SELECT id FROM projects LIMIT 1').get()) {
  const workspace = join(dir, 'Workspace')
  mkdirSync(workspace, { recursive: true })
  project(workspace)
}
function append(sid, role, body, image = null) {
  const time = Date.now()
  const id = sql(
    'INSERT INTO messages(sid,role,body,image,time) VALUES(?,?,?,?,?)',
  ).run(sid, role, body, image, time).lastInsertRowid
  broadcast({ sid, row: { id, role, body, image, time } })
  return id
}
function status(id, value) {
  sql('UPDATE sessions SET status=?, updated=? WHERE id=?').run(
    value,
    Date.now(),
    id,
  )
  dispatcher.completed(id, value)
  changed()
}
// Общие настройки, которые читают и окно, и Telegram-бот.
const pref = (key, fallback) => {
  const row = sql('SELECT value FROM prefs WHERE key=?').get(key)
  return row ? JSON.parse(row.value) : fallback
}
const setPref = (key, value) =>
  sql('INSERT OR REPLACE INTO prefs VALUES(?,?)').run(key, JSON.stringify(value))
const MAX_RULES = 50000
// Общие правила и правила проекта уходят агенту вместе с каждым сообщением.
function chatRules(projectId) {
  const general = String(pref('generalRules', '') || '').trim()
  const p = sql('SELECT name, rules FROM projects WHERE id=?').get(projectId)
  const project = String(p?.rules || '').trim()
  if (!general && !project) return ''
  const parts = []
  if (general) parts.push('Общие правила:\n' + general)
  if (project) parts.push('Правила проекта «' + p.name + '»:\n' + project)
  return (
    'Правила пользователя. Обязательно соблюдай их в этом чате. ' +
    (general && project
      ? 'Если правила проекта противоречат общим, следуй правилам проекта.\n\n'
      : '\n') +
    parts.join('\n\n')
  )
}
function telegram() {
  let ready = false
  try {
    const bot = JSON.parse(readFileSync(join(dir, 'telegram.json'), 'utf8'))
    ready = !!(bot.token && bot.owner)
  } catch {}
  return { ready, push: pref('telegramPush', true) }
}
function models() {
  let cloud = []
  try {
    cloud = JSON.parse(readFileSync(join(dir, 'pi-chatgpt.json'), 'utf8'))
      .filter(id => typeof id === 'string' && /^[\w.-]+$/.test(id))
      .map(model => ({ provider: 'openai-codex', model }))
  } catch {}
  return [
    ...configured(),
    ...sql('SELECT id as provider,model,url,vision,context FROM models').all(),
    ...cloud,
  ]
}
function savePngs(pngs) {
  const bufs = pngs.map((png) => {
    const buf = Buffer.from(String(png), 'base64')
    assert(
      buf.subarray(0, 8).toString('hex') === '89504e470d0a1a0a',
      'Нужен PNG',
    )
    return buf
  })
  // В колонке image имена файлов через пробел, одна картинка — как раньше.
  return bufs.map((buf) => {
    const name = uuid() + '.png'
    writeFileSync(join(dir, name), buf)
    return name
  })
}
function ask(s, b) {
  const input = b.text.trim()
  // Старые клиенты присылают одну картинку в png, новые — список в pngs.
  const pngs = Array.isArray(b.pngs) ? b.pngs : b.png ? [b.png] : []
  assert(pngs.length <= 16, 'Не больше 16 картинок за раз')
  assert(input || pngs.length)
  // Сообщение во время работы уходит в текущий ход агента без остановки.
  if (jobs.has(s.id)) {
    const steer = steers.get(s.id)
    assert(steer, 'Сессия занята: в режиме гибрида или совета дождись ответа или останови команду')
    assert(!input.startsWith('/'), 'Команды / доступны после завершения ответа')
    return steer(input, savePngs(pngs))
  }
  // Параллельные чаты проекта разрешены. Команда и совет по-прежнему
  // запускаются только в свободном проекте — проверка ниже.
  let team, council
  assert(!(b.team && b.council), 'Выбери либо гибрид, либо совет')
  if (b.worktreeProject != null)
    assert(b.team && b.worktreeProject === s.project, 'Разрешение worktree не соответствует проекту')
  if (b.team) {
    assert(!sql("SELECT 1 FROM sessions WHERE project=? AND status='running'").get(s.project),
      'Дождись завершения других задач проекта перед запуском команды')
    team = resolveTeam(b.team, models(), provider => sql('SELECT * FROM models WHERE id=?').get(provider))
    assert(!input.startsWith('/'), 'Для команд / выключи команду агентов')
  }
  if (b.council) {
    assert(!sql("SELECT 1 FROM sessions WHERE project=? AND status='running'").get(s.project),
      'Дождись завершения других задач проекта перед запуском совета')
    council = resolveCouncil(b.council, models(), provider => sql('SELECT * FROM models WHERE id=?').get(provider))
    assert(!input.startsWith('/'), 'Для команд / выключи совет')
  }
  const crew = b.team || b.council
  const cwd = sql('SELECT path FROM projects WHERE id=?').get(s.project).path
  // Повторный запуск неполученных уточнений: строки уже в чате, файлы сохранены.
  const names = b.names || savePngs(pngs)
  const image = names.join(' ') || null
  if (s.title === 'Новая сессия')
    sql('UPDATE sessions SET title=? WHERE id=?').run(
      input.slice(0, 58) || (names.length > 1 ? 'Скриншоты' : 'Скриншот'),
      s.id,
    )
  const turn = b.turn || append(s.id, 'user', input, image)
  const totals = {
    inputTokens:s.inputTokens, outputTokens:s.outputTokens,
    workerInput:s.workerInput, workerOutput:s.workerOutput,
  }
  function meter(slot, phase, actor) {
    const baseIn = actor.inputTokens ?? 0, baseOut = actor.outputTokens ?? 0
    const key = [s.id, turn, slot, phase]
    sql('INSERT INTO agent_usage VALUES(?,?,?,?,?,?,?,NULL,NULL)').run(
      ...key, actor.agent, actor.provider || '', actor.model || '')
    let previousIn = 0, previousOut = 0
    const publish = () => broadcast({sid:s.id, tokens:totals, turn})
    publish()
    return (inputTokens, outputTokens) => {
      if (![inputTokens,outputTokens].every(n => Number.isSafeInteger(n) && n >= 0)) return
      const incoming = inputTokens - baseIn, outgoing = outputTokens - baseOut
      if (incoming < 0 || outgoing < 0) return
      sql(`UPDATE agent_usage SET inputTokens=?,outputTokens=?
           WHERE sid=? AND turn=? AND slot=? AND phase=?`).run(incoming,outgoing,...key)
      if (slot) {
        totals.workerInput = (totals.workerInput ?? 0) + incoming - previousIn
        totals.workerOutput = (totals.workerOutput ?? 0) + outgoing - previousOut
        previousIn = incoming
        previousOut = outgoing
      } else {
        sql('INSERT OR REPLACE INTO tokens VALUES(?,?,?)').run(s.id,inputTokens,outputTokens)
        Object.assign(totals, {inputTokens,outputTokens})
      }
      publish()
    }
  }
  status(s.id, 'running')
  let last = 0,
    pending = '',
    said = '',
    timer
  const shown = media.turn()
  const show = (list) => {
    for (const m of list) append(s.id, 'media', JSON.stringify(m))
  }
  // Пути к картинкам, видео, звукам и страницам из ответа агента становятся карточками.
  function scan() {
    if (said) show(shown.text(said, cwd))
    said = ''
  }
  function flush() {
    clearTimeout(timer)
    if (!pending) return
    if (!last) last = append(s.id, 'assistant', pending)
    else {
      sql('UPDATE messages SET body=body||? WHERE id=?').run(pending, last)
      broadcast({ sid: s.id, id: last, delta: pending })
    }
    pending = ''
  }
  function emit(role, text) {
    if (role === 'assistant') {
      if (!pending) timer = setTimeout(flush, 70)
      pending += text
      said += text
    } else {
      flush()
      try {
        scan()
      } catch {}
      last = 0
      append(s.id, role, text)
    }
  }
  function attach(item) {
    try {
      const m = shown.item(item, cwd)
      if (!m) return
      flush()
      scan()
      last = 0
      show([m])
    } catch {}
  }
  const later = []
  function finish(err, rest = []) {
    if (crew) teamProjects.delete(s.project)
    flush()
    try {
      scan()
    } catch {}
    jobs.delete(s.id)
    steers.delete(s.id)
    rest = [...later, ...rest]
    if (err) append(s.id, 'error', String(err))
    if (err && rest.length)
      append(s.id, 'error', 'Агент не получил ' +
        (rest.length > 1 ? rest.length + ' сообщения' : 'последнее сообщение') +
        ' из-за остановки. Отправь заново, если нужно.')
    if (err || !rest.length) return status(s.id, err ? 'error' : 'done')
    // Агент закончил раньше, чем взял сообщения, — отвечает на них отдельным ходом.
    const fresh = sql(sessions + ' WHERE sessions.id=?').get(s.id)
    if (!fresh) return status(s.id, 'done')
    try {
      ask(fresh, {
        text: rest.map((x) => x.text).filter(Boolean).join('\n\n'),
        names: rest.flatMap((x) => x.names),
        turn: rest[0].turn,
      })
    } catch (e) {
      append(s.id, 'error', e.message)
      status(s.id, 'error')
    }
  }
  const remember = (id) => {
    s.native = id
    sql('UPDATE sessions SET native=? WHERE id=?').run(id, s.id)
    writeChatIndex()
  }
  try {
    const local = sql('SELECT * FROM models WHERE id=?').get(s.provider)
    if (crew) teamProjects.add(s.project)
    const stop = (b.team ? runTeam : b.council ? runCouncil : run)({
        team,
        council,
        allowWorktree: !!team && b.worktreeProject === s.project,
        s,
        cwd,
        dir,
        rules: chatRules(s.project),
        input: input || (names.length > 1 ? 'Посмотри скриншоты' : 'Посмотри скриншот'),
        images: names.map((name) => join(dir, name)),
        local,
        emit,
        media: attach,
        meter,
        usage: crew ? undefined : meter(0, 'chat', s),
        remember,
        finish,
      })
    jobs.set(s.id, stop)
    if (stop.steer && jobs.get(s.id) === stop)
      steers.set(s.id, (text, names) => {
        flush()
        try {
          scan()
        } catch {}
        last = 0
        const item = {
          text: text || (names.length > 1 ? 'Посмотри скриншоты' : 'Посмотри скриншот'),
          names,
          images: names.map((name) => join(dir, name)),
          turn: append(s.id, 'user', text, names.join(' ') || null),
        }
        // Если ход уже завершается, сообщение уйдёт следующим ходом.
        if (!stop.steer(item)) later.push(item)
      })
  } catch (e) {
    finish(e.message)
  }
}
// Планировщик: в срок пишет в чат, если агент там не работает. Занятый чат ждёт следующего срока.
function runSchedules() {
  for (const { sid, minutes, text } of sql('SELECT * FROM schedules WHERE next<=?').all(Date.now())) {
    sql('UPDATE schedules SET next=? WHERE sid=?').run(Date.now() + minutes * 60000, sid)
    const s = sql(sessions + ' WHERE sessions.id=?').get(sid)
    if (!s || s.archived || jobs.has(sid)) continue
    try {
      ask(s, { text })
    } catch (e) {
      append(sid, 'error', 'Планировщик: ' + e.message)
    }
  }
}
function endpoint(url) {
  const u = new URL(url)
  assert(
    ((['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname) &&
        u.protocol === 'http:') ||
      u.protocol === 'https:') &&
      !u.username &&
      !u.password &&
      !u.search &&
      !u.hash,
    'Укажи локальный HTTP-адрес или HTTPS API',
  )
  return u.href.replace(/\/+$/, '')
}
function validateSettings(b) {
  assert(
    typeof (b.model ?? '') === 'string' && !/^[-\s]|[\r\n]/.test(b.model || ''),
  )
  assert(
    /^[a-z0-9_-]{0,32}$/.test(b.effort || '') &&
      typeof (b.effort ?? '') === 'string',
  )
}
const dispatcher = createDispatcher({sql,api,models,dir,rules:()=>chatRules(''),broadcast,
  validate:validateSettings,assert,jobs})
async function api(action, b) {
  switch (action) {
    case 'dispatch': return dispatcher.handle(b)
    case 'read-aloud': return reader.speak(b.text)
    case 'speech': {
      // Без звука только запускает загрузку модели, пока пользователь говорит,
      // и сразу отвечает её состоянием. Проценты дальше приходят через /events.
      if (b.pcm === undefined) {
        const loading = speech.warm()
        loading.catch(() => {})
        await Promise.race([loading, new Promise((r) => setTimeout(r, 30))])
        return speech.status()
      }
      assert(typeof b.pcm === 'string')
      const pcm = Buffer.from(b.pcm, 'base64')
      assert(pcm.length % 2 === 0 && pcm.length <= RATE * 2 * (MAX_SECONDS + 5), 'Слишком длинная запись')
      return pcm.length < RATE * 2 * 0.3 ? '' : speech.transcribe(pcm)
    }
    case 'document': {
      const project = sql('SELECT path FROM projects JOIN sessions ON projects.id=sessions.project WHERE sessions.id=?').get(b.id)
      return readDocument(project?.path, b.href)
    }
    case 'page': {
      const project = sql('SELECT path FROM projects JOIN sessions ON projects.id=sessions.project WHERE sessions.id=?').get(b.id)
      const { path, root } = await pagePath(project?.path, b.href)
      const { id, name, mime } = media.link(path, root)
      return { id, name, mime }
    }
    case 'shutdown':
      assert(!jobs.size && !dispatcher.busy(), 'Сначала дождись завершения задач или останови их')
      setImmediate(() => {
        if (!jobs.size && !dispatcher.busy()) {
          db.close()
          process.exit(0)
        }
      })
      return true
    case 'state':
      return {
        version,
        update: updateInfo,
        dispatcher: true,
        teams: true,
        hybrid: true,
        council: true,
        worktreeControl: true,
        usageDetails: true,
        projects: sql('SELECT * FROM projects').all(),
        generalRules: pref('generalRules', ''),
        sessions: sql(sessions + ' ORDER BY updated DESC').all(),
        models: models(),
        schedules: sql('SELECT * FROM schedules').all(),
        telegram: telegram(),
      }
    case 'update-check':
      return await checkUpdate()
    case 'update': {
      await checkUpdate()
      assert(updateInfo, 'Обновление не найдено')
      assert(
        !updateInfo.installer,
        'Обновление меняет компоненты. Установи новую версию полным установщиком.',
      )
      assert(
        !jobs.size && !dispatcher.busy() && !teamProjects.size,
        'Сначала дождись завершения задач или останови их',
      )
      const info = updateInfo
      const res = await fetch(info.url, {
        redirect: 'follow',
        signal: AbortSignal.timeout(180000),
      })
      assert(res.ok, 'Не удалось скачать обновление: HTTP ' + res.status)
      const buf = Buffer.from(await res.arrayBuffer())
      assert(
        buf.length > 0 && buf.length < 200 * 1024 * 1024,
        'Некорректный размер обновления',
      )
      const hash = createHash('sha256').update(buf).digest('hex')
      assert(hash === info.sha256, 'Хеш обновления не совпал')
      const appDir = resolve(dirname(fileURLToPath(import.meta.url)))
      const parent = resolve(appDir, '..')
      const tag = uuid().slice(0, 8)
      const tmp = join(tmpdir(), 'forge-update-' + tag)
      mkdirSync(tmp, { recursive: true })
      const stage = join(parent, 'app-new-' + tag)
      mkdirSync(stage, { recursive: true })
      const old = join(parent, 'app-old-' + tag)
      const logFile = join(dir, 'update.log')
      if (isWindows) {
        const zip = join(tmp, 'update.zip')
        writeFileSync(zip, buf)
        const system = process.env.SystemRoot || 'C:\\Windows'
        await promisify(execFile)(
          join(system, 'System32', 'tar.exe'),
          ['-xf', zip, '-C', stage],
          { windowsHide: true },
        )
        assert(existsSync(join(stage, 'server.mjs')), 'В обновлении нет server.mjs')
        const script = join(tmp, 'update.ps1')
        const updater = existsSync(join(appDir, 'update.ps1'))
          ? join(appDir, 'update.ps1')
          : join(appDir, 'packaging', 'update.ps1')
        writeFileSync(script, readFileSync(updater, 'utf8'))
        const child = spawn(
          join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
          [
            '-NoProfile',
            '-NonInteractive',
            '-ExecutionPolicy',
            'Bypass',
            '-WindowStyle',
            'Hidden',
            '-File',
            script,
            '-AppDir',
            appDir,
            '-StageDir',
            stage,
            '-OldDir',
            old,
            '-TempDir',
            tmp,
            '-LogFile',
            logFile,
            '-Port',
            String(port),
            '-Version',
            info.latest,
          ],
          { detached: true, stdio: 'ignore', windowsHide: true },
        )
        child.unref()
        return true
      }
      const archive = join(tmp, 'update.tar.gz')
      writeFileSync(archive, buf)
      await promisify(execFile)(
        'tar',
        ['-xzf', archive, '-C', stage],
        { windowsHide: true },
      )
      assert(existsSync(join(stage, 'server.mjs')), 'В обновлении нет server.mjs')
      const updater = existsSync(join(appDir, 'update.sh'))
        ? join(appDir, 'update.sh')
        : join(appDir, 'packaging', 'update.sh')
      assert(existsSync(updater), 'В обновлении нет update.sh')
      const script = join(tmp, 'update.sh')
      writeFileSync(script, readFileSync(updater, 'utf8'))
      const child = spawn(
        findExecutable('bash') || '/bin/bash',
        [
          script,
          appDir,
          stage,
          old,
          tmp,
          logFile,
          String(port),
          info.latest,
        ],
        { detached: true, stdio: 'ignore' },
      )
      child.unref()
      return true
    }
    case 'telegram':
      assert(typeof b.push === 'boolean')
      setPref('telegramPush', b.push)
      broadcast({ telegramPush: b.push })
      changed()
      return b.push
    case 'pick': {
      if (isWindows) {
        const script =
          '[Console]::OutputEncoding=[Text.Encoding]::UTF8; Add-Type -AssemblyName System.Windows.Forms; $f=New-Object Windows.Forms.FolderBrowserDialog; if($f.ShowDialog() -eq "OK"){$f.SelectedPath}'
        return (
          await promisify(execFile)(
            'powershell.exe',
            ['-NoProfile', '-STA', '-Command', script],
            { windowsHide: true },
          )
        ).stdout.trim()
      }
      if (isMac) {
        const script =
          'POSIX path of (choose folder with prompt "Выберите папку проекта")'
        return (
          await promisify(execFile)('osascript', ['-e', script])
        ).stdout.trim()
      }
      for (const [name, args] of [
        ['zenity', ['--file-selection', '--directory', '--title=Выберите папку проекта']],
        ['kdialog', ['--getexistingdirectory', '.', '--title', 'Выберите папку проекта']],
      ]) {
        const program = findExecutable(name)
        if (!program) continue
        try {
          const result = await promisify(execFile)(program, args)
          return result.stdout.trim()
        } catch {}
      }
      throw Error(
        'Не найдена программа выбора папки. Установи zenity или введи путь вручную.',
      )
    }
    case 'project': {
      const p = project(b.path)
      changed()
      return p
    }
    case 'project-delete': {
      const p = sql('SELECT * FROM projects WHERE id=?').get(b.project)
      assert(p, 'Проект не найден')
      assert(!teamProjects.has(p.id), 'В этом проекте уже работает команда')
      const list = sql('SELECT id, status FROM sessions WHERE project=?').all(p.id)
      for (const s of list) {
        assert(!jobs.has(s.id), 'Сначала останови задачи проекта или дождись их завершения')
        assert(s.status !== 'running', 'Сначала останови задачи проекта или дождись их завершения')
      }
      const ids = list.map((s) => s.id)
      const clips = []
      for (const sid of ids)
        for (const r of sql("SELECT body FROM messages WHERE sid=? AND role='media'").all(sid)) {
          try {
            const id = JSON.parse(r.body).id
            if (id) clips.push(id)
          } catch {}
        }
      db.exec('BEGIN')
      try {
        for (const sid of ids) {
          sql('DELETE FROM messages WHERE sid=?').run(sid)
          sql('DELETE FROM tokens WHERE id=?').run(sid)
          sql('DELETE FROM schedules WHERE sid=?').run(sid)
          sql('DELETE FROM agent_usage WHERE sid=?').run(sid)
          sql('DELETE FROM sessions WHERE id=?').run(sid)
        }
        // Удаляется только запись в Forge. Папка проекта на диске не меняется.
        sql('DELETE FROM projects WHERE id=?').run(p.id)
        db.exec('COMMIT')
      } catch (err) {
        db.exec('ROLLBACK')
        throw err
      }
      media.forget(clips)
      changed()
      return true
    }
    case 'save-rules': {
      assert(typeof b.rules === 'string', 'Нужен текст правил')
      assert(
        b.rules.length <= MAX_RULES,
        'Правила длиннее ' + MAX_RULES + ' символов не сохраняются',
      )
      if (b.general === true) setPref('generalRules', b.rules)
      else {
        assert(
          sql('SELECT id FROM projects WHERE id=?').get(b.project),
          'Проект не найден',
        )
        sql('UPDATE projects SET rules=? WHERE id=?').run(b.rules, b.project)
      }
      changed()
      return true
    }
    case 'discover': {
      const r = await fetch(endpoint(b.url) + '/models', {
        headers: b.key ? { Authorization: 'Bearer ' + b.key } : {},
        signal: AbortSignal.timeout(5000),
        redirect: 'error',
      })
      assert(r.ok, 'HTTP ' + r.status)
      return (await r.json()).data.map((x) => x.id)
    }
    case 'model': {
      assert(
        b.model?.trim() && Number.isInteger(b.context) && b.context >= 2048,
      )
      const url = endpoint(b.url),
        model = b.model.trim(),
        vision = +!!b.vision
      if (b.id) {
        // Пустое поле ключа при изменении означает «оставь прежний».
        const old = sql('SELECT * FROM models WHERE id=?').get(b.id)
        assert(old, 'Модель не найдена')
        sql('UPDATE models SET url=?,model=?,key=?,vision=?,context=? WHERE id=?')
          .run(url, model, b.key || old.key, vision, b.context, b.id)
        changed()
        return b.id
      }
      const id = uuid()
      sql('INSERT INTO models VALUES(?,?,?,?,?,?)').run(
        id,
        url,
        model,
        b.key || '',
        vision,
        b.context,
      )
      changed()
      return id
    }
    case 'model-key': {
      const row = sql('SELECT key FROM models WHERE id=?').get(b.id)
      assert(row, 'Модель не найдена')
      return row.key || ''
    }
    case 'model-delete': {
      assert(
        !sql('SELECT 1 FROM sessions WHERE provider=?').get(b.id),
        'С этой моделью есть сессии — сначала удали их',
      )
      sql('DELETE FROM models WHERE id=?').run(b.id)
      rmSync(join(dir, 'profiles', String(b.id)), { recursive: true, force: true })
      changed()
      return true
    }
    case 'reveal':
      return media.reveal(String(b.media), b.open === true)
    case 'limits':
      return limits(b.agent, b.force === true)
    case 'catalog': {
      const p = sql('SELECT path FROM projects WHERE id=?').get(b.project)
      assert(p && ['Codex', 'Claude', 'Pi'].includes(b.agent))
      const local =
        b.provider && sql('SELECT id FROM models WHERE id=?').get(b.provider)
      return catalog(
        b.agent,
        p.path,
        local ? join(dir, 'profiles', local.id) : undefined,
      )
    }
    case 'new': {
      validateSettings(b)
      assert(sql('SELECT id FROM projects WHERE id=?').get(b.project))
      assert(['Codex', 'Claude', 'Pi'].includes(b.agent))
      if (b.agent === 'Pi')
        assert(
          models().some(
            (m) => m.provider === b.provider && m.model === b.model,
          ),
          'Добавь модель Pi',
        )
      const id = uuid()
      sql(
        "INSERT INTO sessions(id,project,title,agent,provider,model,effort,updated,status) VALUES(?,?,?,?,?,?,?,?,'idle')",
      ).run(
        id,
        b.project,
        'Новая сессия',
        b.agent,
        b.provider || '',
        b.model || '',
        b.effort || '',
        Date.now(),
      )
      changed()
      return id
    }
  }
  const s = sql(sessions + ' WHERE sessions.id=?').get(b.id)
  assert(s, 'Сессия не найдена')
  switch (action) {
    case 'usage':
      return {
        leader: {inputTokens:s.inputTokens, outputTokens:s.outputTokens},
        rows: sql(`SELECT u.*,substr(m.body,1,90) AS prompt FROM agent_usage u
          JOIN messages m ON m.id=u.turn AND m.sid=u.sid
          WHERE u.sid=? ORDER BY turn DESC,slot,u.rowid`).all(s.id),
      }
    case 'chat':
      return chatHistory.page(s.id, b.before, s.status === 'running')
    case 'details':
      return chatHistory.details(s.id, b.turn, b.worker)
    case 'history':
      return sql(
        'SELECT * FROM messages WHERE sid=? AND id<? ORDER BY id DESC LIMIT 80',
      )
        .all(s.id, b.before || Number.MAX_SAFE_INTEGER)
        .reverse()
    case 'send':
      ask(s, b)
      break
    case 'stop':
      jobs.get(s.id)?.()
      break
    case 'schedule':
      assert(Number.isInteger(b.minutes) && b.minutes >= 1 && b.minutes <= 10080,
        'Частота — от 1 до 10080 минут')
      assert(typeof b.text === 'string' && b.text.trim(), 'Нужен текст сообщения')
      sql('INSERT OR REPLACE INTO schedules VALUES(?,?,?,?)').run(
        s.id, b.minutes, b.text.trim(), Date.now() + b.minutes * 60000)
      changed()
      break
    case 'schedule-delete':
      sql('DELETE FROM schedules WHERE sid=?').run(s.id)
      changed()
      break
    case 'settings':
      assert(s.agent !== 'Pi')
      validateSettings(b)
      sql('UPDATE sessions SET model=?, effort=? WHERE id=?').run(
        b.model || '',
        b.effort || '',
        s.id,
      )
      changed()
      break
    case 'rename':
      assert(b.title.trim())
      sql('UPDATE sessions SET title=? WHERE id=?').run(b.title.trim(), s.id)
      changed()
      break
    case 'archive':
      sql('UPDATE sessions SET archived=1-archived WHERE id=?').run(s.id)
      changed()
      break
    case 'delete':
      assert(!jobs.has(s.id), 'Сначала останови задачу или дождись её завершения')
      const clips = sql("SELECT body FROM messages WHERE sid=? AND role='media'")
        .all(s.id)
        .map((r) => {
          try {
            return JSON.parse(r.body).id
          } catch {}
        })
      db.exec('BEGIN')
      try {
        sql('DELETE FROM messages WHERE sid=?').run(s.id)
        sql('DELETE FROM tokens WHERE id=?').run(s.id)
        sql('DELETE FROM schedules WHERE sid=?').run(s.id)
        sql('DELETE FROM agent_usage WHERE sid=?').run(s.id)
        sql('DELETE FROM sessions WHERE id=?').run(s.id)
        db.exec('COMMIT')
      } catch (err) {
        db.exec('ROLLBACK')
        throw err
      }
      media.forget(clips.filter(Boolean))
      changed()
      break
    default:
      throw Error('Нет такой команды')
  }
  return true
}
const files = {
  '/': 'web/index.html',
  '/ui.js': 'web/ui.js',
  '/dispatcher.js': 'web/dispatcher.js',
  '/file-link.js': 'web/file-link.js',
  '/reader.js': 'web/reader.js',
  '/voice.js': 'web/voice.js',
  '/style.css': 'web/style.css',
  '/marked.js': 'node_modules/marked/lib/marked.esm.js',
  '/purify.js': 'node_modules/dompurify/dist/purify.es.mjs',
}
const types = {
  mjs: 'text/javascript',
  html: 'text/html; charset=utf-8',
  js: 'text/javascript',
  css: 'text/css',
  svg: 'image/svg+xml',
  png: 'image/png',
}
createServer(async (req, res) => {
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; img-src 'self' data: blob:; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'none'",
  )
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
  const url = req.url
  try {
    // Файлы страницы запрашивает песочница, её origin равен null.
    const page = /^\/page\/([a-f0-9-]{36})(?:\/([^?#]*))?(?:\?.*)?$/.exec(url)
    if (page && (req.method === 'GET' || req.method === 'HEAD')) {
      assert(req.headers.host === host)
      return media.page(req, res, page[1], page[2])
    }
    assert(
      req.headers.host === host &&
        (!req.headers.origin || req.headers.origin === origin),
    )
    if (req.method === 'GET' || req.method === 'HEAD') {
      const clip = /^\/media\/([a-f0-9-]{36})$/.exec(url)
      if (clip) {
        assert(
          ['same-origin', 'none', undefined].includes(
            req.headers['sec-fetch-site'],
          ),
        )
        return media.serve(req, res, clip[1])
      }
      if (url === '/events') {
        assert(req.headers['sec-fetch-site'] === 'same-origin')
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.write('data: {"refresh":true}\n\n')
        clients.add(res)
        res.on('close', () => clients.delete(res))
        return
      }
      let file = Object.hasOwn(files, url) && files[url]
      if (/^\/icons\/[a-z0-9-]+\.svg$/.test(url))
        file = 'node_modules/lucide-static' + url
      if (/^\/[a-f0-9-]{36}\.png$/.test(url)) file = join(dir, url.slice(1))
      if (!file) {
        res.writeHead(404)
        return res.end()
      }
      res.setHeader('Content-Type', types[file.split('.').pop()])
      return res.end(readFileSync(file))
    }
    assert(
      req.method === 'POST' &&
        req.headers.origin === origin &&
        req.headers['content-type'] === 'application/json' &&
        req.headers['x-forge'] === '1',
      'Доступ запрещён',
    )
    let raw = ''
    req.setEncoding('utf8')
    for await (const part of req) {
      raw += part
      assert(raw.length < 160000000, 'Слишком большой запрос')
    }
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify(await api(url.slice(1), JSON.parse(raw))))
  } catch (e) {
    res.statusCode = 400
    res.end(JSON.stringify({ error: e.message }))
  }
}).listen(port, '127.0.0.1', () => {
  writeChatIndex()
  for (const { id } of sql(
    "SELECT id FROM sessions WHERE status='running'",
  ).all()) {
    append(id, 'error', 'Сервер был перезапущен')
    status(id, 'error')
  }
  // После запуска отсчёт идёт заново, чтобы просроченные сообщения не ушли все сразу.
  sql('UPDATE schedules SET next=?+minutes*60000').run(Date.now())
  setInterval(runSchedules, 5000)
  checkUpdate()
  setInterval(checkUpdate, 6 * 60 * 60 * 1000)
  console.log('Forge', origin, dir)
})
