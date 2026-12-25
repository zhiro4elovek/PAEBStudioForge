import { fileURLToPath } from 'node:url'
import { existsSync } from 'node:fs'
import { join, delimiter } from 'node:path'
const root = fileURLToPath(new URL('.', import.meta.url))
const win = process.platform === 'win32'
const mac = process.platform === 'darwin'
const platformKey = win ? 'win32' : mac ? 'darwin' : 'linux'
const tools = join(root, 'tools/node_modules')

if (win && existsSync(join(root, 'node/node.exe'))) {
  process.env.FORGE_CLAUDE = join(tools, '@anthropic-ai/claude-code-win32-x64/claude.exe')
  process.env.FORGE_CODEX = join(tools, '@openai/codex/bin/codex.js')
  process.env.FORGE_PI = join(tools, '@earendil-works/pi-coding-agent/dist/bundle/cli.js')
  process.env.CLAUDE_CODE_GIT_BASH_PATH = join(root, 'git/usr/bin/bash.exe')
  const prefix = [join(root, 'node'), join(root, 'git/cmd')].join(';')
  if (!process.env.PATH.startsWith(prefix + ';')) process.env.PATH = prefix + ';' + process.env.PATH
} else if (!win) {
  const nodeBin = join(root, 'node/bin')
  if (existsSync(join(nodeBin, 'node'))) {
    const claude = join(
      tools,
      '@anthropic-ai',
      `claude-code-${platformKey}-${process.arch}`,
      'claude',
    )
    const codex = join(tools, '@openai/codex/bin/codex.js')
    const pi = join(tools, '@earendil-works/pi-coding-agent/dist/bundle/cli.js')
    if (!process.env.FORGE_CLAUDE && existsSync(claude)) process.env.FORGE_CLAUDE = claude
    if (!process.env.FORGE_CODEX && existsSync(codex)) process.env.FORGE_CODEX = codex
    if (!process.env.FORGE_PI && existsSync(pi)) process.env.FORGE_PI = pi
  }
  // ffmpeg лежит в tools рядом с node_modules. Node и bin нужны дочерним процессам.
  const parts = [join(root, 'node/bin'), join(root, 'tools'), join(root, 'bin')]
    .filter((p) => existsSync(p))
  if (parts.length) {
    const prefix = parts.join(delimiter)
    if (!String(process.env.PATH || '').startsWith(prefix + delimiter))
      process.env.PATH = prefix + delimiter + (process.env.PATH || '')
  }
}
