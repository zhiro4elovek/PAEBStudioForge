import { marked } from '/marked.js'
import clean from '/purify.js'
// An already running server can serve the updated UI before it knows the new route.
const { fileLink } = await import('/file-link.js').catch(() => ({ fileLink: () => null }))
const $ = (q) => document.querySelector(q),
  el = (id) => $('#' + id)
const esc = (t) =>
  String(t ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('"', '&quot;')
const icon = (name) => `<i class="i-${name}"></i>`
for (const e of document.querySelectorAll('[data-icon]'))
  e.insertAdjacentHTML('afterbegin', icon(e.dataset.icon))
const form = $('form'),
  dialog = $('dialog'),
  area = $('textarea'),
  article = $('article'),
  log = el('log')
let dispatch
let state,
  project = localStorage.project,
  id = localStorage.sid,
  agent = 'Codex',
  model = '',
  effort = '',
  provider = '',
  archive = false,
  onlyActive = localStorage.onlyActive === '1'
let pngs = [],
  rows = [],
  older = false,
  seen = 0,
  drafts = new Map(),
  folded = new Set(),
  generation = 0,
  sending = false
// Свёрнутые блоки хода: что раскрыто и какой статус уже нарисован.
let shownStatus = ''
const SEP = '\u001f',
  AGENT_TOOLS = new Set(['Agent', 'Task']),
  opened = new Set()
const active = () => state.sessions.find((s) => s.id === id)
const folder = () => state.projects.find((p) => p.id === project)
const bottom = () => (log.scrollTop = log.scrollHeight)
const draftKey = () => id || project
async function api(action, b = {}) {
  const r = await fetch('/' + action, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forge': '1' },
    body: JSON.stringify(b),
  })
  const data = await r.json()
  if (!r.ok) throw Error(data.error)
  return data
}
const reader = await import('/reader.js').then(m => m.mountReader(api, toast), () => ({ attach() {}, close() {} }))
let timeout
function toast(text) {
  el('toast').textContent = text
  el('toast').hidden = false
  clearTimeout(timeout)
  timeout = setTimeout(() => (el('toast').hidden = true), 4500)
}
function warn(e) {
  if (dialog.open) {
    $('output').textContent = e.message
    return
  }
  toast(e.message)
}
window.addEventListener('unhandledrejection', (e) => warn(e.reason))
function modal(title, html, submit) {
  dialog.querySelector('h2').textContent = title
  form.innerHTML = html + '<output></output>'
  form.onsubmit = async (e) => {
    e.preventDefault()
    if (submit) await submit(new FormData(form))
  }
  if (!dialog.open) dialog.showModal()
  form.querySelector('input, textarea')?.focus()
}
function rulesDialog(title, hint, value, body, saved) {
  modal(
    title,
    `<small>${esc(hint)}</small>
     <textarea name="rules" rows="10" placeholder="Например: отвечай кратко; не меняй файлы вне src…">${esc(value || '')}</textarea>
     <div class="row">
       <button type="button" data-act="close" class="dismiss">Отмена</button>
       <button class="primary">Сохранить</button>
     </div>`,
    async (f) => {
      await api('save-rules', { ...body, rules: f.get('rules') || '' })
      dialog.close()
      await refresh()
      toast(saved)
    },
  )
  form.querySelector('textarea')?.focus()
}
function scheduleDialog(sid = id) {
  const current = state.schedules.find((x) => x.sid === sid)
  modal(
    'Планировщик',
    `<small>В срок Forge проверяет чат. Если агент там не работает, Forge отправляет текст.</small>
     <label>Частота, минут<input type="number" name="minutes" min="1" max="10080" value="${current?.minutes ?? 30}" required></label>
     <label>ID чата<input name="id" value="${esc(sid)}" placeholder="Меню ⋯ у чата → Копировать ID" required></label>
     <label>Текст<textarea name="text" rows="4" required>${esc(current?.text)}</textarea></label>
     <div class="row">
       <button type="button" data-act="close" class="dismiss">Отмена</button>
       <button class="primary">Сохранить</button>
     </div>` +
      state.schedules
        .map((x) => {
          const title = state.sessions.find((s) => s.id === x.sid)?.title || x.sid
          return `<div class="row">${btn('schedules', x.minutes + ' мин · ' + title, 'pencil', x.sid)}${btn('scheduleDel', 'Удалить', 'trash-2', x.sid, 'dismiss')}</div>`
        })
        .join(''),
    async (f) => {
      await api('schedule', { id: f.get('id').trim(), minutes: +f.get('minutes'), text: f.get('text') })
      dialog.close()
      await refresh()
      toast('Расписание сохранено')
    },
  )
}
function btn(action, label, symbol, key = '', cls = '') {
  return `<button type="button" class="${cls}" data-act="${action}" data-key="${esc(key)}">${icon(symbol)}<span class="cut">${esc(label)}</span></button>`
}
function sidebar() {
  const q = el('search').value.toLowerCase()
  $('nav').innerHTML =
    state.projects
      .map((p) => {
        const list = state.sessions.filter(
          (s) =>
            s.project === p.id &&
            (onlyActive ? s.status === 'running' : !!s.archived === archive) &&
            s.title.toLowerCase().includes(q),
        )
        if (!list.length && (q || archive || onlyActive)) return ''
        return (
          `<div class="row ${p.id === project ? 'current' : ''}">${btn('fold', p.name, folded.has(p.id) ? 'folder' : 'folder-open', p.id)}
      <button title="Новая сессия" data-act="new" data-key="${p.id}">${icon('plus')}</button
      ><button class="dots" data-menu="project" popovertarget="chatMenu" data-key="${p.id}" aria-label="Действия с проектом «${esc(p.name)}»" title="Правила проекта">${icon('ellipsis')}</button></div>` +
          (folded.has(p.id) && !q && !onlyActive
            ? ''
            : list
                .map(
                  (s) =>
                    `<div class="chat-row">
                      <button class="session ${id === s.id ? 'selected' : ''}" data-act="open" data-key="${s.id}" title="${esc(s.title)}"><b class="dot ${s.status}"></b><span>${esc(s.title)}</span><small>${s.agent}</small></button>
                      <button class="dots" popovertarget="chatMenu" data-key="${s.id}" aria-label="Действия с чатом «${esc(s.title)}»">${icon('ellipsis')}</button>
                    </div>`,
                )
                .join(''))
        )
      })
      .join('') || `<p>${onlyActive ? 'Нет активных сессий' : 'Нет сессий'}</p>`
  $('[data-act=archiveView]').classList.toggle('selected', archive && !onlyActive)
  $('[data-act=activeView]').classList.toggle('selected', onlyActive)
}
const number = new Intl.NumberFormat('ru-RU')
function renderTokens(s) {
  const input = (s?.inputTokens ?? 0) + (s?.workerInput ?? 0)
  const output = (s?.outputTokens ?? 0) + (s?.workerOutput ?? 0)
  el('tokens').disabled = !s || !state.usageDetails
  el('tokens').title = state.usageDetails ? 'Расход по агентам и запросам' : 'Перезапусти Forge для детализации'
  el('tokens').textContent =
    s && s.status !== 'idle' && s.inputTokens == null && s.workerInput == null
      ? 'Токены · нет данных'
      : `Токены ${number.format(input + output)} · вход ${number.format(input)} · выход ${number.format(output)}`
  if (dialog.open && el('usagePanel') && s?.id === usageSession) scheduleUsage()
}
let usageSession, usageTimer, usageSeq = 0
function scheduleUsage() {
  if (usageTimer) return
  usageTimer = setTimeout(() => {
    usageTimer = null
    if (dialog.open && el('usagePanel')) loadUsage().catch(warn)
  }, 350)
}
function tokenDetails() {
  usageSession = id
  modal('Расход токенов', `
    <select id="usageTurn" aria-label="Период"><option value="">Вся сессия</option></select>
    <div id="usagePanel">Загрузка…</div>
    <small>Вход включает кэш. Прочерк означает, что агент не передал данные. Суммы учитывают только полученные значения.</small>`)
  return loadUsage()
}
async function loadUsage() {
  const seq = ++usageSeq
  const {rows,leader} = await api('usage', {id:usageSession})
  const panel = el('usagePanel'), select = el('usageTurn')
  if (seq !== usageSeq || !panel || !dialog.open) return
  const turns = new Map(rows.map(r => [String(r.turn), r.prompt || 'Изображение']))
  if (select.options.length !== turns.size + 1) {
    const current = select.value
    select.length = 1
    let n = turns.size
    for (const [key,prompt] of turns)
      select.add(new Option('№' + n-- + ' · ' + prompt, key))
    select.value = current
  }
  const phases = {chat:'Ответ',plan:'Планирование',final:'Проверка и ответ',work:'Первая попытка',retry:'Повтор'}
  function phaseLabel(phase) {
    const [key, round] = phase.split('-')
    return (phases[key] || key) + (round ? ' · раунд ' + (Number(round) + 1) : '')
  }
  phases.replan = 'Исправление плана'
  for (const key of teamKeys(TEAM_MAX)) phases['recover'+key] = 'Разбор сбоя ' + key
  Object.assign(phases, {propose:'Своё мнение', summary:'Итог совета'})
  for (const n of [1,2,3]) Object.assign(phases, {['discuss'+n]:'Обсуждение ' + n,
    ['vote'+n]:'Голосование ' + n, ['draft'+n]:'Проект решения ' + n})
  const councilPhase = /^(propose|discuss|vote|draft|summary)/
  function draw() {
    const list = rows.filter(r => !select.value || String(r.turn) === select.value)
    const groups = new Map()
    function add(key, label, model, r) {
      if (!groups.has(key)) groups.set(key, {label,model,parts:new Map()})
      const g = groups.get(key)
      if (!g.parts.has(r.phase)) g.parts.set(r.phase,{})
      for (const item of [g,g.parts.get(r.phase)]) {
        if (r.inputTokens == null) { item.missing = true; continue }
        item.input = (item.input || 0) + r.inputTokens
        item.output = (item.output || 0) + r.outputTokens
      }
    }
    for (const r of list) {
      const name = [r.agent,r.provider,r.model].filter(Boolean).join(' · ')
      const council = councilPhase.test(r.phase)
      const role = !r.slot ? (council ? 'Модератор' : 'Ведущий') : (council ? 'Участник ' + 'ABCDEFG'[r.slot] : 'Исполнитель ' + r.slot)
      add(JSON.stringify([role,name]), role, name, r)
    }
    const sum = (array,field) => array.reduce((n,r) => n + (r[field] || 0),0)
    if (!select.value && leader.inputTokens != null) {
      const known = rows.filter(r => r.slot === 0)
      const inputTokens = leader.inputTokens - sum(known,'inputTokens')
      const outputTokens = leader.outputTokens - sum(known,'outputTokens')
      if (inputTokens > 0 || outputTokens > 0)
        add('prior','Ведущий','До начала детализации',{inputTokens,outputTokens,slot:0})
    }
    const ordered = [...groups.values()].sort((a,b) => a.label.localeCompare(b.label,'ru'))
    const fmt = n => n == null ? '—' : number.format(n)
    const cells = r => [r.input,r.output,r.input == null ? null : r.input+r.output]
      .map(n => '<td>' + fmt(n) + '</td>').join('')
    const total = ordered.some(r => r.input != null)
      ? {input:sum(ordered,'input'),output:sum(ordered,'output')} : {}
    panel.innerHTML = !ordered.length ? 'Пока нет данных' :
      '<table><thead><tr><th>Агент</th><th>Вход</th><th>Выход</th><th>Всего</th></tr></thead><tbody>' +
      ordered.map(g => '<tr><th>' + g.label + '<small>' + esc(g.model) + '</small></th>' + cells(g) + '</tr>' +
        (g.parts.size > 1 ? [...g.parts].map(([phase,p]) =>
          '<tr class="usagePart"><th>' + esc(phaseLabel(phase)) + '</th>' + cells(p) + '</tr>').join('') : '')
      ).join('') + '</tbody><tfoot><tr><th>' + (ordered.some(r=>r.missing) ? 'Известно' : 'Итого') +
      '</th>' + cells(total) + '</tr></tfoot></table>'
  }
  select.onchange = draw
  draw()
}
// Два пучка медных нитей и искры. Рисуем один раз, без цикла анимации.
function drawEmbers(canvas) {
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  const { width, height } = canvas
  ctx.translate(width / 2, height / 2)
  ctx.globalCompositeOperation = 'lighter'
  for (const side of [-1, 1]) {
    const light = ctx.createLinearGradient(0, 0, side * width / 2, 0)
    light.addColorStop(0, '#ff642000')
    light.addColorStop(.24, '#ff803c28')
    light.addColorStop(.68, '#ff793cd9')
    light.addColorStop(1, '#ff723b77')
    ctx.strokeStyle = light
    const curve = (x, t) =>
      42 - 115 * x + (68 + x * 98) * Math.sin(7 * x + 2.7 * t + .55 * side)
      + 95 * t * Math.cos(5 * x - side) + 24 * Math.sin(12 * x + side + t)
    for (let i = 0; i < 62; i++) {
      ctx.beginPath()
      ctx.globalAlpha = i % 13 === 0 ? .72 : .32
      ctx.lineWidth = i % 13 === 0 ? 1.6 : 1
      for (let u = 0; u <= width / 2; u += 4)
        ctx.lineTo(side * u, curve(u * 2 / width, i / 61))
      ctx.stroke()
    }
    for (let i = 0; i < 1700; i++) {
      const x = Math.random()
      const y = curve(x, Math.random()) +
        (Math.random() - .5) * (i % 3 ? 110 : height)
      const r = .5 + Math.random() ** 6 * 2.4
      ctx.globalAlpha = Math.random() * Math.min(1, x * x * 6) * (r / 3)
      ctx.fillStyle = i % 3 ? '#ff8b42' : '#ffca91'
      ctx.beginPath()
      ctx.arc(side * x * width / 2, y, r, 0, Math.PI * 2)
      ctx.fill()
    }
  }
}

