import {
  getWorkbenchHttpPort,
  getWorkbenchUiPort,
  getWorkbenchWsPort,
} from "@/lib/bridge-connection-error";
import { extractBusyPorts } from "@/lib/port-busy";

export type ForwardedPort = {
  id: string;
  port: number;
  address: string;
  url: string;
  label: string;
  source: string;
};

const PORT_URL_RE =
  /(?:https?:\/\/)?(?:127\.0\.0\.1|localhost|\[::1\]|0\.0\.0\.0):(\d{2,5})\b/gi;

function buildKnownPorts(): Omit<ForwardedPort, "id">[] {
  const ui = getWorkbenchUiPort();
  const http = getWorkbenchHttpPort();
  const ws = getWorkbenchWsPort();
  return [
    {
      port: ui,
      address: `127.0.0.1:${ui}`,
      url: `http://127.0.0.1:${ui}`,
      label: "工作台 UI（Vite）",
      source: "工作台",
    },
    {
      port: http,
      address: `127.0.0.1:${http}`,
      url: `http://127.0.0.1:${http}`,
      label: "Web 桥接 API",
      source: "桥接",
    },
    {
      port: ws,
      address: `127.0.0.1:${ws}`,
      url: `ws://127.0.0.1:${ws}`,
      label: "Web 桥接 WebSocket",
      source: "桥接",
    },
  ];
}

const ports = new Map<number, ForwardedPort>();
const listeners = new Set<() => void>();

/** 终端里出现的「端口已被占用」提示（框架自己报的端口），供运行流程复用已启动实例。 */
export type BusyPortHit = { port: number; at: number };
const busyPortHits: BusyPortHit[] = [];
const BUSY_HITS_CAP = 64;

function workbenchOwnPorts(): number[] {
  return [getWorkbenchUiPort(), getWorkbenchHttpPort(), getWorkbenchWsPort()];
}

export function getBusyPortHits(): ReadonlyArray<BusyPortHit> {
  return busyPortHits;
}

let portsSnapshot: ForwardedPort[] = rebuildPortsSnapshot();

function rebuildPortsSnapshot(): ForwardedPort[] {
  return [...ports.values()].sort((a, b) => a.port - b.port);
}

function emit() {
  portsSnapshot = rebuildPortsSnapshot();
  listeners.forEach((fn) => fn());
}

function upsert(p: Omit<ForwardedPort, "id">) {
  const existing = ports.get(p.port);
  if (existing && existing.source !== p.source && existing.source !== "auto") return;
  ports.set(p.port, { ...p, id: `port-${p.port}` });
}

export function subscribePorts(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function getForwardedPorts(): ForwardedPort[] {
  return portsSnapshot;
}

export function initKnownPorts() {
  for (const p of buildKnownPorts()) upsert(p);
  emit();
}

export function scanTextForPorts(text: string, source = "auto") {
  if (!text) return;
  // 先记下「端口被占用」提示：它不产生可打开地址，但运行流程要靠它决定复用还是报错。
  const busy = extractBusyPorts(text).filter((p) => !workbenchOwnPorts().includes(p));
  if (busy.length > 0) {
    const now = Date.now();
    for (const port of busy) busyPortHits.push({ port, at: now });
    if (busyPortHits.length > BUSY_HITS_CAP) {
      busyPortHits.splice(0, busyPortHits.length - BUSY_HITS_CAP);
    }
  }
  let m: RegExpExecArray | null;
  PORT_URL_RE.lastIndex = 0;
  while ((m = PORT_URL_RE.exec(text))) {
    const port = Number(m[1]);
    if (port < 1 || port > 65535) continue;
    upsert({
      port,
      address: `127.0.0.1:${port}`,
      url: `http://127.0.0.1:${port}`,
      label: `端口 ${port}`,
      source,
    });
  }
  emit();
}

export function registerPort(port: number, label: string, source: string, url?: string) {
  upsert({
    port,
    address: `127.0.0.1:${port}`,
    url: url ?? `http://127.0.0.1:${port}`,
    label,
    source,
  });
  emit();
}
