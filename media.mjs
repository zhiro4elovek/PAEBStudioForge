// Медиа, которое агент показывает в чате: картинки, видео, звук и страницы HTML.
// Файлы до 64 МБ копируются в папку данных, чтобы история не менялась
// при перезаписи исходника. Большие файлы и страницы открываются с исходного места.
import { randomUUID as uuid, createHash } from 'node:crypto'
import { join, resolve, basename, dirname, relative } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { revealCommand } from './paths.mjs'
import { inside } from './document.mjs'
import { execFile } from 'node:child_process'
import {
  mkdirSync,
  statSync,
  realpathSync,
  readFileSync,
  writeFileSync,
  createReadStream,
  rmSync,
} from 'node:fs'

const types = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  mov: 'video/mp4',
  webm: 'video/webm',
  ogv: 'video/ogg',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/ogg',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  flac: 'audio/flac',
}
const extensions = Object.fromEntries(
  Object.entries(types).map(([e, m]) => [m, e]).reverse(),
)
const HTML = 'text/html'
// Файлы, которые страница может загрузить из своего проекта.
const assets = {
  ...types,
  html: HTML,
  htm: HTML,
  css: 'text/css',
  js: 'text/javascript',
  mjs: 'text/javascript',
  json: 'application/json',
  map: 'application/json',
  webmanifest: 'application/manifest+json',
  wasm: 'application/wasm',
  txt: 'text/plain',
  md: 'text/plain',
  csv: 'text/csv',
  xml: 'application/xml',
  vtt: 'text/vtt',
  ico: 'image/x-icon',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
  glb: 'model/gltf-binary',
  gltf: 'model/gltf+json',
  bin: 'application/octet-stream',
  hdr: 'application/octet-stream',
}
// Страница работает в песочнице с отдельным origin и не получает доступ к Forge.
const SANDBOX =
  "sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-pointer-lock; frame-ancestors 'self'"
// В песочнице localStorage бросает исключение. Замена хранит данные до закрытия страницы.
const STORAGE =
  '<script>for(const k of["localStorage","sessionStorage"])try{window[k]}catch{const m=new Map;' +
  'Object.defineProperty(window,k,{value:{getItem:k=>m.get(k+"")??null,setItem(k,v){m.set(k+"",v+"")},' +
  'removeItem(k){m.delete(k+"")},clear(){m.clear()},key:i=>[...m.keys()][i]??null,get length(){return m.size}}})}</script>'
const extension = (path) => path.split('.').pop().toLowerCase()
const ext = [...Object.keys(types), 'html', 'htm'].join('|')
const quoted = new RegExp(
  '[`"\'(<\\[]([^`"\'()<>\\[\\]\\n]+?\\.(?:' + ext + '))[`"\')>\\]]',
  'gi',
)
const tail = new RegExp('\\.(' + ext + ')$', 'i')
const COPY_LIMIT = 64 * 1024 * 1024
const TURN_LIMIT = 24

