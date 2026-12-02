import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { createDeltaBatcher } from "./message-delta-batch.mjs";
import {
  CLAUDE_CODE_MODEL_ALIASES,
  ensureDefaultWorkspace,
  getProjectDbInfo,
  loadChatSessions,
  loadChatSettings,
  loadScheduledTasks,
  loadUiPrefs,
  loadWorkspace,
  loadWorkspaceHistory,
  ensureWorkspaceInHistory,
  recordWorkspaceOpen,
  removeWorkspaceHistoryEntry,
  clearWorkspaceHistory,
  resetPersonalWorkbenchData,
  saveChatSessions,
  saveChatSettings,
  saveScheduledTasks,
  saveUiPrefs,
  saveWorkspace,
} from "./store.mjs";
import {
  abortClaudeCode,
  claudeCliStatus,
  runClaudeCodePrint,
  runClaudeDoctor,
} from "./claude-cli.mjs";
import {
  checkUpstreamUpdates,
  getWorkbenchGitStatus,
  commitCurrentBranch,
  pullClaudeCodeFromGithub,
  pullFromPersonalGithub,
  pushClaudeCodeToPersonalGithub,
  deployPersonalGithubArtifacts,
  savePersonalGithubSettings,
} from "./workbench-git-sync.mjs";
import {
  importMcpFromWorkspace,
  peekWorkspaceMcpJson,
} from "./workbench-git-import.mjs";
import {
  aggregateClaudeProjectUsage,
  listRecentClaudeProjectSessions,
} from "./claude-projects.mjs";
import {
  checkAllMcpServersAndPersist,
  checkOneMcpServerAndPersist,
  loadMcpHealthSnapshot,
  loadMcpToolResults,
  mcpConfigPathFromSettings,
  resolvedMcpConfigFile,
} from "./mcp-health-persist.mjs";
import {
  buildMcpServerConfig,
  bundledMcpPresetCommandLines,
  readMcpConfigFile,
  removeMcpServer,
  setMcpServerEnabled,
  upsertMcpServer,
} from "./claude-mcp-config.mjs";
import {
  formatUsd,
  estimateUsageCostUsd,
  getDefaultModelPricing,
} from "./token-pricing.mjs";
import {
  gitCommitLog,
  gitCommitWorkspace,
  gitDiscardWorkspaceFile,
  gitDiff,
  gitDiffPaths,
  gitDiffVsBase,
  gitRemoteSync,
  listPanelTree,
  readTextFile,
  mutateExplorerPath,
  shellSnapshot,
} from "./workspace.mjs";
import { lintWorkspaceFiles } from "./workspace-lint.mjs";
import {
  ensureProjectRulesWatcher,
  listProjectRuleFiles,
  setProjectRulesChangedEmitter,
} from "./project-rules.mjs";
import {
  invalidateTsServiceCache,
  tsCompletionsAt,
  tsDefinitionAt,
  tsHoverAt,
  tsImplementationAt,
  tsReferencesAt,
  tsRenameLocationsAt,
  tsOrganizeImports,
  tsFormatDocument,
  tsCodeFixesAt,
  tsApplyCodeFix,
  tsSignatureHelpAt,
  tsTypeDefinitionAt,
  tsNavigationTree,
  tsCallHierarchyAt,
} from "./workspace-tsservice.mjs";
import { workspaceRipgrep } from "./workspace-ripgrep.mjs";
import { workspaceGraphifyQuery } from "./workspace-graphify-query.mjs";
import {
  buildCodeIndex,
  searchCodeIndex,
  codeIndexRuntimeStatus,
  updateCodeIndexForFiles,
} from "./code-index.mjs";
import {
  abortDurableHostAgentRun,
  getDurableHostAgentRunStatus,
  resolveDurableHostContinuation,
  startDurableHostAgentRun,
} from "./host-agent-run-manager.mjs";
import { classifyHostTurnIntent } from "./host-agent-loop.mjs";
import {
  workspaceRunCommand,
  workspaceRunTests,
  abortWorkspaceRunCommand,
} from "./workspace-run-command.mjs";
import { ensureClaudeCliInstalled } from "./ensure-claude-cli.mjs";
import { ensureCodeIndexHybrid } from "./ensure-code-index-hybrid.mjs";
import {
  buildWorkspaceGraph,
  graphifyStatus,
  markGraphifyNeedsUpdate,
  setGraphifyChangedEmitter,
  updateWorkspaceGraphAst,
  watchWorkspaceGraph,
} from "./ensure-graphify.mjs";
import { readWorkspaceGraphPreview } from "./workspace-graph-preview.mjs";
import { resolveWorkspaceGraphLabels } from "./workspace-graph-labels.mjs";
import {
  detectExternalLspCandidates,
  externalLspCompletionsAt,
  externalLspDefinitionAt,
  externalLspHoverAt,
  externalLspReferencesAt,
  externalLspRenameAt,
  externalLspDocumentSymbols,
  externalLspCallHierarchyAt,
  getExternalLspStatus,
  pythonCompletionsAt,
  pythonDefinitionAt,
  pythonHoverAt,
  pythonReferencesAt,
  pythonRenameAt,
} from "./workspace-external-lsp.mjs";
import {
  pickFolderNative,
  pickReferenceFilesNative,
} from "./native-dialog.mjs";
import { startTaskScheduler } from "./scheduler.mjs";
import {
  appLogFilePath,
  dailyReportsDir,
  orchestrationChainPath,
  PROJECT_DATA_DIR,
  ensureProjectDataDir,
  PROJECT_DB_PATH,
  readGlobalClaudeEnv,
  scheduledTasksPath,
  IS_PACKAGED_RUNTIME,
} from "./paths.mjs";
import {
  normalizeRpcErrorMessage,
  normalizeRpcPayload,
} from "./bridge-constants.mjs";

// CJS 模块须 createRequire：Electron 内嵌 Node 对「ESM 具名 import CJS」互操作不完整
const require = createRequire(import.meta.url);
const {
  classifyChainError,
  isMaxRetries,
  retryDelayMs,
  shouldRetry,
} = require("./chain-error-classify.js");
const cadBridge = require("./cad-bridge.cjs");
const cloudProviders = require("./cloud-providers.cjs");
const cloudDirect = require("./cloud-direct.cjs");
const projectDb = require("./project-db.cjs");
const projectLogs = require("./project-logs.cjs");
const agentExecRegistry = require("./agent-exec-registry.cjs");
const usageStats = require("./usage-stats.cjs");
const {
  loadWorkspaceCheckpoint,
  restoreWorkspaceCheckpoint,
} = require("./workspace-checkpoint.cjs");

const PROJECT_ROOT = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

cloudProviders.attachDb(() =>
  projectDb.getDb(PROJECT_DB_PATH, PROJECT_DATA_DIR),
);
cloudProviders.attachChatSettings(() => loadChatSettings());

/** @type {Map<string, Set<(detail: unknown) => void>>} */
const eventSubs = new Map();
const intentRequests = new Map();

export function subscribeEvent(channel, fn) {
  if (!eventSubs.has(channel)) eventSubs.set(channel, new Set());
  eventSubs.get(channel).add(fn);
  return () => eventSubs.get(channel)?.delete(fn);
}

const deltaBatcher = createDeltaBatcher();

function deliver(channel, detail) {
  const subs = eventSubs.get(channel);
  if (!subs) return;
  for (const fn of subs) {
    try {
      fn(detail);
    } catch (e) {
      console.error("[handlers] broadcast subscriber 异常", e?.message);
    }
  }
}

export function broadcast(channel, detail) {
  const requestId = detail?.requestId;
  if (channel === "message_delta" && requestId) {
    // 同一回合的分片合并到一帧内发送，内容不变、顺序不变
    deltaBatcher.push(
      (text) => deliver("message_delta", { ...detail, content: text }),
      requestId,
      detail?.content,
    );
    return;
  }
  if (requestId && (channel === "agent_tool_event" || channel === "host_agent_run_state")) {
    // 工具事件/状态不得早于它之前的文本增量
    deltaBatcher.flush(requestId);
  }
  deliver(channel, detail);
}

setProjectRulesChangedEmitter((detail) =>
  broadcast("workspace:rules-changed", detail),
);
setGraphifyChangedEmitter((detail) => broadcast("workspace:graphify-changed", detail));

cadBridge.init({
  loadWorkspace,
  loadChatSettings,
  loadChatSessions,
  saveChatSessions: (payload) => {
    const r = saveChatSessions(payload);
    broadcast("chat-sessions:changed", payload || {});
    return r;
  },
  loadScheduledTasks,
  saveScheduledTasks,
  runClaudeCodePrint,
  abortClaudeCode,
  broadcast,
  appLogFilePath,
  scheduledTasksPath,
  dailyReportsDir,
  orchestrationChainPath,
});

function appendBridgeAppLog(message) {
  try {
    const p = appLogFilePath();
    const ts = new Date().toISOString();
    const line = `[${ts}] ${String(message).replace(/\r?\n/g, " ")}`;
    if (p) {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.appendFileSync(p, `${line}\n`, "utf8");
    }
    projectLogs.appendLogEntry({ ts, message: String(message), source: "app" });
  } catch (e) {
    console.warn("[log] appendBridgeAppLog 失败", e?.message || e);
  }
}

