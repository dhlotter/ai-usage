use chrono::{DateTime, Local};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::io::{self, Read, Write};
use std::os::fd::OwnedFd;
use std::os::unix::{fs::{symlink, PermissionsExt}, net::UnixStream, process::CommandExt};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

const USER_AGENT: &str = "ai-usage-monitor/0.1";
/// Bounds the request rate for every caller at once. Two windows polling
/// independently is what makes this the right place for the limit rather than
/// each poller's interval, and a 5-hour window does not move fast enough to
/// justify anything tighter.
const MIN_FETCH_INTERVAL_SECS: i64 = 60;
const ERROR_BACKOFF_SECS: i64 = 60;
const RATE_LIMITED_BACKOFF_SECS: i64 = 120;
/// However long a server asks us to wait, stop hiding the numbers after this.
const MAX_BACKOFF_SECS: i64 = 600;
/// A missing local source can resolve as soon as the user opens Antigravity.
const AG_NOT_RUNNING_BACKOFF_SECS: i64 = 10;
/// Every provider, in display order. The cached-paint path walks this, so a new
/// provider missing from it would simply never appear on a cold start.
const PROVIDER_IDS: [&str; 4] = ["claude", "codex", "glm", "antigravity"];

#[derive(Clone)]
struct Cached {
    result: ProviderUsage,
    valid_until_unix: i64,
    /// True when this entry stands in for a failed fetch, even if it shows the last good reading.
    failed: bool,
    /// When the fetch that produced this entry finished.
    at: i64,
}

fn cache() -> &'static Mutex<HashMap<String, Cached>> {
    static C: OnceLock<Mutex<HashMap<String, Cached>>> = OnceLock::new();
    C.get_or_init(|| Mutex::new(HashMap::new()))
}

fn cached(id: &str) -> Option<ProviderUsage> {
    let now = Local::now().timestamp();
    let map = cache().lock().ok()?;
    let entry = map.get(id)?;
    if entry.valid_until_unix > now { Some(entry.result.clone()) } else { None }
}

/// The newest result for a provider, failures included, even after its TTL ran
/// out. The TTL only decides when to fetch again, never which result is shown.
fn latest(id: &str) -> Option<ProviderUsage> {
    cache().lock().ok()?.get(id).map(|e| e.result.clone())
}

/// When the cached entry stops answering, whether it stands in for a failure,
/// and when its fetch finished. One lookup, so the three always agree.
fn cache_state(id: &str) -> (i64, bool, i64) {
    cache().lock().ok().and_then(|m| m.get(id).map(|e| (e.valid_until_unix, e.failed, e.at))).unwrap_or((0, false, 0))
}

/// Bumped by `invalidate`, so a fetch that started before it can tell its result is stale.
fn gens() -> &'static Mutex<HashMap<String, u64>> {
    static G: OnceLock<Mutex<HashMap<String, u64>>> = OnceLock::new();
    G.get_or_init(|| Mutex::new(HashMap::new()))
}

fn gen_of(id: &str) -> u64 {
    gens().lock().ok().and_then(|m| m.get(id).copied()).unwrap_or(0)
}

thread_local! {
    /// The provider and generation the fetch on this thread started under.
    static STARTED: std::cell::RefCell<Option<(String, u64)>> = const { std::cell::RefCell::new(None) };
}

/// True when the provider was invalidated after this thread's fetch began, for
/// example a key removed while its request was still in flight. Such a result
/// must not be written back, or it would restore what the user just cleared.
fn stale(id: &str) -> bool {
    STARTED.with(|s| s.borrow().as_ref().is_some_and(|(i, g)| i == id && *g != gen_of(id)))
}

/// Marks the start of a fetch on this thread under the provider's current generation.
fn begin(id: &str) {
    STARTED.with(|s| *s.borrow_mut() = Some((id.to_string(), gen_of(id))));
}

// Lock order is always gens, then the cache or last_good, so the stale check and
// the write happen under one lock and `invalidate` cannot slip between them.
fn put_cache(id: &str, result: ProviderUsage, ttl_secs: i64, failed: bool) {
    let Ok(g) = gens().lock() else { return };
    if STARTED.with(|s| s.borrow().as_ref().is_some_and(|(i, n)| i == id && *n != g.get(id).copied().unwrap_or(0))) { return; }
    let now = Local::now().timestamp();
    if let Ok(mut map) = cache().lock() {
        map.insert(id.to_string(), Cached { result, valid_until_unix: now + ttl_secs, failed, at: now });
    }
}

/// Drop a cached result so the next fetch retries immediately. Without this a
/// failed auth sits behind ERROR_BACKOFF_SECS, and saving a key looks like it
/// did nothing for a minute.
fn invalidate(id: &str) {
    let Ok(mut g) = gens().lock() else { return };
    *g.entry(id.to_string()).or_insert(0) += 1;
    if let Ok(mut map) = cache().lock() { map.remove(id); }
    if let Ok(mut map) = last_good().lock() { map.remove(id); }
    if let Ok(mut map) = auth_fails().lock() { map.remove(id); }
}

/// The most recent successful reading, kept separately from the TTL cache.
fn last_good() -> &'static Mutex<HashMap<String, ProviderUsage>> {
    static G: OnceLock<Mutex<HashMap<String, ProviderUsage>>> = OnceLock::new();
    G.get_or_init(|| Mutex::new(HashMap::new()))
}

fn put_good(id: &str, result: ProviderUsage) {
    let Ok(g) = gens().lock() else { return };
    if STARTED.with(|s| s.borrow().as_ref().is_some_and(|(i, n)| i == id && *n != g.get(id).copied().unwrap_or(0))) { return; }
    if let Ok(mut map) = last_good().lock() {
        map.insert(id.to_string(), result);
    }
    if let Ok(mut map) = auth_fails().lock() { map.remove(id); }
}

fn publish_quota(id: &str, mut result: ProviderUsage) -> ProviderUsage {
    if !result.windows.is_empty() {
        result.updated_at_unix = Some(Local::now().timestamp());
    }
    put_good(id, result.clone());
    put_cache(id, result.clone(), MIN_FETCH_INTERVAL_SECS, false);
    result
}

/// Consecutive credential failures per provider since the last good reading.
fn auth_fails() -> &'static Mutex<HashMap<String, u32>> {
    static F: OnceLock<Mutex<HashMap<String, u32>>> = OnceLock::new();
    F.get_or_init(|| Mutex::new(HashMap::new()))
}

/// A token mid refresh or a keychain item being rewritten fails for a moment
/// and then works. Only a failure that repeats this many fetches in a row is
/// worth telling the user to sign in.
const AUTH_GRACE_FAILS: u32 = 3;

/// A rate limit or a dropped connection says nothing about the numbers we
/// already have, so keep showing the last good reading instead of replacing it
/// with an error. Missing or rejected credentials blank the card only once
/// they repeat AUTH_GRACE_FAILS fetches in a row, so a refresh in flight does
/// not flash "sign in". A confirmed sign out skips that grace, see `signed_out`.
fn degrade(id: &str, failure: ProviderUsage, backoff_secs: i64) -> ProviderUsage {
    let backoff = backoff_secs.clamp(1, MAX_BACKOFF_SECS);
    let mut transient = matches!(failure.auth_state.as_str(), "rate_limited" | "network_error");
    if matches!(failure.auth_state.as_str(), "no_credentials" | "auth_failed") {
        let streak = auth_fails().lock().map(|mut m| { let n = m.entry(id.to_string()).or_insert(0); *n += 1; *n }).unwrap_or(u32::MAX);
        transient = streak < AUTH_GRACE_FAILS;
    }

    if transient {
        // Clone out and drop the lock first, put_cache takes `gens` and that must come before last_good.
        let good = last_good().lock().ok().and_then(|m| m.get(id).cloned());
        if let Some(good) = good {
            put_cache(id, good.clone(), backoff, true);
            return good;
        }
    }
    put_cache(id, failure.clone(), backoff, true);
    failure
}

#[derive(Serialize, Deserialize, Debug, Default, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum QuotaKind {
    #[default]
    Model,
    Tool,
}

/// One limit window. Tool limits are shown separately from model usage.
#[derive(Serialize, Deserialize, Debug, Default, Clone)]
pub struct UsageWindow {
    pub kind: QuotaKind,
    pub label: String,
    pub used_percent: f64,
    /// 0 when the provider reports no reset time, which reads as "ready".
    pub resets_at_unix: i64,
}

impl UsageWindow {
    fn new(label: &str, used_percent: f64, resets_at_unix: i64) -> Self {
        Self { kind: QuotaKind::Model, label: label.into(), used_percent, resets_at_unix }
    }
}

