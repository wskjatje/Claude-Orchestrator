import assert from "node:assert/strict";
import {
  classifyAgentFailure,
  enrichAgentFailureHint,
  splitAgentFailureForDisplay,
  stripSyntheticFailureSummary,
} from "./agent-failure-hint.ts";
import { mcpCliGateFailureMessage } from "./mcp-cli-gate.ts";

const measured =
  "当前模型在带 tools 的 Ollama 请求上实测返回 HTTP 400（Value looks like object, but can't find closing '}' symbol）。本回合不会改走直聊。";

const measuredHint = enrichAgentFailureHint(measured);
assert.doesNotMatch(measuredHint, /启动本机 Ollama/);
assert.match(measuredHint, /能力检测标记为支持 tools/);
assert.doesNotMatch(measuredHint, /qwen|gemma/i);
assert.doesNotMatch(measuredHint, /Claude CLI|npm i -g|Claude Code/);

const gate = mcpCliGateFailureMessage(measured, ["filesystem", "memory"]);
const gated = enrichAgentFailureHint(gate);
assert.match(gated, /【MCP】已启用需 MCP 通道/);
// gate 正文已含行动建议 → tip 不再重复「修复本机编排」
assert.equal((gated.match(/修复本机编排或 MCP/g) || []).length, 1);
assert.doesNotMatch(gated, /启动本机 Ollama/);

const connectHint = enrichAgentFailureHint("连接失败：无法访问 Ollama 11434");
assert.match(connectHint, /启动本机 Ollama/);

for (const [message, kind] of [
  ["API Key 401", "connection"],
  ["模型不支持 tools", "model-capability"],
  ["工具 schema argument 无效", "tool-protocol"],
  ["编辑失败，请重新读取真实文件", "edit-conflict"],
  ["atomic write failed: EPERM: operation not permitted", "workspace-permission"],
  ["工作区检查点超过可撤销快照上限（已试 ollama:gemma4:31b）", "checkpoint"],
  ["连续 3 次验证失败", "verification"],
  ["本轮已达到 token 上限", "budget-limit"],
  ["本地模型响应超时，保留当前任务与工具历史", "model-timeout"],
  ["Stream idle timeout", "model-timeout"],
  ["重复读取后，当前任务仍没有新的执行证据。确认不存在的路径：a.py", "no-progress"],
  [
    "项目测试环境的 Python 无法执行（.venv/bin/python）。请修复该虚拟环境后再验证。 已保留 1 个已写文件，可审阅或撤销。（已试：ollama:gemma4:26b）",
    "verification-unavailable",
  ],
]) {
  assert.equal(classifyAgentFailure(message).kind, kind);
}
assert.equal(classifyAgentFailure("本轮已达到 token 上限（含 timeout 字样）").kind, "budget-limit");
assert.equal(
  classifyAgentFailure("尚未运行可用的验证命令。", "verification-unavailable").kind,
  "verification-unavailable",
);
assert.match(enrichAgentFailureHint("连续 3 次验证失败"), /类型：验证失败/);

const venvHint = enrichAgentFailureHint(
  "项目测试环境的 Python 无法执行（.venv/bin/python）。请修复该虚拟环境后再验证。 已保留 1 个已写文件，可审阅或撤销。（已试：ollama:gemma4:26b）",
);
assert.match(venvHint, /类型：验证环境不可用/);
assert.match(venvHint, /修复项目虚拟环境/);
assert.doesNotMatch(venvHint, /连接或鉴权失败|API Key|启动本机 Ollama/);

const timeoutHint = enrichAgentFailureHint(
  "本地模型响应超时（gemma4:31b）：Stream idle timeout（已试：ollama:gemma4:31b）",
);
assert.match(timeoutHint, /类型：模型响应超时/);
assert.doesNotMatch(timeoutHint, /预算或轮次限制/);
assert.doesNotMatch(timeoutHint, /启动本机 Ollama/);

const turnLimitHint = enrichAgentFailureHint(
  "达到工具轮次上限，原计划还有未完成项。（已试：ollama:gemma4:26b）",
);
assert.match(turnLimitHint, /类型：工具轮次已用完/);
assert.doesNotMatch(turnLimitHint, /启动本机 Ollama|通道：.*连接|使用 Auto/);

const checkpointHint = enrichAgentFailureHint(
  "工作区检查点超过可撤销快照上限（已试 ollama:gemma4:31b）",
);
assert.match(checkpointHint, /类型：工作区写入检查失败/);
assert.match(checkpointHint, /目标文件建立增量快照/);
assert.doesNotMatch(checkpointHint, /启动本机 Ollama|支持 tools/);

// 聊天展示：类型行→标题、已试模型/通道/提示前缀不外露（对齐 Cursor 错误块）
const turnLimitDisplay = splitAgentFailureForDisplay(turnLimitHint);
assert.equal(turnLimitDisplay.title, "工具轮次已用完");
assert.match(turnLimitDisplay.detail, /^达到工具轮次上限/);
assert.doesNotMatch(turnLimitDisplay.detail, /请求失败：|已试：|类型：|通道：/);
assert.match(turnLimitDisplay.hint ?? "", /继续未完成的任务/);
assert.doesNotMatch(turnLimitDisplay.hint ?? "", /【处理】/);

const plainDisplay = splitAgentFailureForDisplay("无法连接本机服务。请确认应用已启动后重试。");
assert.equal(plainDisplay.title, null);
assert.equal(plainDisplay.detail, "无法连接本机服务。请确认应用已启动后重试。");
assert.equal(plainDisplay.hint, null);

// 失败横幅已展示进度时，正文末尾的合成摘要不再重复渲染
assert.equal(
  stripSyntheticFailureSummary(
    "正文内容\n\n执行未完成。 任务进度 0/2。 已保留 2 个关联文件的续作状态。",
  ),
  "正文内容",
);
assert.equal(stripSyntheticFailureSummary("任务已执行完成。"), "任务已执行完成。");

console.log("agent-failure-hint.test.mjs ok");
