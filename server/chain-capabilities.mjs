/**
 * 任务链能力解析：把「Agent 声明 + Skill 文件 + MCP 配置」收敛成一次运行的有效能力。
 *
 * 规则（不写死具体 Agent / Skill / MCP）：
 * - Skill：步骤声明显式 ∪ Agent frontmatter；两者都没有时才用 Agent 预设兜底；
 *   只保留磁盘真实存在的文件，工作区 .claude/skills 优先于 ~/.claude/skills；
 * - MCP：只认步骤显式绑定，或任务里明确写出 mcp__server__tool；必须已配置且启用；
 *   不再根据「使用 MCP」这类自然语言把全部 MCP 放开。
 */
import os from 'node:os'
import path from 'node:path'
import support from './cad-support.cjs'
import mcpVendor from './vendor/cad/local-mcp-orchestrator.js'
import { getAgentSkillToolBundle } from './agent-skill-presets.mjs'

const EXPLICIT_MCP_TOOL_RE = /\bmcp__([\w.-]+?)__/g

function normalizeToken(raw) {
  const text = String(raw ?? '').trim()
  if (!text) return ''
  const base = text.split(/[\\/]/).pop() || text
  return base.replace(/\.md$/i, '').trim()
}

function uniqueStrings(list) {
  const seen = new Set()
  const out = []
  for (const item of list) {
    const text = String(item ?? '').trim()
    if (!text || seen.has(text)) continue
    seen.add(text)
    out.push(text)
  }
  return out
}

function skillAliases(entry) {
  return [entry.displayName, entry.name, entry.nameZh, entry.heading]
    .map((value) => String(value ?? '').trim().toLowerCase())
    .filter(Boolean)
}

/**
 * @param {string | null | undefined} workspaceDir
 * @param {string | null | undefined} mcpConfigPath
 */
