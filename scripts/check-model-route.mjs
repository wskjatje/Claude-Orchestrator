/**
 * node scripts/check-model-route.mjs
 * 双轨 Auto + 用户手选优先；禁 prefer-local→云 / 池外启发式
 */
import {
  inferModelRouteHint,
  resolveModelForExecution,
  isAutoModelSelection,
  CLOUD_PROVIDER_REQUIRED_ERROR,
  LOCAL_PROVIDER_REQUIRED_ERROR,
  LOCAL_MODEL_NOT_INSTALLED_ERROR,
  MODEL_NOT_IN_POOL_ERROR,
} from '../server/resolve-execution-model.mjs'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const cloudProviders = require('../server/cloud-providers.cjs')
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')

function assert(cond, msg) {
  if (!cond) {
    console.error('FAIL:', msg)
    process.exitCode = 1
  } else {
    console.log('ok:', msg)
  }
}

const cloud = ['claude-sonnet', 'gpt-4o']
const local = ['qwen2.5-coder', 'llama3']

assert(inferModelRouteHint({ allowWrites: true }) === 'prefer-cloud', 'write → prefer-cloud')
assert(
  inferModelRouteHint({ forceDirectChat: true, allowWrites: false }) === 'prefer-local',
  'ask → prefer-local',
)
assert(inferModelRouteHint({ intent: 'readonly' }) === 'prefer-local', 'readonly → prefer-local')

const pinned = resolveModelForExecution({
  selectedModel: 'qwen2.5-coder',
  cloudModels: cloud,
  localModels: local,
  routeHint: 'prefer-cloud',
})
assert(pinned?.modelId === 'qwen2.5-coder' && pinned.userPinned && pinned.mode === 'local-mcp', 'hand-pick local wins over prefer-cloud')

const pinnedCloud = resolveModelForExecution({
  selectedModel: 'claude-sonnet',
  cloudModels: cloud,
  localModels: local,
  routeHint: 'prefer-local',
})
assert(
  pinnedCloud?.modelId === 'claude-sonnet' && pinnedCloud.userPinned,
  'hand-pick cloud wins over prefer-local',
)

const autoWrite = resolveModelForExecution({
  selectedModel: 'auto',
  cloudModels: cloud,
  localModels: local,
  routeHint: 'prefer-cloud',
})
assert(autoWrite?.modelId === 'claude-sonnet' && !autoWrite.userPinned, 'Auto write → cloud first')

const autoAsk = resolveModelForExecution({
  selectedModel: 'auto',
  cloudModels: cloud,
  localModels: local,
  routeHint: 'prefer-local',
})
assert(autoAsk?.modelId === 'qwen2.5-coder' && autoAsk.mode === 'local-mcp', 'Auto ask → local first')

const autoAskNoLocal = resolveModelForExecution({
  selectedModel: 'auto',
  cloudModels: cloud,
  localModels: [],
  routeHint: 'prefer-local',
})
assert(
  autoAskNoLocal?.modelId === 'claude-sonnet' && autoAskNoLocal.mode === 'claude-code',
  'Auto ask + empty local → available cloud',
)

const lockedLocalNoLocal = resolveModelForExecution({
  selectedModel: 'auto',
  cloudModels: cloud,
  localModels: [],
  routeHint: 'prefer-local',
  allowAutoCrossPool: false,
})
assert(lockedLocalNoLocal == null, 'local route lock + empty local → hard failure')

const outOfPool = resolveModelForExecution({
  selectedModel: 'my-custom-ollama',
  cloudModels: cloud,
  localModels: local,
  allLocalModels: [...local, 'my-custom-ollama'],
  routeHint: 'prefer-cloud',
})
assert(outOfPool?.modelId === 'my-custom-ollama' && outOfPool.userPinned, 'pin outside chat pool via allLocal')

assert(isAutoModelSelection('auto') && !isAutoModelSelection('claude-sonnet'), 'auto detect')

const preferPick = resolveModelForExecution({
  selectedModel: 'auto',
  cloudModels: cloud,
  localModels: local,
  routeHint: 'prefer-cloud',
  preferredCloudModel: 'gpt-4o',
})
assert(preferPick?.modelId === 'gpt-4o', 'Auto prefers preferredCloudModel when in pool')

const agentOut = resolveModelForExecution({
  selectedModel: 'auto',
  cloudModels: cloud,
  localModels: local,
  agentModel: 'custom-agent-model',
  routeHint: 'prefer-local',
})
assert(agentOut == null, 'Agent frontmatter outside pool → null')

