import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile, mkdir, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { readDocument } from '../document.mjs'
import { fileLink } from '../web/file-link.js'

test('local links exclude web URLs, network shares and unsupported schemes', () => {
  for (const href of ['https://example.com/a.md', '//server/a.txt', 'javascript:a.md', 'x.exe', '%zz.txt'])
    assert.equal(fileLink(href), undefined)
  assert.equal(fileLink('S:/project/a.md#L3').type, 'markdown')
  assert.equal(fileLink('site/index.html').type, 'page')
  assert.equal(fileLink('./pitch/T4-board.jpg').type, 'image/jpeg')
})

test('preview resolves project paths, checks real targets and rejects binary files', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'forge-doc-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const root = join(dir, 'project')
  await mkdir(root)
  const path = join(root, 'Тест 1.md')
  const body = '# Сценарий'
  await writeFile(path, body)
  for (const href of ['./Тест%201.md', path, pathToFileURL(path).href])
    assert.deepEqual(await readDocument(root, href), { body })
  await writeFile(join(root, 'binary.txt'), 'a\0b')
  await assert.rejects(readDocument(root, 'binary.txt'), /двоичные/)
  await writeFile(join(dir, 'outside.txt'), 'hidden')
  await symlink(dir, join(root, 'link'), 'junction')
  for (const href of ['../outside.txt', 'link/outside.txt'])
    await assert.rejects(readDocument(root, href), /вне папки/)
})
