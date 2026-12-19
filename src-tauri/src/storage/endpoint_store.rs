//! Endpoint and vault storage authority.
//!
//! This module owns AppData endpoint/vault persistence and AES-GCM API-key
//! encryption. Generic OS-keyring credentials remain in `credentials`.

use std::{fs, io::Read};
use std::path::PathBuf;
use tauri::{AppHandle, Manager};

use super::KEYRING_SERVICE;

/* ---------------- API 接入点（AppData 本地 JSON 文件存储） ---------------- */
// 说明：此前接入点索引存于系统密钥库（keyring），但在 Windows Credential Manager 上
// 出现「写入成功、随即读取为 0」的 (service,user) 读写不一致问题，且无下划线键名仍不可靠。
// 故改为写入 AppData 目录下的 endpoints.json 文件：读写确定性 100%，不依赖 OS 密钥库行为。
// 纯 apiKey 仍单独存入 keyring（每条凭据独立），由其提供 OS 级保护；接入点列表（含 baseUrl 等）落盘文件。

/// 取得接入点存储文件路径：<AppData>/com.slimemold/endpoints.json
fn ep_file_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("获取 AppData 目录失败: {e}"))?;
    fs::create_dir_all(&dir).map_err(|e| format!("创建 AppData 目录失败: {e}"))?;
    Ok(dir.join("endpoints.json"))
}

/// 读出接入点存储（Vec<(name, value)>）。
fn read_ep_store(app: &AppHandle) -> Vec<(String, String)> {
    let path = match ep_file_path(app) {
        Ok(p) => p,
        Err(_) => return Vec::new(),
    };
    match fs::read_to_string(&path) {
        Ok(s) if !s.trim().is_empty() => {
            serde_json::from_str::<Vec<(String, String)>>(&s).unwrap_or_default()
        }
        _ => Vec::new(),
    }
}

/// 写回接入点存储。
fn write_ep_store(app: &AppHandle, list: &[(String, String)]) -> Result<(), String> {
    let path = ep_file_path(app)?;
    let json = serde_json::to_string_pretty(list).unwrap_or_else(|_| "[]".to_string());
    fs::write(&path, json).map_err(|e| format!("写入接入点文件失败: {e}"))
}

/// 存一条 API 接入点整条（含 apiKey，落盘时加密为密文）。
#[tauri::command]
pub(crate) fn save_endpoint(app: AppHandle, key: String, value: String) -> Result<(), String> {
    let k = key.trim().to_string();
    if k.is_empty() {
        return Err("接入点键非法".into());
    }
    // 解析 value，提取明文 apiKey 并加密，写回 value 的 apiKey 字段（密文）
    let mut v: serde_json::Value =
        serde_json::from_str(&value).map_err(|e| format!("接入点数据解析失败: {e}"))?;
    if let Some(plain) = v.get("apiKey").and_then(|x| x.as_str()) {
        if !plain.is_empty() {
            let enc = encrypt_api_key(&app, plain)?;
            v["apiKey"] = serde_json::Value::String(enc);
        }
    }
    let stored = serde_json::to_string(&v).map_err(|e| format!("序列化失败: {e}"))?;
    let mut list = read_ep_store(&app);
    if let Some(pos) = list.iter().position(|(name, _)| name == &k) {
        list[pos].1 = stored.clone();
    } else {
        list.push((k.clone(), stored.clone()));
    }
    write_ep_store(&app, &list)?;
    eprintln!("[ep] save_endpoint ok: key={k} total={}", list.len());
    Ok(())
}

/// 读一条 API 接入点整条（apiKey 字段已解密为明文）；不存在返回 Ok(None)。
#[tauri::command]
pub(crate) fn load_endpoint(app: AppHandle, key: String) -> Result<Option<String>, String> {
    let list = read_ep_store(&app);
    let found = list
        .into_iter()
        .find(|(name, _)| name == &key)
        .map(|(_, v)| v);
    Ok(found.map(|v| decrypt_api_key_in_json(&app, &v)))
}

