export const OPEN_COOLDOWN_MINUTES = 5;
export const BACKGROUND_DELAY_HOURS = 4;
export const DAILY_REQUEST_LIMIT = 4;
export const BACKGROUND_DAILY_LIMIT = 2;

export function nextRefreshDecision(
  nowMs: number,
  attempts: readonly { at: number; source: 'open' | 'background' }[],
  source: 'open' | 'background',
): 'allowed' | 'recent' | 'limit' {
  const relevant = attempts.filter(x => x.at > nowMs - 86_400_000);
  if (relevant.length >= DAILY_REQUEST_LIMIT ||
      (source === 'background' && relevant.filter(x => x.source === 'background').length >= BACKGROUND_DAILY_LIMIT)) return 'limit';
  const delayMs = source === 'open' ? OPEN_COOLDOWN_MINUTES * 60_000 : BACKGROUND_DELAY_HOURS * 3_600_000;
  return relevant.some(x => x.at > nowMs - delayMs) ? 'recent' : 'allowed';
}

// On iOS, either pageshow or visibilitychange is emitted depending on whether
// the web app was restarted, restored from cache or resumed from background.
export function onVisibleRefresh(
  doc: Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'>,
  win: Pick<Window, 'addEventListener' | 'removeEventListener'>,
  refresh: () => void,
): () => void {
  let last = -Infinity;
  function refreshIfVisible() {
    const now = Date.now();
    if (doc.visibilityState !== 'visible' || now - last < 1000) return;
    last = now;
    refresh();
  }
  doc.addEventListener('visibilitychange', refreshIfVisible);
  win.addEventListener('pageshow', refreshIfVisible);
  win.addEventListener('online', refreshIfVisible);
  refreshIfVisible();
  return () => {
    doc.removeEventListener('visibilitychange', refreshIfVisible);
    win.removeEventListener('pageshow', refreshIfVisible);
    win.removeEventListener('online', refreshIfVisible);
  };
}
