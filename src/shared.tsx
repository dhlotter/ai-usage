import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { emit, listen } from '@tauri-apps/api/event';

// ── Types ────────────────────────────────────────────────────────────

export interface UsageWindow {
  kind: 'model' | 'tool';
  label: string;
  used_percent: number;
  /** 0 when the provider reports no reset time, which reads as "ready". */
  resets_at_unix: number;
}

export interface ProviderUsage {
  id: 'claude' | 'codex' | 'glm' | 'antigravity';
  display_name: string;
  short_label: string;
  windows: UsageWindow[];
  plan_type: string | null;
  auth_state: 'ok' | 'no_credentials' | 'auth_failed' | 'network_error' | 'not_running' | 'not_implemented' | 'rate_limited';
  auth_error: string | null;
  accepts_key: boolean;
  updated_at_unix?: number | null;
}

export interface ProvidersResponse {
  providers: ProviderUsage[];
  updated_at_unix: number | null;
}

export const TRAY_MODES = [
  { id: 'remaining', label: 'Percentage remaining', suffix: 'remaining' },
  { id: 'used', label: 'Percentage used', suffix: 'used' },
  { id: 'reset', label: 'Reset countdown', suffix: 'reset' },
] as const;

export interface Settings {
  enabled: Record<string, boolean>;
  notificationsEnabled: boolean;
  alertPct: number;
  refreshSecs: number;
  /** Which provider to show in the menu bar, or null for icon only. */
  trayProvider: string | null;
  /** Remembers which provider owns the selected quota while the title is hidden. */
  trayMetricProvider?: string;
  /** Mode followed by a colon and an optional exact quota window label. */
  trayMetric: string;
  /** Show what is left rather than what has been spent. */
  showRemaining: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  enabled: { claude: true, codex: true, glm: true, antigravity: true },
  notificationsEnabled: true,
  alertPct: 80,
  refreshSecs: 60,
  trayProvider: null,
  trayMetric: 'reset:',
  showRemaining: false,
};

export const ALERT_OPTIONS = [50, 75, 80, 90, 95];

export function selectTrayProvider(settings: Settings, next: string | null): Partial<Settings> {
  const previous = settings.trayProvider ?? settings.trayMetricProvider;
  if (!next) return { trayProvider: null, trayMetricProvider: previous };
  const mode = settings.trayMetric.split(':', 1)[0];
  return {
    trayProvider: next,
    trayMetricProvider: next,
    trayMetric: next === previous ? settings.trayMetric : `${mode}:`,
  };
}

export const REFRESH_OPTIONS = [
  { value: 30, label: '30 seconds' },
  { value: 60, label: '1 minute' },
  { value: 120, label: '2 minutes' },
  { value: 300, label: '5 minutes' },
];

export const PROVIDERS: { id: string; name: string }[] = [
  { id: 'claude', name: 'Claude Code' },
  { id: 'codex', name: 'Codex' },
  { id: 'glm', name: 'GLM' },
  { id: 'antigravity', name: 'Antigravity' },
];

/** `rgb` is the same colour as `tint`, as channels, for tinting a card wash. */
export const PROVIDER_META: Record<string, { icon: string; tint: string; rgb: string }> = {
  claude: { icon: 'C', tint: '#d97706', rgb: '217, 119, 6' },
  codex:  { icon: '○', tint: '#10a37f', rgb: '16, 163, 127' },
  glm:    { icon: 'G', tint: '#4361ee', rgb: '67, 97, 238' },
  antigravity: { icon: 'A', tint: '#8b5cf6', rgb: '139, 92, 246' },
};

/** Wash hues for states that should not carry a brand colour. */
export const DANGER_RGB = '255, 69, 58';
export const NEUTRAL_RGB = '255, 255, 255';

export interface ProviderSetup {
  /** Where the reading comes from, in one line. */
  how: string;
  /** Run this once to sign in, shown with a copy button when disconnected. */
  command?: string;
  /** Everything needed to finish setup, so nothing has to be guessed at. */
  links: { label: string; url: string }[];
}

