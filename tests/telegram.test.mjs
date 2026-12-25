import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { spawn, execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { resolve, join } from 'node:path'
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { setTimeout as pause } from 'node:timers/promises'
import { html, chunks } from '../telegram.mjs'

test('markdown becomes Telegram HTML', () => {
  assert.equal(html('# Итог\n**жирный** и `a<b>` и *курсив*'), '<b>Итог</b>\n<b>жирный</b> и <code>a&lt;b&gt;</code> и <i>курсив</i>')
  assert.equal(html('- пункт\n```js\nx < 1\n```'), '• пункт\n<pre><code class="language-js">x &lt; 1</code></pre>')
  assert.equal(html('продолжение\n```\nпосле', true), '<pre>продолжение</pre>\nпосле')
  assert.equal(html('file_name_here и [ссылка](https://a.b/?x=1&y=2)'), 'file_name_here и <a href="https://a.b/?x=1&amp;y=2">ссылка</a>')
  const text = 'слово '.repeat(2000)
  const parts = chunks(text)
  assert.equal(parts.join(''), text)
  assert.ok(parts.every((p) => p.length <= 3500))
  assert.deepEqual(chunks(text + 'ещё').slice(0, -1), parts.slice(0, -1))
})

test('Telegram bot drives a Forge session', { timeout: 120000 }, async (t) => {
  const id = randomUUID()
  const data = resolve('tests/tmp', id)
  const cwd = join(data, 'project')
  mkdirSync(cwd, { recursive: true })
  const spawned = []
  t.after(() => spawned.forEach((p) => p.kill()))

  // Модель для Pi: в каждом ходе промежуточный текст, вызов bash, затем итог с разметкой.
  const llm = createServer(async (req, res) => {
    let raw = ''
    for await (const c of req) raw += c
    const body = JSON.parse(raw)
    const bash = body.tools.find((x) => x.function.name === 'bash').function
    const arg = bash.parameters.required?.[0] || 'command'
    const step = body.messages.at(-1).role === 'tool'
      ? [[{ role: 'assistant', content: '**Привет** ' }, null], [{ content: 'из мока' }, null], [{}, 'stop']]
      : [
          [{ role: 'assistant', content: 'Сейчас посмотрю' }, null],
          [{ tool_calls: [{ index: 0, id: 'call_' + randomUUID().slice(0, 8), type: 'function', function: { name: 'bash', arguments: JSON.stringify({ [arg]: 'echo hi' }) } }] }, null],
          [{}, 'tool_calls'],
        ]
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    for (const [delta, finish_reason] of step)
      res.write('data: ' + JSON.stringify({ id: 't', object: 'chat.completion.chunk', created: 1, model: 'mock', choices: [{ index: 0, delta, finish_reason }] }) + '\n\n')
    res.end('data: [DONE]\n\n')
  })
  await new Promise((r) => llm.listen(0, '127.0.0.1', r))
  t.after(() => llm.close())

  // Поддельный Telegram Bot API.
  const updates = [],
    calls = []
  let updateId = 0,
    messageId = 100
  const jpeg = execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=red:s=64x48', '-frames:v', '1', '-f', 'image2pipe', '-c:v', 'mjpeg', 'pipe:1'])
  const tg = createServer(async (req, res) => {
    if (req.url === '/file/botTEST/photo.jpg') return res.end(jpeg)
    let raw = ''
    for await (const c of req) raw += c
    const method = req.url.split('/').pop()
    const body = raw && req.headers['content-type']?.startsWith('application/json') ? JSON.parse(raw) : {}
    let result = true
    if (method === 'getUpdates') {
      for (let i = 0; i < 10 && !updates.some((u) => u.update_id >= (body.offset || 0)); i++) await pause(100)
      result = updates.filter((u) => u.update_id >= (body.offset || 0))
    } else if (method === 'getMe') result = { id: 1, username: 'forge_test_bot' }
    else if (method === 'getFile') result = { file_path: 'photo.jpg' }
    else {
      calls.push({ method, body })
      if (/^send/.test(method)) result = { message_id: ++messageId }
    }
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify({ ok: true, result }))
  })
  await new Promise((r) => tg.listen(0, '127.0.0.1', r))
  t.after(() => tg.close())
  const push = (u) => updates.push({ update_id: ++updateId, ...u })
  const from = (uid = 42) => ({ id: uid, first_name: 'T' })
  const message = (text, extra = {}, uid = 42) =>
    push({ message: { message_id: updateId, date: Math.floor(Date.now() / 1000), chat: { id: uid, type: 'private' }, from: from(uid), text, ...extra } })
  const tap = (d) => push({ callback_query: { id: 'q' + updateId, from: from(), data: d, message: { message_id: 1 } } })
  const texts = () => calls.filter((c) => /sendMessage|editMessageText/.test(c.method)).map((c) => c.body.text)
  async function until(check, what) {
    for (let i = 0; i < 300; i++) {
      const v = check()
      if (v) return v
      await pause(100)
    }
    assert.fail('Не дождался: ' + what + '\n' + JSON.stringify(texts(), null, 1))
  }

  // Настоящий Forge на отдельном порту и с отдельной базой.
  const port = 20000 + Math.floor(Math.random() * 20000)
  const forge = 'http://127.0.0.1:' + port
  const env = { ...process.env, FORGE_PORT: String(port), FORGE_DATA: data, FORGE_TELEGRAM_API: 'http://127.0.0.1:' + tg.address().port }
  spawned.push(spawn(process.execPath, ['server.mjs'], { env, stdio: 'ignore', windowsHide: true }))
  const call = async (action, b) => {
    const r = await fetch(forge + '/' + action, { method: 'POST', headers: { Origin: forge, 'Content-Type': 'application/json', 'X-Forge': '1' }, body: JSON.stringify(b) })
    return r.json()
  }
  for (let i = 0; !(await fetch(forge).then(() => true, () => false)); i++) {
    assert.ok(i < 100, 'Forge не запустился')
    await pause(100)
  }
  const project = await call('project', { path: cwd })
  await call('model', { url: 'http://127.0.0.1:' + llm.address().port + '/v1', model: 'mock', context: 16384, vision: true })
  const models = (await call('state', {})).models
  const index = models.findIndex((m) => m.model === 'mock' && m.url)

  writeFileSync(join(data, 'telegram.json'), JSON.stringify({ token: 'TEST', owner: 42, offset: 0 }))
  const bot = spawn(process.execPath, ['telegram.mjs'], { env, stdio: 'ignore', windowsHide: true })
  spawned.push(bot)

  message('/start', {}, 99) // чужой аккаунт
  message('/start')
  await until(() => texts().some((x) => x?.startsWith('Forge на связи')), 'справка')
  assert.equal(calls.filter((c) => c.body.chat_id === 99).length, 0, 'чужому не отвечает')

  tap('pi:' + project.id)
  await until(() => texts().includes('Модель Pi:'), 'выбор модели')
  tap(`nm:${project.id}:${index}`)
  await until(() => texts().some((x) => x?.startsWith('Новая сессия: Pi')), 'черновик сессии')

  const finals = () => calls.filter((c) => c.method === 'sendMessage' && c.body.parse_mode === 'HTML' && c.body.text === '<b>Привет</b> из мока')
  message('проверка')
  const answer = await until(() => finals()[0], 'итоговый ответ с разметкой')
  assert.equal(answer.body.disable_notification, false, 'итог приходит со звуком')
  const quiet = () => assert.ok(!texts().some((x) => /🔧|Сейчас посмотрю|▍|✅ Готово/.test(x || '')), 'без промежуточных шагов')
  quiet()
  const state = await call('state', {})
  const s = state.sessions.find((x) => x.project === project.id)
  assert.equal(s.agent, 'Pi')
  assert.equal(s.title, 'проверка')
  assert.ok(!texts().some((x) => x?.startsWith('🖥')), 'своё сообщение не повторяется')

  // Сообщение, набранное на компьютере, видно в Telegram.
  await call('send', { id: s.id, text: 'с компьютера' })
  await until(() => texts().includes('🖥 с компьютера'), 'сообщение с ПК')
  await until(() => finals().length === 2, 'второй итог')

  // Фото уходит в сессию как PNG.
  push({ message: { message_id: 9, date: Math.floor(Date.now() / 1000), chat: { id: 42, type: 'private' }, from: from(), caption: 'смотри', photo: [{ file_id: 'small' }, { file_id: 'big' }] } })
  await until(() => finals().length === 3, 'ответ на фото')
  quiet()
  const history = await call('history', { id: s.id })
  const shot = history.find((r) => r.role === 'user' && r.body === 'смотри')
  assert.ok(shot?.image?.endsWith('.png'))
  assert.equal(readFileSync(join(data, shot.image)).subarray(1, 4).toString(), 'PNG')

  // Подробный режим показывает ход работы.
  message('/verbose')
  await until(() => texts().some((x) => x?.startsWith('📜')), 'подробный режим')
  message('подробно')
  await until(() => texts().includes('✅ Готово'), 'Готово в подробном режиме')
  assert.ok(texts().some((x) => x?.startsWith('🔧 1 · bash')), 'видны инструменты')
  assert.ok(texts().some((x) => x?.startsWith('Сейчас посмотрю')), 'виден промежуточный текст')
  message('/verbose')
  await until(() => texts().some((x) => x?.startsWith('🎯')), 'обратно только итог')

  message('/sessions')
  await until(() => calls.some((c) => c.body.reply_markup?.inline_keyboard?.some((r) => r[0].callback_data === 'o:' + s.id)), 'список сессий')

  // За компьютером результаты в Telegram выключены, но ответ на сообщение с телефона приходит.
  assert.deepEqual((await call('state', {})).telegram, { ready: true, push: true })
  assert.equal(await call('telegram', { push: false }), false)
  assert.equal((await call('state', {})).telegram.push, false)
  const before = calls.length
  const done = finals().length
  await call('send', { id: s.id, text: 'за компьютером' })
  for (let i = 0; i < 100; i++) {
    const st = (await call('state', {})).sessions.find((x) => x.id === s.id)
    const h = await call('history', { id: s.id })
    if (st.status !== 'running' && h.at(-1).role === 'assistant' && h.some((r) => r.body === 'за компьютером')) break
    await pause(100)
  }
  await pause(1500)
  assert.equal(finals().length, done, 'итог хода с компьютера не пришёл')
  assert.ok(!calls.slice(before).some((c) => /^send/.test(c.method)), 'бот молчит: ' + JSON.stringify(calls.slice(before)))
  message('с телефона')
  await until(() => finals().length === done + 1, 'ответ на сообщение с телефона')
  message('/push')
  await until(() => texts().some((x) => x?.startsWith('📱')), 'результаты снова включены')
  assert.equal((await call('state', {})).telegram.push, true)

  // Старые сообщения после выключения ПК не выполняются.
  push({ message: { message_id: 10, date: Math.floor(Date.now() / 1000) - 3600, chat: { id: 42, type: 'private' }, from: from(), text: 'старое' } })
  await until(() => texts().some((x) => x?.includes('пока компьютер был недоступен')), 'старое сообщение')
  assert.ok(!(await call('history', { id: s.id })).some((r) => r.body === 'старое'))

  const saved = JSON.parse(readFileSync(join(data, 'telegram.json'), 'utf8'))
  assert.equal(saved.current, s.id)
  assert.equal(saved.offset, updateId + 1)
})
