const SEP = '\u001f'
const AGENT_TOOLS = new Set(['Agent', 'Task'])
const WORKER = 'ForgeWorker\n'
const isWorker = `substr(body,1,${WORKER.length})='ForgeWorker'||char(10)`

// История для окна: сообщения целиком, а записи инструментов и помощников —
// только сводкой. Подробности окно запрашивает, когда пользователь их раскрывает.
export function createHistory(sql, limit = 400) {
  // Страница всегда состоит из целых ходов. live — последний ход ещё идёт,
  // его инструменты нужны окну сразу, чтобы связать вызовы с результатами.
  function page(sid, before = Number.MAX_SAFE_INTEGER, live = false) {
    const last = sql('SELECT max(id) AS id FROM messages WHERE sid=?').get(sid).id || 0
    const edge = sql(`SELECT id FROM messages WHERE sid=? AND id<? AND role<>'tool'
      ORDER BY id DESC LIMIT 1 OFFSET ?`).get(sid, before, limit - 1)
    const start = edge && sql(`SELECT max(id) AS id FROM messages
      WHERE sid=? AND id<=? AND role='user'`).get(sid, edge.id).id || 0
    const liveFrom = live && sql(`SELECT max(id) AS id FROM messages
      WHERE sid=? AND role='user'`).get(sid).id || (live ? 0 : Infinity)
    const rows = []
    let group, calls, loose, workers
    const reset = () => {
      group = null
      calls = new Map()
      loose = 0
      workers = new Map()
    }
    reset()
    const found = sql(`SELECT id,role,image,time,CASE WHEN role='tool' AND id<? AND NOT ${isWorker}
      THEN substr(body,1,300) ELSE body END AS body
      FROM messages WHERE sid=? AND id>=? AND id<? ORDER BY id`)
      .all(live ? liveFrom : Number.MAX_SAFE_INTEGER, sid, start, before)
    for (const r of found) {
      if (r.role !== 'tool') {
        if (r.role === 'user') reset()
        group = null
        rows.push(r)
        continue
      }
      if (r.body.startsWith(WORKER)) {
        let event
        try {
          event = JSON.parse(r.body.slice(WORKER.length))
        } catch {
          continue
        }
        let row = workers.get(event.id)
        if (!row) {
          row = { id: r.id, role: 'worker', worker: { id: event.id } }
          workers.set(event.id, row)
          rows.push(row)
        }
        const w = row.worker
        w.name = event.name
        w.model = event.model
        w.state = event.state
        if (event.task) w.task = event.task.slice(0, 200)
        continue
      }
      if (r.id >= liveFrom) {
        rows.push(r)
        continue
      }
      const [name, tid = '', parent = ''] = r.body.split('\n', 1)[0].split(SEP)
      const owner = calls.get(parent)
      const own = () => {
        if (!group) {
          group = { id: r.id, role: 'tool', body: '', lazy: true, tools: 0, agents: 0 }
          rows.push(group)
        }
        return group
      }
      if (name === 'Результат') {
        if (tid && calls.has(tid)) continue
        if (loose) loose--
        else if (!owner) own()
      } else if (name === 'Агент пишет') {
        if (!owner) own()
      } else {
        const target = owner || own()
        target[AGENT_TOOLS.has(name) ? 'agents' : 'tools']++
        if (tid) calls.set(tid, target)
        else loose++
      }
    }
    return { rows, last, more: start > 0 && !!sql(
      'SELECT 1 FROM messages WHERE sid=? AND id<? LIMIT 1').get(sid, start) }
  }
  // Записи одного хода: инструменты либо события одного помощника.
  function details(sid, turn, worker) {
    const next = sql(`SELECT min(id) AS id FROM messages
      WHERE sid=? AND id>? AND role='user'`).get(sid, turn).id || Number.MAX_SAFE_INTEGER
    const list = sql(`SELECT id,role,body,time FROM messages WHERE sid=? AND id>=? AND id<?
      AND role='tool' AND ${worker ? '' : 'NOT '}${isWorker} ORDER BY id`).all(sid, turn, next)
    if (!worker) return list
    return list.flatMap((r) => {
      try {
        const event = JSON.parse(r.body.slice(WORKER.length))
        return event.id === worker ? [{ row: r.id, ...event }] : []
      } catch {
        return []
      }
    })
  }
  return { page, details }
}