let embersDrawn = false
function render() {
  const s = active(),
    running = s?.status === 'running'
  // Ход закончился — снимаем «идёт…» и метки незавершённых вызовов.
  if (s && s.id + s.status !== shownStatus && rows.length) relayoutLast()
  shownStatus = s ? s.id + s.status : ''
  renderTokens(s)
  showTeam()
  renderLimits(s?.agent || agent)
  sidebar()
  $('main').classList.toggle('empty', !s)
  el('welcome').hidden = !!s
  if (!s && !embersDrawn) {
    drawEmbers(el('embers'))
    embersDrawn = true
  }
  el('folder').innerHTML =
    icon('folder') + '<span class="cut">' + esc(folder().path) + '</span>' + icon('chevron-down')
  el('folder').title = folder().path
  el('crumb').innerHTML =
    icon('folder') + '<span class="cut">' + esc(folder().name) + '</span>' +
    icon('chevron-right') + '<strong class="cut">' +
    esc(s?.title || 'Новая сессия') +
    '</strong>'
  for (const a of ['rename', 'archive']) $('header [data-act=' + a + ']').hidden = !s
  el('status').textContent = running ? 'Работает' : ''
  el('status').title = running ? 'Агент работает' : ''
  el('agent').innerHTML =
    icon('cpu') +
    '<span>' +
    esc(
      (s?.agent || agent) === 'Pi'
        ? 'Pi · ' + (s?.model ?? model)
        : s?.agent || agent,
    ) +
    '</span>' +
    icon('chevron-down')
  el('settings').hidden = (s?.agent || agent) === 'Pi'
  el('settings').textContent =
    (s?.model || (!s && model) || 'Модель') +
    ' · ' +
    ((s?.effort ?? effort) || 'Auto')
  // Во время работы сообщение уходит агенту без остановки, квадрат — отдельно.
  el('send').innerHTML = icon('arrow-up')
  el('send').title = running ? 'Добавить к текущей задаче без остановки' : 'Отправить'
  el('stop').hidden = !running
  area.placeholder = running
    ? 'Уточни задачу — агент учтёт это без остановки…'
    : 'Опиши задачу или вставь скриншот…'
}
// Preserve drive letters and file:/// paths as inert fragments during sanitization.
clean.addHook('uponSanitizeAttribute', (node, attr) => {
  if (node.nodeName === 'A' && attr.attrName === 'href' && fileLink(attr.attrValue))
    attr.attrValue = '#local-' + attr.attrValue
})
function markdown(node, body, local = false) {
    node.innerHTML = clean.sanitize(marked.parse(body), {
      USE_PROFILES: { html: true },
      FORBID_TAGS: [
        'form', 'input', 'button', 'img', 'style', 'video', 'audio', 'iframe',
      ],
      FORBID_ATTR: ['style', 'id', 'name', 'class', 'data-act', 'data-key'],
      ALLOW_DATA_ATTR: false,
    })
    for (const a of node.querySelectorAll('a')) {
      const href = a.getAttribute('href') || ''
      if (/^https?:\/\//i.test(href)) {
        a.target = '_blank'
        a.rel = 'noopener noreferrer'
      } else {
        a.removeAttribute('href')
        const raw = href.slice(7)
        const link = local && href.startsWith('#local-') && fileLink(raw)
        if (!link) continue
        a.href = '#viewer'
        a.title = link.path
        a.onclick = (event) => {
          event.preventDefault()
          if (link.type === 'page') viewLinkedPage(raw)
          else viewDocument(raw, link)
        }
      }
    }
}
// Сегодня — только часы и минуты, раньше — ещё и дата. Полное время в подсказке.
function sentTime(time) {
  const node = document.createElement('time')
  const date = new Date(time),
    now = new Date()
  const options = { hour: '2-digit', minute: '2-digit' }
  if (date.toDateString() !== now.toDateString())
    Object.assign(options, { day: 'numeric', month: 'short' })
  if (date.getFullYear() !== now.getFullYear()) options.year = 'numeric'
  node.className = 'sent'
  node.dateTime = date.toISOString()
  node.title = date.toLocaleString('ru-RU')
  node.textContent = date.toLocaleString('ru-RU', options)
  return node
}
function paint(r) {
  const node = document.createElement('div')
  node.className = r.role
  node.id = 'm' + r.id
  if (r.role === 'assistant') {
    markdown(node, r.body, true)
  } else if (r.role === 'tool') {
    const [title, ...out] = r.body.split('\n')
    node.innerHTML =
      '<details><summary>' +
      esc(title) +
      '　' +
      esc(out[0]?.slice(0, 75)) +
      '</summary><pre>' +
      esc(out.join('\n')) +
      '</pre></details>'
  } else if (r.role === 'media') {
    const m = clip(r)
    if (!m) return node
    const src = '/media/' + m.id,
      k = kind(m)
    node.innerHTML =
      k === 'audio'
        ? `<div class="clip">${btn('view', m.name, 'music', r.id)}<audio controls preload="metadata" src="${src}"></audio></div>`
        : k === 'page'
        ? `<div class="clip">${btn('view', m.name, 'globe', r.id)}</div>`
        : `<button class="thumb" data-act="view" data-key="${r.id}" title="${esc(m.name)}">${
            k === 'video'
              ? `<video src="${src}#t=0.1" preload="metadata" muted></video>${icon('play')}`
              : `<img src="${src}" alt="" loading="lazy">`
          }<span class="cut">${esc(m.name)}</span></button>`
  } else {
    node.textContent = r.body
    if (r.image)
      node.insertAdjacentHTML(
        'beforeend',
        '<br>' +
          shots(r)
            .map(
              (x) =>
                `<button class="shot" data-act="view" data-key="${x.key}" title="Открыть"><img src="${esc(x.src)}" alt="Скриншот"></button>`,
            )
            .join(''),
      )
  }
  if (r.body && ['assistant','user'].includes(r.role)) reader.attach(node)
  if (r.time && ['assistant','user','error'].includes(r.role)) node.append(sentTime(r.time))
  return node
}
// Внутри хода сворачиваем только соседние действия инструментов.
function parseTool(r) {
  const nl = r.body.indexOf('\n')
  const head = nl < 0 ? r.body : r.body.slice(0, nl)
  const [name, tid = '', parent = ''] = head.split(SEP)
  return { r, name, tid, parent, data: nl < 0 ? '' : r.body.slice(nl + 1) }
}
function gist(name, data) {
  let input
  try {
    input = JSON.parse(data)
  } catch {
    return data.split('\n').find((l) => l.trim()) || ''
  }
  if (!input || typeof input !== 'object') return String(input ?? '')
  for (const k of ['description', 'command', 'file_path', 'path', 'pattern',
    'url', 'query', 'prompt', 'cmd'])
    if (typeof input[k] === 'string' && input[k].trim()) return input[k]
  const first = Object.values(input).find((v) => typeof v === 'string' && v.trim())
  return first || ''
}
function cut(t, n = 90) {
  t = String(t || '').replace(/\s+/g, ' ').trim()
  return t.length > n ? t.slice(0, n - 1) + '…' : t
}
function fold(key, cls, summaryHtml, children) {
  const d = document.createElement('details')
  d.className = cls
  d.dataset.fold = key
  d.open = opened.has(key)
  d.innerHTML = '<summary>' + summaryHtml + '</summary>'
  const body = document.createElement('div')
  body.className = 'fold-body'
  body.append(...children)
  d.append(body)
  return d
}
function loading() {
  const n = document.createElement('small')
  n.textContent = 'Загрузка…'
  return n
}
function pre(text) {
  const p = document.createElement('pre')
  p.textContent = text
  return p
}
function note(text) {
  const n = document.createElement('div')
  n.className = 'step-text'
  markdown(n, text, true)
  return n
}
// Строит дерево шагов: вызовы с их результатами, агенты с детьми, реплики.
function steps(rows) {
  const top = [],
    calls = new Map(),
    open = []
  const scope = (parent) => calls.get(parent)?.children || top
  for (const r of rows) {
    if (r.role !== 'tool') {
      top.push({ kind: 'message', r })
      continue
    }
    if (r.lazy) {
      top.push({ kind: 'lazy', r })
      continue
    }
    const t = parseTool(r)
    if (t.name === 'Агент пишет') {
      scope(t.parent).push({ kind: 'text', r, text: t.data })
      continue
    }
    if (t.name === 'Результат') {
      const call =
        (t.tid && calls.get(t.tid)) ||
        open.find((c) => !c.result && !c.tid)
      if (call && !call.result) call.result = t.data
      else scope(t.parent).push({ kind: 'orphan', r, text: t.data })
      continue
    }
    const item = {
      kind: AGENT_TOOLS.has(t.name) ? 'agent' : 'call',
      r,
      name: t.name,
      tid: t.tid,
      data: t.data,
      result: null,
      children: [],
    }
    if (t.tid) calls.set(t.tid, item)
    open.push(item)
    scope(t.parent).push(item)
  }
  // Связываем результаты с вызовами до группировки, даже если между ними есть текст.
  const blocks = []
  for (const item of top) {
    if (item.kind === 'message') blocks.push(item)
    else if (blocks.at(-1)?.kind === 'group') blocks.at(-1).items.push(item)
    else blocks.push({ kind: 'group', r: item.r, items: [item] })
  }
  return blocks
}
function count(items) {
  let tools = 0,
    agents = 0
  for (const i of items) {
    if (i.kind === 'lazy') {
      tools += i.r.tools
      agents += i.r.agents
    }
    if (i.kind === 'call') tools++
    if (i.kind === 'agent') {
      agents++
      const c = count(i.children)
      tools += c.tools
      agents += c.agents
    }
  }
  return { tools, agents }
}
function plural(n, one, few, many) {
  const m10 = n % 10,
    m100 = n % 100
  return n + ' ' + (m10 === 1 && m100 !== 11 ? one
    : m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14) ? few : many)
}
function paintStep(i, running) {
  if (i.kind === 'lazy') return loading()
  if (i.kind === 'text') return note(i.text)
  if (i.kind === 'orphan')
    return fold('c' + i.r.id, 'step', '<b>Результат</b> <span>' + esc(cut(i.text)) + '</span>', [pre(i.text)])
  const mark = i.result !== null ? '<span class="mark ok">✓</span>' : running ? '<span class="mark run">…</span>' : ''
  if (i.kind === 'agent') {
    let input = {}
    try {
      input = JSON.parse(i.data)
    } catch {}
    const kind = input.subagent_type ? ' · ' + esc(input.subagent_type) : ''
    const c = count(i.children)
    const inside = [
      ...i.children.map((x) => paintStep(x, running)),
    ]
    if (input.prompt)
      inside.unshift(fold('p' + i.r.id, 'step', '<b>Задание</b>', [pre(input.prompt)]))
    if (i.result !== null) {
      const res = note(i.result)
      res.classList.add('agent-result')
      inside.push(res)
    }
    return fold('c' + i.r.id, 'step agent',
      '<b>🤖 Агент' + kind + '</b> <span>' + esc(cut(gist(i.name, i.data))) + '</span>' +
      (c.tools ? ' <small>' + plural(c.tools, 'действие', 'действия', 'действий') + '</small>' : '') +
      ' ' + mark,
      inside)
  }
  const inside = [pre(i.data)]
  if (i.result !== null) {
    const label = document.createElement('div')
    label.className = 'step-label'
    label.textContent = 'Результат'
    inside.push(label, pre(i.result))
  }
  return fold('c' + i.r.id, 'step',
    '<b>' + esc(i.name) + '</b> <span>' + esc(cut(gist(i.name, i.data))) + '</span> ' + mark,
    inside)
}
// Карточка помощника хранит только сводку. События приходят после раскрытия.
function workerCards(section, rows, running, turn) {
  const other = []
  for (const row of rows) {
    if (row.role !== 'worker') {
      other.push(row)
      continue
    }
    const w = row.worker
    const busy = ['Работает','Ожидает'].includes(w.state)
    const state = busy && !running ? 'Прерван' : w.state
    const summary = '<b>' + esc(w.name + ' · ' + w.model) + '</b> ' +
      '<strong>' + esc(state) + '</strong> <span>' + esc(cut(w.task)) + '</span>'
    const body = w.ready ? w.events.map(e => pre(e.task ? 'Поручение\n' + e.task :
      e.result ? 'Результат · ' + e.state + '\n' + e.result : e.detail || e.state)) : [loading()]
    const node = fold('worker-' + turn + '-' + w.id, 'step agent worker', summary, body)
    if (!w.ready) node.lazy = { turn, row }
    section.append(node)
  }
  return other
}
// Живое событие помощника обновляет его карточку в текущем ходе.
function workerEvent(row) {
  let event
  try {
    event = JSON.parse(parseTool(row).data)
  } catch {
    return
  }
  const from = rows.findLastIndex((r) => r.role === 'user')
  let card = rows.findLast((r, i) => i > from && r.role === 'worker' && r.worker.id === event.id)
  if (!card) rows.push((card = { id: row.id, role: 'worker', worker: { id: event.id } }))
  const w = card.worker
  Object.assign(w, { name: event.name, model: event.model, state: event.state })
  if (event.task) w.task = event.task
  w.events?.push({ row: row.id, ...event })
}
// Догружает подробности раскрытого блока и перерисовывает только его ход.
async function loadDetails({ turn, row }) {
  const seq = generation
  const w = row.worker
  if (row.loading) return
  row.loading = true
  if (w) w.events = []
  try {
    const list = await api('details', { id, turn, worker: w?.id })
    if (seq !== generation) return
    if (w) {
      const last = list.at(-1)?.row || 0
      w.events = [...list, ...w.events.filter((e) => e.row > last)]
      w.ready = true
    } else {
      const start = rows.findIndex((r) => r.id === turn)
      if (start < 0) return
      let end = rows.findIndex((r, i) => i > start && r.role === 'user')
      if (end < 0) end = rows.length
      const part = rows.slice(start, end)
      const known = new Set(part.filter((r) => !r.lazy).map((r) => r.id))
      rows.splice(start, end - start,
        ...[...part.filter((r) => !r.lazy), ...list.filter((r) => !known.has(r.id))]
          .sort((a, b) => a.id - b.id))
    }
    const all = turns()
    const k = all.findIndex((t) => t[0].id === turn)
    if (k >= 0) el('t' + turn)?.replaceWith(paintTurn(all[k], k === all.length - 1))
  } finally {
    row.loading = false
  }
}
function paintTurn(list, last) {
  const section = document.createElement('section')
  section.className = 'turn'
  section.id = 't' + list[0].id
  const head = list[0].role === 'user' ? [list[0]] : []
  const rest = list.slice(head.length)
  const running = last && active()?.status === 'running'
  section.append(...head.map(paint))
  if (rest.length || running) {
    const author = document.createElement('div')
    author.className = 'author'
    author.innerHTML = '<svg class="logo" aria-hidden="true"><use href="#forge"/></svg>' +
      esc(active()?.agent || agent)
    section.append(author)
  }
  const blocks = steps(workerCards(section, rest, running, list[0].id))
  for (const block of blocks) {
    if (block.kind === 'message') {
      section.append(paint(block.r))
      continue
    }
    const { items } = block
    const inProgress = running && block === blocks.at(-1)
    const c = count(items)
    const parts = [
      c.tools && plural(c.tools, 'действие', 'действия', 'действий'),
      c.agents && plural(c.agents, 'агент', 'агента', 'агентов'),
    ].filter(Boolean)
    const node = fold('steps' + block.r.id, 'steps',
        'Ход работы' + (parts.length ? ' · ' + parts.join(' · ') : '') +
          (inProgress ? ' <span class="mark run">· идёт…</span>' : ''),
        items.map((i) => paintStep(i, inProgress)))
    const lazy = items.find((i) => i.kind === 'lazy')
    if (lazy) node.lazy = { turn: list[0].id, row: lazy.r }
    section.append(node)
  }
  return section
}
function turns() {
  const out = []
  for (const r of rows) {
    if (r.role === 'user' || !out.length) out.push([r])
    else out.at(-1).push(r)
  }
  return out
}
// Перерисовывает последний ход (и предыдущий — чтобы снять с него «идёт…»).
function relayoutLast() {
  const all = turns()
  all.slice(-2).forEach((t, k, list) => {
    const node = paintTurn(t, k === list.length - 1)
    const old = el(node.id)
    if (old) old.replaceWith(node)
    else article.append(node)
  })
}
article.addEventListener(
  'toggle',
  (e) => {
    const key = e.target.dataset?.fold
    if (!key) return
    if (e.target.open) {
      opened.add(key)
      if (e.target.lazy && e.target.isConnected)
        loadDetails(e.target.lazy).catch((err) => {
          e.target.open = false
          warn(err)
        })
    } else opened.delete(key)
  },
  true,
)
// Предыдущие ходы догружаются сами, когда прокрутка подходит к началу.
log.addEventListener('scroll', () => {
  const button = article.querySelector('[data-act=more]')
  if (button && !button.disabled && log.scrollTop < 800) act('more', '', button).catch(warn)
})
function history() {
  const all = turns()
  article.replaceChildren(...all.map((t, k) => paintTurn(t, k === all.length - 1)))
  galleryCount()
  if (older)
    article.insertAdjacentHTML(
      'afterbegin',
      btn('more', 'Показать предыдущие', 'history'),
    )
}
function preview() {
  el('preview').hidden = !pngs.length
  el('preview').innerHTML = pngs
    .map(
      (png, i) =>
        `<span><img alt="Вложение" src="data:image/png;base64,${png}" /><button data-act="remove" data-key="${i}" title="Убрать">${icon('x')}</button></span>`,
    )
    .join('')
}
function resize() {
  area.style.height = 'auto'
  area.style.height = area.scrollHeight + 'px'
}
function saveDraft() {
  if (area.value || pngs.length)
    drafts.set(draftKey(), { text: area.value, pngs })
  else drafts.delete(draftKey())
}
async function select(next = '', pid = project) {
  worktreeGrant = null
  hideCommands()
  unview()
  saveDraft()
  const seq = ++generation
  if (next !== id || pid !== project) draftTeam = draftCouncil = null
  id = localStorage.sid = next
  project = localStorage.project = active()?.project || pid
  archive = !!active()?.archived
  folded.delete(project)
  if (innerWidth < 761) document.body.classList.add('collapsed')
  const draft = drafts.get(draftKey())
  area.value = draft?.text || ''
  pngs = draft?.pngs || []
  preview()
  rows = []
  older = false
  seen = 0
  history()
  render()
  resize()
  area.focus()
  if (id) {
    const page = await api('chat', { id })
    if (seq !== generation) return
    rows = page.rows
    older = page.more
    seen = page.last
    history()
    bottom()
  }
}
let queue = Promise.resolve()
function refresh(reload = false) {
  queue = queue.catch(() => {}).then(() => loadState(reload))
  return queue
}
async function loadState(reload) {
  const data = await api('state')

  const first = !state
  state = data
  pushButton()
  updateButton()
  el('team').disabled = !data.hybrid
  el('council').disabled = !data.council
  $('[data-act=schedules]').disabled = !data.schedules
  if (!folder()) project = state.projects[0]?.id || ''
  if (data.dispatcher && !dispatch) {
    const {mount} = await import('/dispatcher.js')
    dispatch = mount({api, warn, icon, markdown, sentTime, reader, modelGroups, loadGroups, modelSelect,
      mic:()=>mic('dispatcher'), chooseMic, select, context:()=>({state,project,chat:id})})
  }
  if (reload) dispatch?.refresh()
  if (id && !active()) {
    const removed = id
    await select()
    drafts.delete(removed)
  } else if (first || reload) await select(active()?.id || '')
  else render()
}
// Общий переключатель: присылать ли результаты в Telegram. За компьютером его выключают.
function updateButton() {
  const b = el('update'),
    u = state?.update
  b.hidden = !u
  if (!u) return
  b.innerHTML = icon('download') + '<span>Обновить ' + esc(u.latest) + '</span>'
  b.title = u.notes
    ? 'Доступно обновление ' + u.latest + ': ' + u.notes
    : 'Доступно обновление ' + u.latest
  if (localStorage.updateSeen !== u.latest) {
    localStorage.updateSeen = u.latest
    toast('Доступно обновление Forge ' + u.latest)
  }
}
async function waitUpdate(target) {
  toast('Forge обновляется до ' + target + '…')
  const started = Date.now()
  for (;;) {
    await new Promise((r) => setTimeout(r, 1000))
    try {
      const s = await api('state')
      if (s.version === target) {
        location.reload()
        return
      }
    } catch {}
    if (Date.now() - started > 120000) {
      toast('Обновление не завершилось. Смотри update.log в папке данных Forge')
      return
    }
  }
}
function pushButton() {
  const b = el('push'),
    t = state?.telegram
  b.hidden = !t?.ready
  if (!t) return
  b.classList.toggle('on', t.push)
  b.setAttribute('aria-pressed', t.push)
  b.innerHTML = icon(t.push ? 'bell-ring' : 'bell-off') + '<span>Telegram</span>'
  b.title = t.push
    ? 'Результаты приходят в Telegram. Нажми, если ты за компьютером'
    : 'Telegram молчит, пока ты за компьютером. Нажми перед уходом, чтобы результаты приходили на телефон'
}
const TEAM_MAX = 30
function teamKeys(count) {
  const letters = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ']
  const keys = letters.slice(0, Math.min(count, letters.length))
  for (let i = 0; keys.length < count; i++) keys.push('A' + letters[i])
  return keys
}
let draftTeam = null
let worktreeGrant = null
function selectedTeam() {
  if (!state?.hybrid) return null
  return id ? JSON.parse(localStorage.getItem('hybrid.' + id) || 'null') : draftTeam
}
function saveTeam(members) {
  if (id) {
    if (members) localStorage.setItem('hybrid.' + id, JSON.stringify(members))
    else localStorage.removeItem('hybrid.' + id)
  } else draftTeam = members
  if (members) localStorage.setItem('hybrid.last', JSON.stringify(members))
  showTeam()
}
function showTeam() {
  const members = selectedTeam()
  const button = el('team')
  const armed = !!members && worktreeGrant === project
  button.classList.toggle('worktreeArmed', armed)
  button.classList.toggle('enabled', !!members)
  const labels = members?.map(m => m.model || m.agent)
  button.textContent = !members ? 'Гибрид' : new Set(labels).size === 1
    ? 'До ' + members.length + ' × ' + labels[0] : 'Гибрид · до ' + members.length
  button.title = !state.hybrid ? 'Перезапусти сервер Forge для настройки гибрида'
    : labels?.join(' + ') || 'Добавить исполнителей к текущему чату'
  if (armed) {
    button.textContent = '⚠ Worktree · ' + members.length
    button.title = 'Разрешение на следующий запрос · ' + folder().path
  }
  showCouncil()
}
function hybrid() {
  const context = generation
  const current = selectedTeam()
  const s = active()
  const leader = [s?.agent || agent, s?.model ?? model].filter(Boolean).join(' · ')
  const slots = current?.slice() || JSON.parse(localStorage.getItem('hybrid.last') || 'null') || []
  const groups = modelGroups()
  let count = current?.length || 0
  const first = groups.Pi.find(m => m.provider === 'basalt' && m.model === 'Qwen4-35B-A3B') || groups.Pi[0]
  modal('Гибрид', `
    <small>Ведущий · ${esc(leader)}</small>
    <small>Максимум помощников. Ведущий сам выбирает, кого запустить, и может работать один.</small>
    <div class="row" id="quantity">
      <input type="range" id="quantityRange" min="0" max="${TEAM_MAX}" step="1" aria-label="Максимум помощников">
      <output id="quantityValue" for="quantityRange"></output>
    </div>
    <div id="roster"></div>
    <div id="worktreeBox">
      <label><input type="checkbox" id="worktreeOnce" autocomplete="off">
        Разрешить Git worktree на один запрос</label>
      <small id="worktreeNote"></small>
    </div>
    <small id="hybridHint"></small>
    <div class="row">
      <button type="button" data-act="close" class="dismiss">Отмена</button>
      <button class="primary">Применить</button>
    </div>`, () => {
      if (context !== generation) throw Error('Чат изменился. Открой настройки заново.')
      worktreeGrant = count && once.checked && state.worktreeControl ? project : null
      if (count) saveCouncil(null)
      saveTeam(count ? slots.slice(0,count) : null)
      dialog.close()
      area.focus()
    })
  const roster = el('roster')
  const once = el('worktreeOnce')
  once.checked = worktreeGrant === project
  function worktreeNote() {
    el('worktreeNote').textContent = !state.worktreeControl
      ? 'Перезапусти сервер Forge для настройки worktree.'
      : once.checked
        ? 'Ведущий сможет создать одно дерево. Оно может занять сотни ГБ и останется на диске. Перед отправкой потребуется подтверждение.'
        : 'Worktree запрещён в инструкциях всей команды. Агенты работают в исходной папке. Это не системная блокировка Git.'
  }
  once.onchange = worktreeNote
  const available = () => Object.values(groups).flat()
  let picker = -1
  function hint() {
    const chosen = slots.slice(0,count)
    const invalid = chosen.length !== count || chosen.some(m => !m || !available().some(x => memberKey(x) === memberKey(m)))
    form.querySelector('.primary').disabled = invalid
    el('hybridHint').textContent = !count
      ? 'Работает только ведущий. Выбери число помощников или оставь гибрид выключенным.'
      : invalid ? 'Выбери доступную модель для каждого исполнителя.'
      : ['У всех агентов полный доступ, как в обычном чате. Даже при задании на анализ они могут менять файлы вне проекта и запускать команды. Границы работы задаёт ведущий в инструкции.',
         chosen.some(m => m.agent !== 'Pi' || m.provider === 'openai-codex') && 'Облачные исполнители получат запрос и данные из файлов.',
         chosen.some(m => m.agent === 'Pi' && m.provider !== 'openai-codex') && 'Запусти нужные серверы Pi. При нехватке слотов часть запросов ждёт в очереди.'
        ].filter(Boolean).join(' ')
  }
  function draw() {
    once.disabled = !count || !state.worktreeControl
    if (!count) once.checked = false
    worktreeNote()
    el('quantityRange').value = String(count)
    el('quantityValue').textContent = count ? 'До ' + count : 'Выкл.'
    if (picker >= count) picker = -1
    roster.replaceChildren()
    if (count) {
      const team = document.createElement('div')
      team.className = 'teamGrid'
      for (let i = 0; i < count; i++) {
        if (!slots[i]) slots[i] = slots[0] || first || null
        const chosen = slots[i]
        const known = chosen && available().find(x => memberKey(x) === memberKey(chosen))
        const card = document.createElement('button')
        card.type = 'button'
        card.className = 'teamCard'
        card.title = 'Выбрать модель для исполнителя ' + (i + 1)
        card.setAttribute('aria-pressed', String(picker === i))
        const num = document.createElement('span')
        num.className = 'teamNum'
        num.textContent = i + 1
        const name = document.createElement('span')
        name.className = 'teamModel'
        name.textContent = known ? known.label : chosen ? chosen.model || chosen.agent : 'Выбери модель'
        card.append(num, name)
        card.onclick = () => { picker = picker === i ? -1 : i; draw() }
        team.append(card)
      }
      roster.append(team)
      if (picker >= 0) {
        const chosen = slots[picker]
        const panel = document.createElement('div')
        panel.className = 'modelPicker'
        const caption = document.createElement('div')
        caption.className = 'modelPickerTitle'
        caption.textContent = 'Модель для исполнителя ' + (picker + 1)
        const grid = document.createElement('div')
        grid.className = 'modelGrid'
        for (const [name, models] of Object.entries(groups)) {
          if (!models.length) continue
          const title = document.createElement('div')
          title.className = 'modelGroup'
          title.textContent = name
          grid.append(title)
          for (const m of models) {
            const tile = document.createElement('button')
            tile.type = 'button'
            tile.className = 'modelTile'
            tile.textContent = m.label
            tile.title = m.label
            tile.setAttribute('aria-pressed', String(!!chosen && memberKey(m) === memberKey(chosen)))
            tile.onclick = () => {
              slots[picker] = available().find(x => memberKey(x) === memberKey(m)) || m
              picker = -1
              draw()
            }
            grid.append(tile)
          }
        }
        panel.append(caption, grid)
        roster.append(panel)
      }
    }
    if (count > 1) {
      const copy = document.createElement('button')
      copy.type = 'button'
      copy.className = 'copyFirst'
      copy.textContent = 'Первую модель всем'
      copy.onclick = () => { if (slots[0]) { slots.fill(slots[0],1,count); picker = -1; draw() } }
      roster.append(copy)
    }
    hint()
  }
  el('quantityRange').oninput = e => {
    const next = +e.target.value
    if (next === count) return
    count = next
    picker = -1
    draw()
  }
  draw()
  loadGroups(groups, () => roster.isConnected && draw())
}
const memberKey = m => JSON.stringify([m.agent, m.provider, m.model])
function modelGroups() {
  return {
    Pi: state.models.map(m => ({agent:'Pi', model:m.model, provider:m.provider,
      label:m.model + ' · ' + (m.url || m.provider)})),
    Codex: [{agent:'Codex', model:'', label:'Codex · по умолчанию'}],
    Claude: [{agent:'Claude', model:'', label:'Claude · по умолчанию'}],
  }
}
// Модели Codex и Claude приходят из CLI позже, список дополняется и перерисовывается.
function loadGroups(groups, redraw) {
  for (const source of ['Codex','Claude']) {
    getCatalog({source}).then(({models}) => {
      for (const m of models) if (m.value)
        groups[source].push({agent:source, model:m.value, label:m.label || m.value, levels:m.levels})
      redraw()
    }).catch(() => {})
  }
}
function modelSelect(groups, chosen) {
  const select = document.createElement('select')
  select.add(new Option('Выбери модель', ''))
  for (const [name, models] of Object.entries(groups)) {
    const group = document.createElement('optgroup')
    group.label = name
    for (const m of models) group.append(new Option(m.label, memberKey(m)))
    select.append(group)
  }
  select.value = chosen ? memberKey(chosen) : ''
  if (select.selectedIndex < 0) select.selectedIndex = 0
  return select
}
let draftCouncil = null
const COUNCIL_MAX = 6
function selectedCouncil() {
  if (!state?.council) return null
  return id ? JSON.parse(localStorage.getItem('council.' + id) || 'null') : draftCouncil
}
function saveCouncil(value) {
  if (id) {
    if (value) localStorage.setItem('council.' + id, JSON.stringify(value))
    else localStorage.removeItem('council.' + id)
  } else draftCouncil = value
  if (value) localStorage.setItem('council.last', JSON.stringify(value))
  showTeam()
}
const seatCount = members => members.reduce((n, m) => n + m.count, 0)
function showCouncil() {
  const value = selectedCouncil()
  const button = el('council')
  button.classList.toggle('enabled', !!value)
  const labels = value?.members.map(m => (m.count > 1 ? m.count + '× ' : '') + (m.model || m.agent))
  button.textContent = value ? 'Совет · ' + (seatCount(value.members) + 1) : 'Совет'
  button.title = !state.council ? 'Перезапусти сервер Forge для настройки совета'
    : value ? 'Модератор + ' + labels.join(' + ') + ' · раундов ' + value.rounds
    : 'Несколько моделей обсуждают задачу и приходят к общему решению'
}
function councilDialog() {
  const context = generation
  const current = selectedCouncil()
  const s = active()
  const leader = [s?.agent || agent, s?.model ?? model].filter(Boolean).join(' · ')
  const saved = current || JSON.parse(localStorage.getItem('council.last') || 'null')
  const groups = modelGroups()
  const first = groups.Pi.find(m => m.provider === 'basalt' && m.model === 'Qwen4-35B-A3B') || groups.Pi[0] || groups.Claude[0]
  const seats = saved?.members.map(m => ({...m})) || [{...first, count:2}]
  let rounds = saved?.rounds || 2
  modal('Совет', `
    <small>Модели независимо решают задачу, обсуждают позиции друг друга и голосуют за общее решение, пока не согласятся все.</small>
    <small>Участник A и модератор — агент чата · ${esc(leader)}. Он спорит наравне со всеми, затем сводит позиции в решение.</small>
    <small>Остальные участники · от 1 до ${COUNCIL_MAX}</small>
    <div id="seats"></div>
    <button type="button" id="addSeat">+ Добавить модель</button>
    <small>Раундов обсуждения</small>
    <div class="row" id="rounds" aria-label="Раундов обсуждения">
      ${[1,2,3].map(n => `<button type="button" data-n="${n}">${n}</button>`).join('')}
    </div>
    <small id="councilHint"></small>
    <div class="row">
      ${current ? '<button type="button" id="councilOff" class="dismiss">Выключить</button>' : ''}
      <button type="button" data-act="close" class="dismiss">Отмена</button>
      <button class="primary">Применить</button>
    </div>`, () => {
      if (context !== generation) throw Error('Чат изменился. Открой настройки заново.')
      saveTeam(null)
      saveCouncil({members:seats.map(({agent,provider,model,count}) => ({agent,provider,model,count})), rounds})
      dialog.close()
      area.focus()
    })
  if (current) el('councilOff').onclick = () => {
    if (context === generation) saveCouncil(null)
    dialog.close()
    area.focus()
  }
  const box = el('seats')
  const available = () => Object.values(groups).flat()
  const total = () => seatCount(seats)
  function hint() {
    const n = total()
    const invalid = n < 1 || n > COUNCIL_MAX || seats.some(m => !m.agent || !available().some(x => memberKey(x) === memberKey(m)))
    form.querySelector('.primary').disabled = invalid
    el('addSeat').disabled = n >= COUNCIL_MAX
    el('councilHint').textContent = invalid
      ? (n < 1 ? 'Добавь хотя бы одного участника.'
        : n > COUNCIL_MAX ? 'Не больше ' + COUNCIL_MAX + ' участников.'
        : 'Выбери доступную модель для каждой строки.')
      : ['Всего участников с модератором: ' + (n + 1) + '. У всех полный доступ, как в обычном чате. Во время обсуждения им запрещено менять файлы проекта. Если в запросе просишь изменения, модератор внесёт согласованное решение в конце.',
         seats.some(m => m.agent !== 'Pi' || m.provider === 'openai-codex') && 'Облачные участники получат запрос и данные из файлов.',
         seats.some(m => m.agent === 'Pi' && m.provider !== 'openai-codex') && 'Запусти нужные серверы Pi. Участники одной модели делят слоты сервера.'
        ].filter(Boolean).join(' ')
  }
  function draw() {
    for (const b of el('rounds').children)
      b.setAttribute('aria-pressed', String(+b.dataset.n === rounds))
    box.replaceChildren()
    seats.forEach((seat, i) => {
      const row = document.createElement('div')
      row.className = 'seat'
      const select = modelSelect(groups, seat.agent && seat)
      select.setAttribute('aria-label', 'Модель ' + (i+1))
      select.onchange = () => {
        const m = available().find(x => memberKey(x) === select.value)
        seats[i] = m ? {agent:m.agent, provider:m.provider, model:m.model, count:seat.count} : {count:seat.count}
        draw()
      }
      const count = document.createElement('div')
      count.className = 'count'
      count.innerHTML = `<button type="button" data-d="-1" title="Меньше">${icon('minus')}</button><span>${seat.count}</span><button type="button" data-d="1" title="Больше">${icon('plus')}</button>`
      count.onclick = e => {
        const d = +e.target.closest('[data-d]')?.dataset.d
        if (!d) return
        seat.count = Math.max(1, Math.min(COUNCIL_MAX, seat.count + d))
        draw()
      }
      count.children[0].disabled = seat.count <= 1
      count.children[2].disabled = total() >= COUNCIL_MAX
      const remove = document.createElement('button')
      remove.type = 'button'
      remove.title = 'Убрать'
      remove.innerHTML = icon('x')
      remove.disabled = seats.length < 2
      remove.onclick = () => { seats.splice(i, 1); draw() }
      row.append(select, count, remove)
      box.append(row)
    })
    hint()
  }
  el('addSeat').onclick = () => {
    const used = new Set(seats.map(memberKey))
    const next = available().find(m => !used.has(memberKey(m))) || first
    seats.push({agent:next.agent, provider:next.provider, model:next.model, count:1})
    draw()
  }
  el('rounds').onclick = e => {
    if (e.target.dataset.n) { rounds = +e.target.dataset.n; draw() }
  }
  draw()
  loadGroups(groups, () => box.isConnected && draw())
}
function picker() {
  modal(
    id ? 'Агент для новой сессии' : 'Выбери агента',
    (id
      ? '<small>Смена агента откроет новую сессию в этом проекте.</small>'
      : '') +
      btn('use', 'Codex · ChatGPT', 'bot', 'Codex') +
      btn('use', 'Claude Code', 'sparkles', 'Claude') +
      '<small>Pi · настроенные модели</small>' +
      state.models
        .map((m, k) =>
          btn('use', m.model + ' · ' + (m.url || m.provider), 'cpu', k),
        )
        .join('') +
      btn('models', 'Добавить модель', 'plus'),
  )
}
// Пресеты для вкладок добавления модели: адрес, контекст, картинки, подсказка.
const PRESETS = {
  openai: {
    label: 'OpenAI-совместимый',
    icon: 'server',
    url: 'http://127.0.0.1:8080/v1',
    context: 131072,
    vision: false,
  },
  deepseek: {
    label: 'DeepSeek',
    icon: 'cloud',
    url: 'https://api.deepseek.com',
    context: 131072,
    vision: true,
    note: 'Ключ с platform.deepseek.com в разделе API Keys. Оплата по токенам.',
  },
}
function tabOf(url) {
  try {
    const origin = new URL(url).origin
    return (
      Object.keys(PRESETS).find(
        (k) => new URL(PRESETS[k].url).origin === origin,
      ) || ''
    )
  } catch {
    return ''
  }
}
function highlightTabs() {
  const t = tabOf(form.elements.url.value)
  for (const b of el('tabs')?.children || [])
    b.setAttribute('aria-pressed', String(b.dataset.key === t))
}
function local(edit) {
  const p = PRESETS[tabOf(edit?.url || '')] || PRESETS.openai
  const keyHint = edit
    ? 'Новый ключ, пусто — оставить прежний'
    : 'API-ключ' + (p.note ? '' : ', если нужен')
  modal(
    edit ? 'Изменить модель' : 'Добавить модель',
    `<small>OpenAI-совместимый сервер: локальный или облачный API</small>
    <div class="row" id="tabs">
      ${Object.entries(PRESETS)
        .map(([k, t]) => btn('tab', t.label, t.icon, k))
        .join('')}
    </div>
    <input name="url" value="${esc(edit?.url || p.url)}" required>
    <input name="key" type="password" autocomplete="off" placeholder="${keyHint}" value="${esc(edit?.key || '')}">
    <small>${p.note || 'Ключ сохраняется в локальной БД без шифрования.'}</small>
    <div class="row">
      ${btn('check', 'Проверить связь', 'plug')}${btn('discover', 'Обновить список', 'refresh-cw')}${edit ? btn('showKey', 'Показать ключ', 'key-round', edit.id) : ''}
    </div>
    <input list="choices" name="model" placeholder="ID модели" value="${esc(edit?.model || '')}" required><datalist id="choices"></datalist>
    <label>Размер контекста<input type="number" name="context" value="${edit?.context ?? p.context}" min="2048" step="2" required></label>
    <label><input type="checkbox" name="vision"${edit ? (edit.vision ? ' checked' : '') : p.vision ? ' checked' : ''}> Поддерживает изображения</label>
    <div class="row">
      <button type="button" class="dismiss" data-act="close">Отмена</button>
      <button class="primary">${edit ? 'Обновить' : 'Сохранить'}</button>
    </div>` +
      state.models
        .filter((m) => m.url)
        .map(
          (m) =>
            `<div class="row">${btn('editModel', m.model + ' · ' + m.url, 'pencil', m.provider)}${btn('modelDel', 'Удалить', 'trash-2', m.provider, 'dismiss')}</div>`,
        )
        .join(''),
    async (f) => {
      const b = Object.fromEntries(f)
      const row = await api('model', { ...b, context: +b.context, id: edit?.id })
      await refresh()
      dialog.close()
      if (edit) return
      effort = ''
      agent = 'Pi'
      provider = row
      model = b.model.trim()
      await select()
    },
  )
  highlightTabs()
  form.elements.url.oninput = highlightTabs
}
async function send() {
  if (sending || (!area.value.trim() && !pngs.length)) return
  const running = active()?.status === 'running'
  hideCommands()
  if (running) return steer()
  if (area.value.trim() === '/') return suggest()
  const localCommand = shortcuts().find(
    (c) => '/' + c.name === area.value.trim(),
  )
  if (localCommand) return complete(localCommand)
  const worktreeProject = selectedTeam() && worktreeGrant === project && state.worktreeControl
    ? project : null
  if (worktreeProject && !window.confirm(
    'Разрешить ведущему создать одно Git worktree для следующего запроса?\n\n' +
    folder().path + '\n\nДерево может занять сотни ГБ. Автоматического удаления нет. Отмена сохранит текст и снимет разрешение.'
  )) {
    worktreeGrant = null
    showTeam()
    return
  }
  worktreeGrant = null
  showTeam()
  sending = true
  const text = area.value,
    team = selectedTeam(),
    council = team ? null : selectedCouncil(),
    images = pngs,
    seq = generation
  try {
    let target = id
    if (!target) {
      target = await api('new', { project, agent, provider, model, effort })
      await refresh()
    }
    await api('send', { id: target, text, team, council, pngs: images, worktreeProject })
    if (seq === generation) {
      if (area.value === text && pngs === images) {
        area.value = ''
        pngs = []
        preview()
        resize()
      }
      if (!id) {
        await select(target)
        if (id === target) { saveTeam(team); saveCouncil(council) }
      }
      bottom()
    }
  } finally {
    sending = false
  }
}
// Уточнение в работающую сессию: без гибрида и worktree, сервер передаст его агенту.
async function steer() {
  if (area.value.trim().startsWith('/'))
    return warn(Error('Команды / доступны после завершения ответа'))
  sending = true
  const text = area.value,
    images = pngs,
    seq = generation
  try {
    await api('send', { id, text, pngs: images })
    if (seq === generation && area.value === text && pngs === images) {
      area.value = ''
      pngs = []
      preview()
      resize()
      bottom()
    }
  } finally {
    sending = false
  }
}
async function act(a, k, node) {
  switch (a) {
    case 'usage':
      return tokenDetails()
    case 'update': {
      const u = state.update
      if (!u) return
      return modal(
        'Обновить Forge?',
        `<div>Forge обновится до версии ${esc(u.latest)} и перезапустится. Активные задачи должны быть завершены. Проекты и данные сохранятся.</div>
         ${u.notes ? `<div class="row"><small>${esc(u.notes)}</small></div>` : ''}
         <div class="row">
           <button type="button" data-act="close" class="dismiss">Отмена</button>
           <button class="primary">Обновить и перезапустить</button>
         </div>`,
        async () => {
          await api('update')
          dialog.close()
          await waitUpdate(u.latest)
        },
      )
    }
    case 'push':
      state.telegram.push = await api('telegram', { push: !state.telegram.push })
      return pushButton()
    case 'hybrid':
      return hybrid()
    case 'council':
      return councilDialog()
    case 'close':
      return dialog.close()
    case 'generalRules':
      return rulesDialog(
        'Общие правила',
        'Добавляются к каждому запросу во всех чатах и проектах. Пустое поле — правил нет.',
        state.generalRules,
        { general: true },
        'Общие правила сохранены',
      )
    case 'projectRules': {
      const p = state.projects.find((x) => x.id === k)
      if (!p) return
      return rulesDialog(
        'Правила проекта · ' + p.name,
        'Действуют во всех чатах этого проекта. Если расходятся с общими, проект имеет приоритет.',
        p.rules,
        { project: p.id },
        'Правила проекта сохранены',
      )
    }
    case 'schedules':
      return scheduleDialog(k || id)
    case 'scheduleDel':
      await api('schedule-delete', { id: k })
      await refresh()
      return scheduleDialog()
    case 'collapse':
      return document.body.classList.toggle('collapsed')
    case 'new':
    case 'open':
    case 'chooseProject':
      dialog.close()
      return select(
        a === 'open' ? k : '',
        a === 'open' ? project : k || project,
      )
    case 'archiveView':
      archive = onlyActive || !archive
      onlyActive = false
      localStorage.onlyActive = ''
      return sidebar()
    case 'activeView':
      onlyActive = !onlyActive
      localStorage.onlyActive = onlyActive ? '1' : ''
      return sidebar()
    case 'fold':
      if (folded.has(k)) folded.delete(k)
      else folded.add(k)
      return sidebar()
    case 'choose':
      return modal(
        'Проект',
        state.projects
          .map((p) => btn('chooseProject', p.path, 'folder', p.id))
          .join('') + btn('project', 'Добавить', 'plus'),
      )
    case 'projectDelete': {
      const p = state.projects.find((x) => x.id === k)
      if (!p) return
      return modal(
        'Удалить проект?',
        `<div>Проект «${esc(p.name)}» и все его чаты будут удалены из Forge без возможности восстановления. Папка <code>${esc(p.path)}</code> на диске останется.</div>
         <div class="row">
           <button type="button" data-act="close" class="dismiss">Отмена</button>
           <button class="danger">Удалить</button>
         </div>`,
        async () => {
          await api('project-delete', { project: k })
          dialog.close()
          await refresh()
        },
      )
    }
    case 'project':
      return modal(
        'Добавить проект',
        '<input name="path" required placeholder="Путь к папке проекта">' +
          btn('pick', 'Выбрать папку', 'folder-open') +
          '<button class="primary">Добавить</button>',
        async (f) => {
          const p = await api('project', { path: f.get('path') })
          await refresh()
          dialog.close()
          await select('', p.id)
        },
      )
    case 'pick': {
      const path = await api('pick')
      if (path) form.elements.path.value = path
      return
    }
    case 'rename': {
      const target = k || id
      return modal(
        'Название сессии',
        '<input name="title" required value="' +
          esc(state.sessions.find((s) => s.id === target).title) +
          '"><button class="primary">Сохранить</button>',
        async (f) => {
          await api('rename', { id: target, title: f.get('title') })
          dialog.close()
        },
      )
    }
    case 'archive': {
      const target = k || id
      await api('archive', { id: target })
      if (id === target) await select()
      return
    }
    case 'copyid': {
      const target = k || id
      try {
        await navigator.clipboard.writeText(target)
      } catch {
        const t = document.createElement('textarea')
        t.value = target
        t.style.position = 'fixed'
        t.style.opacity = '0'
        document.body.append(t)
        t.select()
        document.execCommand('copy')
        t.remove()
      }
      return toast('ID сессии скопирован: ' + target)
    }
    case 'delete': {
      const chat = state.sessions.find((s) => s.id === k)
      if (!chat) return
      return modal(
        'Удалить чат?',
        `<div>Чат «${esc(chat.title)}» и все его сообщения будут удалены из Forge без возможности восстановления.</div>
         <div class="row">
           <button type="button" data-act="close" class="dismiss">Отмена</button>
           <button class="danger">Удалить</button>
         </div>`,
        async () => {
          await api('delete', { id: k })
          dialog.close()
          drafts.delete(k)
          await refresh()
        },
      )
    }
    case 'more': {
      if (node.disabled) return
      node.disabled = true
      const seq = generation
      try {
        const page = await api('chat', { id, before: rows[0].id })
        if (seq !== generation) return
        // Прокрутку держим от нижнего края: сверху добавятся новые ходы.
        const below = log.scrollHeight - log.scrollTop
        rows.unshift(...page.rows)
        older = page.more
        history()
        log.scrollTop = log.scrollHeight - below
      } finally {
        node.disabled = false
      }
      return
    }
    case 'settings':
      return settings()
    case 'command':
      return complete(matches[+k])
    case 'agent':
      return picker()
    case 'use': {
      const m = state.models[+k]
      agent = m ? 'Pi' : k
      model = m?.model || ''
      effort = ''
      provider = m?.provider || ''
      dialog.close()
      await select()
      if (!m) settings()
      return
    }
    case 'models':
      return local()
    case 'tab': {
      const t = PRESETS[k]
      form.elements.url.value = t.url
      form.elements.context.value = t.context
      form.elements.vision.checked = t.vision
      $('output').textContent = ''
      return highlightTabs()
    }
    case 'editModel':
      return local(state.models.find((m) => m.provider === k && m.url))
    case 'showKey': {
      const key = await api('model-key', { id: k })
      form.elements.key.value = key
      $('output').textContent = key
        ? 'Ключ вставлен в поле. Обнови его и нажми «Обновить».'
        : 'У этой модели ключ не задан.'
      return
    }
    case 'modelDel': {
      if (
        !window.confirm(
          'Удалить модель из списка Forge? Она исчезнет из выбора, папка профиля тоже.',
        )
      )
        return
      await api('model-delete', { id: k })
      await refresh()
      return local()
    }
    case 'check': {
      const ms = Date.now()
      const list = await api('discover', Object.fromEntries(new FormData(form)))
      $('output').textContent =
        'Связь есть · ' + (Date.now() - ms) + ' мс · моделей: ' + list.length
      return
    }
    case 'discover': {
      const list = await api('discover', Object.fromEntries(new FormData(form)))
      el('choices').innerHTML = list
        .map((x) => '<option value="' + esc(x) + '"></option>')
        .join('')
      form.elements.model.value = list[0] || ''
      $('output').textContent = 'Найдено моделей — ' + list.length
      return
    }
    case 'access':
      return modal(
        'Полный доступ',
        'Агент может читать, менять и удалять файлы за пределами проекта и запускать программы от твоего имени без подтверждения. Открывай только доверенные проекты. Для облачных моделей содержимое запросов и результаты инструментов передаются провайдеру.',
      )
    case 'remove':
      pngs = pngs.filter((_, i) => i !== +k)
      return preview()
    case 'view':
      return view(k, true)
    case 'gallery':
      return viewing === null ? view(items().at(-1)?.key, false) : unview()
    case 'step':
      return step(+k)
    case 'unview':
      return unview()
    case 'wide':
      return widen()
    case 'reveal':
    case 'external': {
      if (shownFile?.id) await api('reveal', { media: shownFile.id, open: a === 'external' })
      return
    }
    case 'reload':
      return showPage(shownFile)
    case 'source':
      return stage.classList.contains('page') ? showSource(shownFile) : showPage(shownFile)
    case 'attach':
      return $('input[type=file]').click()
    case 'send':
      return send()
    case 'stop':
      return api('stop', { id })
    case 'mic':
      return mic()
    case 'micUse':
      localStorage.mic = k
      return chooseMic()
  }
}
// Голосовой ввод: запись в браузере, распознавание локальной моделью на сервере.
// Фазы: opening — открываем микрофон, recording — пишем, decoding — ждём модель и текст.
let voice = null,
  voicePhase = '',
  voiceTimer,
  speechModel = { state: 'off' },
  micMeter = null
