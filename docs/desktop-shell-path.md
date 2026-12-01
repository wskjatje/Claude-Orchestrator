# 打包版子进程 PATH（MCP 报 `spawn node ENOENT` 的根因）

## 现象

`.dmg` 安装后用 Finder / 启动台打开应用，MCP 页面大量服务显示「异常」，其中：

- 配置里 `"command": "node"` 的服务报 `spawn node ENOENT`；
- `#!/usr/bin/env node` 的本地 bin 报 `env: node: No such file or directory`；
- 用绝对路径启动的 Python venv MCP（如 fetch、sqlite）正常。

同样的配置在 `npm run desktop:dev` 下全部正常。

## 根因

macOS 的 GUI 进程由 launchd 启动，只继承最小 PATH（`/usr/bin:/bin:/usr/sbin:/sbin`）。
用户 shell 配置里的 node（nvm / fnm / volta / asdf / mise / `~/.local/<tool>/bin` 等）不在其中，
所以 Bridge 派生的 MCP 子进程无法解析 `node`。这与应用代码无关，开发态从终端启动所以看不到。

## 修复

1. `desktop/shell-env.mjs`
   - 启动时用**用户自己的登录 shell**（`$SHELL` → `os.userInfo().shell`，不写死解释器）
     以 `-ilc` 打印 PATH，带标记解析，4s 超时；失败时静默降级。
   - 解析失败则扫描各版本管理器/工具链的标准安装位置（只保留真实存在的目录）兜底。
   - `buildAugmentedPath()` 按「登录 shell → 当前 PATH → 兜底目录」合并去重。
2. `desktop/runtime.mjs`
   - 在启动任何后端子进程（Bridge、UI 服务）之前 `await resolvePackagedPath()`，
     把结果作为子进程 `PATH`。此后 MCP 健康检查、MCP 工具连接、Claude CLI、内置终端
     都继承完整 PATH。
3. `server/mcp-health.mjs`
   - 健康检查自己的 `augmentSearchPath` 改为使用同一类通用目录发现
     （`~/.local/<tool>/bin`、nvm、fnm、nodenv、volta、asdf、mise、Homebrew 等），
     即使 Bridge 的 PATH 仍然偏短也能解析 `node`。
   - 错误提示区分「找不到 node」与 npx/uvx 相关问题，避免误导。

## 验证

```bash
npm run check:desktop-shell-path   # 新增闸门，已并入 check:dev-gates
# 模拟 GUI 的最小 PATH：
env PATH=/usr/bin:/bin "$(command -v node)" -e \
  "import('./server/mcp-health.mjs').then(async m => console.log((await m.checkOneMcpServer(''"$HOME"'/.claude/mcp.json','filesystem')).server))"
```

## 注意

- 该修复在 `runtime.mjs`（asar 内）与 `mcp-health.mjs`（Resources）里，需重新打包并安装后才生效。
- 若用户 shell 启动脚本长时间阻塞，探测会超时并退回目录扫描；可用 `WB_SHELL_PATH_PROBE=1`
  在 `.zshrc` 里做快速分支。
