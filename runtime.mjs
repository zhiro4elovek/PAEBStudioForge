import { fileURLToPath } from 'node:url'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
const root = fileURLToPath(new URL('.', import.meta.url))
if (existsSync(join(root, 'node/node.exe'))) {
  const tools = join(root, 'tools/node_modules')
  process.env.FORGE_CLAUDE = join(tools, '@anthropic-ai/claude-code-win32-x64/claude.exe')
  process.env.FORGE_CODEX = join(tools, '@openai/codex/bin/codex.js')
  process.env.FORGE_PI = join(tools, '@earendil-works/pi-coding-agent/dist/bundle/cli.js')
  process.env.CLAUDE_CODE_GIT_BASH_PATH = join(root, 'git/usr/bin/bash.exe')
  const prefix = [join(root,'node'), join(root,'git/cmd')].join(';')
  if (!process.env.PATH.startsWith(prefix + ';')) process.env.PATH = prefix + ';' + process.env.PATH
}
