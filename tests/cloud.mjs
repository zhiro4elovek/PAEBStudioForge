import { run } from '../agents.mjs'
import { resolve } from 'node:path'
import { mkdirSync } from 'node:fs'
const cwd = resolve('tests/tmp')
mkdirSync(cwd, { recursive: true })
await Promise.all(
  ['Codex', 'Claude'].map(async (agent) => {
    const s = { id: crypto.randomUUID(), agent }
    for (const input of [
      'Remember the word apricot. Reply only OK. Do not use tools.',
      'What word did I ask you to remember? Reply only the word. Do not use tools.',
    ]) {
      const err = await new Promise((finish) => {
        const stop = run({
          s,
          cwd,
          dir: cwd,
          input,
          emit: (...a) => console.log(agent, ...a),
          remember: (id) => (s.native = id),
          finish,
        })
        setTimeout(stop, 60000).unref()
      })
      console.log(agent, err || 'done')
      if (err) {
        process.exitCode = 1
        break
      }
    }
  }),
)