/** All URLs checked to resolve; keep it that way when editing. */
export const PROVIDER_SETUP: Record<string, ProviderSetup> = {
  claude: {
    how: 'Reads the credential Claude Code stores in your keychain when you sign in.',
    command: 'claude auth login',
    links: [{ label: 'Install Claude Code', url: 'https://docs.claude.com/en/docs/claude-code/overview' }],
  },
  codex: {
    how: 'Reads ~/.codex/auth.json, written when you sign in to the Codex CLI.',
    command: 'codex',
    links: [{ label: 'Install Codex CLI', url: 'https://developers.openai.com/codex/cli/' }],
  },
  antigravity: {
    how: 'Reads quota from a running Antigravity app or editor hub. If neither can report quota, AI Usage uses the signed-in agy CLI. The desktop app can stay closed.',
    command: 'agy',
    links: [{ label: 'Install Antigravity CLI', url: 'https://antigravity.google/product/antigravity-cli' }],
  },
  glm: {
    how: 'Needs a Z.ai API key. The key from your coding plan reports its own quota.',
    links: [
      { label: 'Get an API key', url: 'https://z.ai/manage-apikey/apikey-list' },
      { label: 'Coding plan docs', url: 'https://docs.z.ai/devpack/overview' },
    ],
  },
};

// ── Settings storage ─────────────────────────────────────────────────

const STORAGE_KEY = 'ai-usage-settings';
const CHANGED_EVENT = 'settings-changed';

export function loadSettings(): Settings {
  try {
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
    return { ...DEFAULT_SETTINGS, ...stored, enabled: { ...DEFAULT_SETTINGS.enabled, ...(stored.enabled || {}) } };
  } catch { return DEFAULT_SETTINGS; }
}

/** Persist and tell the other window, which holds its own copy in React state. */
export function saveSettings(s: Settings) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(s));
  emit(CHANGED_EVENT).catch(() => {});
}

/** Re-read settings whenever the other window saves. */
export function useSettingsSync(onChange: (s: Settings) => void) {
  useEffect(() => {
    const un = listen(CHANGED_EVENT, () => onChange(loadSettings()));
    return () => { un.then(f => f()).catch(() => {}); };
  }, [onChange]);
}

// ── Formatting ───────────────────────────────────────────────────────