#[derive(Serialize, Deserialize, Debug, Default, Clone)]
pub struct ProviderUsage {
    pub updated_at_unix: Option<i64>,
    pub id: String,
    pub display_name: String,
    pub short_label: String,
    pub windows: Vec<UsageWindow>,
    pub plan_type: Option<String>,
    /// "ok" | "no_credentials" | "auth_failed" | "network_error" | "not_running" | "not_implemented"
    pub auth_state: String,
    pub auth_error: Option<String>,
    /// Whether this provider can be authenticated with a user-supplied API key.
    /// False where the vendor exposes plan usage only to its own CLI's credential.
    pub accepts_key: bool,
}

// ── Claude ──────────────────────────────────────────────────────────

const CLAUDE_USAGE: &str = "https://api.anthropic.com/api/oauth/usage";
const CLAUDE_BETA: &str = "oauth-2025-04-20";

/// How long a Keychain lookup may take before it is abandoned. A lookup that
/// raises a prompt nobody answers would otherwise hold its thread, and every
/// caller queued behind it, for good.
const KEYCHAIN_TIMEOUT_SECS: u64 = 10;

fn read_keychain(service: &str) -> Result<String, String> {
    let mut child = Command::new("security")
        .args(["find-generic-password", "-s", service, "-w"])
        .stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("security cmd: {e}"))?;
    // Drained on its own thread, so a large credential cannot fill the pipe and stall the exit.
    let mut stdout = child.stdout.take().ok_or("security: no stdout")?;
    let reader = std::thread::spawn(move || { let mut out = String::new(); let _ = std::io::Read::read_to_string(&mut stdout, &mut out); out });
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(KEYCHAIN_TIMEOUT_SECS);
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if std::time::Instant::now() < deadline => std::thread::sleep(std::time::Duration::from_millis(50)),
            _ => { let _ = child.kill(); let _ = child.wait(); return Err("keychain timeout".into()); }
        }
    };
    if !status.success() {
        return Err("no_credentials".into());
    }
    Ok(reader.join().unwrap_or_default().trim().to_string())
}

fn iso_to_unix(s: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(s).ok().map(|d| d.timestamp())
}

/// Claude Code only refreshes its keychain token when it runs, so a day spent
/// in the desktop app leaves this one expired. Starting the CLI headless is
/// enough to make it refresh and write the keychain itself; the one-word haiku
/// turn just gives it a valid invocation. We never touch the refresh token.
fn refresh_claude_token() {
    static LAST_TRY: Mutex<i64> = Mutex::new(0);
    {
        let mut last = LAST_TRY.lock().unwrap();
        let now = Local::now().timestamp();
        if now - *last < 600 { return; }
        *last = now;
    }
    let Some(home) = dirs::home_dir() else { return };
    let Some(bin) = [home.join(".local/bin/claude"), "/opt/homebrew/bin/claude".into(), "/usr/local/bin/claude".into()]
        .into_iter().find(|p| p.exists()) else { return };

    let Ok(mut child) = Command::new(bin)
        .args(["-p", "--model", "haiku", "--setting-sources", "", "--strict-mcp-config", "--no-session-persistence", "ok"])
        .current_dir(std::env::temp_dir())
        .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null())
        .spawn() else { return };
    for _ in 0..60 {
        if let Ok(Some(_)) = child.try_wait() { return; }
        std::thread::sleep(std::time::Duration::from_secs(1));
    }
    let _ = child.kill();
}

fn claude_keychain() -> Option<Value> {
    serde_json::from_str(&read_keychain("Claude Code-credentials").ok()?).ok()
}

/// A token from Claude Code's keychain item. Signing out leaves the item in
/// place with empty strings, and sending an empty token comes back as a 429,
/// which reads as a rate limit that never ends.
fn claude_token<'a>(kc: &'a Value, field: &str) -> Option<&'a str> {
    kc["claudeAiOauth"][field].as_str().filter(|t| !t.is_empty())
}

/// A confirmed sign out, not a hiccup: the last reading may belong to another
/// account, so forget it and skip the grace `degrade` gives doubtful failures.
/// A new generation retires that reading in requests that already hold it. It is
/// all one step under the `gens` lock, so they always find this result instead.
fn signed_out(id: &str, failure: ProviderUsage) -> ProviderUsage {
    let Ok(mut g) = gens().lock() else { return failure };
    let generation = g.entry(id.to_string()).or_insert(0);
    if STARTED.with(|s| s.borrow().as_ref().is_some_and(|(i, n)| i == id && n != generation)) { return failure; }
    if last_good().lock().is_ok_and(|mut map| map.remove(id).is_some()) {
        *generation += 1;
        // Moves this fetch along, so its own result still counts.
        STARTED.with(|s| *s.borrow_mut() = Some((id.to_string(), *generation)));
    }
    if let Ok(mut map) = auth_fails().lock() { map.remove(id); }
    let now = Local::now().timestamp();
    if let Ok(mut map) = cache().lock() {
        map.insert(id.to_string(), Cached { result: failure.clone(), valid_until_unix: now + ERROR_BACKOFF_SECS, failed: true, at: now });
    }
    failure
}

fn claude_signed_out(kc: &Value) -> bool {
    claude_token(kc, "accessToken").is_none() && claude_token(kc, "refreshToken").is_none()
}

fn claude_signed_out_card(mut u: ProviderUsage) -> ProviderUsage {
    u.auth_state = "no_credentials".into();
    u.auth_error = Some("Claude Code is signed out. Run `claude auth login` in Terminal.".into());
    signed_out("claude", u)
}

/// The keychain item, read again after a refresh when its token has expired, so
/// a sign out while the refresh ran shows in what the caller gets.
fn current_claude_item(mut read: impl FnMut() -> Option<Value>, refresh: impl FnOnce()) -> Option<Value> {
    let kc = read()?;
    let expires_ms = kc["claudeAiOauth"]["expiresAt"].as_i64().unwrap_or(i64::MAX);
    if claude_signed_out(&kc) || expires_ms / 1000 >= Local::now().timestamp() + 60 { return Some(kc); }
    refresh();
    read()
}

fn fetch_claude() -> ProviderUsage {
    if let Some(c) = cached("claude") { return c; }

    let mut u = ProviderUsage {
        id: "claude".into(),
        display_name: "Claude Code".into(),
        short_label: "Claude".into(),
        auth_state: "no_credentials".into(),
        ..Default::default()
    };

    let Some(kc) = current_claude_item(claude_keychain, refresh_claude_token) else { return degrade("claude", u, ERROR_BACKOFF_SECS); };
    if claude_signed_out(&kc) { return claude_signed_out_card(u); }
    let token = match claude_token(&kc, "accessToken") {
        Some(t) => t.to_string(),
        None => { u.auth_state = "auth_failed".into(); u.auth_error = Some("no access token".into()); return degrade("claude", u, ERROR_BACKOFF_SECS); }
    };

    let resp = ureq::get(CLAUDE_USAGE)
        .timeout(std::time::Duration::from_secs(15))
        .set("Authorization", &format!("Bearer {token}"))
        .set("anthropic-beta", CLAUDE_BETA)
        .set("User-Agent", USER_AGENT)
        .call();

    let body: Value = match resp {
        Ok(r) => match r.into_json() {
            Ok(v) => v,
            Err(e) => { u.auth_state = "network_error".into(); u.auth_error = Some(format!("json: {e}")); return degrade("claude", u, ERROR_BACKOFF_SECS); }
        },
        Err(ureq::Error::Status(401, _)) => {
            refresh_claude_token();
            if claude_keychain().is_some_and(|kc| claude_signed_out(&kc)) { return claude_signed_out_card(u); }
            u.auth_state = "auth_failed".into();
            u.auth_error = Some("Token rejected. Refreshed it via the Claude CLI, retrying shortly.".into());
            return degrade("claude", u, ERROR_BACKOFF_SECS);
        }
        Err(ureq::Error::Status(429, r)) => {
            let retry = r.header("retry-after").and_then(|s| s.parse::<i64>().ok()).unwrap_or(RATE_LIMITED_BACKOFF_SECS);
            u.auth_state = "rate_limited".into();
            u.auth_error = Some(format!("rate limited — retrying in {retry}s"));
            return degrade("claude", u, retry);
        }
        Err(e) => { u.auth_state = "network_error".into(); u.auth_error = Some(e.to_string()); return degrade("claude", u, ERROR_BACKOFF_SECS); }
    };

    u.auth_state = "ok".into();
    u.plan_type = kc["claudeAiOauth"]["subscriptionType"].as_str().map(String::from);

    // Keyed off the utilization, not the reset time: a window with no reset time
    // is still a window worth showing, it just has no countdown yet.
    if let Some(pct) = body["five_hour"]["utilization"].as_f64() {
        u.windows.push(UsageWindow::new("5 hour", pct,
            body["five_hour"]["resets_at"].as_str().and_then(iso_to_unix).unwrap_or(0)));
    }
    if let Some(pct) = body["seven_day"]["utilization"].as_f64() {
        u.windows.push(UsageWindow::new("Weekly", pct,
            body["seven_day"]["resets_at"].as_str().and_then(iso_to_unix).unwrap_or(0)));
    }
    publish_quota("claude", u)
}

