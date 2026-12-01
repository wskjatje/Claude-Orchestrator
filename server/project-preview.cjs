'use strict'

const fs = require('node:fs')
const http = require('node:http')
const https = require('node:https')
const path = require('node:path')
const { spawn } = require('node:child_process')
const { extractBusyPorts } = require('../shared/port-busy.mjs')

/** @type {{
 *   kind: string | null,
 *   port: number | null,
 *   url: string | null,
 *   process: import('node:child_process').ChildProcess | null,
 *   server: import('node:http').Server | null,
 *   cwd: string | null,
 *   label: string | null,
 *   entryRel: string | null,
 * }} */
let state = {
  kind: null,
  port: null,
  url: null,
  process: null,
  server: null,
  cwd: null,
  label: null,
  entryRel: null,
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.map': 'application/json',
}

function findFreePort() {
  return new Promise((resolve, reject) => {
    const s = http.createServer()
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      s.close((err) => (err ? reject(err) : resolve(port)))
    })
    s.on('error', reject)
  })
}

function readJsonSafe(p) {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'))
  } catch {
    return null
  }
}

function listHtmlFiles(workspaceDir, maxDepth = 6) {
  /** @type {{ rel: string, abs: string, name: string }[]} */
  const hits = []
  function walk(dir, depth) {
    if (depth > maxDepth) return
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      if (e.name.startsWith('.') || e.name === 'node_modules' || e.name === 'dist') continue
      const full = path.join(dir, e.name)
      if (e.isDirectory()) walk(full, depth + 1)
      else if (/\.html?$/i.test(e.name)) {
        hits.push({
          rel: path.relative(workspaceDir, full).replace(/\\/g, '/'),
          abs: full,
          name: e.name,
        })
      }
    }
  }
  walk(workspaceDir, 0)
  return hits
}

function scoreHtmlHit(hit, hint) {
  const h = String(hint || '')
    .toLowerCase()
    .replace(/页面|效果|preview|run/gi, '')
    .trim()
  let score = 0
  const name = hit.name.toLowerCase()
  const rel = hit.rel.toLowerCase()
  if (!h) {
    if (name === 'index.html') score += 30
    if (rel === 'index.html') score += 20
    score += Math.max(0, 10 - rel.split('/').length)
    return score
  }
  if (name.includes(h) || rel.includes(h)) score += 15
  if (/login|登录/.test(h) && /login/.test(name)) score += 25
  if (/register|注册/.test(h) && /register/.test(name)) score += 25
  if (/home|首页/.test(h) && /index|home/.test(name)) score += 20
  return score
}

function pickHtmlEntry(workspaceDir, hint) {
  const hits = listHtmlFiles(workspaceDir)
  if (!hits.length) return null
  const ranked = hits
    .map((hit) => ({ hit, score: scoreHtmlHit(hit, hint) }))
    .sort((a, b) => b.score - a.score)
  const best = ranked[0]
  if (best && best.score > 0) return best.hit
  return hits.find((h) => h.name.toLowerCase() === 'index.html') || hits[0]
}

function detectNpmScript(cwd) {
  const pkg = readJsonSafe(path.join(cwd, 'package.json'))
  if (!pkg?.scripts) return null
  // 1) 精确匹配 dev / start / preview / serve
  for (const key of ['dev', 'start', 'preview', 'serve']) {
    if (typeof pkg.scripts[key] === 'string' && pkg.scripts[key].trim()) {
      return { script: key, label: `npm run ${key}`, cwd }
    }
  }
  // 2) monorepo / 前缀模式：web:dev、app:start、api:dev 等
  const keys = Object.keys(pkg.scripts).sort()
  for (const key of keys) {
    if (/:(dev|start|preview|serve)$/i.test(key) && typeof pkg.scripts[key] === 'string' && pkg.scripts[key].trim()) {
      return { script: key, label: `npm run ${key}`, cwd }
    }
  }
  return null
}

/**
 * 收集项目上下文（名称/框架/脚本/依赖/版本等）
 * @param {string} workspaceDir
 * @param {{ kind: string, script?: string, entryRel?: string, cwd?: string }} plan
 * @returns {{ name?: string, description?: string, framework?: string, frameworkVersion?: string, scripts?: Record<string,string>, deps?: Record<string,string>, pythonVersion?: string, venv?: string }}
 */
function gatherProjectContext(workspaceDir, plan) {
  /** @type {{ name?: string, description?: string, framework?: string, frameworkVersion?: string, scripts?: Record<string,string>, deps?: Record<string,string>, pythonVersion?: string, venv?: string }} */
  const ctx = {}
  const cwd = plan.cwd || workspaceDir

  if (plan.kind === 'npm-script') {
    const pkg = readJsonSafe(path.join(cwd, 'package.json'))
    if (pkg) {
      ctx.name = pkg.name
      ctx.description = pkg.description
      if (pkg.scripts && typeof pkg.scripts === 'object') {
        ctx.scripts = {}
        for (const [k, v] of Object.entries(pkg.scripts)) {
          if (typeof v === 'string') ctx.scripts[k] = v
        }
      }
      const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) }
      const versioned = {}
      const frameworks = []
      for (const [name, ver] of Object.entries(deps)) {
        if (typeof ver !== 'string') continue
        const v = ver.replace(/^[\^~>=<]+/, '')
        // 识别关键框架
        if (/^(vite|nuxt|@?vitepress)/.test(name)) { frameworks.push({ name, version: v, priority: 1 }) }
        else if (/^(react|react-dom|next|remix|gatsby)$/.test(name)) { frameworks.push({ name, version: v, priority: 2 }) }
        else if (/^(vue|@vue\/|nuxt)/.test(name)) { frameworks.push({ name, version: v, priority: 3 }) }
        else if (/^(angular|@angular\/)/.test(name)) { frameworks.push({ name, version: v, priority: 4 }) }
        else if (/^(svelte|@sveltejs\/)/i.test(name)) { frameworks.push({ name, version: v, priority: 5 }) }
        else if (/^(express|koa|fastify|hono|nestjs|@nestjs\/)/.test(name)) { frameworks.push({ name, version: v, priority: 6 }) }
        if (versioned[name] == null) versioned[name] = v
      }
      frameworks.sort((a, b) => a.priority - b.priority)
      if (frameworks.length > 0) {
        const f = frameworks[0]
        ctx.framework = f.name.replace(/^@?/, '')
        ctx.frameworkVersion = f.version
      }
      // 选出顶层关键依赖（最多 8 个）
      const picked = new Map()
      for (const fw of frameworks) picked.set(fw.name, fw.version)
      for (const [name, ver] of Object.entries(versioned)) {
        if (picked.size >= 8) break
        if (!picked.has(name) && !/^@types\//.test(name)) picked.set(name, ver)
      }
      ctx.deps = Object.fromEntries(Array.from(picked.entries()).slice(0, 8))
    }
  }

  if (plan.kind === 'python') {
    // 先找虚拟环境：显示版本必须和真正启动用的解释器一致，
    // 否则会出现「虚拟环境 3.12，却显示 Python 3.9.6」的自相矛盾。
    const venvCandidates = ['venv', '.venv', 'env', '.env', 'envs']
    for (const v of venvCandidates) {
      const vp = path.join(workspaceDir, v)
      if (fs.existsSync(vp) && fs.statSync(vp).isDirectory()) {
        ctx.venv = v
        break
      }
    }
    try {
      const cp = require('node:child_process')
      const venvPython = detectVenvPython(workspaceDir)
      const out = venvPython
        ? cp.execFileSync(venvPython, ['--version'], { cwd, encoding: 'utf8', timeout: 5000 }).trim()
        : cp.execSync('python3 --version 2>/dev/null || python --version 2>/dev/null', {
          cwd,
          encoding: 'utf8',
          timeout: 5000,
        }).trim()
      ctx.pythonVersion = out.replace(/^(?:Python|python)\s*/i, '').trim()
    } catch { /* ignore */ }

    // 读取 requirements.txt 获取关键依赖
    const reqPath = path.join(workspaceDir, 'requirements.txt')
    if (fs.existsSync(reqPath)) {
      try {
        const deps = {}
        const content = fs.readFileSync(reqPath, 'utf8')
        const lines = content.split(/\r?\n/).filter(Boolean)
        for (const line of lines.slice(0, 12)) {
          const m = line.match(/^([a-zA-Z0-9_-]+)\s*([><=!~]+\s*[\d.]+)?/)
          if (m) {
            deps[m[1]] = (m[2] || '').trim()
            // 识别框架
            if (/^flask$/i.test(m[1]) && !ctx.framework) { ctx.framework = 'Flask'; ctx.frameworkVersion = (m[2] || '').replace(/^[><=!~]+/, '').trim() }
            else if (/^django$/i.test(m[1]) && !ctx.framework) { ctx.framework = 'Django'; ctx.frameworkVersion = (m[2] || '').replace(/^[><=!~]+/, '').trim() }
            else if (/^fastapi$/i.test(m[1]) && !ctx.framework) { ctx.framework = 'FastAPI'; ctx.frameworkVersion = (m[2] || '').replace(/^[><=!~]+/, '').trim() }
          }
        }
        ctx.deps = deps
      } catch { /* ignore */ }
    }

    // 从入口文件检测框架
    if (!ctx.framework && plan.entryRel) {
      const abs = path.join(workspaceDir, plan.entryRel)
      if (fs.existsSync(abs)) {
        try {
          const content = fs.readFileSync(abs, 'utf8')
          if (/from\s+flask\b/i.test(content)) ctx.framework = 'Flask'
          else if (/from\s+django\b/i.test(content)) ctx.framework = 'Django'
          else if (/from\s+fastapi\b/i.test(content)) ctx.framework = 'FastAPI'
        } catch { /* ignore */ }
      }
    }

    // 项目名称（从入口文件目录名或 app.py 推断）
    if (plan.entryRel) {
      const parts = plan.entryRel.replace(/\\/g, '/').split('/')
      for (let i = parts.length - 1; i >= 0; i--) {
        const p = parts[i]
        if (p && p !== '.' && !/\.py$/i.test(p)) {
          ctx.name = p
          break
        }
      }
    }
  }

  return ctx
}

