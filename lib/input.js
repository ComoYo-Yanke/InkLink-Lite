'use strict';

/**
 * Windows pen injection.
 *
 * Preferred backend: InjectSyntheticPointerInput + a persistent synthetic
 * PT_PEN device. This is the path that carries pressure and tilt into
 * Photoshop / Windows Ink.
 *
 * Fallback backend: SetCursorPos + mouse_event. It deliberately has no
 * pressure support; it only keeps the link usable when synthetic pointer
 * creation is blocked (for example when the process is started from a
 * low-integrity host or as a service). Photoshop users should run start.bat
 * from a normal desktop session.
 *
 * The FFI layer uses Koffi instead of ffi-napi: it ships prebuilt N-API
 * binaries for current Node versions (ffi-napi does not build on Node 24),
 * and struct marshalling is cheaper. The Win32 ABI used here is identical.
 */

const { performance } = require('node:perf_hooks');

const PT_PEN = 3;
const POINTER_FEEDBACK_NONE = 3;

const POINTER_FLAG_INRANGE = 0x00000002;
const POINTER_FLAG_INCONTACT = 0x00000004;
const POINTER_FLAG_DOWN = 0x00010000;
const POINTER_FLAG_UPDATE = 0x00020000;
const POINTER_FLAG_UP = 0x00040000;

const PEN_MASK_PRESSURE = 0x00000001;
const PEN_MASK_ROTATION = 0x00000002;
const PEN_MASK_TILT_X = 0x00000004;
const PEN_MASK_TILT_Y = 0x00000008;

const SM_CXSCREEN = 0;
const SM_CYSCREEN = 1;

const MOUSEEVENTF_LEFTDOWN = 0x0002;
const MOUSEEVENTF_LEFTUP = 0x0004;

function clamp(value, min, max) {
  return value < min ? min : value > max ? max : value;
}

function nowUs() {
  return Number(process.hrtime.bigint() / 1000n);
}

class PenInjector {
  constructor(options = {}) {
    this.logger = options.logger || console;
    this.requestedBackend = String(options.backend || process.env.INPUT_BACKEND || 'auto').toLowerCase();
    this.allowMouseFallback = options.allowMouseFallback !== false;
    this.screen = {
      width: Number(process.env.SCREEN_WIDTH) || 1920,
      height: Number(process.env.SCREEN_HEIGHT) || 1080,
      source: 'fallback',
    };
    this.backend = 'initializing';
    this.device = null;
    this.koffi = null;
    this.api = null;
    this.mem = null;
    this.types = null;
    this.frameId = 0;
    this.active = false;
    this.mouseDown = false;
    this.lastX = 0;
    this.lastY = 0;
    this.lastPressure = 0;
    this.lastTilt = { x: 0, y: 0, rotation: 0 };
    this.frameCount = 0;
    this.errorCount = 0;
    this.lastError = null;
    this.lastErrorLogAt = 0;
    this.lastInjectUs = 0;
    this.injectUsEma = 0;
    this.closed = false;
  }

  init() {
    if (process.platform !== 'win32') {
      this.backend = 'log-only';
      this.logger.warn('[input] Not Windows; pen injection disabled (log-only backend).');
      return this;
    }

    if (this.requestedBackend === 'log' || this.requestedBackend === 'none') {
      this.backend = 'log-only';
      this.logger.log('[input] Log-only input backend selected.');
      this._readDisplayMetrics();
      return this;
    }

    this._makeDpiAware();
    this._readDisplayMetrics();

    if (this.requestedBackend === 'mouse') {
      this._initMouseFallback('INPUT_BACKEND=mouse');
      return this;
    }

    try {
      this._initSyntheticPen();
    } catch (error) {
      this.lastError = error.message;
      this.logger.error(`[input] Synthetic pen initialisation failed: ${error.message}`);
    }

    if (!this.device) {
      const guidance = this._accessDeniedGuidance();
      if (guidance) this.logger.warn(guidance);
      if (this.allowMouseFallback && this.requestedBackend !== 'synthetic') {
        this._initMouseFallback(this.lastError || 'synthetic pointer device unavailable');
      } else {
        this.backend = 'log-only';
        this.logger.warn('[input] No injection backend available; input is received but not injected.');
      }
    }

    return this;
  }

  _accessDeniedGuidance() {
    const error = Number(this.lastErrorCode);
    if (error === 5) {
      return [
        '[input] CreateSyntheticPointerDevice returned ERROR_ACCESS_DENIED (5).',
        '        Start this app from a normal desktop window (start.bat), not from a',
        '        low-integrity/service context. If Photoshop runs as administrator,',
        '        run start.bat as administrator too. Press Win+R and run the batch',
        '        file directly if your terminal host blocks pointer injection.',
      ].join('\n');
    }
    return null;
  }

