import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { run } from '../agents.mjs'

// Поддельный агент: два текстовых сообщения подряд без инструментов между ними.
const agents = {
  Codex: `
    if (e.id === 1) send({id:1})
    if (e.id === 2) send({id:2,result:{thread:{id:'mock'}}})
    if (e.id === 3) {
      const delta = (itemId,delta) => send({method:'item/agentMessage/delta',params:{itemId,delta}})
      delta('a','no'); delta('a','te.'); delta('b','FORGE_'); delta('b','TASKS')
      send({method:'item/completed',params:{item:{type:'agentMessage',id:'b',text:'FORGE_TASKS'}}})
      send({method:'item/completed',params:{item:{type:'agentMessage',id:'c',text:'end'}}})
      send({method:'turn/completed',params:{turn:{status:'completed'}}})
    }`,
  Pi: `
    if (e.type === 'prompt') {
      const part = (type,delta) => send({type:'message_update',assistantMessageEvent:{type,delta}})
      part('text_start'); part('text_delta','no'); part('text_delta','te.')
      part('text_start'); part('text_delta','FORGE_TASKS')
      part('text_start'); part('text_delta','end')
      send({type:'agent_end'})
    }`,
}
for (const [agent, body] of Object.entries(agents))
  test(agent + ' reports where each text message starts', async () => {
    mkdirSync('tests/tmp', { recursive: true })
    const dir = mkdtempSync(resolve('tests/tmp/message-'))
    const file = resolve(dir, 'agent.cjs')
    writeFileSync(file, `
      const send = e => console.log(JSON.stringify(e))
      require('node:readline').createInterface({input:process.stdin}).on('line', line => {
        const e = JSON.parse(line)${body}
      })`)
    process.env['FORGE_' + agent.toUpperCase()] = file
    const messages = []
    const error = await new Promise((finish) => run({
      s: { id: 'test', agent, provider: 'mock', model: 'mock' },
      cwd: dir, dir, input: 'hi', finish,
      remember() {},
      onMessage: () => messages.push(''),
      emit(role, text) { if (role === 'assistant') messages[messages.length - 1] += text },
    }))
    assert.equal(error, '')
    assert.deepEqual(messages, ['note.', 'FORGE_TASKS', 'end'])
  })