// ── Codex (ChatGPT) ─────────────────────────────────────────────────

const CODEX_USAGE: &str = "https://chatgpt.com/backend-api/wham/usage";

/// "5 hour", "Weekly", or whole days/hours for anything else.
fn window_label(secs: i64) -> String {
    match secs {
        18_000 => "5 hour".into(),
        604_800 => "Weekly".into(),
        s if s % 86_400 == 0 => format!("{} day", s / 86_400),
        s => format!("{} hour", (s + 1_800) / 3_600),
    }
}

/// `self_serve_business_prolite` reads as "business prolite".
fn codex_plan_name(raw: &str) -> String {
    raw.trim_start_matches("self_serve_").replace('_', " ")
}

fn fetch_codex() -> ProviderUsage {
    if let Some(c) = cached("codex") { return c; }

    let mut u = ProviderUsage {
        id: "codex".into(),
        display_name: "Codex".into(),
        short_label: "Codex".into(),
        auth_state: "no_credentials".into(),
        ..Default::default()
    };

    let home = match dirs::home_dir() { Some(h) => h, None => { return degrade("codex", u, ERROR_BACKOFF_SECS); } };
    let path = home.join(".codex/auth.json");
    let raw = match std::fs::read_to_string(&path) {
        Ok(s) => s,
        Err(_) => { return degrade("codex", u, ERROR_BACKOFF_SECS); }
    };
    let auth: Value = match serde_json::from_str(&raw) {
        Ok(v) => v,
        Err(e) => { u.auth_state = "auth_failed".into(); u.auth_error = Some(format!("parse auth.json: {e}")); return degrade("codex", u, ERROR_BACKOFF_SECS); }
    };
    let token = match auth["tokens"]["access_token"].as_str() {
        Some(t) => t.to_string(),
        None => { u.auth_state = "auth_failed".into(); u.auth_error = Some("no access token".into()); return degrade("codex", u, ERROR_BACKOFF_SECS); }
    };
    let account_id = auth["tokens"]["account_id"].as_str().unwrap_or("").to_string();

    let resp = ureq::get(CODEX_USAGE)
        .timeout(std::time::Duration::from_secs(15))
        .set("Authorization", &format!("Bearer {token}"))
        .set("ChatGPT-Account-ID", &account_id)
        .set("User-Agent", USER_AGENT)
        .call();

    let body: Value = match resp {
        Ok(r) => match r.into_json() {
            Ok(v) => v,
            Err(e) => { u.auth_state = "network_error".into(); u.auth_error = Some(format!("json: {e}")); return degrade("codex", u, ERROR_BACKOFF_SECS); }
        },
        Err(ureq::Error::Status(401, _)) => { u.auth_state = "auth_failed".into(); u.auth_error = Some("401 — run `codex` to refresh".into()); return degrade("codex", u, ERROR_BACKOFF_SECS); }
        Err(ureq::Error::Status(429, r)) => {
            let retry = r.header("retry-after").and_then(|s| s.parse::<i64>().ok()).unwrap_or(RATE_LIMITED_BACKOFF_SECS);
            u.auth_state = "rate_limited".into();
            u.auth_error = Some(format!("rate limited — retrying in {retry}s"));
            return degrade("codex", u, retry);
        }
        Err(e) => { u.auth_state = "network_error".into(); u.auth_error = Some(e.to_string()); return degrade("codex", u, ERROR_BACKOFF_SECS); }
    };

    u.auth_state = "ok".into();
    u.plan_type = body["plan_type"].as_str().map(codex_plan_name);

    // The window length varies by plan: older plans send a 5 hour primary and a
    // weekly secondary, the business prolite plan sends a single weekly one as
    // primary. So the label comes from the reported length, not the slot.
    let rl = &body["rate_limit"];
    for (slot, fallback) in [("primary_window", "5 hour"), ("secondary_window", "Weekly")] {
        let w = &rl[slot];
        if let Some(pct) = w["used_percent"].as_f64() {
            let label = w["limit_window_seconds"].as_i64().map(window_label).unwrap_or_else(|| fallback.into());
            u.windows.push(UsageWindow::new(&label, pct, w["reset_at"].as_i64().unwrap_or(0)));
        }
    }
    publish_quota("codex", u)
}

// ── GLM (Z.ai coding plan) ──────────────────────────────────────────

const GLM_QUOTA: &str = "https://api.z.ai/api/monitor/usage/quota/limit";

/// Z.ai returns HTTP 200 even for auth failures, with the real status in the
/// body as `code` / `success`, so the body has to be checked, not just the status.
fn fetch_glm() -> ProviderUsage {
    if let Some(c) = cached("glm") { return c; }

    let mut u = ProviderUsage {
        id: "glm".into(),
        display_name: "GLM".into(),
        short_label: "GLM".into(),
        auth_state: "no_credentials".into(),
        accepts_key: true,
        ..Default::default()
    };

    // Keychain first (survives a GUI launch at login), env var as a dev fallback.
    let token = match read_keychain(&keychain_service("glm")).ok().or_else(|| std::env::var("ZAI_API_KEY").ok()) {
        Some(t) if !t.is_empty() => t,
        _ => { return degrade("glm", u, ERROR_BACKOFF_SECS); }
    };

    let resp = ureq::get(GLM_QUOTA)
        .timeout(std::time::Duration::from_secs(15))
        .set("Authorization", &token)
        .set("Accept-Language", "en-US,en")
        .set("Content-Type", "application/json")
        .set("User-Agent", USER_AGENT)
        .call();

    let body: Value = match resp {
        Ok(r) => match r.into_json() {
            Ok(v) => v,
            Err(e) => { u.auth_state = "network_error".into(); u.auth_error = Some(format!("json: {e}")); return degrade("glm", u, ERROR_BACKOFF_SECS); }
        },
        Err(ureq::Error::Status(429, r)) => {
            let retry = r.header("retry-after").and_then(|s| s.parse::<i64>().ok()).unwrap_or(RATE_LIMITED_BACKOFF_SECS);
            u.auth_state = "rate_limited".into();
            u.auth_error = Some(format!("rate limited — retrying in {retry}s"));
            return degrade("glm", u, retry);
        }
        Err(e) => { u.auth_state = "network_error".into(); u.auth_error = Some(e.to_string()); return degrade("glm", u, ERROR_BACKOFF_SECS); }
    };

    if body["success"].as_bool() != Some(true) {
        let code = body["code"].as_i64().unwrap_or(0);
        let msg = body["msg"].as_str().unwrap_or("unknown error");
        u.auth_state = if code == 401 { "auth_failed".into() } else { "network_error".into() };
        u.auth_error = Some(if code == 401 { format!("{msg} — check the API key in Settings") } else { msg.to_string() });
        return degrade("glm", u, ERROR_BACKOFF_SECS);
    }

    u.auth_state = "ok".into();
    u.plan_type = body["data"]["level"].as_str().map(String::from);

    u.windows = glm_windows(&body["data"]["limits"]);
    publish_quota("glm", u)
}

fn glm_windows(limits: &Value) -> Vec<UsageWindow> {
    let Some(limits) = limits.as_array() else { return Vec::new() };
    // TIME_LIMIT covers built-in tools such as search and zread, not model tokens.
    [
        ("TOKENS_LIMIT", "5 hour", QuotaKind::Model),
        ("TIME_LIMIT", "Tool calls", QuotaKind::Tool),
    ]
    .into_iter()
    .filter_map(|(limit_type, label, kind)| {
        let limit = limits.iter().find(|l| l["type"].as_str() == Some(limit_type))?;
        Some(UsageWindow {
            kind,
            label: label.into(),
            used_percent: limit["percentage"].as_f64().unwrap_or(0.0),
            // A freshly reset window may omit nextResetTime.
            resets_at_unix: limit["nextResetTime"].as_i64().map(|ms| ms / 1000).unwrap_or(0),
        })
    })
    .collect()
}

// ── Antigravity ─────────────────────────────────────────────────────
//
// Prefer the running desktop or editor server, then ask the official CLI for
// quota using its own sign-in. AI Usage never handles the CLI's credentials.