function speechStatus(s) {
  speechModel = { ...s, at: Date.now() }
  micState()
}
// Модель грузится одним вызовом без прогресса, поэтому проценты считаются
// по времени прошлой загрузки и не поднимаются выше 95 до готовности.
function modelPercent() {
  const ms = (speechModel.elapsed || 0) + Date.now() - speechModel.at
  return Math.min(95, Math.round((ms / (speechModel.expected || 3000)) * 100))
}
function micState() {
  dispatch?.voice(voicePhase,voiceTarget)
  const b = el('mic'),
    loading = speechModel.state === 'loading'
  const shape = voicePhase === 'recording' ? 'square' : voicePhase ? 'loader-circle' : 'mic'
  if (b.dataset.shape !== shape) {
    b.dataset.shape = shape
    b.innerHTML = icon(shape) + '<span class="time"></span><small class="note"></small><b class="level"></b>'
  }
  b.classList.toggle('recording', voicePhase === 'recording')
  b.classList.toggle('busy', voicePhase === 'opening' || voicePhase === 'decoding')
  b.disabled = voicePhase === 'opening' || voicePhase === 'decoding'
  const sec = voice ? Math.floor((Date.now() - voice.started) / 1000) : 0
  b.querySelector('.time').textContent = voice
    ? Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0')
    : ''
  b.querySelector('.note').textContent =
    voicePhase === 'recording'
      ? loading ? 'Модель ' + modelPercent() + '%' : ''
      : voicePhase === 'decoding'
        ? loading ? 'Жду модель ' + modelPercent() + '%' : 'Распознаю…'
        : ''
  b.querySelector('.level').style.transform = 'scaleX(' + (voice ? voice.level() : 0) + ')'
  b.title =
    voicePhase === 'recording'
      ? 'Остановить и распознать. Esc отменяет запись. Микрофон: ' + voice.label
      : voicePhase === 'decoding'
        ? 'Распознаю…'
        : 'Голосовой ввод (Ctrl+Пробел). Правый клик — выбор микрофона'
}
function setPhase(phase) {
  voicePhase = phase
  clearInterval(voiceTimer)
  if (phase)
    voiceTimer = setInterval(() => {
      micState()
      if (voice && Date.now() - voice.started >= 300000) finishVoice().catch(warn)
    }, 100)
  micState()
}
const micError = (e) =>
  e.name === 'NotAllowedError'
    ? 'Нет доступа к микрофону. Разреши его для этой страницы'
    : e.name === 'NotFoundError'
      ? 'Микрофон не найден'
      : e.message
