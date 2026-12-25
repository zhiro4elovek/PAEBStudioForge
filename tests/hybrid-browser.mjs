// Run with node tests/hybrid-browser.mjs and playwright-core installed.
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {mkdirSync,mkdtempSync,writeFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {createServer} from 'node:net'
import {createRequire} from 'node:module'
const {chromium} = createRequire(import.meta.url)('playwright-core')
const probe = createServer().listen(0,'127.0.0.1')
await once(probe,'listening')
const {port} = probe.address()
probe.close()
const origin = 'http://127.0.0.1:' + port
mkdirSync('tests/tmp',{recursive:true})
const dir = mkdtempSync(resolve('tests/tmp/hybrid-'))
const bin = resolve(dir,'npm/node_modules/@openai/codex/bin')
mkdirSync(bin,{recursive:true})
writeFileSync(resolve(bin,'codex.js'),String.raw`
const send = e => console.log(JSON.stringify(e))
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const {id,params} = JSON.parse(line)
  if (id === 1) send({id})
  if (id === 2) send({id,result:{thread:{id:'mock'}}})
  if (id !== 3) return
  const model = params.model
  const text = params.input[0].text
  const delta = model !== 'lead' ? 'result-' + model :
    text.includes('Этап 1.') ? 'FORGE_TASKS\nB: beta-task' :
    text.includes('result-beta') ? 'FORGE_TASKS\nA: alpha-task' : 'finished'
  setTimeout(()=>{
    send({method:'item/agentMessage/delta',params:{delta}})
    send({method:'turn/completed',params:{turn:{status:'completed'}}})
  },model === 'alpha' ? 2000 : 50)
})
`)
const child = spawn(process.execPath,['server.mjs'],{
  env:{...process.env,APPDATA:dir,FORGE_PORT:String(port),FORGE_DATA:dir},
  stdio:['ignore','pipe','inherit'],
})
async function api(action,body={}) {
  const r = await fetch(origin+'/'+action,{method:'POST',headers:{
    origin,'content-type':'application/json','x-forge':'1',
  },body:JSON.stringify(body)})
  assert.ok(r.ok,action)
  return r.json()
}
let browser
try {
  await once(child.stdout,'data')
  const project = (await api('state')).projects[0].id
  const id = await api('new',{project,agent:'Codex'})
  await api('settings',{id,model:'lead',effort:'high'})
  browser = await chromium.launch({channel:'msedge'})
  const page = await browser.newPage()
  const errors = []
  page.on('pageerror',e=>errors.push(e.message))
  page.setDefaultTimeout(7000)
  await page.addInitScript(({id,project})=>Object.assign(localStorage,{sid:id,project}),{id,project})
  await page.goto(origin)
  await page.waitForSelector('#dispatchToggle')
  const team = ['alpha','beta','unused'].map(model=>({agent:'Codex',model}))
  await api('send',{id,text:'browser check',team})
  const cards = page.locator('details.worker')
  const beta = cards.nth(0), alpha = cards.nth(1)
  await alpha.waitFor()
  await beta.locator('summary').click()
  await alpha.locator('summary').click()
  await beta.locator('summary').click()
  await page.getByText('finished',{exact:true}).first().waitFor()
  assert.equal(await cards.count(),2)
  assert.equal(await beta.getAttribute('open'),null)
  assert.notEqual(await alpha.getAttribute('open'),null)
  assert.match(await alpha.innerText(),/result-alpha/)
  assert.doesNotMatch(await alpha.innerText(),/beta/)
  await beta.locator('summary').click()
  assert.match(await beta.innerText(),/result-beta/)
  assert.doesNotMatch(await beta.innerText(),/alpha/)
  assert.deepEqual(errors,[])
  console.log('Edge: independent cards, live refresh, isolated results OK')
} finally {
  await browser?.close()
  child.kill()
}
