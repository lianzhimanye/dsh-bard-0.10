import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { getDb, closeDb } from '../lib/db.js'
import { createMemoryTools } from '../lib/memory-tools.js'
import { computeClarity } from '../lib/clarity.js'
import { searchMemory } from '../lib/memory-search.js'
import {
  createPersona, savePersona, loadPersona, perceiveMemory, rollbackMigration,
  beginMigration, commitMigration, applyMigration, renderRebornNarrative,
} from '../lib/alzheimer.js'
import { pushToSediment, drawDreamFragments } from '../lib/sediment.js'
import { writeNote } from '../lib/notes.js'
import { registerRoutes } from '../lib/routes.js'
import { forceMigrate } from '../lib/index.js'

const home = mkdtempSync(join(tmpdir(), 'bard-life-'))
process.env.DSH_HOME = home
const db = getDb()
const day = 86400000
const routes = new Map()
registerRoutes({
  webServer: { register(r) { routes.set(r.path, r.handler) } }, effect() {}, get() {},
}, { getErrors: () => [] })

async function api(path, body) {
  const req = Readable.from([Buffer.from(JSON.stringify(body || {}))])
  req.headers = { host: 'localhost' }
  req.method = body ? 'POST' : 'GET'
  let response
  await routes.get('/dsh-bard/api/memory/' + path)(req, {
    writeHead() {}, end(json) { response = JSON.parse(json) },
  })
  return response
}

function fixture() {
  const { id } = savePersona(createPersona())
  const tools = new Map(createMemoryTools({ getPersonaId: () => id }).map(t => [t.name, t]))
  const run = (name, args) => tools.get(name).execute(args, { agent: {} })
  const live = () => db.prepare('SELECT * FROM nodes WHERE persona_id = ? AND archived_at IS NULL ORDER BY rowid').all(id)
  return { id, run, live }
}

test('空检索、兜底、全文和关联检索均不改变清晰度或访问时间', async () => {
  const { id, run, live } = fixture()
  await run('remember', { text: '江上明月', scene: '渡口', timeAnchor: '昨夜' })
  await run('remember', { text: '归来的小船', causalAnchor: live()[0].id })
  const original = live()
  for (const query of ['', '不存在的句子', '江上明月', '明月']) {
    const result = searchMemory(query, { personaId: id, limit: 2 })
    assert.equal(result.length, 2)
    assert.deepEqual(live(), original)
  }
  const p = (await api('state')).personas.find(p => p.id === id)
  assert.equal(p.anchoredRatio, 1)
  assert.equal(p.memories[0].scene, '渡口')
  assert.ok(p.edges.some(e => e.kind === 'causal'))
  db.prepare('UPDATE nodes SET base_strength = 0 WHERE persona_id = ?').run(id)
  for (const q of ['', '不存在', '江上明月']) assert.deepEqual(searchMemory(q, { personaId: id }), [])
})

test('主动放手加速衰减，重述保留意愿，状态、预测与角色所见一致', async () => {
  const { id, run, live } = fixture()
  const text = '2025年12月24日晚上九点，蓝色围巾。'
  await run('remember', { text, emotion: -0.9 })
  const original = live()[0]
  const memoryId = original.id
  const future = original.created_at + 10 * day
  await run('let_fade', { memoryId })
  const fading = live()[0]
  assert.ok(computeClarity(fading, future) < computeClarity(original, future))
  const view = perceiveMemory(fading, future)
  assert.equal(view.state, 'fading')
  assert.doesNotMatch(view.text, /2025/)
  assert.deepEqual(view, perceiveMemory(fading, future))
  assert.match(perceiveMemory(fading, future + 60 * day).text, /不安/)
  assert.equal(live()[0].text, text)
  const p = (await api('state')).personas.find(p => p.id === id)
  assert.equal(p.memories[0].state, 'fading')
  assert.notEqual(p.memories[0].perceived, text)
  const curve = (await api('curves', { id })).curves[0]
  assert.equal(curve.state, 'fading')
  assert.ok(curve.points.at(-1).clarity < 0.1)
  await run('restate', { memoryId })
  assert.equal(live()[0].state, 'fading')
  await run('hold_on', { memoryId })
  await run('restate', { memoryId })
  assert.equal(live()[0].state, 'held')
  assert.equal(computeClarity(live()[0], future), 1)
})

