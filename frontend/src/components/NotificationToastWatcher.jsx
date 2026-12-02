import { useEffect, useRef } from 'react';
import { useToast } from '../context/ToastContext';
import { fetchAlerts } from '../api/alerts';
import { fetchEvents } from '../api/events';
import {
  emptyWatchlistPopupState,
  evaluateWatchlistPopupBatch,
} from '../utils/watchlistPopupPolicy';

const STORAGE_KEY = 'datt_watchlist_popup_gate_v2';
const POLLING_INTERVAL_MS = 2000;
const CROSS_TAB_LOCK = 'datt-watchlist-popup-gate';

// Persist the cooldown and event-id state across navigation, reloads and tabs.
function readStoredState() {
  try {
    const text = localStorage.getItem(STORAGE_KEY);
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

function writeStoredState(state) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    // In-memory fallback if the browser denies storage access.
  }
}

function WatchlistPopupWatcher() {
  const { showToast } = useToast();
  const inFlightRef = useRef(false);
  const fallbackStateRef = useRef(emptyWatchlistPopupState());

  useEffect(() => {
    let active = true;
    let timer = null;
    let controller = null;

    function deliverNewEvents(events) {
      if (!active) return;
      // Read inside the lock: another tab may have notified during our fetch.
      const stored = readStoredState();
      const previous = stored ?? fallbackStateRef.current;
      const { state, alerts } = evaluateWatchlistPopupBatch(
        previous, events, Date.now(),
      );
      fallbackStateRef.current = state;
      writeStoredState(state);

      for (const alert of alerts) {
        if (!active) return;
        showToast(
          `Phát hiện Watchlist — ${alert.label}, Camera: ${alert.camera}`,
          'warning',
        );
      }
    }

    async function checkNotificationUpdates() {
      if (!active || inFlightRef.current || document.hidden) return;
      inFlightRef.current = true;
      controller = new AbortController();
      try {
        const response = await fetchEvents({
          page: 1,
          page_size: 50,
          watchlist_match: 'true',
          include_total: false,
          sort: 'desc',
        }, controller.signal, {
          cacheTtlMs: 0,
          forceRefresh: true,
        });
        if (!active || !Array.isArray(response?.events)) return;

        // Web Locks serialize the read-check-write gate across same-origin tabs.
        if (typeof navigator !== 'undefined' && navigator.locks?.request) {
          await navigator.locks.request(CROSS_TAB_LOCK, { mode: 'exclusive' }, () => {
            deliverNewEvents(response.events);
          });
        } else {
          // On older browsers we retain localStorage + stable-event dedupe,
          // but cross-tab atomicity requires Web Locks support.
          deliverNewEvents(response.events);
        }
      } catch (error) {
        if (error.name !== 'AbortError') {
          // Do not treat a failed fetch as an empty list or reset cooldown.
        }
      } finally {
        inFlightRef.current = false;
        controller = null;
      }
    }

    async function poll() {
      await checkNotificationUpdates();
      if (active) timer = setTimeout(poll, POLLING_INTERVAL_MS);
    }

    poll();
    const onVisibilityChange = () => {
      if (!document.hidden) checkNotificationUpdates();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      active = false;
      if (timer) clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      controller?.abort();
    };
  }, [showToast]);

  return null;
}

const EMAIL_STORAGE_KEY = 'datt_notified_email_alerts';
function getStoredSet(key) {
  try {
    const raw = sessionStorage.getItem(key);
    return raw ? new Set(JSON.parse(raw)) : new Set();
  } catch {
    return new Set();
  }
}

function persistToSet(key, item, maxSize = 300) {
  try {
    const set = getStoredSet(key);
    set.add(item);
    const arr = Array.from(set);
    if (arr.length > maxSize) arr.splice(0, arr.length - maxSize);
    sessionStorage.setItem(key, JSON.stringify(arr));
  } catch {}
}

