/**
 * Anthropic 原生协议的 prompt 缓存开关。
 *
 * 多轮 agent 回合每轮都会重发 system + 工具定义；对原生 Anthropic 端点加
 * cache_control 可让这段静态前缀按缓存价计费。兼容代理未必支持该字段，
 * 所以只在确认端点、或显式用环境变量开启时才启用。
 *
 * WORKBENCH_ANTHROPIC_PROMPT_CACHE=1/0 可强制开关（不设置则按端点判断）。
 */
const ON = new Set(['1', 'true', 'on', 'yes'])
const OFF = new Set(['0', 'false', 'off', 'no'])

/** @param {string} url @param {Record<string, string | undefined>} [env] */
export function shouldUseAnthropicPromptCache(url, env = process.env) {
  const flag = String(env?.WORKBENCH_ANTHROPIC_PROMPT_CACHE || '').trim().toLowerCase()
  if (ON.has(flag)) return true
  if (OFF.has(flag)) return false
  try {
    const host = new URL(String(url || '')).hostname.toLowerCase()
    return host === 'api.anthropic.com' || host.endsWith('.anthropic.com')
  } catch {
    return false
  }
}
