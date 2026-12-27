import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { createHistory } from '../history.mjs'

function setup(limit) {
  const db = new DatabaseSync(':memory:')
  db.exec('CREATE TABLE messages(id INTEGER PRIMARY KEY,sid TEXT,role TEXT,body TEXT,image TEXT,time INTEGER)')
  const sql = (q) => db.prepare(q)
  const add = (role, body, sid = 'a') => Number(
    sql('INSERT INTO messages(sid,role,body) VALUES(?,?,?)').run(sid, role, body).lastInsertRowid)
  return { add, ...createHistory(sql, limit) }
}
const event = (id, state, extra) =>
  'ForgeWorker\n' + JSON.stringify({ id, name: 'A', model: 'm', state, ...extra })

test('helpers and tools arrive as summaries and load per turn', () => {
  const { add, page, details } = setup()
  const turn = add('user', 'one')
  const group = add('tool', 'Read\x1fa\n' + 'x'.repeat(5000))
  const card = add('tool', event('w', 'Работает', { task: 'job' }))
  add('assistant', 'text')
  add('tool', 'Результат\x1fa\nOK')
  add('tool', 'Task\x1fb\n{}')
  add('tool', 'Bash\x1fc\x1fb\nls')
  add('tool', event('w', 'Готово', { result: 'secret' }))
  add('user', 'two')
  add('tool', event('w', 'Работает', { task: 'next' }))
  add('tool', 'Bash\x1fd\nls', 'other')
  const { rows, more } = page('a')
  assert.equal(more, false)
  assert.deepEqual(rows.map((r) => r.role),
    ['user', 'tool', 'worker', 'assistant', 'tool', 'user', 'worker'])
  assert.deepEqual([rows[1].id, rows[1].tools, rows[1].lazy], [group, 1, true])
  assert.deepEqual([rows[4].tools, rows[4].agents], [1, 1])
  assert.equal(rows[2].id, card)
  assert.deepEqual(rows[2].worker, { id: 'w', name: 'A', model: 'm', state: 'Готово', task: 'job' })
  assert.doesNotMatch(JSON.stringify(rows), /secret|xxx/)
  assert.equal(details('a', turn).length, 4)
  assert.deepEqual(details('a', turn, 'w').map((e) => e.state), ['Работает', 'Готово'])
})

test('pages hold whole turns whatever number of tool rows they have', () => {
  const { add, page } = setup(3)
  const users = []
  for (let i = 0; i < 4; i++) {
    users.push(add('user', 'q' + i))
    for (let k = 0; k < 200; k++) add('tool', 'Bash\x1f' + k + '\nls')
    add('assistant', 'a' + i)
  }
  const last = page('a')
  assert.equal(last.rows[0].id, users[2])
  assert.equal(last.more, true)
  const first = page('a', last.rows[0].id)
  assert.deepEqual(first.rows.filter((r) => r.role === 'user').map((r) => r.id), users.slice(0, 2))
  assert.equal(first.more, false)
})

test('a running turn keeps its own tool rows for live results', () => {
  const { add, page } = setup()
  add('user', 'one'); add('tool', 'Bash\x1fa\nls')
  add('user', 'two'); add('tool', 'Bash\x1fb\nls')
  const { rows } = page('a', undefined, true)
  assert.equal(rows[1].lazy, true)
  assert.equal(rows[3].body, 'Bash\x1fb\nls')
})
