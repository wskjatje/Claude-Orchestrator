#!/usr/bin/env node
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import { TOOL_NAMES, TOOLS, TOOL_SCHEMAS } from '../server/tool-registry.mjs'
import { getNativeModelAdapter } from '../server/model-adapters.mjs'

const require = createRequire(import.meta.url)
const native = require('../server/model-tool-adapters.cjs')

assert.deepEqual(TOOL_NAMES, [
  'code_search', 'read_file', 'list_dir', 'glob', 'search_replace', 'write_file',
  'apply_patch', 'multi_edit', 'move_file', 'delete_file',
  'propose_plan', 'todo_write',
  'run_command', 'run_tests', 'run_project', 'get_diagnostics', 'git_status',
])
assert.equal(TOOLS.length, TOOL_NAMES.length)
for (const name of TOOL_NAMES) {
  assert.ok(TOOL_SCHEMAS[name], `${name} schema exists`)
  assert.equal(TOOLS.find((tool) => tool.function.name === name)?.function.parameters, TOOL_SCHEMAS[name])
}
assert.deepEqual(TOOL_SCHEMAS.read_file.required, ['path'])
assert.deepEqual(TOOL_SCHEMAS.search_replace.required, ['path', 'old_string', 'new_string'])
assert.deepEqual(TOOL_SCHEMAS.propose_plan.required, ['objective', 'steps'])

const messages = [{ role: 'user', content: 'hello' }]
for (const [kind, expected] of [
  ['anthropic', native.toAnthropicRequest(messages, TOOLS, 'required', 'claude-test')],
  ['gemini', native.toGeminiRequest(messages, TOOLS, 'required')],
]) {
  const adapter = getNativeModelAdapter(kind)
  assert.ok(adapter, `${kind} adapter registered`)
  assert.deepEqual(adapter.buildRequest(messages, TOOLS, 'required', 'claude-test'), expected)
  assert.equal(typeof adapter.readStream, 'function')
}
assert.equal(getNativeModelAdapter('cloud'), null)
assert.equal(getNativeModelAdapter('ollama'), null)
assert.equal(getNativeModelAdapter('Anthropic'), null)

const anthropicNoTools = native.toAnthropicRequest(messages, [], 'auto', 'claude-test')
assert.equal('tools' in anthropicNoTools, false, 'Anthropic semantic classification omits tools')
assert.equal('tool_choice' in anthropicNoTools, false, 'Anthropic semantic classification omits tool_choice')
const geminiNoTools = native.toGeminiRequest(messages, [], 'auto')
assert.equal('tools' in geminiNoTools, false, 'Gemini semantic classification omits tools')
assert.equal('toolConfig' in geminiNoTools, false, 'Gemini semantic classification omits toolConfig')

// Prompt 缓存：默认不加 cache_control；显式开启时缓存断点落在最后一个工具上。
const plainTools = native.toAnthropicRequest(messages, TOOLS, 'auto', 'claude-test')
assert.equal('cache_control' in plainTools.tools.at(-1), false, 'Anthropic prompt cache is opt-in')
const cachedTools = native.toAnthropicRequest(messages, TOOLS, 'auto', 'claude-test', { promptCache: true })
assert.deepEqual(cachedTools.tools.at(-1).cache_control, { type: 'ephemeral' }, 'cache breakpoint on last tool')
assert.equal(cachedTools.tools.slice(0, -1).some((tool) => 'cache_control' in tool), false, 'single cache breakpoint')
const withSystem = [{ role: 'system', content: 'rules' }, ...messages]
const cachedNoTools = native.toAnthropicRequest(withSystem, [], 'auto', 'claude-test', { promptCache: true })
assert.deepEqual(cachedNoTools.system, [{ type: 'text', text: 'rules', cache_control: { type: 'ephemeral' } }], 'system-only cache breakpoint')
assert.equal(native.toAnthropicRequest(withSystem, [], 'auto', 'claude-test').system, 'rules', 'system stays a plain string by default')

const { shouldUseAnthropicPromptCache } = await import('../server/prompt-cache.mjs')
assert.equal(shouldUseAnthropicPromptCache('https://api.anthropic.com/v1/messages', {}), true, 'native endpoint caches by default')
assert.equal(shouldUseAnthropicPromptCache('https://api.deepseek.com/anthropic/v1/messages', {}), false, 'compatible proxies stay untouched')
assert.equal(shouldUseAnthropicPromptCache('https://api.deepseek.com/anthropic', { WORKBENCH_ANTHROPIC_PROMPT_CACHE: '1' }), true, 'env can force cache on')
assert.equal(shouldUseAnthropicPromptCache('https://api.anthropic.com', { WORKBENCH_ANTHROPIC_PROMPT_CACHE: '0' }), false, 'env can force cache off')