/** 供应商删除或历史外部导入清理后，同步 catalog / enabled / 默认模型 */
function syncSettingsAfterProviderRemoval(removedIds, baseSettings) {
  const removed = new Set(
    (removedIds || []).map((id) => String(id || "").trim()).filter(Boolean),
  );
  if (!removed.size) return;
  const cur = baseSettings || loadChatSettings();
  const nextProviderCatalog = (cur.cloudProviderCatalog || []).filter(
    (id) => !removed.has(id),
  );
  const nextEnabled = (cur.chatEnabledCloudProviders || []).filter(
    (id) => !removed.has(id),
  );
  const draft = {
    ...cur,
    cloudProviderCatalog: nextProviderCatalog,
    chatEnabledCloudProviders: nextEnabled,
  };
  const visible = cloudProviders.filterProvidersForSettings(
    cloudProviders.listProviders(),
    draft,
  );
  const modelSet = new Set();
  for (const p of visible) {
    for (const m of p.models || []) {
      const id = String(m || "").trim();
      if (id && id !== "#") modelSet.add(id);
    }
  }
  let nextModel = String(cur.model || "").trim();
  if (nextModel && !modelSet.has(nextModel)) {
    nextModel = modelSet.size ? [...modelSet][0] : "";
  }
  const nextCloudModelCatalog = (cur.cloudModelCatalog || []).filter((m) =>
    modelSet.has(String(m || "").trim()),
  );
  const allProviders = cloudProviders.listProviders();
  saveChatSettings({
    ...cur,
    model: nextModel,
    cloudProviderCatalog: nextProviderCatalog,
    chatEnabledCloudProviders: nextEnabled,
    cloudModelCatalog: nextCloudModelCatalog,
    tokenPricing: cloudProviders.buildTokenPricingFromProviders(
      cloudProviders.filterProvidersForSettings(allProviders, draft),
    ),
  });
}

export const stopTaskScheduler = startTaskScheduler({
  loadScheduledTasks: () => cadBridge.listScheduledTasks(),
  runScheduledTaskWithMeta: cadBridge.runScheduledTaskWithMeta,
  appendAppLog: appendBridgeAppLog,
});

agentExecRegistry.reconcileWorkingOnStartup();

/** @type {Record<string, (...args: unknown[]) => Promise<unknown>>} */
/**
 * 续跑状态白名单：单 Agent、多 Agent、任务链和 MCP 共用同一形状。
 * 只接受主循环真正会消费的字段；服务端持久化记录仍是最终真相源，
 * 这里保留客户端状态用于“运行记录缺失但页面仍持有上下文”的场景。
 */
function normalizeHostResumeState(value) {
  if (!value || typeof value !== "object") return undefined;
  const out = {};
  if (Array.isArray(value.todos)) out.todos = value.todos;
  if (Array.isArray(value.toolTrace)) out.toolTrace = value.toolTrace.slice(-40);
  if (value.verification && typeof value.verification === "object") out.verification = value.verification;
  if (value.pendingMcpInvocation && typeof value.pendingMcpInvocation === "object") {
    out.pendingMcpInvocation = value.pendingMcpInvocation;
  }
  if (value.proposal && typeof value.proposal === "object") out.proposal = value.proposal;
  if (value.taskProgress && typeof value.taskProgress === "object") out.taskProgress = value.taskProgress;
  if (Number.isFinite(Number(value.writeRevision))) {
    out.writeRevision = Math.max(0, Math.floor(Number(value.writeRevision)));
  }
  if (Array.isArray(value.confirmedAppliedPaths)) {
    out.confirmedAppliedPaths = value.confirmedAppliedPaths.map(String).filter(Boolean);
  }
  return Object.keys(out).length ? out : undefined;
}

