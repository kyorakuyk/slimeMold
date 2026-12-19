use super::*;
use crate::endpoint_store::{base64_encode, parse_go_vault_binding};
use serde_json::json;
use std::cell::Cell;

const ID: &str = "vault-synthetic";
const BASE: &str = "https://opencode.ai/inference/go/openai/v1";
const KEY: &str = "oc_sk_fixture-labeled-never-send";
const NOW: u64 = 1_792_800_000_000;

fn raw_for(origin: &str, label: &str) -> String {
    json!({ "id": ID, "label": label, "baseUrl": origin, "protocol": "openai", "apiKey": base64_encode(&[9; 32]) }).to_string()
}
fn binding(label: &str) -> Option<GoVaultBinding> {
    parse_go_vault_binding(&json!([[ID, raw_for(BASE, label)]]).to_string(), ID)
}
fn sample() -> Vec<u8> {
    let mut day = "2027-01-31T00:00:00.000Z";
    if utc_ms(day).unwrap() < NOW { day = "2028-01-31T00:00:00.000Z"; }
    json!({
        "usage": {
            "rolling": { "status": "ok", "percent": 25, "resetsAt": day },
            "weekly": { "status": "rate-limited", "percent": 100, "resetsAt": day },
            "monthly": { "status": "ok", "percent": 0, "resetsAt": day }
        },
        "untrusted": "remote-body-private"
    }).to_string().into_bytes()
}
fn wire(status: u16, body: &[u8]) -> Wire {
    Wire { status, body: body.to_vec(), retry_after_seconds: None }
}

