import './runtime.mjs'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { homedir } from 'node:os'
const FORGE_CODEX = process.env.FORGE_CODEX || join(process.env.APPDATA,'npm/node_modules/@openai/codex/bin/codex.js')
const FORGE_CLAUDE = process.env.FORGE_CLAUDE || join(homedir(),'.local/bin/claude.exe')
const FORGE_PI = process.env.FORGE_PI || join(homedir(),'.pi/agent/bin/pi-launcher.js')
const piNode = join(process.env.LOCALAPPDATA,'pi-node/current/node.exe')
console.log('Войдите в нужные сервисы. Если браузер не открылся, перейдите по ссылке из окна входа.')
console.log('Для повторного входа откройте login.bat или выберите «Войти в аккаунты» в меню Forge.')
const services = process.argv.includes('--pi-chatgpt') ? [
  ['Pi (ChatGPT)',!process.env.FORGE_PI && existsSync(piNode) ? piNode : process.execPath,FORGE_PI,'auth','login','openai-codex']
] : [
  ['ChatGPT (Codex)',process.execPath,FORGE_CODEX,'login'],
  ['Claude Code',FORGE_CLAUDE,'auth','login']
]
for (const [name,exe,...args] of services) {
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  const answer = await rl.question(name + ' — Enter для входа, N для пропуска > ')
  rl.close()
  process.stdin.pause()
  if (answer.trim()) continue
  const result = spawnSync(exe,args,{stdio:'inherit'})
  if (result.status !== 0) console.warn('Вход не завершён. Повторите через Forge Login.',result.error?.message || '')
  else if (args[0] === FORGE_PI) {
    const list = spawnSync(exe,[FORGE_PI,'--list-models'],{
      encoding:'utf8', timeout:30000, env:{...process.env,NO_COLOR:'1'}
    })
    const ids = (list.stdout || '').split(/\r?\n/).flatMap(line => {
      const match = /^\s*openai-codex\s+([\w.-]+)\s/.exec(line)
      return match ? [match[1]] : []
    })
    if (!ids.length) console.warn('Pi не вернул модели ChatGPT. Повторите вход через Forge Login.')
    else {
      const dir = process.env.FORGE_DATA || join(process.env.LOCALAPPDATA,'Forge')
      mkdirSync(dir,{recursive:true})
      writeFileSync(join(dir,'pi-chatgpt.json'), JSON.stringify(ids))
      console.log('Моделей Pi добавлено:', ids.length)
    }
  }
}