const PYTHON_SERVER_CANDIDATES = [
  'src/backend/preview_app.py',
  'src/backend/app.py',
  'api_server/main.py',
  'api_server/app.py',
  'backend/app.py',
  'backend/main.py',
  'server/main.py',
  'src/main.py',
  'src/app.py',
  'app.py',
  'main.py',
  'manage.py',
  'run.py',
  'server.py',
  'wsgi.py',
]

/** 读取入口文件的 Web 框架信号。仅凭文件名选入口会把 aiohttp 启动脚本当成 FastAPI。 */
function pythonEntrySignals(abs) {
  let content = ''
  try { content = fs.readFileSync(abs, 'utf8') } catch { return null }
  if (!content) return null
  // 只认模块级 app 对象（行首缩进）：函数内构造的 app 不能按 `module:app` 启动。
  const appMatch = content.match(/^([A-Za-z_]\w*)\s*=\s*(?:FastAPI|Flask)\s*\(/m)
  return {
    fastapi: /\bfrom\s+fastapi\b|\bimport\s+fastapi\b|\bFastAPI\s*\(/.test(content),
    flask: /\bfrom\s+flask\b|\bimport\s+flask\b|\bFlask\s*\(/.test(content),
    django: /\bfrom\s+django\b|DJANGO_SETTINGS_MODULE|\bdjango\.setup\s*\(/.test(content),
    uvicornRun: /\buvicorn\s*\.\s*run\s*\(/.test(content),
    flaskRun: /\bapp\s*\.\s*run\s*\(/.test(content),
    // 仅 import aiohttp 不代表这是 aiohttp 服务入口（可能只是复用其子模块）。
    aiohttp: /\bweb\.Application\s*\(|aiohttp\.web\.Application\s*\(|\bweb\.run_app\s*\(/.test(content),
    selfRun: /if\s+__name__\s*==\s*['"]__main__['"]/.test(content),
    moduleApp: Boolean(appMatch),
    appVar: appMatch?.[1] || 'app',
    raw: content,
  }
}

/** 提供网页/静态前端的常见写法（服务端模板、静态目录、返回 index.html）。 */
const PY_UI_PATTERNS = [
  /\bweb\.static\s*\(/,
  /\bStaticFiles\s*\(/,
  /\bFileResponse\s*\(/,
  /\bTemplateResponse\s*\(/,
  /\bJinja2Templates\s*\(/,
  /\brender_template\s*\(/,
  /\bsend_file\s*\(/,
  /\bsend_from_directory\s*\(/,
  /\bindex\.html\b/,
]

/**
 * 入口是否在提供网页：先看入口自身，再看它直接导入的本地模块。
 *
 * 很多项目的根启动器只负责 import server 并启动，静态目录/模板都在 server.py 里；
 * 只看入口文件会把“有界面的应用”误判成“纯 API”，于是用户只能看到接口清单。
 * 这里只看一层本地模块，不做运行时猜测。
 */
function pythonEntryServesUi(workspaceDir, content, depth = 1) {
  if (PY_UI_PATTERNS.some((re) => re.test(content))) return true
  if (depth <= 0) return false
  const imported = new Set()
  const re = /^[ \t]*(?:from[ \t]+([A-Za-z_]\w*)[ \t]+import|import[ \t]+([A-Za-z_]\w*))/gm
  let m
  while ((m = re.exec(content))) imported.add(m[1] || m[2])
  for (const name of imported) {
    for (const rel of [`${name}.py`, `${name}/__init__.py`]) {
      const abs = path.join(workspaceDir, rel)
      try {
        if (!fs.statSync(abs).isFile()) continue
        if (pythonEntryServesUi(workspaceDir, fs.readFileSync(abs, 'utf8'), depth - 1)) return true
      } catch {
        /* 本地模块读不到就跳过 */
      }
    }
  }
  return false
}

function pythonEntryScore(signals) {
  if (!signals) return -1
  let score = 0
  // 模块级 app 对象最可靠：可直接交给 uvicorn/flask runner，端口由我们控制。
  if (signals.moduleApp) score += 25
  if (signals.fastapi) score += 50
  if (signals.flask) score += 40
  if (signals.django) score += 30
  if (signals.uvicornRun) score += 15
  if (signals.flaskRun) score += 15
  if (signals.aiohttp) score += 10
  if (signals.selfRun) score += 5
  // 能提供网页的入口优先：用户「运行项目」要的是界面，不是一份接口清单。
  if (signals.servesUi) score += 100
  return score
}

/**
 * 查找 Python 服务入口：按内容信号打分，而不是按文件名先到先得。
 * ComfyUI 根目录的 main.py 是 aiohttp 启动器，真正的 FastAPI 入口在 api_server/main.py；
 * 旧实现固定返回根 main.py，导致「运行项目」跑错入口并报无关的导入错误。
 */
function findPythonServerEntryDeep(workspaceDir) {
  const seen = new Set()
  /** @type {{ rel: string, score: number, depth: number, order: number }[]} */
  const ranked = []
  const consider = (rel, order) => {
    const normalized = String(rel || '').replace(/\\/g, '/').replace(/^\.\//, '')
    if (!normalized || seen.has(normalized)) return
    seen.add(normalized)
    const abs = path.join(workspaceDir, normalized)
    let st
    try { st = fs.statSync(abs) } catch { return }
    if (!st.isFile()) return
    const signals = pythonEntrySignals(abs)
    if (!signals) return
    const servesUi = pythonEntryServesUi(workspaceDir, signals.raw)
    // 只接受明确的 Web 服务入口；普通带 __main__ 的脚本不算。
    if (
      !(
        signals.fastapi ||
        signals.flask ||
        signals.django ||
        (signals.aiohttp && signals.selfRun) ||
        (servesUi && signals.selfRun)
      )
    ) {
      return
    }
    ranked.push({
      rel: normalized,
      score: pythonEntryScore({ ...signals, servesUi }),
      depth: normalized.split('/').length,
      order,
    })
  }

  PYTHON_SERVER_CANDIDATES.forEach((rel, index) => consider(rel, index))
  try {
    const dirs = ['']
    for (const name of fs.readdirSync(workspaceDir)) {
      if (name.startsWith('.') || ['node_modules', 'venv', '.venv', '__pycache__', 'dist', 'build'].includes(name)) continue
      try {
        if (fs.statSync(path.join(workspaceDir, name)).isDirectory()) dirs.push(name)
      } catch { /* skip */ }
    }
    for (const dir of dirs) {
      let entries
      try { entries = fs.readdirSync(path.join(workspaceDir, dir)) } catch { continue }
      for (const name of entries) {
        if (!name.endsWith('.py') || name.startsWith('_') || name.startsWith('.')) continue
        consider(dir ? `${dir}/${name}` : name, PYTHON_SERVER_CANDIDATES.length)
      }
    }
  } catch { /* skip */ }

  ranked.sort((a, b) =>
    b.score - a.score || a.depth - b.depth || a.order - b.order || a.rel.localeCompare(b.rel),
  )
  return ranked[0]?.rel || null
}

function findPythonServerEntry(workspaceDir) {
  return findPythonServerEntryDeep(workspaceDir)
}

/** 工作区虚拟环境里的 python；找不到时返回 null（调用方回退 python3）。 */
function detectVenvPython(workspaceDir) {
  for (const v of ['venv', '.venv', 'env', '.env']) {
    const vp = path.join(workspaceDir, v, 'bin', 'python3')
    if (fs.existsSync(vp)) return vp
  }
  return null
}

/** 相对入口路径 → import 模块路径（api_server/main.py → api_server.main）。 */
function pythonModulePath(rel) {
  let p = String(rel || '').replace(/\\/g, '/').replace(/\.py$/i, '')
  if (p.endsWith('/__init__')) p = p.slice(0, -'/__init__'.length)
  return p.split('/').filter(Boolean).join('.')
}

/**
 * 生成 Python 预览的启动方式。
 * - FastAPI / Flask 的入口常常只有 `app = FastAPI(...)`，没有 `uvicorn.run` / `app.run`；
 *   直接 `python main.py` 什么都不会启动（进程静默退出）。这里改用框架 runner 启动。
 * - 自带 runner 的脚本（aiohttp / `uvicorn.run` / `app.run`）继续直接执行。
 *
 * @param {string} workspaceDir
 * @param {string} rel
 * @param {number} port 仅 framework runner 模式使用
 */
function buildPythonLaunchSpec(workspaceDir, rel, port) {
  const abs = path.join(workspaceDir, rel)
  const signals = pythonEntrySignals(abs) || {}
  const pythonBin = detectVenvPython(workspaceDir) || 'python3'
  const module = pythonModulePath(rel)
  const appVar = signals.appVar || 'app'

  if (signals.fastapi && signals.moduleApp && !signals.uvicornRun) {
    const args = ['-m', 'uvicorn', `${module}:${appVar}`, '--host', '127.0.0.1', '--port', String(port)]
    return {
      mode: 'uvicorn',
      pythonBin,
      args,
      url: `http://127.0.0.1:${port}`,
      port,
      command: `"${pythonBin}" ${args.join(' ')}`,
    }
  }
  if (signals.flask && signals.moduleApp && !signals.flaskRun) {
    const args = ['-m', 'flask', '--app', `${module}:${appVar}`, 'run', '--host', '127.0.0.1', '--port', String(port)]
    return {
      mode: 'flask',
      pythonBin,
      args,
      url: `http://127.0.0.1:${port}`,
      port,
      command: `"${pythonBin}" ${args.join(' ')}`,
    }
  }
  return {
    mode: 'direct',
    pythonBin,
    args: [abs],
    url: null,
    port: null,
    command: `"${pythonBin}" ${rel}`,
  }
}

function listAuthPythonModules(workspaceDir) {
  const authDir = path.join(workspaceDir, 'src/backend/auth')
  if (!fs.existsSync(authDir)) return []
  try {
    return fs
      .readdirSync(authDir)
      .filter((n) => n.endsWith('.py') && !n.startsWith('_'))
      .map((n) => `src/backend/auth/${n}`.replace(/\\/g, '/'))
  } catch {
    return []
  }
}

const PREVIEW_APP_TEMPLATE = `# src/backend/preview_app.py
# 本地 API 预览服务（由 Claude Orchestrator 自动生成，可手动修改后重启预览）

import importlib.util
import sys
from pathlib import Path

try:
    from flask import Flask, jsonify, request
except ImportError:
    print("请先安装 Flask：pip install flask", file=sys.stderr)
    raise SystemExit(1)

AUTH_DIR = Path(__file__).resolve().parent / "auth"
app = Flask(__name__)


def _load(name: str, filename: str):
    path = AUTH_DIR / filename
    if not path.is_file():
        return None
    spec = importlib.util.spec_from_file_location(name, path)
    if not spec or not spec.loader:
        return None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


@app.get("/health")
def health():
    return jsonify(ok=True, service="auth-preview")


@app.post("/api/auth/send_reset_email")
def api_send_reset_email():
    mod = _load("reset_password", "reset_password.py")
    if mod and hasattr(mod, "send_reset_email"):
        data = request.get_json(silent=True) or {}
        mod.send_reset_email(data.get("user_email", ""), data.get("reset_token", ""))
    return jsonify(ok=True)


@app.post("/api/auth/send_verification_code")
def api_send_verification_code():
    mod = _load("send_sms", "send_sms.py")
    return jsonify(ok=True, module="send_sms", loaded=mod is not None)


@app.post("/api/auth/login_by_phone")
def api_login_by_phone():
    mod = _load("login_by_phone", "login_by_phone.py")
    data = request.get_json(silent=True) or {}
    ok = False
    if mod and hasattr(mod, "login_with_phone"):
        mod.login_with_phone(data.get("phone_number", ""), data.get("verification_code", ""))
        ok = True
    return jsonify(ok=ok)


@app.post("/api/auth/login_by_qr_code")
def api_login_by_qr_code():
    mod = _load("login_by_qr_code", "login_by_qr_code.py")
    data = request.get_json(silent=True) or {}
    ok = mod.login_with_qr_code(data.get("qr_code", "")) if mod and hasattr(mod, "login_with_qr_code") else False
    return jsonify(ok=ok)


@app.post("/api/auth/generate_qr_code")
def api_generate_qr_code():
    mod = _load("generate_qr_code", "generate_qr_code.py")
    data = request.get_json(silent=True) or {}
    if mod and hasattr(mod, "generate_qr_payload"):
        return jsonify(ok=True, payload=mod.generate_qr_payload(data.get("user_id", "demo")))
    return jsonify(ok=False, error="generate_qr_code module unavailable")


@app.post("/api/auth/third_party_login")
def api_third_party_login():
    mod = _load("third_party_login", "third_party_login.py")
    data = request.get_json(silent=True) or {}
    ok = False
    if mod and hasattr(mod, "login_with_third_party"):
        ok = mod.login_with_third_party(data.get("provider", "wechat"), data.get("code", "demo"))
    return jsonify(ok=ok)


if __name__ == "__main__":
    port = int(__import__("os").environ.get("PORT", "5000"))
    print(f"Auth preview API http://127.0.0.1:{port}/health", flush=True)
    app.run(host="127.0.0.1", port=port, debug=False, use_reloader=False)
`

function ensurePreviewAppPy(workspaceDir) {
  const rel = 'src/backend/preview_app.py'
  const abs = path.join(workspaceDir, rel)
  if (fs.existsSync(abs)) return rel
  const modules = listAuthPythonModules(workspaceDir)
  if (!modules.length) return null
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  fs.writeFileSync(abs, PREVIEW_APP_TEMPLATE, 'utf8')
  return rel
}

function buildPythonPreviewGuide(workspaceDir) {
  const modules = listAuthPythonModules(workspaceDir)
  const apiDoc = fs.existsSync(path.join(workspaceDir, 'docs/api-summary.md'))
    ? 'docs/api-summary.md'
    : null
  const html = pickHtmlEntry(workspaceDir, 'login')
  const lines = [
    '【Python 后端说明】`.py` 文件是服务端逻辑，不能像 HTML 一样直接在浏览器打开。',
    '',
    modules.length
      ? `已检测到 auth 模块（${modules.length} 个）：\n${modules.map((m) => `- \`${m}\``).join('\n')}`
      : '未检测到 `src/backend/auth/*.py`。',
    '',
    apiDoc ? `接口文档：\`${apiDoc}\`（可在右侧工作区点击打开）` : '',
    html ? `前端页面：\`${html.rel}\`（可一并浏览器预览）` : '',
    '',
    'Claude Orchestrator 可自动生成 `src/backend/preview_app.py` 并启动 Flask 预览 API（需本机已安装 `flask`：`pip install flask`）。',
  ].filter(Boolean)
  return lines.join('\n')
}

/** 杀掉占用指定端口的进程（如果存在） */
async function killPort(port) {
  const cp = require('node:child_process');
  try {
    cp.execSync(`lsof -ti :${port} | xargs kill -9 2>/dev/null`, {
      timeout: 5000,
      stdio: 'ignore',
    });
  } catch { /* ignore */ }
}

/** 从 Python 入口文件中提取 app.run 或 port= 指定的端口号 */
function detectFlaskPort(workspaceDir, entryRel) {
  try {
    const abs = path.join(workspaceDir, entryRel)
    if (!fs.existsSync(abs)) return null
    const content = fs.readFileSync(abs, 'utf8')
    const m = content.match(/port\s*[=:]\s*(\d{3,5})/i)
    return m ? parseInt(m[1], 10) : null
  } catch { return null }
}

/** 动态库重复加载告警：只是噪音，不能拿它当启动失败原因。 */
const PY_OUTPUT_NOISE = [
  /^objc\[\d+\]: Class .+ is implemented in both /,
  /^Class .+ is implemented in both /,
  /may cause spurious casting failures and mysterious crashes/i,
]

/**
 * 从大量启动输出里挑出真正有用的错误：
 * 优先 Traceback 之后的内容，并去掉 macOS 动态库重复加载告警。
 */
function summarizePythonFailure(raw, limit = 1200) {
  const lines = String(raw || '')
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim() && !PY_OUTPUT_NOISE.some((re) => re.test(line.trim())))
  if (!lines.length) return ''
  const tracebackAt = lines.findIndex((line) => /Traceback \(most recent call last\)/.test(line))
  const tail = tracebackAt >= 0 ? lines.slice(tracebackAt).slice(-16) : lines.slice(-12)
  return tail.join('\n').slice(-limit)
}

function pythonFailureResult(output, workspaceDir, rel, port) {
  const cleaned = summarizePythonFailure(output)
  const needFlask = /No module named ['"]flask|请先安装 Flask/i.test(output)
  const needUvicorn = /No module named ['"]uvicorn/i.test(output)
  const addressInUse = /Address already in use/i.test(output)
  let error
  if (addressInUse) {
    const portMatch = output.match(/Port\s+(\d{3,5})/i) || output.match(/:(\d{3,5})/)
    error = `端口 ${portMatch?.[1] || port || '—'} 已被占用，请关闭占用程序后重试。`
  } else if (needFlask) {
    error = '本机未安装 Flask，请在工作区终端执行：pip install flask'
  } else if (needUvicorn) {
    error = '工作区虚拟环境未安装 uvicorn，请执行：pip install uvicorn（或用 .venv/bin/python3 -m pip install -r requirements.txt）'
  } else {
    error = `Python 预览服务未能启动（入口：${rel}）${cleaned ? `：\n${cleaned}` : '。请检查终端输出。'}`
  }
  return {
    ok: false,
    stderr: cleaned || undefined,
    error,
    guide: buildPythonPreviewGuide(workspaceDir),
    entryRel: rel,
  }
}

/** 轮询 HTTP 就绪；进程提前退出则立即返回 false。 */
async function waitForHttpReady(child, url, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (child.exitCode != null) return false
    try {
      if (await fetchHead(url)) return true
    } catch { /* not ready yet */ }
    await new Promise((r) => setTimeout(r, 300))
  }
  return false
}

/** 探测一个地址：返回状态码与 Content-Type；不可达返回 status 0。 */
function probePage(url, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const req = http.get(url, (res) => {
      const status = res.statusCode || 0
      const contentType = String(res.headers['content-type'] || '')
      res.resume()
      resolve({ status, contentType })
    })
    req.on('error', () => resolve({ status: 0, contentType: '' }))
    req.setTimeout(timeoutMs, () => {
      try { req.destroy() } catch { /* ignore */ }
      resolve({ status: 0, contentType: '' })
    })
  })
}

/** 2xx/3xx 且返回 HTML 才算“页面”；JSON/纯文本接口响应不算。 */
function isHtmlPage(probe) {
  if (!probe || probe.status < 200 || probe.status >= 400) return false
  if (probe.status >= 300) return true // 跳转交给浏览器跟随
  return /text\/html|application\/xhtml/i.test(probe.contentType)
}

/** /docs 的 CDN 不可达时，改用 Bridge 生成的本地接口视图（不依赖外网） */
async function buildLocalOpenApiViewerUrl(base) {
  try {
    const { getWorkbenchHttpPort } = await import('./bridge-constants.mjs')
    const port = getWorkbenchHttpPort()
    return `http://127.0.0.1:${port}/workbench/openapi-view?url=${encodeURIComponent(base)}`
  } catch {
    return ''
  }
}

/** 读取 openapi.json 的接口清单（本地服务，供 /docs 不可用时的对话内摘要） */
function fetchJsonBody(url, timeoutMs = 3000) {
  return new Promise((resolve) => {
    let mod = http
    try {
      mod = new URL(url).protocol === 'https:' ? https : http
    } catch {
      resolve(null)
      return
    }
    const req = mod.get(url, { headers: { accept: 'application/json' } }, (res) => {
      const status = res.statusCode || 0
      if (status < 200 || status >= 300) {
        res.resume()
        resolve(null)
        return
      }
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => {
        body += chunk
        if (body.length > 4_000_000) {
          try { req.destroy() } catch { /* ignore */ }
          resolve(null)
        }
      })
      res.on('end', () => {
        try {
          resolve(JSON.parse(body))
        } catch {
          resolve(null)
        }
      })
    })
    req.on('error', () => resolve(null))
    req.setTimeout(timeoutMs, () => {
      try { req.destroy() } catch { /* ignore */ }
      resolve(null)
    })
  })
}

const HTTP_METHODS = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options']

async function fetchOpenApiSummary(base) {
  const root = String(base || '').replace(/\/+$/, '')
  if (!/^https?:\/\//i.test(root)) return { ok: false, error: '仅支持 http/https 地址' }
  const spec = await fetchJsonBody(`${root}/openapi.json`)
  if (!spec || typeof spec !== 'object' || !spec.paths || typeof spec.paths !== 'object') {
    return { ok: false, error: '未读取到 openapi.json' }
  }
  const endpoints = []
  for (const [p, ops] of Object.entries(spec.paths)) {
    if (!ops || typeof ops !== 'object') continue
    for (const [method, op] of Object.entries(ops)) {
      if (!HTTP_METHODS.includes(method)) continue
      endpoints.push({
        method: method.toUpperCase(),
        path: String(p),
        summary:
          op && typeof op.summary === 'string'
            ? op.summary
            : op && typeof op.operationId === 'string'
              ? op.operationId
              : '',
      })
      if (endpoints.length >= 200) break
    }
    if (endpoints.length >= 200) break
  }
  return {
    ok: true,
    title: spec.info && typeof spec.info.title === 'string' ? spec.info.title : '',
    version: spec.info && typeof spec.info.version === 'string' ? spec.info.version : '',
    endpoints,
  }
}

/**
 * 挑选用户能真正打开的入口地址。
 *
 * 原则：只有返回 HTML 的地址才算「页面」。健康检查、metrics、业务接口都是 JSON，
 * 把它们当访问地址会让浏览器显示一串原始响应（例如 {"status":"healthy"}），
 * 看起来像“打开了页面”，实际什么也操作不了。
 * 顺序：根路径（必须是 HTML）→ /docs、/redoc（换成本地接口视图）→ 本地接口视图
 * （只要 openapi.json 可读）→ 没有页面时返回 listening，交给对话提示。
 */
async function pickLandingUrl(base) {
  const root = await probePage(base + '/')
  // 任何 HTTP 响应（含 404）都说明服务已在监听；用来区分「还没起来」和「起来了但没有页面」
  let listening = root.status > 0
  if (isHtmlPage(root)) return { url: base + '/', status: root.status }

  for (const p of ['/docs', '/redoc']) {
    const page = await probePage(base + p)
    if (page.status > 0) listening = true
    if (!isHtmlPage(page)) continue
    const result = { url: base + p, status: page.status }
    // /docs、/redoc 的 Swagger/ReDoc 资源写死在 cdn.jsdelivr.net。
    // 实测该 CDN 会抖动（一次 200、下一次连接重置），任何“探测可用”的结论都可能
    // 让内嵌浏览器落到空白页 —— 只要 /openapi.json 可读，就固定用 Bridge 生成的
    // 本地接口视图；页面顶部保留原生 Swagger UI 入口。
    const spec = await fetchJsonBody(base + '/openapi.json')
    if (spec && typeof spec === 'object' && spec.paths) {
      const viewerUrl = await buildLocalOpenApiViewerUrl(base)
      if (viewerUrl) {
        result.url = viewerUrl
        result.localViewer = true
        result.baseUrl = base
        result.nativeDocsUrl = base + p
      }
    }
    return result
  }

  // 没有 HTML 页面，但服务确实在跑：若暴露了 openapi.json，
  // 本地接口视图仍然是可用入口（纯 API 服务没有网页可打开）。
  if (listening) {
    const spec = await fetchJsonBody(base + '/openapi.json')
    if (spec && typeof spec === 'object' && spec.paths) {
      const viewerUrl = await buildLocalOpenApiViewerUrl(base)
      if (viewerUrl) {
        return {
          url: viewerUrl,
          status: 200,
          localViewer: true,
          baseUrl: base,
        }
      }
    }
  }
  return { url: base, status: 0, listening }
}

/**
 * 把「服务自己打印/推断出来的地址」收敛成真正能打开的页面地址。
 * 打印的地址带路径（如 /api、/health）时只认它本身；是 JSON 就用根地址重新挑入口，
 * 根地址也没有页面时返回 url: null —— 托管预览同样不能把接口当页面打开。
 */
async function resolvePageUrl(candidate) {
  const raw = String(candidate || '').trim()
  if (!raw) return { url: null, status: 0, listening: false }
  let parsed
  try {
    parsed = new URL(raw)
  } catch {
    return { url: null, status: 0, listening: false }
  }
  if (!/^https?:$/.test(parsed.protocol)) return { url: null, status: 0, listening: false }
  if (parsed.pathname && parsed.pathname !== '/') {
    const probe = await probePage(raw)
    return isHtmlPage(probe)
      ? { url: raw, status: probe.status, listening: true }
      : { url: null, status: probe.status, listening: probe.status > 0 }
  }
  const landing = await pickLandingUrl(parsed.origin)
  return {
    url: isOpenablePage(landing) ? landing.url : null,
    status: landing.status,
    listening: Boolean(landing.listening || landing.status > 0),
  }
}

/** 页面级探测过、可直接给用户打开的地址才算就绪（2xx/3xx）。 */
function isOpenablePage(landing) {
  return Boolean(landing && landing.url && landing.status >= 200 && landing.status < 400)
}


/**
 * 启动命令因端口被占用退出时，如果那个端口上已经是一个可打开的页面
 * （通常是同一项目上一次启动的实例），直接复用，而不是报"启动失败"。
 */
async function reuseRunningPreview(base, workspaceDir, rel, port, command) {
  const landing = await pickLandingUrl(base)
  if (!isOpenablePage(landing)) return null
  state = {
    kind: 'python',
    port,
    url: landing.url,
    server: null,
    process: null,
    cwd: workspaceDir,
    label: `Python API · ${rel}`,
    entryRel: rel,
  }
  return {
    ok: true,
    url: landing.url,
    baseUrl: base,
    listening: true,
    reusedPort: port,
    kind: 'python',
    label: state.label,
    entryRel: rel,
    port,
    command,
    guide: buildPythonPreviewGuide(workspaceDir),
  }
}

async function startPythonPreview(workspaceDir, entryRel) {
  let rel = entryRel || findPythonServerEntry(workspaceDir)
  let abs = rel ? path.join(workspaceDir, rel) : ''
  if (!rel || !fs.existsSync(abs)) {
    const ensured = ensurePreviewAppPy(workspaceDir)
    if (ensured) {
      rel = ensured
      abs = path.join(workspaceDir, rel)
    }
  }
  if (!rel || !fs.existsSync(abs)) {
    return {
      ok: false,
      error: '未找到 Python 入口或 auth 模块',
      guide: buildPythonPreviewGuide(workspaceDir),
    }
  }

  // 自带 runner 的入口会用到项目配置端口；framework runner 每次取空闲端口。
  const flaskPort = detectFlaskPort(workspaceDir, rel)
  if (flaskPort) await killPort(flaskPort)

  const port = await findFreePort()
  const spec = buildPythonLaunchSpec(workspaceDir, rel, port)

  if (spec.mode === 'uvicorn' || spec.mode === 'flask') {
    return spawnFrameworkPreview(spec, workspaceDir, rel)
  }

  // 直接执行的入口（Flask app.run / aiohttp / uvicorn.run）：清理常见端口后原样启动。
  for (const p of [5000, 5002, 8000]) {
    if (p !== flaskPort) await killPort(p)
  }
  return spawnAndWaitForPythonUrl(spec, workspaceDir, rel)
}

async function spawnFrameworkPreview(spec, workspaceDir, rel) {
  const child = spawn(spec.pythonBin, spec.args, {
    cwd: workspaceDir,
    env: { ...process.env, PYTHONUNBUFFERED: '1' },
    shell: process.platform === 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  const onData = (c) => { output += c.toString() }
  child.stdout?.on('data', onData)
  child.stderr?.on('data', onData)

  const ready = await waitForHttpReady(child, spec.url)
  if (!ready) {
    try { child.kill('SIGTERM') } catch { /* ignore */ }
    const busyPort = extractBusyPorts(output)[0]
    if (busyPort) {
      const reused = await reuseRunningPreview(
        `http://127.0.0.1:${busyPort}`,
        workspaceDir,
        rel,
        busyPort,
        spec.command,
      )
      if (reused) return reused
    }
    return pythonFailureResult(output, workspaceDir, rel, spec.port)
  }

  const landing = await pickLandingUrl(spec.url)
  // 根路径 404 / 只有 JSON 接口的服务没有可打开的页面：不把 base 当入口。
  const openUrl = isOpenablePage(landing) ? landing.url : null
  setPythonPreviewState(child, openUrl, workspaceDir, rel, spec.port)
  return {
    ok: true,
    url: openUrl,
    baseUrl: spec.url,
    listening: Boolean(landing.listening || landing.status > 0),
    kind: 'python',
    label: state.label,
    entryRel: rel,
    port: spec.port,
    command: spec.command,
    guide: buildPythonPreviewGuide(workspaceDir),
  }
}

async function spawnAndWaitForPythonUrl(spec, workspaceDir, rel) {
  const child = spawn(spec.pythonBin, spec.args, {
    cwd: workspaceDir,
    env: { ...process.env, PYTHONUNBUFFERED: '1' },
    shell: process.platform === 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  let output = ''
  const onData = (c) => { output += c.toString() }
  child.stdout?.on('data', onData)
  child.stderr?.on('data', onData)

  // 先等 stdout/stderr 里出现 URL；没有就轮询完整输出。
  let url = await waitForDevServerUrl(child, [], 15000)
  if (!url && child.exitCode == null) {
    const deadline = Date.now() + 25000
    while (!extractUrlFromOutput(output) && Date.now() < deadline) {
      if (child.exitCode != null) break
      // 端口被占用时进程会立刻退出，没必要再等满 25s。
      if (extractBusyPorts(output).length > 0) break
      await new Promise((r) => setTimeout(r, 500))
    }
    url = extractUrlFromOutput(output) || null
  }
  if (url && output) {
    const fromOutput = extractUrlFromOutput(output)
    if (fromOutput && fromOutput !== url) url = fromOutput
  }

  if (!url) {
    try { child.kill('SIGTERM') } catch { /* ignore */ }
    const busyPort = extractBusyPorts(output)[0]
    if (busyPort) {
      const reused = await reuseRunningPreview(
        `http://127.0.0.1:${busyPort}`,
        workspaceDir,
        rel,
        busyPort,
        spec.command,
      )
      if (reused) return reused
    }
    return pythonFailureResult(output, workspaceDir, rel, null)
  }

  // 进程自己打印的地址可能就是一个 JSON 接口（/health、/metrics 一类），
  // 必须再探测一次：只有 HTML 页面才作为访问地址，否则宁可不给。
  const printed = url.replace(/\/health\/?$/, '') || url
  const resolved = await resolvePageUrl(printed)
  const openUrl = resolved.url
  // 端口必须取自服务自己打印的地址（openUrl 可能是 Bridge 的本地接口视图端口）。
  const portMatch = printed.match(/:(\d{2,5})/)
  setPythonPreviewState(child, openUrl, workspaceDir, rel, portMatch ? parseInt(portMatch[1], 10) : null)
  return {
    ok: true,
    url: openUrl,
    baseUrl: (() => {
      try {
        return new URL(printed).origin
      } catch {
        return ''
      }
    })(),
    listening: Boolean(resolved.listening || resolved.status > 0),
    kind: 'python',
    label: state.label,
    entryRel: rel,
    port: state.port,
    command: spec.command,
    guide: buildPythonPreviewGuide(workspaceDir),
  }
}

function setPythonPreviewState(child, url, workspaceDir, rel, port) {
  state = {
    kind: 'python',
    port,
    url,
    server: null,
    process: child,
    cwd: workspaceDir,
    label: `Python API · ${rel}`,
    entryRel: rel,
  }
  child.on('exit', () => {
    if (state.process === child) {
      state.url = null
      state.kind = null
    }
  })
}


function enrichRunPlan(plan, workspaceDir) {
  if (!plan?.ok || !workspaceDir) return plan
  if (plan.cwd) {
    const rel = path.relative(workspaceDir, plan.cwd).replace(/\\/g, '/')
    plan.cwdRel = !rel || rel === '.' ? '' : rel
  }
  // 注入项目上下文 — 必须在 terminalCommand 之前，以便获取 venv 等信息
  const ctx = gatherProjectContext(workspaceDir, plan)
  if (ctx) plan.ctx = ctx

  if (plan.kind === 'npm-script' && plan.script) {
    const base = `npm run ${plan.script}`
    plan.command = base
    plan.terminalCommand =
      plan.cwdRel && plan.cwdRel !== '.'
        ? `cd "${plan.cwdRel}" && ${base}`
        : base
  } else if (plan.kind === 'python' && plan.entryRel) {
    // 手动命令必须和实际启动方式一致：只有 app 对象的 FastAPI/Flask 入口
    // 需要 runner，直接 python main.py 是空跑。
    const spec = buildPythonLaunchSpec(workspaceDir, plan.entryRel, 8000)
    plan.launchMode = spec.mode
    plan.terminalCommand = spec.command
  }
  return plan
}

/**
 * @param {string} workspaceDir
 * @param {{ hint?: string, preferStatic?: boolean, preferPython?: boolean }} [opts]
 */
function detectProjectRunPlan(workspaceDir, opts) {
  const hint = String(opts?.hint || opts?.userLine || '').trim()
  const userLine = String(opts?.userLine || opts?.hint || '').trim()
  const preferStatic = Boolean(opts?.preferStatic)
  const preferPython = Boolean(opts?.preferPython) || /py|python|后端|api|接口|flask|auth|django|fastapi/i.test(hint)
  const wantRunProject =
    /(?:运行|启动|run|start).*(?:项目|应用|dev|开发服务器|本地服务)/i.test(userLine) ||
    /^(?:运行|启动)\s*项目/i.test(userLine)

  if (!workspaceDir || !fs.existsSync(workspaceDir)) {
    return { ok: false, error: '未选择工作区或工作区不存在', kind: 'none' }
  }

  // ── 先收集所有信号，再做决策（综合判断而非贪心匹配） ──

  const pyEntry = findPythonServerEntry(workspaceDir)
  const authModules = listAuthPythonModules(workspaceDir)

  const npmRoot = detectNpmScript(workspaceDir)
  const npmWeb = detectNpmScript(path.join(workspaceDir, 'web'))
  let npmSub = npmWeb
  if (!npmSub) {
    for (const sub of ['frontend', 'app', 'client', 'src']) {
      const found = detectNpmScript(path.join(workspaceDir, sub))
      if (found) { npmSub = found; break }
    }
  }
  const npm = npmRoot || npmSub

  const html = pickHtmlEntry(workspaceDir, hint)

  // ── 决策 ──

  // 1) 显式偏好 Python → 直接返回
  if (preferPython && (pyEntry || authModules.length)) {
    return {
      ok: true,
      kind: 'python',
      entryRel: pyEntry || 'src/backend/preview_app.py',
      label: 'Python API 预览',
      cwd: workspaceDir,
    }
  }

  if (wantRunProject) {
    // "运行项目" 优先级：npm 脚本 > Python 服务 > HTML 静态预览
    if (npm) {
      return {
        ok: true,
        kind: 'npm-script',
        script: npm.script,
        command: `npm run ${npm.script}`,
        label: npm.label,
        cwd: npm.cwd,
      }
    }
    if (pyEntry) {
      return {
        ok: true,
        kind: 'python',
        entryRel: pyEntry,
        label: `Python · ${pyEntry}`,
        cwd: workspaceDir,
      }
    }
    if (html) {
      return {
        ok: true,
        kind: 'static',
        entryRel: html.rel,
        label: `静态预览 · ${html.rel}`,
        cwd: workspaceDir,
      }
    }
    return {
      ok: false,
      kind: 'none',
      error: '未检测到可运行的项目配置',
      scanSummary: buildScanSummary(workspaceDir),
    }
  }

  // "预览" 优先级：静态（有偏好时）> npm > Python > HTML 兜底
  if (html && (preferStatic || /页面|html|登录|register|静态|界面|效果/i.test(hint) || !npm)) {
    return {
      ok: true,
      kind: 'static',
      entryRel: html.rel,
      label: `静态预览 · ${html.rel}`,
      cwd: workspaceDir,
    }
  }

  if (npm) {
    return {
      ok: true,
      kind: 'npm-script',
      script: npm.script,
      command: `npm run ${npm.script}`,
      label: npm.label,
      cwd: npm.cwd,
    }
  }

  if (pyEntry) {
    return {
      ok: true,
      kind: 'python',
      entryRel: pyEntry,
      label: `Python · ${pyEntry}`,
      cwd: workspaceDir,
    }
  }

  if (html) {
    return {
      ok: true,
      kind: 'static',
      entryRel: html.rel,
      label: `静态预览 · ${html.rel}`,
      cwd: workspaceDir,
    }
  }

  return {
    ok: false,
    kind: 'none',
    error: '未检测到可运行的项目配置',
    scanSummary: buildScanSummary(workspaceDir),
  }
}

/**
 * 生成扫描摘要，在检测失败时向用户说明扫描了哪些内容
 */
function buildScanSummary(workspaceDir) {
  const summary = []

  const rootPkg = readJsonSafe(path.join(workspaceDir, 'package.json'))
  const webPkg = readJsonSafe(path.join(workspaceDir, 'web/package.json'))

  if (rootPkg?.scripts) {
    const names = Object.keys(rootPkg.scripts).slice(0, 6)
    summary.push(`根目录 package.json 脚本：${names.map((n) => `\`${n}\``).join('、')}`)
  } else {
    summary.push('根目录 package.json：未找到')
  }

  if (webPkg?.scripts) {
    const names = Object.keys(webPkg.scripts).slice(0, 6)
    summary.push(`web/package.json 脚本：${names.map((n) => `\`${n}\``).join('、')}`)
  }

  // Python 生态检测：入口 + 配置 + 依赖
  const pyEntry = findPythonServerEntry(workspaceDir)
  const pySignals = []
  if (fs.existsSync(path.join(workspaceDir, 'requirements.txt'))) pySignals.push('requirements.txt')
  if (fs.existsSync(path.join(workspaceDir, 'setup.py'))) pySignals.push('setup.py')
  if (fs.existsSync(path.join(workspaceDir, 'pyproject.toml'))) pySignals.push('pyproject.toml')
  if (fs.existsSync(path.join(workspaceDir, 'Pipfile'))) pySignals.push('Pipfile')
  const venvDirs = ['venv', '.venv', 'env', '.env'].filter((v) => {
    const vp = path.join(workspaceDir, v)
    try { return fs.existsSync(vp) && fs.statSync(vp).isDirectory() } catch { return false }
  })
  if (venvDirs.length) pySignals.push(`虚拟环境：${venvDirs[0]}/`)

  if (pyEntry || pySignals.length) {
    const parts = []
    if (pyEntry) parts.push(`入口：${pyEntry}`)
    if (pySignals.length) parts.push(pySignals.join('、'))
    summary.push(`Python 项目：${parts.join('，')}`)
  } else {
    summary.push('Python 入口：未找到 app.py / main.py / manage.py / run.py')
  }

  const htmlHits = listHtmlFiles(workspaceDir, 3)
  if (htmlHits.length > 0) {
    const names = htmlHits.slice(0, 4).map((h) => h.rel).join('、')
    summary.push(`HTML 文件：${names}${htmlHits.length > 4 ? ' …' : ''}`)
  } else {
    summary.push('HTML 文件：未找到可预览的静态页面')
  }

  return summary
}

function detectProjectRunPlanEnriched(workspaceDir, opts) {
  return enrichRunPlan(detectProjectRunPlan(workspaceDir, opts), workspaceDir)
}

/**
 * 准备「在集成终端运行」的命令：Python 启动命令里写死的端口换成当前空闲端口，
 * 避免上一次运行残留的 8000/5000 占用导致终端里直接报 address already in use。
 */
async function prepareTerminalCommand(plan) {
  if (!plan || !plan.ok) return plan
  const command = String(plan.terminalCommand || '').trim()
  if (!command) return plan
  const match = command.match(/--port\s+(\d{2,5})/)
  if (!match) return plan
  const port = await findFreePort()
  plan.terminalCommand = command.replace(match[0], `--port ${port}`)
  plan.port = port
  plan.url = `http://127.0.0.1:${port}`
  return plan
}

function safeJoinWorkspace(root, reqPath) {
  const rootResolved = path.resolve(root)
  const prefix = rootResolved.endsWith(path.sep) ? rootResolved : rootResolved + path.sep
  let p = decodeURIComponent(String(reqPath || '/').split('?')[0])
  if (p === '/') return null
  p = p.replace(/^[/\\]+/, '')
  if (!p || p.includes('..')) return null
  const abs = path.resolve(rootResolved, p)
  if (abs !== rootResolved && !abs.startsWith(prefix)) return null
  return abs
}

async function startStaticPreview(workspaceDir, entryRel) {
  const port = await findFreePort()
  const root = path.resolve(workspaceDir)
  const server = http.createServer((req, res) => {
    try {
      let reqPath = String(req.url || '/').split('?')[0]
      if (reqPath === '/' || reqPath === '') reqPath = `/${entryRel}`
      const abs = safeJoinWorkspace(root, reqPath)
      if (!abs) {
        res.writeHead(403)
        res.end('Forbidden')
        return
      }
      let filePath = abs
      if (fs.existsSync(filePath) && fs.statSync(filePath).isDirectory()) {
        filePath = path.join(filePath, 'index.html')
      }
      if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
        res.writeHead(404)
        res.end('Not Found')
        return
      }
      const ext = path.extname(filePath).toLowerCase()
      res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' })
      fs.createReadStream(filePath).pipe(res)
    } catch {
      res.writeHead(500)
      res.end('Internal Error')
    }
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', resolve)
  })

  const url = `http://127.0.0.1:${port}/${entryRel.replace(/^[/\\]+/, '')}`
  return { server, port, url }
}

function extractUrlFromOutput(text) {
  const m = String(text || '').match(/\bhttps?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):\d{2,5}\/?[^\s)\]'"]*/i)
  if (!m) return null
  const url = m[0].replace(/[)\]'"]+$/, '')
  // 监听 0.0.0.0 / [::] 的日志不能直接给用户打开，换成本机回环地址。
  return url.replace(/\/\/(?:0\.0\.0\.0|\[::1?\])(?=:)/, '//127.0.0.1')
}

async function waitForDevServerUrl(child, fallbackUrls, timeoutMs = 12000) {
  /** @type {string | null} */
  let found = null
  /** @type {string} */
  let allOutput = ''
  const onData = (chunk) => {
    const s = chunk.toString()
    allOutput += s
    const u = extractUrlFromOutput(s)
    if (u) found = u
  }
  child.stdout?.on('data', onData)
  child.stderr?.on('data', onData)

  const started = Date.now()
  while (!found && Date.now() - started < timeoutMs) {
    if (child.exitCode != null) break
    if (extractBusyPorts(allOutput).length > 0) break
    await new Promise((r) => setTimeout(r, 250))
  }
  if (found) return found

  // 循环结束后再用积累的完整输出提取一次（防止 chunk 切割导致漏过）
  const fromFull = extractUrlFromOutput(allOutput)
  if (fromFull) return fromFull

  for (const u of fallbackUrls) {
    try {
      const ok = await fetchHead(u)
      if (ok) return u
    } catch {
      /* try next */
    }
  }
  return null
}

function fetchHead(url) {
  return new Promise((resolve, reject) => {
    http
      .get(url, (res) => {
        res.resume()
        resolve(res.statusCode && res.statusCode < 500)
      })
      .on('error', reject)
      .setTimeout(800, () => reject(new Error('timeout')))
  })
}

async function startNpmPreview(cwd, script) {
  const child = spawn('npm', ['run', script], {
    cwd,
    env: { ...process.env, BROWSER: 'none', CI: '1' },
    shell: process.platform === 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: false,
  })

  const fallbacks = [
    'http://127.0.0.1:5173',
    'http://127.0.0.1:3000',
    'http://127.0.0.1:8080',
    'http://127.0.0.1:4173',
  ]
  const url = await waitForDevServerUrl(child, fallbacks)
  if (!url) {
    try {
      child.kill('SIGTERM')
    } catch {
      /* ignore */
    }
    return { ok: false, error: `已执行 npm run ${script}，但未在 12s 内检测到本地预览 URL` }
  }
  // dev server 打印的地址同样要确认是页面：库模式（只有接口/无 index.html）不自动打开。
  const resolved = await resolvePageUrl(url)
  return {
    ok: true,
    process: child,
    url: resolved.url,
    baseUrl: url,
    listening: Boolean(resolved.listening || resolved.status > 0),
  }
}

async function stopPreview() {
  if (state.server) {
    await new Promise((resolve) => state.server.close(() => resolve()))
  }
  if (state.process && state.process.exitCode == null) {
    try {
      state.process.kill('SIGTERM')
    } catch {
      /* ignore */
    }
  }
  state = {
    kind: null,
    port: null,
    url: null,
    process: null,
    server: null,
    cwd: null,
    label: null,
    entryRel: null,
  }
}

/**
 * @param {string} workspaceDir
 * @param {{ hint?: string, preferStatic?: boolean }} [opts]
 */
async function startProjectPreview(workspaceDir, opts) {
  await stopPreview()
  const entryRelOpt =
    typeof opts?.entryRel === 'string' ? opts.entryRel.replace(/^[/\\]+/, '').trim() : ''
  if (entryRelOpt && !entryRelOpt.includes('..')) {
    const abs = path.join(workspaceDir, entryRelOpt)
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      const { server, port, url } = await startStaticPreview(workspaceDir, entryRelOpt)
      state = {
        kind: 'static',
        port,
        url,
        server,
        process: null,
        cwd: workspaceDir,
        label: `静态预览 · ${entryRelOpt}`,
        entryRel: entryRelOpt,
      }
      return {
        ok: true,
        url,
        kind: 'static',
        label: state.label,
        entryRel: entryRelOpt,
        port,
      }
    }
  }
  const plan = detectProjectRunPlan(workspaceDir, opts)
  if (!plan.ok) return { ok: false, error: plan.error || '无法启动预览' }

  if (plan.kind === 'python') {
    const r = await startPythonPreview(plan.cwd, plan.entryRel)
    if (!r.ok) return r
    return r
  }

  if (plan.kind === 'static') {
    const { server, port, url } = await startStaticPreview(plan.cwd, plan.entryRel)
    state = {
      kind: 'static',
      port,
      url,
      server,
      process: null,
      cwd: plan.cwd,
      label: plan.label,
      entryRel: plan.entryRel,
    }
    return {
      ok: true,
      url,
      kind: 'static',
      label: plan.label,
      entryRel: plan.entryRel,
      port,
      plan,
    }
  }

  if (plan.kind === 'npm-script') {
    const r = await startNpmPreview(plan.cwd, plan.script)
    if (!r.ok) return r
    state = {
      kind: 'npm-script',
      port: null,
      url: r.url,
      server: null,
      process: r.process,
      cwd: plan.cwd,
      label: plan.label,
      entryRel: null,
    }
    r.process?.on('exit', () => {
      if (state.process === r.process) {
        state.url = null
        state.kind = null
      }
    })
    return {
      ok: true,
      url: r.url,
      baseUrl: r.baseUrl,
      listening: r.listening,
      kind: 'npm-script',
      label: plan.label,
      command: plan.command,
      plan,
    }
  }

  return { ok: false, error: '不支持的预览类型' }
}

function getProjectPreviewStatus() {
  // 服务在跑但没有页面（纯 API）时 running 仍为 true；url 保持 null，绝不回填 base。
  const alive = Boolean(state.server || (state.process && state.process.exitCode == null))
  const running = Boolean(state.kind && alive)
  return {
    ok: true,
    running,
    url: running ? state.url : null,
    kind: running ? state.kind : null,
    label: running ? state.label : null,
    entryRel: running ? state.entryRel : null,
    port: running ? state.port : null,
    cwd: running ? state.cwd : null,
  }
}

module.exports = {
  detectProjectRunPlan: detectProjectRunPlanEnriched,
  detectProjectRunPlanRaw: detectProjectRunPlan,
  enrichRunPlan,
  startProjectPreview,
  stopPreview,
  getProjectPreviewStatus,
  buildPythonPreviewGuide,
  listAuthPythonModules,
  // 供回归脚本直接验证入口选择/启动方式/错误归纳
  findPythonServerEntry,
  buildPythonLaunchSpec,
  summarizePythonFailure,
  pickLandingUrl,
  resolvePageUrl,
  fetchOpenApiSummary,
  findFreePort,
  prepareTerminalCommand,
}