let voiceTarget
async function mic(target) {
  if (voicePhase === 'recording') return finishVoice()
  if (voicePhase) return
  if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder)
    throw Error('Браузер не даёт доступ к микрофону')
  const key = voiceTarget = target || draftKey()
  setPhase('opening')
  // Модель начинает загружаться сразу и грузится, пока идёт запись.
  let rec = null,
    failed = null
  api('speech').then(speechStatus, (e) => {
    failed = e
    if (rec && voice === rec) {
      cancelVoice()
      warn(e)
    }
  })
  try {
    const { record } = await import('/voice.js')
    rec = await record(localStorage.mic)
  } catch (e) {
    setPhase('')
    throw Error(micError(e))
  }
  if (failed) {
    rec.cancel()
    setPhase('')
    throw failed
  }
  voice = Object.assign(rec, { key })
  setPhase('recording')
}
function cancelVoice() {
  voice?.cancel()
  voice = null
  setPhase('')
}
async function finishVoice() {
  const rec = voice
  if (!rec) return
  voice = null
  setPhase('decoding')
  try {
    const { pcm, silent } = await rec.stop()
    if (silent) {
      setPhase('')
      return chooseMic(
        'Микрофон «' + rec.label + '» не передал звук: запись пустая. Выбери устройство, на котором полоска двигается, когда говоришь.',
      )
    }
    const text = (await api('speech', { pcm })).trim()
    if (!text)
      throw Error('Речь не распознана. Говори ближе к микрофону или выбери другой: правый клик по кнопке микрофона')
    if (rec.key === 'dispatcher') dispatch.dictate(text)
    else dictate(rec.key, text)
  } finally {
    setPhase('')
  }
}
// Выбор микрофона с живым уровнем сигнала.
async function chooseMic(note = '') {
  micMeter?.close()
  micMeter = null
  const { inputs, meter } = await import('/voice.js')
  const chosen = localStorage.mic || 'default'
  let m = null,
    problem = ''
  try {
    m = await meter(chosen)
  } catch (e) {
    problem = micError(e)
  }
  const list = await inputs().catch(() => [])
  modal(
    'Микрофон',
    (note ? '<div class="note">' + esc(note) + '</div>' : '') +
      '<small>Скажи что-нибудь: у рабочего микрофона полоска двигается.</small><div class="meter"><b></b></div>' +
      list
        .map((d) =>
          btn('micUse', d.label || 'Микрофон', 'mic', d.deviceId, d.deviceId === chosen ? 'selected' : ''),
        )
        .join('') +
      '<button type="button" data-act="close" class="dismiss">Готово</button>',
  )
  if (problem) $('output').textContent = problem
  if (!m) return
  if (!dialog.open) return m.close()
  micMeter = m
  const bar = form.querySelector('.meter b')
  const loop = () => {
    if (micMeter !== m) return
    bar.style.transform = 'scaleX(' + m.level() + ')'
    requestAnimationFrame(loop)
  }
  loop()
}
dialog.addEventListener('close', () => {
  micMeter?.close()
  micMeter = null
})
el('mic').oncontextmenu = (e) => {
  e.preventDefault()
  chooseMic().catch(warn)
}
micState()
// Распознанный текст добавляется в конец поля с новой строки, старый текст остаётся.
const appendLine = (v, text) => (v.trim() ? v.replace(/\s*$/, '\n') + text : text)
function dictate(key, text) {
  if (key !== draftKey()) {
    const d = drafts.get(key) || { text: '', pngs: [] }
    d.text = appendLine(d.text, text)
    drafts.set(key, d)
    return
  }
  area.value = appendLine(area.value, text)
  area.focus()
  area.setSelectionRange(area.value.length, area.value.length)
  area.scrollTop = area.scrollHeight
  resize()
  saveDraft()
}
const chatMenu = el('chatMenu')
function placeMenu(button) {
  const rect = button.getBoundingClientRect(),
    height = chatMenu.querySelectorAll('button').length * 41 + 12
  chatMenu.style.left = Math.max(4, rect.right - 210) + 'px'
  chatMenu.style.top = Math.max(4, Math.min(rect.bottom, innerHeight - height)) + 'px'
}
function prepareChatMenu(button) {
  const key = button.dataset.key
  const chat = state.sessions.find((s) => s.id === key)
  chatMenu.innerHTML =
    btn('rename', 'Переименовать', 'pencil', key) +
    btn('copyid', 'Копировать ID', 'copy', key) +
    btn('archive', chat.archived ? 'Вернуть из архива' : 'Архивировать', 'archive', key) +
    btn('delete', 'Удалить чат', 'trash', key, 'danger')
  placeMenu(button)
}
function prepareProjectMenu(button) {
  const key = button.dataset.key
  if (!state.projects.some((p) => p.id === key)) return
  chatMenu.innerHTML =
    btn('projectRules', 'Правила проекта', 'scroll-text', key) +
    btn('projectDelete', 'Удалить проект', 'trash', key, 'danger')
  placeMenu(button)
}
$('nav').oncontextmenu = (e) => {
  const row = e.target.closest('.chat-row')
  if (!row) return
  e.preventDefault()
  prepareChatMenu(row.querySelector('.dots'))
  chatMenu.showPopover()
}
$('nav').onscroll = () => chatMenu.hidePopover()
document.onclick = (e) => {
  const dots = e.target.closest('.dots')
  if (dots)
    return dots.dataset.menu === 'project'
      ? prepareProjectMenu(dots)
      : prepareChatMenu(dots)
  if (chatMenu.contains(e.target)) chatMenu.hidePopover()
  const b = e.target.closest('button[data-act]')
  if (b) act(b.dataset.act, b.dataset.key, b).catch(warn)
}
async function attach(file) {
  if (!file) return
  const seq = generation,
    img = await createImageBitmap(file),
    c = document.createElement('canvas')
  const ratio = Math.min(1, 2560 / Math.max(img.width, img.height))
  c.width = img.width * ratio
  c.height = img.height * ratio
  c.getContext('2d').drawImage(img, 0, 0, c.width, c.height)
  img.close()
  if (seq === generation) {
    if (pngs.length >= 16) return warn(Error('Не больше 16 картинок за раз'))
    pngs = [...pngs, c.toDataURL().split(',')[1]]
    preview()
  }
}
// Картинки добавляются по очереди, чтобы порядок совпадал с выбором.
async function attachAll(files) {
  for (const file of files)
    if (file.type.startsWith('image/')) await attach(file).catch(warn)
}
$('input[type=file]').onchange = (e) => {
  attachAll([...e.target.files])
  e.target.value = ''
}
document.onpaste = (e) => {
  if (e.target.closest?.('#dispatcher')) return
  if (!dialog.open && e.clipboardData.files.length) {
    e.preventDefault()
    attachAll([...e.clipboardData.files])
  }
}
area.oninput = () => {
  resize()
  suggest()
}
el('search').oninput = sidebar
document.onkeydown = (e) => {
  if (dialog.open || !state) return
  if (voice && e.key === 'Escape') {
    e.preventDefault()
    return cancelVoice()
  }
  if (e.ctrlKey && e.code === 'Space' && !e.repeat) {
    e.preventDefault()
    return mic(e.target.closest('#dispatcher') ? 'dispatcher' : undefined).catch(warn)
  }
  if (e.target === area && !menu.hidden && !e.isComposing && !e.shiftKey) {
    if (e.key === 'Escape') {
      e.preventDefault()
      return hideCommands()
    }
    if (
      matches.length &&
      ['ArrowDown', 'ArrowUp', 'Tab', 'Enter'].includes(e.key)
    ) {
      e.preventDefault()
      if (['Enter', 'Tab'].includes(e.key)) return complete(matches[cursor])
      cursor =
        (cursor + (e.key === 'ArrowDown' ? 1 : -1) + matches.length) %
        matches.length
      return highlight()
    }
  }
  if (!viewer.hidden) {
    const typing = /^(TEXTAREA|INPUT|SELECT|VIDEO|AUDIO)$/.test(e.target.tagName)
    if (e.key === 'Escape') {
      e.preventDefault()
      return viewer.classList.contains('wide') ? widen() : unview()
    }
    if (!typing && !e.ctrlKey && !e.altKey) {
      if (viewing !== null && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
        e.preventDefault()
        return step(e.key === 'ArrowLeft' ? -1 : 1)
      }
      if (e.code === 'KeyF') return widen()
    }
  }
  if (e.ctrlKey && e.code === 'KeyK') {
    e.preventDefault()
    document.body.classList.remove('collapsed')
    el('search').focus()
  }
  if (e.altKey && e.code === 'KeyN') {
    e.preventDefault()
    select()
  }
  if (e.target === area && e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault()
    send()
  }
}
const stream = new EventSource('/events')
stream.onerror = () => {
  el('connection').className = 'off'
  el('connection').title = el('connection').textContent = 'Переподключение…'
}
stream.onopen = () => {
  el('connection').className = ''
  el('connection').title = el('connection').textContent = 'Локальный сервер'
}
let reconnect = true
stream.addEventListener('error', () => (reconnect = true))
stream.onmessage = (e) => {
  const d = JSON.parse(e.data)
  if (d.dispatch) return dispatch?.refresh()
  if (d.speech) return speechStatus(d.speech)
  if (d.telegramPush !== undefined) {
    if (state?.telegram) state.telegram.push = d.telegramPush
    return pushButton()
  }
  if (d.refresh) {
    refresh(reconnect)
    reconnect = false
    return
  }
  if (d.tokens) {
    queue = queue
      .catch(() => {})
      .then(() => {
        const s = state?.sessions.find((s) => s.id === d.sid)
        if (!s) return
        Object.assign(s, d.tokens)
        if (s.id === id) renderTokens(s)
      })
    return
  }
  if (d.sid !== id) return
  const scroll = log.scrollHeight - log.scrollTop - log.clientHeight < 100
  if (d.row && d.row.id > seen) {
    seen = d.row.id
    if (d.row.role === 'tool' && d.row.body.startsWith('ForgeWorker\n')) workerEvent(d.row)
    else rows.push(d.row)
    relayoutLast()
    galleryCount()
    // Открытый просмотр переключается на новый файл агента.
    const playing = stage.querySelector('video, audio')?.paused === false
    if (d.row.role === 'media' && viewing !== null && !playing)
      view(d.row.id, false)
  }
  if (d.delta) {
    const r = rows.at(-1)
    if (r?.id === d.id) {
      r.body += d.delta
      relayoutLast()
    }
  }
  if (scroll) bottom()
}