const AG_RPC: &str = "exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary";
/// Covers both apps: `Antigravity IDE.app` bundles `language_server_macos_arm`,
/// the Agents view's `Antigravity.app` ships `Resources/bin/language_server`.
/// Same RPC either way. The `agy` CLI's hub (started by an editor extension)
/// serves it too, with no app open.
const AG_PROCESS: &str = "Antigravity[^/]*\\.app/.*language_server|\\.gemini/bin/agy --hub";

/// The language servers pass `--csrf_token value`, the agy hub `--csrf_token=value`.
fn csrf_token(cmd: &str) -> Option<String> {
    let mut args = cmd.split_whitespace();
    while let Some(a) = args.next() {
        if a == "--csrf_token" { return args.next().map(String::from); }
        if let Some(t) = a.strip_prefix("--csrf_token=") { return Some(t.into()); }
    }
    None
}

/// Every (port, csrf token) pair the running language servers expose. The IDE
/// runs more than one, and only some of their ports speak plain HTTP, so all of
/// them are candidates rather than just the first process found.
fn ag_endpoints() -> Vec<(u16, String)> {
    let Ok(out) = Command::new("/usr/bin/pgrep").args(["-f", AG_PROCESS]).output() else { return Vec::new() };
    let pids = String::from_utf8_lossy(&out.stdout);
    let mut endpoints = Vec::new();

    for pid in pids.split_whitespace() {
        let Ok(out) = Command::new("/bin/ps").args(["-p", pid, "-o", "command="]).output() else { continue };
        let cmd = String::from_utf8_lossy(&out.stdout);

        let token = csrf_token(&cmd);
        let Some(token) = token else { continue };

        let Ok(out) = Command::new("/usr/sbin/lsof")
            .args(["-nP", "-iTCP", "-sTCP:LISTEN", "-a", "-p", pid])
            .output() else { continue };

        for line in String::from_utf8_lossy(&out.stdout).lines().skip(1) {
            if let Some(port) = line.split_whitespace().nth(8)
                .and_then(|a| a.rsplit(':').next())
                .and_then(|p| p.parse::<u16>().ok())
            {
                endpoints.push((port, token.clone()));
            }
        }
    }
    endpoints
}

fn fetch_antigravity(force: bool) -> ProviderUsage {
    // fetch_one's per provider slot already keeps callers from overlapping here.
    if force { invalidate("antigravity"); begin("antigravity"); }
    if let Some(c) = cached("antigravity") { return c; }

    let mut u = ProviderUsage {
        id: "antigravity".into(),
        display_name: "Antigravity".into(),
        short_label: "AG".into(),
        auth_state: "no_credentials".into(),
        ..Default::default()
    };

    let endpoints = ag_endpoints();
    // Plain HTTP only: some of these ports serve it unencrypted, and the rest
    // present a self-signed certificate no client should be taught to accept.
    let local = ureq::AgentBuilder::new().redirects(0).build();
    let windows = endpoints.iter().find_map(|(port, token)| {
        local.post(&format!("http://127.0.0.1:{port}/{AG_RPC}"))
            .set("Content-Type", "application/json")
            .set("X-Codeium-Csrf-Token", token)
            .set("Connect-Protocol-Version", "1")
            .set("User-Agent", USER_AGENT)
            .timeout(std::time::Duration::from_secs(5))
            .send_string(r#"{"metadata":{"ideName":"antigravity","extensionName":"antigravity","locale":"en","ideVersion":"unknown"}}"#)
            .ok()
            .and_then(|r| r.into_json::<Value>().ok())
            .map(|v| ag_windows(&v["response"]["groups"], false))
            .filter(|windows| !windows.is_empty())
    });

    u.windows = match windows.map(Ok).unwrap_or_else(fetch_ag_cli) {
        Ok(windows) => windows,
        Err(AgCliError::Missing) if endpoints.is_empty() => {
            u.auth_state = "not_running".into();
            u.auth_error = Some("Open Antigravity, or install agy and sign in from Terminal.".into());
            return cache_ag_failure(u, AG_NOT_RUNNING_BACKOFF_SECS);
        }
        Err(error) => {
            u.auth_state = "network_error".into();
            u.auth_error = Some(error.message().into());
            return cache_ag_failure(u, ERROR_BACKOFF_SECS);
        }
    };

    u.auth_state = "ok".into();
    publish_quota("antigravity", u)
}

fn cache_ag_failure(failure: ProviderUsage, backoff_secs: i64) -> ProviderUsage {
    // Once both sources fail, do not present the last reading as live quota.
    if let Ok(mut map) = last_good().lock() { map.remove("antigravity"); }
    put_cache("antigravity", failure.clone(), backoff_secs, true);
    failure
}

#[derive(Debug)]
enum AgCliError {
    Missing,
    Outdated,
    Unavailable,
}

impl AgCliError {
    fn message(&self) -> &'static str {
        match self {
            Self::Missing => "The Antigravity server did not answer. Install and sign in to agy to read quota without it.",
            Self::Outdated => "Update agy to read quota without opening Antigravity.",
            Self::Unavailable => "agy did not return quota. Check your connection and run agy in Terminal to confirm you are signed in.",
        }
    }
}

fn compatible_ag_cli(
    candidates: impl IntoIterator<Item = PathBuf>,
    mut version: impl FnMut(&Path) -> Result<Vec<u8>, AgCliError>,
) -> Result<PathBuf, AgCliError> {
    let mut error = AgCliError::Missing;
    for path in candidates.into_iter().filter(|p| p.metadata().is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)) {
        match version(&path) {
            Ok(output) if ag_version_supports_usage(&output) => return Ok(path),
            Ok(_) if matches!(error, AgCliError::Missing) => error = AgCliError::Outdated,
            Err(err) => error = err,
            _ => {}
        }
    }
    Err(error)
}

fn fetch_ag_cli() -> Result<Vec<UsageWindow>, AgCliError> {
    let home = dirs::home_dir().ok_or(AgCliError::Missing)?;
    let workspace = tempfile::tempdir().map_err(|_| AgCliError::Unavailable)?;
    // A passive quota check must not open the browser if Google sign-in is needed.
    for name in ["open", "xdg-open"] {
        symlink("/usr/bin/false", workspace.path().join(name)).map_err(|_| AgCliError::Unavailable)?;
    }
    let search = std::env::join_paths([workspace.path(), Path::new("/usr/bin"), Path::new("/bin"), Path::new("/opt/homebrew/bin"), Path::new("/usr/local/bin")])
        .map_err(|_| AgCliError::Unavailable)?;
    let command = |path: &Path, args: &[&str], timeout| {
        let mut cmd = Command::new(path);
        cmd.args(args).current_dir(workspace.path()).env_clear()
            .env("HOME", &home).env("PATH", &search).env("TERM", "dumb")
            .env("BROWSER", "/usr/bin/false").env("AGY_CLI_DISABLE_AUTO_UPDATE", "true");
        bounded_ag_output(cmd, timeout).map_err(|_| AgCliError::Unavailable)
    };
    // Older builds might treat /usage as a model prompt instead of a command.
    let path = compatible_ag_cli(
        [home.join(".local/bin/agy"), PathBuf::from("/opt/homebrew/bin/agy"), PathBuf::from("/usr/local/bin/agy")],
        |path| command(path, &["--version"], Duration::from_secs(2)),
    )?;
    let output = command(&path, &["-p", "/usage", "--output-format", "json", "--sandbox", "--print-timeout", "8s"], Duration::from_secs(12))?;
    let windows = ag_cli_windows(&output);
    if windows.is_empty() { Err(AgCliError::Unavailable) } else { Ok(windows) }
}

fn ag_version_supports_usage(output: &[u8]) -> bool {
    let Ok(output) = std::str::from_utf8(output) else { return false };
    let mut parts = output.trim().trim_start_matches('v').split('.').map(str::parse::<u32>);
    matches!((parts.next(), parts.next(), parts.next(), parts.next()),
        (Some(Ok(major)), Some(Ok(minor)), Some(Ok(patch)), None) if (major, minor, patch) >= (1, 1, 11))
}

