'use strict';

const { parentPort, workerData } = require('node:worker_threads');
const { ScreenCapturer } = require('./screen');

let capturer = null;
let timer = null;
let busy = false;
let failures = 0;

function send(value) {
  try {
    parentPort.postMessage(value);
  } catch {
    /* main thread went away */
  }
}

try {
  capturer = new ScreenCapturer({
    maxWidth: workerData.maxWidth,
    maxHeight: workerData.maxHeight,
    quality: workerData.quality,
  });
  send({
    type: 'ready',
    screenWidth: capturer.screenWidth,
    screenHeight: capturer.screenHeight,
    width: capturer.width,
    height: capturer.height,
  });
} catch (error) {
  send({ type: 'error', message: error.message });
  process.exit(0);
}

const interval = Math.max(80, Math.round(1000 / Math.max(1, workerData.fps || 5)));

function tick() {
  if (busy || !capturer) return;
  busy = true;
  try {
    const frame = capturer.captureJpeg();
    failures = 0;
    send({
      type: 'frame',
      data: frame.data,
      width: frame.width,
      height: frame.height,
      screenWidth: frame.screenWidth,
      screenHeight: frame.screenHeight,
      captureMs: frame.captureMs,
      encodeMs: frame.encodeMs,
    });
  } catch (error) {
    failures += 1;
    send({ type: 'error', message: error.message });
    if (failures >= 3) {
      clearInterval(timer);
      timer = null;
      try { capturer.close(); } catch {}
      capturer = null;
    }
  } finally {
    busy = false;
  }
}

timer = setInterval(tick, interval);
tick();

parentPort.on('message', (message) => {
  if (message?.type === 'stop') {
    if (timer) clearInterval(timer);
    timer = null;
    try { if (capturer) capturer.close(); } catch {}
    capturer = null;
    process.exit(0);
  }
});

process.on('SIGTERM', () => process.exit(0));
