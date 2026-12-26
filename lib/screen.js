'use strict';

/**
 * Low-overhead primary-screen capture for the optional iPad preview.
 *
 * Windows GDI is used instead of a desktop-capture package because it needs no
 * extra executable and works on every Windows 10/11 install. Frames are
 * downscaled and JPEG-encoded with jpeg-js; the capture/encode loop is kept in
 * a worker thread by the server so it cannot add jitter to pen injection.
 */

const koffi = require('koffi');
const jpeg = require('jpeg-js');

const SRCCOPY = 0x00cc0020;
const DIB_RGB_COLORS = 0;
const SM_CXSCREEN = 0;
const SM_CYSCREEN = 1;

const BITMAPINFOHEADER = koffi.struct('InkLink_BITMAPINFOHEADER', {
  biSize: 'uint32',
  biWidth: 'int32',
  biHeight: 'int32',
  biPlanes: 'uint16',
  biBitCount: 'uint16',
  biCompression: 'uint32',
  biSizeImage: 'uint32',
  biXPelsPerMeter: 'int32',
  biYPelsPerMeter: 'int32',
  biClrUsed: 'uint32',
  biClrImportant: 'uint32',
});

const user32 = koffi.load('user32.dll');
const gdi32 = koffi.load('gdi32.dll');
const kernel32 = koffi.load('kernel32.dll');

const GetDC = user32.func('void *GetDC(void *hWnd)');
const ReleaseDC = user32.func('int ReleaseDC(void *hWnd, void *hDC)');
const GetSystemMetrics = user32.func('int GetSystemMetrics(int index)');
const CreateCompatibleDC = gdi32.func('void *CreateCompatibleDC(void *hdc)');
const CreateCompatibleBitmap = gdi32.func('void *CreateCompatibleBitmap(void *hdc, int cx, int cy)');
const SelectObject = gdi32.func('void *SelectObject(void *hdc, void *obj)');
const BitBlt = gdi32.func(
  'int BitBlt(void *hdcDest, int x, int y, int w, int h, void *hdcSrc, int x1, int y1, uint32 rop)'
);
const GetDIBits = gdi32.func(
  'int GetDIBits(void *hdc, void *hbm, uint32 start, uint32 lines, void *bits, void *bmi, uint32 usage)'
);
const DeleteObject = gdi32.func('int DeleteObject(void *obj)');
const DeleteDC = gdi32.func('int DeleteDC(void *hdc)');
const GetLastError = kernel32.func('uint32 GetLastError()');

function fail(message) {
  const code = GetLastError();
  throw new Error(code ? `${message} (Win32 error ${code})` : message);
}

class ScreenCapturer {
  constructor(options = {}) {
    this.maxWidth = Math.max(160, Math.round(options.maxWidth || 960));
    this.maxHeight = Math.max(120, Math.round(options.maxHeight || 600));
    this.quality = Math.max(20, Math.min(90, Math.round(options.quality || 55)));
    this.screenWidth = 0;
    this.screenHeight = 0;
    this.width = 0;
    this.height = 0;
    this.screenDc = null;
    this.memDc = null;
    this.bitmap = null;
    this.oldBitmap = null;
    this.bits = null;
    this.bitsView = null;
    this.bmi = null;
    this.lastCaptureMs = 0;
    this.lastEncodeMs = 0;
    this.closed = false;
    this._open();
  }

  _open() {
    const sw = GetSystemMetrics(SM_CXSCREEN);
    const sh = GetSystemMetrics(SM_CYSCREEN);
    if (sw <= 0 || sh <= 0) fail('Could not read primary screen size');
    this.screenWidth = sw;
    this.screenHeight = sh;

    const scale = Math.min(this.maxWidth / sw, this.maxHeight / sh, 1);
    this.width = Math.max(1, Math.round(sw * scale));
    this.height = Math.max(1, Math.round(sh * scale));

    this.screenDc = GetDC(null);
    if (!this.screenDc) fail('GetDC failed');
    this.memDc = CreateCompatibleDC(this.screenDc);
    if (!this.memDc) fail('CreateCompatibleDC failed');
    this.bitmap = CreateCompatibleBitmap(this.screenDc, sw, sh);
    if (!this.bitmap) fail('CreateCompatibleBitmap failed');
    this.oldBitmap = SelectObject(this.memDc, this.bitmap);
    if (!this.oldBitmap) fail('SelectObject failed');

    const stride = sw * 4;
    const bytes = stride * sh;
    this.bits = koffi.alloc('uint8', bytes);
    if (!this.bits) fail('Could not allocate screen buffer');
    this.bitsView = Buffer.from(koffi.view(this.bits, bytes));

    this.bmi = koffi.alloc(BITMAPINFOHEADER, 1);
    if (!this.bmi) fail('Could not allocate BITMAPINFO');
    koffi.encode(this.bmi, BITMAPINFOHEADER, {
      biSize: 40,
      biWidth: sw,
      biHeight: -sh,
      biPlanes: 1,
      biBitCount: 32,
      biCompression: 0,
      biSizeImage: bytes,
      biXPelsPerMeter: 0,
      biYPelsPerMeter: 0,
      biClrUsed: 0,
      biClrImportant: 0,
    });

    this.rgba = Buffer.allocUnsafe(this.width * this.height * 4);
    this.srcStride = stride;
    this.scaleX = sw / this.width;
    this.scaleY = sh / this.height;
  }

