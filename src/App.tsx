import { useEffect, useState, useCallback, useRef, type CSSProperties } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { getVersion } from '@tauri-apps/api/app';
import { listen } from '@tauri-apps/api/event';
import { isPermissionGranted, requestPermission, sendNotification } from '@tauri-apps/plugin-notification';
import {
  AUTH_MESSAGES, DANGER_RGB, NEUTRAL_RGB, PROVIDER_META, ProviderUsage, ProvidersResponse, Settings,
  barColor, displayPct, fmtCountdown, loadSettings, pctTextColor, refreshAge, trayDisplay, useSettingsSync, worstWindow,
} from './shared';
import './App.css';

const PROVIDER_ORDER = ['claude', 'codex', 'glm', 'antigravity'];

export default function App() {
  const [data, setData] = useState<ProvidersResponse | null>(null);
  const [settings, setSettings] = useState<Settings>(loadSettings);
  const [version, setVersion] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [, tick] = useState(0);
  const notifiedRef = useRef<Set<string>>(new Set());
  const rootRef = useRef<HTMLDivElement>(null);
  const liveLandedRef = useRef(false);
  const requestId = useRef(0);
  const enabledRef = useRef('');
  const manualRefresh = useRef(false);
  const pendingSelection = useRef<string[] | null>(null);
  const enabledKey = Object.keys(settings.enabled).filter(id => settings.enabled[id]).sort().join(',');
  enabledRef.current = enabledKey;

  useSettingsSync(setSettings);
  useEffect(() => { getVersion().then(setVersion).catch(() => {}); }, []);

  useEffect(() => {
    const t = setInterval(() => tick(n => n + 1), 1000);
    return () => clearInterval(t);
  }, []);

  // Auto-resize window to fit content
  useEffect(() => {
    let raf = 0;
    const measure = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        if (!rootRef.current) return;
        const h = rootRef.current.offsetHeight;
        if (h > 0) invoke('resize_window', { height: h }).catch(() => {});
      });
    };
    measure();
    let ro: ResizeObserver | null = null;
    if (rootRef.current) {
      ro = new ResizeObserver(measure);
      ro.observe(rootRef.current);
    }
    return () => { ro?.disconnect(); cancelAnimationFrame(raf); };
  }, []);

  // One way to paint a result. Rows come from the view, a provider missing from
  // it keeps its old row, a disabled provider is dropped, and the freshness label
  // is the newest reading that is actually visible.
  const applyView = useCallback((view: ProvidersResponse, enabled: string[]) => {
    setData(prev => {
      const old = (prev?.providers ?? []).filter(p => enabled.includes(p.id));
      const providers = [
        ...old.map(p => view.providers.find(v => v.id === p.id) ?? p),
        ...view.providers.filter(v => enabled.includes(v.id) && !old.some(p => p.id === v.id)),
      ].sort((a, b) => PROVIDER_ORDER.indexOf(a.id) - PROVIDER_ORDER.indexOf(b.id));
      const stamps = providers.map(p => p.updated_at_unix ?? 0);
      return { providers, updated_at_unix: Math.max(0, ...stamps) || null };
    });
  }, []);

  const refresh = useCallback(async (force = false, only?: string[]) => {
    const id = ++requestId.current;
    const enabled = only ?? enabledKey.split(',').filter(Boolean);
    try {
      const cmd = force ? 'force_refresh_providers' : 'get_providers';
      const response = await invoke<ProvidersResponse>(cmd, { enabled });
      if (id !== requestId.current) return false;
      // The cache already holds anything newer a background fetch stored while
      // this request ran, so paint from it and never from the older response.
      const cached = await invoke<ProvidersResponse>('get_cached_providers', { enabled }).catch(() => null);
      if (id !== requestId.current) return false;
      const providers = response.providers.map(p => cached?.providers.find(c => c.id === p.id) ?? p);
      applyView({ providers, updated_at_unix: null }, enabledRef.current.split(',').filter(Boolean));
      liveLandedRef.current = true;
      return true;
    }
    catch (e) { console.error(e); return false; }
  }, [enabledKey, applyView]);

  // Manual click means "ignore any backoff and check right now" (e.g. right
  // after opening Antigravity while an earlier miss is still in its backoff
  // window). The periodic timer stays on the plain path so it never hammers
  // a provider that's genuinely down.
  const hardRefresh = async () => {
    if (manualRefresh.current) return;
    manualRefresh.current = true;
    setRefreshing(true);
    let succeeded = false;
    try { succeeded = await refresh(true); }
    finally {
      manualRefresh.current = false;
      setRefreshing(false);
      const selection = pendingSelection.current;
      pendingSelection.current = null;
      if (selection) {
        // Keep freshly forced readings. Only fetch providers that the forced request missed.
        const forced = new Set(enabledKey.split(','));
        const missing = succeeded ? selection.filter(id => !forced.has(id)) : selection;
        if (missing.length) void refresh(false, missing);
      }
    }
  };

  // Fill the popover from the Rust-side cache until the live fetch lands.
  //
  // get_providers only returns once the SLOWEST provider is done, so a cold
  // open sat on "Loading..." for that whole time. Each fetch_* writes its own
  // put_cache entry as it finishes, though, so reading the cache on a short
  // interval fills the rows in one by one instead of all at once at the end.
  // Costs one lock-and-clone per tick and no network.
  useEffect(() => {
    if (liveLandedRef.current) return;
    let cancelled = false;
    const enabled = enabledKey.split(',').filter(Boolean);

    const pull = async () => {
      if (cancelled || liveLandedRef.current) return;
      try {
        const cached = await invoke<ProvidersResponse>('get_cached_providers', { enabled });
        if (!cancelled && !liveLandedRef.current && cached.providers.length > 0) setData(cached);
      } catch { /* cache read is best effort */ }
    };

    pull();
    const iv = setInterval(() => {
      if (liveLandedRef.current) { clearInterval(iv); return; }
      pull();
    }, 250);
    return () => { cancelled = true; clearInterval(iv); };
  }, [enabledKey]);

  useEffect(() => {
    if (manualRefresh.current) pendingSelection.current = enabledKey.split(',').filter(Boolean);
    else void refresh();
  }, [enabledKey, refresh]);

  useEffect(() => {
    const iv = setInterval(() => {
      if (!manualRefresh.current) refresh();
    }, settings.refreshSecs * 1000);
    return () => clearInterval(iv);
  }, [refresh, settings.refreshSecs]);

  // The refresh timer above stops while the popover is hidden, so the Rust side
  // refreshes on the same interval and pushes the result here.
  useEffect(() => {
    invoke('set_refresh_plan', { enabled: enabledKey.split(',').filter(Boolean), secs: settings.refreshSecs }).catch(() => {});
  }, [enabledKey, settings.refreshSecs]);

  // The Rust cache is the one source of truth. A background fetch or a focus
  // only repaints from it, so ordering and failure handling stay in one place.
  const pullCached = useCallback(async () => {
    const id = requestId.current;
    const enabled = enabledRef.current.split(',').filter(Boolean);
    try {
      const cached = await invoke<ProvidersResponse>('get_cached_providers', { enabled });
      // Skip an empty cache, a foreground request that started meanwhile, and a manual refresh.
      if (cached.providers.length === 0 || id !== requestId.current || manualRefresh.current) return;
      applyView(cached, enabled);
    } catch { /* the cache read is best effort */ }
  }, [applyView]);

  useEffect(() => {
    const off = listen('providers-updated', () => { void pullCached(); });
    // Showing the popover repaints from the cache the background loop kept warm,
    // without a fetch of its own.
    window.addEventListener('focus', pullCached);
    return () => { void off.then(f => f()); window.removeEventListener('focus', pullCached); };
  }, [pullCached]);

  const nowSec = Math.floor(Date.now() / 1000);

  // Tray provider — explicitly chosen by user; null = icon only
  const trayProv = data?.providers.find(p => p.id === settings.trayProvider && settings.enabled[p.id]);
  const metric = trayDisplay(trayProv, settings.trayMetric, nowSec);
  const trayText = trayProv && metric ? `${trayProv.short_label} ${metric.text}` : '';
  const summary = (data?.providers ?? [])
      .filter(p => settings.enabled[p.id] && p.auth_state === 'ok')
      .map(p => ({ p, w: worstWindow(p) }))
      .filter(({ w }) => w !== null)
      .map(({ p, w }) => `${p.short_label} ${Math.round(displayPct(w!.used_percent, settings.showRemaining))}%${settings.showRemaining ? ' left' : ''}`)
      .join(' · ') || 'AI Usage';
  const tooltip = trayProv && metric ? `${trayProv.display_name} · ${metric.detail}\n${summary}` : summary;
  useEffect(() => {
    invoke('update_tray', { text: trayText, tooltip }).catch(() => {});
  }, [trayText, tooltip]);

  useEffect(() => {
    if (settings.notificationsEnabled) {
      for (const p of data?.providers ?? []) {
        if (!settings.enabled[p.id] || p.auth_state !== 'ok') continue;
        const w = worstWindow(p);
        if (!w) continue;
        // Keyed on the window's own reset so a fresh window can alert again.
        const key = `${p.id}-${w.label}-${w.resets_at_unix}-${settings.alertPct}`;
        if (w.used_percent >= settings.alertPct && !notifiedRef.current.has(key)) {
          notifiedRef.current.add(key);
          (async () => {
            const ok = await isPermissionGranted() || (await requestPermission()) === 'granted';
            if (ok) sendNotification({
              title: `${p.display_name}: usage alert`,
              body: settings.showRemaining
                ? `${Math.round(100 - w.used_percent)}% of the ${w.label} limit left`
                : `${Math.round(w.used_percent)}% of the ${w.label} limit used`,
            });
          })();
        }
      }
    }
  }, [data, settings]);

  const visibleProviders = (data?.providers ?? []).filter(p => settings.enabled[p.id]);
  const updatedAt = data?.updated_at_unix ? new Date(data.updated_at_unix * 1000) : null;

  return (
    <div className="app" ref={rootRef}>
      <div className="titlebar">
        <div className="titlebar-name">
          <span className="titlebar-title">AI Usage</span>
          {version && <span className="titlebar-meta">v{version}</span>}
        </div>
        <div className="titlebar-right">
          {updatedAt && data?.updated_at_unix && (
            <time className="titlebar-meta" dateTime={updatedAt.toISOString()} title={`Newest quota reading: ${updatedAt.toLocaleString()}`}>
              {refreshAge(data.updated_at_unix, nowSec)}
            </time>
          )}
          <button className="icon-btn" onClick={hardRefresh} disabled={refreshing} title={refreshing ? 'Refreshing usage' : 'Refresh'} aria-label={refreshing ? 'Refreshing usage' : 'Refresh'}><IconRefresh /></button>
          <button className="icon-btn" onClick={() => invoke('open_settings').catch(() => {})} title="Settings" aria-label="Settings"><IconGear /></button>
        </div>
      </div>

      <div className="provider-list">
        {!data && <div className="empty-state">Loading…</div>}
        {data && visibleProviders.length === 0 && (
          <div className="empty-state">No providers enabled — open Settings.</div>
        )}
        {visibleProviders.map(p => (
          <ProviderRow key={p.id} provider={p} nowSec={nowSec} showRemaining={settings.showRemaining} />
        ))}
      </div>

    </div>
  );
}

