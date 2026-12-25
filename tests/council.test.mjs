import test from 'node:test'
import assert from 'node:assert/strict'
import { runCouncil, resolveCouncil } from '../council.mjs'

const pi = {agent:'Pi', provider:'cascade', model:'nemotron-cascade-3'}
const models = [{provider:'cascade', model:'nemotron-cascade-3'}]

// answer(config) возвращает текст ответа агента или бросает ошибку.
function council(members, answer, extra = {}) {
  const calls = [], chat = [], logs = []
  let stop
  const result = new Promise(finish => {
    stop = runCouncil({
      s:{agent:'Codex', model:'gpt'}, cwd:'example', input:'Как назвать модуль?',
      council:{members, rounds:2}, images:['shot.png'],
      emit(role, text) { (role === 'tool' ? logs : chat).push(text) }, finish, ...extra,
    }, c => {
      calls.push(c)
      queueMicrotask(() => {
        try { c.emit('assistant', answer(c, calls)); c.finish() }
        catch (e) { c.finish(e.message) }
      })
      return () => c.finish('cancel')
    })
  })
  return {calls, chat, logs, result, stop: () => stop()}
}

test('resolveCouncil expands counts and validates size', () => {
  const {members, rounds} = resolveCouncil({members:[{...pi, count:2}, {agent:'Claude', model:'', count:1}], rounds:3}, models, () => undefined)
  assert.equal(members.length, 3)
  assert.equal(rounds, 3)
  assert.deepEqual(members.map(m => m.agent), ['Pi','Pi','Claude'])
  assert.equal(resolveCouncil({members:[{...pi, count:1}]}, models, () => {}).members.length, 1)
  assert.throws(() => resolveCouncil({members:[]}, models, () => {}), /Выбери участников/)
  assert.throws(() => resolveCouncil({members:[{...pi, count:7}]}, models, () => {}), /Некорректное/)
  assert.throws(() => resolveCouncil({members:[{...pi, count:4}, {...pi, count:3}]}, models, () => {}), /от 1 до 6/)
  assert.throws(() => resolveCouncil({members:[{...pi, count:2}], rounds:4}, models, () => {}), /Раундов/)
  assert.throws(() => resolveCouncil({members:[{agent:'Pi', provider:'x', model:'y', count:2}]}, models, () => {}), /недоступна/)
})

test('independent positions, discussion, unanimous vote and summary in chat', async () => {
  const {calls, chat, result} = council([pi, pi, {agent:'Claude', model:''}], c => {
    if (c.phase === 'propose') return 'позиция-' + c.s.id
    if (c.phase.startsWith('discuss')) return 'обновлено-' + c.s.id + '\nСХОДИМСЯ: да'
    if (c.phase === 'draft1') return 'ПРОЕКТ'
    if (c.phase.startsWith('vote')) return 'СОГЛАСЕН'
    if (c.phase === 'summary') return 'ИТОГ'
    throw Error('unexpected ' + c.phase)
  })
  assert.equal(await result, '')
  const phases = calls.map(c => c.phase)
  assert.deepEqual(phases, ['propose','propose','propose','propose','discuss1','discuss1','discuss1','discuss1',
    'draft1','vote1','vote1','vote1','summary'])
  const chair = calls.filter(c => c.s.agent === 'Codex')
  assert.deepEqual(chair.map(c => c.phase), ['propose','discuss1','draft1','summary'])
  assert.equal(new Set(chair.map(c => c.s)).size, 1)
  assert.match(chair[0].input, /Ты также модератор/)
  const ids = calls.slice(0,4).map(c => c.s.id)
  assert.equal(new Set(ids).size, 4)
  // В первом раунде никто не видит чужих позиций, скриншоты только у видящих моделей.
  for (const c of calls.slice(0,4)) assert.doesNotMatch(c.input, /позиция-/)
  assert.deepEqual(calls.slice(0,4).map(c => c.images.length), [1,0,0,1])
  // В обсуждении участник видит троих других, но не себя.
  for (const c of calls.slice(4,8)) {
    assert.doesNotMatch(c.input, new RegExp('позиция-' + c.s.id))
    assert.equal((c.input.match(/позиция-/g) || []).length, 3)
    assert.ok(ids.includes(c.s.id))
    assert.equal((c.images || []).length, 0)
  }
  // Сошлись после первого раунда, второй пропущен. Модератор видит и свою позицию.
  const draft = calls[8]
  assert.equal(draft.s.agent, 'Codex')
  assert.equal((draft.input.match(/обновлено-/g) || []).length, 4)
  assert.match(draft.input, /включая свою/)
  assert.deepEqual(draft.images, [])
  const votes = calls.slice(9,12)
  for (const c of votes) assert.match(c.input, /ПРОЕКТ/)
  assert.ok(votes.every(c => c.s.agent !== 'Codex'))
  assert.match(calls[12].input, /единогласно/)
  assert.match(calls[12].input, /в том числе твоя/)
  for (const c of calls) assert.match(c.input, /копирование проекта запрещены/)
  assert.deepEqual(chat, ['ИТОГ'])
})

