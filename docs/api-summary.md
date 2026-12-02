# API 摘要（服务端衔接）

## 任务链运行历史（P1-8）

终态（`completed` / `paused` / `failed` / `partial_success`）时，`cad-bridge` 的 `finalizeChainRunArchiveAndSummary` 会：

1. 调用 `orchestration-chains.archiveChainRun`，把本次 run 清单写入项目数据目录  
   `.claudecode/orchestration/chain-runs/<chainId>/<runId>.json`（每链最多保留约 20 份）。
2. 向钉住的聊天会话追加 `buildChainRunChatSummary` 逐步摘要（状态 / 失败原因 / 关键产物）。

### RPC

| RPC | 入参 | 返回 |
|-----|------|------|
| `orchestration:listChainRuns` | `{ chainId, limit? }` | `{ ok, items: [{ runId, chainId, chainName, startedAt, endedAt, status, stepCount, passedCount, failedCount }], error }` |
| `orchestration:getChainRun` | `{ chainId, runId }` | `{ ok, run: Manifest \| null, error }` |

Manifest 主要字段：`runId`、`chainId`、`chainName`、`startedAt`、`endedAt`、`status`、`inputs`、`steps[]`（含 `agentName` / `model` / `skills` / `mcps` / `status` / `evidence` / `artifacts` / `error` / `durationMs`）、可选 `source` / `lastError`。

### 前端薄钩子

- `desktop/preload.cjs`：`orchestrationListChainRuns` / `orchestrationGetChainRun`
- `web/src/lib/install-desktop-bridge.ts`：同名方法
- `web/src/types/desktop.d.ts`：类型声明

UI 历史页未在本项范围内；可后续用上述 RPC 列出某链最近运行。

### 验证

```bash
node scripts/check-chain-dispatch.mjs
node scripts/check-chain-runs.mjs
```