/// 删一条 API 接入点。
#[tauri::command]
pub(crate) fn delete_endpoint(app: AppHandle, key: String) -> Result<(), String> {
    let k = key.trim().to_string();
    let mut list = read_ep_store(&app);
    list.retain(|(name, _)| name != &k);
    write_ep_store(&app, &list)?;
    let _ = keyring::Entry::new(KEYRING_SERVICE, &k).and_then(|e| e.delete_credential());
    Ok(())
}

/// 把接入点 JSON 中密文 apiKey 解密回明文（供前端/智能体使用）。
fn decrypt_api_key_in_json(app: &AppHandle, json: &str) -> String {
    match serde_json::from_str::<serde_json::Value>(json) {
        Ok(mut v) => {
            if let Some(enc) = v.get("apiKey").and_then(|x| x.as_str()) {
                if let Some(plain) = decrypt_api_key(app, enc) {
                    v["apiKey"] = serde_json::Value::String(plain);
                }
            }
            serde_json::to_string(&v).unwrap_or_else(|_| json.to_string())
        }
        Err(_) => json.to_string(),
    }
}

/// 枚举全部 API 接入点元数据（**不返回明文 apiKey**）。
/// 安全边界（2026-08-09 P1）：前端只需要 name/protocol/baseUrl 等元数据来展示与选择，
/// 明文 Key 一律按需经 `load_endpoint` 单条取回，避免把全部密钥批量暴露给 WebView 内存。
#[tauri::command]
pub(crate) fn list_endpoints_raw(app: AppHandle) -> Result<Vec<String>, String> {
    let list = read_ep_store(&app);
    eprintln!("[ep] list_endpoints_raw count={}", list.len());
    Ok(list
        .into_iter()
        .map(|(_, v)| strip_endpoint_api_key(&v))
        .collect())
}

/* ---------------- Vault（自动分组密钥库，2026-08-09） ----------------
 * 用户在 UI 只填 key + label + baseUrl，id 由前端自动生成（UUID）、vendor 由前端按
 * baseUrl 域名自动推断；Rust 侧负责加密存储与按需取回，不把明文 key 批量返回 WebView。
 * 复用 endpoints.json 同一文件（结构性升级，旧 Endpoint 由前端一次性迁移）。
 */

/// 存一条 Vault（key = vaultId，value 含 apiKey 密文 + label/vendor/baseUrl/models 元数据）。
/// 复用 encrypt_api_key 加密明文 apiKey。返回 ()。
#[tauri::command]
pub(crate) fn save_vault(app: AppHandle, key: String, value: String) -> Result<(), String> {
    let k = key.trim().to_string();
    if k.is_empty() {
        return Err("vault 键非法".into());
    }
    let mut v: serde_json::Value =
        serde_json::from_str(&value).map_err(|e| format!("vault 数据解析失败: {e}"))?;
    if let Some(plain) = v.get("apiKey").and_then(|x| x.as_str()) {
        if !plain.is_empty() {
            let enc = encrypt_api_key(&app, plain)?;
            v["apiKey"] = serde_json::Value::String(enc);
        }
    }
    let stored = serde_json::to_string(&v).map_err(|e| format!("序列化失败: {e}"))?;
    let mut list = read_ep_store(&app);
    if let Some(pos) = list.iter().position(|(name, _)| name == &k) {
        list[pos].1 = stored.clone();
    } else {
        list.push((k.clone(), stored.clone()));
    }
    write_ep_store(&app, &list)?;
    eprintln!("[vault] save_vault ok: id={k} total={}", list.len());
    Ok(())
}

/// 枚举全部 Vault 元数据（剥离 apiKey，仅返回 id/label/vendor/baseUrl/protocol/models）。
#[tauri::command]
pub(crate) fn list_vaults(app: AppHandle) -> Result<Vec<String>, String> {
    let list = read_ep_store(&app);
    eprintln!("[vault] list_vaults count={}", list.len());
    Ok(list
        .into_iter()
        .map(|(_, v)| strip_endpoint_api_key(&v))
        .collect())
}

/// 按 vaultId 读取单个 Vault 的明文 apiKey（含元数据）。不存在返回 Ok(None)。
#[tauri::command]
pub(crate) fn load_vault_key(app: AppHandle, key: String) -> Result<Option<String>, String> {
    let list = read_ep_store(&app);
    let found = list
        .into_iter()
        .find(|(name, _)| name == &key)
        .map(|(_, v)| v);
    eprintln!(
        "[vault] load_vault_key id={} hit={}",
        &key,
        if found.is_some() { "true" } else { "false" }
    );
    let raw = found.map(|v| decrypt_api_key_in_json(&app, &v));
    Ok(raw)
}

