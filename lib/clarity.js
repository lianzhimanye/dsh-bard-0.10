/**
 * 记忆清晰度计算（SQLite 节点字段版）。
 *
 * 沉默驱动（指数衰减）：
 *   days   = max(0, (now - last) / 86400000)
 *   gain   = max(0.2, 1 / (1 + restate_count))
 *   lambda = 0.06 * (1 - min(10, importance) / 20) * (主动放手 ? 2 : 1)
 *   clarity = clamp(base_strength * exp(-lambda * days * gain), 0, 1)
 *
 * held 状态的记忆不衰减，恒为 1.0。
 */
export function lastRecall(node) {
  // 旧库仍保留检索时间。取较新的时间，避免旧检索覆盖后来的重述。
  return Math.max(node.last_accessed_at ?? 0, node.last_restated_at ?? 0, node.created_at ?? 0)
}

export function computeClarity(node, now = Date.now()) {
  if (node.state === 'held') return 1.0
  const last = lastRecall(node)
  if (!last || !Number.isFinite(last)) return node.base_strength ?? 1
  const days = Math.max(0, (now - last) / 86400000)
  const gain = Math.max(0.2, 1 / (1 + (node.restate_count || 0)))
  const importance = Number.isFinite(node.importance) ? node.importance : 5
  // 主动放手的记忆以双倍速率消退，重述仍然有效，只有 hold_on 解除放手。
  const lambda = 0.06 * (1 - Math.min(10, importance) / 20) * (node.state === 'fading' ? 2 : 1)
  return Math.max(0, Math.min(1, (node.base_strength ?? 1.0) * Math.exp(-lambda * days * gain)))
}
