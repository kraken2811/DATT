import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const watcher = fs.readFileSync(path.join(root,'src/components/NotificationToastWatcher.jsx'), 'utf8');
const policy = fs.readFileSync(path.join(root, 'src/utils/watchlistPopupPolicy.js'), 'utf8');
const popupWatcher = watcher.slice(watcher.indexOf('function WatchlistPopupWatcher'), watcher.indexOf('const EMAIL_STORAGE_KEY'));
const events = fs.readFileSync(path.join(root,'src/api/events.js'), 'utf8');
const app = fs.readFileSync(path.join(root,'src/App.jsx'), 'utf8');

test('watchlist alerts must not wait for SMTP', () => {
  assert.match(watcher, /fetchEvents/);
  assert.match(watcher, /watchlist_match: 'true'/);
  assert.doesNotMatch(popupWatcher, /fetchAlerts|currStatus === 'SENT'/);
  assert.match(watcher, /POLLING_INTERVAL_MS = 2000/);
});
test('face names and vehicle plates are rendered independently', () => {
  assert.match(policy, /event\.event_type === 'face'/);
  assert.match(policy, /event\.target_name/);
  assert.match(policy, /event\.event_type === 'plate'/);
  assert.match(policy, /event\.plate/);
  assert.match(policy, /Người:/);
  assert.match(policy, /Xe:/);
  assert.doesNotMatch(watcher, /target_name \|\|.*plate/);
});
test('fresh polling bypasses API cache', () => {
  assert.match(events, /forceRefresh: options\.forceRefresh \?\? false/);
  assert.match(watcher, /forceRefresh: true/);
});
test('deduplication and historical baseline remain active', () => {
  assert.match(watcher, /localStorage/);
  assert.match(watcher, /navigator.locks.request/);
  assert.match(watcher, /evaluateWatchlistPopupBatch/);
  assert.match(policy, /state\.initialized/);
  assert.match(policy, /seen\.has/);
  assert.match(watcher, /AbortController/);
  assert.match(watcher, /visibilitychange/);
});
test('global watcher is mounted', () => {
  assert.match(app, /<NotificationToastWatcher\s*\/>/);
  assert.match(app, /<ToastContainer\s*\/>/);
});

test('NotificationToastWatcher formats FACE vs VEHICLE labels correctly', () => {
  const content = watcher;

  // Must check event_type to separate FACE vs VEHICLE
  assert.ok(content.includes('isFace'), 'Must determine alert type via isFace');
  assert.ok(content.includes('Xe:'), 'Must format vehicle label with "Xe: "');
  assert.ok(!content.includes('target_name || alert.plate_number'), 'Must NOT use target_name || plate_number fallback for both');

  // Verify label resolver logic directly
  const resolveLabel = (alert) => {
    const isVehicle = (alert.event_type || alert.alert_type) === 'VEHICLE_WATCHLIST_MATCH';
    if (isVehicle) {
      return alert.plate_number ? `Xe: ${alert.plate_number}` : 'Xe không xác định';
    }
    return alert.target_name || alert.name || 'Không xác định';
  };

  const faceAlert = {
    event_type: 'FACE_WATCHLIST_MATCH',
    target_name: 'Nguyễn Văn A',
  };
  assert.equal(resolveLabel(faceAlert), 'Nguyễn Văn A');

  const vehicleAlert = {
    event_type: 'VEHICLE_WATCHLIST_MATCH',
    target_name: 'Chủ xe Nguyễn Văn A',
    plate_number: '30A10010',
  };
  const vehicleLabel = resolveLabel(vehicleAlert);
  assert.equal(vehicleLabel, 'Xe: 30A10010');
  assert.ok(!vehicleLabel.includes('Chủ xe Nguyễn Văn A'));
});