/// 删除一个 Vault。
#[tauri::command]
pub(crate) fn delete_vault(app: AppHandle, key: String) -> Result<(), String> {
    let k = key.trim().to_string();
    let mut list = read_ep_store(&app);
    list.retain(|(name, _)| name != &k);
    write_ep_store(&app, &list)?;
    let _ = keyring::Entry::new(KEYRING_SERVICE, &k).and_then(|e| e.delete_credential());
    Ok(())
}

/// 解析接入点 JSON，删除 apiKey 字段后返回（不清零字段、不持有明文）。
fn strip_endpoint_api_key(json: &str) -> String {
    match serde_json::from_str::<serde_json::Value>(json) {
        Ok(mut v) => {
            if let serde_json::Value::Object(ref mut map) = v {
                map.remove("apiKey");
            }
            serde_json::to_string(&v).unwrap_or_else(|_| "{}".to_string())
        }
        Err(_) => "{}".to_string(),
    }
}

/// Encrypted-record scope for the one-purpose OpenCode Go usage probe. This is
/// not serializable, does not contain plaintext credentials, and is host-only.
pub(crate) struct GoVaultBinding {
    pub(crate) id: String,
    pub(crate) label: String,
    pub(crate) revision: [u8; 32],
    encrypted: String,
}

fn read_bounded(path: &std::path::Path, max: usize) -> Option<String> {
    let mut bytes = Vec::new();
    fs::File::open(path).ok()?.take((max + 1) as u64).read_to_end(&mut bytes).ok()?;
    if bytes.len() > max {
        return None;
    }
    String::from_utf8(bytes).ok()
}

pub(crate) fn read_go_vault_binding(app: &AppHandle, id: &str) -> Option<GoVaultBinding> {
    // No legacy fallback and no creates/repairs when the user asks to read usage.
    let dir = app.path().app_data_dir().ok()?;
    let json = read_bounded(&dir.join("endpoints.json"), 2 * 1024 * 1024)?;
    parse_go_vault_binding(&json, id)
}

pub(crate) fn parse_go_vault_binding(json: &str, id: &str) -> Option<GoVaultBinding> {
    use sha2::{Digest, Sha256};
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct ProbeVault {
        id: String,
        label: String,
        base_url: String,
        protocol: String,
        api_key: String,
    }
    if !id.starts_with("vault-") || id.len() <= 6 || id.len() > 96
        || !id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') {
        return None;
    }
    let items: Vec<(String, String)> = serde_json::from_str(json).ok()?;
    let mut selected = items.iter().filter(|(name, _)| name == id);
    let (_, raw) = selected.next()?;
    if selected.next().is_some() {
        return None;
    }
    let record: ProbeVault = serde_json::from_str(raw).ok()?;
    // Existing Foyer Chat Completions is the sole supported exact Go channel.
    const BASE: &str = "https://opencode.ai/inference/go/openai/v1";
    if record.id != id || record.protocol != "openai" ||
        (record.base_url != BASE && record.base_url.strip_suffix('/') != Some(BASE)) {
        return None;
    }
    // Require a canonical nonempty AES-GCM record. A value shaped like
    // ciphertext must NOT be forwarded if authenticated decryption fails.
    let bytes = base64_decode(&record.api_key).ok()?;
    if !(29..=1024).contains(&bytes.len()) || base64_encode(&bytes) != record.api_key {
        return None;
    }
    let label = record.label.chars()
        .filter(|c| !c.is_control() && !matches!(*c, '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}'))
        .take(60).collect();
    Some(GoVaultBinding {
        id: record.id, label, revision: Sha256::digest(raw.as_bytes()).into(), encrypted: record.api_key,
    })
}