#[test]
fn only_canonical_openai_go_records_are_eligible() {
    for base in ["http://opencode.ai/inference/go/openai/v1",
        "https://opencode.ai/inference/openai/v1", "https://opencode.ai.evil.test/inference/go/openai/v1",
        "https://opencode.ai/inference/go/openai/v1?a=b", "https://sample@opencode.ai/inference/go/openai/v1",
        "https://opencode.ai/inference/go/openai/%76%31", "https://opencode.ai/inference/go/openai/v1/#test"] {
        assert!(parse_go_vault_binding(&json!([[ID, raw_for(base, "sample")]]).to_string(), ID).is_none(), "{base}");
    }
    let row = raw_for(BASE, "sandbox");
    assert!(parse_go_vault_binding(&json!([[ID, row], [ID, row]]).to_string(), ID).is_none());
    assert!(parse_go_vault_binding(&json!([[ID, row]]).to_string(), "vault-other").is_none());
    assert!(binding("sandbox").is_some());
}
#[test]
fn canceled_or_changed_card_does_not_resolve_or_fetch() {
    let origin = binding("sandbox").unwrap();
    let none = |_: &GoVaultBinding| panic!("must not resolve");
    let no_send = |_, _| async { panic!("must not transport") };
    let f = tauri::async_runtime::block_on(approved_probe(&origin, false, || binding("sandbox"), none, no_send, || Some(NOW)));
    assert_eq!(f, Receipt::Canceled);
    let f = tauri::async_runtime::block_on(approved_probe(&origin, true, || binding("changed"), none, no_send, || Some(NOW)));
    assert_eq!(f, Receipt::BindingChanged);
}
#[test]
fn one_explicit_probe_uses_exact_get_with_sensitive_dummy_key_and_no_body() {
    let origin = binding("sandbox").unwrap();
    let calls = Cell::new(0);
    let out = tauri::async_runtime::block_on(approved_probe(&origin, true, || binding("sandbox"),
        |_| Some(KEY.to_owned()), |_, req| {
            calls.set(calls.get() + 1);
            assert_eq!(req.url().as_str(), URL);
            assert_eq!(req.method(), reqwest::Method::GET);
            let auth = &req.headers()[header::AUTHORIZATION];
            assert_eq!(auth.to_str().unwrap(), format!("Bearer {KEY}"));
            assert!(auth.is_sensitive());
            assert!(req.body().is_none());
            assert!(req.headers().get(header::COOKIE).is_none());
            async { Ok(wire(200, &sample())) }
        }, || Some(NOW)));
    assert_eq!(calls.get(), 1);
    let serialized = serde_json::to_string(&out).unwrap();
    assert!(!serialized.contains(KEY) && !serialized.contains("remote-body-private") && !serialized.contains(ID));
    let Receipt::Ok {source, valid_until_ms, windows, ..} = out else { panic!("{serialized}"); };
    assert_eq!(source, "opencode-go-official-usage");
    assert_eq!(valid_until_ms, NOW + 120_000);
    assert_eq!(windows.map(|v| v.remaining_percent), [75, 0, 100]);
}
#[test]
fn missing_or_malformed_resolved_credential_does_not_fetch() {
    let origin = binding("sandbox").unwrap();
    for key in [None, Some("dummy\r\nLeak: false".to_owned())] {
        let result = tauri::async_runtime::block_on(approved_probe(&origin, true, || binding("sandbox"), |_| key,
            |_, _| async { panic!("must not transport") }, || Some(NOW)));
        assert_eq!(result, Receipt::MissingKey);
    }
}
#[test]
fn suppresses_response_from_old_revision() {
    let origin = binding("sandbox").unwrap();
    let revision_reads = Cell::new(0);
    let result = tauri::async_runtime::block_on(approved_probe(&origin, true,
        || { let n = revision_reads.get() + 1; revision_reads.set(n); binding(if n < 3 { "sandbox" } else { "changed" }) },
        |_| Some(KEY.to_owned()), |_, _| async { Ok(wire(200, &sample())) }, || Some(NOW)));
    assert_eq!(result, Receipt::BindingChanged);
}
#[test]
fn classifies_statuses_without_echoing_sensitive_vendor_errors() {
    assert_eq!(receipt(wire(307, b"secret"), NOW), Receipt::RedirectBlocked);
    assert_eq!(receipt(wire(401, b"secret"), NOW), Receipt::Unauthorized);
    assert_eq!(receipt(wire(403, br#"{"error":{"type":"EntitlementError","message":"private"}}"#), NOW), Receipt::Unentitled);
    assert_eq!(receipt(wire(403, b"other"), NOW), Receipt::Forbidden);
    assert_eq!(receipt(Wire { status: 429, body: b"private".to_vec(), retry_after_seconds: Some(70) }, NOW),
        Receipt::RateLimited { retry_after_seconds: Some(70) });
    assert_eq!(receipt(wire(502, b"private"), NOW), Receipt::Unavailable);
}
#[test]
fn stale_partial_oversize_and_inconsistent_meter_fail_closed() {
    assert_eq!(receipt(wire(200, &sample()), utc_ms("2099-01-01T00:00:00Z").unwrap()), Receipt::InvalidReading);
    assert_eq!(receipt(wire(200, &vec![0; MAX_BODY + 1]), NOW), Receipt::InvalidReading);
    assert_eq!(receipt(wire(200, br#"{"usage":{}}"#), NOW), Receipt::InvalidReading);
    let mut wrong: serde_json::Value = serde_json::from_slice(&sample()).unwrap();
    wrong["usage"]["weekly"]["percent"] = 99.into();
    assert_eq!(receipt(wire(200, &serde_json::to_vec(&wrong).unwrap()), NOW), Receipt::InvalidReading);
}
#[test]
fn utc_parser_handles_dates_and_rejects_overflow() {
    assert_eq!(utc_ms("1970-01-01T00:00:00.1Z"), Some(100));
    assert_eq!(utc_ms("1970-01-01T00:00:00.123456789Z"), Some(123));
    assert_eq!(utc_ms("2026-12-15T08:00:00Z"), Some(1_797_321_600_000));
    assert!(utc_ms("2000-02-29T00:00:00.000Z").is_some());
    for date in ["2100-02-29T00:00:00Z", "2027-01-01T24:00:00Z", "1970-00-01T00:00:00Z",
        "2027-01-01T00:00:00.Z", "2027-01-01T00:00:00+00:00", "2027-01-01T00:00:00.00000X"] {
        assert_eq!(utc_ms(date), None);
    }
}
