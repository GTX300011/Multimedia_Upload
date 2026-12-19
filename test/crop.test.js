'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadPluginModule } = require('./helpers');

const Plugin = loadPluginModule();
const T = Plugin.__test;

function makeModal(width, height) {
  const m = new T.RotateImageModal({}, { src: '', onSave: async () => {} });
  m.canvasEl = { width: width, height: height };
  m.bitmap = { width: width, height: height };
  return m;
}

function approx(actual, expected, eps) {
  assert.ok(Math.abs(actual - expected) <= (eps || 1e-6), actual + ' != ' + expected);
}

test('crop ratio lock: new selection keeps 16:9 and stays inside canvas', () => {
  const m = makeModal(1600, 900);
  m.ratioLock = '16:9';
  const r = m.buildSelectionFromDrag({ x: 100, y: 100 }, { x: 500, y: 500 });
  approx(r.w / r.h, 16 / 9, 1e-6);
  assert.ok(r.x >= 0 && r.y >= 0);
  assert.ok(r.x + r.w <= 1600 + 1e-6 && r.y + r.h <= 900 + 1e-6);

  // 反向拖拽（左上方向）同样保持比例并落在画布内
  const r2 = m.buildSelectionFromDrag({ x: 800, y: 450 }, { x: 300, y: 100 });
  approx(r2.w / r2.h, 16 / 9, 1e-6);
  assert.ok(r2.x >= 0 && r2.y >= 0);
  assert.ok(r2.x + r2.w <= 1600 + 1e-6 && r2.y + r2.h <= 900 + 1e-6);

  // 拖出画布外会被限制在画布内且仍保持比例
  const r3 = m.buildSelectionFromDrag({ x: 1500, y: 800 }, { x: 5000, y: 5000 });
  approx(r3.w / r3.h, 16 / 9, 1e-6);
  assert.ok(r3.x + r3.w <= 1600 + 1e-6 && r3.y + r3.h <= 900 + 1e-6);
});

test('crop ratio lock: 1:1 resize via corner and edge handles keeps square', () => {
  const m = makeModal(1000, 800);
  m.ratioLock = '1:1';
  const base = { x: 200, y: 150, w: 300, h: 300 };

  const se = m.resizeWithRatio(base, { x: 700, y: 650 }, 'se', 8);
  approx(se.w, se.h, 1e-6);
  assert.equal(se.x, 200);
  assert.equal(se.y, 150);
  assert.ok(se.x + se.w <= 1000 + 1e-6 && se.y + se.h <= 800 + 1e-6);

  const nw = m.resizeWithRatio(base, { x: 50, y: 50 }, 'nw', 8);
  approx(nw.w, nw.h, 1e-6);
  approx(nw.x + nw.w, 500, 1e-6);
  approx(nw.y + nw.h, 450, 1e-6);

  const e = m.resizeWithRatio(base, { x: 650, y: 300 }, 'e', 8);
  approx(e.w, e.h, 1e-6);
  approx(e.x, 200, 1e-6);
  approx(e.y + e.h / 2, 300, 1e-6);

  const s = m.resizeWithRatio(base, { x: 350, y: 600 }, 's', 8);
  approx(s.w, s.h, 1e-6);
  approx(s.y, 150, 1e-6);
  approx(s.x + s.w / 2, 350, 1e-6);
});

test('crop ratio lock: changing ratio adjusts existing selection; 9:16 and free mode behave', () => {
  const m = makeModal(1200, 800);
  m.sel = { x: 100, y: 100, w: 400, h: 200 };
  m.ratioLock = '9:16';
  m.applyRatioToSelection();
  approx(m.sel.w / m.sel.h, 9 / 16, 1e-6);
  assert.ok(m.sel.x >= 0 && m.sel.y >= 0);
  assert.ok(m.sel.x + m.sel.w <= 1200 + 1e-6 && m.sel.y + m.sel.h <= 800 + 1e-6);

  m.ratioLock = 'free';
  assert.equal(m.aspectRatioValue(), 0);
  const free = m.buildSelectionFromDrag({ x: 50, y: 60 }, { x: 250, y: 160 });
  assert.deepEqual(free, { x: 50, y: 60, w: 200, h: 100 });
});

test('undo/redo history snapshots rotation, angle, ratio and crop', () => {
  const m = makeModal(800, 600);
  m.sel = null;
  m.updateHint = () => {};
  m.render = () => {};
  m.updateHistoryButtons = () => {};
  m.angleSlider = { setValue() {} };
  m.ratioDropdown = { setValue() {} };

  m.history = [m.snapshot()];
  m.historyIndex = 0;

  m.ratioLock = '1:1';
  m.sel = { x: 10, y: 10, w: 100, h: 100 };
  m.recordHistory();

  m.rotation = 90;
  m.freeAngle = 2.5;
  m.sel = null;
  m.recordHistory();

  assert.equal(m.history.length, 3);
  m.undo();
  assert.equal(m.rotation, 0);
  assert.equal(m.ratioLock, '1:1');
  assert.deepEqual(m.sel, { x: 10, y: 10, w: 100, h: 100 });
  m.undo();
  assert.equal(m.ratioLock, 'free');
  assert.equal(m.sel, null);
  assert.equal(m.historyIndex, 0);
  m.redo();
  m.redo();
  assert.equal(m.rotation, 90);
  assert.equal(m.freeAngle, 2.5);
  assert.equal(m.sel, null);
  // 重复记录同一状态不会新增历史
  const len = m.history.length;
  m.recordHistory();
  assert.equal(m.history.length, len);
});
