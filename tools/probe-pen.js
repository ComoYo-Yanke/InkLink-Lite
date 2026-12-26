'use strict';

/**
 * Native pen probe.
 *
 *   node tools/probe-pen.js            create the synthetic pen device only
 *   node tools/probe-pen.js --inject   draw a small test stroke after 3 s
 *
 * Run this from a normal desktop session (Explorer / Win+R). A sandboxed or
 * service process will get ERROR_ACCESS_DENIED (5) from Windows even though the
 * code is correct. `--inject` draws at the primary screen centre; open Windows
 * Whiteboard, OneNote or Photoshop first if you want to see the stroke.
 */

const { setTimeout: delay } = require('node:timers/promises');
const { PenInjector } = require('../lib/input');

async function main() {
  const doInject = process.argv.includes('--inject');
  const injector = new PenInjector({
    backend: 'synthetic',
    allowMouseFallback: false,
  });

  injector.init();
  const status = injector.status();
  console.log('backend       :', status.mode);
  console.log('pressure      :', status.pressure);
  console.log('screen        :', `${status.screen.width}x${status.screen.height}`);
  console.log('last error    :', status.lastError || '(none)');

  if (status.mode !== 'synthetic-pen') {
    console.error('\nSynthetic pen is not available. Start from a normal desktop session;');
    console.error('if Photoshop runs elevated, run this probe elevated too.');
    injector.close();
    process.exitCode = 2;
    return;
  }

  if (!doInject) {
    console.log('\nDevice created successfully. Re-run with --inject to draw a test stroke.');
    injector.close();
    return;
  }

  console.log('\nDrawing a test stroke at screen centre in 3 seconds...');
  console.log('Switch to Windows Whiteboard / OneNote / Photoshop now.');
  await delay(3000);

  const { width, height } = status.screen;
  const cx = Math.round(width / 2);
  const cy = Math.round(height / 2);
  let errors = 0;
  let frames = 0;

  for (let i = 0; i <= 30; i += 1) {
    const t = i / 30;
    const point = {
      x: Math.round(cx - 90 + 180 * t),
      y: Math.round(cy + Math.sin(t * Math.PI * 2) * 32),
      pressure: Math.max(1, Math.round((0.15 + 0.85 * Math.sin(t * Math.PI)) * 1024)),
      tiltX: 20,
      tiltY: -12,
      rotation: 45,
    };
    const result = i === 0 ? injector.begin(point) : injector.move(point);
    if (!result.ok) errors += 1;
    else frames += 1;
    await delay(10);
  }

  const endResult = injector.end({
    x: Math.round(cx + 90),
    y: cy,
  });
  if (!endResult.ok) errors += 1;
  else frames += 1;

  console.log(`\nResult: ${frames} frames injected, ${errors} errors.`);
  if (status.lastError) console.log('last error:', status.lastError);
  injector.close();
  process.exitCode = errors > 0 ? 3 : 0;
}

main().catch((error) => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
