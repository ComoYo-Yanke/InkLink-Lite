'use strict';

/**
 * InkLink Lite — one HTTP page + one binary WebSocket.
 *
 * No WebRTC, no express, no signaling code, no browser clock sync. The iPad
 * sends a Float32Array for every pen sample; this process maps it and injects
 * it immediately through Windows Ink. That is the shortest path we can build
 * without giving up pressure.
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { Worker } = require('node:worker_threads');
const { WebSocketServer } = require('ws');
const { PenInjector } = require('./lib/input');
const { MouseController } = require('./lib/mouse');
const {
  makeMapRect,
  mapToScreen,
  parsePointerPacket,
  clamp,
  INPUT_FLAG_DOWN,
  INPUT_FLAG_UP,
  INPUT_FLAG_CANCEL,
  INPUT_FLAG_SELECT,
  INPUT_FLAG_CLICK,
  INPUT_FLAG_DRAG,
  INPUT_FLAG_DRAG_END,
} = require('./lib/protocol');

const VERSION = '1.0.0';
const PAGE = fs.readFileSync(path.join(__dirname, 'index.html'));
const PAGE_HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};

const requestedPort = Number(process.env.PORT) || 0;
let port = requestedPort || 3000;

const injector = new PenInjector({ backend: process.env.INPUT_BACKEND || 'auto' }).init();
const mouse = new MouseController().init();
let mapMode = process.env.MAP_MODE || 'stretch';
let mapRect =
  mapMode === 'rect'
    ? makeMapRect(injector.screen.width, injector.screen.height, 'stretch')
    : makeMapRect(injector.screen.width, injector.screen.height, mapMode);
if (mapRect.mode === 'stretch') mapMode = 'stretch';

const stats = {
  received: 0,
  invalid: 0,
  injected: 0,
  errors: 0,
  rate: 0,
  injectMs: 0,
  rtt: null,
  lastError: injector.lastError || null,
  lastPacketAt: 0,
  selectMoves: 0,
  selectClicks: 0,
  selectDrags: 0,
  selectDragEnds: 0,
  selectErrors: 0,
};

const SCREEN_PREVIEW_ENABLED = process.env.SCREEN_PREVIEW !== '0';
const SCREEN_FPS = Math.max(1, Math.min(10, Number(process.env.SCREEN_FPS) || 5));
const SCREEN_WIDTH = Math.max(320, Math.min(1600, Number(process.env.SCREEN_WIDTH_PREVIEW) || 960));
const SCREEN_QUALITY = Math.max(30, Math.min(85, Number(process.env.SCREEN_QUALITY) || 55));
let screenWorker = null;
let screenWorkerError = null;
let screenMeta = null;
let firstScreenFrame = false;

let rateCount = 0;
let rateSince = Date.now();
let strokeStartedAt = 0;
let firstPacketLogged = false;

const server = http.createServer((req, res) => {
  const url = (req.url || '/').split('?')[0];
  if (req.method === 'GET' && (url === '/' || url === '/index.html')) {
    res.writeHead(200, PAGE_HEADERS);
    res.end(PAGE);
    return;
  }
  if (req.method === 'GET' && url === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(
      JSON.stringify({
        ok: true,
        app: 'InkLink Lite',
        version: VERSION,
        backend: injector.backend,
        screen: injector.screen,
        stats,
      })
    );
    return;
  }
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not found');
});

const wss = new WebSocketServer({
  server,
  path: '/ws',
  perMessageDeflate: false,
  clientTracking: false,
  maxPayload: 64 * 1024,
});

// ws forwards HTTP server errors to this emitter. Without a listener, that
// re-emission throws before server.on('error') can handle the original error.
wss.on('error', () => {});

const clients = new Set();

function publicBackend() {
  const status = injector.status();
  return {
    mode: status.mode,
    pressure: status.pressure,
    injectionMs: status.injectionMs,
    lastError: status.lastError,
  };
}

function helloPayload() {
  return {
    type: 'hello',
    version: VERSION,
    backend: publicBackend(),
    mouse: mouse.status(),
    screen: injector.screen,
    mapping: mapRect,
    mapMode,
    preview: {
      available: SCREEN_PREVIEW_ENABLED && process.platform === 'win32',
      fps: SCREEN_FPS,
      maxWidth: SCREEN_WIDTH,
      meta: screenMeta,
      error: screenWorkerError,
    },
  };
}

function sendJson(socket, value) {
  if (socket.readyState !== socket.OPEN) return;
  try {
    socket.send(JSON.stringify(value));
  } catch {
    /* socket close is handled by ws */
  }
}