const emptyCloudPrefer = resolveModelForExecution({
  selectedModel: 'auto',
  cloudModels: [],
  localModels: local,
  allCloudModels: [],
  allLocalModels: local,
  routeHint: 'prefer-cloud',
})
assert(
  emptyCloudPrefer?.modelId === 'qwen2.5-coder' && emptyCloudPrefer.mode === 'local-mcp',
  'Auto write + empty cloud → available local',
)
const lockedCloudNoCloud = resolveModelForExecution({
  selectedModel: 'auto',
  cloudModels: [],
  localModels: local,
  routeHint: 'prefer-cloud',
  allowAutoCrossPool: false,
})
assert(lockedCloudNoCloud == null, 'cloud route lock + empty cloud → hard failure')
assert(String(CLOUD_PROVIDER_REQUIRED_ERROR).includes('未启用云供应商'), 'error copy single-source')
assert(String(LOCAL_PROVIDER_REQUIRED_ERROR).includes('未启用本地模型'), 'local error copy')
assert(String(MODEL_NOT_IN_POOL_ERROR).includes('不在已启用池内'), 'pool error copy')
assert(
  String(LOCAL_MODEL_NOT_INSTALLED_ERROR).includes('未安装到本机 Ollama'),
  'not-installed local error copy',
)
{
  const tags = ['llama3.2:latest', 'qwen2.5:7b']
  assert(
    cloudProviders.resolveInstalledOllamaTag('qwen2.5-coder:latest', tags) == null,
    'uninstalled tag resolves null',
  )
  assert(
    cloudProviders.resolveInstalledOllamaTag('llama3.2', tags) === 'llama3.2:latest',
    'bare name maps to :latest when installed',
  )
  assert(
    JSON.stringify(
      cloudProviders.filterLocalModelsToInstalled(
        ['llama3.2:latest', 'qwen2.5-coder:latest'],
        tags,
      ),
    ) === JSON.stringify(['llama3.2:latest']),
    'filter drops uninstalled local models',
  )
  // :14b 已装时不得把 :latest 当成可调用
  assert(
    cloudProviders.resolveInstalledOllamaTag('qwen2.5-coder:latest', [
      'qwen2.5-coder:14b',
    ]) == null,
    'different tag of same base is not installed',
  )
  const installedSettings = Object.freeze({
    localModelCatalog: Object.freeze(['llama3.2:latest', 'qwen2.5-coder:latest']),
    chatEnabledLocalModels: Object.freeze(['llama3.2:latest', 'qwen2.5-coder:latest']),
    model: 'qwen2.5-coder:latest',
  })
  const originalFetch = globalThis.fetch
  try {
    globalThis.fetch = async () => Response.json({ models: tags.map((name) => ({ name })) })
    const available = await cloudProviders.buildModelPoolsInstalled(installedSettings)
    assert(available.chat.localModels.join() === 'llama3.2:latest', 'picker lists only live enabled labels')
    globalThis.fetch = async () => { throw new Error('fixture connection failed') }
    const offline = await cloudProviders.buildModelPoolsInstalled(installedSettings)
    assert(offline.chat.localModels.length === 0 && offline.localModelError.includes('fixture connection failed'), 'offline list is empty and reports the cause')
    assert(installedSettings.model === 'qwen2.5-coder:latest' && installedSettings.localModelCatalog.length === 2, 'live discovery never removes the saved model')
  } finally {
    globalThis.fetch = originalFetch
  }
  assert(
    /仅认本机 live|tags\.length/.test(
      fs.readFileSync(path.join(root, 'server/cloud-providers.cjs'), 'utf8'),
    ),
    'buildModelPoolsInstalled uses live tags only (empty → empty local pool)',
  )
}

const heuristicPin = resolveModelForExecution({
  selectedModel: 'claude-sonnet-4-20250514',
  cloudModels: cloud,
  localModels: local,
  allCloudModels: cloud,
  allLocalModels: local,
  routeHint: 'prefer-mode',
})
assert(heuristicPin == null, 'pool-out hand-pick (name heuristic) → null')

const hostSource = fs.readFileSync(path.join(root, 'server/host-agent-loop.mjs'), 'utf8')
assert(
  /resolveChatBackend\(preferredModel,\s*opts\.modelMode\)/.test(hostSource),
  'Host receives the resolved manual model mode',
)
assert(
  /resolveEnvForModel\(model,\s*\{\s*fallback:\s*false,\s*settings\s*\}\)/.test(hostSource),
  'Host cloud resolution is exact-match only',
)
assert(
  /deepSeekRequestExtras\(backend\.model\)/.test(hostSource),
  'Host applies provider request extras without retry fallback',
)

const providerSource = fs.readFileSync(path.join(root, 'server/cloud-providers.cjs'), 'utf8')
assert(
  /options\.fallback\s*!==\s*true/.test(providerSource),
  'cloud model resolver disables cross-model fallback by default',
)

if (process.exitCode) {
  console.error('\ncheck-model-route: FAILED')
  process.exit(1)
}

const { spawnSync } = await import('node:child_process')
const capTest = spawnSync(
  process.execPath,
  ['--experimental-strip-types', path.join(root, 'web/src/lib/model-capability-cache.test.mjs')],
  { cwd: root, encoding: 'utf8', env: process.env },
)
if (capTest.stdout) process.stdout.write(capTest.stdout)
if (capTest.stderr) process.stderr.write(capTest.stderr)
if (capTest.status !== 0) {
  console.error('\ncheck-model-route: FAILED (model-capability-cache)')
  process.exit(capTest.status || 1)
}

console.log('\ncheck-model-route: PASSED')
