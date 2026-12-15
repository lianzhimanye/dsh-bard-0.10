import { getDb } from './db.js'
import { computeClarity } from './clarity.js'

/** 是否含 CJK 字符（FTS trigram 无命中时走 LIKE 兜底）。 */
function hasCJK(text) {
  return /[\u3400-\u9fff\uf900-\ufaff]/u.test(text)
}

export function searchMemory(queryText, { personaId, limit = 5, depth = 2 } = {}) {
  if (!personaId) return []
  const db = getDb()
  const now = Date.now()

  // 被动联想不计为重述。所有路径都经过同一可见性门槛。
  const visible = rows => rows.map(n => ({ ...n, clarity: computeClarity(n, now) }))
    .filter(n => n.clarity > 0.15)
  const fallback = () => visible(db.prepare(`
    SELECT * FROM nodes WHERE persona_id = ? AND archived_at IS NULL
    ORDER BY importance DESC, last_restated_at DESC
  `).all(personaId)).slice(0, limit)

  if (!queryText || !queryText.trim()) return fallback()

  const safeQuery = queryText.length > 3 ? queryText : `"${queryText}"`

  let startNodes = []
  try {
    startNodes = db.prepare(`
      SELECT n.*
      FROM nodes_fts f
      JOIN nodes n ON n.rowid = f.rowid
      WHERE f.nodes_fts MATCH ? AND n.persona_id = ? AND n.archived_at IS NULL
      ORDER BY rank
      LIMIT ?
    `).all(safeQuery, personaId, limit)
  } catch (err) {
    startNodes = []
  }

  // FTS 无命中且查询含 CJK → LIKE 兜底
  if (startNodes.length === 0 && hasCJK(queryText)) {
    try {
      startNodes = db.prepare(`
        SELECT * FROM nodes
        WHERE persona_id = ? AND archived_at IS NULL AND text LIKE ?
        ORDER BY importance DESC, last_restated_at DESC
        LIMIT ?
      `).all(personaId, `%${queryText.slice(0, 50)}%`, limit)
    } catch (err) {
      startNodes = []
    }
  }

  if (!startNodes.length) return fallback()

  const placeholders = startNodes.map(() => '?').join(',')
  let expanded = []
  try {
    expanded = db.prepare(`
      WITH RECURSIVE chain(id, depth) AS (
        SELECT id, 0 FROM nodes WHERE id IN (${placeholders}) AND persona_id = ?
        UNION
        SELECT
          neighbor.id,
          c.depth + 1
        FROM chain c
        JOIN edges e ON (e.source_id = c.id OR e.target_id = c.id) AND e.persona_id = ?
        JOIN nodes neighbor ON neighbor.id = CASE WHEN e.source_id = c.id THEN e.target_id ELSE e.source_id END
          AND neighbor.persona_id = e.persona_id AND neighbor.archived_at IS NULL
        WHERE c.depth < ?
      )
      SELECT DISTINCT n.* FROM nodes n
      JOIN chain c ON n.id = c.id
      WHERE n.persona_id = ? AND n.archived_at IS NULL
    `).all(...startNodes.map((n) => n.id), personaId, personaId, depth, personaId)
  } catch (err) {
    expanded = startNodes // 连边报错时至少返回起点节点
  }

  return visible(expanded)
    .sort((a, b) => (b.clarity * b.importance) - (a.clarity * a.importance))
    .slice(0, limit)
}