fn bounded_ag_output(mut cmd: Command, timeout: Duration) -> io::Result<Vec<u8>> {
    const MAX_OUTPUT: usize = 256 * 1024;
    // Nonblocking reads avoid hanging on stdout even if a child inherits it.
    let (mut reader, writer) = UnixStream::pair()?;
    reader.set_nonblocking(true)?;
    let mut child = cmd.stdin(Stdio::null()).stderr(Stdio::null())
        .stdout(Stdio::from(OwnedFd::from(writer))).process_group(0).spawn()?;
    drop(cmd);
    let deadline = Instant::now() + timeout;
    let mut output = Vec::new();
    let mut bytes = [0; 8192];
    let mut eof = false;
    let failure = loop {
        if Instant::now() >= deadline { break io::Error::new(io::ErrorKind::TimedOut, "agy timed out"); }
        match reader.read(&mut bytes) {
            Ok(0) => eof = true,
            Ok(n) if output.len() + n <= MAX_OUTPUT => {
                output.extend_from_slice(&bytes[..n]);
                continue;
            }
            Ok(_) => break io::Error::other("agy output exceeded limit"),
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) if e.kind() == io::ErrorKind::WouldBlock => {},
            Err(e) => break e,
        }
        if eof {
            match child.try_wait() {
                Ok(Some(status)) if status.success() => return Ok(output),
                Ok(Some(_)) => return Err(io::Error::other("agy exited unsuccessfully")),
                Ok(None) => {},
                Err(e) => break e,
            }
        }
        std::thread::sleep(Duration::from_millis(20));
    };
    // The still-owned child leads its own process group. Never signal an existing agy session.
    unsafe { libc::kill(-(child.id() as libc::pid_t), libc::SIGKILL); }
    let _ = child.wait();
    Err(failure)
}

fn ag_cli_windows(output: &[u8]) -> Vec<UsageWindow> {
    let Ok(body) = serde_json::from_slice::<Value>(output) else { return Vec::new() };
    if body["command"]["name"].as_str() != Some("usage") || body["num_turns"].as_u64() != Some(0) {
        return Vec::new();
    }
    ag_windows(&body["command"]["data"]["groups"], true)
}

fn ag_windows(groups: &Value, cli: bool) -> Vec<UsageWindow> {
    let (name, fraction, reset) = if cli { ("name", "remaining_fraction", "reset_time") }
        else { ("displayName", "remainingFraction", "resetTime") };
    let mut windows = Vec::new();
    // Each group is an independent pool with its own windows: the reset times
    // differ and they drain separately, so they are never merged.
    for group in groups.as_array().into_iter().flatten() {
        let pool = match group[name].as_str() {
            Some("Gemini Models") => "Gemini",
            Some(n) if n.starts_with("Claude") => "Claude",
            Some(n) if !n.trim().is_empty() => n,
            _ => continue,
        };
        // The API lists weekly before the five hour window; every card reads
        // shortest window first, so the buckets are ordered rather than taken
        // as they arrive.
        let mut buckets: Vec<&Value> = group["buckets"].as_array().into_iter().flatten().collect();
        buckets.sort_by_key(|b| match b["window"].as_str() {
            Some("5h") => 0,
            Some("weekly") => 1,
            _ => 2,
        });

        for bucket in buckets {
            // Reported as the fraction still available, the inverse of every
            // other provider, so invert it to keep "used" consistent.
            if bucket["enabled"].as_bool() == Some(false) { continue; }
            let Some(remaining) = bucket[fraction].as_f64().filter(|n| (0.0..=1.0).contains(n)) else { continue };
            let short = match bucket["window"].as_str() {
                Some("5h") => "5h",
                Some("weekly") => "wk",
                other => other.unwrap_or("?"),
            };
            windows.push(UsageWindow::new(
                &format!("{pool} {short}"),
                (1.0 - remaining) * 100.0,
                bucket[reset].as_str().and_then(iso_to_unix).unwrap_or(0),
            ));
        }
    }

    windows
}

// ── API key storage ─────────────────────────────────────────────────

fn keychain_service(provider: &str) -> String {
    format!("ai-usage-{provider}")
}

/// Whether a key is stored, never the key itself: secrets only travel inward.
fn provider_key_exists(provider: &str) -> bool {
    read_keychain(&keychain_service(provider)).map(|k| !k.is_empty()).unwrap_or(false)
}

/// Async and off the main thread, so a Keychain prompt nobody answered cannot freeze the window.
#[tauri::command]
pub async fn has_provider_key(provider: String) -> bool {
    tauri::async_runtime::spawn_blocking(move || provider_key_exists(&provider)).await.unwrap_or(false)
}

#[tauri::command]
pub fn set_provider_key(provider: String, key: String) -> Result<(), String> {
    let key = key.trim().to_string();
    if key.is_empty() { return Err("key is empty".into()); }

    let service = keychain_service(&provider);
    let account = std::env::var("USER").unwrap_or_else(|_| "ai-usage".into());

    // `-w` with no value reads the password from stdin (asked twice), which keeps
    // the key out of the process list where `-w <key>` would expose it.
    let mut child = Command::new("security")
        .args(["add-generic-password", "-U", "-a", &account, "-s", &service, "-w"])
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("security: {e}"))?;

    child.stdin.as_mut().ok_or("no stdin")?
        .write_all(format!("{key}\n{key}\n").as_bytes())
        .map_err(|e| format!("write key: {e}"))?;

    let status = child.wait().map_err(|e| format!("security: {e}"))?;
    if !status.success() { return Err("could not write to the keychain".into()); }

    invalidate(&provider);
    Ok(())
}

