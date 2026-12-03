import { useCallback, useEffect, useState, type CSSProperties } from 'react';
import { getVersion } from '@tauri-apps/api/app';
import { invoke } from '@tauri-apps/api/core';
import { isEnabled as isAutostartEnabled, enable as enableAutostart, disable as disableAutostart } from '@tauri-apps/plugin-autostart';
import { openUrl } from '@tauri-apps/plugin-opener';
import {
  ALERT_OPTIONS, ApiKeyRow, AUTH_MESSAGES, PROVIDERS, PROVIDER_SETUP, PROVIDER_META,
  ProvidersResponse, REFRESH_OPTIONS, Select, Settings as SettingsShape, Toggle, TRAY_MODES,
  loadSettings, saveSettings, useSettingsSync, worstWindow,
} from './shared';
// App.css owns the palette and the shared controls (toggle, select, key row);
// Settings.css only adds this window's layout.
import './App.css';
import './Settings.css';

type Section = 'general' | 'providers';

export default function SettingsWindow() {
  const [section, setSection] = useState<Section>('general');
  const [settings, setSettings] = useState<SettingsShape>(loadSettings);
  const [data, setData] = useState<ProvidersResponse | null>(null);

  useSettingsSync(setSettings);

  // Applied immediately: a persistent window has no natural "Done" moment.
  const update = useCallback((patch: Partial<SettingsShape>) => {
    setSettings(prev => {
      const next = { ...prev, ...patch };
      saveSettings(next);
      return next;
    });
  }, []);

  const antigravityEnabled = settings.enabled.antigravity;
  const refresh = useCallback(async () => {
    const enabled = PROVIDERS.filter(p => p.id !== 'antigravity' || antigravityEnabled).map(p => p.id);
    try { setData(await invoke<ProvidersResponse>('get_providers', { enabled })); }
    catch (e) { console.error(e); }
  }, [antigravityEnabled]);

  // Kept live while open: fetched only on mount, a transient error caught at
  // that moment would sit here looking permanent.
  useEffect(() => {
    refresh();
    const iv = setInterval(refresh, settings.refreshSecs * 1000);
    return () => clearInterval(iv);
  }, [refresh, settings.refreshSecs]);

  return (
    <div className="settings-window">
      <nav className="settings-nav">
        <button className={`nav-item ${section === 'general' ? 'active' : ''}`} aria-pressed={section === 'general'} onClick={() => setSection('general')}>
          <IconSliders /> General
        </button>
        <button className={`nav-item ${section === 'providers' ? 'active' : ''}`} aria-pressed={section === 'providers'} onClick={() => setSection('providers')}>
          <IconStack /> Providers
        </button>
      </nav>

      <main className="settings-pane">
        {section === 'general'
          ? <General settings={settings} update={update} data={data} />
          : <Providers settings={settings} update={update} data={data} refresh={refresh} />}
      </main>
    </div>
  );
}

