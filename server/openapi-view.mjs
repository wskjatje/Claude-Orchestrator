/**
 * 本地 OpenAPI 视图（不依赖外网 CDN）。
 *
 * 背景：FastAPI 的 /docs、/redoc 把 Swagger/ReDoc 资源写死在 cdn.jsdelivr.net。
 * 网络不可达时页面 200 但永远空白 —— 桌面 / Web 的内嵌浏览器都打不开。
 * 这里由 Bridge 直接读取目标服务的 /openapi.json，生成自包含 HTML，
 * 用户仍在内嵌浏览器里查看接口，不依赖任何外部静态资源。
 *
 * 仅允许本机 http 地址，避免被当成任意 URL 抓取器（SSRF）。
 */
import http from 'node:http'

const FETCH_TIMEOUT_MS = 4000

function isLocalHttpUrl(raw) {
  try {
    const u = new URL(raw)
    if (u.protocol !== 'http:') return false
    const host = u.hostname.toLowerCase()
    return host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1' || host === '0.0.0.0'
  } catch {
    return false
  }
}

function fetchJson(url, timeoutMs = FETCH_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let settled = false
    const done = (v) => {
      if (settled) return
      settled = true
      resolve(v)
    }
    let req
    try {
      req = http.get(url, { headers: { accept: 'application/json' } }, (res) => {
        const status = res.statusCode || 0
        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume()
          const next = new URL(res.headers.location, url).toString()
          if (!isLocalHttpUrl(next)) {
            done(null)
            return
          }
          void fetchJson(next, timeoutMs).then(done)
          return
        }
        if (status < 200 || status >= 300) {
          res.resume()
          done(null)
          return
        }
        let body = ''
        res.setEncoding('utf8')
        res.on('data', (c) => {
          body += c
          if (body.length > 4_000_000) {
            try {
              req.destroy()
            } catch {
              /* ignore */
            }
            done(null)
          }
        })
        res.on('end', () => {
          try {
            done(JSON.parse(body))
          } catch {
            done(null)
          }
        })
      })
    } catch {
      done(null)
      return
    }
    req.on('error', () => done(null))
    req.setTimeout(timeoutMs, () => {
      try {
        req.destroy()
      } catch {
        /* ignore */
      }
      done(null)
    })
  })
}

function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

const METHOD_ORDER = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options']

function collectEndpoints(spec) {
  const out = []
  const paths = spec && typeof spec.paths === 'object' ? spec.paths : {}
  for (const [p, ops] of Object.entries(paths)) {
    if (!ops || typeof ops !== 'object') continue
    for (const [method, op] of Object.entries(ops)) {
      const m = method.toLowerCase()
      if (!METHOD_ORDER.includes(m)) continue
      const params = Array.isArray(op?.parameters) ? op.parameters : []
      const paramLines = params
        .filter((x) => x && typeof x === 'object')
        .map((x) => {
          const where = x.in || 'query'
          const required = x.required ? '必填' : '可选'
          const type = x?.schema?.type || x?.schema?.$ref || ''
          return `${where} ${x.name || '(未命名)'}${type ? `: ${type}` : ''}（${required}）`
        })
      const bodyRef = op?.requestBody?.content
        ? Object.keys(op.requestBody.content)[0]
        : ''
      if (bodyRef) paramLines.push(`body: ${bodyRef}`)
      const responses = op?.responses && typeof op.responses === 'object' ? Object.keys(op.responses) : []
      out.push({
        method: m,
        path: String(p),
        summary: typeof op?.summary === 'string' ? op.summary : '',
        description: typeof op?.description === 'string' ? op.description : '',
        tags: Array.isArray(op?.tags) ? op.tags.map(String) : [],
        params: paramLines,
        responses,
        operationId: typeof op?.operationId === 'string' ? op.operationId : '',
      })
    }
  }
  out.sort((a, b) => a.path.localeCompare(b.path) || METHOD_ORDER.indexOf(a.method) - METHOD_ORDER.indexOf(b.method))
  return out
}

