import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerRoutes } from '../lib/routes.js'
import { putCard, putPreset, deleteCard } from '../lib/store.js'

function stateReader(register) {
  let handler
  register({
    webServer: { register(route) { if (route.path === '/dsh-bard/api/state') handler = route.handler } },
    effect() {}, get() {},
  }, { getErrors: () => [] })
  return async () => {
    let body, status
    await handler({ headers: { host: 'localhost' } }, {
      writeHead(code) { status = code },
      end(data) { body = data },
    })
    assert.equal(status, 200, body)
    return body
  }
}

test('settings snapshot resolves shared cards and reflects edits and deletion', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'bard-settings-'))
  process.env.DSH_HOME = dir
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const read = stateReader(registerRoutes)
  const card = { id: 'shared', name: '吟游', alternateGreetings: [], description: '文'.repeat(65536) }
  putCard(card)
  for (let i = 0; i < 100; i++) putPreset({ id: 'p' + i, cardId: card.id })
  const initial = await read()
  assert.equal(JSON.parse(initial).presets.length, 100)
  assert.ok(JSON.parse(initial).presets.every(p => p.cardName === card.name))

  // 可选：BARD_BASE_ROUTES 指向原版本 lib/routes.js 的绝对路径。
  if (process.env.BARD_BASE_ROUTES) {
    const base = stateReader((await import(process.env.BARD_BASE_ROUTES)).registerRoutes)
    assert.equal(await base(), initial)
    async function median(run) {
      const times = []
      for (let i = 0; i < 21; i++) {
        const start = performance.now()
        const result = await run()
        times.push(performance.now() - start)
        assert.equal(result, initial)
      }
      return times.sort((a, b) => a - b)[10]
    }
    const before = await median(base)
    const after = await median(read)
    console.log(before, after, before / after)
  }
  putCard({ ...card, name: '新名字' })
  assert.ok(JSON.parse(await read()).presets.every(p => p.cardName === '新名字'))
  deleteCard(card.id)
  assert.ok(JSON.parse(await read()).presets.every(p => p.cardName === '(已删除)'))
})