pub(crate) fn resolve_go_vault_key(app: &AppHandle, binding: &GoVaultBinding) -> Option<String> {
    let dir = app.path().app_data_dir().ok()?;
    let existing = read_bounded(&dir.join("master.key"), 256)?;
    let trimmed = existing.trim();
    let bytes = base64_decode(trimmed).ok()?;
    if base64_encode(&bytes) != trimmed {
        return None;
    }
    let master: [u8; 32] = bytes.try_into().ok()?;
    decrypt_api_key_with_material(&binding.encrypted, &master)
}

/* ---------------- 接入点 apiKey 加密（AES-GCM，主密钥存于密钥库） ---------------- */
// endpoints.json 落盘时 apiKey 以密文存储，避免明文泄露；运行时按 name 解密取回。
const MASTER_KEY_ENTRY: &str = "___sm_master_key___";

/// 主密钥持久化到 AppData/com.slimemold/master.key 文件。
/// 2026-08-09 修复：原存于 keyring，但 Windows keyring 存在 (service,user) 读写不一致问题，
/// 导致首次生成后读回不同 key → 加解密错乱（apiKey 解密失败返回密文）。
/// 改为落文件可稳定读回；文件位于 AppData 且非随工作流导出，可接受。
fn master_key_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("获取 AppData 目录失败: {e}"))?;
    fs::create_dir_all(&dir).map_err(|e| format!("创建 AppData 目录失败: {e}"))?;
    Ok(dir.join("master.key"))
}

fn get_master_key(app: &AppHandle) -> Result<[u8; 32], String> {
    let path = master_key_path(app)?;
    // 优先从文件读既有主密钥
    if let Ok(b64) = fs::read_to_string(&path) {
        let b64 = b64.trim();
        if let Ok(bytes) = base64_decode(b64) {
            if bytes.len() == 32 {
                let mut k = [0u8; 32];
                k.copy_from_slice(&bytes);
                return Ok(k);
            }
        }
    }
    // 兼容：从 keyring 读旧主密钥（若存在）
    if let Ok(entry) = keyring::Entry::new(KEYRING_SERVICE, MASTER_KEY_ENTRY) {
        if let Ok(b64) = entry.get_password() {
            if let Ok(bytes) = base64_decode(&b64) {
                if bytes.len() == 32 {
                    let mut k = [0u8; 32];
                    k.copy_from_slice(&bytes);
                    return Ok(k);
                }
            }
        }
    }
    // 否则生成并写入文件
    let mut k = [0u8; 32];
    rand::RngCore::fill_bytes(&mut rand::thread_rng(), &mut k);
    let b64 = base64_encode(&k);
    fs::write(&path, &b64).map_err(|e| format!("写入主密钥文件失败: {e}"))?;
    Ok(k)
}

/// 加密明文 apiKey → "nonce(12B).ciphertext" 的 base64 串。
fn encrypt_api_key(app: &AppHandle, plain: &str) -> Result<String, String> {
    use aes_gcm::aead::Aead;
    use aes_gcm::{Aes256Gcm, KeyInit, Nonce};
    let key = get_master_key(app)?;
    let cipher = Aes256Gcm::new(&key.into());
    let mut nonce_bytes = [0u8; 12];
    rand::RngCore::fill_bytes(&mut rand::thread_rng(), &mut nonce_bytes);
    let nonce = Nonce::from_slice(&nonce_bytes);
    let ct = cipher
        .encrypt(nonce, plain.as_bytes())
        .map_err(|e| format!("加密 apiKey 失败: {e}"))?;
    let mut buf = nonce_bytes.to_vec();
    buf.extend_from_slice(&ct);
    Ok(base64_encode(&buf))
}

/// 解密经 encrypt_api_key 得到的密文 → 明文；失败返回 None。
fn decrypt_api_key(app: &AppHandle, b64: &str) -> Option<String> {
    let bytes = base64_decode(b64).ok()?;
    if bytes.len() < 12 {
        return None;
    }
    let key = get_master_key(app).ok()?;
    decrypt_api_key_bytes(&bytes, &key)
}

fn decrypt_api_key_with_material(b64: &str, key: &[u8; 32]) -> Option<String> {
    decrypt_api_key_bytes(&base64_decode(b64).ok()?, key)
}