function publishMapping(reason) {
  const payload = {
    type: 'mapping',
    mapping: mapRect,
    mapMode,
    screen: injector.screen,
    reason: reason || '',
  };
  broadcast(payload);
  console.log(
    `[map] ${mapMode}: ${mapRect.width}x${mapRect.height} at ${mapRect.x},${mapRect.y}` +
      (reason ? ` (${reason})` : '')
  );
}

function applyClientMapping(msg) {
  const sw = Math.max(1, injector.screen.width);
  const sh = Math.max(1, injector.screen.height);
  if (msg.mode === 'stretch' || msg.mode === 'fit43') {
    mapMode = msg.mode;
    mapRect = makeMapRect(sw, sh, mapMode);
    publishMapping('client');
    return true;
  }
  if (msg.mode !== 'rect' || !msg.rect) return false;
  const nx1 = clamp(Number(msg.rect.x), 0, 1);
  const ny1 = clamp(Number(msg.rect.y), 0, 1);
  const nx2 = clamp(Number(msg.rect.x) + Number(msg.rect.width), 0, 1);
  const ny2 = clamp(Number(msg.rect.y) + Number(msg.rect.height), 0, 1);
  if (![nx1, ny1, nx2, ny2].every(Number.isFinite)) return false;
  const x = Math.round(Math.min(nx1, nx2) * (sw - 1));
  const y = Math.round(Math.min(ny1, ny2) * (sh - 1));
  const width = Math.max(2, Math.round(Math.abs(nx2 - nx1) * sw));
  const height = Math.max(2, Math.round(Math.abs(ny2 - ny1) * sh));
  mapMode = 'rect';
  mapRect = {
    x: clamp(x, 0, sw - 2),
    y: clamp(y, 0, sh - 2),
    width: Math.min(width, sw - x),
    height: Math.min(height, sh - y),
    mode: 'rect',
    aspect: width / Math.max(1, height),
  };
  publishMapping('calibrated');
  return true;
}

function broadcast(value) {
  const text = JSON.stringify(value);
  for (const client of clients) {
    if (client.ws.readyState !== client.ws.OPEN) continue;
    try {
      client.ws.send(text);
    } catch {
      /* ignore */
    }
  }
}

function previewClients() {
  let count = 0;
  for (const client of clients) if (client.preview) count += 1;
  return count;
}

function sendPreviewJson(value) {
  for (const client of clients) {
    if (!client.preview) continue;
    sendJson(client.ws, value);
  }
}

function stopScreenWorker() {
  const worker = screenWorker;
  screenWorker = null;
  screenMeta = null;
  firstScreenFrame = false;
  if (!worker) return;
  try { worker.postMessage({ type: 'stop' }); } catch {}
  setTimeout(() => {
    try { worker.terminate(); } catch {}
  }, 350).unref();
}

function startScreenWorker() {
  if (screenWorker || !SCREEN_PREVIEW_ENABLED || process.platform !== 'win32') return;
  try {
    screenWorkerError = null;
    firstScreenFrame = false;
    const worker = new Worker(path.join(__dirname, 'lib', 'screen-worker.js'), {
      workerData: {
        maxWidth: SCREEN_WIDTH,
        maxHeight: 600,
        quality: SCREEN_QUALITY,
        fps: SCREEN_FPS,
      },
    });
    screenWorker = worker;

    worker.on('message', (message) => {
      if (screenWorker !== worker) return;
      if (message?.type === 'ready') {
        screenMeta = {
          width: message.width,
          height: message.height,
          screenWidth: message.screenWidth,
          screenHeight: message.screenHeight,
        };
        sendPreviewJson({ type: 'preview-ready', ...screenMeta, fps: SCREEN_FPS });
        console.log(
          `[screen] Preview ${message.width}x${message.height} from ${message.screenWidth}x${message.screenHeight} @ ${SCREEN_FPS} fps`
        );
        return;
      }
      if (message?.type === 'frame') {
        if (!firstScreenFrame) {
          firstScreenFrame = true;
          console.log(
            `[screen] First preview frame: ${message.data.length} bytes, capture ${message.captureMs} ms, encode ${message.encodeMs} ms`
          );
        }
        const payload = Buffer.concat([Buffer.from([1]), Buffer.from(message.data)]);
        for (const client of clients) {
          if (!client.preview || client.ws.readyState !== client.ws.OPEN) continue;
          if (client.ws.bufferedAmount > 2 * 1024 * 1024) continue;
          try {
            client.ws.send(payload, { binary: true });
          } catch {
            /* ignore */
          }
        }
        return;
      }
      if (message?.type === 'error') {
        screenWorkerError = message.message;
        console.warn(`[screen] ${message.message}`);
        sendPreviewJson({ type: 'preview-error', message: message.message });
      }
    });

    worker.on('error', (error) => {
      if (screenWorker !== worker) return;
      screenWorkerError = error.message;
      console.warn(`[screen] Worker error: ${error.message}`);
      sendPreviewJson({ type: 'preview-error', message: error.message });
    });

    worker.on('exit', (code) => {
      if (screenWorker !== worker) return;
      screenWorker = null;
      screenMeta = null;
      if (code !== 0) {
        screenWorkerError = `screen worker exited with code ${code}`;
        sendPreviewJson({ type: 'preview-error', message: screenWorkerError });
      }
    });
  } catch (error) {
    screenWorker = null;
    screenWorkerError = error.message;
    console.warn(`[screen] Could not start preview: ${error.message}`);
    sendPreviewJson({ type: 'preview-error', message: error.message });
  }
}