export function createChainCapabilities({ workspaceDir, mcpConfigPath } = {}) {
  const root = workspaceDir ? path.resolve(workspaceDir) : ''
  const skillEntries = support.collectSkillMarkdownEntries(root || undefined)
  const byStem = new Map()
  const byAlias = new Map()
  for (const entry of skillEntries) {
    if (!entry || entry.enabled === false) continue
    const stem = String(entry.stem ?? '').trim()
    if (!stem) continue
    const lower = stem.toLowerCase()
    if (!byStem.has(lower)) byStem.set(lower, entry)
    for (const alias of skillAliases(entry)) {
      if (!byAlias.has(alias)) byAlias.set(alias, lower)
    }
  }

  const mcpResult = mcpVendor.resolveMcpServersFromDisk(mcpConfigPath || undefined)
  const configuredMcps = mcpResult?.servers && typeof mcpResult.servers === 'object' ? mcpResult.servers : {}
  const enabledMcpIds = Object.keys(configuredMcps).filter((id) => configuredMcps[id]?.disabled !== true)
  const enabledMcpByLower = new Map(enabledMcpIds.map((id) => [id.toLowerCase(), id]))

  const pathCache = new Map()

  function resolveSkillEntry(token) {
    const key = normalizeToken(token).toLowerCase()
    if (!key) return null
    const stemKey = byAlias.get(key) ?? key
    const entry = byStem.get(stemKey)
    return entry || null
  }

  function skillPathFor(stem) {
    if (pathCache.has(stem)) return pathCache.get(stem)
    const read = support.readClaudeSkillMarkdownContent(`${stem}.md`, root || undefined)
    const target = read?.ok && read.target ? read.target : ''
    pathCache.set(stem, target)
    return target
  }

  function displayPath(target) {
    if (!target) return ''
    const abs = path.resolve(target)
    if (root && (abs === root || abs.startsWith(`${root}${path.sep}`))) {
      return path.relative(root, abs).split(path.sep).join('/')
    }
    const home = os.homedir()
    if (abs === home || abs.startsWith(`${home}${path.sep}`)) {
      return `~/${path.relative(home, abs).split(path.sep).join('/')}`
    }
    return abs
  }

  function presetSkillsFor(agentName) {
    const bundle = getAgentSkillToolBundle(agentName)
    return Array.isArray(bundle?.skillStems) ? bundle.skillStems : []
  }

  /**
   * 解析某一步真正可用的 Skill。
   * @param {string} agentName
   * @param {string[] | undefined} agentSkills Agent frontmatter 声明
   * @param {string[] | undefined} stepSkills 计划/步骤显式声明
   */
  function resolveSkills(agentName, agentSkills = [], stepSkills = []) {
    const declared = uniqueStrings([...(stepSkills || []), ...(agentSkills || [])])
    const source = declared.length
      ? declared
      : presetSkillsFor(String(agentName || '').trim())
    const skills = []
    const missing = []
    const seen = new Set()
    for (const item of source) {
      const entry = resolveSkillEntry(item)
      if (!entry) {
        const token = normalizeToken(item)
        if (token && !missing.includes(token)) missing.push(token)
        continue
      }
      const stem = String(entry.stem)
      if (seen.has(stem.toLowerCase())) continue
      seen.add(stem.toLowerCase())
      const target = skillPathFor(stem)
      if (!target) {
        const token = normalizeToken(item)
        if (token && !missing.includes(token)) missing.push(token)
        continue
      }
      skills.push({
        stem,
        displayName: String(entry.displayName || entry.name || stem),
        source: entry.source === 'project' ? 'project' : 'user',
        path: displayPath(target),
      })
    }
    return { skills, stems: skills.map((skill) => skill.stem), missing }
  }

  function canonicalMcpId(id) {
    const text = String(id ?? '').trim()
    return enabledMcpByLower.get(text.toLowerCase()) || ''
  }

  /**
   * 解析某一步真正可用的 MCP：显式绑定优先，其次任务里明确写出的 mcp__server__tool。
   * @param {string[] | undefined} stepMcps
   * @param {string | undefined} instruction
   */
  function resolveMcps(stepMcps = [], instruction = '') {
    const requested = uniqueStrings(stepMcps || [])
    const servers = []
    const missing = []
    const seen = new Set()
    for (const id of requested) {
      const canonical = canonicalMcpId(id)
      if (!canonical) {
        if (!missing.includes(id)) missing.push(id)
        continue
      }
      if (seen.has(canonical)) continue
      seen.add(canonical)
      servers.push(canonical)
    }

    const explicitUnknown = []
    const text = String(instruction || '')
    for (const match of text.matchAll(EXPLICIT_MCP_TOOL_RE)) {
      const raw = String(match[1] ?? '').trim()
      const canonical = canonicalMcpId(raw)
      if (!canonical) {
        if (raw && !explicitUnknown.includes(raw)) explicitUnknown.push(raw)
        continue
      }
      if (seen.has(canonical)) continue
      seen.add(canonical)
      servers.push(canonical)
    }

    return { servers, missing, explicitUnknown }
  }

  /** 路径优先；正文仅作预算内摘录，避免每步硬塞全文。 */
  const SKILL_BODY_BUDGET = 2_500

  /** 按预算注入已解析 Skill 摘录（项目级优先路径已在 resolveSkills 中确定）。 */
  function injectSkillBodies(skillResolution, budget = SKILL_BODY_BUDGET) {
    const skills = Array.isArray(skillResolution?.skills) ? skillResolution.skills : []
    if (!skills.length || budget <= 0) return ''
    const chunks = []
    let remaining = budget
    for (const skill of skills) {
      if (remaining <= 200) break
      const read = support.readClaudeSkillMarkdownContent(`${skill.stem}.md`, root || undefined)
      if (!read?.ok || !read.content) continue
      // 去掉 frontmatter，减少无信息量字符
      const body = String(read.content)
        .replace(/^---[\s\S]*?---\s*/, '')
        .trim()
      if (!body) continue
      const header = `### Skill 摘录 · ${skill.displayName || skill.stem}\n`
      const room = Math.max(0, remaining - header.length - 40)
      if (room < 80) break
      const clipped = body.length > room ? `${body.slice(0, room)}\n…（已截断，请 Read 全文）` : body
      chunks.push(`${header}${clipped}`)
      remaining -= header.length + clipped.length
    }
    return chunks.length ? `【Skill 摘录·预算 ${budget} 字】\n${chunks.join('\n\n')}` : ''
  }

  function buildHint(instruction, skillResolution, mcpResolution) {
    const parts = [String(instruction || '').trim()]
    if (skillResolution?.skills?.length) {
      const paths = skillResolution.skills.map((skill) => skill.path).filter(Boolean)
      const stems = skillResolution.skills.map((skill) => skill.stem).filter(Boolean)
      if (paths.length) {
        parts.push(
          `【关联 Skill】本步须优先用 Read 阅读并遵循全文：${paths.join('、')}`,
        )
      } else if (stems.length) {
        parts.push(
          `【关联 Skill】本步须优先阅读并遵循：${stems.map((s) => `${s}.md`).join('、')}`,
        )
      }
      // 有路径时仍给短摘录，便于无 Read 时不丢要点；无路径时同样受预算约束
      const bodies = injectSkillBodies(skillResolution)
      if (bodies) parts.push(bodies)
    }
    if (skillResolution?.missing?.length) {
      parts.push(`【关联 Skill】以下 Skill 未找到，已跳过：${skillResolution.missing.join('、')}`)
    }
    if (mcpResolution?.servers?.length) {
      parts.push(`【关联 MCP】本步仅可使用以下已启用 MCP：${mcpResolution.servers.join('、')}`)
    }
    return parts.filter(Boolean).join('\n\n').trim()
  }

  return {
    workspaceDir: root,
    skillCatalog: skillEntries
      .filter((entry) => entry.enabled !== false)
      .map((entry) => ({ stem: entry.stem, displayName: entry.displayName || entry.stem, source: entry.source })),
    mcpCatalog: () => [...enabledMcpIds],
    resolveSkills,
    resolveMcps,
    buildHint,
    injectSkillBodies,
    toolsForAgent(agentName) {
      return getAgentSkillToolBundle(String(agentName || '').trim())?.tools || []
    },
    /** 计划阶段校验 MCP 绑定：不存在的 MCP 直接报出，避免执行到一半才发现 */
    validateMcpBinding: (stepMcps) => {
      const { servers, missing } = resolveMcps(stepMcps, '')
      return { servers, missing }
    },
    /** 供计划预览：有效 Skill / MCP 快照 */
    snapshotStepCapability(agentName, agentSkills, stepSkills, stepMcps, instruction) {
      const skillResolution = resolveSkills(agentName, agentSkills, stepSkills)
      const mcpResolution = resolveMcps(stepMcps, instruction)
      return {
        skills: skillResolution.skills,
        missingSkills: skillResolution.missing,
        mcps: mcpResolution.servers.map((id) => ({ id, enabled: true })),
        missingMcps: mcpResolution.missing,
      }
    },
  }
}

/** 供服务端日志/调试读取 MCP 配置文件真实路径（与运行时同口径） */
export function mcpConfigSource(mcpConfigPath) {
  try {
    return mcpVendor.resolveMcpServersFromDisk(mcpConfigPath || undefined)?.sourceLabel || null
  } catch {
    return null
  }
}

export function __internals() {
  return { normalizeToken, uniqueStrings, EXPLICIT_MCP_TOOL_RE }
}