export const handlers = {
  "workspace:get": async () => {
    const w = ensureDefaultWorkspace();
    if (w) {
      ensureWorkspaceInHistory(w);
      watchWorkspaceGraph(w);
    }
    return w;
  },

  "workspace:choose": async (args) => {
    const manual = typeof args?.[0] === "string" ? args[0].trim() : "";
    const dir = manual || pickFolderNative() || "";
    if (!dir) return null;
    if (!fs.existsSync(dir)) {
      throw new Error(`路径不存在：${dir}`);
    }
    if (!fs.statSync(dir).isDirectory()) throw new Error(`请选择项目目录：${dir}`);
    const resolved = fs.realpathSync(dir);
    saveWorkspace(resolved);
    recordWorkspaceOpen(resolved);
    invalidateTsServiceCache();
    ensureProjectRulesWatcher();
    watchWorkspaceGraph(resolved);
    broadcast("workspace:changed", { workspace: resolved });
    return resolved;
  },

  "workspace:history:get": async () => loadWorkspaceHistory(),

  "workspace:history:remove": async (args) => {
    const target = typeof args?.[0] === "string" ? args[0] : "";
    return removeWorkspaceHistoryEntry(target);
  },

  "workspace:history:clear": async () => clearWorkspaceHistory(),

  "workspace:clear": async () => {
    saveWorkspace(null);
    watchWorkspaceGraph(null);
    invalidateTsServiceCache();
    ensureProjectRulesWatcher();
    broadcast("workspace:changed", { workspace: null });
    return null;
  },

  "reset:logout": async () => {
    try {
      const result = resetPersonalWorkbenchData();
      watchWorkspaceGraph(loadWorkspace());
      broadcast("chat-settings:changed", {});
      broadcast("chat-sessions:changed", {});
      return { ok: true, cleared: result.cleared };
    } catch (e) {
      return { ok: false, error: e?.message || String(e) };
    }
  },

  "workspace:listPanelTree": async () => listPanelTree(),
  "workspace:listProjectRules": async () => listProjectRuleFiles(),
  "workspace:readTextFile": async (args) => readTextFile(args?.[0], args?.[1]),
  "workspace:mutateExplorerPath": async (args) => {
    const body = args?.[0];
    try {
      const result = mutateExplorerPath(body);
      if (result.ok) {
        invalidateTsServiceCache();
        markGraphifyNeedsUpdate(result.paths);
        const rename = body.operation === "rename" ? { from: result.paths[0], to: result.paths[1] } : undefined;
        broadcast("workspace:changed", { workspace: body.workspaceRoot, paths: result.paths, rename });
        void updateCodeIndexForFiles(result.paths).catch(() => {});
      }
      return result;
    } catch (error) {
      return { ok: false, error: error.message };
    }
  },
  "workspace:lintFiles": async (args) =>
    lintWorkspaceFiles(args?.[0], {
      mode: args?.[1] === "open" ? "open" : "full",
    }),
  "workspace:tsDefinition": async (args) => {
    const body = args?.[0] && typeof args[0] === "object" ? args[0] : {};
    return tsDefinitionAt(body);
  },
  "workspace:tsTypeDefinition": async (args) => {
    const body = args?.[0] && typeof args[0] === "object" ? args[0] : {};
    return tsTypeDefinitionAt(body);
  },
  "workspace:tsImplementation": async (args) => {
    const body = args?.[0] && typeof args[0] === "object" ? args[0] : {};
    return tsImplementationAt(body);
  },
  "workspace:tsHover": async (args) => {
    const body = args?.[0] && typeof args[0] === "object" ? args[0] : {};
    return tsHoverAt(body);
  },
  "workspace:tsNavigationTree": async (args) => {
    const body = args?.[0] && typeof args[0] === "object" ? args[0] : {};
    return tsNavigationTree(body);
  },
  "workspace:tsSignatureHelp": async (args) => {
    const body = args?.[0] && typeof args[0] === "object" ? args[0] : {};
    return tsSignatureHelpAt(body);
  },
  "workspace:tsCompletions": async (args) => {
    const body = args?.[0] && typeof args[0] === "object" ? args[0] : {};
    return tsCompletionsAt(body);
  },
  "workspace:tsReferences": async (args) => {
    const body = args?.[0] && typeof args[0] === "object" ? args[0] : {};
    return tsReferencesAt(body);
  },
  "workspace:tsCallHierarchy": async (args) => {
    const body = args?.[0] && typeof args[0] === "object" ? args[0] : {};
    return tsCallHierarchyAt(body);
  },
  "workspace:tsRename": async (args) => {
    const body = args?.[0] && typeof args[0] === "object" ? args[0] : {};
    return tsRenameLocationsAt(body);
  },
  "workspace:tsOrganizeImports": async (args) => {
    const body = args?.[0] && typeof args[0] === "object" ? args[0] : {};
    return tsOrganizeImports(body);
  },
  "workspace:tsFormatDocument": async (args) => {
    const body = args?.[0] && typeof args[0] === "object" ? args[0] : {};
    return tsFormatDocument(body);
  },
  "workspace:ripgrep": async (args) => {
    const body = args?.[0] && typeof args[0] === "object" ? args[0] : {};
    return workspaceRipgrep(body);
  },
  "workspace:graphifyQuery": async (args) => {
    const body = args?.[0] && typeof args[0] === "object" ? args[0] : {};
    return workspaceGraphifyQuery(body);
  },
  "workspace:graphifyStatus": async () => graphifyStatus(),
  "workspace:graphifyPreview": async (args) => readWorkspaceGraphPreview(loadWorkspace(), args?.[0] || {}),
  "workspace:graphifyLabels": async (args) => resolveWorkspaceGraphLabels(loadWorkspace(), args?.[0] || {}),
  "workspace:graphifyUpdateFiles": async (args) => {
    const body = args?.[0] && typeof args[0] === "object" ? args[0] : {};
    const paths = Array.isArray(body.paths) ? body.paths.map(String) : [];
    return markGraphifyNeedsUpdate(paths);
  },
  "workspace:codeIndexBuild": async (args) => {
    const body = args?.[0] && typeof args[0] === "object" ? args[0] : {};
    return buildCodeIndex(body);
  },
  "workspace:codeIndexSearch": async (args) => {
    const body = args?.[0] && typeof args[0] === "object" ? args[0] : {};
    return searchCodeIndex(body);
  },
  "workspace:codeIndexStatus": async () => codeIndexRuntimeStatus(),
  "workspace:codeIndexUpdateFiles": async (args) => {
    const body = args?.[0] && typeof args[0] === "object" ? args[0] : {};
    const paths = Array.isArray(body.paths) ? body.paths : [];
    return updateCodeIndexForFiles(paths);
  },
  "workspace:codeIndexEnsureHybrid": async (args) => {
    const body = args?.[0] && typeof args[0] === "object" ? args[0] : {};
    return ensureCodeIndexHybrid(body);
  },
  "host-agent:prompt": async (args) => {
    const body = args?.[0] && typeof args[0] === "object" ? args[0] : {};
    const requestId = typeof body.requestId === "string" ? body.requestId.trim() : "";
    const payload = {
      userLine: String(body.userLine || ""),
      priorMessages: Array.isArray(body.priorMessages) ? body.priorMessages : [],
      model: body.model || body.orchestratorModel,
      modelMode:
        body.modelMode === "local-mcp" || body.modelMode === "claude-code"
          ? body.modelMode
          : undefined,
      maxTurns: body.maxTurns,
      contextAppendix: typeof body.contextAppendix === "string" ? body.contextAppendix : "",
      requestId,
      sessionId: typeof body.sessionId === "string" ? body.sessionId : undefined,
      planId: typeof body.planId === "string" ? body.planId : undefined,
      allowWrites: typeof body.allowWrites === "boolean" ? body.allowWrites : undefined,
      autoApplyWrites:
        typeof body.autoApplyWrites === "boolean" ? body.autoApplyWrites : undefined,
      readOnlyTurn: Boolean(body.readOnlyTurn),
      interactionMode:
        typeof body.interactionMode === "string" ? body.interactionMode : undefined,
      systemConstraint:
        typeof body.systemConstraint === "string" ? body.systemConstraint : "",
      requireAppliedWrite: body.requireAppliedWrite === true,
      resumePendingAgentWork: body.resumePendingAgentWork === true,
      resumeExistingOnly: body.resumeExistingOnly === true,
      turnIntent: ["readonly", "write", "chat"].includes(body.turnIntent) ? body.turnIntent : undefined,
      taskPrompt: typeof body.taskPrompt === "string" ? body.taskPrompt.slice(0, 4000) : undefined,
      mcpIntentText: typeof body.mcpIntentText === "string" ? body.mcpIntentText : undefined,
      resumeState: normalizeHostResumeState(body.resumeState),
      workspaceRoot: loadWorkspace(),
      resumeTransientFailure: body.resumeTransientFailure === true,
      contextLevel:
        body.contextLevel === "agent-full" || body.contextLevel === "slim-product"
          ? body.contextLevel
          : "none",
      allowedMcpServers: Array.isArray(body.allowedMcpServers)
        ? body.allowedMcpServers.map(String).filter(Boolean)
        : undefined,
    };
    return startDurableHostAgentRun(payload, {
      onDelta: (id, chunk) => {
        broadcast("message_delta", { requestId: id, content: chunk });
      },
      onToolEvent: (id, event) => {
        broadcast("agent_tool_event", { requestId: id, event });
      },
      onState: (status) => {
        broadcast("host_agent_run_state", status);
      },
    });
  },
  "host-agent:classifyIntent": async (args) => {
    const body = args?.[0] && typeof args[0] === "object" ? args[0] : {};
    const requestId = String(body.requestId || "").trim();
    const active = requestId ? intentRequests.get(requestId) : undefined;
    if (active) return active.result;
    const controller = new AbortController();
    const result = classifyHostTurnIntent({
      requestId,
      signal: controller.signal,
      userLine: String(body.userLine || ""),
      priorMessages: Array.isArray(body.priorMessages) ? body.priorMessages : [],
      model: String(body.model || ""),
      modelMode:
        body.modelMode === "local-mcp" || body.modelMode === "claude-code"
          ? body.modelMode
          : undefined,
      interactionMode:
        body.interactionMode === "ask" ||
        body.interactionMode === "plan" ||
        body.interactionMode === "agent"
          ? body.interactionMode
          : "agent",
      hasPendingAgentWork: body.hasPendingAgentWork === true,
      hasCompletedAgentWork: body.hasCompletedAgentWork === true,
      resumableRuns: Array.isArray(body.resumableRuns) ? body.resumableRuns : [],
      proposals: Array.isArray(body.proposals)
        ? body.proposals.filter((item) => typeof item?.id === "string" && typeof item?.objective === "string")
        : [],
    });
    if (requestId) intentRequests.set(requestId, { controller, result });
    try {
      return await result;
    } catch (error) {
      if (controller.signal.aborted) return { ok: false, error: "已停止意图识别。" };
      throw error;
    } finally {
      if (requestId) intentRequests.delete(requestId);
    }
  },
  "host-agent:status": async (args) => {
    const body = args?.[0] && typeof args[0] === "object" ? args[0] : {};
    return getDurableHostAgentRunStatus(String(body.requestId || ""));
  },
  "host-agent:resolveContinuation": async (args) => {
    const sessionId = String(args?.[0]?.sessionId || "").trim();
    return resolveDurableHostContinuation(sessionId, loadWorkspace());
  },
  "host-agent:abort": async (args) => {
    const body = args?.[0] && typeof args[0] === "object" ? args[0] : {};
    const id = String(body.requestId || "");
    const source = String(body.source || "");
    if (source !== "user-stop") {
      return { ok: false, error: "拒绝无显式用户来源的任务取消请求。" };
    }
    const intentRequest = intentRequests.get(id);
    if (intentRequest) {
      intentRequest.controller.abort(new Error("已停止意图识别。"));
      return { ok: true };
    }
    return abortDurableHostAgentRun(id, { source });
  },
  "claude-code:ensureCli": async () => ensureClaudeCliInstalled(),
  "workspace:runCommand": async (args) => {
    const body = args?.[0] && typeof args[0] === "object" ? args[0] : {};
    return workspaceRunCommand(body);
  },
  "workspace:abortRunCommand": async (args) => {
    const id =
      typeof args?.[0] === "string"
        ? args[0]
        : args?.[0] && typeof args[0] === "object"
          ? String(args[0].runId || args[0].requestId || "")
          : "";
    return abortWorkspaceRunCommand(id);
  },
  "workspace:runTests": async (args) => {
    const body = args?.[0] && typeof args[0] === "object" ? args[0] : {};
    return workspaceRunTests(body);
  },
  "workspace:tsCodeFixes": async (args) => {
    const body = args?.[0] && typeof args[0] === "object" ? args[0] : {};
    return tsCodeFixesAt(body);
  },
  "workspace:tsApplyCodeFix": async (args) => {
    const body = args?.[0] && typeof args[0] === "object" ? args[0] : {};
    return tsApplyCodeFix(body);
  },
  "workspace:detectExternalLsp": async () => detectExternalLspCandidates(),
  "workspace:externalLspStatus": async () => getExternalLspStatus(),
  "workspace:pythonDefinition": async (args) => {
    const body = args?.[0] && typeof args[0] === "object" ? args[0] : {};
    return pythonDefinitionAt(body);
  },
  "workspace:pythonHover": async (args) => {
    const body = args?.[0] && typeof args[0] === "object" ? args[0] : {};
    return pythonHoverAt(body);
  },
  "workspace:pythonCompletions": async (args) => {
    const body = args?.[0] && typeof args[0] === "object" ? args[0] : {};
    return pythonCompletionsAt(body);
  },
  "workspace:pythonReferences": async (args) => {
    const body = args?.[0] && typeof args[0] === "object" ? args[0] : {};
    return pythonReferencesAt(body);
  },
  "workspace:pythonRename": async (args) => {
    const body = args?.[0] && typeof args[0] === "object" ? args[0] : {};
    return pythonRenameAt(body);
  },
  "workspace:externalLspDefinition": async (args) => {
    const body = args?.[0] && typeof args[0] === "object" ? args[0] : {};
    return externalLspDefinitionAt(body);
  },
  "workspace:externalLspHover": async (args) => {
    const body = args?.[0] && typeof args[0] === "object" ? args[0] : {};
    return externalLspHoverAt(body);
  },
  "workspace:externalLspCompletions": async (args) => {
    const body = args?.[0] && typeof args[0] === "object" ? args[0] : {};
    return externalLspCompletionsAt(body);
  },
  "workspace:externalLspReferences": async (args) => {
    const body = args?.[0] && typeof args[0] === "object" ? args[0] : {};
    return externalLspReferencesAt(body);
  },
  "workspace:externalLspRename": async (args) => {
    const body = args?.[0] && typeof args[0] === "object" ? args[0] : {};
    return externalLspRenameAt(body);
  },
  "workspace:externalLspDocumentSymbols": async (args) => {
    const body = args?.[0] && typeof args[0] === "object" ? args[0] : {};
    return externalLspDocumentSymbols(body);
  },
  "workspace:externalLspCallHierarchy": async (args) => {
    const body = args?.[0] && typeof args[0] === "object" ? args[0] : {};
    return externalLspCallHierarchyAt(body);
  },
  "workspace:getShellSnapshot": async () => shellSnapshot(),
  "workspace:getGitCommitLog": async (args) => gitCommitLog(args?.[0]?.limit),
  "workspace:getGitDiff": async () => gitDiff(),
  "workspace:getGitDiffPaths": async (args) => {
    const body = args?.[0] && typeof args[0] === "object" ? args[0] : {};
    const paths = Array.isArray(body.paths) ? body.paths : [];
    return gitDiffPaths(paths);
  },
  "workspace:getGitDiffVsBase": async (args) => {
    const body = args?.[0] && typeof args[0] === "object" ? args[0] : {};
    return gitDiffVsBase(body.base);
  },
  "workspace:gitCommit": async (args) => {
    const body = args?.[0] && typeof args[0] === "object" ? args[0] : {};
    return gitCommitWorkspace({
      message: body.message,
      stageAll: body.stageAll !== false,
    });
  },
  "workspace:gitDiscardFile": async (args) => {
    const body = args?.[0] && typeof args[0] === "object" ? args[0] : {};
    const rel =
      typeof body.path === "string"
        ? body.path
        : typeof args?.[0] === "string"
          ? args[0]
          : "";
    return gitDiscardWorkspaceFile(rel);
  },
  "workspace:restoreAgentCheckpoint": async (args) => {
    const body = args?.[0] && typeof args[0] === "object" ? args[0] : {};
    const id = String(body.id || "").trim();
    if (!id) return { ok: false, restored: [], failed: [], error: "缺少文件恢复检查点 ID" };
    try {
      const checkpoint = loadWorkspaceCheckpoint(PROJECT_DATA_DIR, id);
      const activeWorkspace = loadWorkspace();
      if (
        !activeWorkspace ||
        path.resolve(String(checkpoint.workspaceRoot || "")) !== path.resolve(activeWorkspace)
      ) {
        return {
          ok: false,
          restored: [],
          failed: [],
          error: "检查点不属于当前工作区，已拒绝恢复",
        };
      }
      const requested = Array.isArray(body.paths)
        ? new Set(body.paths.map((item) => String(item || "").replace(/\\/g, "/")).filter(Boolean))
        : null;
      const selected = requested?.size
        ? {
            ...checkpoint,
            changes: checkpoint.changes.filter((change) => requested.has(change.path)),
          }
        : checkpoint;
      if (!selected.changes.length) {
        return { ok: false, restored: [], failed: [], error: "检查点中没有匹配的文件" };
      }
      const result = restoreWorkspaceCheckpoint(selected);
      if (result.restored.length) {
        try { await updateCodeIndexForFiles(result.restored); } catch { /* 下一次检索会重建 */ }
        markGraphifyNeedsUpdate(result.restored);
        broadcast("workspace:changed", { workspace: activeWorkspace, paths: result.restored });
      }
      return {
        ok: result.failed.length === 0,
        restored: result.restored,
        failed: result.failed,
        error: result.failed.length
          ? `${result.failed.length} 个文件发生变化或无法恢复，请检查当前磁盘状态。`
          : null,
      };
    } catch (error) {
      return {
        ok: false,
        restored: [],
        failed: [],
        error: error instanceof Error ? error.message : String(error),
      };
    }
  },
  "workspace:gitRemoteSync": async (args) => {
    const body = args?.[0] && typeof args[0] === "object" ? args[0] : {};
    return gitRemoteSync(body.action);
  },

  "chat-settings:get": async () => loadChatSettings(),
  "chat-settings:save": async (args) => {
    const next = saveChatSettings(args?.[0]);
    broadcast("chat-settings:changed", {});
    return next;
  },

  "ui-prefs:get": async () => ({ ok: true, prefs: loadUiPrefs() }),
  "ui-prefs:save": async (args) => {
    const prefs = saveUiPrefs(args?.[0] || {});
    broadcast("chat-settings:changed", {});
    return { ok: true, prefs };
  },

  "project-db:info": async () => ({ ok: true, ...getProjectDbInfo() }),

  "chat-sessions:get": async () => loadChatSessions(),
  "chat-sessions:save": async (args) => {
    const body = args?.[0] || {};
    // 冻结 costUsd：将当前单价写入每条有 usage 但无 costUsd 的消息
    const settings = loadChatSettings();
    const tokenPricing = settings.tokenPricing || {};
    if (Array.isArray(body.sessions)) {
      for (const sess of body.sessions) {
        if (!Array.isArray(sess.history)) continue;
        for (const msg of sess.history) {
          const u = msg?.usage;
          if (!u || typeof u !== "object") continue;
          if (typeof u.costUsd === "number") continue; // 已冻结
          const modelId = String(msg.modelId || sess.modelId || "").trim();
          if (modelId) {
            u.costUsd = estimateUsageCostUsd(u, modelId, tokenPricing);
          }
        }
      }
    }
    const r = saveChatSessions(body);
    if (r.ok) broadcast("chat-sessions:changed", body);
    return r;
  },

  "usage:getSummary": async (args) => {
    const body = args?.[0] || {};
    const settings = loadChatSettings();
    const startMs = Number(body.startMs) > 0 ? Number(body.startMs) : 0;
    const endMs = Number(body.endMs) > 0 ? Number(body.endMs) : Date.now();
    let data = usageStats.getUsageSummary({ startMs, endMs });

    // 注册表为空或数据全零 → 从当前会话现场重建（避免每次保存都要硬编码调用）
    const isEmpty =
      !data ||
      !data.lastBuiltAt ||
      !data.summary ||
      (data.summary.apiTurns === 0 &&
        data.summary.msgUser === 0 &&
        data.summary.msgAssistant === 0);
    if (isEmpty) {
      const sess = loadChatSessions();
      if (sess.sessions?.length) {
        usageStats.rebuildFromSessions(sess.sessions || [], {
          tokenPricing: settings.tokenPricing || {},
          cloudModelCatalog: settings.cloudModelCatalog || [],
        });
        data = usageStats.getUsageSummary({ startMs, endMs });
      }
    }

    const claude = aggregateClaudeProjectUsage({
      workspacePath: null,
      startMs,
      endMs,
      tokenPricing: settings.tokenPricing || {},
    });
    const sessionCloud = data.summary?.sessionCloudCostUsd ?? 0;
    const cliCloud = claude.costUsd ?? 0;
    const cloudCostUsd = cliCloud + sessionCloud;
    const cloudTotalTok = Math.max(
      claude.totalTokens ?? 0,
      data.summary?.cloudTotalTok ?? 0,
    );
    const summary = {
      ...(data.summary || {}),
      cloudCostUsd,
      cliCostUsd: cliCloud,
      sessionCloudCostUsd: sessionCloud,
      localCostUsd: 0,
      cloudTotalTok,
      cloudTurns: Math.max(claude.turns ?? 0, data.summary?.cloudTurns ?? 0),
      cloudCostFormatted: formatUsd(cloudCostUsd),
      localCostFormatted: formatUsd(0),
    };
    return {
      ok: true,
      ...data,
      summary,
      claudeUsage: {
        inputTokens: claude.inputTokens,
        outputTokens: claude.outputTokens,
        totalTokens: claude.totalTokens,
        turns: claude.turns,
        costUsd: cliCloud,
        costUsdFormatted: formatUsd(cliCloud),
      },
    };
  },

  "usage:rebuild": async () => {
    const sess = loadChatSessions();
    const settings = loadChatSettings();
    const reg = usageStats.rebuildFromSessions(sess.sessions || [], {
      tokenPricing: settings.tokenPricing || {},
      cloudModelCatalog: settings.cloudModelCatalog || [],
    });
    return { ok: true, lastBuiltAt: reg.lastBuiltAt ?? null };
  },

  "claude-code:prompt": async (args) => {
    const p = args?.[0] || {};
    const requestId = typeof p.requestId === "string" ? p.requestId.trim() : "";
    const attachmentCount = Math.max(0, Number(p.attachmentCount) || 0);
    const attachments = Array.isArray(p.attachments) ? p.attachments : [];
    const timeoutMs =
      typeof p.timeoutMs === "number" && p.timeoutMs >= 0
        ? p.timeoutMs
        : undefined;
    const opts = {
      prompt: p.prompt,
      model: p.model,
      requestId: p.requestId,
      timeoutMs,
      attachmentCount: attachmentCount || attachments.length,
      attachments,
      claudeSessionId: p.claudeSessionId,
      sessionName: p.sessionName,
      isNewClaudeSession: p.isNewClaudeSession,
      permissionMode: p.permissionMode,
      onDelta: requestId
        ? (chunk) => {
            broadcast("message_delta", { requestId, content: chunk });
          }
        : undefined,
      onToolEvent: requestId
        ? (event) => {
            broadcast("agent_tool_event", { requestId, event });
          }
        : undefined,
    };
    // 瞬态失败自动退避重试（timeout / rate_limit / network）
    let attempts = 0;
    let last;
    for (;;) {
      attempts += 1;
      last = await runClaudeCodePrint(opts);
      if (last?.ok || last?.aborted) return last;
      const kind = classifyChainError(last?.error || "");
      if (!shouldRetry(kind) || isMaxRetries(attempts)) {
        if (attempts > 1 && last && typeof last === "object") {
          return { ...last, retries: attempts - 1, errorKind: kind };
        }
        return last;
      }
      await new Promise((r) => setTimeout(r, retryDelayMs(attempts)));
      // 重试时沿用同一 session，勿当新会话
      opts.isNewClaudeSession = false;
    }
  },

  "claude-code:abort": async (args) => abortClaudeCode(args?.[0]),

  "claude-code:listModels": async (args) => {
    const settings = loadChatSettings();
    const fetchRemote = args?.[0]?.fetchRemote !== false;
    try {
      const pool = await cloudProviders.collectCloudModelPool({
        aliases: CLAUDE_CODE_MODEL_ALIASES,
        settings,
        fetchRemote,
      });
      const env = readGlobalClaudeEnv();
      for (const k of [
        "ANTHROPIC_DEFAULT_SONNET_MODEL",
        "ANTHROPIC_DEFAULT_OPUS_MODEL",
        "ANTHROPIC_DEFAULT_HAIKU_MODEL",
      ]) {
        const m = String(env[k] || "").trim();
        if (m && m !== "#") pool.models.push(m);
      }
      const models = await cloudProviders.filterCloudModelList(
        [...new Set(pool.models)].filter((m) => m && m !== "#"),
        settings,
      );
      if (models.length) {
        const nextCatalog = await cloudProviders.filterCloudModelList(
          [...new Set(models)],
          settings,
        );
        if (
          JSON.stringify(settings.cloudModelCatalog || []) !==
          JSON.stringify(nextCatalog)
        ) {
          saveChatSettings({ ...settings, cloudModelCatalog: nextCatalog });
        }
      }
      return {
        ok: true,
        models: models.length ? models : [...CLAUDE_CODE_MODEL_ALIASES],
        providers: pool.providers,
        remoteModels: pool.remoteModels,
      };
    } catch (e) {
      const env = readGlobalClaudeEnv();
      const fromEnv = [
        env.ANTHROPIC_DEFAULT_SONNET_MODEL,
        env.ANTHROPIC_DEFAULT_OPUS_MODEL,
        env.ANTHROPIC_DEFAULT_HAIKU_MODEL,
      ]
        .map((m) => String(m || "").trim())
        .filter((m) => m && m !== "#");
      const models = await cloudProviders.filterCloudModelList(
        [
          ...new Set([
            ...CLAUDE_CODE_MODEL_ALIASES,
            ...fromEnv,
            ...(settings.cloudModelCatalog || []),
            String(settings.model || "").trim(),
          ]),
        ].filter((m) => m && m !== "#"),
        settings,
      );
      return {
        ok: true,
        models: models.length ? models : [...CLAUDE_CODE_MODEL_ALIASES],
        error: e?.message || String(e),
      };
    }
  },

  "claude-code:cliStatus": async () => claudeCliStatus(),

  "claude-code:doctor": async () => runClaudeDoctor(),

  "cloud-direct:prompt": async (args) => {
    const p = args?.[0] || {};
    const requestId = typeof p.requestId === "string" ? p.requestId.trim() : "";
    const result = await cloudDirect.directPrompt({
      prompt: p.prompt,
      model: p.model,
      requestId,
      timeoutMs: p.timeoutMs,
      onDelta: requestId
        ? (chunk) => {
            broadcast("message_delta", { requestId, content: chunk });
          }
        : undefined,
    });
    return result;
  },

  "cloud-direct:abort": async (args) => {
    const body = args?.[0] || {};
    return cloudDirect.directAbort(body?.requestId);
  },

  "claude-projects:listRecent": async (args) => {
    const body = args?.[0] || {};
    const workspace =
      typeof body.workspacePath === "string"
        ? body.workspacePath
        : loadWorkspace();
    const limit = Number(body.limit) > 0 ? Number(body.limit) : 12;
    const sessions = listRecentClaudeProjectSessions({
      workspacePath: workspace,
      limit,
    });
    return { ok: true, sessions };
  },

  "claude-projects:usageSummary": async (args) => {
    const body = args?.[0] || {};
    const settings = loadChatSettings();
    const workspace =
      typeof body.workspacePath === "string"
        ? body.workspacePath
        : loadWorkspace();
    const startMs = Number(body.startMs) > 0 ? Number(body.startMs) : 0;
    const endMs = Number(body.endMs) > 0 ? Number(body.endMs) : Date.now();
    const agg = aggregateClaudeProjectUsage({
      workspacePath: workspace,
      startMs,
      endMs,
      tokenPricing: settings.tokenPricing || {},
    });
    return {
      ok: true,
      ...agg,
      costUsdFormatted: formatUsd(agg.costUsd),
    };
  },

  "mcp:healthCheckAll": async () => {
    const configPath = mcpConfigPathFromSettings();
    const result = await checkAllMcpServersAndPersist(configPath);
    if (result.ok) {
      broadcast("mcp-health:changed", {
        configPath: result.path,
        okCount: result.okCount,
        total: result.total,
      });
    }
    return result;
  },

  "mcp:healthCheckOne": async (args) => {
    const name = String(args?.[0]?.name || "").trim();
    if (!name) return { ok: false, error: "缺少 name" };
    const configPath = mcpConfigPathFromSettings();
    const result = await checkOneMcpServerAndPersist(configPath, name);
    if (result.ok && result.server) {
      broadcast("mcp-health:changed", {
        configPath: resolvedMcpConfigFile(configPath).path,
        name,
      });
    }
    return result;
  },

  "mcp:getHealthSnapshot": async () => {
    const configPath = mcpConfigPathFromSettings();
    const read = resolvedMcpConfigFile(configPath);
    if (!read.ok)
      return {
        ok: false,
        error: read.error,
        snapshot: null,
        configPath: read.path ?? null,
      };
    const snapshot = loadMcpHealthSnapshot(read.path);
    return {
      ok: true,
      configPath: read.path,
      snapshot,
      toolResults: loadMcpToolResults(read.path),
      missing: read.missing === true,
    };
  },

  "claude-code:chooseCliExecutable": async () => ({
    ok: true,
    path: loadChatSettings().claudeCliPath || "",
  }),

  "claude-code:restartDesktop": async () => ({ ok: true }),

  /** 从 Web 预览启动 Electron：browserHostOnly 仅后台内嵌浏览器，不打开桌面窗口 */
  "shell:launchDesktopApp": async (args) => {
    const body = args?.[0] && typeof args[0] === "object" ? args[0] : {};
    const browserUrl = typeof body.browserUrl === "string" ? body.browserUrl.trim() : "";
    const browserHostOnly =
      body.browserHostOnly === true || body.mode === "browser-host";
    if (browserUrl) {
      ensureProjectDataDir();
      const pendingPath = path.join(PROJECT_DATA_DIR, "pending-desktop-browser.json");
      fs.writeFileSync(
        pendingPath,
        JSON.stringify({ url: browserUrl, at: Date.now() }),
        "utf8",
      );
      broadcast("desktop:openBrowser", { url: browserUrl });
    }

    const { spawn, execFile } = await import("node:child_process");
    // 打包版的 Bridge 本身就跑在应用可执行文件里：直接拉起同一可执行文件，
    // 不能再走仓库 desktop/node_modules/.bin/electron（那是开发态路径）。
    if (IS_PACKAGED_RUNTIME) {
      const env = {
        ...process.env,
        CLAUDE_ORCHESTRATOR_BROWSER_HOST_ONLY: browserHostOnly ? "1" : "",
      };
      // Bridge 进程带着 ELECTRON_RUN_AS_NODE=1；不清掉会以纯 Node 启动并立刻退出
      delete env.ELECTRON_RUN_AS_NODE;
      try {
        const child = spawn(process.execPath, [], {
          cwd: path.dirname(process.execPath),
          detached: true,
          stdio: "ignore",
          env,
        });
        child.unref();
        return { ok: true };
      } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : String(e) };
      }
    }
    const electronBin = path.join(PROJECT_ROOT, "desktop/node_modules/.bin/electron");
    const desktopDir = path.join(PROJECT_ROOT, "desktop");
    if (!fs.existsSync(electronBin)) {
      return { ok: false, error: "未安装 desktop 依赖，请运行 npm run desktop:install" };
    }
    try {
      const child = spawn(electronBin, ["."], {
        cwd: desktopDir,
        detached: true,
        stdio: "ignore",
        env: {
          ...process.env,
          CLAUDE_ORCHESTRATOR_BROWSER_HOST_ONLY: browserHostOnly ? "1" : "",
        },
      });
      child.unref();
      if (!browserHostOnly && process.platform === "darwin") {
        setTimeout(() => {
          execFile(
            "osascript",
            [
              "-e",
              'tell application "System Events" to set frontmost of first process whose name is "Electron" or name is "DPKGS Workbench" or name is "Claude Orchestrator" to true',
            ],
            () => {},
          );
        }, 1200);
      }
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  },

  /** Electron 启动时读取并清除待打开的浏览器 URL */
  "shell:consumePendingDesktopBrowser": async () => {
    ensureProjectDataDir();
    const pendingPath = path.join(PROJECT_DATA_DIR, "pending-desktop-browser.json");
    if (!fs.existsSync(pendingPath)) return { ok: true, url: null };
    try {
      const raw = JSON.parse(fs.readFileSync(pendingPath, "utf8"));
      fs.unlinkSync(pendingPath);
      const url = typeof raw?.url === "string" ? raw.url.trim() : "";
      return { ok: true, url: url || null };
    } catch {
      try {
        fs.unlinkSync(pendingPath);
      } catch {
        /* ignore */
      }
      return { ok: true, url: null };
    }
  },

  "workbench-git:status": async () => getWorkbenchGitStatus(),

  "workbench-git:checkUpstream": async (args) => {
    const body = args?.[0] && typeof args[0] === "object" ? args[0] : {};
    return checkUpstreamUpdates({
      upstreamGithubRepo: body.upstreamGithubRepo,
    });
  },

  "workbench-git:pullUpstream": async (args) => {
    const body = args?.[0] && typeof args[0] === "object" ? args[0] : {};
    const r = await pullClaudeCodeFromGithub({
      upstreamGithubRepo: body.upstreamGithubRepo,
    });
    return r;
  },

  "workbench-git:pullPersonal": async (args) => {
    const body = args?.[0] && typeof args[0] === "object" ? args[0] : {};
    const r = await pullFromPersonalGithub({
      personalGithubRepo: body.personalGithubRepo,
    });
    if (r.ok && r.deployed?.ok) {
      broadcast("orchestration:chain-status", { kind: "registry-changed" });
      broadcast("mcp-health:changed", {
        configPath: resolvedMcpConfigFile().path,
      });
    }
    return r;
  },

  "workbench-git:deployPersonal": async (args) => {
    const body = args?.[0] && typeof args[0] === "object" ? args[0] : {};
    const r = deployPersonalGithubArtifacts(body);
    if (r.ok) {
      broadcast("orchestration:chain-status", { kind: "registry-changed" });
      broadcast("mcp-health:changed", {
        configPath: resolvedMcpConfigFile().path,
      });
    }
    return r;
  },

  "workbench-git:pushPersonal": async (args) => {
    const body = args?.[0] && typeof args[0] === "object" ? args[0] : {};
    return pushClaudeCodeToPersonalGithub({
      reason: body.reason,
      message: body.message,
      personalGithubRepo: body.personalGithubRepo,
    });
  },

  "workbench-git:saveGithubSettings": async (args) => {
    const body = args?.[0] && typeof args[0] === "object" ? args[0] : {};
    savePersonalGithubSettings(body);
    broadcast("chat-settings:changed", {});
    return { ok: true };
  },

  "workbench-git:commitBranch": async (args) => {
    const body = args?.[0] && typeof args[0] === "object" ? args[0] : {};
    return commitCurrentBranch({ reason: body.reason });
  },

  "ollama:listModels": async (args) => {
    const base = String(args?.[0] || "http://127.0.0.1:11434").replace(
      /\/$/,
      "",
    );
    const { listOllamaModelsWithCapabilities } = await import(
      "./model-capabilities.mjs"
    );
    const r = await listOllamaModelsWithCapabilities(base, { refreshShow: true });
    if (!r.ok) return { ok: false, error: r.error };
    // models: string[] 保持旧前端兼容；modelDetails 带能力
    return {
      ok: true,
      models: r.names || [],
      modelDetails: r.models || [],
    };
  },

  "models:capabilities": async (args) => {
    const {
      assertModelCanRun,
      resolveModelCapabilities,
      listOllamaModelsWithCapabilities,
    } = await import("./model-capabilities.mjs");
    const payload = args?.[0] && typeof args[0] === "object" ? args[0] : {};
    const settings = loadChatSettings();
    const action = String(payload.action || "get").trim();
    if (action === "refreshLocal") {
      const base = String(
        payload.ollamaBase || settings.ollamaBase || "http://127.0.0.1:11434",
      ).replace(/\/$/, "");
      const r = await listOllamaModelsWithCapabilities(base, {
        refreshShow: true,
      });
      return r.ok
        ? { ok: true, models: r.models || [], names: r.names || [] }
        : { ok: false, error: r.error };
    }
    if (action === "assert") {
      return assertModelCanRun({
        modelId: String(payload.modelId || ""),
        pool: payload.pool === "cloud" ? "cloud" : "local",
        needsTools: Boolean(payload.needsTools),
        needsVision: Boolean(payload.needsVision),
        settings,
        providerName: String(payload.providerName || ""),
        ollamaBase: String(payload.ollamaBase || settings.ollamaBase || ""),
      });
    }
    const modelId = String(payload.modelId || "").trim();
    if (!modelId || action === "snapshot") {
      const base = String(
        payload.ollamaBase || settings.ollamaBase || "http://127.0.0.1:11434",
      ).replace(/\/$/, "");
      // 刷新本地缓存后再快照
      await listOllamaModelsWithCapabilities(base, { refreshShow: true });
      /** @type {import('./model-capabilities.mjs').ModelCapabilityRecord[]} */
      const records = [];
      for (const id of settings.chatEnabledLocalModels || []) {
        const record = await resolveModelCapabilities({
          modelId: id,
          pool: "local",
          settings,
          ollamaBase: base,
        });
        records.push(record);
      }
      for (const id of settings.cloudModelCatalog || []) {
        let providerName = "";
        try {
          const resolved = cloudProviders.resolveEnvForModel(id);
          providerName = String(resolved?.providerName || "");
        } catch {
          /* ignore */
        }
        const record = await resolveModelCapabilities({
          modelId: id,
          pool: "cloud",
          settings,
          providerName,
        });
        records.push(record);
      }
      // Claude Code 别名
      for (const id of CLAUDE_CODE_MODEL_ALIASES) {
        const record = await resolveModelCapabilities({
          modelId: id,
          pool: "cloud",
          settings,
          providerName: "Anthropic",
        });
        records.push(record);
      }
      return {
        ok: true,
        models: records,
        overrides: settings.modelCapabilityOverrides || {},
      };
    }
    const record = await resolveModelCapabilities({
      modelId,
      pool: payload.pool === "cloud" ? "cloud" : "local",
      settings,
      providerName: String(payload.providerName || ""),
      ollamaBase: String(payload.ollamaBase || settings.ollamaBase || ""),
    });
    return { ok: true, record };
  },

  "system:localWallClock": async () => {
    const now = new Date();
    const tz = process.env.LOCAL_TIME_TZ || "Asia/Shanghai";
    const full = now
      .toLocaleString("sv-SE", { timeZone: tz })
      .replace("T", " ");
    return { ok: true, full, timezone: tz, timestamp: now.getTime() };
  },

  "shell:openExternal": async (args) => {
    const url = String(args?.[0] || "");
    if (url) {
      try {
        const parsed = new URL(url);
        // 只允许安全协议
        if (!["https:", "http:", "mailto:"].includes(parsed.protocol)) {
          return { ok: false, error: "不支持的协议" };
        }
      } catch {
        return { ok: false, error: "URL 格式无效" };
      }
      const { execFile } = await import("node:child_process");
      execFile("open", [url]);
    }
    return { ok: true };
  },

  /** 轻量级文件存在性检查（仅 stat，不读内容） */
  "workspace:fileStat": async (args) => {
    const rel = String(args?.[0] || "").replace(/^[/\\]+/, "");
    const wd = loadWorkspace();
    if (!wd || !rel || rel.includes("..")) {
      return { ok: false, exists: false, error: "无效路径或未选择工作区" };
    }
    let root;
    try { root = path.resolve(fs.realpathSync(wd)); } catch { return { ok: false, exists: false, error: "工作区路径无效" }; }
    const abs = path.resolve(root, rel);
    if (!abs.startsWith(root + path.sep) && abs !== root) {
      return { ok: false, exists: false, error: "路径越界" };
    }
    try {
      const stat = fs.statSync(abs);
      return { ok: true, exists: stat.isFile(), size: stat.isFile() ? stat.size : 0 };
    } catch (e) {
      // ENOENT（文件不存在）是正常预期，不记录日志
      if (e?.code !== "ENOENT") {
        console.warn("[handlers] fileStat 失败", e?.message || e);
      }
      return { ok: true, exists: false, size: 0 };
    }
  },

  /** AST 更新结构索引并导出 HTML（需本机 graphify） */
  "workspace:buildGraph": async (args) => args?.[0]?.exportHtml === false
    ? updateWorkspaceGraphAst()
    : buildWorkspaceGraph(),

  /** 生成状态着色图 HTML */
  "workspace:buildStatusViz": async () => {
    const wd = loadWorkspace();
    if (!wd) return { ok: false, error: "未选择工作区" };
    try {
      const { buildStatusHtml } = await import(path.join(__dirname, "vendor", "cad", "build-status-viz.js"));
      const r = buildStatusHtml(wd);
      return r;
    } catch (e) {
      return { ok: false, error: `生成状态可视化失败：${e?.message || e}` };
    }
  },

  /** 读取节点状态统计数据 */
  "workspace:nodeStatus": async () => {
    const wd = loadWorkspace();
    if (!wd) return { ok: false, error: "未选择工作区" };
    try {
      const { getStatusCounts } = await import(path.join(__dirname, "vendor", "cad", "node-status-tracker.js"));
      const counts = getStatusCounts(wd);
      return { ok: true, counts };
    } catch (e) {
      return { ok: false, error: `读取节点状态失败：${e?.message || e}` };
    }
  },

  "claudeConfig:bundledMcpCommandLines": async () => ({
    ok: true,
    lines: bundledMcpPresetCommandLines(),
  }),

  "claudeConfig:readJson": async (args) => {
    const name = args?.[0];
    if (name !== "mcp.json" && name !== "settings.json") {
      return { ok: false, error: "unsupported config" };
    }
    if (name === "settings.json") {
      const p = path.join(os.homedir(), ".claude", name);
      try {
        if (!fs.existsSync(p)) return { ok: true, missing: true, raw: null };
        const raw = fs.readFileSync(p, "utf8");
        return { ok: true, data: JSON.parse(raw), raw, path: p };
      } catch (e) {
        return { ok: false, error: e.message };
      }
    }
    const settings = loadChatSettings();
    const customPath = settings.mcpConfigAbsolutePath?.trim() || "";
    const read = readMcpConfigFile(customPath);
    if (!read.ok) return { ok: false, error: read.error };
    if (read.missing)
      return { ok: true, missing: true, raw: null, path: read.path };
    return {
      ok: true,
      data: read.data,
      raw: read.raw,
      path: read.path,
      repaired: read.repaired === true,
      repairs: read.repairs ?? [],
      homeDir: os.homedir(),
    };
  },

  "claudeConfig:upsertMcpServer": async (args) => {
    const body = args?.[0] || {};
    const built = buildMcpServerConfig(body);
    if (!built.ok) return built;
    const settings = loadChatSettings();
    const customPath = settings.mcpConfigAbsolutePath?.trim() || "";
    return upsertMcpServer(customPath, body.name, built.config);
  },

  "claudeConfig:removeMcpServer": async (args) => {
    const name = String(args?.[0]?.name || "").trim();
    if (!name) return { ok: false, error: "缺少 name" };
    const settings = loadChatSettings();
    const customPath = settings.mcpConfigAbsolutePath?.trim() || "";
    return removeMcpServer(customPath, name);
  },

  "claudeConfig:setMcpServerEnabled": async (args) => {
    const body = args?.[0] || {};
    const name = String(body.name || "").trim();
    if (!name) return { ok: false, error: "缺少 name" };
    const settings = loadChatSettings();
    const customPath = settings.mcpConfigAbsolutePath?.trim() || "";
    return setMcpServerEnabled(customPath, name, body.enabled !== false);
  },

  /** 探测当前工作区 .mcp.json（有服务器才 present；不写入） */
  "claudeConfig:peekWorkspaceMcp": async () => {
    const wd = loadWorkspace();
    return peekWorkspaceMcpJson(wd);
  },

  /** 显式把工作区 .mcp.json 合并进本机 MCP 配置 */
  "claudeConfig:importWorkspaceMcp": async () => {
    const wd = loadWorkspace();
    if (!wd) return { ok: false, imported: 0, error: "未选择工作区" };
    const settings = loadChatSettings();
    const customPath = settings.mcpConfigAbsolutePath?.trim() || "";
    return importMcpFromWorkspace(wd, customPath);
  },

  "dialog:chooseReferenceFiles": async (args) => {
    const opts = args?.[0] && typeof args[0] === "object" ? args[0] : {};
    return pickReferenceFilesNative(opts);
  },

  /** 读取本机绝对路径文本（附件注入）；单文件上限 200KB */
  "files:readTextPaths": async (args) => {
    const MAX = 200 * 1024;
    const raw = args?.[0];
    const paths = Array.isArray(raw)
      ? raw
      : Array.isArray(raw?.paths)
        ? raw.paths
        : [];
    const items = [];
    const errors = [];
    for (const p of paths) {
      const abs = String(p || "").trim();
      if (!abs) continue;
      try {
        if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
          errors.push(`${abs}: 不是文件`);
          continue;
        }
        const st = fs.statSync(abs);
        if (st.size > MAX) {
          errors.push(`${abs}: 超过 200KB`);
          continue;
        }
        const buf = fs.readFileSync(abs);
        if (buf.includes(0)) {
          errors.push(`${abs}: 二进制文件`);
          continue;
        }
        const name = path.basename(abs);
        items.push({ path: abs, name, content: buf.toString("utf8") });
      } catch (e) {
        errors.push(`${abs}: ${e.message || e}`);
      }
    }
    return { ok: errors.length === 0 || items.length > 0, items, errors };
  },

  "cloud-providers:status": async () => ({
    ok: true,
    configured: cloudProviders.providersConfigured(),
    storage: "workbench-kv",
  }),

  "cloud-providers:providerNeedsCcr": async (args) => {
    try {
      const providerName = args?.[0]?.name || args?.[0]?.providerName || "";
      const result = cloudProviders.providerNeedsCcrProxy(providerName);
      return { ok: true, ...result };
    } catch (e) {
      return {
        ok: false,
        error: e.message,
        needsCcr: false,
        ccrEndpoint: "",
        reason: "",
      };
    }
  },

  "cloud-providers:listKnownProviders": async () => {
    try {
      const providers = cloudProviders.listKnownProviders();
      return { ok: true, providers };
    } catch (e) {
      return { ok: false, error: e.message, providers: [] };
    }
  },

  "cloud-providers:listProviders": async () => {
    try {
      const settings = loadChatSettings();
      const providers = cloudProviders.filterProvidersForCatalog(
        cloudProviders.listProviders(),
        settings,
      );
      return { ok: true, providers };
    } catch (e) {
      return { ok: false, error: e?.message || String(e), providers: [] };
    }
  },

  "cloud-providers:getModelPools": async () => {
    try {
      const settings = loadChatSettings({ persistMigrations: false });
      const pools = await cloudProviders.buildModelPoolsInstalled(settings);
      return { ok: true, ...pools };
    } catch (e) {
      return {
        ok: false,
        error: normalizeRpcErrorMessage(e?.message || String(e)),
        chat: { cloudModels: [], localModels: [] },
        configured: { cloudModels: [], localModels: [] },
        invokableProviderIds: [],
        catalogProviderIds: [],
      };
    }
  },

  "cloud-providers:upsertProvider": async (args) => {
    try {
      const body = args?.[0] || {};
      const result = cloudProviders.upsertProvider(body);
      if (result.ok && result.providerId) {
        const settings = loadChatSettings();
        const nextCatalog = [
          ...new Set([
            ...(settings.cloudProviderCatalog || []),
            result.providerId,
          ]),
        ];
        // 首供应商自动启用聊天
        const currEnabled = settings.chatEnabledCloudProviders || [];
        const nextEnabled = currEnabled.length
          ? currEnabled
          : [result.providerId];
        // 保存后重建 tokenPricing 表（覆盖所有供应商的模型 × 单价）
        const allProviders = cloudProviders.listProviders();
        const tokenPricing =
          cloudProviders.buildTokenPricingFromProviders(allProviders);
        saveChatSettings({
          ...settings,
          cloudProviderCatalog: nextCatalog,
          chatEnabledCloudProviders: nextEnabled,
          tokenPricing,
        });
        const afterUpsert = loadChatSettings();
        const sanitizedUpsert = cloudProviders.sanitizeChatModelState(afterUpsert);
        if (sanitizedUpsert.changed) saveChatSettings(sanitizedUpsert.settings);
        const providerName = String(body.name || "").trim();
        if (providerName && result.provider) {
          // CCR 同步已移除
        }
      }
      if (body.syncWorkbench !== false) {
        try {
          cloudProviders.syncProvidersToWorkbench({
            loadChatSettings,
            saveChatSettings,
            loadChatSessions,
            saveChatSessions,
          });
        } catch (e) {
          console.warn("[handlers] 云供应商同步失败", e?.message || e);
          /* 供应商已写入，同步可稍后手动 */
        }
      }
      broadcast("chat-settings:changed", {});
      return result;
    } catch (e) {
      return { ok: false, error: e?.message || String(e) };
    }
  },

  "cloud-providers:deleteProvider": async (args) => {
    try {
      const providerId = args?.[0]?.providerId;
      const result = cloudProviders.deleteProvider(providerId);
      if (result.ok && result.providerId) {
        const settings = loadChatSettings();
        const nextCatalog = (settings.cloudProviderCatalog || []).filter(
          (id) => id !== result.providerId,
        );
        const nextChatEnabled = (
          settings.chatEnabledCloudProviders || []
        ).filter((id) => id !== result.providerId);
        const allProviders = cloudProviders.listProviders();
        const tokenPricing =
          cloudProviders.buildTokenPricingFromProviders(allProviders);
        saveChatSettings({
          ...settings,
          cloudProviderCatalog: nextCatalog,
          chatEnabledCloudProviders: nextChatEnabled,
          tokenPricing,
        });
        const afterDelete = loadChatSettings();
        const sanitizedDelete = cloudProviders.sanitizeChatModelState(afterDelete);
        if (sanitizedDelete.changed) saveChatSettings(sanitizedDelete.settings);
      }
      broadcast("chat-settings:changed", {});
      return result;
    } catch (e) {
      return { ok: false, error: e?.message || String(e) };
    }
  },

  "cloud-providers:setCurrentProvider": async (args) => {
    try {
      const body = args?.[0] || {};
      const r = cloudProviders.setCurrentProvider(body.providerId, body.model);
      if (body.syncWorkbench !== false) {
        cloudProviders.syncProvidersToWorkbench({
          loadChatSettings,
          saveChatSettings,
          loadChatSessions,
          saveChatSessions,
        });
      }
      broadcast("chat-settings:changed", {});
      return { ok: true, ...r };
    } catch (e) {
      return { ok: false, error: e?.message || String(e) };
    }
  },

  "cloud-providers:syncWorkbench": async () => {
    try {
      const r = await cloudProviders.syncProvidersToWorkbench({
        loadChatSettings,
        saveChatSettings,
        loadChatSessions,
        saveChatSessions,
      });
      broadcast("chat-settings:changed", {});
      return r;
    } catch (e) {
      return { ok: false, error: e?.message || String(e) };
    }
  },

  "cloud-providers:fetchProviderModels": async (args) => {
    const body = args?.[0] || {};
    try {
      const r = await cloudProviders.fetchProviderModels({
        providerName: body.providerName || body.name,
        endpoint: body.endpoint,
        apiKey: body.apiKey,
      });
      return {
        ok: r.ok,
        models: r.models,
        error: r.error,
        defaultInputPrice: r.defaultInputPrice,
        defaultOutputPrice: r.defaultOutputPrice,
        defaultCurrency: r.defaultCurrency,
      };
    } catch (e) {
      return { ok: false, error: e?.message || String(e), models: [] };
    }
  },

  "default-model-pricing:get": async () => {
    return getDefaultModelPricing();
  },

  "cloud-providers:refreshCloudModels": async (args) => {
    try {
      const settings = loadChatSettings();
      const fetchRemote = args?.[0]?.fetchRemote !== false;
      const pool = await cloudProviders.collectCloudModelPool({
        aliases: CLAUDE_CODE_MODEL_ALIASES,
        settings,
        fetchRemote,
      });
      const nextCatalog = await cloudProviders.filterCloudModelList(
        pool.models,
        settings,
      );
      saveChatSettings({ ...settings, cloudModelCatalog: nextCatalog });
      broadcast("chat-settings:changed", {});
      return {
        ok: true,
        models: pool.models,
        remoteModels: pool.remoteModels,
        providers: pool.providers,
        cloudModelCatalog: nextCatalog,
      };
    } catch (e) {
      return { ok: false, error: e?.message || String(e) };
    }
  },

  ...cadBridge.createHandlers(),

  "env:deployCheck": async () => {
    const { deployCheck } = await import("./env-deploy.mjs");
    return deployCheck();
  },

  "env:deployInstall": async () => {
    const { deployInstall } = await import("./env-deploy.mjs");
    return deployInstall();
  },

  "env:deployVerify": async () => {
    const { deployVerify } = await import("./env-deploy.mjs");
    return deployVerify();
  },

  "workbenchBrowser:capabilities": async () => {
    const { getWorkbenchBrowserCapabilities } = await import("./workbench-browser-native.mjs");
    return getWorkbenchBrowserCapabilities();
  },

  "embedded-browser:ping": async () => {
    const { dispatchEmbeddedBrowser } = await import("./workbench-browser-native.mjs");
    return dispatchEmbeddedBrowser("ping", []);
  },

  "embedded-browser:create": async (args) => {
    const { dispatchEmbeddedBrowser } = await import("./workbench-browser-native.mjs");
    return dispatchEmbeddedBrowser("create", args);
  },

  "embedded-browser:destroy": async (args) => {
    const { dispatchEmbeddedBrowser } = await import("./workbench-browser-native.mjs");
    return dispatchEmbeddedBrowser("destroy", args);
  },

  "embedded-browser:setLayout": async (args) => {
    const { dispatchEmbeddedBrowser } = await import("./workbench-browser-native.mjs");
    return dispatchEmbeddedBrowser("setLayout", args);
  },

  "embedded-browser:focus": async (args) => {
    const { dispatchEmbeddedBrowser } = await import("./workbench-browser-native.mjs");
    return dispatchEmbeddedBrowser("focus", args);
  },

  "embedded-browser:loadURL": async (args) => {
    const { dispatchEmbeddedBrowser } = await import("./workbench-browser-native.mjs");
    return dispatchEmbeddedBrowser("loadURL", args);
  },

  "embedded-browser:reload": async (args) => {
    const { dispatchEmbeddedBrowser } = await import("./workbench-browser-native.mjs");
    return dispatchEmbeddedBrowser("reload", args);
  },

  "embedded-browser:goBack": async (args) => {
    const { dispatchEmbeddedBrowser } = await import("./workbench-browser-native.mjs");
    return dispatchEmbeddedBrowser("goBack", args);
  },

  "embedded-browser:goForward": async (args) => {
    const { dispatchEmbeddedBrowser } = await import("./workbench-browser-native.mjs");
    return dispatchEmbeddedBrowser("goForward", args);
  },

  "embedded-browser:canNav": async (args) => {
    const { dispatchEmbeddedBrowser } = await import("./workbench-browser-native.mjs");
    return dispatchEmbeddedBrowser("canNav", args);
  },

  "embedded-browser:openDevTools": async (args) => {
    const { dispatchEmbeddedBrowser } = await import("./workbench-browser-native.mjs");
    return dispatchEmbeddedBrowser("openDevTools", args);
  },

  "embedded-browser:setPickerActive": async (args) => {
    const { dispatchEmbeddedBrowser } = await import("./workbench-browser-native.mjs");
    return dispatchEmbeddedBrowser("setPickerActive", args);
  },
};

