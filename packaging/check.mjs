import {execFileSync} from 'node:child_process'
import {existsSync} from 'node:fs'
import './runtime.mjs'
import 'sherpa-onnx-node'
import 'node:sqlite'
for (const [file,...args] of [
  ['git/cmd/git.exe','--version'], ['node/ffmpeg.exe','-version'],
  ['git/usr/bin/bash.exe','--noprofile','--norc','-c','echo "Git Bash $BASH_VERSION" && test -r /dev/null'],
  [process.env.FORGE_CLAUDE,'--version'],
  [process.execPath, process.env.FORGE_CODEX,'--version'],
  [process.execPath, process.env.FORGE_PI,'--version']
]) console.log(execFileSync(file,args,{encoding:'utf8'}).split('\n')[0])
if (!existsSync('git/usr/bin/bash.exe')) throw Error('Missing bash')
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'
const probe = createServer().listen(0,'127.0.0.1')
await once(probe,'listening')
const port = probe.address().port
probe.close()
await once(probe,'close')
const origin = 'http://127.0.0.1:' + port
const dir = mkdtempSync(join(tmpdir(),'forge-smoke-'))
writeFileSync(join(dir,'pi-chatgpt.json'),'["test-model"]')
const child = spawn(process.execPath,['server.mjs'],{
  env:{...process.env,FORGE_PORT:String(port),FORGE_DATA:dir,USERPROFILE:dir},
  stdio:['ignore','pipe','inherit']
})
const done = once(child,'exit')
try {
  await once(child.stdout,'data',{signal:AbortSignal.timeout(15000)})
  assert.match(await (await fetch(origin)).text(),/<title>Forge<\/title>/)
  const state = await (await fetch(origin+'/state',{
    method:'POST',headers:{origin,'content-type':'application/json','x-forge':'1'},body:'{}'
  })).json()
  assert.equal(state.projects.length,1)
  assert.equal(state.projects[0].path,join(dir,'Workspace'))
  assert.ok(state.models.some(m=>m.provider==='openai-codex' && m.model==='test-model'))
  console.log('Forge clean startup OK')
} finally {
  child.kill()
  await done
  rmSync(dir,{recursive:true,force:true})
}
