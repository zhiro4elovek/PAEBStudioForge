// Пути и программы, которые зависят от платформы: Windows, Linux, macOS.
import { join, resolve, dirname, delimiter } from 'node:path'
import { homedir } from 'node:os'
import { existsSync, statSync, accessSync, constants } from 'node:fs'
import { fileURLToPath } from 'node:url'

export const isWindows = process.platform === 'win32'
export const isMac = process.platform === 'darwin'
export const appRoot = dirname(fileURLToPath(import.meta.url))

// Папка данных Forge. Переменная FORGE_DATA важнее выбора платформы.
export function dataDir() {
  if (process.env.FORGE_DATA) return resolve(process.env.FORGE_DATA)
  if (isWindows)
    return join(
      process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'),
      'Forge',
    )
  if (isMac) return join(homedir(), 'Library', 'Application Support', 'Forge')
  return join(
    process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'),
    'Forge',
  )
}

export function isFile(path) {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

function isExecutable(path) {
  try {
    if (!statSync(path).isFile()) return false
    if (!isWindows) accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

// Ищет программу в PATH и в дополнительных путях. Возвращает пустую строку, если её нет.
export function findExecutable(name, extra = []) {
  for (const path of extra) if (isExecutable(path)) return path
  const dirs = String(process.env.PATH || '')
    .split(delimiter)
    .filter(Boolean)
  const exts = isWindows
    ? String(process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM')
        .split(';')
        .concat([''])
        .filter(Boolean)
    : ['']
  for (const dir of dirs)
    for (const ext of exts) {
      const path = join(dir, name + ext)
      if (isExecutable(path)) return path
    }
  return ''
}

const tools = join(appRoot, 'tools', 'node_modules')
const platformKey = process.platform === 'linux' ? 'linux' : isMac ? 'darwin' : 'win32'
const claudeBundle = join(
  tools,
  '@anthropic-ai',
  `claude-code-${platformKey}-${process.arch}`,
  isWindows ? 'claude.exe' : 'claude',
)

// Путь к Claude Code. В установленной сборке лежит в tools, иначе берётся из PATH.
export function claudePath() {
  if (process.env.FORGE_CLAUDE) return process.env.FORGE_CLAUDE
  if (isWindows) return join(homedir(), '.local/bin/claude.exe')
  return (
    findExecutable('claude', [
      claudeBundle,
      join(homedir(), '.local/bin/claude'),
      join(homedir(), '.npm-global/bin/claude'),
    ]) || 'claude'
  )
}

// Команда запуска Codex: JS-файл запускается через Node, готовый бинарник напрямую.
export function codexCommand() {
  const fromEnv = process.env.FORGE_CODEX
  const use = (path) =>
    /\.(?:c?js|mjs)$/i.test(path)
      ? { program: process.execPath, args: [path] }
      : { program: path, args: [] }
  if (fromEnv) return use(fromEnv)
  if (isWindows) {
    const path = join(
      process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'),
      'npm/node_modules/@openai/codex/bin/codex.js',
    )
    return { program: process.execPath, args: [path] }
  }
  const bundled = join(tools, '@openai/codex/bin/codex.js')
  const candidates = [
    bundled,
    '/usr/local/lib/node_modules/@openai/codex/bin/codex.js',
    '/usr/lib/node_modules/@openai/codex/bin/codex.js',
    join(homedir(), '.npm-global/lib/node_modules/@openai/codex/bin/codex.js'),
    join(homedir(), '.local/lib/node_modules/@openai/codex/bin/codex.js'),
  ]
  for (const path of candidates)
    if (existsSync(path)) return { program: process.execPath, args: [path] }
  const bin = findExecutable('codex')
  return { program: bin || 'codex', args: [] }
}

export function piPath() {
  if (process.env.FORGE_PI) return process.env.FORGE_PI
  const bundled = join(
    tools,
    '@earendil-works/pi-coding-agent/dist/bundle/cli.js',
  )
  if (!isWindows && existsSync(bundled)) return bundled
  return join(homedir(), '.pi/agent/bin/pi-launcher.js')
}

export function piNode() {
  if (!isWindows) return ''
  return join(
    process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'),
    'pi-node/current/node.exe',
  )
}

// Показать файл в проводнике или открыть приложением по умолчанию.
export function revealCommand(path, open) {
  if (isWindows)
    return {
      program: 'explorer.exe',
      args: [open ? `"${path}"` : `/select,"${path}"`],
      verbatim: true,
    }
  if (isMac)
    return { program: 'open', args: open ? [path] : ['-R', path] }
  return {
    program: 'xdg-open',
    args: [open ? path : dirname(path)],
  }
}

// Автозапуск Forge при входе в систему.
export function autostartFile() {
  if (isWindows)
    return join(
      process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'),
      'Microsoft/Windows/Start Menu/Programs/Startup/Forge Telegram.vbs',
    )
  return join(
    process.env.XDG_CONFIG_HOME || join(homedir(), '.config'),
    'autostart',
    'forge-telegram.desktop',
  )
}
