/**
 * 从进程输出里识别「端口已被占用」的通用提示（Web 与 Bridge 共用同一份实现）。
 *
 * 「运行项目」必须先用项目自己的命令启动；但同类项目常常已经在本机跑着
 * （上一次启动、另一个终端、别的 IDE），此时启动命令会因端口占用直接退出。
 * 这里只做一件事：把框架自己说的那个端口号找出来，交给调用方去探测，
 * 是页面就复用，不是页面就如实报告。不认项目名、不写死端口。
 */
export const BUSY_PORT_PATTERNS = [
  // ComfyUI / Flask / werkzeug：「Port 8188 is already in use」「Port 5000 is in use」
  /(?:port|端口)\s*(\d{2,5})\b[^\n]{0,80}?(?:already in use|in use|已被占用|被占用)/gi,
  // uvicorn：「error while attempting to bind on address ('127.0.0.1', 8000): address already in use」
  /\bbind on address\s*\([^)\n]*?(\d{2,5})\)[^\n]{0,40}?(?:in use|已占用)/gi,
  // Go / 通用：「listen tcp 127.0.0.1:8080: bind: address already in use」
  /(?:127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1?\]|::):(\d{2,5})\b[^\n]{0,120}?(?:already in use|in use|被占用)/gi,
  // Node：「listen EADDRINUSE: address already in use :::3000」
  /\bEADDRINUSE\b[^\n]{0,120}?:(\d{2,5})\b/gi,
]

/** 返回输出里提到的、被占用的端口（去重，保持出现顺序）。 */
export function extractBusyPorts(text) {
  const src = String(text || '')
  /** @type {number[]} */
  const out = []
  if (!src) return out
  for (const re of BUSY_PORT_PATTERNS) {
    re.lastIndex = 0
    let m
    while ((m = re.exec(src))) {
      const port = Number(m[1])
      if (port >= 1 && port <= 65535 && !out.includes(port)) out.push(port)
      if (m[0].length === 0) re.lastIndex += 1
    }
  }
  return out
}