// run_project：只在 agent 模式可用，且走统一的预览检测（不猜端口）。
const { hostToolsForMode } = await import('../server/host-agent-loop.mjs')
const toolNamesFor = (mode) => hostToolsForMode(mode).map((tool) => tool.function.name)
assert.equal(toolNamesFor('agent').includes('run_project'), true, 'agent mode offers run_project')
assert.equal(toolNamesFor('plan').includes('run_project'), false, 'plan mode hides run_project')
assert.equal(toolNamesFor('ask').includes('run_project'), false, 'ask mode hides run_project')
assert.deepEqual(TOOL_SCHEMAS.run_project, { type: 'object', properties: {} }, 'run_project takes no guessed arguments')

const anthropicJson = await getNativeModelAdapter('anthropic').readStream(
  new Response(JSON.stringify({
    content: [{ type: 'text', text: 'ok' }],
    usage: { input_tokens: 10, output_tokens: 2 },
  }), { headers: { 'content-type': 'application/json' } }),
  {},
)
assert.deepEqual(anthropicJson.usage, {
  prompt_tokens: 10,
  completion_tokens: 2,
  total_tokens: 12,
})

const geminiJson = await getNativeModelAdapter('gemini').readStream(
  new Response(JSON.stringify({
    candidates: [{ content: { parts: [{ text: 'ok' }] } }],
    usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 3, totalTokenCount: 11 },
  }), { headers: { 'content-type': 'application/json' } }),
  {},
)
assert.deepEqual(geminiJson.usage, {
  prompt_tokens: 8,
  completion_tokens: 3,
  total_tokens: 11,
})
const hostSource = fs.readFileSync(new URL('../server/host-agent-loop.mjs', import.meta.url), 'utf8')
assert.match(hostSource, /from '\.\/tool-registry\.mjs'/, 'Host imports the shared tool registry')
assert.match(hostSource, /from '\.\/model-adapters\.mjs'/, 'Host imports the model adapter boundary')
assert.doesNotMatch(hostSource, /const TOOLS\s*=\s*\[/, 'tool declarations are not duplicated in Host')
assert.doesNotMatch(hostSource, /modelToolAdapters\./, 'Host does not bypass the adapter boundary')
assert.match(hostSource, /Math\.min\(1, 0\.6 \+ verifyNudgeCount \* 0\.2\)/, 'Ollama repair turns use bounded adaptive temperature')
assert.doesNotMatch(hostSource, /getToolProtocolStrategy|rememberToolProtocolSuccess|forceJsonToolProtocolNext/, 'Host never learns or activates a degraded JSON tool route')
const promptSource = fs.readFileSync(new URL('../server/host-system-prompt.mjs', import.meta.url), 'utf8')
assert.match(promptSource, /工具任务必须使用接口返回的原生 tool_calls/, 'Host requires native tool calls')
assert.match(hostSource, /buildHostSystemPrompt\(/, 'Host delegates its system prompt to one builder')
assert.match(promptSource, /run_project 用于启动当前工作区项目/, 'prompt routes project runs through run_project')
assert.match(hostSource, /不会移除工具历史、禁用 tools、改用正文 JSON 或切换执行通道/, 'Host schema failures stop the transaction explicitly')
assert.match(hostSource, /call\.args\.file_paths/, 'Host normalizes Cursor-style file_paths edit arguments')
assert.match(hostSource, /call\.args\.pattern/, 'Host normalizes pattern/replacement edit arguments')
assert.match(hostSource, /call\.args\.file_path/, 'Host normalizes Cursor-style file_path edit arguments')
assert.match(hostSource, /call\.args\.search_pattern/, 'Host normalizes search_pattern/replace_pattern edit arguments')
assert.match(hostSource, /call\.name = 'search_replace'/, 'Host converts write_file before/after edits into search_replace')
assert.match(hostSource, /call\.args\.dst/, 'Host normalizes move_file dst arguments')
assert.match(hostSource, /result\?\.argumentError !== true/, 'invalid arguments do not create a false edit-conflict recovery lock')
assert.match(
  hostSource,
  /const failedAfterWrite = hasAppliedObjective\(\)/,
  'diagnostic failures consume repair attempts only after a write or exact already-applied confirmation',
)
const evalSource = fs.readFileSync(new URL('./eval-agent-suite.mjs', import.meta.url), 'utf8')
assert.match(evalSource, /const sharedUserData = fs\.mkdtempSync/, 'eval suite keeps one IDE-level user-data root per report')
assert.match(evalSource, /userData: sharedUserData/, 'isolated task workspaces reuse the report user-data root')

console.log(`check-agent-adapters: PASSED (${TOOL_NAMES.length} tool contracts, 2 native protocol adapters)`)
