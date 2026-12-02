#!/usr/bin/env node
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (relative) => fs.readFileSync(path.join(root, relative), 'utf8')

const hostLoop = read('server/host-agent-loop.mjs')
assert.doesNotMatch(
  hostLoop,
  /captureWorkspaceCheckpoint/,
  'Host 写入不得在首次编辑前扫描整个工作区',
)
assert.match(
  hostLoop,
  /finalizeTargetedWorkspaceCheckpoint/,
  'Host 仅为本轮真实目标文件持久化可撤销快照',
)
assert.match(hostLoop, /rollbackSnapshots/, '每次文件工具写入都登记写前状态')
assert.match(
  hostLoop,
  /async function persistWrite[\s\S]{0,1200}fs\.accessSync\(root, fs\.constants\.R_OK \| fs\.constants\.W_OK\)/,
  '只在模型真正决定写入时验证工作区权限',
)
assert.doesNotMatch(
  hostLoop,
  /runHostAgentLoop[\s\S]{0,1800}fs\.accessSync\(root, fs\.constants\.R_OK \| fs\.constants\.W_OK\)/,
  '不得在模型理解用户目标前以写权限预检阻断普通对话',
)
assert.match(hostLoop, /\? \{ todos: result\.items \}/, 'todo_write 结果实时广播结构化任务快照')
assert.match(hostLoop, /尚未完整读取或读取后已变化/, '整体覆盖现有文件前必须完整读取且指纹仍一致')
assert.match(hostLoop, /operation: 'delete'/, '删除必须生成可审查、可撤销的文件补丁')
assert.match(hostLoop, /operation: 'move'/, '移动必须把源与目标记录为同一撤销组')
assert.match(hostLoop, /persistMutationCheckpoint/, '每次真实文件修改后立即持久化事务检查点')

const send = read('web/src/hooks/use-chat-send.ts')
assert.match(send, /startedAtMs:\s*sendStarted/, '执行开始时间随实时消息保存')
assert.match(send, /latencyMs:/, '成功与失败终态均保存执行耗时')
assert.match(send, /执行未完成。[\s\S]{0,200}任务进度/, '未完成回合必须给出可观察总结')
assert.match(
  send,
  /optimisticAssistantMsg[\s\S]{0,200}startedAtMs:\s*Date\.now\(\)/,
  '提交后立即回显工作态助手回合，不等工作区校验/落盘/意图识别（对齐 Cursor 的 Working 状态行）',
)
assert.match(
  send,
  /dropOptimisticAssistant[\s\S]{0,400}setMessages\(next\)/,
  '前置校验失败时撤掉乐观工作态，避免留下永久转圈',
)

const bubble = read('web/src/components/chat-message-bubble.tsx')
assert.match(bubble, /Worked for/, '执行气泡显示实际耗时')
assert.match(bubble, /data-run-state="running"/, '执行气泡显示运行中状态')
assert.match(
  bubble,
  /toolActivityLabel\(activeTool\.tool[\s\S]{0,600}Working/,
  '实时状态优先显示实际工具和目标，无活动工具时对齐 Cursor 显示 Working',
)
assert.match(bubble, /RUN_LABEL_HOLD_MS/, '运行态文案按 Cursor 的最小保持时间提交，避免工具切换闪烁')
assert.match(
  bubble,
  /data-run-state="running">\s*<span className="chat-agent-run-spinner"[^>]*\/>\s*<span className="chat-agent-run-current">\{stableAction\}<\/span>\s*<\/div>/,
  '运行态仅显示加载指示与当前动作，不挂逐秒耗时（对齐 Cursor 状态行）',
)
assert.doesNotMatch(bubble, /等待模型响应…/, '运行态不再显示等待模型提示')
assert.match(bubble, /chat-agent-run-spinner/, '运行态使用 Cursor 式点状加载指示')
assert.match(bubble, /执行未完成/, '执行气泡显示失败终态')
assert.match(
  bubble,
  /Boolean\(m\.startedAtMs && m\.latencyMs == null\)/,
  '流式正文出现后仍保持运行态，直至收到真正终态',
)

const activity = read('web/src/components/chat-tool-activity.tsx')
assert.match(activity, /toolActivityLabel\(tool \|\| name\)/, '工具标签统一走 Cursor 文案')
assert.match(activity, /status === "fail" \? " failed"/, '编辑失败必须标明工具结果')
assert.match(activity, /chat-tool-activity-error/, '失败工具必须直接展示真实输出')
assert.match(activity, /Explored/, '已规范化的探索记录应折叠为执行过程')
assert.match(read('web/src/lib/chat-tool-activity.ts'), /Bridge 没有操作系统写权限/, 'EPERM 展示明确原因而非原始堆栈')

const assistantContent = read('web/src/components/chat-assistant-content.tsx')
assert.match(assistantContent, /中断时的任务.*当前任务/, '任务面板区分暂停时的任务与正在执行的任务')
assert.match(assistantContent, /待处理/, '任务面板明确尚未执行的项目')
assert.match(assistantContent, /已有结构化事件时[\s\S]{0,140}禁止二次渲染/, '结构化事件与正文回声只显示一次')
assert.match(assistantContent, /t\.status !== "ok"/, '失败或运行中的编辑不得渲染成成功 Edited 卡')

const toolStream = read('web/src/hooks/use-agent-tool-stream.ts')
assert.match(toolStream, /todos: event\.todos/, '直播 todo 快照进入当前助手气泡')

const assistantParse = read('web/src/lib/chat-assistant-parse.ts')
assert.match(assistantParse, /Read\|List\|Todo\|Move\|Delete/, 'List/Todo 正文回声可识别并去重')

const compressDisplay = read('web/src/lib/compress-agent-display.ts')
assert.match(
  compressDisplay,
  /list_dir:\s*"Explored"/,
  '目录读取必须统一为 Cursor 式 Explored，禁止暴露内部工具名',
)

const handlers = read('server/handlers.mjs')
assert.match(handlers, /workspace:restoreAgentCheckpoint/, 'Bridge 暴露 Agent 精确检查点恢复接口')
assert.match(handlers, /检查点不属于当前工作区/, '检查点不得跨工作区恢复')

const runManager = read('server/host-agent-run-manager.mjs')
assert.match(runManager, /resumeState: started\.progress/, 'Bridge 重启后继续已保存进度')
assert.doesNotMatch(runManager, /restoreWorkspaceCheckpoint/, 'Bridge 恢复不得撤销已成功落盘的操作')

const fileSync = read('web/src/components/workbench-composer-file-sync.tsx')
assert.match(fileSync, /workspaceRestoreAgentCheckpoint/, 'Undo All 优先使用持久化 Agent 检查点')

assert.match(assistantContent, /checkpointId && api\?\.workspaceRestoreAgentCheckpoint/, '单文件 Undo 使用同一事务检查点')

const close = read('web/src/lib/turn-write-close.ts')
assert.doesNotMatch(
  close,
  /search_replace\|write_file\|workspace-write/,
  '不得按工具名隐藏真实写入失败',
)

console.log('check-cursor-process-write: PASSED')