fn decrypt_api_key_bytes(bytes: &[u8], key: &[u8; 32]) -> Option<String> {
    use aes_gcm::aead::Aead;
    use aes_gcm::{Aes256Gcm, KeyInit, Nonce};
    if bytes.len() < 12 {
        return None;
    }
    let cipher = Aes256Gcm::new(key.into());
    let (nonce_raw, ct) = bytes.split_at(12);
    let nonce = Nonce::from_slice(nonce_raw);
    let pt = cipher.decrypt(nonce, ct).ok()?;
    String::from_utf8(pt).ok()
}

// 简易 base64（避免引入额外 crate）
pub(crate) fn base64_encode(input: &[u8]) -> String {
    const CHARS: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::new();
    for chunk in input.chunks(3) {
        let b = [
            chunk[0],
            *chunk.get(1).unwrap_or(&0),
            *chunk.get(2).unwrap_or(&0),
        ];
        let n = ((b[0] as u32) << 16) | ((b[1] as u32) << 8) | (b[2] as u32);
        out.push(CHARS[((n >> 18) & 63) as usize] as char);
        out.push(CHARS[((n >> 12) & 63) as usize] as char);
        if chunk.len() > 1 {
            out.push(CHARS[((n >> 6) & 63) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(CHARS[(n & 63) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

pub(crate) fn base64_decode(input: &str) -> Result<Vec<u8>, String> {
    let mut buf = Vec::new();
    let mut acc: u32 = 0;
    let mut bits = 0;
    for c in input.chars() {
        if c == '=' {
            break;
        }
        let v = match c {
            'A'..='Z' => c as u32 - 'A' as u32,
            'a'..='z' => c as u32 - 'a' as u32 + 26,
            '0'..='9' => c as u32 - '0' as u32 + 52,
            '+' => 62,
            '/' => 63,
            _ => continue,
        };
        acc = (acc << 6) | v;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            buf.push((acc >> bits) as u8);
        }
    }
    Ok(buf)
}

#[cfg(test)]
mod tests {
    use super::{base64_decode, base64_encode};

    #[test]
    fn base64_roundtrip() {
        let raw = b"sk-test-1234567890abcdef"; // 24 字节 → 32 字符
        let b64 = base64_encode(raw);
        assert_eq!(base64_decode(&b64).unwrap(), raw, "base64 往返应一致");
        assert_eq!(b64.len(), 32);
        let raw2 = b"hello world";
        let b64_2 = base64_encode(raw2);
        assert_eq!(base64_decode(&b64_2).unwrap(), raw2);
    }

    #[test]
    fn aes_gcm_roundtrip_same_key() {
        let plain = "sk-test-deepseek-abcdefghijklmnopqrstuvwxyz";
        let key = aes_gcm::Aes256Gcm::new_from_slice(&[7u8; 32]).unwrap();
        use aes_gcm::aead::Aead;
        use aes_gcm::{KeyInit, Nonce};
        let mut nonce_bytes = [0u8; 12];
        rand::RngCore::fill_bytes(&mut rand::thread_rng(), &mut nonce_bytes);
        let nonce = Nonce::from_slice(&nonce_bytes);
        let ct = key.encrypt(nonce, plain.as_bytes()).unwrap();
        let mut buf = nonce_bytes.to_vec();
        buf.extend_from_slice(&ct);
        let b64 = base64_encode(&buf);
        let bytes = base64_decode(&b64).unwrap();
        let (nonce_raw, ct_bytes) = bytes.split_at(12);
        let pt = key.decrypt(Nonce::from_slice(nonce_raw), ct_bytes).unwrap();
        assert_eq!(
            String::from_utf8(pt).unwrap(),
            plain,
            "AES-GCM 往返应还原明文"
        );
        let id = "vault-synthetic";
        let row = serde_json::json!({
            "id": id, "label": "fixture only", "protocol": "openai",
            "baseUrl": "https://opencode.ai/inference/go/openai/v1", "apiKey": b64
        }).to_string();
        let store = serde_json::json!([[id, row]]).to_string();
        let record = super::parse_go_vault_binding(&store, id).unwrap();
        assert_eq!(
            super::decrypt_api_key_with_material(&record.encrypted, &[7u8; 32]).as_deref(),
            Some(plain)
        );
        assert_eq!(super::decrypt_api_key_with_material(&record.encrypted, &[8u8; 32]), None);
    }
}