  captureJpeg() {
    if (this.closed) throw new Error('screen capturer is closed');
    const started = process.hrtime.bigint();

    if (!BitBlt(this.memDc, 0, 0, this.screenWidth, this.screenHeight, this.screenDc, 0, 0, SRCCOPY)) {
      fail('BitBlt failed');
    }
    if (!GetDIBits(this.memDc, this.bitmap, 0, this.screenHeight, this.bits, this.bmi, DIB_RGB_COLORS)) {
      fail('GetDIBits failed');
    }
    const captured = process.hrtime.bigint();

    const src = this.bitsView;
    const out = this.rgba;
    const tw = this.width;
    const th = this.height;
    const sw = this.screenWidth;
    const sh = this.screenHeight;
    const stride = this.srcStride;

    // Bilinear sampling straight from BGRA to RGBA. This is done once inside
    // the worker, so the UI and input loop never pay for it.
    for (let y = 0; y < th; y++) {
      const sy = Math.min(sh - 1, Math.max(0, (y + 0.5) * this.scaleY - 0.5));
      const y0 = Math.floor(sy);
      const y1 = Math.min(sh - 1, y0 + 1);
      const fy = sy - y0;
      const row0 = y0 * stride;
      const row1 = y1 * stride;
      let o = y * tw * 4;
      for (let x = 0; x < tw; x++) {
        const sx = Math.min(sw - 1, Math.max(0, (x + 0.5) * this.scaleX - 0.5));
        const x0 = Math.floor(sx);
        const x1 = Math.min(sw - 1, x0 + 1);
        const fx = sx - x0;
        const p00 = row0 + x0 * 4;
        const p10 = row0 + x1 * 4;
        const p01 = row1 + x0 * 4;
        const p11 = row1 + x1 * 4;
        const w00 = (1 - fx) * (1 - fy);
        const w10 = fx * (1 - fy);
        const w01 = (1 - fx) * fy;
        const w11 = fx * fy;
        out[o] = (src[p00 + 2] * w00 + src[p10 + 2] * w10 + src[p01 + 2] * w01 + src[p11 + 2] * w11) | 0;
        out[o + 1] = (src[p00 + 1] * w00 + src[p10 + 1] * w10 + src[p01 + 1] * w01 + src[p11 + 1] * w11) | 0;
        out[o + 2] = (src[p00] * w00 + src[p10] * w10 + src[p01] * w01 + src[p11] * w11) | 0;
        out[o + 3] = 255;
        o += 4;
      }
    }
    const converted = process.hrtime.bigint();

    const encoded = jpeg.encode(
      { data: out, width: tw, height: th },
      this.quality
    );
    const finished = process.hrtime.bigint();

    this.lastCaptureMs = Number(captured - started) / 1e6;
    this.lastEncodeMs = Number(finished - converted) / 1e6;
    return {
      data: encoded.data,
      width: tw,
      height: th,
      screenWidth: sw,
      screenHeight: sh,
      captureMs: Math.round(this.lastCaptureMs * 10) / 10,
      encodeMs: Math.round(this.lastEncodeMs * 10) / 10,
    };
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    try {
      if (this.memDc && this.oldBitmap) SelectObject(this.memDc, this.oldBitmap);
    } catch {}
    try { if (this.bitmap) DeleteObject(this.bitmap); } catch {}
    try { if (this.memDc) DeleteDC(this.memDc); } catch {}
    try { if (this.screenDc) ReleaseDC(null, this.screenDc); } catch {}
    try { if (this.bmi) koffi.free(this.bmi); } catch {}
    try { if (this.bits) koffi.free(this.bits); } catch {}
    this.screenDc = null;
    this.memDc = null;
    this.bitmap = null;
    this.oldBitmap = null;
    this.bits = null;
    this.bmi = null;
  }
}

module.exports = { ScreenCapturer };
