import './runtime.mjs'
import { spawn, execFile } from 'node:child_process'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'
import { join } from 'node:path'
import { homedir } from 'node:os'

function remaining(used, reset) {
  if (!Number.isFinite(used) || used < 0) return null
  return { left: Math.max(0, 100 - used), reset }
}

export function codexWindows(snapshot) {
  const result = {}
  for (const w of [snapshot?.primary, snapshot?.secondary]) {
    const key = { 300: '5h', 10080: '1w' }[w?.windowDurationMins]
    if (key) result[key] = remaining(w.usedPercent, w.resetsAt * 1000 || null)
  }
  return result
}

export function claudeWindows(text) {
  const result = {}
  for (const line of text.split(/\r?\n/)) {
    const match = line
      .trim()
      .match(
        /^Current (session|week(?: \(all models\))?):\s*(\d+(?:\.\d+)?)% used(.*)$/i,
      )
    if (!match) continue
    const reset = match[3].match(/resets\s+(.+)$/i)?.[1]
    result[match[1].toLowerCase() === 'session' ? '5h' : '1w'] = remaining(
      Number(match[2]),
      reset,
    )
  }
  return result
}

async function claude() {
  const { stdout } = await promisify(execFile)(
    process.env.FORGE_CLAUDE || join(homedir(), '.local/bin/claude.exe'),
    ['-p', '/usage', '--no-session-persistence', '--output-format', 'json'],
    { windowsHide: true, timeout: 20000 },
  )
  return claudeWindows(JSON.parse(stdout).result)
}

function codex() {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        process.env.FORGE_CODEX || join(
          process.env.APPDATA,
          'npm/node_modules/@openai/codex/bin/codex.js',
        ),
        'app-server',
      ],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] },
    )
    const send = (obj) => child.stdin.write(JSON.stringify(obj) + '\n')
    const timer = setTimeout(() => {
      reject(Error('Codex timeout'))
      child.stdin.end()
      child.kill()
    }, 15000)
    child.on('close', () => {
      clearTimeout(timer)
      reject(Error('Codex closed'))
    })
    child.on('error', reject)
    child.stdin.on('error', reject)
    createInterface({ input: child.stdout }).on('line', (line) => {
      try {
        const e = JSON.parse(line)
        if (e.error) throw Error('Codex unavailable')
        if (e.id === 1) {
          send({ method: 'initialized' })
          send({ id: 2, method: 'account/rateLimits/read', params: {} })
        }
        if (e.id === 2) {
          resolve(
            codexWindows(
              e.result.rateLimitsByLimitId?.codex ?? e.result.rateLimits,
            ),
          )
          child.stdin.end()
        }
      } catch (err) {
        child.stdin.end()
        reject(err)
      }
    })
    send({
      id: 1,
      method: 'initialize',
      params: { clientInfo: { name: 'forge_local', version: '0.1.0' } },
    })
  })
}

const cache = new Map()
export function limits(agent, force) {
  const read = agent === 'Codex' ? codex : agent === 'Claude' ? claude : null
  if (!read) throw Error('Неизвестный агент')
  const old = cache.get(agent)
  if (old && Date.now() - old.time < (force ? 30000 : 180000))
    return old.promise
  const promise = read()
    .then((values) => ({ ...values, time: Date.now() }))
    .catch(() => ({}))
  cache.set(agent, { time: Date.now(), promise })
  return promise
}