const menu = el('commands')
let matches = [],
  cursor = 0,
  searchVersion = 0
const catalogs = new Map()
function getCatalog({ retryPending = false, source } = {}) {
  const s = active()
  const request = {
    project,
    agent: source || s?.agent || agent,
    provider: source ? '' : s?.provider ?? provider,
  }
  const key = JSON.stringify(request)
  const cached = catalogs.get(key)
  if (cached && cached.until > Date.now() && (!retryPending || cached.ready))
    return cached.promise
  const entry = { until: Date.now() + 120000, ready: false }
  entry.promise = api('catalog', request)
    .then((data) => {
      entry.ready = true
      return data
    })
    .catch((err) => {
      if (catalogs.get(key) === entry) catalogs.delete(key)
      throw err
    })
  catalogs.set(key, entry)
  return entry.promise
}
function settings() {
  const s = active(),
    target = id
  const current = s?.model ?? model,
    level = s?.effort ?? effort
  const option = (value, label) =>
    `<option value="${esc(value)}">${esc(label)}</option>`
  modal(
    (s?.agent || agent) + ' · модель и effort',
    `
    <label>Модель<select name="choice" disabled><option>Загрузка…</option></select></label>
    <input name="custom" placeholder="ID модели" hidden>
    <label>Effort · глубина рассуждения<select name="level" disabled></select></label>
    <small>Настройки применятся со следующего сообщения.</small>
    <div class="row">
      <button type="button" data-act="close" class="dismiss">Закрыть</button>
      <button class="primary" disabled>Применить</button>
    </div>`,
    async (f) => {
      const chosen =
        f.get('choice') === '*' ? f.get('custom').trim() : f.get('choice')
      const next = f.get('level') || ''
      if (target) {
        await api('settings', { id: target, model: chosen, effort: next })
        await refresh()
      } else {
        model = chosen
        effort = next
        render()
      }
      dialog.close()
      area.focus()
    },
  )
  const { choice, custom, level: levels } = form.elements
  getCatalog({ retryPending: true })
    .catch((err) => {
      if (dialog.open && choice.isConnected) warn(err)
      return { models: [] }
    })
    .then(({ models }) => {
      if (!dialog.open || !choice.isConnected) return
      const list = models.filter((m) => m.value)
      choice.innerHTML =
        option('', 'По умолчанию') +
        list.map((m) => option(m.value, m.label)).join('') +
        option('*', 'Свой ID…')
      choice.value =
        !current || list.some((m) => m.value === current) ? current : '*'
      custom.value = choice.value === '*' ? current : ''
      choice.onchange = () => {
        custom.hidden = choice.value !== '*'
        custom.required = !custom.hidden
        const item = models.find((m) =>
          choice.value ? m.value === choice.value : m.default,
        )
        const values = item?.levels ?? ['low', 'medium', 'high', 'xhigh', 'max']
        levels.innerHTML =
          option('', 'Auto') + values.map((v) => option(v, v)).join('')
        levels.disabled = !values.length
        if (values.includes(level)) levels.value = level
      }
      choice.onchange()
      choice.disabled = form.querySelector('.primary').disabled = false
      choice.focus()
    })
}
function shortcuts() {
  const cloud = (active()?.agent || agent) !== 'Pi'
  return [
    ...(cloud
      ? [
          ['model', 'Выбрать модель', 'settings'],
          ['effort', 'Глубина рассуждения', 'settings'],
        ]
      : []),
    ['new', 'Новая сессия', 'new'],
    ['agent', 'Выбрать агента', 'agent'],
    ...(id ? [['rename', 'Переименовать сессию', 'rename']] : []),
  ].map(([name, description, action]) => ({ name, description, action }))
}
function hideCommands() {
  searchVersion++
  menu.hidden = true
  matches = []
}
function highlight() {
  const buttons = menu.querySelectorAll('button')
  buttons.forEach((b, i) => b.classList.toggle('chosen', i === cursor))
  buttons[cursor]?.scrollIntoView({ block: 'nearest' })
}
async function suggest() {
  hideCommands()
  if (!/^\/[^\s/]*$/.test(area.value)) return
  const version = searchVersion
  const query = area.value.slice(1).toLowerCase()
  const local = shortcuts()
  if ((active()?.agent || agent) === 'Codex')
    local.push(
      {
        name: 'review',
        description: 'Проверить изменения или указать задачу для ревью',
        native: true,
      },
      {
        name: 'compact',
        description: 'Сжать контекст разговора',
        native: true,
      },
    )
  function draw(commands, note) {
    const selected = matches[cursor]?.name
    matches = [
      ...local,
      ...commands.filter((c) => !local.some((l) => l.name === c.name)),
    ].filter((c) => c.name.toLowerCase().startsWith(query))
    cursor = Math.max(
      0,
      matches.findIndex((c) => c.name === selected),
    )
    menu.innerHTML =
      matches
        .map(
          (c, i) =>
            `<button data-act="command" data-key="${i}" title="${esc(c.description || '')}"><strong>/${esc(c.name)}</strong><span class="cut">${esc(c.description || '')}</span></button>`,
        )
        .join('') + (note ? '<small>' + esc(note) + '</small>' : '')
    menu.hidden = !matches.length && !note
    highlight()
  }
  draw([], 'Загрузка команд…')
  try {
    const { commands } = await getCatalog()
    if (version === searchVersion) draw(commands)
  } catch (err) {
    if (version === searchVersion) draw([], err.message)
  }
}
function complete(c) {
  if (!c) return
  hideCommands()
  area.value = c.action
    ? ''
    : (!c.native && (active()?.agent || agent) === 'Codex' ? '$' : '/') +
      c.name +
      ' '
  resize()
  area.focus()
  if (c.action) act(c.action).catch(warn)
}
document.addEventListener('pointerdown', (e) => {
  if (!menu.contains(e.target) && e.target !== area) hideCommands()
})

