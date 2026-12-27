import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { resolve, join } from 'node:path'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { candidates, createMedia } from '../media.mjs'

test('finds media paths in agent text', () => {
  const found = candidates(
    'Скриншот: `S:\\My Shots\\home page.png`, видео out/demo.mp4.\n' +
      '![итог](shots/result.webp) и **C:/tmp/voice.wav** а также file:///S:/x/y.jpg; code.js не нужен',
  )
  for (const p of [
    'S:\\My Shots\\home page.png',
    'out/demo.mp4',
    'shots/result.webp',
    'C:/tmp/voice.wav',
    'file:///S:/x/y.jpg',
  ])
    assert.ok(found.includes(p), p + ' in ' + JSON.stringify(found))
  assert.ok(!found.some((p) => p.endsWith('.js')))
})

test('registers files once per turn and serves ranges', async (t) => {
  const dir = resolve('tests/tmp', randomUUID())
  mkdirSync(join(dir, 'shots'), { recursive: true })
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  )
  writeFileSync(join(dir, 'shots', 'a.png'), png)
  writeFileSync(join(dir, 'clip.mp4'), Buffer.alloc(1000, 7))
  writeFileSync(join(dir, 'x.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>')
  const db = new DatabaseSync(':memory:')
  const media = createMedia(db, dir)
  const turn = media.turn()
  const list = turn.text(
    'Готово: shots/a.png, clip.mp4, x.svg и ещё раз `shots/a.png`, нет missing.png',
    dir,
  )
  assert.deepEqual(
    list.map((m) => [m.name, m.mime]),
    [
      ['a.png', 'image/png'],
      ['clip.mp4', 'video/mp4'],
      ['x.svg', 'image/svg+xml'],
    ],
  )
  // Тот же PNG из результата инструмента не повторяется.
  assert.equal(turn.item({ data: png.toString('base64'), mime: 'image/png' }), undefined)
  assert.equal(turn.item({ data: 'AAAA', mime: 'text/html' }), undefined)
  assert.ok(media.turn().item({ data: png.toString('base64'), mime: 'image/png' }))

  const server = createServer((req, res) => media.serve(req, res, req.url.slice(1)))
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => server.close())
  const base = 'http://127.0.0.1:' + server.address().port + '/'
  const video = list[1].id
  let r = await fetch(base + video, { headers: { Range: 'bytes=100-199' } })
  assert.equal(r.status, 206)
  assert.equal(r.headers.get('content-range'), 'bytes 100-199/1000')
  assert.equal((await r.arrayBuffer()).byteLength, 100)
  r = await fetch(base + video, { headers: { Range: 'bytes=-10' } })
  assert.equal(r.headers.get('content-range'), 'bytes 990-999/1000')
  await r.arrayBuffer()
  r = await fetch(base + video, { headers: { Range: 'bytes=5000-' } })
  assert.equal(r.status, 416)
  await r.arrayBuffer()
  r = await fetch(base + list[2].id)
  assert.match(r.headers.get('content-security-policy'), /^sandbox/)
  await r.arrayBuffer()
  r = await fetch(base + randomUUID())
  assert.equal(r.status, 404)
  await r.arrayBuffer()

  media.forget([video])
  r = await fetch(base + video)
  assert.equal(r.status, 404)
  await r.arrayBuffer()
})

test('serves HTML pages in a sandbox with files from the project only', async (t) => {
  const dir = resolve('tests/tmp', randomUUID())
  const root = join(dir, 'project')
  mkdirSync(join(root, 'my site'), { recursive: true })
  mkdirSync(join(root, '.git'))
  writeFileSync(
    join(root, 'my site', 'index.html'),
    '<!doctype html><head><title>Тест</title></head><script src="/app.js"></script><a href="//x.y/z">',
  )
  writeFileSync(join(root, 'my site', 'app.js'), 'ok')
  writeFileSync(join(root, 'style.css'), 'a{}')
  writeFileSync(join(root, '.env'), 'secret')
  writeFileSync(join(root, '.git', 'x.json'), '{}')
  writeFileSync(join(root, 'key.pem'), 'secret')
  writeFileSync(join(dir, 'outside.js'), 'secret')
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const media = createMedia(db, dir)
  const [page] = media.turn().text('Готово: `my site/index.html`', root)
  assert.equal(page.mime, 'text/html')

  const server = createServer((req, res) => {
    const [, id, , rest] = /^\/page\/([^/]+)(\/(.*))?$/.exec(req.url)
    media.page(req, res, id, rest)
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => server.close())
  const base = 'http://127.0.0.1:' + server.address().port + '/page/' + page.id
  let r = await fetch(base)
  assert.equal(r.url, base + '/my%20site/index.html')
  const csp = r.headers.get('content-security-policy')
  assert.match(csp, /^sandbox /)
  assert.doesNotMatch(csp, /same-origin/)
  const html = await r.text()
  assert.ok(html.includes('Тест') && html.includes('href="//x.y/z"'))
  assert.ok(html.includes(`src="/page/${page.id}/my%20site/app.js"`))
  for (const [path, status] of [
    ['my%20site/app.js', 200],
    ['style.css', 200],
    ['.env', 404],
    ['.git/x.json', 404],
    ['key.pem', 404],
    ['..%2foutside.js', 404],
    ['..%5coutside.js', 404],
    ['none.js', 404],
  ]) {
    r = await fetch(base + '/' + path)
    assert.equal(r.status, status, path)
    await r.arrayBuffer()
  }
  // Удаление чата не трогает исходную страницу.
  media.forget([page.id])
  assert.equal((await fetch(base)).status, 404)
  assert.ok(existsSync(join(root, 'my site', 'index.html')))
})
