import { createRequire } from 'node:module'
import { isExplicitToolInvocation } from '../shared/turn-policy.mjs'
import { mcpToolConfigFingerprint, recordMcpToolResult } from './mcp-health-persist.mjs'

const require = createRequire(import.meta.url)
const {
  connectMergedMcpAndBuildTools,
  resolveMcpServersFromDisk,
  execute_tool_invocation,
} = require('./vendor/cad/local-mcp-orchestrator.js')

const HOST_MCP_TOOL_CAP = 40
const MUTATION_RE = /(?:^|_)(?:write|edit|create|update|delete|remove|move|rename|add|append|insert|execute|run|send|post|put|patch|drop|alter|upsert|set|store)(?:_|$)/i

export function toHostMcpCallName(localName) {
  return `mcp__${String(localName || '').replace(/[^A-Za-z0-9_.-]+/g, '_')}`
}

export function isHostMcpMutationTool(name) {
  return MUTATION_RE.test(String(name || ''))
}

/**
 * @param {{
 *   requestedServers?: string[] | null,
 *   userLine?: string,
 *   configPath?: string,
 * }} opts
 * - 传入数组（含空数组）= 严格 allowlist：空数组表示本回合不授权任何 MCP，不再被自然语言「使用 MCP」放大成全量。
 * - 未传 / null / undefined = 可由文本中的 mcp__server__tool 或显式 MCP 提及解析范围（普通聊天路径）。
 */
export function resolveHostMcpScope({ requestedServers, userLine, configPath }) {
  const allowlistProvided = Array.isArray(requestedServers)
  const selected = [...new Set((requestedServers || []).map((id) => String(id || '').trim()).filter(Boolean))]
  const text = String(userLine || '')
  // 任务链等显式空名单：禁止文本猜全量
  if (allowlistProvided && selected.length === 0) {
    return { servers: [], required: [], explicit: false, named: [], outsideScope: [] }
  }
  if (!isExplicitToolInvocation(text) && !/\bmcp__[\w.-]+__/.test(text)) {
    return { servers: selected, required: selected, explicit: false }
  }
  const { servers: configured } = resolveMcpServersFromDisk(configPath)
  const words = new Set(text.toLowerCase().match(/[a-z0-9_.-]+/g) || [])
  const explicitIds = [...text.matchAll(/\bmcp__([\w.-]+?)__/gi)].map((match) => match[1].toLowerCase())
  const known = Object.keys(configured)
  const named = [...new Set([
    ...known.filter((id) => words.has(id.toLowerCase())),
    ...explicitIds.map((id) => known.find((name) => toHostMcpCallName(name).toLowerCase() === `mcp__${id}`) || id),
  ])]
  const explicit = named.length > 0 || /\bmcp\b/i.test(text)
  const outsideScope = selected.length ? named.filter((id) => !selected.includes(id)) : []
  // 已有 allowlist → 只认名单；无名单且非严格空数组时，才按命名/显式 MCP 词解析
  const servers = selected.length
    ? selected
    : named.length
      ? named
      : explicit && !allowlistProvided
        ? known.filter((id) => configured[id]?.disabled !== true)
        : []
  return { servers, required: selected.length ? selected : named, explicit, named, outsideScope }
}

/** Host 模型共用的 MCP 只读运行时；写工具不进入模型 schema。 */
export async function connectHostMcpRuntime(options) {
  const connected = await connectMergedMcpAndBuildTools({
    bundledMcpServerJs: '',
    ollamaBase: '',
    shouldAbort: () => Boolean(options.signal?.aborted),
    mcpConfigAbsolutePath: options.mcpConfigAbsolutePath,
    allowedMcpServerIds: options.allowedMcpServerIds,
    workspaceRoot: options.workspaceRoot,
    includeBundledOllamaLocal: false,
  })

  const routes = new Map()
  const serverIds = new Map((connected.connections || []).map(({ client, serverId }) => [client, serverId]))
  const fingerprint = mcpToolConfigFingerprint(connected.sourceLabel)
  const tools = []
  for (const tool of connected.ollamaTools || []) {
    const localName = String(tool?.function?.name || '')
    const route = connected.routeByPrefixed.get(localName)
    if (!route || isHostMcpMutationTool(route.originalToolName)) continue
    const callName = toHostMcpCallName(localName)
    routes.set(callName, route)
    tools.push({
      type: 'function',
      function: {
        ...tool.function,
        name: callName,
        description: `MCP 只读工具。${String(tool.function.description || '')}`.slice(0, 180),
      },
    })
    if (tools.length >= HOST_MCP_TOOL_CAP) break
  }

  return {
    tools,
    routes,
    toolServers: new Set([...routes.values()].map((route) => serverIds.get(route.client))),
    serverFor: (name) => serverIds.get(routes.get(name)?.client),
    connections: connected.connections || [],
    warnings: connected.connectErrors || [],
    async call(name, args, signal, beforeDispatch) {
      const route = routes.get(name)
      let invoked = false
      let acknowledged = false
      const invocationRoutes = route ? new Map([[name, {
        ...route,
        client: {
          async callTool(...params) {
            beforeDispatch?.({ tool: name, server: serverIds.get(route.client) })
            invoked = true
            const response = await route.client.callTool(...params)
            acknowledged = true
            return response
          },
        },
      }]]) : routes
      const result = await execute_tool_invocation({
        name,
        arguments: args && typeof args === 'object' ? args : {},
        routeByPrefixed: invocationRoutes,
        workspaceRoot: options.workspaceRoot,
        signal,
      })
      let parsed = null
      try { parsed = JSON.parse(result.toolText) } catch { /* ordinary text result */ }
      const textFailure = /^(?:(?:error|failed|refused|permission denied)\b|工具调用失败|调用失败)/i.test(
        String(result.toolText || '').trim(),
      )
      const failed = Boolean(result.error) || parsed?.ok === false || textFailure
      if (invoked) {
        const status = signal?.aborted ? 'cancelled' : failed ? 'error' : 'ok'
        try {
          recordMcpToolResult(fingerprint, serverIds.get(route.client), status)
        } catch (error) {
          console.warn('MCP 工具执行记录写入失败', error?.message || String(error))
        }
      }
      return {
        ok: !failed,
        outcomeUnknown: invoked && !acknowledged,
        output: result.toolText,
        error:
          result.error ||
          (parsed?.ok === false ? parsed.error || 'MCP 工具失败' : null) ||
          (textFailure ? String(result.toolText || '').slice(0, 1000) : null),
        executionMs: result.executionMs,
      }
    },
    async close() {
      // 关闭外部 MCP 客户端不能阻塞收尾：单个 client.close() 卡住时，
      // 整个 RPC 会一直悬着（曾出现运行结束后 8 分钟才回到前端）。并行关闭 + 限时。
      const closeOne = (connection) =>
        Promise.race([
          Promise.resolve()
            .then(() => connection.client.close())
            .catch(() => { /* best effort */ }),
          new Promise((resolve) => {
            const timer = setTimeout(resolve, 3_000)
            timer.unref?.()
          }),
        ])
      await Promise.allSettled((connected.connections || []).map(closeOne))
    },
  }
}