function ProviderRow({ provider: p, nowSec, showRemaining }: {
  provider: ProviderUsage; nowSec: number; showRemaining: boolean;
}) {
  const meta = PROVIDER_META[p.id];

  const worst = worstWindow(p);
  const connected = p.auth_state === 'ok';
  const rgb = !connected ? NEUTRAL_RGB : (worst?.used_percent ?? 0) >= 90 ? DANGER_RGB : meta.rgb;
  const wash = {
    '--wash-a': `rgba(${rgb}, 0.16)`,
    '--wash-b': `rgba(${rgb}, 0.07)`,
    '--edge': `rgba(${rgb}, 0.28)`,
  } as CSSProperties;

  return (
    <div className={`provider-card${connected ? '' : ' dimmed'}`} style={wash}>
      <div className="provider-head">
        <span className="provider-icon" aria-hidden="true" style={{ background: meta.tint }}>{meta.icon}</span>
        <span className="provider-name">{p.display_name}</span>
        {connected ? (
          <>
            {p.plan_type && <span className="provider-plan">{p.plan_type}</span>}
            {worst && (
              <span className="provider-pct" style={{ color: pctTextColor(worst.used_percent) }}>
                {Math.round(displayPct(worst.used_percent, showRemaining))}%
              </span>
            )}
          </>
        ) : (
          <span className="provider-status">{AUTH_MESSAGES[p.auth_state] ?? p.auth_state}</span>
        )}
      </div>
      {!connected && p.auth_error && <div className="provider-detail">{p.auth_error}</div>}
      {connected && p.windows.map(w => {
        const secs = w.resets_at_unix - nowSec;
        const percent = Math.min(Math.max(displayPct(w.used_percent, showRemaining), 0), 100);
        return (
          <div className="provider-window" key={w.label}>
            <span className="window-label">{w.label}</span>
            <div className="progress-track" role="meter" aria-label={`${p.display_name} ${w.label}`}
              aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}
              aria-valuetext={`${Math.round(percent)}% ${showRemaining ? 'remaining' : 'used'}`}>
              {/* The bar tracks whatever is being shown, so in remaining mode it
                  drains as you spend. Its colour still reads the used figure. */}
              <div className="progress-fill" style={{
                transform: `scaleX(${percent / 100})`,
                background: barColor(w.used_percent),
              }} />
            </div>
            <span className="window-reset">{w.resets_at_unix > 0 && secs > 0 ? fmtCountdown(secs) : 'ready'}</span>
          </div>
        );
      })}
    </div>
  );
}

function IconGear() {
  return (
    <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
    </svg>
  );
}

function IconRefresh() {
  return (
    <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <polyline points="23 4 23 10 17 10" />
      <polyline points="1 20 1 14 7 14" />
      <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15" />
    </svg>
  );
}
