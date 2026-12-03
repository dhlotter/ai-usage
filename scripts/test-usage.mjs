import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { createServer } from 'vite';

const server = await createServer({ server: { middlewareMode: true, ws: false, watch: null } });
after(() => server.close());
const { DEFAULT_SETTINGS, worstWindow, displayPct, trayDisplay, refreshAge, selectTrayProvider } = await server.ssrLoadModule('/src/shared.tsx');

const model = { kind: 'model', label: '5 hour', used_percent: 15, resets_at_unix: 111 };
const tool = { kind: 'tool', label: 'Tool calls', used_percent: 100, resets_at_unix: 222 };

test('exhausted tool calls do not override GLM model usage', () => {
  const summary = worstWindow({ id: 'glm', windows: [model, tool] });
  assert.equal(displayPct(summary.used_percent, true), 85);
  assert.equal(summary.resets_at_unix, model.resets_at_unix);
});

test('tool calls alone do not produce a model summary', () => {
  assert.equal(worstWindow({ id: 'glm', windows: [tool] }), null);
});

test('the most used model window still wins', () => {
  const weekly = { ...model, label: 'Weekly', used_percent: 100 };
  assert.equal(worstWindow({ id: 'claude', windows: [model, weekly] }), weekly);
});

test('menu bar metric selects the requested window and display mode', () => {
  const weekly = { ...model, label: 'Weekly', used_percent: 65, resets_at_unix: 3700 };
  const provider = { auth_state: 'ok', windows: [model, weekly, tool] };
  assert.equal(trayDisplay(provider, 'remaining:5 hour', 100).text, '85%');
  assert.equal(trayDisplay(provider, 'used:Weekly', 100).text, '65%');
  assert.equal(trayDisplay(provider, 'reset:Weekly', 100).text, '1h 00m');
  assert.equal(trayDisplay(provider, 'remaining:Tool calls', 100).text, '0%');
  assert.equal(trayDisplay(provider, 'remaining:', 100).text, '35%');
  assert.equal(trayDisplay(provider, DEFAULT_SETTINGS.trayMetric, 100).text, '1h 00m');
});

test('unavailable menu bar metrics do not display an unrelated quota', () => {
  assert.equal(trayDisplay({ auth_state: 'ok', windows: [model] }, 'remaining:Weekly', 100), null);
  assert.equal(trayDisplay({ auth_state: 'network_error', windows: [model] }, 'used:', 100), null);
  assert.equal(trayDisplay({ auth_state: 'ok', windows: [{ ...model, resets_at_unix: 0 }] }, 'reset:', 100), null);
});

test('icon only restores a quota for the same provider but not a different one', () => {
  const settings = { ...DEFAULT_SETTINGS, trayProvider: 'antigravity', trayMetric: 'used:Claude wk' };
  const hidden = { ...settings, ...selectTrayProvider(settings, null) };
  assert.equal(selectTrayProvider(hidden, 'antigravity').trayMetric, 'used:Claude wk');
  assert.equal(selectTrayProvider(hidden, 'codex').trayMetric, 'used:');
});

test('refresh age uses the reading time and progresses to hours and days', () => {
  assert.equal(refreshAge(100, 120), 'Just now');
  assert.match(refreshAge(100, 400), /^5 min/);
  assert.match(refreshAge(100, 3700), /^1 hr/);
  assert.match(refreshAge(100, 86_500), /^1 day/);
});
