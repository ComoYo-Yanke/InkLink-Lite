'use strict';

/**
 * Wire protocol and geometry helpers shared by the server and the tests.
 *
 * Input packets are raw little-endian Float32 arrays. The fast path is exactly
 * the format required by the brief:
 *
 *   [x, y, pressure, timestamp]
 *
 * and the extended format keeps those first four fields and appends pen data:
 *
 *   [x, y, pressure, timestamp, tiltX, tiltY, rotation, flags]
 *
 * x/y are normalised to the 4:3 active surface (0..1).
 * pressure is 0..1. timestamp is the sender's performance.now() clock in
 * milliseconds; the server converts it with the NTP-style clock offset.
 * tiltX/tiltY are -90..90 degrees, rotation is 0..359 degrees.
 */

const INPUT_FLAG_DOWN = 0x01;
const INPUT_FLAG_UP = 0x02;
const INPUT_FLAG_CANCEL = 0x04;
const INPUT_FLAG_STYLUS = 0x08;
// Select mode never injects a pen contact: it only moves the Windows cursor.
// CLICK is an atomic left click; DRAG holds the left button while moving and
// DRAG_END releases it. A finger drag uses DRAG, a pen press/move uses plain
// SELECT, and a tap (no movement) sends CLICK.
const INPUT_FLAG_SELECT = 0x10;
const INPUT_FLAG_CLICK = 0x20;
const INPUT_FLAG_DRAG = 0x40;
const INPUT_FLAG_DRAG_END = 0x80;

const DEFAULT_ASPECT = 4 / 3;

function clamp(value, min, max) {
  return value < min ? min : value > max ? max : value;
}

/**
 * Fit a rectangle with the requested aspect ratio inside a screen, centred.
 * A 16:9 monitor therefore gets a centred 4:3 area with pillarboxes, exactly
 * as specified by the mapping requirement.
 */
function makeMapRect(screenWidth, screenHeight, mode = 'fit43', aspect = DEFAULT_ASPECT) {
  const sw = Math.max(1, Math.round(screenWidth));
  const sh = Math.max(1, Math.round(screenHeight));

  if (mode === 'stretch' || mode === 'fill') {
    return { x: 0, y: 0, width: sw, height: sh, mode: 'stretch', aspect: sw / sh };
  }

  let width;
  let height;
  if (sw / sh > aspect) {
    height = sh;
    width = Math.round(height * aspect);
  } else {
    width = sw;
    height = Math.round(width / aspect);
  }

  return {
    x: Math.round((sw - width) / 2),
    y: Math.round((sh - height) / 2),
    width,
    height,
    mode: 'fit43',
    aspect,
  };
}

/** Map normalised tablet coordinates into the centred screen rectangle. */
function mapToScreen(nx, ny, rect) {
  const x = rect.x + clamp(nx, 0, 1) * Math.max(0, rect.width - 1);
  const y = rect.y + clamp(ny, 0, 1) * Math.max(0, rect.height - 1);
  return {
    x: clamp(Math.round(x), 0, rect.x + rect.width - 1),
    y: clamp(Math.round(y), 0, rect.y + rect.height - 1),
  };
}

/** Convert Apple Pencil / pointer pressure to the Windows Ink 0..1024 range. */
function pressureToWindows(pressure, active) {
  if (!active) return 0;
  // A contact with 1/1024 pressure is still a contact; zero would be treated
  // as hover by some ink stacks.
  return clamp(Math.round(clamp(pressure, 0, 1) * 1024), 1, 1024);
}

function readFloat32(view, offset) {
  return view.getFloat32(offset, true);
}

/**
 * Parse a binary input packet. Returns null for malformed packets so an
 * unreliable channel cannot crash the input loop.
 */
