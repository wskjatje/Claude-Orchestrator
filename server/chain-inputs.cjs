'use strict'

/**
 * 任务链运行输入的纯函数实现（服务端权威）。
 *
 * - 链定义只声明 inputSchema（字段元数据），不写死任何业务字段；
 * - 运行输入只在执行时解析，替换步骤 instruction 中的 {key} 占位符；
 * - 替换结果不写回链定义，旧链（无 inputSchema）行为完全不变。
 */

const PLACEHOLDER_RE = /\{([A-Za-z_][\w-]*)\}/g
const KEY_RE = /^[A-Za-z_][\w-]*$/

function normalizeChainInputSchema(raw) {
  if (!Array.isArray(raw)) return []
  const seen = new Set()
  const fields = []
  for (const item of raw) {
    const key = String(item?.key ?? '').trim()
    if (!KEY_RE.test(key) || seen.has(key)) continue
    seen.add(key)
    fields.push({
      key,
      label: String(item?.label ?? '').trim() || key,
      required: Boolean(item?.required),
      default: item?.default == null ? '' : String(item.default),
    })
  }
  return fields
}

/**
 * 合并「本次传入 → 默认值」，返回可持久化到 runInputs 的键值表。
 * 只接受 schema 声明的键；required 字段（去掉默认值后）为空则失败。
 */
function resolveChainInputs(schema, provided) {
  const fields = normalizeChainInputSchema(schema)
  const src = provided && typeof provided === 'object' ? provided : {}
  const values = {}
  const missing = []
  for (const field of fields) {
    const raw = src[field.key]
    const given = raw == null ? '' : String(raw).trim()
    const value = given || field.default
    if (value) values[field.key] = value
    if (field.required && !value) missing.push(field.key)
  }
  return { ok: missing.length === 0, values, missing }
}

/** {key} → 输入值；未声明/空值的占位符原样保留，交由 Agent 自行判断。 */
function substituteChainInputs(text, values) {
  const src = String(text ?? '')
  if (!src || !values || typeof values !== 'object') return src
  return src.replace(PLACEHOLDER_RE, (match, key) => {
    const value = values[key]
    return value == null || value === '' ? match : String(value)
  })
}

module.exports = {
  PLACEHOLDER_RE,
  normalizeChainInputSchema,
  resolveChainInputs,
  substituteChainInputs,
}
