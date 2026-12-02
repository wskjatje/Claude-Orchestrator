#!/usr/bin/env node
/**
 * 闸门：任务链能力解析（Skill 存在性 / MCP 严格名单 / 禁止文本猜全量）。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createChainCapabilities } from '../server/chain-capabilities.mjs'
import { resolveHostMcpScope } from '../server/host-mcp-runtime.mjs'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'chain-cap-'))
const workspace = path.join(temp, 'workspace')
const projectSkills = path.join(workspace, '.claude', 'skills')
fs.mkdirSync(projectSkills, { recursive: true })
fs.writeFileSync(
  path.join(projectSkills, 'fixture-skill.md'),
  '---\nname: Fixture Skill\n---\n# Fixture\nDo the thing.\n',
  'utf8',
)
const mcpConfig = path.join(temp, 'mcp.json')
fs.writeFileSync(
  mcpConfig,
  JSON.stringify({
    mcpServers: {
      memory: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-memory'] },
      fetch: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-fetch'], disabled: true },
    },
  }),
)

const caps = createChainCapabilities({ workspaceDir: workspace, mcpConfigPath: mcpConfig })

const skills = caps.resolveSkills('project-manager', [], ['fixture-skill', 'missing-skill'])
assert.ok(skills.skills.some((s) => s.stem === 'fixture-skill'), 'project skill resolved')
assert.ok(skills.skills.some((s) => s.source === 'project'), 'prefers project skill')
assert.deepEqual(skills.missing, ['missing-skill'], 'missing skill reported')

const mcpsEmpty = caps.resolveMcps([], '请使用 memory MCP 完成任务')
assert.deepEqual(mcpsEmpty.servers, [], 'NL「使用 MCP」 alone does not grant servers')

const mcpsBound = caps.validateMcpBinding(['memory', 'nope'])
assert.deepEqual(mcpsBound.servers, ['memory'])
assert.deepEqual(mcpsBound.missing, ['nope'])

const mcpsTool = caps.resolveMcps([], '请调用 mcp__memory__search_nodes')
assert.deepEqual(mcpsTool.servers, ['memory'], 'explicit mcp__server__tool still allowed')

const hint = caps.buildHint('任务：测一下', skills, { servers: ['memory'] })
assert.match(hint, /关联 Skill/, 'hint lists skill paths first')
assert.match(hint, /Read|Fixture|Skill 摘录/, 'hint keeps path-first + capped excerpt')
assert.match(hint, /仅可使用以下已启用 MCP：memory/)
assert.ok(hint.length < 4_000, 'hint stays under ~4k chars for tiny fixture skill')

assert.deepEqual(
  resolveHostMcpScope({
    requestedServers: [],
    userLine: '请使用 MCP 与 memory 工具',
    configPath: mcpConfig,
  }).servers,
  [],
  'empty allowlist stays empty despite NL',
)
assert.ok(
  resolveHostMcpScope({
    requestedServers: ['memory'],
    userLine: '请使用 MCP',
    configPath: mcpConfig,
  }).servers.includes('memory'),
  'non-empty allowlist honored',
)

const bridge = fs.readFileSync(path.join(root, 'server/cad-bridge.cjs'), 'utf8')
assert.match(bridge, /mcpIntentText: ''/, 'chain step clears mcpIntentText')
assert.match(bridge, /snapshotStepCapability/, 'plan carries capability snapshot')
assert.match(bridge, /draftSource === 'chat-command'/, 'chat persists draft plan')
assert.match(bridge, /draftSource === 'chat-quick-trigger'/, 'quick-trigger persists draft plan')
assert.match(bridge, /draftSource === 'wbs-sync'/, 'wbs-sync persists draft plan')
assert.match(
  bridge,
  /任务链需要先生成执行计划：请在任务链页预览确认/,
  'fixed chain start requires plan',
)
assert.match(bridge, /toolsForAgent/, 'planner catalog includes tools')

const chat = fs.readFileSync(path.join(root, 'web/src/lib/run-chain-from-chat.ts'), 'utf8')
assert.match(chat, /orchestrationPlanChainRun/, 'chat generates plan')
assert.doesNotMatch(chat, /autoPlan:\s*true/, 'chat no longer auto-starts with autoPlan')
assert.match(chat, /openChainPlanPreview/, 'chat opens shared plan confirm')

const planDialog = fs.readFileSync(
  path.join(root, 'web/src/components/chain-plan-confirm-dialog.tsx'),
  'utf8',
)
assert.match(planDialog, /逐条确认任务与能力范围/, 'plan dialog confirms capability scope')
const ui = fs.readFileSync(path.join(root, 'web/src/routes/chains.tsx'), 'utf8')
assert.match(ui, /pendingDraftPlan/, 'idle draft plan opens confirm dialog')
assert.match(ui, /reuseCompletedOnReplan/, 'fixed chain can reuse checkpoints on replan')

fs.rmSync(temp, { recursive: true, force: true })
console.log('check-chain-capabilities: ok')