function parsePointerPacket(data) {
  let buffer;
  if (Buffer.isBuffer(data)) {
    buffer = data;
  } else if (data instanceof ArrayBuffer) {
    buffer = Buffer.from(data);
  } else if (ArrayBuffer.isView(data)) {
    buffer = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  } else {
    return null;
  }

  if (buffer.byteLength < 16 || buffer.byteLength % 4 !== 0) return null;
  const count = buffer.byteLength / 4;
  if (count !== 4 && count !== 6 && count !== 8) return null;

  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const nx = readFloat32(view, 0);
  const ny = readFloat32(view, 4);
  const pressure = readFloat32(view, 8);
  const timestamp = readFloat32(view, 12);

  if (
    !Number.isFinite(nx) ||
    !Number.isFinite(ny) ||
    !Number.isFinite(pressure) ||
    !Number.isFinite(timestamp)
  ) {
    return null;
  }

  let tiltX = 0;
  let tiltY = 0;
  let rotation = 0;
  let flags = 0;
  if (count >= 6) {
    tiltX = readFloat32(view, 16);
    tiltY = readFloat32(view, 20);
    if (!Number.isFinite(tiltX) || !Number.isFinite(tiltY)) return null;
  }
  if (count >= 8) {
    rotation = readFloat32(view, 24);
    flags = readFloat32(view, 28);
    if (!Number.isFinite(rotation) || !Number.isFinite(flags)) return null;
  }

  return {
    x: clamp(nx, 0, 1),
    y: clamp(ny, 0, 1),
    pressure: clamp(pressure, 0, 1),
    timestamp,
    tiltX: clamp(tiltX, -90, 90),
    tiltY: clamp(tiltY, -90, 90),
    rotation: ((rotation % 360) + 360) % 360,
    flags: Math.round(flags),
    extended: count >= 8,
    count,
  };
}

/** A compact percentile ring buffer used for live latency reporting. */
class RollingStats {
  constructor(capacity = 512) {
    this.capacity = capacity;
    this.values = [];
    this.index = 0;
    this.count = 0;
    this.lastValue = null;
  }

  add(value) {
    if (!Number.isFinite(value)) return;
    if (this.values.length < this.capacity) {
      this.values.push(value);
    } else {
      this.values[this.index] = value;
      this.index = (this.index + 1) % this.capacity;
    }
    this.lastValue = value;
    this.count += 1;
  }

  reset() {
    this.values = [];
    this.index = 0;
    this.count = 0;
    this.lastValue = null;
  }

  summary() {
    const n = this.values.length;
    if (n === 0) {
      return { n: 0, last: null, mean: null, p50: null, p95: null, p99: null, max: null };
    }

    const sorted = this.values.slice().sort((a, b) => a - b);
    const percentile = (p) => sorted[Math.min(n - 1, Math.max(0, Math.ceil((p / 100) * n) - 1))];
    let sum = 0;
    for (const value of sorted) sum += value;

    return {
      n,
      last: this.lastValue,
      mean: sum / n,
      p50: percentile(50),
      p95: percentile(95),
      p99: percentile(99),
      max: sorted[n - 1],
    };
  }
}

function round1(value) {
  return value == null ? null : Math.round(value * 10) / 10;
}

function publicStats(summary) {
  return {
    n: summary.n,
    last: round1(summary.last),
    mean: round1(summary.mean),
    p50: round1(summary.p50),
    p95: round1(summary.p95),
    p99: round1(summary.p99),
    max: round1(summary.max),
  };
}

module.exports = {
  DEFAULT_ASPECT,
  INPUT_FLAG_DOWN,
  INPUT_FLAG_UP,
  INPUT_FLAG_CANCEL,
  INPUT_FLAG_STYLUS,
  INPUT_FLAG_SELECT,
  INPUT_FLAG_CLICK,
  INPUT_FLAG_DRAG,
  INPUT_FLAG_DRAG_END,
  clamp,
  makeMapRect,
  mapToScreen,
  pressureToWindows,
  parsePointerPacket,
  RollingStats,
  publicStats,
  round1,
};