function EmailStatusToastWatcher() {
  const { showToast } = useToast();
  const knownAlertsRef = useRef(new Map());
  const isInitializedRef = useRef(false);
  const inFlightRef = useRef(false);
  const abortControllerRef = useRef(null);

  useEffect(() => {
    let timerId = null;
    let isMounted = true;

    async function checkNotificationUpdates() {
      if (inFlightRef.current || !isMounted) return;
      if (document.hidden) return; // Pause polling when document tab is hidden

      inFlightRef.current = true;
      const controller = new AbortController();
      abortControllerRef.current = controller;

      try {
        const resp = await fetchAlerts({ page: 1, page_size: 20 }, controller.signal, {
          cacheTtlMs: 0,
          forceRefresh: true,
        });

        if (!isMounted || !resp || !Array.isArray(resp.alerts)) {
          return;
        }

        const alerts = resp.alerts;

        // Baseline initialization: Absorb all historical records without firing toasts
        if (!isInitializedRef.current) {
          isInitializedRef.current = true;
          for (const alert of alerts) {
            const status = (alert.status || '').toUpperCase();
            const retryCount = alert.retry_count ?? 0;
            const retryScheduled = Boolean(alert.retry_scheduled);
            knownAlertsRef.current.set(alert.id, {
              status,
              retry_count: retryCount,
              retry_scheduled: retryScheduled,
            });

            if (status === 'SENT') {
              persistToSet(EMAIL_STORAGE_KEY, `${alert.id}:SENT`);
            } else if (status === 'FAILED') {
              if (retryScheduled) {
                persistToSet(EMAIL_STORAGE_KEY, `${alert.id}:RETRY:${retryCount}`);
              } else {
                persistToSet(EMAIL_STORAGE_KEY, `${alert.id}:EXHAUSTED:${retryCount}`);
              }
            }
          }
          return;
        }

        // Process email delivery status transitions
        const notifiedEmailSet = getStoredSet(EMAIL_STORAGE_KEY);
        for (const alert of alerts) {
          const currStatus = (alert.status || '').toUpperCase();
          const currRetryCount = alert.retry_count ?? 0;
          const currRetryScheduled = Boolean(alert.retry_scheduled);
          const prev = knownAlertsRef.current.get(alert.id);
          const isFace = alert.event_type === 'FACE_WATCHLIST_MATCH' || (alert.event_center_id && alert.event_center_id.startsWith('face:'));

          // Yêu cầu nghiệp vụ:
          // FACE: Hiển thị tên người (target_name)
          // VEHICLE: KHÔNG được ưu tiên VehicleWatchlist.display_name, KHÔNG hiển thị tên chủ xe, format "Xe: <biển số>"
          const objectName = isFace
            ? (alert.target_name || 'Không xác định')
            : (alert.plate_number ? `Xe: ${alert.plate_number}` : 'Xe không xác định');
          const cameraName = alert.camera_name || alert.camera_id || 'Không xác định';

          // EXTERNAL NOTIFICATION STATUS TOASTS (Email transport progress / failure)
          // =========================================================================
          // 1. Transition to SENT
          if (currStatus === 'SENT') {
            const signature = `${alert.id}:SENT`;
            const isNewTransition = !prev || prev.status !== 'SENT';

            if (isNewTransition && !notifiedEmailSet.has(signature)) {
              persistToSet(EMAIL_STORAGE_KEY, signature);
              notifiedEmailSet.add(signature);
              showToast(
                `Email cảnh báo đã được gửi — Đối tượng: ${objectName}, Camera: ${cameraName}`,
                'success'
              );
            }
          }
          // 2. Transition to FAILED with retry still scheduled -> Warning Toast
          else if (currStatus === 'FAILED' && currRetryScheduled) {
            const signature = `${alert.id}:RETRY:${currRetryCount}`;
            const isNewTransition = !prev || prev.status === 'PENDING' || (prev.status === 'FAILED' && currRetryCount > prev.retry_count);

            if (isNewTransition && !notifiedEmailSet.has(signature)) {
              persistToSet(EMAIL_STORAGE_KEY, signature);
              notifiedEmailSet.add(signature);
              const maxRetries = alert.max_retries || 3;
              const retryLabel = currRetryCount > 0 ? `lần ${currRetryCount}/${maxRetries}` : 'hệ thống đang thử lại';
              showToast(
                `Gửi email cảnh báo thất bại, đang thử lại (${retryLabel}) — Đối tượng: ${objectName}, Camera: ${cameraName}`,
                'warning'
              );
            }
          }
          // 3. Transition to FAILED with retries exhausted (or not retryable) -> Error Toast
          else if (currStatus === 'FAILED' && !currRetryScheduled) {
            const signature = `${alert.id}:EXHAUSTED:${currRetryCount}`;
            const isNewTransition = !prev || prev.status === 'PENDING' || (prev.status === 'FAILED' && prev.retry_scheduled);

            if (isNewTransition && !notifiedEmailSet.has(signature)) {
              persistToSet(EMAIL_STORAGE_KEY, signature);
              notifiedEmailSet.add(signature);
              showToast(
                `Không thể gửi email cảnh báo (quá số lần thử) — Đối tượng: ${objectName}, Camera: ${cameraName}`,
                'error'
              );
            }
          }

          // Update tracking map
          knownAlertsRef.current.set(alert.id, {
            status: currStatus,
            retry_count: currRetryCount,
            retry_scheduled: currRetryScheduled,
          });
        }
      } catch (err) {
        // Silently handle 401, 403, 503, network errors without displaying false toasts
        if (err.name !== 'AbortError') {
          // Polling will safely retry on next cycle without losing unhandled events
        }
      } finally {
        inFlightRef.current = false;
        abortControllerRef.current = null;
      }
    }

    // Schedule regular polling with 2000ms cadence
    function scheduleNext() {
      timerId = setTimeout(async () => {
        if (!isMounted) return;
        await checkNotificationUpdates();
        if (isMounted) scheduleNext();
      }, POLLING_INTERVAL_MS);
    }

    // Run initial baseline check immediately on mount
    checkNotificationUpdates().then(() => {
      if (isMounted) scheduleNext();
    });

    // Re-check when document tab becomes visible
    function handleVisibilityChange() {
      if (!document.hidden && isMounted) {
        checkNotificationUpdates();
      }
    }
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      isMounted = false;
      if (timerId) clearTimeout(timerId);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
      }
    };
  }, [showToast]);

  return null;
}


export function NotificationToastWatcher() {
  return <>
    <WatchlistPopupWatcher />
    <EmailStatusToastWatcher />
  </>;
}