#[tauri::command]
pub fn clear_provider_key(provider: String) -> Result<(), String> {
    let service = keychain_service(&provider);
    let out = Command::new("security")
        .args(["delete-generic-password", "-s", &service])
        .output()
        .map_err(|e| format!("security: {e}"))?;
    if !out.status.success() { return Err("no key to remove".into()); }
    invalidate(&provider);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keychain_service_is_namespaced() {
        assert_eq!(keychain_service("glm"), "ai-usage-glm");
    }

    fn usage(id: &str, state: &str, pct: f64) -> ProviderUsage {
        ProviderUsage {
            id: id.into(),
            auth_state: state.into(),
            windows: vec![UsageWindow::new("5 hour", pct, 0)],
            ..Default::default()
        }
    }

    /// Held by every test that uses the real "claude" cache entry, tests run in parallel.
    static CLAUDE_CACHE: Mutex<()> = Mutex::new(());

    #[test]
    fn claude_is_signed_out_only_when_both_tokens_are_empty() {
        let item = |access: &str, refresh: &str| serde_json::json!({"claudeAiOauth": {"accessToken": access, "refreshToken": refresh}});
        assert!(claude_signed_out(&item("", "")));
        assert!(claude_signed_out(&serde_json::json!({})));
        assert!(!claude_signed_out(&item("canary", "")));
        assert!(!claude_signed_out(&item("", "canary")), "a refresh can still recover this one");
    }

    #[test]
    fn a_sign_out_during_the_refresh_is_seen() {
        let item = |access: &str, expires: i64| serde_json::json!({"claudeAiOauth": {"accessToken": access, "refreshToken": access, "expiresAt": expires}});
        let run = |mut reads: Vec<Value>| {
            let mut refreshed = false;
            let kc = current_claude_item(|| Some(reads.remove(0)), || refreshed = true).unwrap();
            (claude_signed_out(&kc), refreshed)
        };
        assert_eq!(run(vec![item("canary", 0), item("", 0)]), (true, true), "signed out while the refresh ran");
        assert_eq!(run(vec![item("canary", 0), item("fresh", i64::MAX)]), (false, true));
        assert_eq!(run(vec![item("", 0)]), (true, false), "nothing to refresh");
        assert_eq!(run(vec![item("canary", i64::MAX)]), (false, false));
    }

    #[test]
    fn a_sign_out_replaces_a_reading_still_waiting_on_slower_providers() {
        let id = "test-waiting";
        invalidate(id);
        let waiting = (publish_quota(id, usage(id, "ok", 42.0)), gen_of(id));
        begin(id); // as fetch_one does
        signed_out(id, usage(id, "no_credentials", 0.0));
        assert_ne!(gen_of(id), waiting.1, "the reading it holds is retired");
        assert!(!stale(id), "the sign out itself still counts");

        let shown = newest(vec![(id, Some(waiting.clone()))]);
        assert_eq!(shown[0].auth_state, "no_credentials");
        assert_eq!(newest(vec![(id, None)])[0].auth_state, "no_credentials", "also when its own fetch was dropped");

        invalidate(id);
        assert!(newest(vec![(id, Some(waiting))]).is_empty(), "a removed key still drops the row");
    }

    #[test]
    fn a_sign_out_never_leaves_a_waiting_request_without_a_row() {
        let id = "test-one-step";
        for _ in 0..500 {
            let waiting = (publish_quota(id, usage(id, "ok", 42.0)), gen_of(id));
            std::thread::scope(|s| {
                s.spawn(|| signed_out(id, usage(id, "no_credentials", 0.0)));
                for _ in 0..50 { assert_eq!(newest(vec![(id, Some(waiting.clone()))]).len(), 1); }
            });
            assert_eq!(newest(vec![(id, Some(waiting))])[0].auth_state, "no_credentials");
        }
        invalidate(id);
    }

    #[test]
    fn a_sign_out_drops_the_old_numbers_at_once() {
        let id = "test-signed-out";
        put_good(id, usage(id, "ok", 42.0));

        assert_eq!(signed_out(id, usage(id, "no_credentials", 0.0)).auth_state, "no_credentials");
        let later = degrade(id, usage(id, "network_error", 0.0), 60);
        assert_eq!(later.auth_state, "network_error", "a later failure must not bring the old numbers back");
        invalidate(id);
    }

    /// Reads the real keychain. Run it while `claude auth status` says signed out.
    #[test]
    #[ignore = "requires a signed-out Claude CLI"]
    fn claude_signed_out_live() {
        let _cache = CLAUDE_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        invalidate("claude");
        put_good("claude", usage("claude", "ok", 42.0));
        let shown = fetch_claude();
        invalidate("claude");
        assert_eq!(shown.auth_state, "no_credentials");
        // A missing keychain item is also no_credentials, only the message tells them apart.
        assert!(shown.auth_error.is_some_and(|e| e.contains("claude auth login")));
    }

    #[test]
    fn transient_failure_keeps_the_last_good_reading() {
        let id = "test-transient";
        put_good(id, usage(id, "ok", 42.0));

        let shown = degrade(id, usage(id, "rate_limited", 0.0), 60);

        assert_eq!(shown.auth_state, "ok", "a rate limit should not blank a good reading");
        assert_eq!(shown.windows[0].used_percent, 42.0);
        invalidate(id);
    }

    #[test]
    fn cached_read_falls_back_to_last_good_and_skips_the_unknown() {
        // Uses the real provider ids because get_cached_providers only looks at
        // those three. Cleaned up at the end so the other tests are unaffected.
        let _cache = CLAUDE_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        invalidate("claude");
        invalidate("codex");
        put_good("claude", usage("claude", "ok", 42.0));

        let res = get_cached_providers(vec!["claude".into(), "codex".into()]);

        assert_eq!(res.providers.len(), 1, "codex has nothing known, so it is omitted rather than faked");
        assert_eq!(res.providers[0].id, "claude");
        assert_eq!(
            res.providers[0].windows[0].used_percent,
            42.0,
            "an expired TTL cache should still paint from the last good reading"
        );

        invalidate("claude");
    }

    #[test]
    fn next_due_counts_from_the_reading_and_retries_failures_sooner() {
        assert_eq!(next_due(1000, 1000, 300, 1060, false), 1300, "a good reading waits the whole interval");
        assert_eq!(next_due(1005, 1000, 60, 1060, false), 1060, "a cache hit does not restart the interval");
        assert_eq!(next_due(1000, 1000, 30, 1060, false), 1060, "never lands on a cache hit");
        assert_eq!(next_due(1000, 1000, 300, 1060, true), 1060, "a failure retries at its own backoff");
        assert_eq!(next_due(1000, 1000, 300, 1010, true), 1030, "but not sooner than 30 seconds");
    }

    #[test]
    fn a_fetch_started_before_invalidate_cannot_write_back() {
        // Own provider id, so the tests that use the real ids do not race this one.
        let id = "test-stale";
        invalidate(id);
        STARTED.with(|s| *s.borrow_mut() = Some((id.to_string(), gen_of(id))));
        invalidate(id); // the user removed the key while the request was in flight
        put_good(id, usage(id, "ok", 42.0));
        put_cache(id, usage(id, "ok", 42.0), 60, false);
        STARTED.with(|s| *s.borrow_mut() = None);

        assert!(latest(id).is_none() && last_good().lock().unwrap().get(id).is_none(), "the stale result must be dropped");
        invalidate(id);
    }

    #[test]
    fn cached_read_prefers_a_newer_failure_over_an_older_good_reading() {
        invalidate("glm");
        put_good("glm", usage("glm", "ok", 42.0));
        // A failure past the sign-in grace sits in the cache with its TTL already spent.
        if let Ok(mut m) = cache().lock() {
            m.insert("glm".into(), Cached { result: usage("glm", "auth_failed", 0.0), valid_until_unix: 0, failed: true, at: 0 });
        }

        let res = get_cached_providers(vec!["glm".into()]);

        assert_eq!(res.providers[0].auth_state, "auth_failed", "a retry deadline must not bring the old quota back");
        invalidate("glm");
    }

    #[test]
    fn auth_failure_is_shown_once_it_repeats() {
        let id = "test-auth";
        put_good(id, usage(id, "ok", 42.0));

        for _ in 0..AUTH_GRACE_FAILS - 1 {
            let shown = degrade(id, usage(id, "auth_failed", 0.0), 60);
            assert_eq!(shown.auth_state, "ok", "one blip should not say sign in");
        }
        let shown = degrade(id, usage(id, "auth_failed", 0.0), 60);
        assert_eq!(shown.auth_state, "auth_failed", "the user has to act on a repeating failure");

        put_good(id, usage(id, "ok", 42.0));
        let shown = degrade(id, usage(id, "auth_failed", 0.0), 60);
        assert_eq!(shown.auth_state, "ok", "a good reading resets the count");
        invalidate(id);
    }

    #[test]
    fn transient_failure_with_no_history_still_reports() {
        let id = "test-cold";
        invalidate(id);

        let shown = degrade(id, usage(id, "network_error", 0.0), 60);

        assert_eq!(shown.auth_state, "network_error");
        invalidate(id);
    }

    /// A freshly reset Z.ai window returns percentage 0 and omits nextResetTime
    /// entirely. Keying the window off the reset time dropped it and rendered a
    /// provider card with no numbers at all.
    #[test]
    fn a_window_with_no_reset_time_still_produces_a_window() {
        let body: Value = serde_json::from_str(
            r#"{"data":{"limits":[{"type":"TOKENS_LIMIT","unit":3,"number":5,"percentage":0}]}}"#,
        ).unwrap();

        let windows = glm_windows(&body["data"]["limits"]);
        assert_eq!(windows.len(), 1);
        let w = &windows[0];
        assert_eq!(w.used_percent, 0.0);
        assert_eq!(w.resets_at_unix, 0, "no countdown, rather than no window");
    }

    #[test]
    fn glm_tool_calls_are_not_model_usage() {
        let limits = serde_json::json!([
            {"type":"TIME_LIMIT", "percentage":100, "nextResetTime":222000},
            {"type":"TOKENS_LIMIT", "percentage":15, "nextResetTime":111000}
        ]);
        let windows = serde_json::to_value(glm_windows(&limits)).unwrap();
        assert_eq!(windows, serde_json::json!([
            {"kind":"model", "label":"5 hour", "used_percent":15.0, "resets_at_unix":111},
            {"kind":"tool", "label":"Tool calls", "used_percent":100.0, "resets_at_unix":222}
        ]));
    }

    #[test]
    fn codex_windows_are_labelled_by_length_not_slot() {
        assert_eq!(window_label(18_000), "5 hour");
        assert_eq!(window_label(604_800), "Weekly");
        assert_eq!(window_label(172_800), "2 day");
        assert_eq!(codex_plan_name("self_serve_business_prolite"), "business prolite");
        assert_eq!(codex_plan_name("plus"), "plus");
    }

    #[test]
    fn csrf_token_reads_both_flag_forms() {
        assert_eq!(csrf_token("ls --csrf_token abc --x").as_deref(), Some("abc"));
        assert_eq!(csrf_token("agy --hub --csrf_token=abc --add-dir=/x").as_deref(), Some("abc"));
        assert_eq!(csrf_token("agy --hub"), None);
    }

    /// Antigravity reports the fraction still available, the inverse of every
    /// other provider, and its two pools are never merged.
    #[test]
    fn antigravity_groups_become_separate_inverted_windows() {
        // Buckets deliberately in the order the API actually sends them,
        // weekly before five hour, so the ordering is what is under test.
        let body: Value = serde_json::from_str(r#"{"response":{"groups":[
          {"displayName":"Gemini Models","buckets":[
            {"bucketId":"gemini-weekly","window":"weekly","remainingFraction":0.99,"resetTime":"2026-09-19T07:06:34Z"},
            {"bucketId":"gemini-5h","window":"5h","remainingFraction":0.94,"resetTime":"2026-09-12T12:06:34Z"}]},
          {"displayName":"Claude and GPT models","buckets":[
            {"bucketId":"3p-weekly","window":"weekly","remainingFraction":1,"resetTime":"2026-09-19T11:45:07Z"},
            {"bucketId":"3p-5h","window":"5h","remainingFraction":1,"resetTime":"2026-09-12T16:45:07Z"}]}
        ]}}"#).unwrap();

        let windows = ag_windows(&body["response"]["groups"], false);

        let labels: Vec<&str> = windows.iter().map(|w| w.label.as_str()).collect();
        assert_eq!(
            labels,
            ["Gemini 5h", "Gemini wk", "Claude 5h", "Claude wk"],
            "pools stay apart and each reads shortest window first, whatever order the API sent"
        );
        assert!((windows[0].used_percent - 6.0).abs() < 0.001, "0.94 remaining is 6% used");
        assert_eq!(windows[3].used_percent, 0.0, "fully remaining is nothing used");
    }

    #[test]
    fn antigravity_cli_parses_only_measured_quota() {
        let report = serde_json::json!({"num_turns": 0, "command": {"name": "usage", "data": {"groups": [
            {"name": "Gemini Models", "buckets": [
                {"window": "weekly", "remaining_fraction": 0.98},
                {"window": "5h", "remaining_fraction": 0.0, "reset_time": "2026-12-03T14:00:00Z"},
                {"window": "unknown", "remaining_fraction": null},
                {"window": "invalid", "remaining_fraction": -1},
                {"window": "disabled", "remaining_fraction": 0, "enabled": false}
            ]}
        ]}}});
        let windows = ag_cli_windows(report.to_string().as_bytes());
        assert_eq!(windows.iter().map(|w| w.label.as_str()).collect::<Vec<_>>(), ["Gemini 5h", "Gemini wk"]);
        assert_eq!(windows[0].used_percent, 100.0, "zero remaining is measured, not missing");
        assert_eq!(windows[0].resets_at_unix, iso_to_unix("2026-12-03T14:00:00Z").unwrap());
        assert!((windows[1].used_percent - 2.0).abs() < 0.001);

        let mut not_quota = report;
        not_quota["num_turns"] = 1.into();
        assert!(ag_cli_windows(not_quota.to_string().as_bytes()).is_empty());
        assert!(ag_cli_windows(b"not json").is_empty());
    }

    #[test]
    fn antigravity_cli_version_guards_slash_command() {
        assert!(ag_version_supports_usage(b"1.1.11\n"));
        assert!(ag_version_supports_usage(b"1.5.20\n"));
        assert!(!ag_version_supports_usage(b"1.1.10\n"));
        assert!(!ag_version_supports_usage(b"unrecognized output"));
    }

    #[test]
    fn antigravity_cli_prefers_a_supported_installation_over_an_older_one() {
        let temp = tempfile::tempdir().unwrap();
        let old = temp.path().join("old-agy");
        let current = temp.path().join("current-agy");
        for path in [&old, &current] {
            std::fs::write(path, b"").unwrap();
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700)).unwrap();
        }
        let selected = compatible_ag_cli([old.clone(), current.clone()], |path| {
            Ok(if path == old { b"1.1.10" } else { b"1.1.11" }.to_vec())
        });
        assert_eq!(selected.unwrap(), current);
    }

    #[test]
    fn antigravity_cli_output_is_bounded() {
        let mut command = Command::new("/bin/echo");
        command.arg("test output");
        assert_eq!(bounded_ag_output(command, Duration::from_secs(2)).unwrap(), b"test output\n");

        let mut command = Command::new("/bin/sleep");
        command.arg("10");
        assert_eq!(bounded_ag_output(command, Duration::from_millis(50)).unwrap_err().kind(), io::ErrorKind::TimedOut);

        let command = Command::new("/usr/bin/yes");
        assert_eq!(bounded_ag_output(command, Duration::from_secs(2)).unwrap_err().to_string(), "agy output exceeded limit");
    }

    #[test]
    fn antigravity_failure_does_not_keep_showing_last_good_quota() {
        put_good("antigravity", ProviderUsage { auth_state: "ok".into(), ..Default::default() });
        let failure = ProviderUsage { auth_state: "network_error".into(), ..Default::default() };
        let result = cache_ag_failure(failure, ERROR_BACKOFF_SECS);
        assert_eq!(result.auth_state, "network_error");
        assert_eq!(cached("antigravity").unwrap().auth_state, "network_error");
        assert!(!last_good().lock().unwrap().contains_key("antigravity"));
        invalidate("antigravity");
    }

    #[test]
    fn an_empty_provider_selection_fetches_nothing() {
        assert!(fetch_providers(Vec::new(), false).providers.is_empty());
    }

    #[test]
    #[ignore = "requires a signed-in Antigravity CLI and network access"]
    fn antigravity_cli_live_quota() {
        let windows = fetch_ag_cli().expect("read live quota from agy, without the local-server probe");
        assert!(windows.iter().any(|window| window.resets_at_unix > 0));
        println!("Read {} quota windows directly from agy", windows.len());
    }

    #[test]
    fn backoff_is_capped() {
        let id = "test-backoff";
        invalidate(id);
        degrade(id, usage(id, "rate_limited", 0.0), 86_400);

        // Cached, not stuck for a day: still valid now, expired past the cap.
        let map = cache().lock().unwrap();
        let valid_until = map.get(id).unwrap().valid_until_unix;
        assert!(valid_until <= Local::now().timestamp() + MAX_BACKOFF_SECS);
    }

    /// `security -w` reading the value twice from stdin is undocumented, and a
    /// silent change there would break key saving with no compile error.
    #[test]
    fn key_round_trips_through_the_keychain() {
        let provider = format!("selftest-{}", std::process::id());
        let secret = "round-trip-canary";

        set_provider_key(provider.clone(), secret.into()).expect("write key");
        assert!(provider_key_exists(&provider), "key should be stored");
        assert_eq!(read_keychain(&keychain_service(&provider)).unwrap(), secret);

        clear_provider_key(provider.clone()).expect("remove key");
        assert!(!provider_key_exists(&provider), "key should be gone");
    }
}

