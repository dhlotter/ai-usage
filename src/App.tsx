import { useEffect, useState, useCallback, useRef } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { getVersion } from '@tauri-apps/api/app';
import { isPermissionGranted, requestPermission, sendNotification } from '@tauri-apps/plugin-notification';
import {
  AUTH_MESSAGES, DANGER_RGB, NEUTRAL_RGB, PROVIDER_META, ProviderUsage, ProvidersResponse, Settings,
  barColor, displayPct, fmtCountdown, loadSettings, pctTextColor, refreshAge, trayDisplay, useSettingsSync, worstWindow,
} from './shared';
import './App.css';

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
  const manualRefresh = useRef(false);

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

  const refresh = useCallback(async (force = false) => {
    if (!force && manualRefresh.current) return;
    const id = ++requestId.current;
    const enabled = Object.entries(settings.enabled).filter(([, v]) => v).map(([k]) => k);
    try {
      const cmd = force ? 'force_refresh_providers' : 'get_providers';
      const response = await invoke<ProvidersResponse>(cmd, { enabled });
      if (id !== requestId.current) return;
      setData(response);
      liveLandedRef.current = true;
    }
    catch (e) { console.error(e); }
  }, [settings.enabled]);

  // Manual click means "ignore any backoff and check right now" (e.g. right
  // after opening Antigravity while an earlier miss is still in its backoff
  // window). The periodic timer stays on the plain path so it never hammers
  // a provider that's genuinely down.
  const hardRefresh = async () => {
    if (manualRefresh.current) return;
    manualRefresh.current = true;
    setRefreshing(true);
    try { await refresh(true); }
    finally {
      manualRefresh.current = false;
      setRefreshing(false);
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
    const enabled = Object.entries(settings.enabled).filter(([, v]) => v).map(([k]) => k);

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
  }, [settings.enabled]);

  useEffect(() => {
    refresh();
    const iv = setInterval(refresh, settings.refreshSecs * 1000);
    return () => clearInterval(iv);
  }, [refresh, settings.refreshSecs]);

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

  // Brand hue normally, warning hue once a limit is nearly spent, so the wash
  // never competes with the colour that carries the actual signal. The wash and
  // the headline read the same number, which they did not before: the card went
  // red off the peak while the headline still showed the 5-hour figure.
  const worst = worstWindow(p);
  const peak = worst?.used_percent ?? 0;
  const rgb = p.auth_state !== 'ok' ? NEUTRAL_RGB
    : peak >= 90 ? DANGER_RGB
    : meta.rgb;

  const wash = {
    '--wash-a': `rgba(${rgb}, 0.16)`,
    '--wash-b': `rgba(${rgb}, 0.07)`,
    '--edge': `rgba(${rgb}, 0.28)`,
  } as React.CSSProperties;

  if (p.auth_state !== 'ok') {
    return (
      <div className="provider-card dimmed" style={wash}>
        <div className="provider-head">
          <span className="provider-icon" style={{ background: meta.tint }}>{meta.icon}</span>
          <span className="provider-name">{p.display_name}</span>
          <span className="provider-status">{AUTH_MESSAGES[p.auth_state] ?? p.auth_state}</span>
        </div>
        {p.auth_error && <div className="provider-detail">{p.auth_error}</div>}
      </div>
    );
  }

  return (
    <div className="provider-card" style={wash}>
      <div className="provider-head">
        <span className="provider-icon" style={{ background: meta.tint }}>{meta.icon}</span>
        <span className="provider-name">{p.display_name}</span>
        {p.plan_type && <span className="provider-plan">{p.plan_type}</span>}
        {worst && (
          <span className="provider-pct" style={{ color: pctTextColor(worst.used_percent) }}>
            {Math.round(displayPct(worst.used_percent, showRemaining))}%
          </span>
        )}
      </div>
      {p.windows.map(w => {
        const secs = w.resets_at_unix - nowSec;
        return (
          <div className="provider-window" key={w.label}>
            <span className="window-label">{w.label}</span>
            <div className="progress-track">
              {/* The bar tracks whatever is being shown, so in remaining mode it
                  drains as you spend. Its colour still reads the used figure. */}
              <div className="progress-fill" style={{
                transform: `scaleX(${Math.min(Math.max(displayPct(w.used_percent, showRemaining), 0), 100) / 100})`,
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
