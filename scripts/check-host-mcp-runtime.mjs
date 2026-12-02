import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {
  toHostMcpCallName,
  isHostMcpMutationTool,
  resolveHostMcpScope,
} from '../server/host-mcp-runtime.mjs'

assert.equal(toHostMcpCallName('filesystem__read_file'), 'mcp__filesystem__read_file')
for (const name of [
  'write_file', 'edit_file', 'move_file', 'delete_file', 'apply_patch',
  'create_entities', 'add_observations', 'write_query', 'append_insight',
]) {
  assert.equal(isHostMcpMutationTool(name), true, `${name} must stay behind Host edit engine`)
}
for (const name of ['read_file', 'list_directory', 'fetch', 'read_query', 'search_nodes']) {
  assert.equal(isHostMcpMutationTool(name), false, `${name} should remain callable`)
}

const root = process.cwd()
const host = fs.readFileSync(path.join(root, 'server/host-agent-loop.mjs'), 'utf8')
const bridge = fs.readFileSync(path.join(root, 'server/handlers.mjs'), 'utf8')
const send = fs.readFileSync(path.join(root, 'web/src/hooks/use-chat-send.ts'), 'utf8')
assert.match(host, /connectHostMcpRuntime/)
assert.match(host, /let activeTools = hostToolsForMode\(mode\)/, 'IDE 内置工具必须先按 Agent\/Plan\/Ask 模式过滤')
assert.match(host, /activeTools = \[\.\.\.activeTools, \.\.\.mcpRuntime\.tools\]/, 'MCP 工具在模式边界之后合并')
assert.match(host, /ctx\.mcpRuntime\?\.routes\?\.has\(name\)/)
assert.match(bridge, /allowedMcpServers/)
assert.match(send, /mcpIntentText: turnPolicy\.resumePendingAgentWork/)
assert.doesNotMatch(send, /assertMcpHealthForTurn/, '普通内置 IDE 编辑不依赖 MCP 健康快照')
assert.doesNotMatch(send, /wantsUnifiedAgentLoop\s*&&\s*!blockHostWhenMcpEnabled/)

assert.deepEqual(
  resolveHostMcpScope({
    requestedServers: [],
    userLine: '请使用 memory MCP 完成任务',
  }).servers,
  [],
  'empty allowlist must not expand from NL「使用 MCP」',
)

const cadBridge = fs.readFileSync(path.join(root, 'server/cad-bridge.cjs'), 'utf8')
assert.match(cadBridge, /mcpIntentText: ''/, 'chain step clears mcpIntentText')

console.log('check-host-mcp-runtime: ok')