export function fmtCountdown(secsRemaining: number): string {
  if (secsRemaining <= 0) return 'Ready';
  const h = Math.floor(secsRemaining / 3600);
  const m = Math.floor((secsRemaining % 3600) / 60);
  if (h >= 24) return `${Math.floor(h / 24)}d ${h % 24}h`;
  if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m`;
  return `${m}m`;
}

export function trayDisplay(provider: ProviderUsage | undefined, metric: string, now: number) {
  if (!provider || provider.auth_state !== 'ok') return null;
  const separator = metric.indexOf(':');
  const mode = metric.slice(0, separator);
  const label = metric.slice(separator + 1);
  const window = label ? provider.windows.find(w => w.label === label) : worstWindow(provider);
  if (!window) return null;
  if (mode === 'reset') {
    const value = window.resets_at_unix > 0 ? fmtCountdown(window.resets_at_unix - now) : null;
    return value ? { text: value, detail: `${window.label}: ${value === 'Ready' ? 'ready' : `resets in ${value}`}` } : null;
  }
  if (mode !== 'remaining' && mode !== 'used') return null;
  const text = `${Math.round(displayPct(window.used_percent, mode === 'remaining'))}%`;
  return { text, detail: `${window.label}: ${text} ${mode}` };
}

const relativeTime = new Intl.RelativeTimeFormat('en', { style: 'short' });

export function refreshAge(updated: number, now: number) {
  const minutes = Math.max(0, Math.floor((now - updated) / 60));
  if (minutes === 0) return 'Just now';
  if (minutes < 60) return relativeTime.format(-minutes, 'minute');
  if (minutes < 1440) return relativeTime.format(-Math.floor(minutes / 60), 'hour');
  return relativeTime.format(-Math.floor(minutes / 1440), 'day');
}

/// The model window closest to its limit. Tool calls have a separate row and
/// do not drive the headline, tray tooltip, countdown or usage alerts.
///
/// Showing the 5-hour figure alone used to hide the window that matters: a
/// weekly limit at 100% with three days left on the clock rendered as "0%"
/// beside a full red bar, and never raised an alert. A 5-hour window resets
/// while you make coffee; a weekly one ends your week.
export function worstWindow(p: ProviderUsage): UsageWindow | null {
  return (p.windows ?? []).reduce<UsageWindow | null>(
    (worst, w) => (w.kind === 'model' && (worst === null || w.used_percent > worst.used_percent) ? w : worst),
    null,
  );
}

/** Percentages are always stored as used; this is the only place that flips. */
export function displayPct(usedPercent: number, showRemaining: boolean): number {
  return showRemaining ? 100 - usedPercent : usedPercent;
}

/**
 * Colour always comes from the used figure, never the displayed one. Reading it
 * off "8% remaining" would paint a nearly spent limit green.
 */
export function barColor(pct: number): string {
  if (pct >= 90) return 'var(--red)';
  if (pct >= 75) return 'var(--yellow)';
  return 'var(--green)';
}

/** Neutral under 50%, then yellow → orange → red as it approaches 100%. */
export function pctTextColor(pct: number): string {
  if (pct < 50) return 'var(--text)';
  const t = Math.min(1, (pct - 50) / 50);
  const hue = 50 - 50 * t; // 50° (yellow) → 0° (red)
  return `hsl(${hue}, 90%, 74%)`;
}

export const AUTH_MESSAGES: Record<string, string> = {
  no_credentials: 'Not signed in',
  auth_failed: 'Token expired',
  network_error: 'Connection error',
  not_running: 'Not running',
  not_implemented: 'Coming soon',
  rate_limited: 'Rate limited',
};

// ── Controls ─────────────────────────────────────────────────────────

export function Toggle({ value, onChange, disabled, label }: { value: boolean; onChange: (v: boolean) => void; disabled?: boolean; label: string }) {
  return (
    <button
      className={`toggle ${value ? 'on' : ''} ${disabled ? 'disabled' : ''}`}
      onClick={() => onChange(!value)}
      disabled={disabled}
      aria-label={label}
      aria-pressed={value}
    >
      <span className="toggle-knob" />
    </button>
  );
}

export function Select({ value, onChange, children, disabled, label }: { value: string; onChange: (v: string) => void; children: React.ReactNode; disabled?: boolean; label: string }) {
  return (
    <select
      className={`native-select ${disabled ? 'disabled' : ''}`}
      value={value}
      aria-label={label}
      disabled={disabled}
      onChange={e => onChange(e.target.value)}
    >
      {children}
    </select>
  );
}

/**
 * Write-only: a stored key is never read back into the frontend, the backend
 * only reports whether one exists.
 */
export function ApiKeyRow({ provider, onSaved }: { provider: string; onSaved: () => void }) {
  const [stored, setStored] = useState<boolean | null>(null);
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Set once a save or remove has decided the state, so a late answer from the
  // first check cannot overwrite it.
  const decided = useRef(false);

  useEffect(() => {
    let live = true;
    decided.current = false;
    invoke<boolean>('has_provider_key', { provider })
      .then(v => { if (live && !decided.current) setStored(v); })
      .catch(() => { if (live && !decided.current) setStored(false); });
    // A Keychain lookup that is blocked must not hide the editor. Show it after a
    // moment, and the answer replaces it if it arrives.
    const t = setTimeout(() => { if (live) setStored(prev => prev ?? false); }, 3000);
    return () => { live = false; clearTimeout(t); };
  }, [provider]);

  const save = async () => {
    setBusy(true); setError(null);
    try {
      await invoke('set_provider_key', { provider, key: value });
      decided.current = true; setValue(''); setStored(true); onSaved();
    } catch (e) { setError(String(e)); }
    setBusy(false);
  };

  const remove = async () => {
    setBusy(true); setError(null);
    try {
      await invoke('clear_provider_key', { provider });
      decided.current = true; setStored(false); onSaved();
    } catch (e) { setError(String(e)); }
    setBusy(false);
  };

  if (stored === null) return null;

  return (
    <div className="key-row">
      {stored ? (
        <>
          <span className="key-status">API key saved</span>
          <button className="key-btn" onClick={remove} disabled={busy}>Remove</button>
        </>
      ) : (
        <>
          <input
            className="key-input"
            type="password"
            aria-label="API key"
            placeholder="Paste API key"
            value={value}
            spellCheck={false}
            onChange={e => setValue(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter' && value.trim() && !busy) save(); }}
          />
          <button className="key-btn" onClick={save} disabled={busy || !value.trim()}>Save</button>
        </>
      )}
      {error && <div className="key-error">{error}</div>}
    </div>
  );
}
