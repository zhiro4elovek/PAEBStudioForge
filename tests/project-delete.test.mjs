import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { resolve } from 'node:path'

test('Project delete removes Forge data but keeps the folder', { timeout: 20000 }, async (t) => {
  const probe = createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const port = probe.address().port
  probe.close()
  const origin = 'http://127.0.0.1:' + port
  mkdirSync('tests/tmp', { recursive: true })
  const dir = mkdtempSync(resolve('tests/tmp/project-delete-'))
  const child = spawn(process.execPath, ['server.mjs'], {
    env: { ...process.env, FORGE_PORT: String(port), FORGE_DATA: dir, APPDATA: dir },
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  t.after(() => child.kill())
  await once(child.stdout, 'data')
  async function api(action, body = {}) {
    const r = await fetch(origin + '/' + action, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json', 'x-forge': '1' },
      body: JSON.stringify(body),
    })
    const data = await r.json()
    if (!r.ok) throw Error(data.error)
    return data
  }
  const folder = mkdtempSync(resolve('tests/tmp/project-folder-'))
  const p = await api('project', { path: folder })
  const sid = await api('new', { project: p.id, agent: 'Codex' })
  assert.ok((await api('state')).sessions.some((s) => s.id === sid))

  await api('project-delete', { project: p.id })
  const state = await api('state')
  assert.ok(!state.projects.some((x) => x.id === p.id))
  assert.ok(!state.sessions.some((s) => s.id === sid))
  assert.equal(existsSync(folder), true)

  await assert.rejects(api('project-delete', { project: p.id }), /Проект не найден/)
})
