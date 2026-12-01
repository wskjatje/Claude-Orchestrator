/**
 * 回归：资源管理器文件树必须「先横向完整、再纵向展开」。
 * 旧实现是深度优先 + 全局 2500 预算：ComfyUI 根目录的 .claudecode（近 8 万文件）
 * 先把预算吃光，侧栏只剩排在前面的隐藏目录，用户误以为项目没有文件。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildPanelTree } from '../server/workspace.mjs'

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-tree-'))

try {
  // 一个超大目录排在最前（. 前缀会排在字母之前）：
  // 深度优先会把它整个展开到预算上限，导致根目录其余条目全部消失。
  const big = path.join(temp, '.aaa_big')
  fs.mkdirSync(big, { recursive: true })
  for (let index = 0; index < 4300; index += 1) {
    fs.writeFileSync(path.join(big, `file-${index}.txt`), '')
  }

  fs.mkdirSync(path.join(temp, 'api_server'))
  fs.writeFileSync(path.join(temp, 'api_server', 'main.py'), 'app = None\n')
  fs.mkdirSync(path.join(temp, 'docs'))
  fs.writeFileSync(path.join(temp, 'docs', 'guide.md'), '# guide\n')
  fs.writeFileSync(path.join(temp, 'README.md'), '# readme\n')

  // 工具产物与缓存目录不应进入资源管理器。
  for (const denied of ['.claudecode', '.venv', 'node_modules', 'graphify-out', '.pytest_cache', '.uv-cache']) {
    fs.mkdirSync(path.join(temp, denied), { recursive: true })
    fs.writeFileSync(path.join(temp, denied, 'artifact.json'), '{}')
  }

  // macOS .app 打包产物同理：内部成千上万文件，不展开。
  fs.mkdirSync(path.join(temp, 'packaged', 'Demo.app', 'Contents'), { recursive: true })
  fs.writeFileSync(path.join(temp, 'packaged', 'Demo.app', 'Contents', 'Info.plist'), '{}')

  const { tree, truncated } = buildPanelTree(temp)
  const names = tree.map((node) => node.name)

  assert.ok(names.includes('api_server'), 'root siblings must survive a huge first directory')
  assert.ok(names.includes('docs'), 'breadth-first budget must cover every root directory')
  assert.ok(names.includes('README.md'), 'root files must still be listed')
  assert.equal(truncated, true, 'a tree that hits the node budget must be marked truncated')

  for (const denied of ['.claudecode', '.venv', 'node_modules', 'graphify-out', '.pytest_cache', '.uv-cache']) {
    assert.equal(names.includes(denied), false, `${denied} must be excluded from the explorer`)
  }

  const packaged = tree.find((node) => node.name === 'packaged')
  assert.deepEqual(
    packaged?.children?.map((node) => node.name),
    [],
    'macOS .app bundles must not be expanded in the explorer',
  )

  const bigNode = tree.find((node) => node.name === '.aaa_big')
  assert.ok(bigNode?.children?.length > 0, 'the big directory itself stays expandable')
  assert.ok(
    bigNode.children.length < 4300,
    'one directory must not exceed the per-directory children cap',
  )

  const apiNode = tree.find((node) => node.name === 'api_server')
  assert.equal(apiNode?.type, 'dir')
  assert.equal(apiNode?.children?.[0]?.name, 'main.py')
  assert.equal(apiNode?.children?.[0]?.ext, 'py')

  // 正常规模的工作区不应误报截断。
  const small = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-tree-small-'))
  try {
    fs.mkdirSync(path.join(small, 'src'))
    fs.writeFileSync(path.join(small, 'src', 'index.ts'), 'export {}\n')
    fs.writeFileSync(path.join(small, 'package.json'), '{}')
    const result = buildPanelTree(small)
    assert.equal(result.truncated, false)
    assert.deepEqual(
      result.tree.map((node) => node.name).sort(),
      ['package.json', 'src'],
    )
    assert.equal(result.tree.find((node) => node.name === 'src')?.children?.[0]?.ext, 'ts')
  } finally {
    fs.rmSync(small, { recursive: true, force: true })
  }

  console.log('check-workspace-panel-tree: ok (breadth-first, artifacts hidden, truncation reported)')
} finally {
  fs.rmSync(temp, { recursive: true, force: true })
}