function syncScreenWorker() {
  if (previewClients() > 0) startScreenWorker();
  else stopScreenWorker();
}

function handleBinary(client, data) {
  const packet = parsePointerPacket(data);
  if (!packet) {
    stats.invalid += 1;
    return;
  }

  stats.received += 1;
  rateCount += 1;
  stats.lastPacketAt = Date.now();

  const point = mapToScreen(packet.x, packet.y, mapRect);
  const input = {
    x: point.x,
    y: point.y,
    pressure: packet.pressure,
    tiltX: packet.tiltX,
    tiltY: packet.tiltY,
    rotation: packet.rotation,
  };

  // Select mode is cursor-only. It must never create a pen contact, otherwise
  // hovering to position the pointer would paint an accidental stroke.
  if (packet.flags & (INPUT_FLAG_SELECT | INPUT_FLAG_CLICK | INPUT_FLAG_DRAG | INPUT_FLAG_DRAG_END)) {
    if (injector.active) {
      try { injector.end(); } catch {}
    }
    const isClick = Boolean(packet.flags & INPUT_FLAG_CLICK);
    const isDrag = Boolean(packet.flags & INPUT_FLAG_DRAG);
    const isDragEnd = Boolean(packet.flags & INPUT_FLAG_DRAG_END);
    let result;
    if (isClick) {
      result = mouse.click(point.x, point.y);
    } else if (isDragEnd) {
      result = mouse.up(point.x, point.y);
    } else if (isDrag) {
      result = mouse.drag(point.x, point.y);
    } else {
      result = mouse.move(point.x, point.y);
    }
    if (isClick) stats.selectClicks += 1;
    else if (isDrag) {
      if (isDragEnd) stats.selectDragEnds += 1;
      else stats.selectDrags += 1;
    } else stats.selectMoves += 1;
    if (!result.ok) {
      stats.selectErrors += 1;
      stats.lastError = result.error || mouse.lastError || 'cursor control failed';
      if (!stats.lastErrorLoggedAt || Date.now() - stats.lastErrorLoggedAt > 2000) {
        stats.lastErrorLoggedAt = Date.now();
        console.error(`[mouse] ${stats.lastError}`);
      }
    }
    return;
  }

  let result;
  if (packet.flags & (INPUT_FLAG_UP | INPUT_FLAG_CANCEL)) {
    result = injector.end(input);
  } else if (packet.flags & INPUT_FLAG_DOWN) {
    result = injector.begin(input);
    strokeStartedAt = Date.now();
  } else if (injector.active) {
    result = injector.move(input);
  } else {
    // Never start a stroke from a move/hover packet. The iPad only sends
    // pointermove while the Pencil is pressed, but this guard also protects
    // against a stale or malformed packet moving the Windows cursor.
    stats.invalid += 1;
    return;
  }

  if (!result || !result.ok) {
    stats.errors += 1;
    stats.lastError = result?.error || 'injection failed';
    if (!stats.lastErrorLoggedAt || Date.now() - stats.lastErrorLoggedAt > 2000) {
      stats.lastErrorLoggedAt = Date.now();
      console.error(`[input] ${stats.lastError}`);
    }
    return;
  }

  if (!result.skipped) {
    stats.injected += 1;
    if (typeof result.us === 'number' && result.us > 0) {
      stats.injectMs = stats.injectMs === 0 ? result.us / 1000 : stats.injectMs * 0.9 + (result.us / 1000) * 0.1;
    }
  }

  if (!firstPacketLogged) {
    firstPacketLogged = true;
    console.log(`[input] First pen packet from ${client.ip}; backend=${injector.backend}.`);
  }
}

