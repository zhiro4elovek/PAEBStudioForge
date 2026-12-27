export function mount({
  api,
  warn,
  icon,
  markdown,
  sentTime,
  reader,
  modelGroups,
  loadGroups,
  modelSelect,
  mic,
  chooseMic,
  select,
  context,
}) {
  const toggle = document.createElement('button')
  toggle.id = 'dispatchToggle'
  toggle.title = 'Диспетчер'
  toggle.innerHTML = icon('bot') + '<span>Диспетчер</span>'
  document.querySelector('header').append(toggle)
  const box = document.createElement('div')
  box.id = 'dispatcher'
  box.hidden = true
  box.setAttribute('role', 'region')
  box.setAttribute('aria-label', 'Диспетчер')
  box.innerHTML = `
    <div class="dGrip">${icon('bot')}<strong>Диспетчер</strong><small></small>
      <button title="Очистить чат" aria-label="Очистить чат">${icon('trash-2')}</button>
      <button title="Свернуть">${icon('minus')}</button></div>
    <div class="dModels"><select></select><select aria-label="Глубина рассуждения"></select></div>
    <div class="dFeed" role="log"></div>
    <div class="dEntry"><textarea rows="2" placeholder="Поручи задачу…"></textarea>
      <button title="Голосовой ввод">${icon('mic')}</button>
      <button title="Отправить">${icon('arrow-up')}</button></div>`
  document.body.append(box)
  const [clear, hide, record, send] = box.querySelectorAll('button')
  const input = box.querySelector('textarea'),
    feed = box.querySelector('.dFeed'),
    grip = box.querySelector('.dGrip'),
    status = grip.querySelector('small'),
    level = box.querySelector('select:last-child')
  let choice = box.querySelector('select'),
    busy = false,
    chain = null,
    pending = false,
    conversation,
    seq = 0,
    rows = []
  let selected = JSON.parse(
    localStorage.dispatchModel || '{"agent":"Codex","model":""}',
  )
  function catalogs() {
    const groups = modelGroups()
    function draw() {
      const next = modelSelect(groups, selected)
      next.setAttribute('aria-label', 'Модель диспетчера')
      next.options[0].disabled = true
      if (!next.value)
        next.add(
          new Option(
            selected.model || selected.agent,
            JSON.stringify([selected.agent, selected.provider, selected.model]),
            true,
            true,
          ),
        )
      choice.replaceWith(next)
      choice = next
      choice.onchange = () => {
        const [agent, provider, model] = JSON.parse(choice.value)
        selected = { agent, provider: provider || undefined, model }
        levels()
        save()
      }
      function levels() {
        const m = groups[selected.agent].find((x) => x.model === selected.model)
        const list =
          selected.agent === 'Pi'
            ? []
            : m?.levels || ['low', 'medium', 'high', 'xhigh', 'max']
        level.replaceChildren(
          new Option('Auto', ''),
          ...list.map((v) => new Option(v, v)),
        )
        level.disabled = !list.length
        if (list.includes(selected.effort)) level.value = selected.effort
      }
      function save() {
        selected.effort = level.value
        localStorage.dispatchModel = JSON.stringify(selected)
      }
      level.onchange = save
      levels()
    }
    draw()
    loadGroups(groups, draw)
  }
  function grow() {
    // Поле ввода растёт по тексту до 45% высоты окна Диспетчера.
    const limit = Math.max(96, Math.round(box.clientHeight * 0.45))
    input.style.height = 'auto'
    input.style.height = Math.min(input.scrollHeight, limit) + 'px'
  }
  const pos = JSON.parse(localStorage.dispatchRect || '{}')
  function place(x, y) {
    box.style.left =
      Math.max(4, Math.min(x, innerWidth - box.offsetWidth - 4)) + 'px'
    box.style.top =
      Math.max(4, Math.min(y, innerHeight - box.offsetHeight - 4)) + 'px'
  }
  function saveRect() {
    if (box.hidden) return
    const { x, y, width, height } = box.getBoundingClientRect()
    localStorage.dispatchRect = JSON.stringify({ x, y, width, height })
  }
  if (pos.width) {
    box.style.width = pos.width + 'px'
    box.style.height = pos.height + 'px'
  }
  new ResizeObserver(() => {
    saveRect()
    grow()
  }).observe(box)
  window.addEventListener('resize', () => {
    if (!box.hidden) {
      place(box.offsetLeft, box.offsetTop)
      saveRect()
      grow()
    }
  })
  grip.onpointerdown = (e) => {
    if (e.target.closest('button') || e.button) return
    const dx = e.clientX - box.offsetLeft,
      dy = e.clientY - box.offsetTop
    grip.setPointerCapture(e.pointerId)
    grip.onpointermove = (e) => place(e.clientX - dx, e.clientY - dy)
    grip.onlostpointercapture = () => {
      grip.onpointermove = null
      saveRect()
    }
  }
  clear.onclick = async () => {
    if (!conversation) {
      warn(Error('Для очистки чата перезапусти сервер Forge.'))
      return
    }
    if (pending || !window.confirm(
      'Очистить чат Диспетчера и сбросить контекст диалога? Переписку нельзя восстановить. Запущенные задачи продолжат работу.',
    )) return
    pending = true
    controls()
    try {
      const data = await api('dispatch', { op: 'clear' })
      ++seq
      apply(data, true)
      await refresh(true)
    } catch (e) {
      warn(e)
    } finally {
      pending = false
      controls()
      input.focus()
    }
  }
  hide.onclick = () => {
    saveRect()
    box.hidden = true
    toggle.focus()
  }
  toggle.onclick = () => {
    if (!box.hidden) return hide.onclick()
    box.hidden = false
    const p = JSON.parse(localStorage.dispatchRect || '{}')
    place(p.x ?? innerWidth - box.offsetWidth - 20, p.y ?? 72)
    toggle.classList.remove('unread')
    catalogs()
    refresh(true)
    grow()
    input.focus()
  }
  function render(bottom = false) {
    const near = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 60
    feed.replaceChildren()
    if (!rows.length)
      feed.innerHTML =
        '<div class="dIntro"><strong>Что поручить?</strong><p>Назови проект и задачу. Я могу создать чат, продолжить работу или проверить результат.</p></div>'
    if (rows.length >= 50) {
      const more = document.createElement('button')
      more.textContent = 'Ранее'
      more.onclick = async () => {
        try {
          const before = rows[0].id
          const data = await api('dispatch', { before })
          if (!data.rows.length) {
            more.remove()
            return
          }
          if (data.conversation !== conversation || rows[0]?.id !== before) return
          const h = feed.scrollHeight
          rows.unshift(...data.rows)
          render()
          feed.scrollTop += feed.scrollHeight - h
        } catch (e) {
          warn(e)
        }
      }
      feed.append(more)
    }
    for (const r of rows) {
      const node = document.createElement('div')
      node.className = 'dMsg ' + r.role
      const name = document.createElement('small')
      name.textContent = {
        user: 'Вы',
        assistant: 'Диспетчер',
        event: 'Действие',
        result: 'Завершено',
        error: 'Ошибка',
      }[r.role]
      if (r.time) name.append(' · ', sentTime(r.time))
      node.append(name)
      if (r.sid) {
        const link = document.createElement('button')
        const s = context().state.sessions.find((s) => s.id === r.sid)
        link.textContent = s
          ? s.agent + ' · ' + s.title + ' ↗'
          : 'Открыть чат ↗'
        link.onclick = () => {
          if (!context().state.sessions.some((s) => s.id === r.sid))
            return warn(Error('Чат недоступен'))
          select(r.sid).catch(warn)
          hide.onclick()
        }
        node.append(link)
      }
      const text = document.createElement('div')
      if (r.role === 'assistant') markdown(text, r.body)
      else text.textContent = r.body
      if (r.body && ['assistant','user'].includes(r.role)) reader.attach(text)
      node.append(text)
      feed.append(node)
    }
    if (bottom || near) feed.scrollTop = feed.scrollHeight
  }
  function stopping() {
    return busy || (!input.value.trim() && !!chain)
  }
  function controls() {
    const stop = stopping()
    clear.disabled = pending
    send.disabled = pending
    send.title = busy
      ? 'Остановить диспетчера'
      : chain
        ? 'Остановить очередь'
        : 'Отправить'
    send.innerHTML = icon(stop || (chain && !input.value.trim()) ? 'square' : 'arrow-up')
    status.textContent = busy
      ? 'В работе'
      : chain
        ? `Этап ${chain.index} из ${chain.total}`
        : ''
    toggle.classList.toggle('working', busy || !!chain)
  }
  function apply(data, bottom) {
    if (conversation !== data.conversation) {
      conversation = data.conversation
      rows = []
      toggle.classList.remove('unread')
      if (localStorage.dispatchConversation !== conversation) {
        localStorage.dispatchConversation = conversation
        localStorage.dispatchSeen = 0
      }
      feed.replaceChildren()
    }
    busy = data.busy
    chain = data.chain || null
    controls()
    const last = data.rows.at(-1)?.id || 0
    if (box.hidden && last > Number(localStorage.dispatchSeen || 0))
      toggle.classList.add('unread')
    if (!box.hidden) localStorage.dispatchSeen = last
    rows = rows.filter((r) => r.id < data.rows[0]?.id).concat(data.rows)
    if (!box.hidden) render(bottom)
  }
  async function refresh(bottom = false) {
    const n = ++seq
    try {
      const data = await api('dispatch')
      if (n !== seq) return
      apply(data, bottom)
    } catch (e) {
      warn(e)
    }
  }
  send.onclick = async () => {
    const text = input.value.trim(),
      stop = stopping()
    if (pending || (!stop && !text)) return
    pending = true
    controls()
    try {
      const { project, chat } = context()
      await api('dispatch', {
        op: stop ? 'stop' : 'send',
        project,
        chat,
        text,
        ...selected,
        effort: level.value,
      })
      if (!stop && input.value.trim() === text) {
        input.value = ''
        grow()
      }
      await refresh(true)
    } catch (e) {
      warn(e)
    } finally {
      pending = false
      controls()
      input.focus()
    }
  }
  input.addEventListener('input', () => {
    grow()
    controls()
  })
  input.onkeydown = (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault()
      if (!busy) send.click()
    }
  }
  grow()
  record.onclick = () => mic().catch(warn)
  record.oncontextmenu = (e) => {
    e.preventDefault()
    chooseMic().catch(warn)
  }
  refresh()
  return {
    refresh,
    dictate(text) {
      // Новый текст идёт в конец с новой строки, старый текст остаётся.
      input.value = input.value.trim() ? input.value.replace(/\s*$/, '\n') + text : text
      input.setSelectionRange(input.value.length, input.value.length)
      grow()
      input.scrollTop = input.scrollHeight
      if (!box.hidden) input.focus()
    },
    voice(phase, target) {
      const active = phase && target === 'dispatcher'
      record.disabled = !!phase && (!active || phase !== 'recording')
      const mode = active ? phase : 'idle'
      if (record.dataset.mode === mode) return
      record.dataset.mode = mode
      record.title = active
        ? phase === 'recording'
          ? 'Остановить запись'
          : 'Подожди…'
        : 'Голосовой ввод'
      record.innerHTML = icon(
        active ? (phase === 'recording' ? 'square' : 'loader-circle') : 'mic',
      )
      toggle.classList.toggle('recording', !!active)
    },
  }
}
