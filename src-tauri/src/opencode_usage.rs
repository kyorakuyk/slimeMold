//! Fixed read-only OpenCode quota probe. No model dispatch or renderer secrets.
use crate::endpoint_store::{read_go_vault_binding, resolve_go_vault_key, GoVaultBinding};
use serde::{Deserialize, Serialize};
use std::{future::Future, sync::{atomic::{AtomicBool, Ordering}, Mutex},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH}};
use tauri::{AppHandle, WebviewWindow};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
use tauri_plugin_http::reqwest::{self, header, Request};

const URL: &str = "https://opencode.ai/inference/go/v1/usage";
const MAX_BODY: usize = 32 * 1024;
static IN_FLIGHT: AtomicBool = AtomicBool::new(false);
static LIMIT: Mutex<Option<Instant>> = Mutex::new(None);
struct InFlight;
impl Drop for InFlight { fn drop(&mut self) { IN_FLIGHT.store(false, Ordering::Release); } }

#[derive(Debug, PartialEq, Serialize)]
#[serde(tag = "status", rename_all = "kebab-case", rename_all_fields = "camelCase")]
pub(crate) enum Receipt {
    Ok { source: &'static str, observed_at_ms: u64, valid_until_ms: u64, windows: [Meter; 3] },
    Ineligible, Busy, Cooldown, Canceled, BindingChanged, MissingKey,
    Unauthorized, Unentitled, Forbidden, RateLimited { retry_after_seconds: Option<u32> },
    RedirectBlocked, InvalidReading, Unavailable,
}
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Meter {
    window: &'static str, status: MeterStatus, used_percent: u8, remaining_percent: u8, resets_at_ms: u64,
}
#[derive(Clone, Copy, Debug, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
enum MeterStatus { Ok, RateLimited }
#[derive(Deserialize)]
struct Usage { usage: Windows }
#[derive(Deserialize)]
struct Windows { rolling: WireMeter, weekly: WireMeter, monthly: WireMeter }
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireMeter { status: MeterStatus, percent: u8, resets_at: String }
#[derive(Deserialize)]
struct ErrorReply { error: EntitlementType }
#[derive(Deserialize)]
struct EntitlementType { #[serde(rename = "type")] kind: String }
struct Wire { status: u16, body: Vec<u8>, retry_after_seconds: Option<u32> }

fn utc_ms(value: &str) -> Option<u64> {
    let b = value.as_bytes();
    if !(20..=30).contains(&b.len()) || b[4] != b'-' || b[7] != b'-' || b[10] != b'T'
        || b[13] != b':' || b[16] != b':' || b.last() != Some(&b'Z') { return None; }
    let digits = |slice: &[u8]| slice.iter().try_fold(0u64, |n,d|
        d.is_ascii_digit().then(|| n * 10 + u64::from(*d - b'0')));
    let (y, m, d) = (digits(&b[..4])?, digits(&b[5..7])?, digits(&b[8..10])?);
    let (h, min, s) = (digits(&b[11..13])?, digits(&b[14..16])?, digits(&b[17..19])?);
    let ms = if b.len() == 20 { 0 } else {
        if b[19] != b'.' || b.len() < 22 || !b[20..b.len()-1].iter().all(u8::is_ascii_digit) {
            return None;
        }
        let stop = (b.len()-1).min(23);
        digits(&b[20..stop])? * 10u64.pow((23 - stop) as u32)
    };
    if !(1970..=9999).contains(&y) || !(1..=12).contains(&m) || h > 23 || min > 59 || s > 59 { return None; }
    let leap = |yr: u64| yr % 4 == 0 && (yr % 100 != 0 || yr % 400 == 0);
    let months = [31, 28 + u64::from(leap(y)), 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    let month = (m - 1) as usize;
    if d == 0 || d > months[month] { return None; }
    let leaps = |yr: u64| yr / 4 - yr / 100 + yr / 400;
    let days = 365 * (y - 1970) + leaps(y - 1) - leaps(1969) + months[..month].iter().sum::<u64>() + d - 1;
    Some((((days * 24 + h) * 60 + min) * 60 + s) * 1000 + ms)
}
fn meter(name: &'static str, wire: WireMeter, now: u64) -> Option<Meter> {
    let reset = utc_ms(&wire.resets_at)?;
    if reset <= now || wire.percent > 100 || (wire.status == MeterStatus::RateLimited) != (wire.percent == 100) {
        return None;
    }
    Some(Meter { window: name, status: wire.status, used_percent: wire.percent,
        remaining_percent: 100 - wire.percent, resets_at_ms: reset })
}
fn receipt(w: Wire, now: u64) -> Receipt {
    match w.status {
        200 => {
            if w.body.len() > MAX_BODY { return Receipt::InvalidReading; }
            let Ok(Usage { usage: Windows { rolling, weekly, monthly } }) = serde_json::from_slice(&w.body)
                else { return Receipt::InvalidReading; };
            let [Some(a),Some(b),Some(c)] = [meter("rolling", rolling, now), meter("weekly", weekly, now),
                meter("monthly", monthly, now)] else { return Receipt::InvalidReading; };
            let valid_until_ms = now.saturating_add(120_000).min(a.resets_at_ms).min(b.resets_at_ms).min(c.resets_at_ms);
            Receipt::Ok { source: "opencode-go-official-usage", observed_at_ms: now, valid_until_ms, windows: [a,b,c] }
        }
        300..=399 => Receipt::RedirectBlocked,
        401 => Receipt::Unauthorized,
        403 if w.body.len() <= MAX_BODY &&
            serde_json::from_slice::<ErrorReply>(&w.body).is_ok_and(|e| e.error.kind == "EntitlementError")
            => Receipt::Unentitled,
        403 => Receipt::Forbidden,
        429 => Receipt::RateLimited { retry_after_seconds: w.retry_after_seconds },
        _ => Receipt::Unavailable,
    }
}

fn client() -> Result<reqwest::Client, Receipt> {
    reqwest::Client::builder().https_only(true).no_proxy().cookie_store(false)
        .redirect(reqwest::redirect::Policy::none()).retry(reqwest::retry::never())
        .connect_timeout(Duration::from_secs(4)).timeout(Duration::from_secs(8))
        .user_agent(concat!("SlimeMold/", env!("CARGO_PKG_VERSION"))).build()
        .map_err(|_| Receipt::Unavailable)
}
fn request(client: &reqwest::Client, key: &str) -> Result<Request, Receipt> {
    if key.is_empty() || key.len() > 512 ||
        !key.bytes().all(|b| b.is_ascii_alphanumeric() || b"._~-+/=".contains(&b)) {
        return Err(Receipt::MissingKey);
    }
    let mut bearer = header::HeaderValue::from_str(&format!("Bearer {key}")).map_err(|_| Receipt::MissingKey)?;
    bearer.set_sensitive(true);
    client.get(URL).header(header::AUTHORIZATION, bearer).header(header::ACCEPT, "application/json")
        .header(header::CACHE_CONTROL, "no-store").build().map_err(|_| Receipt::Unavailable)
}

fn throttle() -> Result<(), Receipt> {
    let mut limit = LIMIT.lock().map_err(|_| Receipt::Unavailable)?;
    let now = Instant::now();
    if limit.is_some_and(|deadline| now < deadline) { return Err(Receipt::Cooldown); }
    *limit = now.checked_add(Duration::from_secs(15));
    Ok(())
}
async fn send(client: reqwest::Client, r: Request) -> Result<Wire, Receipt> {
    throttle()?;
    let mut response = client.execute(r).await.map_err(|_| Receipt::Unavailable)?;
    let status = response.status().as_u16();
    let retry = response.headers().get(header::RETRY_AFTER).and_then(|x| x.to_str().ok())
        .and_then(|x| x.parse::<u32>().ok()).filter(|secs| *secs > 0);
    if status == 429 {
        if let Ok(mut limit) = LIMIT.lock() {
            *limit = Instant::now().checked_add(Duration::from_secs(u64::from(retry.unwrap_or(60).max(15))));
        }
    }
    let mut body = Vec::new();
    // Other status bodies can contain sensitive vendor content, never load them.
    if matches!(status, 200 | 403) {
        let oversize = || if status == 403 { Receipt::Forbidden } else { Receipt::InvalidReading };
        if response.content_length().is_some_and(|n| n > MAX_BODY as u64) { return Err(oversize()); }
        while let Some(chunk) = response.chunk().await.map_err(|_| Receipt::Unavailable)? {
            if chunk.len() > MAX_BODY - body.len() { return Err(oversize()); }
            body.extend_from_slice(&chunk);
        }
    }
    Ok(Wire { status, body, retry_after_seconds: retry })
}
async fn approved_probe<F>(
    before: &GoVaultBinding,
    approved: bool,
    reload: impl Fn() -> Option<GoVaultBinding>,
    resolve: impl FnOnce(&GoVaultBinding) -> Option<String>,
    transport: impl FnOnce(reqwest::Client, Request) -> F,
    clock: impl FnOnce() -> Option<u64>,
) -> Receipt
where F: Future<Output = Result<Wire, Receipt>>,
{
    if !approved { return Receipt::Canceled; }
    let current = || reload().filter(|r| r.id == before.id && r.revision == before.revision);
    let Some(binding) = current() else { return Receipt::BindingChanged; };
    let Some(key) = resolve(&binding) else { return Receipt::MissingKey; };
    let client = match client() { Ok(c) => c, Err(e) => return e };
    let request = match request(&client, &key) { Ok(r) => r, Err(e) => return e };
    drop(key);
    if current().is_none() { return Receipt::BindingChanged; }
    let response = match transport(client, request).await { Ok(r) => r, Err(e) => return e };
    if current().is_none() { return Receipt::BindingChanged; }
    let Some(now) = clock() else { return Receipt::Unavailable; };
    receipt(response, now)
}

#[tauri::command]
pub(crate) async fn probe_opencode_go_usage(app: AppHandle, webview: WebviewWindow, vault_id: String) -> Receipt {
    if webview.label() != "main" { return Receipt::Ineligible; }
    let Some(before) = read_go_vault_binding(&app, &vault_id) else { return Receipt::Ineligible; };
    if IN_FLIGHT.compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire).is_err() {
        return Receipt::Busy;
    }
    let _guard = InFlight;
    let dialog = app.clone();
    let caption = format!("{} ({})", before.label, before.id);
    // Decrypt only after this native confirmation (never renderer authorization).
    let approved = tauri::async_runtime::spawn_blocking(move ||
        dialog.dialog().message(format!(
            "查询此凭据的 OpenCode Go 用量？仅查询 opencode.ai，不发送模型请求。\nCheck this Vault's Go usage at opencode.ai? No model request will be sent.\n\n{caption}"
        )).title("SlimeMold · OpenCode Go").buttons(MessageDialogButtons::OkCancel).blocking_show()
    ).await.unwrap_or(false);
    approved_probe(&before, approved, || read_go_vault_binding(&app, &vault_id),
        |b| resolve_go_vault_key(&app, b), send,
        || SystemTime::now().duration_since(UNIX_EPOCH).ok()?.as_millis().try_into().ok()
    ).await
}

#[cfg(test)]
#[path = "opencode_usage_tests.rs"]
mod tests;