const limitUpdates = new Map()
function renderLimits(current) {
  el('limits').hidden = !limitUpdates.has(current)
  for (const [name, { button, update }] of limitUpdates) {
    button.hidden = name !== current
    if (!button.hidden) update()
  }
}
for (const button of document.querySelectorAll('[data-limit]')) {
  const agent = button.dataset.limit
  let last = 0
  async function update(force = false) {
    if (
      button.hidden ||
      document.hidden ||
      button.disabled ||
      (!force && Date.now() - last < 180000)
    )
      return
    button.disabled = true
    button.setAttribute('aria-busy', 'true')
    const data = await api('limits', { agent, force }).catch(() => ({}))
    last = Date.now()
    const title = [agent + ' · осталось']
    button.replaceChildren(agent)
    for (const key of ['5h', '1w']) {
      const value = data[key]
      const label = value ? value.left + '%' : '—'
      const reset =
        typeof value?.reset === 'number'
          ? new Date(value.reset).toLocaleString('ru-RU', {
              day: 'numeric',
              month: 'short',
              hour: '2-digit',
              minute: '2-digit',
            })
          : value?.reset
      title.push(
        key +
          ' · ' +
          (value ? label : 'нет данных') +
          (reset ? ' · сброс ' + reset : ''),
      )
      const count = document.createElement('b')
      count.textContent = label
      if (value) count.style.setProperty('--left', value.left + '%')
      if (value?.left <= 15)
        count.className = value.left ? 'low' : 'empty-limit'
      button.append(key === '5h' ? ' 5 ч ' : ' 7 дн. ', count)
    }
    if (data.time)
      title.push(
        'Обновлено в ' + new Date(data.time).toLocaleTimeString('ru-RU'),
      )
    button.title = [...title, 'Нажми для обновления'].join('\n')
    button.disabled = false
    button.removeAttribute('aria-busy')
  }
  button.onclick = () => update(true)
  document.addEventListener('visibilitychange', () => update())
  setInterval(() => update(), 30000)
  button.hidden = true
  limitUpdates.set(agent, { button, update })
}