// Пути к медиафайлам в тексте: в кавычках, `коде`, ссылках markdown и без обрамления.
export function candidates(text) {
  const out = new Set()
  for (const m of text.matchAll(quoted)) out.add(m[1].trim())
  for (const token of text.split(/[\s`"'()<>[\]{}|*?,;]+/)) {
    const t = token.replace(/^[_~]+|[.:!_~]+$/g, '')
    if (tail.test(t)) out.add(t)
  }
  return [...out]
}

function locate(raw, cwd) {
  let p = raw
  if (/^https?:/i.test(p)) return
  if (/^file:/i.test(p))
    try {
      p = fileURLToPath(p)
    } catch {
      return
    }
  if (/^~[\\/]/.test(p)) p = join(homedir(), p.slice(2))
  p = resolve(cwd, p)
  const st = statSync(p, { throwIfNoEntry: false })
  if (st?.isFile() && st.size > 0) return { path: p, st }
}

export function createMedia(db, dir) {
  const folder = join(dir, 'media')
  mkdirSync(folder, { recursive: true })
  db.exec(
    'CREATE TABLE IF NOT EXISTS media(id TEXT PRIMARY KEY,path TEXT,source TEXT,name TEXT,mime TEXT)',
  )
  // Страницы, открытые по ссылке из ответа, живут до перезапуска сервера.
  const linked = new Map()
  const insert = db.prepare('INSERT INTO media VALUES(?,?,?,?,?)')
  const select = db.prepare('SELECT * FROM media WHERE id=?')
  const get = { get: (id) => linked.get(id) || select.get(id) }
  const remove = db.prepare('DELETE FROM media WHERE id=?')
  const owned = (path) => resolve(path).startsWith(folder + '\\') || resolve(path).startsWith(folder + '/')

  function save(buf, mime, name, source = '') {
    const id = uuid()
    const path = join(folder, id + '.' + extensions[mime])
    writeFileSync(path, buf)
    insert.run(id, path, source, name, mime)
    return { id, name, mime }
  }

  // Страница видит папку проекта, а вне проекта — только свою папку.
  // Для страниц эта папка хранится в поле source.
  function rootOf(path, cwd) {
    return inside(resolve(cwd), path) ? resolve(cwd) : dirname(path)
  }

  function link(path, cwd) {
    for (const m of linked.values()) if (m.path === path) return m
    const m = { id: uuid(), path, source: rootOf(path, cwd), name: basename(path), mime: HTML }
    linked.set(m.id, m)
    return m
  }

  // Одна запись на ход: повторное упоминание того же файла не дублирует карточку.
  function turn() {
    const seen = new Set()
    let count = 0
    const fresh = (key) => {
      if (seen.has(key) || count >= TURN_LIMIT) return false
      seen.add(key)
      count++
      return true
    }
    function file(raw, cwd) {
      const found = locate(raw, cwd)
      if (!found) return
      const mime = assets[extension(found.path)]
      const name = basename(found.path)
      if (mime === HTML) {
        if (!fresh(found.path.toLowerCase())) return
        const id = uuid()
        insert.run(id, found.path, rootOf(found.path, cwd), name, mime)
        return { id, name, mime }
      }
      if (found.st.size > COPY_LIMIT) {
        if (!fresh(found.path.toLowerCase() + found.st.mtimeMs)) return
        const id = uuid()
        insert.run(id, found.path, found.path, name, mime)
        return { id, name, mime }
      }
      const buf = readFileSync(found.path)
      if (!fresh(createHash('sha1').update(buf).digest('hex'))) return
      return save(buf, mime, name, found.path)
    }
    return {
      text(text, cwd) {
        return candidates(text)
          .map((p) => file(p, cwd))
          .filter(Boolean)
      },
      item(m, cwd) {
        if (m.path) return file(m.path, cwd)
        const mime = String(m.mime || '').toLowerCase()
        if (!extensions[mime] || typeof m.data !== 'string') return
        const buf = Buffer.from(m.data, 'base64')
        if (!buf.length || !fresh(createHash('sha1').update(buf).digest('hex')))
          return
        return save(buf, mime, m.name || mime.split('/')[0] + '.' + extensions[mime])
      },
    }
  }

  function serve(req, res, id) {
    const m = get.get(id)
    const st = m && statSync(m.path, { throwIfNoEntry: false })
    if (!st?.isFile()) {
      res.writeHead(404)
      return res.end()
    }
    if (m.mime === HTML) res.setHeader('X-Content-Type-Options', 'nosniff')
    // Открытый напрямую файл (например SVG) не получает доступ к Forge.
    res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; media-src 'self'")
    res.setHeader('Content-Type', m.mime)
    res.setHeader('Accept-Ranges', 'bytes')
    res.setHeader(
      'Cache-Control',
      owned(m.path) ? 'private, max-age=31536000, immutable' : 'no-cache',
    )
    stream(req, res, m.path, st)
  }

  function stream(req, res, path, st) {
    let start = 0,
      end = st.size - 1
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '')
    if (range && (range[1] || range[2])) {
      if (range[1]) {
        start = +range[1]
        if (range[2]) end = Math.min(+range[2], end)
      } else start = Math.max(0, st.size - +range[2])
      if (start > end) {
        res.writeHead(416, { 'Content-Range': 'bytes */' + st.size })
        return res.end()
      }
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${st.size}`,
        'Content-Length': end - start + 1,
      })
    } else res.writeHead(200, { 'Content-Length': st.size })
    if (req.method === 'HEAD') return res.end()
    createReadStream(path, { start, end })
      .on('error', () => res.destroy())
      .pipe(res)
  }

  // Страница и её файлы: /page/<id>/<путь от корня>. Без пути — переход к самой странице.
  function page(req, res, id, rest) {
    const missing = () => {
      res.writeHead(404)
      res.end()
    }
    const m = get.get(id)
    if (m?.mime !== HTML) return missing()
    const url = (path) =>
      '/page/' + id + '/' + path.split(/[\\/]/).filter(Boolean).map(encodeURIComponent).join('/')
    if (!rest) {
      res.writeHead(302, { Location: url(relative(m.source, m.path)) })
      return res.end()
    }
    let path, st, root, home
    try {
      let rel = decodeURIComponent(rest)
      if (/[:\0]/.test(rel)) return missing()
      if (rel.endsWith('/')) rel += 'index.html'
      root = realpathSync.native(m.source)
      home = dirname(realpathSync.native(m.path))
      path = realpathSync.native(join(root, rel))
      st = statSync(path)
    } catch {
      return missing()
    }
    // Скрытые файлы (.env, .git) и неизвестные типы страница не получает.
    const near = relative(inside(home, path) ? home : root, path)
    const type = Object.hasOwn(assets, extension(path)) && assets[extension(path)]
    if (!inside(root, path) || !st.isFile() || !type || /(^|[\\/])\./.test(near)) return missing()
    res.setHeader('Content-Security-Policy', SANDBOX)
    // У песочницы origin равен null, поэтому её файлы нужно явно разрешить.
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin')
    res.setHeader('Access-Control-Allow-Origin', '*')
    res.setHeader('Cache-Control', 'no-store')
    if (type !== HTML) {
      res.setHeader('Content-Type', type)
      res.setHeader('Accept-Ranges', 'bytes')
      return stream(req, res, path, st)
    }
    // latin1 сохраняет байты файла при любой кодировке.
    let html = readFileSync(path, 'latin1')
    if (!/^(\xff\xfe|\xfe\xff)/.test(html)) {
      // Пути от корня сайта ведут в папку страницы, как в готовой сборке.
      const base = url(relative(root, home)).replace(/\/$/, '') + '/'
      html = html.replace(/(<[^<>]*?\s(?:src|href|poster)\s*=\s*["']?)\/(?![/\\])/gi, (_, a) => a + base)
      const head = /<head[^>]*>/i.exec(html) || /<!doctype[^>]*>/i.exec(html)
      const at = head ? head.index + head[0].length : 0
      const charset = /<meta[^>]+charset/i.test(html.slice(0, 4096))
      html = html.slice(0, at) + (charset ? '' : '<meta charset="utf-8">') + STORAGE + html.slice(at)
    }
    const buf = Buffer.from(html, 'latin1')
    res.writeHead(200, { 'Content-Type': HTML, 'Content-Length': buf.length })
    res.end(req.method === 'HEAD' ? undefined : buf)
  }

  // Показать исходный файл в проводнике или открыть приложением по умолчанию.
  function reveal(id, open) {
    const m = get.get(id)
    if (!m) throw Error('Файл не найден')
    const path = [m.source, m.path].find(
      (p) => p && statSync(p, { throwIfNoEntry: false })?.isFile(),
    )
    if (!path) throw Error('Файл удалён')
    const cmd = revealCommand(path, open)
    execFile(
      cmd.program,
      cmd.args,
      { windowsHide: true, windowsVerbatimArguments: !!cmd.verbatim },
      () => {},
    )
    return true
  }

  function forget(ids) {
    for (const id of ids) {
      const m = get.get(id)
      if (!m) continue
      if (owned(m.path)) rmSync(m.path, { force: true })
      remove.run(id)
    }
  }

  return { turn, link, serve, page, reveal, forget }
}
