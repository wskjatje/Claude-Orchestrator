#!/usr/bin/env node
/**
 * 闸门：UI 烟雾契约（读源码断言，对齐 A–C 修复）。
 * 真浏览器点选仍靠人工 / 后续 Playwright；此处防回归。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')

function read(rel) {
  return fs.readFileSync(path.join(root, rel), 'utf8')
}

function assert(cond, msg) {
  if (!cond) {
    console.error('FAIL:', msg)
    process.exitCode = 1
  } else {
    console.log('ok:', msg)
  }
}

const chip = read('web/src/components/composer-session-chip.tsx')
assert(/modal\b/.test(chip) && !/modal=\{false\}/.test(chip), 'session chip: modal dismiss')
assert(/pickMode|setOpen\(false\)/.test(chip), 'session chip: close on mode pick')
assert(/去创建/.test(chip), 'session chip: empty agents CTA')
assert(/去管理/.test(chip), 'session chip: empty skills CTA')

const dd = read('web/src/components/ui/dropdown-menu.tsx')
assert(
  /data-\[state=closed\]:pointer-events-none/.test(dd),
  'dropdown: closed content no pointer steal',
)

const pane = read('web/src/components/chat-messages-pane.tsx')
assert(/CHAT_VISIBLE_TURN_CAP/.test(pane), 'messages: turn cap collapse')
assert(/sessionKey/.test(pane), 'messages: collapse reset by session not stream')

const copy = read('web/src/lib/ui-copy.ts')
assert(/EMPTY_STATE_OFFLINE/.test(copy), 'copy: offline empty state')
assert(/USER_PREFS_LOAD_FAILED/.test(copy), 'copy: prefs load failed')
assert(/CHAT_SHOW_EARLIER_TURNS/.test(copy), 'copy: earlier turns')

const prefs = read('web/src/components/user-preferences-panel.tsx')
assert(/finally[\s\S]*setLoading\(false\)/.test(prefs), 'prefs: loading always ends')
assert(/USER_PREFS_LOAD_FAILED|loadError/.test(prefs), 'prefs: error + retry path')

const agents = read('web/src/routes/agents.tsx')
assert(/EMPTY_STATE_OFFLINE/.test(agents), 'agents: offline empty')
assert(/useDesktopActionGate/.test(agents), 'agents: action gate')
assert(/setClaudeAgentMarkdownEnabled/.test(agents), 'agents: persist enable toggle')
assert(/role="switch"/.test(agents), 'agents: enable switch')

const ready = read('web/src/hooks/use-desktop-ready.tsx')
assert(/useDesktopActionGate/.test(ready), 'hook: useDesktopActionGate')
assert(/canAct/.test(ready), 'hook: canAct')

const comms = read('web/src/routes/comms.tsx')
assert(/EMPTY_STATE_OFFLINE/.test(comms) && /useDesktopActionGate/.test(comms), 'comms: offline empty + gate')

const skills = read('web/src/routes/skills.tsx')
assert(/useDesktopActionGate/.test(skills), 'skills: action gate')
assert(!/calls:\s*0/.test(skills), 'skills: no fake calls:0')
assert(!/本周调用/.test(skills), 'skills: no fake call stats')
assert(/setClaudeSkillMarkdownEnabled/.test(skills), 'skills: persist enable toggle')

const bridge = read('web/src/lib/install-desktop-bridge.ts')
assert(/setClaudeAgentMarkdownEnabled/.test(bridge), 'bridge: agent enable rpc')
assert(/setClaudeSkillMarkdownEnabled/.test(bridge), 'bridge: skill enable rpc')

const support = read('server/cad-support.cjs')
assert(/parseMarkdownEnabled/.test(support) && /setClaudeAgentMarkdownEnabled/.test(support), 'support: enable helpers exported')

const chains = read('web/src/routes/chains.tsx')
assert(/EMPTY_STATE_OFFLINE/.test(chains) && /useDesktopActionGate/.test(chains), 'chains: offline empty + gate')

const models = read('web/src/components/models-connections-panel.tsx')
assert(/useDesktopActionGate/.test(models), 'models: action gate')
assert(/actionsLocked/.test(models), 'models: actionsLocked')

const gcp = read('web/src/components/global-chat-panel.tsx')
assert(/useChatStream/.test(gcp), 'global chat: headless stream resume')
assert(/!isChatPageMounted/.test(gcp), 'global chat: subscribe when off chat page')
assert(/isRequestIdInActiveMap/.test(gcp), 'global chat: map is sessionId→requestId')
assert(/sessionIdForActiveRequest/.test(gcp), 'global chat: resolve session from requestId')

const streamHook = read('web/src/hooks/use-chat-stream.ts')
assert(/matchRequestId/.test(streamHook), 'useChatStream: matchRequestId')

const chatPage = read('web/src/routes/index.tsx')
assert(/pickLiveChatMessages/.test(chatPage), 'chat remount: prefer live/perSession over disk')
assert(/isChatStreamLive/.test(chatPage), 'chat remount: skip disk while stream live')
assert(/RUN_PROJECT_PREVIEW_TIMEOUT_MS/.test(chatPage), 'run project: hard timeout keeps the turn from hanging')
assert(
  /appendLocalChatLines\(sessionId, \[\s*\{\s*role: "user"/.test(chatPage),
  'run project: user line is appended before awaiting the bridge',
)
assert(/requestError: true/.test(chatPage), 'run project: failed previews are marked requestError')

const runTerminal = read('web/src/lib/run-project-in-terminal.ts')
assert(/runProjectFromChatInner/.test(runTerminal), 'run project: thrown errors become a visible failure result')
assert(
  /Bridge 未返回项目检测结果|Bridge 未返回预览启动结果/.test(runTerminal),
  'run project: empty bridge payload fails with readable text',
)
assert(/runCommandInWorkbenchTerminalBridge/.test(runTerminal), 'run project: executes in the integrated terminal')
assert(/waitForTerminalPort/.test(runTerminal), 'run project: detects the listening port from terminal output')
assert(
  /await waitForTerminalPortOrBusy\([\s\S]*?const port = spokenPort \?\? plannedPort/.test(runTerminal),
  'run project: chat address follows the port the terminal actually prints',
)
assert(/allocatePort: runProject/.test(runTerminal), 'run project: asks the bridge for a free port')
assert(
  /workbenchTerminalInterrupt\(\)/.test(runTerminal) && /waitUntilPreviewStopped/.test(runTerminal),
  'run project: stops the previous foreground service before re-running',
)
assert(/formatReuseReply/.test(runTerminal), 'run project: reuses a still-running service instead of a second port')
assert(
  /sendInput\("\\u0003"\)/.test(read('web/src/components/workspace-terminal.tsx')),
  'run project: terminal exposes Ctrl+C interrupt',
)
assert(
  /interruptActive: \(\) => focusedHandle\(\)\?\.interrupt\(\)/.test(
    read('web/src/components/terminal-sessions-view.tsx'),
  ),
  'run project: interrupt is wired to the focused terminal pane',
)
assert(
  /docsAssetsOk/.test(runTerminal) && /workspaceOpenApiSummary/.test(runTerminal),
  'run project: blocked Swagger CDN falls back to openapi endpoints',
)
assert(
  /autoOpen: ready && !docsOffline/.test(runTerminal),
  'run project: blank docs page is not auto-opened',
)
assert(
  /url: ready \? landing\.url : null/.test(runTerminal) &&
    !/url: ready \? landing\.url : base \|\| null/.test(runTerminal),
  'run project: not-ready preview never exposes a root url',
)
assert(
  /localViewer/.test(runTerminal) && /本地接口视图/.test(runTerminal),
  'run project: local openapi viewer replaces a blank /docs',
)
// 终端执行 / 托管预览 / 静态页必须共用同一个回复模板（样式唯一来源）
assert(
  (runTerminal.match(/"## 项目运行"/g) || []).length === 1,
  'run project: one reply template owns the 项目运行 heading',
)
assert(
  /function formatRunReply\(input: RunReplyInput\)/.test(runTerminal) &&
    /function formatTerminalExecutionReply\([\s\S]*?return formatRunReply\(\{/.test(runTerminal) &&
    /function formatPreviewRunReply\([\s\S]*?return formatRunReply\(\{/.test(runTerminal) &&
    /function formatStaticRunReply\([\s\S]*?return formatRunReply\(\{/.test(runTerminal),
  'run project: terminal / preview / static replies share formatRunReply',
)
const openapiView = read('server/openapi-view.mjs')
assert(
  /handleOpenApiView/.test(openapiView) && /frame-ancestors/.test(openapiView),
  'bridge: local openapi viewer is embeddable',
)
assert(
  /workbench\/openapi-view/.test(read('server/index.mjs')),
  'bridge: openapi viewer route is served',
)
const previewSrv = read('server/project-preview.cjs')
assert(
  /buildLocalOpenApiViewerUrl/.test(previewSrv) &&
    /workbench\/openapi-view\?url=/.test(previewSrv) &&
    /localViewer: true/.test(previewSrv),
  'run project: landing falls back to the local openapi viewer',
)
assert(
  /fetchJsonBody\(base \+ '\/openapi\.json'\)/.test(previewSrv) &&
    /nativeDocsUrl/.test(previewSrv) &&
    !/docsAssetsReachable/.test(previewSrv),
  'run project: docs page is served by the local viewer, never a CDN-blank page',
)
assert(/toastSkippedBlankDocs/.test(chatPage), 'run project: UI explains why the docs page was not opened')
assert(
  /loadStalled/.test(read('web/src/components/workbench-center-editor.tsx')) &&
    /页面加载超过 15 秒/.test(read('web/src/components/workbench-center-editor.tsx')),
  'browser: stalled loads surface retry/open-external actions',
)
assert(
  /workspaceOpenApiSummary/.test(bridge) && /workspace:openApiSummary/.test(read('server/cad-bridge.cjs')),
  'bridge: openapi summary rpc is wired',
)

const browserFrame = read('web/src/lib/workbench-browser-frame.ts')
assert(
  /prefersHttpForBareInput/.test(browserFrame) && /return `http:\/\/\$\{trimmed\}`/.test(browserFrame),
  'browser address: bare local dev address defaults to http',
)
const centerEditor = read('web/src/components/workbench-center-editor.tsx')
assert(
  /onKeyDown=\{\(e\) => \{[\s\S]*?e\.key === "Enter"[\s\S]*?go\(e\.currentTarget\.value\)/.test(centerEditor),
  'browser address: Enter navigates explicitly',
)
assert(/e\.currentTarget\.select\(\)/.test(centerEditor), 'browser address: focus selects the whole URL')

const markdown = read('web/src/components/chat-markdown.tsx')
assert(
  /isLocalPreviewUrl/.test(markdown) && /openWorkbenchBrowserUrl/.test(markdown),
  'chat markdown: localhost links open in the workbench browser',
)

const browserOpen = read('web/src/lib/workbench-browser-open.ts')
assert(/onWorkbenchBrowserOpen/.test(browserOpen), 'workbench browser: open bridge exists')

const wsCtx = read('web/src/contexts/workbench-workspace-context.tsx')
assert(/onWorkbenchBrowserOpen/.test(wsCtx), 'workbench browser: context subscribes to open requests')
assert(/openWorkbenchBrowserUrl\(openUrl\)/.test(chatPage), 'run project: preview opens in the workbench browser')

// 端口已被占用（项目已经在本机跑着）：从框架提示里取端口，是页面就复用，不是就不打开。
const portsRegistry = read('web/src/lib/workbench-ports-registry.ts')
assert(
  /extractBusyPorts/.test(portsRegistry) && /getBusyPortHits/.test(portsRegistry),
  'ports: terminal scans "port in use" hints',
)
assert(
  /waitForTerminalPortOrBusy/.test(runTerminal) &&
    /formatOccupiedPortReuseReply/.test(runTerminal) &&
    /formatOccupiedPortFailureReply/.test(runTerminal),
  'run project: busy port reuses an already-open page or reports it',
)
try {
  const { extractBusyPorts } = await import("../web/src/lib/port-busy.ts")
  assert(extractBusyPorts("Port 8188 is already in use on address 127.0.0.1.").includes(8188), 'busy port: comfy/flask message')
  assert(
    extractBusyPorts(
      "ERROR: [Errno 48] error while attempting to bind on address ('127.0.0.1', 8000): address already in use",
    ).includes(8000),
    'busy port: uvicorn message',
  )
  assert(extractBusyPorts('listen EADDRINUSE: address already in use :::3000').includes(3000), 'busy port: node message')
  assert(extractBusyPorts('Uvicorn running on http://127.0.0.1:8000').length === 0, 'busy port: normal ready line ignored')
} catch (e) {
  assert(false, `busy port: parser import failed (${e instanceof Error ? e.message : String(e)})`)
}

// 「运行项目」意图：按动词 × 对象判断，而不是固定句子表。
assert(
  /isRunProjectRequest/.test(read('web/src/lib/project-preview.ts')) &&
    /isRunProjectRequest/.test(read('web/src/lib/run-project-in-terminal.ts')),
  'run intent: chat gate and terminal run share one matcher',
)
try {
  const { isRunProjectRequest } = await import("../web/src/lib/run-intent.ts")
  const yes = [
    '运行项目',
    '启动项目',
    '启动一下项目',
    '把项目跑起来',
    '让项目跑起来',
    '项目跑起来',
    '帮我把项目运行起来',
    '跑一下',
    '运行',
    '启动服务',
    '把服务拉起来',
    '启动开发服务器',
    '重启项目',
    '运行 main.py',
    'run the project',
    'start the app',
    'launch dev server',
    'spin up the server',
  ]
  const no = [
    '运行测试',
    '跑一下测试',
    '项目起不来怎么办',
    '服务运行得怎么样',
    '启动失败了吗',
    '停止项目',
    '关闭服务',
    '看看这个文件',
    '项目结构是什么',
  ]
  for (const s of yes) assert(isRunProjectRequest(s), `run intent: 「${s}」→ 启动`)
  for (const s of no) assert(!isRunProjectRequest(s), `run intent: 「${s}」→ 不启动`)
} catch (e) {
  assert(false, `run intent: matcher import failed (${e instanceof Error ? e.message : String(e)})`)
}

// 端口占用解析：Web 与服务端共用 shared/port-busy.mjs，不允许各留一份。
assert(
  /shared\/port-busy\.mjs/.test(read('web/src/lib/port-busy.ts')) &&
    !/const BUSY_PORT_PATTERNS/.test(read('web/src/lib/port-busy.ts')),
  'ports: web re-exports the shared parser',
)
assert(
  /shared\/port-busy\.mjs/.test(previewSrv) && !/const BUSY_PORT_PATTERNS/.test(previewSrv),
  'ports: bridge uses the same shared parser',
)

// 流式合批：客户端一帧只回调一次；服务端一轮只广播一次（服务端逻辑见 check:stream-parsers）。
const streamHookSrc = read('web/src/hooks/use-chat-stream.ts')
assert(/createDeltaCoalescer/.test(streamHookSrc), 'stream: deltas coalesce per animation frame')
assert(
  /coalescer\.discardAll\(\)/.test(streamHookSrc) && !/coalescer\.flushAll\(\)/.test(streamHookSrc),
  'stream: cleanup discards pending deltas (final message already applied; flushing would duplicate it)',
)
const chatRouteSrc = read('web/src/routes/index.tsx')
assert(/appendAssistantStreamChunk/.test(chatRouteSrc), 'stream: chat page uses the pure append helper')
assert(/pendingStreamSyncRef/.test(chatRouteSrc), 'stream: context sync runs after render, not inside the updater')
assert(
  (chatRouteSrc.match(/chatCtx\.syncMessages\((updated|next)\)/g) || []).length === 0,
  'stream: updater no longer calls another component setState',
)
try {
  const { createDeltaCoalescer } = await import("../web/src/lib/delta-coalescer.ts")
  const out = []
  const scheduled = []
  const coalescer = createDeltaCoalescer(
    (id, text) => out.push([id, text]),
    { schedule: (fn) => { scheduled.push(fn); return scheduled.length }, cancel: () => {} },
  )
  coalescer.push('r1', '你')
  coalescer.push('r1', '好')
  coalescer.push('r2', 'B')
  assert(out.length === 0, 'coalescer: chunks wait for the frame')
  assert(scheduled.length === 2, 'coalescer: one scheduled flush per request')
  for (const fire of scheduled.splice(0)) fire()
  assert(JSON.stringify(out) === JSON.stringify([['r1', '你好'], ['r2', 'B']]), 'coalescer: merged per request, order kept')
  coalescer.push('r1', 'X')
  coalescer.flush('r1')
  assert(out.at(-1)[0] === 'r1' && out.at(-1)[1] === 'X', 'coalescer: explicit flush sends immediately')
  coalescer.push('r1', 'Y')
  coalescer.discardAll()
  assert(
    out.at(-1)[0] === 'r1' && out.at(-1)[1] === 'X',
    'coalescer: discardAll drops pending without emitting (no duplicate after final message)',
  )
} catch (e) {
  assert(false, `coalescer: import failed (${e instanceof Error ? e.message : String(e)})`)
}

try {
  const { appendAssistantStreamChunk } = await import("../web/src/lib/stream-append.ts")
  const waiting = [{ role: 'assistant', content: '__WAITING__' }]
  const first = appendAssistantStreamChunk(waiting, '你好')
  assert(first[0].content === '你好' && first !== waiting, 'stream append: WAITING placeholder is replaced')
  assert(appendAssistantStreamChunk(first, '！')[0].content === '你好！', 'stream append: chunks concatenate')
  const userOnly = [{ role: 'user', content: 'hi' }]
  assert(appendAssistantStreamChunk(userOnly, 'x') === userOnly, 'stream append: no assistant bubble -> same ref')
  const stopped = [{ role: 'assistant', content: '（生成已停止）' }]
  assert(appendAssistantStreamChunk(stopped, 'x') === stopped, 'stream append: stopped bubble stays stopped')
  const failed = [{ role: 'assistant', content: '', requestError: true }]
  assert(appendAssistantStreamChunk(failed, 'x') === failed, 'stream append: error bubble stays stopped')
} catch (e) {
  assert(false, `stream append: import failed (${e instanceof Error ? e.message : String(e)})`)
}

try {
  const { createSecondTicker } = await import("../web/src/lib/second-ticker.ts")
  let nowMs = 1000
  const scheduled = []
  let cancelled = 0
  const ticker = createSecondTicker(() => nowMs, {
    set: (fn) => { scheduled.push(fn); return scheduled.length },
    clear: () => { cancelled += 1 },
  })
  const a = []
  const b = []
  const offA = ticker.subscribe((t) => a.push(t))
  const offB = ticker.subscribe((t) => b.push(t))
  assert(scheduled.length === 1, 'ticker: running bubbles share one interval')
  nowMs = 2500
  scheduled[0]()
  assert(JSON.stringify(a) === '[2500]' && JSON.stringify(b) === '[2500]', 'ticker: one tick fans out to all listeners')
  offA()
  assert(cancelled === 0, 'ticker: interval stays while listeners remain')
  offB()
  assert(cancelled === 1 && ticker.listenerCount === 0, 'ticker: last unsubscribe clears the interval')
} catch (e) {
  assert(false, `ticker: import failed (${e instanceof Error ? e.message : String(e)})`)
}

// 本地直写（运行项目/停止预览/打开终端）必须同步上下文，否则会被回同步覆盖成「新对话已开始」
const chatIdx = read('web/src/routes/index.tsx')
assert(
  /const showLocalHistory = useCallback\(/.test(chatIdx) &&
    /chatCtx\.syncMessages\(display\)/.test(chatIdx) &&
    /chatCtx\.syncSessionMessages\(sessionId, display\)/.test(chatIdx),
  'chat: local turns sync context + per-session pool',
)
assert(
  /showLocalHistory\(sessionId, hist, ml\)/.test(chatIdx) &&
    /showLocalHistory\(activeId, hist, modelLabel\)/.test(chatIdx),
  'chat: run project / write / bulk write share the sync path',
)

// 内嵌浏览器：窗口缩放后必须重算 bounds + 重绘；不得再把 devicePixelRatio 当页面缩放
const paneSrc = read('web/src/components/embedded-browser-pane.tsx')
assert(!/readWindowZoomFactor/.test(paneSrc), 'embedded browser: no DPR-as-zoom')
assert(/onRelayout\?\./.test(paneSrc) && /visualViewport/.test(paneSrc), 'embedded browser: relayout fallbacks')
assert(/layoutRetryRef/.test(paneSrc), 'embedded browser: transient zero-size does not hide view')
const browserMain = read('desktop/embedded-browser.mjs')
assert(/wireEmbeddedBrowserRelayout/.test(browserMain), 'embedded browser: main notifies relayout')
assert(/nudgeRepaint|invalidate\?\./.test(browserMain), 'embedded browser: repaint after resize/show')
assert(
  /zoomFactor: zoomRef\.current/.test(paneSrc),
  'embedded browser: layout carries the zoom factor',
)
assert(
  /entry\.zoomFactor = zoom[\s\S]{0,120}#applyZoom\(entry, zoom\)/.test(browserMain),
  'embedded browser: explicit zoom is recorded and applied',
)
assert(
  /wc\.on\('dom-ready'[\s\S]{0,200}#reapplyZoom\(tabId\)/.test(browserMain),
  'embedded browser: navigation restore uses the workbench zoom, not Chromium host zoom',
)

// 打包版运行时：动态端口，避免与 dev 服务（5188/18790/18789）互抢导致启动失败
const runtimeSrc = read('desktop/runtime.mjs')
assert(/resolveRuntimePorts/.test(runtimeSrc), 'packaged runtime: resolves ports before spawning')
assert(/canListen/.test(runtimeSrc) && /freePort/.test(runtimeSrc), 'packaged runtime: falls back to a free port')
assert(
  /WORKBENCH_WS_PORT: String\(ports\.wsPort\)/.test(runtimeSrc),
  'packaged runtime: bridge, UI and WS share the chosen ports',
)
const preloadSrc = read('desktop/preload.cjs')
assert(/workbench:runtime-ports/.test(preloadSrc), 'preload: reads packaged runtime ports synchronously')
assert(/__WORKBENCH_RUNTIME_PORTS__/.test(preloadSrc), 'preload: exposes runtime ports to the web app')
assert(
  /__WORKBENCH_RUNTIME_PORTS__/.test(read('web/src/lib/bridge-connection-error.ts')) &&
    /__WORKBENCH_RUNTIME_PORTS__/.test(read('web/src/lib/desktop-api.ts')),
  'web: prefers packaged runtime ports over build-time defaults',
)
const mainSrc = read('desktop/main.mjs')
assert(
  /workbench:runtime-ports/.test(mainSrc) && /packagedRuntimePorts = runtime\.ports/.test(mainSrc),
  'main: serves runtime ports to preload',
)
assert(
  /setBrowserBridgeHostPort/.test(read('desktop/browser-bridge-host.mjs')),
  'browser bridge: follows the dynamic WS port',
)

// 桌面端与 Web 端必须共用同一条 Bridge 事件通道（否则桌面聊天没有流式增量/工具事件）
assert(
  /function connectBridgeEvents\(\)/.test(bridge) &&
    /BRIDGE_EVENTS_SOCKET_KEY/.test(bridge) &&
    /BRIDGE_EVENTS_DISPATCH_KEY/.test(bridge),
  'bridge: single window-level event socket for desktop + web',
)
assert(
  (() => {
    const callIdx = bridge.indexOf('connectBridgeEvents();');
    const electronIdx = bridge.indexOf('if (window.__ELECTRON_DESKTOP__)');
    return callIdx >= 0 && electronIdx >= 0 && callIdx < electronIdx;
  })(),
  'bridge: event socket connects before the Electron branch returns',
)

// 终端跟随工作区切换
assert(
  /onWorkspaceChanged/.test(read('web/src/components/workspace-terminal.tsx')) &&
    /终端已在新项目根目录重启/.test(read('web/src/components/workspace-terminal.tsx')),
  'terminal: follows workspace switch',
)

const helpers = read('web/src/lib/chat-send-helpers.ts')
assert(/export function pickLiveChatMessages/.test(helpers), 'helpers: pickLiveChatMessages')
assert(/export function isRequestIdInActiveMap/.test(helpers), 'helpers: isRequestIdInActiveMap')

const side = read('web/src/lib/sidebar-connection-label.ts')
assert(/isWebBridge\(\)/.test(side) && /DESKTOP_HYDRATING/.test(side), 'sidebar: web bridge before desktop label')

assert(/重试/.test(prefs), 'prefs: retry control')

if (!process.exitCode) console.log('check-ui-smoke: PASSED')