test('objections go back to moderator until everyone agrees', async () => {
  const {calls, result} = council([{...pi}, {...pi}], c => {
    if (c.phase === 'propose') return 'идея'
    if (c.phase.startsWith('discuss')) return 'спорю\nСХОДИМСЯ: нет — имя'
    if (c.phase.startsWith('draft')) return 'РЕДАКЦИЯ-' + c.phase
    if (c.phase === 'vote1') return calls.filter(x => x.phase === 'vote1').indexOf(c) === 0 ? 'СОГЛАСЕН' : 'ПРОТИВ\nнужно короче'
    if (c.phase === 'vote2') return '**СОГЛАСЕН**'
    return 'ИТОГ'
  })
  assert.equal(await result, '')
  const phases = calls.map(c => c.phase)
  assert.deepEqual(phases, ['propose','propose','propose','discuss1','discuss1','discuss1','discuss2','discuss2','discuss2',
    'draft1','vote1','vote1','draft2','vote2','vote2','summary'])
  const revision = calls.find(c => c.phase === 'draft2')
  assert.match(revision.input, /нужно короче/)
  assert.match(calls.find(c => c.phase === 'vote2').input, /РЕДАКЦИЯ-draft2/)
  assert.match(calls.at(-1).input, /единогласно/)
})

test('no consensus after all revisions reports dissent', async () => {
  const {calls, result} = council([{...pi, count:1}, {...pi}], c => {
    if (c.phase.startsWith('vote')) return 'ПРОТИВ\nне согласен'
    if (c.phase.startsWith('discuss')) return 'x\nСХОДИМСЯ: да'
    return 'текст'
  })
  assert.equal(await result, '')
  assert.equal(calls.filter(c => c.phase.startsWith('draft')).length, 3)
  const summary = calls.at(-1)
  assert.equal(summary.phase, 'summary')
  assert.match(summary.input, /не достигнуто/)
  assert.match(summary.input, /не согласен/)
  assert.match(summary.input, /A: автор редакции/)
})

test('failed participant drops out, others continue', async () => {
  const {calls, logs, result} = council([pi, pi, pi], (c, all) => {
    if (c.phase === 'propose' && all.filter(x => x.phase === 'propose').indexOf(c) === 2) throw Error('сервер недоступен')
    if (c.phase.startsWith('discuss')) return 'ok\nСХОДИМСЯ: да'
    if (c.phase.startsWith('vote')) return 'СОГЛАСЕН'
    return 'текст'
  })
  assert.equal(await result, '')
  assert.equal(calls.filter(c => c.phase === 'discuss1').length, 3)
  assert.ok(logs.some(l => /выбыл/.test(l) && /сервер недоступен/.test(l)))
  assert.match(calls.at(-1).input, /Выбыли/)
})

test('stop cancels running participants and skips summary', async () => {
  const calls = []
  let stop
  const result = new Promise(finish => {
    stop = runCouncil({s:{agent:'Codex'}, cwd:'x', input:'t', council:{members:[pi,pi], rounds:1},
      emit() {}, finish}, c => { calls.push(c); return () => c.finish('cancel') })
  })
  assert.equal(calls.length, 3)
  stop()
  assert.equal(await result, 'Остановлено пользователем')
  assert.equal(calls.length, 3)
})

test('moderator failure stops the council and cancels the others', async () => {
  const calls = []
  const result = new Promise(finish => {
    runCouncil({s:{agent:'Codex'}, cwd:'x', input:'t', council:{members:[pi,pi], rounds:1},
      emit() {}, finish}, c => {
        calls.push(c)
        if (c.s.agent === 'Codex') queueMicrotask(() => c.finish('квота исчерпана'))
        return () => c.finish('cancel')
      })
  })
  assert.equal(await result, 'квота исчерпана')
  assert.equal(calls.length, 3)
})

test('council stops when only the moderator is left', async () => {
  const {result} = council([pi], c => {
    if (c.s.agent === 'Pi') throw Error('нет слота')
    return 'текст'
  })
  assert.match(await result, /кроме модератора, выбыли/)
})