// Просмотр картинок, видео, звука и страниц HTML рядом с чатом.
const viewer = el('viewer'),
  stage = el('stage'),
  strip = el('strip')
let viewing = null,
  shownFile = null
const kind = (m) => (m.mime === 'text/html' ? 'page' : m.mime.split('/')[0])
function clip(r) {
  try {
    const m = JSON.parse(r.body)
    if (/^[a-f0-9-]{36}$/.test(m.id) && /^((image|video|audio)\/|text\/html$)/.test(m.mime))
      return { id: m.id, mime: m.mime, name: String(m.name || 'файл') }
  } catch {}
}
function items() {
  return rows.flatMap((r) => {
    if (r.role === 'media') {
      const m = clip(r)
      return m ? [{ ...m, key: r.id, src: '/media/' + m.id }] : []
    }
    if (r.role === 'user' && r.image) return shots(r)
    return []
  })
}
// Ключ картинки: id сообщения плюс номер/16, чтобы не пересекаться с медиа.
function shots(r) {
  const list = r.image.split(' ')
  return list.map((file, i) => ({
    key: r.id + i / 16,
    name: list.length > 1 ? 'Скриншот ' + (i + 1) : 'Скриншот',
    mime: 'image/png',
    src: '/' + file,
  }))
}
function galleryCount() {
  const n = items().length,
    g = el('gallery')
  g.hidden = !n
  g.innerHTML = icon('image') + '<small>' + n + '</small>'
}
async function viewLinkedPage(href) {
  const m = await api('page', { id, href })
  prepareViewer(m, 'page')
  strip.replaceChildren()
  showPage(m)
}
function showPage(m) {
  reader.close(stage)
  el('readDoc').hidden = true
  stage.className = 'page'
  const frame = document.createElement('iframe')
  // Без allow-same-origin страница не видит Forge и его данные.
  frame.sandbox =
    'allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-pointer-lock'
  frame.allow = 'fullscreen; autoplay'
  frame.title = m.name
  frame.src = '/page/' + m.id
  stage.replaceChildren(frame)
}
async function showSource(m) {
  stage.className = 'document'
  const page = document.createElement('div')
  page.tabIndex = 0
  page.className = 'plain'
  page.textContent = 'Загрузка…'
  stage.replaceChildren(page)
  const res = await fetch('/media/' + m.id)
  page.textContent = res.ok ? await res.text() : 'Файл не найден'
}
async function viewDocument(href, link) {
  prepareViewer(link, 'document')
  strip.replaceChildren()
  const page = document.createElement('div')
  page.tabIndex = 0
  page.textContent = 'Загрузка…'
  stage.append(page)
  try {
    const data = await api('document', { id, href })
    if (!stage.contains(page)) return
    if (data.src) {
      stage.className = 'image'
      stage.replaceChildren()
      showImage(data.src, link.name)
    } else if (!data.body) page.textContent = 'Файл пуст'
    else if (link.type === 'markdown') markdown(page, data.body)
    else {
      page.className = 'plain'
      page.textContent = data.body
    }
    if (!data.src && data.body) reader.attach(page, el('readDoc'))
  } catch (e) {
    page.textContent = e.message
  }
}
function showImage(src, name) {
  const img = new Image()
  img.src = src
  img.alt = name
  img.draggable = false
  stage.append(img)
  zoomable(img)
}
function prepareViewer(m, k, count = '') {
  reader.close(stage)
  el('readDoc').hidden = true
  viewing = m.key ?? null
  shownFile = m
  viewer.hidden = false
  el('vname').textContent = m.name
  el('vname').title = m.path || m.name
  el('vcount').textContent = count
  for (const button of viewer.querySelectorAll('[data-act=step]'))
    button.hidden = !count
  for (const a of ['reveal', 'external'])
    viewer.querySelector('[data-act=' + a + ']').hidden = !m.id
  for (const a of ['reload', 'source'])
    viewer.querySelector('[data-act=' + a + ']').hidden = k !== 'page'
  for (const a of ['onwheel', 'ondblclick', 'onpointerdown', 'onpointermove', 'onpointerup', 'onpointercancel'])
    stage[a] = null
  stage.className = k
  stage.replaceChildren()
}
function view(key, play) {
  const list = items(),
    i = list.findIndex((x) => x.key === +key)
  if (i < 0) return
  const m = list[i],
    k = kind(m)
  prepareViewer(m, k, list.length > 1 ? i + 1 + ' / ' + list.length : '')
  if (k === 'image') {
    showImage(m.src, m.name)
  } else if (k === 'page') {
    showPage(m)
  } else {
    if (k === 'audio') stage.insertAdjacentHTML('beforeend', icon('music'))
    const player = document.createElement(k)
    player.src = m.src
    player.controls = true
    player.autoplay = play
    stage.append(player)
  }
  strip.innerHTML =
    list.length > 1
      ? list
          .map(
            (x) =>
              `<button data-act="view" data-key="${x.key}" class="${x.key === viewing ? 'selected' : ''}" title="${esc(x.name)}">${
                kind(x) === 'image'
                  ? `<img src="${esc(x.src)}" alt="" loading="lazy">`
                  : icon({ video: 'film', audio: 'music', page: 'globe' }[kind(x)])
              }</button>`,
          )
          .join('')
      : ''
  strip.querySelector('.selected')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
}
function step(d) {
  const list = items(),
    i = list.findIndex((x) => x.key === viewing)
  if (list.length > 1) view(list[(i + d + list.length) % list.length].key, true)
}
function unview() {
  reader.close(stage)
  if (viewer.hidden) return
  viewer.hidden = true
  viewer.classList.remove('wide')
  stage.replaceChildren()
  viewing = shownFile = null
}
function widen() {
  const wide = viewer.classList.toggle('wide')
  viewer.querySelector('[data-act=wide]').innerHTML = icon(
    wide ? 'minimize-2' : 'maximize-2',
  )
}
// Колесо приближает к курсору, двойной щелчок переключает 1:1, перетаскивание двигает.
function zoomable(img) {
  let s = 1,
    x = 0,
    y = 0,
    drag
  const apply = () => {
    img.style.transform = `translate(${x}px, ${y}px) scale(${s})`
    img.classList.toggle('zoomed', s > 1)
  }
  const to = (next, cx, cy) => {
    next = Math.min(Math.max(next, 1), 32)
    const r = stage.getBoundingClientRect()
    const px = cx - r.left - r.width / 2,
      py = cy - r.top - r.height / 2
    x = px - ((px - x) * next) / s
    y = py - ((py - y) * next) / s
    s = next
    if (s === 1) x = y = 0
    apply()
  }
  stage.onwheel = (e) => {
    e.preventDefault()
    to(s * Math.exp(-e.deltaY * 0.002), e.clientX, e.clientY)
  }
  stage.ondblclick = (e) =>
    to(
      s > 1 ? 1 : Math.max(img.naturalWidth / img.clientWidth, 2),
      e.clientX,
      e.clientY,
    )
  stage.onpointerdown = (e) => {
    if (s === 1 || e.button) return
    drag = { x: e.clientX - x, y: e.clientY - y }
    stage.setPointerCapture(e.pointerId)
  }
  stage.onpointermove = (e) => {
    if (!drag) return
    x = e.clientX - drag.x
    y = e.clientY - drag.y
    apply()
  }
  stage.onpointerup = stage.onpointercancel = () => (drag = null)
}
if (localStorage.viewerWidth) viewer.style.width = localStorage.viewerWidth + 'px'
viewer.querySelector('.grip').onpointerdown = (e) => {
  e.preventDefault()
  document.body.classList.add('resizing')
  const move = (ev) => {
    const w = Math.round(
      Math.min(Math.max(innerWidth - ev.clientX, 300), innerWidth - 380),
    )
    viewer.style.width = w + 'px'
    localStorage.viewerWidth = w
  }
  const up = () => {
    document.body.classList.remove('resizing')
    removeEventListener('pointermove', move)
    removeEventListener('pointerup', up)
  }
  addEventListener('pointermove', move)
  addEventListener('pointerup', up)
}
// Кнопка копирования у блоков кода и простого текста.
async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text)
  } catch {
    const t = document.createElement('textarea')
    t.value = text
    t.style.position = 'fixed'
    t.style.opacity = '0'
    document.body.append(t)
    t.select()
    document.execCommand('copy')
    t.remove()
  }
}
function attachCopy(pre) {
  if (pre.dataset.copy || pre.closest('.pre-wrap')) return
  pre.dataset.copy = '1'
  const wrap = document.createElement('div')
  wrap.className = 'pre-wrap'
  pre.replaceWith(wrap)
  wrap.append(pre)
  const b = document.createElement('button')
  b.type = 'button'
  b.className = 'copyBlock'
  b.title = 'Копировать'
  b.setAttribute('aria-label', 'Копировать')
  b.innerHTML = icon('copy')
  b.onmousedown = (e) => e.preventDefault()
  b.onclick = () => copyText(pre.textContent).then(
    () => toast('Текст скопирован'),
    (e) => toast(e.message),
  )
  wrap.append(b)
}
function attachCell(cell) {
  if (cell.dataset.copyCell || !cell.closest('article, #stage, .dFeed')) return
  if (cell.querySelector('pre')) return
  cell.dataset.copyCell = '1'
  cell.classList.add('copy-cell')
  const b = document.createElement('button')
  b.type = 'button'
  b.className = 'cellCopy'
  b.title = 'Копировать ячейку'
  b.setAttribute('aria-label', 'Копировать ячейку')
  b.innerHTML = icon('copy')
  b.onmousedown = (e) => e.preventDefault()
  b.onclick = (e) => {
    e.stopPropagation()
    copyText(cell.textContent.trim()).then(
      () => toast('Ячейка скопирована'),
      (err) => toast(err.message),
    )
  }
  cell.append(b)
}
function copyable(root) {
  if (root.nodeType !== 1) return
  if (root.matches('pre')) return attachCopy(root)
  if (root.matches('td, th')) return attachCell(root)
  for (const p of root.querySelectorAll('pre')) attachCopy(p)
  for (const c of root.querySelectorAll('td, th')) attachCell(c)
}
new MutationObserver((list) => {
  for (const m of list) for (const n of m.addedNodes) copyable(n)
}).observe(document.body, { childList: true, subtree: true })
copyable(document.body)