  _loadNativeTypes(koffi) {
    const POINT = koffi.struct('InkLink_POINT', { x: 'int32', y: 'int32' });
    const POINTER_INFO = koffi.struct('InkLink_POINTER_INFO', {
      pointerType: 'uint32',
      pointerId: 'uint32',
      frameId: 'uint32',
      pointerFlags: 'uint32',
      sourceDevice: 'void *',
      hwndTarget: 'void *',
      ptPixelLocation: POINT,
      ptHimetricLocation: POINT,
      ptPixelLocationRaw: POINT,
      ptHimetricLocationRaw: POINT,
      dwTime: 'uint32',
      historyCount: 'uint32',
      InputState: 'int32',
      dwKeyStates: 'uint32',
      PerformanceCount: 'uint64',
      ButtonChangeType: 'uint32',
    });
    const POINTER_PEN_INFO = koffi.struct('InkLink_POINTER_PEN_INFO', {
      pointerInfo: POINTER_INFO,
      penFlags: 'uint32',
      penMask: 'uint32',
      pressure: 'uint32',
      rotation: 'uint32',
      tiltX: 'int32',
      tiltY: 'int32',
    });
    const RECT = koffi.struct('InkLink_RECT', {
      left: 'int32',
      top: 'int32',
      right: 'int32',
      bottom: 'int32',
    });
    const POINTER_TOUCH_INFO = koffi.struct('InkLink_POINTER_TOUCH_INFO', {
      pointerInfo: POINTER_INFO,
      touchFlags: 'uint32',
      touchMask: 'uint32',
      rcContact: RECT,
      rcContactRaw: koffi.struct('InkLink_RECT_RAW', {
        left: 'int32',
        top: 'int32',
        right: 'int32',
        bottom: 'int32',
      }),
      orientation: 'uint32',
      pressure: 'uint32',
    });
    const POINTER_TYPE_INFO = koffi.struct('InkLink_POINTER_TYPE_INFO', {
      type: 'uint32',
      u: koffi.union('InkLink_POINTER_TYPE_INFO_UNION', {
        touchInfo: POINTER_TOUCH_INFO,
        penInfo: POINTER_PEN_INFO,
      }),
    });

    return { POINT, POINTER_INFO, POINTER_PEN_INFO, POINTER_TYPE_INFO };
  }

  _initSyntheticPen() {
    const koffi = require('koffi');
    this.koffi = koffi;
    const user32 = koffi.load('user32.dll');
    const kernel32 = koffi.load('kernel32.dll');
    const types = this._loadNativeTypes(koffi);
    this.types = types;

    const createSyntheticPointerDevice = user32.func(
      'void *CreateSyntheticPointerDevice(int pointerType, uint32 maxCount, int feedbackMode)'
    );
    const destroySyntheticPointerDevice = user32.func(
      'void DestroySyntheticPointerDevice(void *device)'
    );
    const injectSyntheticPointerInput = user32.func(
      'int InjectSyntheticPointerInput(void *device, void *pointerInfo, uint32 count)'
    );
    const getLastError = kernel32.func('uint32 GetLastError()');

    const device = createSyntheticPointerDevice(PT_PEN, 1, POINTER_FEEDBACK_NONE);
    if (!device) {
      this.lastErrorCode = getLastError();
      this.lastError = `CreateSyntheticPointerDevice failed with Win32 error ${this.lastErrorCode}`;
      return;
    }

    this.device = device;
    this.mem = koffi.alloc(types.POINTER_TYPE_INFO, 1);
    if (!this.mem) {
      this.lastError = 'koffi.alloc failed';
      try {
        destroySyntheticPointerDevice(device);
      } catch {
        /* ignore */
      }
      this.device = null;
      return;
    }

    this.api = {
      user32,
      kernel32,
      destroySyntheticPointerDevice,
      injectSyntheticPointerInput,
      getLastError,
    };
    this.backend = 'synthetic-pen';
    this.logger.log('[input] Synthetic PT_PEN device ready (pressure + tilt via Windows Ink).');
  }