function handleText(client, data) {
  let msg;
  try {
    msg = JSON.parse(data.toString());
  } catch {
    return;
  }
  if (msg?.type === 'pong') {
    const sent = Number(msg.t);
    if (Number.isFinite(sent)) {
      const rtt = Math.max(0, Date.now() - sent);
      client.rtt = client.rtt == null ? rtt : client.rtt * 0.7 + rtt * 0.3;
      stats.rtt = client.rtt;
    }
    return;
  }
  if (msg?.type === 'preview') {
    const enabled = Boolean(msg.enabled) && SCREEN_PREVIEW_ENABLED && process.platform === 'win32';
    client.preview = enabled;
    sendJson(client.ws, {
      type: 'preview-state',
      enabled,
      available: SCREEN_PREVIEW_ENABLED && process.platform === 'win32',
      meta: screenMeta,
      error: screenWorkerError,
    });
    syncScreenWorker();
    return;
  }
  if (msg?.type === 'set-mapping') {
    const ok = applyClientMapping(msg);
    sendJson(client.ws, { type: 'mapping-state', ok, mapping: mapRect, mapMode });
    return;
  }
}

function resetSessionStats() {
  stats.received = 0;
  stats.invalid = 0;
  stats.injected = 0;
  stats.errors = 0;
  stats.injectMs = 0;
  stats.rtt = null;
  stats.lastError = injector.lastError || null;
  stats.lastPacketAt = 0;
  stats.selectMoves = 0;
  stats.selectClicks = 0;
  stats.selectDrags = 0;
  stats.selectDragEnds = 0;
  stats.selectErrors = 0;
  rateCount = 0;
  rateSince = Date.now();
  firstPacketLogged = false;
}

wss.on('connection', (ws, req) => {
  const ip = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  if (clients.size === 0) resetSessionStats();
  const client = { ws, ip, rtt: null, alive: true, connectedAt: Date.now(), preview: false };
  clients.add(client);

  try {
    ws._socket?.setNoDelay?.(true);
  } catch {
    /* best effort */
  }

  ws.on('pong', () => {
    client.alive = true;
  });
  ws.on('message', (data, isBinary) => {
    if (isBinary) handleBinary(client, data);
    else handleText(client, data);
  });
  ws.on('close', () => {
    clients.delete(client);
    if (clients.size === 0) {
      try {
        injector.end();
      } catch {
        /* ignore */
      }
      mouse.release();
      stats.active = false;
    }
    syncScreenWorker();
    console.log(`[ws] ${ip} disconnected (${clients.size} client${clients.size === 1 ? '' : 's'}).`);
  });
  ws.on('error', (error) => {
    console.warn(`[ws] ${ip}: ${error.message}`);
  });

  sendJson(ws, helloPayload());
  console.log(`[ws] ${ip} connected (${clients.size} client${clients.size === 1 ? '' : 's'}).`);
});

function heartbeat() {
  for (const client of clients) {
    if (!client.alive) {
      client.ws.terminate();
      continue;
    }
    client.alive = false;
    try {
      client.ws.ping();
    } catch {
      /* ignore */
    }
  }
}

setInterval(heartbeat, 30000).unref();

// The browser clock is not used for input timing. This ping only reports
// WebSocket round-trip time and detects a stalled tab, without any NTP code.
setInterval(() => {
  const now = Date.now();
  for (const client of clients) sendJson(client.ws, { type: 'ping', t: now });
}, 2000).unref();

setInterval(() => {
  if (injector.active && stats.lastPacketAt && Date.now() - stats.lastPacketAt > 700) {
    try {
      injector.end();
      console.warn('[input] Auto-lifted pen after 700 ms without a packet.');
    } catch {
      /* ignore */
    }
  }
}, 250).unref();