function General({ settings, update, data }: {
  settings: SettingsShape;
  update: (p: Partial<SettingsShape>) => void;
  data: ProvidersResponse | null;
}) {
  const [autostart, setAutostart] = useState(false);

  useEffect(() => { isAutostartEnabled().then(setAutostart).catch(() => {}); }, []);

  const toggleAutostart = async (v: boolean) => {
    try {
      if (v) await enableAutostart(); else await disableAutostart();
      setAutostart(v);
    } catch (e) { console.error(e); }
  };

  const enabledProviders = PROVIDERS.filter(p => settings.enabled[p.id]);
  const providerId = enabledProviders.some(p => p.id === settings.trayProvider) ? settings.trayProvider : null;
  const provider = data?.providers.find(p => p.id === providerId && p.auth_state === 'ok');
  const separator = settings.trayMetric.indexOf(':');
  const mode = settings.trayMetric.slice(0, separator);
  const chosenWindow = settings.trayMetric.slice(separator + 1);
  const windows = [...new Set(provider?.windows.map(w => w.label) ?? [])];
  const missingWindow = chosenWindow && !windows.includes(chosenWindow);
  const selectedWindow = chosenWindow ? provider?.windows.find(w => w.label === chosenWindow) : provider && worstWindow(provider);
  const resetUnavailable = mode === 'reset' && selectedWindow?.resets_at_unix === 0;

  return (
    <div className="general-settings">
      <h2 className="pane-title">General</h2>

      <section className="preference-section" aria-labelledby="menu-bar-heading">
        <h3 id="menu-bar-heading">Menu bar</h3>
        <div className="row">
          <span className="row-label">Provider</span>
          <Select label="Menu bar provider" value={providerId ?? ''}
            onChange={v => update(v && providerId ? { trayProvider: v, trayMetric: `${mode}:` } : { trayProvider: v || null })}>
            <option value="">Icon only</option>
            {enabledProviders.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
          </Select>
        </div>
        <div className="row">
          <div className="row-text">
            <span className="row-label">Show</span>
            {missingWindow && providerId && <span className="row-hint">Selected quota is unavailable.</span>}
            {resetUnavailable && <span className="row-hint">No reset time reported.</span>}
          </div>
          <Select label="Menu bar metric" value={providerId ? settings.trayMetric : ''}
            disabled={!providerId} onChange={trayMetric => update({ trayMetric })}>
            {!providerId ? <option value="">No value</option> : TRAY_MODES.map(m => (
              <optgroup key={m.id} label={m.label}>
                <option value={`${m.id}:`}>Closest model limit / {m.suffix}</option>
                {windows.map(w => <option key={w} value={`${m.id}:${w}`}>{w} / {m.suffix}</option>)}
                {missingWindow && mode === m.id && <option value={settings.trayMetric}>{chosenWindow} / {m.suffix}</option>}
              </optgroup>
            ))}
          </Select>
        </div>
      </section>

      <section className="preference-section" aria-labelledby="usage-display-heading">
        <h3 id="usage-display-heading">Usage display</h3>
        <div className="row">
          <span className="row-label">Popover shows</span>
          <Select
            label="Popover shows"
            value={settings.showRemaining ? 'remaining' : 'used'}
            onChange={v => update({ showRemaining: v === 'remaining' })}
          >
            <option value="used">Used</option>
            <option value="remaining">Remaining</option>
          </Select>
        </div>
        <div className="row">
          <span className="row-label">Low quota alert</span>
          <Toggle label="Low quota alert" value={settings.notificationsEnabled} onChange={v => update({ notificationsEnabled: v })} />
        </div>
        <div className="row">
          <span className="row-label">Alert at</span>
          <Select
            label="Alert at"
            value={String(settings.alertPct)}
            onChange={v => update({ alertPct: parseInt(v) })}
            disabled={!settings.notificationsEnabled}
          >
            {ALERT_OPTIONS.map(p => (
              <option key={p} value={p}>
                {settings.showRemaining ? `${100 - p}% left` : `${p}% used`}
              </option>
            ))}
          </Select>
        </div>
        <div className="row">
          <span className="row-label">Refresh every</span>
          <Select label="Refresh every" value={String(settings.refreshSecs)} onChange={v => update({ refreshSecs: parseInt(v) })}>
            {REFRESH_OPTIONS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
          </Select>
        </div>
      </section>

      <section className="preference-section" aria-labelledby="app-heading">
        <h3 id="app-heading">App</h3>
        <div className="row">
          <span className="row-label">Start at login</span>
          <Toggle label="Start at login" value={autostart} onChange={toggleAutostart} />
        </div>
        <Updates />
      </section>
      <div className="preferences-footer">
        <button className="quit-btn" onClick={() => invoke('quit_app').catch(() => {})}>Quit AI Usage</button>
      </div>
    </div>
  );
}

type AvailableUpdate = { version: string; release_url: string };

function Updates() {
  const [version, setVersion] = useState<string | null>(null);
  const [status, setStatus] = useState('');
  const [checking, setChecking] = useState(false);
  const [available, setAvailable] = useState<AvailableUpdate | null>(null);

  useEffect(() => { getVersion().then(setVersion).catch(() => {}); }, []);

  const check = async () => {
    setChecking(true);
    setAvailable(null);
    setStatus('Checking GitHub…');
    try {
      const update = await invoke<AvailableUpdate | null>('check_for_updates');
      setAvailable(update);
      setStatus(update ? `AI Usage ${update.version} is available.` : 'You’re up to date.');
    } catch {
      setStatus('Could not check for updates. Try again in a moment.');
    } finally {
      setChecking(false);
    }
  };

  return (
    <>
      <div className="row">
        <div className="row-text">
          <span className="row-label">{version ? `Installed version ${version}` : 'Installed version unavailable'}</span>
          <span className="row-hint" role="status">{status}</span>
        </div>
        <button type="button" className="cmd-copy" disabled={checking} onClick={check}>Check for Updates</button>
      </div>
      {available && (
        <div className="update-details">
          <ExternalLink label="Release notes and download" url={available.release_url} />
          <p className="row-hint">Quit AI Usage before updating. If you installed outside Applications, reuse your --app-dir option. If npm is still on an older version, use the release download.</p>
          <CommandChip hint="" command="npx --prefer-online @dhlotter/ai-usage@latest install" />
        </div>
      )}
    </>
  );
}

function Providers({ settings, update, data, refresh }: {
  settings: SettingsShape;
  update: (p: Partial<SettingsShape>) => void;
  data: ProvidersResponse | null;
  refresh: () => void;
}) {
  const [openProvider, setOpenProvider] = useState<string | null>(null);
  const byId = new Map((data?.providers ?? []).map(p => [p.id as string, p]));

  return (
    <section className="providers-settings" aria-labelledby="providers-heading">
      <h2 className="pane-title" id="providers-heading">Providers</h2>

      {PROVIDERS.map(({ id, name }) => {
        const p = byId.get(id);
        const on = settings.enabled[id] ?? false;
        const connected = p?.auth_state === 'ok';
        const setup = PROVIDER_SETUP[id];
        const expanded = on && openProvider === id;
        const panelId = `provider-setup-${id}`;

        return (
          <div className="provider-group" key={id}>
            <div className="row">
              <span className="row-icon" aria-hidden="true" style={{ '--provider-tint': PROVIDER_META[id].tint } as CSSProperties}>{PROVIDER_META[id].icon}</span>
              <div className="row-text">
                <span className="row-label">{name}</span>
                <span className={`row-state ${on && connected ? 'ok' : ''}`}>
                  {!on ? (id === 'antigravity' ? 'Off' : 'Hidden') : !p ? 'Checking…' : connected
                    ? `Connected${p.plan_type ? ` · ${p.plan_type}` : ''}`
                    : (AUTH_MESSAGES[p.auth_state] ?? p.auth_state)}
                </span>
              </div>
              <button type="button" className="provider-disclosure" aria-label={`${name} setup`}
                aria-expanded={expanded} aria-controls={panelId} disabled={!on}
                onClick={() => setOpenProvider(expanded ? null : id)}>
                Setup
                <svg width="10" height="10" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
                  <path d={expanded ? 'M2 8l4-4 4 4' : 'M2 4l4 4 4-4'} />
                </svg>
              </button>
              <Toggle
                label={name}
                value={on}
                onChange={v => {
                  if (!v && openProvider === id) setOpenProvider(null);
                  update({ enabled: { ...settings.enabled, [id]: v } });
                }}
              />
            </div>

            <div className="provider-setup" id={panelId} hidden={!expanded}>
              {expanded && <>
                <p className="provider-help">{setup.how}</p>

                {/* The sign-in command only matters while it is not connected. */}
                {setup.command && !connected && <CommandChip command={setup.command} />}

                {p?.accepts_key && <ApiKeyRow provider={id} onSaved={refresh} />}

                <div className="link-row">
                  {setup.links.map(l => <ExternalLink key={l.url} {...l} />)}
                </div>
              </>}
            </div>
          </div>
        );
      })}
    </section>
  );
}

function IconSliders() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
      <path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6" />
    </svg>
  );
}

function IconStack() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 2 2 7l10 5 10-5-10-5Z" /><path d="m2 17 10 5 10-5" /><path d="m2 12 10 5 10-5" />
    </svg>
  );
}

/** Opens in the real browser, not inside the app's webview. */
function ExternalLink({ label, url }: { label: string; url: string }) {
  return (
    <button className="ext-link" onClick={() => openUrl(url).catch(() => {})} title={url}>
      {label}
      <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M7 17 17 7M9 7h8v8" />
      </svg>
    </button>
  );
}

function CommandChip({ command, hint = 'Run once to sign in' }: { command: string; hint?: string }) {
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(command);
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    } catch { /* clipboard unavailable, the command is still readable */ }
  };

  return (
    <div className="cmd-chip">
      {hint && <span className="cmd-hint">{hint}</span>}
      <code className="cmd">{command}</code>
      <button className="cmd-copy" onClick={copy}>{copied ? 'Copied' : 'Copy'}</button>
    </div>
  );
}
