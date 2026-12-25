import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

const source = readFileSync(new URL('../web/ui.js', import.meta.url), 'utf8')
const paintTurn = runInNewContext(
  source.slice(source.indexOf('const SEP'), source.indexOf('const active =')) +
  source.slice(source.indexOf('function parseTool'), source.indexOf('function turns()')) +
  'paintTurn', {
    document: { createElement: () => ({
      children: [], dataset: {}, append(...nodes) { this.children.push(...nodes) },
    }) },
    active: () => ({ status: 'running', agent: 'Forge' }),
    esc: String, paint: r => r,
  },
)
const row = (id, role, body = '') => ({ id, role, body })

test('text and screenshots split tool groups during streaming and replay', () => {
  const rows = [row(1,'user'), row(2,'tool','A'), row(3,'tool','B'),
    row(4,'assistant'), row(5,'tool','C'), row(6,'media'), row(7,'tool','D')]
  const keys = node => node.children.map(n => n.dataset?.fold || n.role || n.className)
  const live = paintTurn(rows, true)
  assert.deepEqual(keys(live), ['user','author','steps2','assistant','steps5','media','steps7'])
  assert.equal(live.children[2].children[0].children.length, 2)
  assert.doesNotMatch(live.children[2].innerHTML, /mark run/)
  assert.match(live.children[6].innerHTML, /mark run/)
  const done = paintTurn([...rows, row(8,'assistant')], false)
  assert.deepEqual(keys(done), [...keys(live),'assistant'])
  assert.doesNotMatch(done.children[6].innerHTML, /mark run/)
})

test('a delayed result stays attached to its call across a message', () => {
  const turn = paintTurn([row(1,'tool','Read\x1fa'), row(2,'assistant'),
    row(3,'tool','Результат\x1fa\nOK')], false)
  assert.equal(turn.children.length, 3)
  const call = turn.children[1].children[0].children[0]
  assert.equal(call.children[0].children.at(-1).textContent, 'OK')
})