  _initMouseFallback(reason) {
    try {
      const koffi = this.koffi || require('koffi');
      const user32 = koffi.load('user32.dll');
      const kernel32 = koffi.load('kernel32.dll');
      this.koffi = koffi;
      this.api = {
        setCursorPos: user32.func('int SetCursorPos(int x, int y)'),
        mouseEvent: user32.func(
          'void mouse_event(uint32 flags, int32 dx, int32 dy, uint32 data, uint64 extraInfo)'
        ),
        getLastError: kernel32.func('uint32 GetLastError()'),
      };
      this.backend = 'mouse-fallback';
      this.logger.warn(`[input] Falling back to mouse injection (NO pressure): ${reason}`);
    } catch (error) {
      this.backend = 'log-only';
      this.lastError = error.message;
      this.logger.error(`[input] Mouse fallback failed: ${error.message}`);
    }
  }

  _makeDpiAware() {
    try {
      const koffi = require('koffi');
      const shcore = koffi.load('shcore.dll');
      const setProcessDpiAwareness = shcore.func('long SetProcessDpiAwareness(int value)');
      setProcessDpiAwareness(2); // PROCESS_PER_MONITOR_DPI_AWARE
      this.koffi = koffi;
      return;
    } catch {
      /* shcore is unavailable on old Windows; try user32 below */
    }

    try {
      const koffi = this.koffi || require('koffi');
      const user32 = koffi.load('user32.dll');
      const setProcessDpiAware = user32.func('int SetProcessDPIAware()');
      setProcessDpiAware();
      this.koffi = koffi;
    } catch {
      /* DPI awareness is best effort */
    }
  }

  _readDisplayMetrics() {
    try {
      const koffi = this.koffi || require('koffi');
      const user32 = koffi.load('user32.dll');
      const getSystemMetrics = user32.func('int GetSystemMetrics(int index)');
      const width = getSystemMetrics(SM_CXSCREEN);
      const height = getSystemMetrics(SM_CYSCREEN);
      if (width > 0 && height > 0) {
        this.screen = { width, height, source: 'GetSystemMetrics' };
      }
      this.koffi = koffi;
    } catch (error) {
      this.logger.warn(`[input] Could not read screen size (${error.message}); using ${this.screen.width}x${this.screen.height}.`);
    }
  }

  refreshScreen() {
    this._readDisplayMetrics();
    return this.screen;
  }

  get inputMode() {
    return this.backend;
  }

  begin(point) {
    if (this.closed) return { ok: false, error: 'closed' };
    if (this.active) this.end({ reason: 'restart' });
    this.active = true;
    this.lastX = point.x;
    this.lastY = point.y;
    this.lastPressure = point.pressure;
    this.lastTilt = { x: point.tiltX, y: point.tiltY, rotation: point.rotation };
    return this._inject(POINTER_FLAG_DOWN | POINTER_FLAG_INRANGE | POINTER_FLAG_INCONTACT, point);
  }

  move(point) {
    if (this.closed) return { ok: false, error: 'closed' };
    if (!this.active) return this.begin(point);
    this.lastX = point.x;
    this.lastY = point.y;
    this.lastPressure = point.pressure;
    this.lastTilt = { x: point.tiltX, y: point.tiltY, rotation: point.rotation };
    return this._inject(POINTER_FLAG_UPDATE | POINTER_FLAG_INRANGE | POINTER_FLAG_INCONTACT, point);
  }

  end(point = {}) {
    if (this.closed) return { ok: false, error: 'closed' };
    if (!this.active && !this.mouseDown) return { ok: true, skipped: true };

    const at = {
      x: Number.isFinite(point.x) ? point.x : this.lastX,
      y: Number.isFinite(point.y) ? point.y : this.lastY,
      pressure: 0,
      tiltX: Number.isFinite(point.tiltX) ? point.tiltX : this.lastTilt.x,
      tiltY: Number.isFinite(point.tiltY) ? point.tiltY : this.lastTilt.y,
      rotation: Number.isFinite(point.rotation) ? point.rotation : this.lastTilt.rotation,
    };
    this.active = false;
    return this._inject(POINTER_FLAG_UP, at);
  }