export async function dispatchRpc(channel, args = []) {
  const fn = handlers[channel];
  if (!fn) {
    return {
      ok: false,
      error: normalizeRpcErrorMessage(`未知 RPC: ${channel}`),
    };
  }
  try {
    return normalizeRpcPayload(await fn(args));
  } catch (e) {
    return {
      ok: false,
      error: normalizeRpcErrorMessage(e?.message || String(e)),
    };
  }
}

ensureDefaultWorkspace();
ensureProjectRulesWatcher();

try {
  const removedLegacy = cloudProviders.purgeLegacyImportedProvidersIfNeeded();
  let settings = loadChatSettings();
  if (removedLegacy.length) {
    syncSettingsAfterProviderRemoval(removedLegacy, settings);
    settings = loadChatSettings();
  }
  const reconciled = cloudProviders.reconcileCloudProviderCatalog(settings);
  if (reconciled.changed) {
    saveChatSettings(reconciled.settings);
    settings = loadChatSettings();
  }
  const sanitized = cloudProviders.sanitizeChatModelState(settings);
  if (sanitized.changed) {
    saveChatSettings(sanitized.settings);
    settings = loadChatSettings();
  }
  const sess = loadChatSessions();
  const visibleProviders = cloudProviders.filterProvidersForSettings(
    cloudProviders.listProviders(),
    settings,
  );
  const rebuiltPricing =
    cloudProviders.buildTokenPricingFromProviders(visibleProviders);
  if (Object.keys(rebuiltPricing).length > 0) {
    saveChatSettings({ ...settings, tokenPricing: rebuiltPricing });
    settings = loadChatSettings();
  }
  const mergedPricing = { ...rebuiltPricing, ...(settings.tokenPricing || {}) };
  // 一次性回填：为已有 usage 但无 costUsd 的消息冻结费用
  let mutated = false;
  if (Array.isArray(sess.sessions)) {
    for (const ses of sess.sessions) {
      if (!Array.isArray(ses.history)) continue;
      for (const msg of ses.history) {
        const u = msg?.usage;
        if (!u || typeof u !== "object") continue;
        if (typeof u.costUsd === "number") continue;
        const modelId = String(msg.modelId || ses.modelId || "").trim();
        if (modelId) {
          u.costUsd = estimateUsageCostUsd(u, modelId, mergedPricing);
          mutated = true;
        }
      }
    }
  }
  if (mutated) saveChatSessions(sess);
  usageStats.rebuildFromSessions(sess.sessions || [], {
    tokenPricing: mergedPricing,
    cloudModelCatalog: settings.cloudModelCatalog || [],
  });
} catch (err) {
  console.error("[startup] 重建用量统计异常：", err);
}