// ── Public command ──────────────────────────────────────────────────

#[derive(Serialize, Deserialize, Debug, Default)]
pub struct ProvidersResponse {
    pub providers: Vec<ProviderUsage>,
    pub updated_at_unix: Option<i64>,
}

impl ProvidersResponse {
    fn from_readings(providers: Vec<ProviderUsage>) -> Self {
        let updated_at_unix = providers.iter().filter_map(|p| p.updated_at_unix).max();
        Self { providers, updated_at_unix }
    }
}

#[tauri::command]
pub async fn get_providers(enabled: Vec<String>) -> Result<ProvidersResponse, String> {
    tauri::async_runtime::spawn_blocking(move || fetch_providers(enabled, false))
        .await.map_err(|e| e.to_string())
}

/// A row for a provider whose first fetch is still stuck, so it keeps its place
/// (and its key editor) instead of vanishing from the response.
fn busy(id: &str) -> ProviderUsage {
    let (display_name, short_label) = match id {
        "claude" => ("Claude Code", "Claude"),
        "codex" => ("Codex", "Codex"),
        "glm" => ("GLM", "GLM"),
        _ => ("Antigravity", "AG"),
    };
    ProviderUsage {
        id: id.into(),
        display_name: display_name.into(),
        short_label: short_label.into(),
        auth_state: "network_error".into(),
        auth_error: Some("Still checking, the last lookup has not finished".into()),
        accepts_key: id == "glm",
        ..Default::default()
    }
}

/// One fetch per provider at a time, shared by warmup, the popover and the
/// background loop. A caller that waits here then finds the cache filled by the
/// fetch it waited for, so overlapping callers send one request, not several.
static FLIGHT: [Mutex<()>; PROVIDER_IDS.len()] = [const { Mutex::new(()) }; PROVIDER_IDS.len()];

/// The reading and the generation it was checked against, so a caller can tell
/// whether the provider was invalidated after that check.
fn fetch_one(id: &str, force: bool) -> Option<(ProviderUsage, u64)> {
    let slot = PROVIDER_IDS.iter().position(|p| *p == id)?;
    // Waits for a fetch already running, but not for long: a stalled lookup (a
    // Keychain prompt nobody answered) must not freeze every later refresh.
    let mut waited = 0;
    let _flight = loop {
        match FLIGHT[slot].try_lock() {
            Ok(g) => break g,
            Err(std::sync::TryLockError::Poisoned(e)) => break e.into_inner(),
            // Gives up rather than start a second lookup beside the stalled one, and
            // answers with what is already known so the provider keeps its row.
            // The generation is read first, so a removal after it fails the caller's check.
            Err(_) if waited >= 20_000 => {
                let generation = gen_of(id);
                let known = latest(id).or_else(|| last_good().lock().ok()?.get(id).cloned());
                return Some((known.unwrap_or_else(|| busy(id)), generation));
            }
            Err(_) => { std::thread::sleep(std::time::Duration::from_millis(50)); waited += 50; }
        }
    };
    // Taken after the wait, so a result is judged against invalidations since now, not since queueing.
    begin(id);
    let result = match id {
        "claude" => Some(fetch_claude()),
        "codex" => Some(fetch_codex()),
        "glm" => Some(fetch_glm()),
        "antigravity" => Some(fetch_antigravity(force)),
        _ => None,
    };
    // A result the cache refused must not reach a caller either.
    let checked = STARTED.with(|s| s.borrow().as_ref().map(|(_, g)| *g));
    let result = if stale(id) { None } else { result.zip(checked) };
    STARTED.with(|s| *s.borrow_mut() = None);
    result
}

