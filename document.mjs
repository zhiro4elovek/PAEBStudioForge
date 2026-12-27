import { open, realpath } from 'node:fs/promises'
import { isAbsolute, relative, resolve } from 'node:path'
import { fileLink } from './web/file-link.js'

export function inside(root, path) {
  const rel = relative(root, path)
  return rel && !isAbsolute(rel) && !/^\.\.(?:[\\/]|$)/.test(rel)
}

// Настоящий путь к странице HTML по ссылке из ответа агента.
export async function pagePath(root, href) {
  const link = fileLink(href)
  if (!root || link?.type !== 'page') throw Error('Ссылка на файл недоступна')
  let target, base
  try {
    base = await realpath(root)
    target = await realpath(resolve(root, link.path))
  } catch {
    throw Error('Файл не найден или недоступен')
  }
  if (!inside(base, target)) throw Error('Файл вне папки проекта')
  return { path: target, root: base }
}

export async function readDocument(root, href) {
  const link = fileLink(href)
  if (!root || !link) throw Error('Ссылка на файл недоступна')
  const path = resolve(root, link.path)
  const denied = 'Файл вне папки проекта'
  if (!inside(root, path)) throw Error(denied)
  try {
    const target = await realpath(path)
    if (!inside(await realpath(root), target)) throw Error(denied)
    const image = link.type.startsWith('image/')
    const limit = (image ? 16 : 2) * 1024 ** 2
    const file = await open(target, 'r')
    try {
      const stat = await file.stat()
      if (!stat.isFile()) throw Error('Это не обычный файл')
      if (stat.size > limit) throw Error('Файл слишком большой для просмотра')
      const data = await file.readFile()
      if (image) return { src: 'data:' + link.type + ';base64,' + data.toString('base64') }
      const encoding = data[0] === 255 && data[1] === 254 ? 'utf-16le'
        : data[0] === 254 && data[1] === 255 ? 'utf-16be' : 'utf-8'
      const body = new TextDecoder(encoding, { fatal: true }).decode(data)
      if (body.includes('\0')) throw Error('Файл содержит двоичные данные')
      return { body }
    } finally {
      await file.close()
    }
  } catch (e) {
    if (e.code === 'ERR_ENCODING_INVALID_ENCODED_DATA') throw Error('Не удалось прочитать кодировку текста')
    if (e.code) throw Error('Файл не найден или недоступен')
    throw e
  }
}
