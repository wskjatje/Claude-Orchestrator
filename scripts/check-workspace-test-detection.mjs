import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const isolated = fs.mkdtempSync(path.join(os.tmpdir(), 'workbench-test-planner-'))
process.env.CLAUDE_ORCHESTRATOR_USER_DATA = isolated
const { detectWorkspaceTestCommand, planWorkspaceVerification, workspaceRunTests } = await import('../server/workspace-run-command.mjs')
const { saveWorkspace } = await import('../server/store.mjs')

function fixture(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claudecode-test-detect-'))
  for (const [name, content] of Object.entries(files)) {
    const abs = path.join(root, name)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, content)
  }
  return root
}

const cases = [
  [{ 'package.json': JSON.stringify({ scripts: { test: 'vitest run' } }), 'pnpm-lock.yaml': '' }, 'pnpm-test'],
  [{ 'pytest.ini': '[pytest]' }, 'pytest'],
  [{ 'package.json': JSON.stringify({ devDependencies: { vitest: '^1' } }) }, 'vitest'],
  [{ 'Cargo.toml': '[package]\nname="x"' }, 'cargo-test'],
  [{ 'go.mod': 'module example.com/x' }, 'go-test'],
  [{ 'pom.xml': '<project />' }, 'maven-test'],
  [{ 'build.gradle': 'plugins {}' }, 'gradle-test'],
  [{ Makefile: 'test:\n\t@echo ok\n' }, 'make-test'],
  [{ 'package.json': JSON.stringify({ scripts: { typecheck: 'tsc --noEmit' } }) }, 'npm-typecheck'],
  [{ 'tsconfig.json': '{}' }, 'tsc'],
]

for (const [files, expected] of cases) {
  const root = fixture(files)
  try {
    const got = detectWorkspaceTestCommand(root)
    assert.equal(got.detected, expected, `${expected}: ${got.command}`)
    assert.ok(got.command)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
}

const venv = fixture({ 'pytest.ini': '[pytest]', '.venv/pyvenv.cfg': 'home = fixture' })
try {
  fs.mkdirSync(path.join(venv, '.venv/bin'))
  const python = path.join(venv, '.venv/bin/python')
  fs.symlinkSync('missing-python', python)
  const broken = detectWorkspaceTestCommand(venv)
  assert.equal(broken.command, '')
  assert.match(broken.error, /\.venv\/bin\/python/)
  fs.unlinkSync(python)
  fs.symlinkSync(process.execPath, python)
  assert.equal(detectWorkspaceTestCommand(venv).command, './.venv/bin/python -m pytest -q')
} finally {
  fs.rmSync(venv, { recursive: true, force: true })
}

console.log('check-workspace-test-detection: ok')

const multi = fixture({
  'backend/pytest.ini': '[pytest]',
  'backend/unit/test_math.py': 'def test_math(): assert 1 + 2 == 3',
  'backend/inference/test_large.py': 'raise RuntimeError("hardware fixture")',
  'backend/.github/workflows/check.yml': '  - run: python -m pytest unit -v\n  - run: pytest inference --device gpu\n',
  'frontend/package.json': JSON.stringify({ scripts: { test: 'node --test smoke.cjs' } }),
  'frontend/smoke.cjs': 'require("node:assert/strict").equal(1 + 2, 3)',
  'worker/go.mod': 'module example.test/worker\n',
  'worker/tests/readme.txt': 'test resources alone do not imply pytest',
  'rust/Cargo.toml': '[package]\nname="fixture"',
  'unmanaged/README.md': 'no test commands',
})
try {
  const paths = ['backend/math.py', 'frontend/index.js', 'worker/app.go', 'rust/src/main.rs']
  const checks = planWorkspaceVerification(multi, paths)
  assert.deepEqual(checks.map(({ cwd, detected }) => [cwd, detected]), [
    ['backend', 'pytest'], ['frontend', 'npm-test'], ['worker', 'go-test'], ['rust', 'cargo-test'],
  ])
  assert.match(checks[0].command, /-q unit$/)
  assert.equal(detectWorkspaceTestCommand(path.join(multi, 'unmanaged')).command, '')
  fs.writeFileSync(path.join(multi, 'backend/.github/workflows/second.yaml'), '  - run: pytest inference\n')
  assert.match(planWorkspaceVerification(multi, paths)[0].error, /多个测试范围/)

  fs.mkdirSync(path.join(multi, '.claudecode'))
  const manifest = path.join(multi, '.claudecode', 'verification.json')
  fs.writeFileSync(manifest, JSON.stringify({ checks: [
    { cwd: 'backend', paths: ['backend'], command: 'python3 -m pytest unit' },
    { cwd: 'frontend', paths: ['frontend'], command: 'npm test' },
  ] }))
  assert.deepEqual(planWorkspaceVerification(multi, ['frontend/index.js']).map(({ cwd }) => cwd), ['frontend'])
  saveWorkspace(multi)
  const passed = await workspaceRunTests({ affectedPaths: ['frontend/index.js'] })
  assert.equal(passed.ok, true, passed.output || passed.error)
  assert.equal(passed.cwd, 'frontend')
  assert.ok(fs.statSync(passed.outputLog).size)
  fs.writeFileSync(path.join(multi, 'frontend/smoke.cjs'), 'console.log("verbose-prefix" + "a".repeat(35000)); console.error("diagnostic-at-end"); process.exitCode = 1')
  const failed = await workspaceRunTests({ affectedPaths: ['frontend/index.js'] })
  assert.equal(failed.ok, false)
  assert.match(failed.output, /diagnostic-at-end/)
  assert.equal(failed.truncated, true)
  assert.match(fs.readFileSync(failed.outputLog, 'utf8'), /verbose-prefix/)
  assert.equal(failed.outputLogTruncated, false)
  fs.writeFileSync(manifest, JSON.stringify({ checks: [{ cwd: '../outside', command: 'npm test' }] }))
  assert.match(planWorkspaceVerification(multi)[0].error, /项目验证配置不可用/)
} finally {
  const require = (await import('node:module')).createRequire(import.meta.url)
  require('../server/project-db.cjs').closeDb()
  fs.rmSync(multi, { recursive: true, force: true })
  fs.rmSync(isolated, { recursive: true, force: true })
}