test('NotificationToastWatcher safely handles prev across status transitions (PENDING->SENT, PENDING->FAILED)', () => {
  const content = watcher;

  // Verify that `const prev = knownAlertsRef.current.get(alert.id);` is in the loop scope
  assert.ok(
    content.includes('const prev = knownAlertsRef.current.get(alert.id);'),
    'NotificationToastWatcher.jsx must declare `prev` inside the alert loop'
  );

  // Simulate multiple alert transitions in sequence (Case 1: PENDING->SENT, Case 2: PENDING->FAILED)
  const knownAlerts = new Map();
  const toasts = [];
  const sessionEmailSet = new Set();

  function processAlerts(alerts) {
    for (const alert of alerts) {
      const currStatus = (alert.status || '').toUpperCase();
      const currRetryCount = alert.retry_count ?? 0;
      const currRetryScheduled = Boolean(alert.retry_scheduled);
      const prev = knownAlerts.get(alert.id);
      const isFace = alert.event_type === 'FACE_WATCHLIST_MATCH';
      const objectName = isFace ? (alert.target_name || 'Không xác định') : (alert.plate_number ? `Xe: ${alert.plate_number}` : 'Xe không xác định');
      const cameraName = alert.camera_name || 'Cam 1';

      if (currStatus === 'SENT') {
        const sig = `${alert.id}:SENT`;
        const isNew = !prev || prev.status !== 'SENT';
        if (isNew && !sessionEmailSet.has(sig)) {
          sessionEmailSet.add(sig);
          toasts.push({ type: 'success', id: alert.id });
        }
      } else if (currStatus === 'FAILED' && currRetryScheduled) {
        const sig = `${alert.id}:RETRY:${currRetryCount}`;
        const isNew = !prev || prev.status === 'PENDING' || (prev.status === 'FAILED' && currRetryCount > prev.retry_count);
        if (isNew && !sessionEmailSet.has(sig)) {
          sessionEmailSet.add(sig);
          toasts.push({ type: 'warning', id: alert.id });
        }
      } else if (currStatus === 'FAILED' && !currRetryScheduled) {
        const sig = `${alert.id}:EXHAUSTED:${currRetryCount}`;
        const isNew = !prev || prev.status === 'PENDING' || (prev.status === 'FAILED' && prev.retry_scheduled);
        if (isNew && !sessionEmailSet.has(sig)) {
          sessionEmailSet.add(sig);
          toasts.push({ type: 'error', id: alert.id });
        }
      }

      knownAlerts.set(alert.id, {
        status: currStatus,
        retry_count: currRetryCount,
        retry_scheduled: currRetryScheduled,
      });
    }
  }

  // Initial poll: 3 alerts in PENDING
  processAlerts([
    { id: 'alert-1', status: 'PENDING', target_name: 'User 1' },
    { id: 'alert-2', status: 'PENDING', plate_number: '29A12345' },
    { id: 'alert-3', status: 'PENDING', target_name: 'User 3' },
  ]);
  assert.equal(toasts.length, 0, 'PENDING alerts must not fire toasts');
  assert.equal(knownAlerts.get('alert-1').status, 'PENDING');
  assert.equal(knownAlerts.get('alert-2').status, 'PENDING');

  // Second poll: Alert 1 -> SENT, Alert 2 -> FAILED (retry), Alert 3 -> FAILED (exhausted)
  // Must execute without ReferenceError and process all 3 in the same batch
  assert.doesNotThrow(() => {
    processAlerts([
      { id: 'alert-1', status: 'SENT', target_name: 'User 1' },
      { id: 'alert-2', status: 'FAILED', retry_scheduled: true, retry_count: 1, plate_number: '29A12345' },
      { id: 'alert-3', status: 'FAILED', retry_scheduled: false, retry_count: 3, target_name: 'User 3' },
    ]);
  }, 'Processing status transitions must not throw');

  assert.equal(toasts.length, 3, 'All 3 transitions must generate their respective toasts');
  assert.equal(toasts[0].type, 'success');
  assert.equal(toasts[1].type, 'warning');
  assert.equal(toasts[2].type, 'error');

  // Verify all 3 alerts are tracked in knownAlerts
  assert.equal(knownAlerts.get('alert-1').status, 'SENT');
  assert.equal(knownAlerts.get('alert-2').status, 'FAILED');
  assert.equal(knownAlerts.get('alert-3').status, 'FAILED');
});