function renderHtml({ title, version, base, endpoints, error }) {
  const titleText = title || 'OpenAPI 接口视图'
  const rows = endpoints
    .map((ep) => {
      const search = `${ep.method} ${ep.path} ${ep.summary} ${ep.tags.join(' ')}`.toLowerCase()
      const detailBits = []
      if (ep.description) detailBits.push(`<p class="desc">${escapeHtml(ep.description)}</p>`)
      if (ep.params.length) {
        detailBits.push('<ul class="params">' + ep.params.map((x) => `<li>${escapeHtml(x)}</li>`).join('') + '</ul>')
      }
      if (ep.responses.length) {
        detailBits.push(`<p class="resp">响应：${ep.responses.map((x) => escapeHtml(x)).join(' · ')}</p>`)
      }
      detailBits.push(`<p class="curl"><code>curl ${escapeHtml(base + ep.path)}</code></p>`)
      return `<li class="ep" data-search="${escapeHtml(search)}">
  <button type="button" class="ep-head" aria-expanded="false">
    <span class="method m-${ep.method}">${ep.method.toUpperCase()}</span>
    <span class="path">${escapeHtml(ep.path)}</span>
    <span class="summary">${escapeHtml(ep.summary)}</span>
  </button>
  <div class="ep-detail" hidden>${detailBits.join('')}</div>
</li>`
    })
    .join('\n')

  const nativeLink = error
    ? ''
    : `<a class="native" href="${escapeHtml(base)}/docs" target="_self">原生 Swagger UI ↗</a>`

  const body = error
    ? `<div class="empty"><strong>无法读取 /openapi.json</strong><p>${escapeHtml(error)}</p><p>请确认服务已就绪（端口监听 HTTP），或直接在对话里查看终端输出。</p></div>`
    : endpoints.length
      ? `<input id="filter" type="search" placeholder="筛选路径 / 方法 / 摘要…" autocomplete="off" />
        <p class="count">共 ${endpoints.length} 个接口 · ${escapeHtml(base)}</p>
        <ul id="list">${rows}</ul>`
      : `<div class="empty"><strong>接口清单为空</strong><p>${escapeHtml(base)}/openapi.json 里没有 paths。</p></div>`

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(titleText)} · 本地接口视图</title>
<style>
  :root { color-scheme: light dark; --bg:#fff; --fg:#111; --muted:#666; --line:#e5e5e5; --chip:#f2f2f2; }
  @media (prefers-color-scheme: dark) { :root { --bg:#111; --fg:#eee; --muted:#9a9a9a; --line:#2a2a2a; --chip:#1d1d1d; } }
  * { box-sizing: border-box; }
  body { margin:0; padding:20px 24px; background:var(--bg); color:var(--fg);
    font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"PingFang SC","Hiragino Sans GB",sans-serif; }
  header { display:flex; align-items:baseline; gap:10px; margin-bottom:4px; }
  h1 { font-size:18px; margin:0; }
  .ver, .count { color:var(--muted); font-size:12px; margin:0 0 12px; }
  .native { margin-left:auto; font-size:12px; color:#0b5cad; text-decoration:none; }
  .native:hover { text-decoration:underline; }
  #filter { width:100%; max-width:460px; padding:8px 10px; border:1px solid var(--line); border-radius:8px;
    background:transparent; color:inherit; font:inherit; margin-bottom:12px; }
  #list { list-style:none; margin:0; padding:0; border:1px solid var(--line); border-radius:10px; overflow:hidden; }
  .ep + .ep { border-top:1px solid var(--line); }
  .ep-head { display:flex; align-items:center; gap:10px; width:100%; padding:10px 14px; background:none;
    border:0; color:inherit; font:inherit; text-align:left; cursor:pointer; }
  .ep-head:hover { background:var(--chip); }
  .method { flex:0 0 auto; font:600 11px/1 ui-monospace,SFMono-Regular,Menlo,monospace; padding:5px 7px;
    border-radius:5px; background:var(--chip); text-transform:uppercase; }
  .m-get { color:#0a7d32; } .m-post { color:#0b5cad; } .m-put { color:#a35c00; }
  .m-patch { color:#7a4bd6; } .m-delete { color:#c02626; }
  .path { font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:13px; }
  .summary { color:var(--muted); font-size:12px; margin-left:auto; }
  .ep-detail { padding:0 14px 12px 14px; }
  .desc { margin:0 0 6px; color:var(--muted); }
  .params { margin:0 0 6px; padding-left:18px; color:var(--muted); font-size:12.5px; }
  .resp, .curl { margin:4px 0 0; color:var(--muted); font-size:12px; }
  .curl code { font-family:ui-monospace,SFMono-Regular,Menlo,monospace; }
  .empty { margin-top:24px; padding:16px; border:1px dashed var(--line); border-radius:10px; color:var(--muted); }
  .empty strong { color:var(--fg); }
</style>
</head>
<body>
<header><h1>${escapeHtml(titleText)}</h1><span class="ver">${version ? 'v' + escapeHtml(version) : ''}</span>${nativeLink}</header>
<p class="count">本地接口视图（不依赖 Swagger CDN）</p>
${body}
<script>
  var input = document.getElementById('filter');
  if (input) {
    input.addEventListener('input', function () {
      var q = input.value.trim().toLowerCase();
      document.querySelectorAll('.ep').forEach(function (li) {
        li.style.display = !q || li.getAttribute('data-search').indexOf(q) >= 0 ? '' : 'none';
      });
    });
    input.focus();
  }
  document.querySelectorAll('.ep-head').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var detail = btn.nextElementSibling;
      var open = btn.getAttribute('aria-expanded') === 'true';
      btn.setAttribute('aria-expanded', String(!open));
      if (detail) detail.hidden = open;
    });
  });
</script>
</body>
</html>`
}

/**
 * GET /workbench/openapi-view?url=http://127.0.0.1:PORT
 * 返回自包含 HTML；失败时也返回可读页面，不抛给浏览器空白。
 */
export async function handleOpenApiView(req, res) {
  let parsed
  try {
    parsed = new URL(req.url, 'http://127.0.0.1')
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end('bad request')
    return
  }
  const target = String(parsed.searchParams.get('url') || '').trim()
  const guardError = !target
    ? '缺少 url 参数'
    : !isLocalHttpUrl(target)
      ? '仅支持本机 http 地址（127.0.0.1 / localhost）'
      : ''

  let spec = null
  if (!guardError) {
    spec = await fetchJson(`${target.replace(/\/+$/, '')}/openapi.json`)
  }
  const endpoints = spec ? collectEndpoints(spec) : []
  const title =
    spec && spec.info && typeof spec.info.title === 'string' ? spec.info.title : 'OpenAPI 接口视图'
  const version = spec && spec.info && typeof spec.info.version === 'string' ? spec.info.version : ''
  const html = renderHtml({
    title,
    version,
    base: target,
    endpoints,
    error: guardError || (spec ? '' : '请求 /openapi.json 失败或超时'),
  })
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    // 允许被工作台 iframe（UI 端口 ≠ Bridge 端口）加载；不设 X-Frame-Options
    'Content-Security-Policy': "frame-ancestors *",
  })
  res.end(html)
}

export const __test = { isLocalHttpUrl, collectEndpoints, renderHtml }
