const text = /\.(txt|log|csv|tsv|srt|vtt|jsonl?|ya?ml|toml|ini|xml|css|[cm]?[jt]sx?|py|rs|go|java|c|cpp|h|cs|sql|sh|ps1|bat|diff|patch|tex|rst)$/i
const images = { jpg: 'jpeg', jpeg: 'jpeg', png: 'png', webp: 'webp', gif: 'gif' }

export function fileLink(href) {
  if (!href || typeof href !== 'string') return
  let path
  try {
    path = decodeURIComponent(href.split(/[?#]/)[0]).replaceAll('\\', '/')
  } catch {
    return
  }
  path = path.replace(/^file:\/\/\/(?=[a-z]:\/)/i, '').replace(/^\/(?=[a-z]:\/)/i, '')
  if (path.startsWith('//') || /[:\x00-\x1f]/.test(path.replace(/^[a-z]:\//i, ''))) return
  const name = path.split('/').pop()
  const ext = name.split('.').pop().toLowerCase()
  if (/\.(md|markdown|mdown)$/i.test(name)) return { path, name, type: 'markdown' }
  if (/\.html?$/i.test(name)) return { path, name, type: 'page' }
  if (text.test(name)) return { path, name, type: 'text' }
  if (name.includes('.') && Object.hasOwn(images, ext))
    return { path, name, type: 'image/' + images[ext] }
}