  _inject(flags, point) {
    if (this.backend === 'log-only') {
      this.frameCount += 1;
      return { ok: true, simulated: true, us: 0 };
    }

    if (this.backend === 'mouse-fallback') {
      return this._injectMouse(flags, point);
    }

    if (!this.device || !this.mem) {
      return { ok: false, error: 'synthetic pen device is not available' };
    }

    const started = nowUs();
    let result = 0;
    let error = null;
    try {
      const x = clamp(Math.round(point.x), -32768, 32767);
      const y = clamp(Math.round(point.y), -32768, 32767);
      const pressure = flags === POINTER_FLAG_UP ? 0 : clamp(Math.round(point.pressure), 1, 1024);
      const tiltX = clamp(Math.round(point.tiltX || 0), -90, 90);
      const tiltY = clamp(Math.round(point.tiltY || 0), -90, 90);
      const rotation = clamp(Math.round(point.rotation || 0), 0, 359);
      const pointerFlags = flags;

      const packet = {
        type: PT_PEN,
        u: {
          penInfo: {
            pointerInfo: {
              pointerType: PT_PEN,
              pointerId: 0,
              frameId: this.frameId++ >>> 0,
              pointerFlags,
              sourceDevice: null,
              hwndTarget: null,
              ptPixelLocation: { x, y },
              ptHimetricLocation: { x: 0, y: 0 },
              ptPixelLocationRaw: { x, y },
              ptHimetricLocationRaw: { x: 0, y: 0 },
              dwTime: (Date.now() & 0xffffffff) >>> 0,
              historyCount: 0,
              InputState: 0,
              dwKeyStates: 0,
              PerformanceCount: 0,
              ButtonChangeType: 0,
            },
            penFlags: 0,
            penMask: PEN_MASK_PRESSURE | PEN_MASK_TILT_X | PEN_MASK_TILT_Y | PEN_MASK_ROTATION,
            pressure,
            rotation,
            tiltX,
            tiltY,
          },
        },
      };

      this.koffi.encode(this.mem, this.types.POINTER_TYPE_INFO, packet);
      result = this.api.injectSyntheticPointerInput(this.device, this.mem, 1);
      if (!result) {
        const errorCode = this.api.getLastError();
        error = `InjectSyntheticPointerInput failed with Win32 error ${errorCode}`;
        this.errorCount += 1;
        this.lastError = error;
        this._logInjectError(error);
      }
    } catch (caught) {
      error = caught.message;
      this.errorCount += 1;
      this.lastError = error;
      this._logInjectError(error);
    } finally {
      const elapsed = Math.max(0, nowUs() - started);
      this.lastInjectUs = elapsed;
      this.injectUsEma = this.injectUsEma === 0 ? elapsed : this.injectUsEma * 0.9 + elapsed * 0.1;
      this.frameCount += 1;
    }

    return { ok: result !== 0, us: this.lastInjectUs, error };
  }

  _injectMouse(flags, point) {
    const started = nowUs();
    try {
      const x = Math.round(point.x);
      const y = Math.round(point.y);
      if (!this.api.setCursorPos(x, y)) {
        const errorCode = this.api.getLastError ? this.api.getLastError() : 0;
        throw new Error(
          errorCode
            ? `SetCursorPos failed with Win32 error ${errorCode}`
            : 'SetCursorPos was blocked (low-integrity process or secured desktop)'
        );
      }
      if (flags === POINTER_FLAG_DOWN && !this.mouseDown) {
        this.api.mouseEvent(MOUSEEVENTF_LEFTDOWN, 0, 0, 0, 0);
        this.mouseDown = true;
      } else if (flags === POINTER_FLAG_UP && this.mouseDown) {
        this.api.mouseEvent(MOUSEEVENTF_LEFTUP, 0, 0, 0, 0);
        this.mouseDown = false;
      }
      this.frameCount += 1;
      this.lastInjectUs = Math.max(0, nowUs() - started);
      this.injectUsEma = this.injectUsEma === 0 ? this.lastInjectUs : this.injectUsEma * 0.9 + this.lastInjectUs * 0.1;
      return { ok: true, us: this.lastInjectUs, degraded: true };
    } catch (error) {
      this.errorCount += 1;
      this.lastError = error.message;
      this._logInjectError(error.message);
      return { ok: false, error: error.message };
    }
  }

  _logInjectError(message) {
    const now = Date.now();
    if (now - this.lastErrorLogAt < 2000) return;
    this.lastErrorLogAt = now;
    this.logger.error(`[input] ${message}`);
  }

  status() {
    return {
      mode: this.backend,
      pressure: this.backend === 'synthetic-pen',
      active: this.active,
      frames: this.frameCount,
      errors: this.errorCount,
      lastError: this.lastError,
      injectionMs: Math.round(this.injectUsEma) / 1000,
      screen: { ...this.screen },
    };
  }

  close() {
    if (this.closed) return;
    try {
      if (this.active || this.mouseDown) this.end({ reason: 'close' });
    } catch {
      /* ignore */
    }
    this.closed = true;
    try {
      if (this.device && this.api?.destroySyntheticPointerDevice) {
        this.api.destroySyntheticPointerDevice(this.device);
      }
      if (this.mem && this.koffi) this.koffi.free(this.mem);
    } catch {
      /* ignore */
    }
    this.device = null;
    this.mem = null;
  }
}

module.exports = { PenInjector };
