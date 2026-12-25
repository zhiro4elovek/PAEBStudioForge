import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer as createHttpServer } from 'node:http'
import { createServer } from 'node:net'
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

test('Update check reads the manifest and reports a newer version', { timeout: 20000 }, async (t) => {
  const mock = createHttpServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(
      JSON.stringify({
        version: '9.9.9',
        url: 'https://example.com/Forge-9.9.9-update.zip',
        sha256: 'a'.repeat(64),
        notes: 'test release',
      }),
    )
  })
  await new Promise((r) => mock.listen(0, '127.0.0.1', r))
  t.after(() => mock.close())
  const probe = createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const port = probe.address().port
  probe.close()
  const origin = 'http://127.0.0.1:' + port
  mkdirSync('tests/tmp', { recursive: true })
  const dir = mkdtempSync(resolve('tests/tmp/update-'))
  const child = spawn(process.execPath, ['server.mjs'], {
    env: {
      ...process.env,
      FORGE_PORT: String(port),
      FORGE_DATA: dir,
      APPDATA: dir,
      FORGE_UPDATE_URL: 'http://127.0.0.1:' + mock.address().port + '/latest.json',
    },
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
  const local = JSON.parse(readFileSync('package.json', 'utf8')).version
  const state = await api('state')
  assert.equal(state.version, local)
  const info = await api('update-check')
  assert.equal(info.latest, '9.9.9')
  assert.equal(info.notes, 'test release')
  assert.equal(info.installer, false)
  const after = await api('state')
  assert.equal(after.update.latest, '9.9.9')
})
