'use strict';

/**
 * Cursor-only control used by the iPad's select mode.
 *
 * This deliberately does NOT inject a pen contact. Moving the cursor and
 * clicking are separate Win32 operations, so a select-mode drag can never
 * leave an accidental ink stroke in Photoshop.
 */

const koffi = require('koffi');

const MOUSEEVENTF_LEFTDOWN = 0x0002;
const MOUSEEVENTF_LEFTUP = 0x0004;

class MouseController {
  constructor(options = {}) {
    this.logger = options.logger || console;
    this.backend = 'initializing';
    this.api = null;
    this.errorCount = 0;
    this.lastError = null;
    this.moves = 0;
    this.clicks = 0;
    this.lastX = 0;
    this.lastY = 0;
    this.lastMoveUs = 0;
    this.lastClickUs = 0;
    this.lastErrorLogAt = 0;
    this.buttonDown = false;
    this.closed = false;
  }

  init() {
    if (process.platform !== 'win32') {
      this.backend = 'unavailable';
      this.lastError = 'Not Windows';
      return this;
    }
    try {
      const user32 = koffi.load('user32.dll');
      const kernel32 = koffi.load('kernel32.dll');
      this.api = {
        setCursorPos: user32.func('int SetCursorPos(int x, int y)'),
        mouseEvent: user32.func(
          'void mouse_event(uint32 flags, int32 dx, int32 dy, uint32 data, uint64 extraInfo)'
        ),
        getLastError: kernel32.func('uint32 GetLastError()'),
      };
      this.backend = 'cursor';
      this.logger.log('[mouse] Cursor control ready for select mode.');
    } catch (error) {
      this.backend = 'unavailable';
      this.lastError = error.message;
      this.logger.error(`[mouse] Cursor control unavailable: ${error.message}`);
    }
    return this;
  }

  _move(x, y) {
    const started = process.hrtime.bigint();
    this.lastX = Math.round(x);
    this.lastY = Math.round(y);
    if (!this.api || !this.api.setCursorPos(this.lastX, this.lastY)) {
      const code = this.api?.getLastError ? this.api.getLastError() : 0;
      const error = code
        ? `SetCursorPos failed with Win32 error ${code}`
        : 'cursor movement was blocked (low-integrity process or secured desktop)';
      this._fail(error);
      return { ok: false, error };
    }
    this.lastMoveUs = Number(process.hrtime.bigint() - started) / 1000;
    return { ok: true, us: this.lastMoveUs };
  }

  move(x, y) {
    if (this.closed) return { ok: false, error: 'closed' };
    const result = this._move(x, y);
    if (result.ok) this.moves += 1;
    return result;
  }

  click(x, y) {
    if (this.closed) return { ok: false, error: 'closed' };
    this.release();
    if (Number.isFinite(x) && Number.isFinite(y)) {
      const moved = this._move(x, y);
      if (!moved.ok) return moved;
    }
    if (!this.api) {
      const error = this.lastError || 'cursor control unavailable';
      this._fail(error);
      return { ok: false, error };
    }
    const started = process.hrtime.bigint();
    try {
      this.api.mouseEvent(MOUSEEVENTF_LEFTDOWN, 0, 0, 0, 0);
      this.api.mouseEvent(MOUSEEVENTF_LEFTUP, 0, 0, 0, 0);
      this.clicks += 1;
      this.lastClickUs = Number(process.hrtime.bigint() - started) / 1000;
      return { ok: true, us: this.lastClickUs };
    } catch (error) {
      this._fail(error.message);
      return { ok: false, error: error.message };
    }
  }

  /** Press the left button at a position. Used by finger-drag gestures. */
  down(x, y) {
    if (this.closed) return { ok: false, error: 'closed' };
    if (!this.api) {
      const error = this.lastError || 'cursor control unavailable';
      this._fail(error);
      return { ok: false, error };
    }
    const moved = this._move(x, y);
    if (!moved.ok) return moved;
    try {
      this.api.mouseEvent(MOUSEEVENTF_LEFTDOWN, 0, 0, 0, 0);
      this.buttonDown = true;
      return { ok: true, us: moved.us };
    } catch (error) {
      this._fail(error.message);
      return { ok: false, error: error.message };
    }
  }

  /** Keep the left button down while moving (finger drag). */
  drag(x, y) {
    if (this.closed) return { ok: false, error: 'closed' };
    if (!this.buttonDown) return this.down(x, y);
    return this._move(x, y);
  }

  /** Release the left button, optionally moving to the final point first. */
  up(x, y) {
    if (this.closed) return { ok: false, error: 'closed' };
    let moveError = null;
    if (Number.isFinite(x) && Number.isFinite(y)) {
      const moved = this._move(x, y);
      if (!moved.ok) moveError = moved.error;
    }
    if (!this.buttonDown) {
      return moveError ? { ok: false, error: moveError } : { ok: true, skipped: true };
    }
    if (!this.api) return { ok: false, error: this.lastError || 'cursor control unavailable' };
    try {
      this.api.mouseEvent(MOUSEEVENTF_LEFTUP, 0, 0, 0, 0);
      this.buttonDown = false;
      return moveError ? { ok: false, error: moveError } : { ok: true };
    } catch (error) {
      this._fail(error.message);
      return { ok: false, error: error.message };
    }
  }

  /** Safe release for mode switches, disconnects, and shutdown. */
  release() {
    if (!this.buttonDown || !this.api) {
      this.buttonDown = false;
      return;
    }
    try {
      this.api.mouseEvent(MOUSEEVENTF_LEFTUP, 0, 0, 0, 0);
    } catch {
      /* best effort */
    }
    this.buttonDown = false;
  }

  _fail(error) {
    this.errorCount += 1;
    this.lastError = error;
    const now = Date.now();
    if (now - this.lastErrorLogAt > 2000) {
      this.lastErrorLogAt = now;
      this.logger.error(`[mouse] ${error}`);
    }
  }

  status() {
    return {
      mode: this.backend,
      moves: this.moves,
      clicks: this.clicks,
      errors: this.errorCount,
      lastError: this.lastError,
      lastMoveMs: Math.round(this.lastMoveUs) / 1000,
      lastClickMs: Math.round(this.lastClickUs) / 1000,
      buttonDown: this.buttonDown,
    };
  }

  close() {
    this.release();
    this.closed = true;
    this.api = null;
  }
}

module.exports = { MouseController };