setInterval(() => {
  const elapsed = Math.max(1, Date.now() - rateSince);
  stats.rate = Math.round((rateCount * 1000 * 10) / elapsed) / 10;
  rateCount = 0;
  rateSince = Date.now();

  if (clients.size) {
    broadcast({
      type: 'stats',
      backend: publicBackend(),
      mouse: mouse.status(),
      received: stats.received,
      invalid: stats.invalid,
      injected: stats.injected,
      errors: stats.errors,
      selectMoves: stats.selectMoves,
      selectClicks: stats.selectClicks,
      selectDrags: stats.selectDrags,
      selectDragEnds: stats.selectDragEnds,
      selectErrors: stats.selectErrors,
      rate: stats.rate,
      injectMs: Math.round(stats.injectMs * 100) / 100,
      rtt: stats.rtt == null ? null : Math.round(stats.rtt * 10) / 10,
      active: injector.active,
      lastPacketAt: stats.lastPacketAt || null,
      lastError: stats.lastError,
      mapping: mapRect,
      mapMode,
    });
  }
}, 500).unref();

function lanAddresses() {
  const rows = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const item of list || []) {
      if (item.family !== 'IPv4' || item.internal) continue;
      let score = 0;
      if (/^192\.168\./.test(item.address)) score += 100;
      else if (/^10\./.test(item.address)) score += 90;
      else if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(item.address)) score += 80;
      else score += 10;
      if (/vmware|virtualbox|vethernet|hyper-v|tailscale|zerotier/i.test(name)) score -= 50;
      if (/wl|wi-?fi|wlan/i.test(name)) score += 10;
      rows.push({ name, address: item.address, score });
    }
  }
  return rows.sort((a, b) => b.score - a.score || a.address.localeCompare(b.address));
}

function printBanner(actualPort) {
  const urls = lanAddresses();
  const primary = urls[0];
  console.log('');
  console.log('  InkLink Lite  |  WebSocket + Windows Ink');
  console.log('  ----------------------------------------');
  console.log(`  Local        http://localhost:${actualPort}`);
  if (primary) console.log(`  iPad URL     http://${primary.address}:${actualPort}   (${primary.name})`);
  for (const item of urls.slice(1)) console.log(`               http://${item.address}:${actualPort}   (${item.name})`);
  console.log(`  Input        ${injector.backend}${injector.status().pressure ? '  (pressure)' : '  (no pressure)'}`);
  console.log(
    `  Screen       ${injector.screen.width}x${injector.screen.height}  |  ${mapRect.width}x${mapRect.height} ${mapMode}`
  );
  console.log(
    `  Modes        draw + select (cursor)  |  preview ${
      SCREEN_PREVIEW_ENABLED ? `${SCREEN_FPS} fps` : 'off'
    }`
  );
  console.log('');
  console.log('  iPad 与电脑连同一 Wi-Fi，Safari 打开上面的 iPad URL。');
  console.log('  只接 Apple Pencil；若缺少压力，请从资源管理器启动 start.bat。');
  console.log('');
}

let retryScheduled = false;

function handleListenError(error) {
  const retryable = error.code === 'EADDRINUSE' || error.code === 'EACCES';
  if (retryable && !requestedPort && port < 3005 && !retryScheduled) {
    retryScheduled = true;
    const next = port + 1;
    console.warn(`[net] Port ${port} unavailable (${error.code}), trying ${next}...`);
    setTimeout(() => {
      retryScheduled = false;
      startListening(next);
    }, 60);
    return;
  }
  if (error.code === 'EADDRINUSE') {
    console.error(`[net] Port ${port} is already in use. Try: set PORT=3001 && start.bat`);
  } else if (error.code === 'EACCES') {
    console.error(`[net] Permission denied for port ${port}. Try a port above 1024, e.g. set PORT=3001`);
  } else {
    console.error(`[net] ${error.message}`);
  }
  process.exit(1);
}

function startListening(nextPort) {
  port = nextPort;
  try {
    server.listen(port, '0.0.0.0');
  } catch (error) {
    handleListenError(error);
  }
}

server.on('error', handleListenError);

server.on('listening', () => {
  const actual = server.address().port;
  printBanner(actual);
});

let shuttingDown = false;
function shutdown(reason) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[app] Shutting down (${reason})...`);
  try {
    injector.close();
  } catch {
    /* ignore */
  }
  stopScreenWorker();
  for (const client of clients) {
    try {
      client.ws.close(1001, 'server shutting down');
    } catch {
      /* ignore */
    }
  }
  wss.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 800).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('uncaughtException', (error) => {
  console.error(`[fatal] ${error.stack || error.message}`);
  shutdown('uncaughtException');
});

startListening(port);
