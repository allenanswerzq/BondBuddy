// Run pages read again on every progress-stream event. While that stream is open the
// timer is only a safety net; it reverts to the original 2s cadence when the stream is
// reconnecting, closed (for example after the session expires) or unavailable.
export const RUN_POLL_MS = 2000;
export const RUN_STREAM_FALLBACK_POLL_MS = 10000;
export function runPollDelay(stream?: EventSource): number {
  return typeof EventSource !== 'undefined' && stream?.readyState === EventSource.OPEN ? RUN_STREAM_FALLBACK_POLL_MS : RUN_POLL_MS;
}

// Model work can emit several progress events per second, and each event used to start a full
// page read. Space stream-triggered reads at least this far apart.
export const RUN_EVENT_READ_GAP_MS = 1000;
/** One read in flight, starts spaced by gapMs, and an event that arrives during a read always
 * gets a later read, so the page never stays on a state older than the last event. */
export function streamTriggeredReads(read: () => Promise<unknown>, live: () => boolean, gapMs = RUN_EVENT_READ_GAP_MS) {
  let running = false, dirty = false, lastStart = -Infinity, timer: ReturnType<typeof setTimeout> | undefined;
  const trigger = (): void => {
    if (!live()) return;
    if (running) { dirty = true; return; }
    const wait = lastStart + gapMs - Date.now();
    if (wait > 0) { timer ??= setTimeout(() => { timer = undefined; trigger(); }, wait); return; }
    running = true; dirty = false; lastStart = Date.now();
    void read().catch(() => undefined).finally(() => { running = false; if (dirty) trigger(); });
  };
  return trigger;
}
