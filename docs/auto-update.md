# 桌面自动更新

打包版通过 `electron-updater` 检查 GitHub Releases 并自动下载新版本；下载完成后提示重启安装，退出应用时也会自动安装。

## 实现位置

| 位置 | 作用 |
| --- | --- |
| `desktop/updater.mjs` | 状态机、后台检查（默认启动 30s 后 + 每 6 小时）、下载、日志、重启安装、失败兜底 |
| `desktop/main.mjs` | 初始化更新器、应用菜单「检查更新…」、退出清理 |
| `desktop/preload.cjs` | 渲染进程 API：`checkForUpdates` / `getUpdateStatus` / `installUpdate` / `onUpdateStatus` |
| `web/src/routes/help.tsx` | 「帮助 → 关于本应用 → 检查更新」显示进度与结果 |
| `desktop/package.json` | `electron-updater` 依赖、`build.publish`（GitHub）、`updater.mjs` 进 asar |
| `scripts/pack-desktop.mjs` | 写入 `app-update.yml`、`--publish` 上传 zip + `latest-mac.yml` |

版本号唯一来源：`desktop/package.json` 的 `version`。安装包、`app.getVersion()`、帮助页展示都从这里取，不要在别处写死。

## 发布流程

1. 升级版本号（遵循 semver，例如 `0.4.2` → `0.4.3`）：

   ```bash
   npm --prefix desktop version patch --no-git-tag-version
   ```

2. 准备 macOS 代码签名。自动安装（Squirrel.Mac）要求应用有有效签名：

   ```bash
   export CSC_LINK=/path/to/DeveloperIDApplication.p12
   export CSC_KEY_PASSWORD=...
   # 或使用钥匙串中已有的 identity：export CSC_NAME="Developer ID Application: ..."
   ```

   未签名（只有 ad-hoc 签名）时仍能检查、下载，但安装会失败；应用会提示「打开下载页」让用户手动安装。

3. 配置 GitHub Token 并打包发布：

   ```bash
   export GH_TOKEN=ghp_xxx   # 需要 repo 权限
   npm run desktop:pack -- --publish
   # 等价：WORKBENCH_PUBLISH=1 npm run desktop:pack
   ```

   脚本会用签名后的 `.app` 生成 `*-mac.zip` 与 `latest-mac.yml`，上传到
   `wskjatje/Claude-Orchestrator` 的 GitHub Releases。

4. 检查发布产物：GitHub Release 必须包含 `latest-mac.yml` 与对应的 zip（`.blockmap` 可选）。
   `releaseType` 配置为 `release`，草稿与预发布不会被客户端当作更新。

5. 已安装的客户端：启动 30 秒后自动检查；也可以在菜单「帮助 → 检查更新…」或帮助页手动触发。

## 环境变量

| 变量 | 说明 |
| --- | --- |
| `WORKBENCH_DISABLE_AUTO_UPDATE=1` | 完全关闭自动更新（冒烟/调试） |
| `WORKBENCH_UPDATE_URL` | 覆盖更新源为任意 generic 静态目录（无需重新打包） |
| `WORKBENCH_UPDATE_CHANNEL` | 指定更新通道（默认 `latest`） |
| `WORKBENCH_UPDATE_ALLOW_PRERELEASE=1` | 允许预发布版本 |
| `WORKBENCH_UPDATE_STARTUP_DELAY_MS` | 启动后首次检查延迟，默认 30000 |
| `WORKBENCH_UPDATE_INTERVAL_MS` | 后台检查间隔，默认 6 小时 |

## 日志与排查

- 日志：`<userData>/logs/auto-update.log`（macOS 为
  `~/Library/Application Support/Claude Orchestrator/logs/auto-update.log`），超过 512KB 轮转为 `.1`。
- 开发模式（`npm run desktop:dev`）不会检查更新，状态为 `disabled`（reason `dev`）。
- 打包版缺少 `app-update.yml` 时状态为 `disabled`（reason `not-configured`）。
- 常见失败：GitHub Release 是草稿 / 版本号没升 / 应用未签名（安装阶段失败）。

## 质量闸门

```bash
npm run check:desktop-auto-update
```

断言覆盖：依赖与发布源配置、打包进 asar、IPC 与菜单接线、preload/前端 API、
`app-update.yml` 写入、Developer ID 签名不被 ad-hoc 覆盖。