fn fetch_providers(enabled: Vec<String>, force: bool) -> ProvidersResponse {
    let want = |id: &str| enabled.iter().any(|e| e == id);
    if force {
        for id in PROVIDER_IDS.iter().filter(|id| **id != "antigravity" && want(id)) {
            invalidate(id);
        }
    }

    // Fetched in parallel: run back to back these take the sum of all three
    // (~1.8s), which is long enough to show an empty popover on a cold start.
    // ponytail: a thread per provider per refresh, a pool only if this grows.
    let handles: Vec<(&str, std::thread::JoinHandle<Option<(ProviderUsage, u64)>>)> = PROVIDER_IDS.iter()
        .filter(|id| want(id))
        .map(|id| (*id, std::thread::spawn(move || fetch_one(id, force))))
        .collect();

    // Wait for every provider first, then drop any invalidated since its own fetch
    // finished (a key removed in Settings while slower ones ran), so the response
    // cannot report it as connected.
    let done: Vec<(&str, Option<(ProviderUsage, u64)>)> = handles.into_iter()
        .filter_map(|(id, h)| h.join().ok().map(|r| (id, r)))
        .collect();
    ProvidersResponse::from_readings(newest(done))
}

/// The cache holds the newest result, so it wins: while slower providers ran,
/// another fetch may have seen a sign out. `invalidate` empties it, so a result
/// it does not hold counts only if nothing was invalidated since. Both reads
/// happen under the `gens` lock, so no change can land between them.
fn newest(done: Vec<(&str, Option<(ProviderUsage, u64)>)>) -> Vec<ProviderUsage> {
    done.into_iter()
        .filter_map(|(id, r)| {
            let gens = gens().lock().ok()?;
            latest(id).or_else(|| r.filter(|(_, g)| *g == gens.get(id).copied().unwrap_or(0)).map(|(u, _)| u))
        })
        .collect()
}

/// Whatever is already known for these providers, with no network access.
///
/// The popover calls this first so it can paint immediately. `get_providers`
/// joins a thread per provider and returns once, after the SLOWEST one, so on a
/// cold open the whole popover sat on "Loading..." for as long as the worst
/// provider took. The numbers are usually already sitting in memory by then,
/// put there by `warm_cache` at launch, they just had no way to reach the UI.
///
/// Shows the newest cached result even when its TTL has run out, so a retry
/// deadline never decides what is on screen. It falls back to `last_good` only
/// when nothing was cached, which beats a blank panel. Providers with nothing
/// known are omitted rather than faked, so the row appears when it has something
/// to say.
#[tauri::command]
pub fn get_cached_providers(enabled: Vec<String>) -> ProvidersResponse {
    let want = |id: &str| enabled.iter().any(|e| e == id);

    let providers: Vec<ProviderUsage> = PROVIDER_IDS
        .iter()
        .filter(|id| want(id))
        .filter_map(|id| {
            latest(id).or_else(|| last_good().lock().ok()?.get(*id).cloned())
        })
        .collect();

    ProvidersResponse::from_readings(providers)
}

/// Same as `get_providers`, but drops any cached result (including a "not
/// running" or error backoff) first. The periodic timer calls `get_providers`
/// and respects backoff so it never hammers a provider; a manual click means
/// "ignore that, check right now," most useful right after opening Antigravity
/// while its language server was still mid-backoff from an earlier miss.
#[tauri::command]
pub async fn force_refresh_providers(enabled: Vec<String>) -> Result<ProvidersResponse, String> {
    tauri::async_runtime::spawn_blocking(move || fetch_providers(enabled, true))
        .await.map_err(|e| e.to_string())
}

/// Providers and interval the background loop refreshes, set by the popover.
static REFRESH_PLAN: Mutex<(Vec<String>, u64)> = Mutex::new((Vec::new(), 60));

/// Per provider scheduling for the background loop. `running` keeps it to one
/// worker per provider, `due` is the earliest time the next fetch is useful.
struct Bg { running: bool, due: i64 }

fn bg() -> &'static Mutex<HashMap<String, Bg>> {
    static B: OnceLock<Mutex<HashMap<String, Bg>>> = OnceLock::new();
    B.get_or_init(|| Mutex::new(HashMap::new()))
}

/// A good reading waits a full interval counted from when its fetch finished, so
/// a cache hit on a fetch made a moment ago does not restart the interval, and
/// never less than the cache TTL, so a tick cannot land on a cache hit. A failure
/// retries at its own backoff, not sooner than 30 seconds.
fn next_due(now: i64, at: i64, secs: u64, expiry: i64, failed: bool) -> i64 {
    if failed { expiry.max(now + 30) } else { (at + secs as i64).max(expiry) }
}

#[tauri::command]
pub fn set_refresh_plan(enabled: Vec<String>, secs: u64) {
    if let Ok(mut plan) = REFRESH_PLAN.lock() { *plan = (enabled, secs.max(30)); }
    // A changed plan applies at once, so a shorter interval is not held back by an old deadline.
    if let Ok(mut map) = bg().lock() { for b in map.values_mut() { b.due = 0; } }
}

/// Keeps the cache fresh while the popover is hidden. The popover's own timer
/// lives in its web view, which macOS slows or stops once the window is hidden
/// (it hides on focus loss), so without this the numbers go stale the moment
/// the popover closes. Each provider has its own schedule and at most one
/// worker, so one slow provider never holds back or piles up behind the others.
pub fn start_background_refresh(app: tauri::AppHandle) {
    use tauri::Emitter;
    // Until the popover says otherwise, refresh what warm_cache fetches, so a
    // popover that has not loaded yet (it starts hidden) still gets fresh data.
    set_refresh_plan(PROVIDER_IDS.iter().filter(|id| **id != "antigravity").map(|id| (*id).to_string()).collect(), 60);
    std::thread::spawn(move || loop {
        // Short ticks so a change of interval or provider list applies at once.
        std::thread::sleep(std::time::Duration::from_secs(5));
        let enabled = REFRESH_PLAN.lock().map(|p| p.0.clone()).unwrap_or_default();
        let now = Local::now().timestamp();
        for id in enabled {
            let go = bg().lock().map(|mut m| {
                let b = m.entry(id.clone()).or_insert(Bg { running: false, due: 0 });
                if b.running || now < b.due { return false; }
                b.running = true;
                true
            }).unwrap_or(false);
            if !go { continue; }
            let app = app.clone();
            std::thread::spawn(move || {
                let outcome = std::panic::catch_unwind(|| fetch_one(&id, false));
                let panicked = outcome.is_err();
                let res = outcome.ok().flatten();
                let now = Local::now().timestamp();
                let (expiry, failed, at) = cache_state(&id);
                // No result means a refused stale one (the cache then holds a newer entry
                // whose own flag is right), unless the fetch panicked or the id is unknown.
                let failed = failed || panicked || at == 0 || (res.is_none() && expiry == 0);
                // The plan is read under the same lock as the write, so a setting
                // changed meanwhile either applies here or resets this deadline after.
                if let Ok(mut m) = bg().lock() {
                    let secs = REFRESH_PLAN.lock().map(|p| p.1).unwrap_or(60);
                    m.insert(id.clone(), Bg { running: false, due: next_due(now, at, secs, expiry, failed) });
                }
                if res.is_some() { let _ = app.emit("providers-updated", ()); }
            });
        }
    });
}

/// Populate the cache at launch so the first click renders from a warm cache.
/// Without this nothing is fetched until the webview has booted (~2.4s), and
/// only then does the first request go out.
pub fn warm_cache() {
    // CLI probing waits until the webview knows whether Antigravity is enabled.
    std::thread::spawn(|| {
        fetch_providers(PROVIDER_IDS.iter().filter(|id| **id != "antigravity").map(|id| (*id).to_string()).collect(), false);
    });
}
