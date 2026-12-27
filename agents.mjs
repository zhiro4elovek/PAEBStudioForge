import './runtime.mjs'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { isWindows, claudePath, codexCommand, piPath, piNode as piNodePath } from './paths.mjs'

const home = homedir(),
  piHome = join(home, '.pi/agent')
const piNode = piNodePath()
export function configured() {
  try {
    const { providers } = JSON.parse(
      readFileSync(join(piHome, 'models.json'), 'utf8'),
    )
    return Object.entries(providers).flatMap(([provider, p]) =>
      (p.models || []).map((m) => ({ provider, model: m.id })),
    )
  } catch {
    return []
  }
}
const show = (x) => (typeof x === 'string' ? x : JSON.stringify(x, null, 2))
// Картинки и звук из результатов инструментов в разных форматах агентов.
function pictures(arr) {
  if (!Array.isArray(arr)) return []
  return arr.flatMap((x) => {
    if (x?.type === 'image' && x.source?.type === 'base64')
      return [{ data: x.source.data, mime: x.source.media_type }]
    if ((x?.type === 'image' || x?.type === 'audio') && typeof x.data === 'string')
      return [{ data: x.data, mime: x.mimeType }]
    const url = x?.imageUrl || x?.audioUrl
    const m = typeof url === 'string' && /^data:([\w/+.-]+);base64,(.*)$/s.exec(url)
    return m ? [{ mime: m[1], data: m[2] }] : []
  })
}
function content(arr) {
  return Array.isArray(arr)
    ? arr.map((x) => x.text || '').join('\n')
    : show(arr)
}
export function run({
  s,
  cwd,
  dir,
  input,
  rules = '',
  images = [],
  planning = false,
  team = '',
  worker = false,
  onInspection,
  local,
  emit,
  // Начало нового текстового сообщения. Агент может прислать несколько
  // сообщений подряд без инструментов между ними.
  onMessage = () => {},
  media = () => {},
  usage = () => {},
  remember,
  finish,
}) {
  const env = { ...process.env }
  for (const key of Object.keys(env))
    if (key.startsWith('CODEX_') && key !== 'CODEX_HOME') delete env[key]
  let program = process.execPath,
    args = [],
    onEvent,
    start,
    done = false,
    child,
    errors = '',
    answered = false,
    steer = null,
    leftovers = () => []
  const send = (obj) => child.stdin.write(JSON.stringify(obj) + '\n')
  function end(err) {
    if (done) return
    done = true
    if (child?.pid && child.exitCode === null) {
      child.stdin.end()
      const timer = setTimeout(() => kill(), 2000)
      timer.unref()
      child.once('close', () => clearTimeout(timer))
    }
    // Сообщения, отправленные во время работы и не принятые агентом,
    // сервер запустит следующим ходом.
    let rest = []
    try {
      rest = leftovers()
    } catch {}
    finish(err || (!answered ? 'Агент завершился без ответа. ' + errors : ''), rest)
  }
  function kill() {
    if (!child?.pid || child.exitCode !== null) return
    if (isWindows)
      spawn('taskkill.exe', ['/pid', String(child.pid), '/t', '/f'], {
        windowsHide: true,
        stdio: 'ignore',
      })
    else
      try {
        process.kill(-child.pid, 'SIGKILL')
      } catch {
        try {
          child.kill('SIGKILL')
        } catch {}
      }
  }
  const answer = (t) => {
    if (t) {
      answered = true
      emit('assistant', t)
    }
  }
  const tool = (name, data) =>
    emit('tool', name + '\n' + (show(data) || '').slice(-48000))
  // Первая строка tool-строки: имя␟id вызова␟id родительского агента.
  const mark = (name, id, parent) =>
    id || parent ? name + '\u001f' + (id || '') + '\u001f' + (parent || '') : name
  const attach = (arr) => pictures(arr).forEach(media)
  const pics = s.agent === 'Codex'
    ? []
    : images.map((path) => ({
        type: 'image',
        data: readFileSync(path, 'base64'),
        mimeType: 'image/png',
      }))
  const model = s.model || undefined
  // Правила пользователя не показываются в чате, но идут агенту с каждым ходом.
  // Команды со слешем остаются без изменений.
  const prompt =
    rules && !input.startsWith('/')
      ? rules + '\n\nЗапрос пользователя:\n' + input
      : input
  if (s.agent === 'Codex') {
    const codex = codexCommand()
    program = codex.program
    args = [...codex.args, 'app-server']
    const rpc = (id, method, params) => send({ id, method, params })
    start = () =>
      rpc(1, 'initialize', {
        clientInfo: { name: 'forge_local', version: '0.1.0' },
      })
    let currentThread,
      turnId = '',
      steerable = false,
      completed = null,
      nextId = 100
    const waiting = [],
      inflight = new Map(),
      rejected = []
    function flushSteers() {
      if (!steerable || !turnId || completed) return
      for (const item of waiting.splice(0)) {
        const id = nextId++
        inflight.set(id, item)
        rpc(id, 'turn/steer', {
          threadId: currentThread,
          expectedTurnId: turnId,
          input: [
            { type: 'text', text: item.text },
            ...item.images.map((path) => ({ type: 'localImage', path })),
          ],
        })
      }
    }
    steer = (item) => {
      waiting.push(item)
      flushSteers()
    }
    leftovers = () => [...rejected, ...inflight.values(), ...waiting]
    const streamed = new Set()
    let spoken
    const say = (id, text) => {
      if (id !== spoken) onMessage()
      spoken = id
      answer(text)
    }
    onEvent = (e) => {
      const p = e.params || {},
        i = p.item
      if (e.id != null && inflight.has(e.id)) {
        const item = inflight.get(e.id)
        inflight.delete(e.id)
        if (e.error) rejected.push(item)
        if (completed && !inflight.size) end(completed.err)
        return
      }
      if (e.error) return end(e.error.message)
      if (e.method && e.id != null)
        return send({
          id: e.id,
          error: { code: -32601, message: 'Unsupported request' },
        })
      if (e.id === 1) {
        send({ method: 'initialized' })
        // Метка чата Forge в developer instructions: она попадает в файл
        // сессии Codex, поэтому другие агенты находят чат по ID через поиск.
        if (s.native)
          rpc(2, 'thread/resume', {
            threadId: s.native,
            cwd,
            model,
            approvalPolicy: 'never',
            sandbox: s.dispatcher ? 'read-only' : 'danger-full-access',
          })
        else
          rpc(2, 'thread/start', {
            cwd,
            model,
            approvalPolicy: 'never',
            sandbox: s.dispatcher ? 'read-only' : 'danger-full-access',
            developerInstructions: 'Forge chat id: ' + s.id,
          })
      }
      if (e.id === 2) {
        const threadId = e.result.thread.id
        currentThread = threadId
        remember(threadId)
        if (!images.length && input === '/compact')
          return rpc(3, 'thread/compact/start', { threadId })
        if (!images.length && /^\/review(?:\s|$)/.test(input)) {
          const instructions = input.slice(7).trim()
          const target = instructions
            ? { type: 'custom', instructions }
            : { type: 'uncommittedChanges' }
          return rpc(3, 'review/start', { threadId, target })
        }
        steerable = true
        rpc(3, 'turn/start', {
          threadId,
          model,
          effort: s.effort || undefined,
          input: [
            { type: 'text', text: prompt },
            ...images.map((path) => ({ type: 'localImage', path })),
          ],
        })
      }
      if (e.id === 3 && steerable && e.result?.turn?.id) {
        turnId = e.result.turn.id
        flushSteers()
      }
      if (e.method === 'turn/started' && steerable && p.turn?.id) {
        turnId = p.turn.id
        flushSteers()
      }
      if (
        e.method === 'thread/tokenUsage/updated' &&
        p.threadId === currentThread
      ) {
        const total = p.tokenUsage?.total
        if (total) usage(total.inputTokens, total.outputTokens)
      }
      if (e.method === 'item/agentMessage/delta') {
        streamed.add(p.itemId)
        say(p.itemId, p.delta)
      }
      if (e.method === 'item/started' && i.type === 'commandExecution')
        tool('Терминал', i.command)
      if (e.method === 'item/completed') {
        if (s.dispatcher && i.type === 'agentMessage' && i.phase === 'final_answer' && i.text)
          emit('dispatch-final',i.text)
        if (i.type === 'exitedReviewMode' && !answered) answer(i.review)
        if (i.type === 'contextCompaction' && input === '/compact')
          answer('Контекст сжат.')
        if (i.type === 'agentMessage' && !streamed.has(i.id)) say(i.id, i.text)
        if (i.type === 'commandExecution') {
          tool('Вывод · ' + i.exitCode, i.aggregatedOutput)
          if (onInspection && i.exitCode === 0) {
            const reads = (i.commandActions || []).filter(a => a.type === 'read' && a.path)
            if (reads.length === 1)
              onInspection('read', reads[0], i.aggregatedOutput || '', false)
            else {
              const file = i.command?.match(/\b(?:Get-Content|cat|type)\s+(?:-LiteralPath\s+|-Path\s+)?['"]?([^'"\s;|]+\.\w+)/i)
              if (file) onInspection('read', {path:file[1]}, i.aggregatedOutput || '', false)
              else if (/\b(?:rg|grep)\b/.test(i.command))
                onInspection('grep', {path:'.'}, i.aggregatedOutput || '', false)
            }
          }
        }
        if (i.type === 'fileChange') tool('Изменения', i.changes)
        if (i.type === 'mcpToolCall') {
          tool(i.tool, i.result || i.error)
          attach(i.result?.content)
        }
        if (i.type === 'dynamicToolCall') attach(i.contentItems)
        if (i.type === 'imageView' && i.path) media({ path: i.path })
        if (i.type === 'imageGeneration') {
          if (i.savedPath) media({ path: i.savedPath })
          else if (typeof i.result === 'string' && i.result.length > 100)
            media({ data: i.result, mime: 'image/png' })
        }
      }
      if (e.method === 'turn/completed') {
        const err =
          p.turn.error?.message ||
          (p.turn.status !== 'completed' ? p.turn.status : '')
        // Ждём ответы на уточнения в полёте: принятые уже учтены в этом ходе.
        if (!inflight.size) return end(err)
        completed = { err }
        setTimeout(() => end(err), 5000).unref()
      }
    }
  } else if (s.agent === 'Claude') {
    program = claudePath()
    args = [
      '-p',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--verbose',
      '--include-partial-messages',
      '--replay-user-messages',
      ...(s.dispatcher ? ['--tools', ''] : ['--dangerously-skip-permissions']),
    ]
    // Метка чата Forge в системном промпте: она попадает в файл сессии
    // Claude, поэтому другие агенты находят чат по ID через поиск.
    args.push(
      '--append-system-prompt',
      [
        existsSync(join(cwd, 'AGENTS.md'))
          ? 'Read and follow AGENTS.md in the current project before working on it.'
          : '',
        'Forge chat id: ' + s.id,
      ]
        .filter(Boolean)
        .join('\n'),
    )
    if (s.native) args.push('--resume', s.native)
    if (model) args.push('--model', model)
    if (s.effort) args.push('--effort', s.effort)
    const message = (text, paths) => ({
      type: 'user',
      message: {
        role: 'user',
        content: [
          ...paths.map((path) => ({
            type: 'image',
            source: {
              type: 'base64',
              data: readFileSync(path, 'base64'),
              media_type: 'image/png',
            },
          })),
          { type: 'text', text },
        ],
      },
    })
    // stdin остаётся открытым: новые сообщения Claude подхватывает
    // посреди хода и повторяет их в выводе (--replay-user-messages).
    const unseen = []
    let steered = false,
      guard
    steer = (item) => {
      steered = true
      unseen.push(item)
      send(message(item.text, item.images))
    }
    leftovers = () => unseen
    start = () => send(message(prompt, images))
    // Claude streams cumulative counts per API message, then a total for this run.
    const messages = new Map()
    const reads = new Map()
    let current
    function report(u) {
      usage((s.inputTokens || 0) + u.input, (s.outputTokens || 0) + u.output)
    }
    function counts(u) {
      return {
        input:
          (u.input_tokens || 0) +
          (u.cache_creation_input_tokens || 0) +
          (u.cache_read_input_tokens || 0),
        output: u.output_tokens || 0,
      }
    }
    let streamed = false,
      begun = false,
      notices = 0
    onEvent = (e) => {
      clearTimeout(guard)
      if (e.session_id && !s.native) remember(e.session_id)
      // При --resume Claude сначала сообщает о фоновых командах, оборванных
      // в прошлом ходе, и закрывает это пустым result без обращения к модели.
      // Этот result не относится к запросу: ждём повтор нашего сообщения.
      const body = e.message?.content
      if (e.type === 'user' && !e.parent_tool_use_id && !(Array.isArray(body) &&
          body.some((b) => b.type === 'tool_result')))
        begun = true
      if (!begun && e.type === 'system' && e.subtype === 'task_notification')
        notices++
      if (!begun && notices && e.type === 'result' && !e.is_error) {
        notices--
        return
      }
      if (e.type === 'user' && !e.parent_tool_use_id && unseen.length) {
        const body = e.message?.content
        const texts = typeof body === 'string'
          ? [body]
          : (body || []).filter((b) => b.type === 'text').map((b) => b.text)
        const k = unseen.findIndex((item) => texts.includes(item.text))
        if (k >= 0) unseen.splice(k, 1)
      }
      if (e.event?.type === 'message_start') current = e.event.message.id
      const message = e.type === 'assistant' ? e.message : e.event?.message
      const key = message?.id || current
      const u = message?.usage || e.event?.usage
      if (key && u) {
        messages.set(key, { ...messages.get(key), ...u })
        let input = 0,
          output = 0
        for (const value of messages.values()) {
          const n = counts(value)
          input += n.input
          output += n.output
        }
        report({ input, output })
      }
      // Строки субагента (parent_tool_use_id) идут в его блок, а не в ответ.
      const parent = e.parent_tool_use_id || ''
      if (e.event?.type === 'content_block_start' &&
          e.event.content_block?.type === 'text' && !parent)
        onMessage()
      if (e.event?.delta?.type === 'text_delta' && !parent) {
        streamed = true
        answer(e.event.delta.text)
      }
      for (const b of e.message?.content || []) {
        if (b.type === 'tool_use') {
          if (onInspection) reads.set(b.id, b)
          tool(mark(b.name, b.id, parent), b.input)
        }
        if (b.type === 'tool_result') {
          const call = reads.get(b.tool_use_id)
          reads.delete(b.tool_use_id)
          if (call) onInspection(call.name.toLowerCase(),
            {path:call.input?.file_path || call.input?.path},
            (content(b.content) || '').replace(/^\s*\d+→/gm, ''), Boolean(b.is_error))
          tool(mark('Результат', b.tool_use_id, parent), content(b.content))
          attach(b.content)
        }
        if (b.type === 'text' && e.type === 'assistant' && parent && b.text)
          tool(mark('Агент пишет', '', parent), b.text)
        else if (b.type === 'text' && e.type === 'assistant' && !streamed) {
          onMessage()
          answer(b.text)
        }
      }
      if (e.type === 'assistant' && !parent) streamed = false
      if (e.type === 'result') {
        // После уточнений итог результата относится только к последнему ходу.
        if (e.usage && !steered) report(counts(e.usage))
        if (!answered && !e.is_error) answer(e.result)
        if (!e.is_error && unseen.length) {
          // Claude ещё не взял сообщение — оно запустит следующий ход.
          guard = setTimeout(() => end(), 15000)
          guard.unref()
          return
        }
        end(e.is_error ? e.result || show(e.errors) || 'Ошибка Claude' : '')
      }
    }
  } else {
    // Рассуждение и ответ делят один лимит вывода. Pi сам ужимает его под
    // свободное место контекста, поэтому лимит берём с запасом.
    const outputLimit = local ? Math.min(65536, Math.floor(local.context / 2)) : 0
    program = !process.env.FORGE_PI && existsSync(piNode) ? piNode : process.execPath
    args = [
      piPath(),
      '--mode',
      'rpc',
      '--session-id',
      s.id,
    ]
    if (s.dispatcher) args.push('--no-tools')
    if (local) {
      const path = join(dir, 'profiles', local.id)
      mkdirSync(path, { recursive: true })
      env.FORGE_LOCAL_KEY = local.key || 'local'
      const entry = {
        baseUrl: local.url,
        api: 'openai-completions',
        apiKey: '$FORGE_LOCAL_KEY',
        models: [
          {
            id: model,
            input: local.vision ? ['text', 'image'] : ['text'],
            contextWindow: local.context,
            maxTokens: outputLimit,
          },
        ],
      }
      writeFileSync(
        join(path, 'models.json'),
        JSON.stringify({ providers: { forge: entry } }),
      )
      args.push('--agent-dir', path, '--provider', 'forge', '--model', model)
    } else if (model) args.push('--provider', s.provider, '--model', model)
    else throw Error('Выбери модель Pi')
    let missingTools = 0,
      lastStop = ''
    const inspections = new Map()
    let inputs = s.inputTokens || 0,
      outputs = s.outputTokens || 0
    start = () =>
      send({ type: 'prompt', message: prompt, images: pics.length ? pics : undefined })
    // Принятые уточнения лежат в очереди Pi, пока он не возьмёт их перед
    // следующим обращением к модели. queue_update сообщает полный размер очереди.
    const accepted = [],
      sent = new Map(),
      refused = []
    let queued = 0,
      nextSteer = 0
    steer = (item) => {
      const id = 'forge-steer-' + nextSteer++
      sent.set(id, item)
      send({
        id,
        type: 'steer',
        message: item.text,
        images: item.images.length
          ? item.images.map((path) => ({
              type: 'image',
              data: readFileSync(path, 'base64'),
              mimeType: 'image/png',
            }))
          : undefined,
      })
    }
    leftovers = () => {
      const pending = [...accepted, ...sent.values()]
      return [...refused, ...pending.slice(Math.max(0, pending.length - queued))]
    }
    onEvent = (e) => {
      if (e.type === 'response' && sent.has(e.id)) {
        const item = sent.get(e.id)
        sent.delete(e.id)
        if (!e.success) refused.push(item)
        else if (e.data?.disposition !== 'handled') accepted.push(item)
        return
      }
      if (e.type === 'queue_update')
        queued = (e.steering?.length || 0) + (e.followUp?.length || 0)
      if (e.type === 'response' && !e.success) return end(e.error)
      if (e.command === 'prompt' && e.data?.disposition === 'handled') {
        if (!answered) answer('Команда обработана.')
        return end()
      }
      if (e.type === 'extension_ui_request' && e.method === 'notify')
        return answer(e.message)
      if (e.type === 'extension_ui_request')
        send({ type: 'extension_ui_response', id: e.id, cancelled: true })
      const a = e.assistantMessageEvent
      if (a?.type === 'text_start') onMessage()
      if (a?.type === 'text_delta') answer(a.delta)
      if (e.type === 'tool_execution_start') {
        if (onInspection) inspections.set(e.toolCallId, e)
        tool(e.toolName, e.args)
      }
      if (e.type === 'tool_execution_end') {
        const call = inspections.get(e.toolCallId)
        inspections.delete(e.toolCallId)
        if (call) onInspection(call.toolName, call.args, content(e.result?.content) || '',
          Boolean(e.isError || e.result?.isError))
        tool('Результат', content(e.result?.content))
        if (worker || planning || team) {
          missingTools = /^Tool .+ not found/i.test(content(e.result?.content)) ? missingTools + 1 : 0
          if (missingTools >= 3) return end('Pi трижды вызвал недоступный инструмент. Попробуй другого ведущего или модель.')
        }
        attach(e.result?.content)
      }
      if (e.type === 'message_end' && e.message?.role === 'assistant') {
        const u = e.message.usage
        if (u) {
          inputs += (u.input || 0) + (u.cacheRead || 0) + (u.cacheWrite || 0)
          outputs += u.output || 0
          if (inputs || outputs) usage(inputs, outputs)
        }
      }
      if (e.type === 'message_end' && e.message?.role === 'assistant')
        lastStop = e.message.stopReason || ''
      if (e.type === 'message_end' && e.message?.errorMessage)
        end(e.message.errorMessage)
      if (e.type === 'message_end' && e.message?.role === 'assistant' &&
          ['error','aborted','length'].includes(e.message.stopReason) && (worker || planning || team))
        return end('Pi · ' + e.message.stopReason)
      if (e.type === 'agent_end') {
        remember(s.id)
        if (!answered && lastStop === 'length')
          return end('Модель исчерпала лимит вывода' +
            (outputLimit ? ' (' + outputLimit + ' токенов)' : '') +
            ' и не дала ответа. Обычно лимит уходит на рассуждение. ' +
            'Попроси сделать работу меньшими шагами или выбери другую модель.')
        end()
      }
    }
  }
  child = spawn(program, args, { cwd, env, windowsHide: true, detached: !isWindows })
  child.stderr.on('data', (d) => (errors = (errors + d).slice(-3000)))
  child.stdin.on('error', () => {})
  child.on('error', (err) => end(err.message))
  function processEnded(code, signal) {
    const reason = signal ? 'Сигнал ' + signal : 'Код ' + code
    end(code || signal || worker || planning || team
      ? 'Процесс завершился до конца хода. ' + reason + ' · ' + errors : '')
  }
  child.on('close', processEnded)
  // A descendant can keep stdout open after the agent exits. Allow buffered
  // completion events to drain without waiting for all descendants to exit.
  if (worker || planning || team) child.once('exit', (code, signal) => {
    if (!done) setTimeout(processEnded, 1500, code, signal).unref()
  })
  createInterface({ input: child.stdout }).on('line', (line) => {
    if (done || !line.trim()) return
    try {
      onEvent(JSON.parse(line))
    } catch (err) {
      end(err.message + ' ' + line.slice(0, 250))
    }
  })
  start()
  const stop = () => {
    kill()
    end('Остановлено пользователем')
  }
  // Сообщение во время работы: { text, images: [пути к PNG] }.
  stop.steer = (item) => {
    if (done || !steer) return false
    steer(item)
    return true
  }
  return stop
}

export function catalog(agent, cwd, profile) {
  const codex = agent === 'Codex',
    claude = agent === 'Claude'
  const codexRun = codex ? codexCommand() : null
  const program = codex
    ? codexRun.program
    : claude
      ? claudePath()
      : !process.env.FORGE_PI && existsSync(piNode)
        ? piNode
        : process.execPath
  const args = codex
    ? [...codexRun.args, 'app-server']
    : claude
      ? [
          '-p',
          '--input-format',
          'stream-json',
          '--output-format',
          'stream-json',
          '--verbose',
          '--no-session-persistence',
        ]
      : [
          piPath(),
          '--mode',
          'rpc',
          '--no-session',
          ...(profile ? ['--agent-dir', profile] : []),
        ]
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, {
      cwd,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
    })
    const send = (data) => child.stdin.write(JSON.stringify(data) + '\n')
    let models,
      commands,
      done = false
    const timer = setTimeout(
      () => finish(Error('Истекло время ожидания ' + agent)),
      15000,
    )
    function finish(error) {
      if (done) return
      done = true
      clearTimeout(timer)
      child.stdin.end()
      if (child.pid && child.exitCode === null) {
        const kill = setTimeout(() => child.kill(), 1500)
        child.once('close', () => clearTimeout(kill))
      }
      if (error) reject(error)
      else
        resolve({
          models,
          commands: commands.map(({ name, description }) => ({
            name,
            description,
          })),
        })
    }
    child.stdin.on('error', () => {})
    child.on('error', finish)
    child.on('close', () => finish(Error('Нет ответа от ' + agent)))
    createInterface({ input: child.stdout }).on('line', (line) => {
      if (done || !line.startsWith('{')) return
      try {
        const e = JSON.parse(line)
        if (codex) {
          if (e.error) throw Error(e.error.message)
          if (e.id === 1) {
            send({ method: 'initialized' })
            send({ id: 2, method: 'model/list', params: { limit: 100 } })
            send({ id: 3, method: 'skills/list', params: { cwds: [cwd] } })
          }
          if (e.id === 2)
            models = e.result.data
              .filter((m) => !m.hidden)
              .map((m) => ({
                value: m.model,
                label: m.displayName,
                default: m.isDefault,
                levels: m.supportedReasoningEfforts.map(
                  (x) => x.reasoningEffort,
                ),
              }))
          if (e.id === 3)
            commands = e.result.data.flatMap((d) =>
              d.skills.filter((x) => x.enabled),
            )
        } else if (
          claude &&
          e.type === 'control_response' &&
          e.response.request_id === 'forge'
        ) {
          const r = e.response.response
          models = r.models.map((m) => ({
            value: m.value === 'default' ? '' : m.value,
            label: m.displayName,
            default: m.value === 'default',
            levels: m.supportedEffortLevels || [],
          }))
          commands = r.commands
        } else if (e.command === 'get_commands') {
          models = []
          commands = e.data.commands
        }
        if (commands && models) finish()
      } catch (err) {
        finish(err)
      }
    })
    send(
      codex
        ? {
            id: 1,
            method: 'initialize',
            params: { clientInfo: { name: 'forge_local', version: '0.1.0' } },
          }
        : claude
          ? {
              type: 'control_request',
              request_id: 'forge',
              request: { subtype: 'initialize' },
            }
          : { type: 'get_commands' },
    )
  })
}