test('抓住的记忆与关联独立于五条传承，回滚恢复原节点且隔离归档写入', async () => {
  const { id, run, live } = fixture()
  await run('remember', { text: '春天的约定' })
  await run('remember', { text: '秋天的重逢', causalAnchor: live()[0].id })
  for (const m of live()) await run('hold_on', { memoryId: m.id })
  const original = live()
  const remainingMemories = Array.from({ length: 5 }, (_, i) => ({ text: '第' + i + '段回忆' }))
  await run('farewell', { chapterSummary: '春秋', farewell: '明年见。', remainingMemories })
  assert.equal(live().length, 7)
  assert.equal(live().filter(n => n.state === 'held').length, 2)
  const chapter = loadPersona(id).narrative.chapters[0]
  assert.equal(chapter.heldCount, 2)
  assert.equal(chapter.carriedCount, 5)
  for (const tool of ['restate', 'let_fade', 'hold_on']) {
    await assert.rejects(run(tool, { memoryId: original[0].id }), /找不到/)
  }
  const revived = live().find(n => n.state === 'held')
  await run('restate', { memoryId: revived.id, newDetail: '后来下雪了。' })
  assert.ok((await api('state')).personas.find(p => p.id === id).edges.some(e => e.kind === 'causal'))
  rollbackMigration(id)
  assert.deepEqual(live(), original)
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
})

test('迁移插入失败时旧代仍可检索', async () => {
  const { id, run, live } = fixture()
  await run('remember', { text: '没有走远' })
  const original = live()
  const journal = commitMigration(beginMigration(loadPersona(id), { remainingMemories: [{ text: '失败' }] }))
  db.exec("CREATE TEMP TRIGGER fail_insert BEFORE INSERT ON nodes BEGIN SELECT RAISE(ABORT, '模拟失败'); END")
  try { assert.throws(() => applyMigration(journal), /模拟失败/) }
  finally { db.exec('DROP TRIGGER fail_insert') }
  assert.deepEqual(live(), original)
})

test('强制中断不替角色写遗言，也不重新带回已经消散的事实', async () => {
  const { id, run, live } = fixture()
  await run('remember', { text: '秘密原文' })
  db.prepare('UPDATE nodes SET base_strength = 0.05 WHERE persona_id = ?').run(id)
  assert.ok(forceMigrate({ persona: loadPersona(id), contextRatio: 0.98 }, () => {}))
  assert.equal(live().length, 0)
  assert.match(renderRebornNarrative(loadPersona(id)), /没来得及/)
  assert.doesNotMatch(JSON.stringify(loadPersona(id)), /秘密原文/)
})

test('纸条与梦按人格隔离，无归属碎片不会混入新梦', async () => {
  const a = fixture().id
  const b = fixture().id
  pushToSediment('没有归属的旧碎片')
  pushToSediment('一场温暖的春雨', a)
  pushToSediment('山脚下的篝火', b)
  assert.deepEqual(drawDreamFragments(5, a), ['一场温暖的春雨'])
  assert.deepEqual(drawDreamFragments(5, b), ['山脚下的篝火'])
  writeNote(a, '纸船', '河流')
  assert.equal((await api('journal', { id: a, name: '纸船' })).note.text, '河流')
  assert.deepEqual((await api('journal', { id: b })).notes, [])
  assert.equal((await api('journal', { id: b, name: '纸船' })).ok, false)
})
test.after(() => {
  closeDb()
  rmSync(home, { recursive: true, force: true })
})
