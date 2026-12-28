//! Write-only API key storage.
//!
//! Keys live in `credentials.json` next to `settings.json`:
//! - On Unix, temp files are created atomically with mode `0600` (never
//!   world-readable) and replaced via `rename`.
//! - On Windows, key payloads are encrypted at rest with per-user DPAPI
//!   (`CryptProtectData`) and replaced atomically via `MoveFileExW`.
//!
//! Provider settings keep only the provider ID; the UI never receives a saved
//! key back.

use std::collections::{BTreeMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

const CREDENTIALS_VERSION_PLAIN: u32 = 1;
#[cfg(windows)]
const CREDENTIALS_VERSION_DPAPI: u32 = 2;
#[cfg(any(windows, test))]
const ENCODING_DPAPI_HEX: &str = "dpapi-hex";

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

fn default_version() -> u32 {
    CREDENTIALS_VERSION_PLAIN
}

#[derive(Debug, Serialize, Deserialize)]
struct CredentialsFile {
    #[serde(default = "default_version")]
    version: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    encoding: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    ciphertext: Option<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    keys: BTreeMap<String, String>,
}

#[derive(Clone)]
pub struct CredentialStore {
    path: PathBuf,
    keys: BTreeMap<String, String>,
}

impl CredentialStore {
    /// Load keys, backing up a corrupt file before starting with an empty store
    /// so a later save never destroys the unreadable original.
    pub fn load(path: PathBuf) -> Self {
        let keys = match fs::read_to_string(&path) {
            Ok(raw) => match decode_credentials_file(&raw) {
                Ok(keys) => keys,
                Err(error) => {
                    backup_corrupt_file(&path);
                    tracing::warn!(
                        path = %path.display(),
                        %error,
                        "invalid credentials file; backed up and starting with no keys"
                    );
                    BTreeMap::new()
                }
            },
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => BTreeMap::new(),
            Err(error) => {
                tracing::warn!(
                    path = %path.display(),
                    %error,
                    "cannot read credentials; starting with no keys"
                );
                BTreeMap::new()
            }
        };

        Self { path, keys }
    }

    pub fn get(&self, provider_id: &str) -> Option<String> {
        self.keys.get(provider_id).cloned()
    }

    pub fn has(&self, provider_id: &str) -> bool {
        self.keys
            .get(provider_id)
            .map(|key| !key.trim().is_empty())
            .unwrap_or(false)
    }

    /// Set a key; empty values remove the entry.
    pub fn set(&mut self, provider_id: &str, key: String) {
        let key = key.trim().to_string();
        if key.is_empty() {
            self.keys.remove(provider_id);
        } else {
            self.keys.insert(provider_id.to_string(), key);
        }
    }

    pub fn remove(&mut self, provider_id: &str) {
        self.keys.remove(provider_id);
    }

    pub fn retain(&mut self, provider_ids: &HashSet<String>) {
        self.keys.retain(|id, _| provider_ids.contains(id));
    }

    #[cfg(test)]
    pub fn keys(&self) -> &BTreeMap<String, String> {
        &self.keys
    }

    pub fn persist(&self) -> Result<(), String> {
        let payload = encode_credentials_file(&self.keys)?;
        let raw =
            serde_json::to_string_pretty(&payload).map_err(|e| format!("序列化凭据失败: {e}"))?;
        write_private_atomic(&self.path, raw.as_bytes())
    }
}

#[cfg(not(windows))]
fn encode_credentials_file(keys: &BTreeMap<String, String>) -> Result<CredentialsFile, String> {
    Ok(CredentialsFile {
        version: CREDENTIALS_VERSION_PLAIN,
        encoding: None,
        ciphertext: None,
        keys: keys.clone(),
    })
}

#[cfg(windows)]
fn encode_credentials_file(keys: &BTreeMap<String, String>) -> Result<CredentialsFile, String> {
    let plaintext = serde_json::to_vec(keys).map_err(|e| format!("序列化凭据失败: {e}"))?;
    let encrypted = dpapi_protect(&plaintext)?;
    Ok(CredentialsFile {
        version: CREDENTIALS_VERSION_DPAPI,
        encoding: Some(ENCODING_DPAPI_HEX.to_string()),
        ciphertext: Some(encode_hex(&encrypted)),
        keys: BTreeMap::new(),
    })
}

fn decode_credentials_file(raw: &str) -> Result<BTreeMap<String, String>, String> {
    let file: CredentialsFile = serde_json::from_str(raw).map_err(|e| e.to_string())?;

    match file.encoding.as_deref() {
        None => Ok(file.keys),
        #[cfg(windows)]
        Some(ENCODING_DPAPI_HEX) => {
            let ciphertext_hex = file
                .ciphertext
                .as_deref()
                .ok_or_else(|| "missing ciphertext".to_string())?;
            let ciphertext = decode_hex(ciphertext_hex)?;
            let plaintext = dpapi_unprotect(&ciphertext)?;
            serde_json::from_slice::<BTreeMap<String, String>>(&plaintext)
                .map_err(|e| format!("failed to parse decrypted credentials: {e}"))
        }
        Some(other) => Err(format!("unsupported credentials encoding: {other}")),
    }
}

/// Write `bytes` to `path` atomically with restricted permissions from creation.
///
/// Creates parent directories if missing, writes to a unique temp file with
/// `create_new(true)` (and mode `0600` on Unix), flushes with `sync_all`, and
/// atomically replaces `path`.
pub(crate) fn write_private_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent()
        && !parent.as_os_str().is_empty()
    {
        ensure_private_dir(parent)?;
    }

    let temp = unique_temp_path(path);
    let write_result = (|| -> std::io::Result<()> {
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }

        let mut file = options.open(&temp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        Ok(())
    })();

    if let Err(error) = write_result {
        let _ = fs::remove_file(&temp);
        return Err(format!("写入文件失败: {error}"));
    }

    if let Err(error) = set_private_permissions(&temp) {
        let _ = fs::remove_file(&temp);
        return Err(error);
    }

    if let Err(error) = replace_file_atomic(&temp, path) {
        let _ = fs::remove_file(&temp);
        return Err(format!("保存文件失败: {error}"));
    }

    Ok(())
}

/// Preserve an unreadable/corrupt file alongside `path` with private
/// permissions before the caller resets to defaults.
pub(crate) fn backup_corrupt_file(path: &Path) -> Option<PathBuf> {
    let bytes = fs::read(path).ok()?;
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("config");
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let seq = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let backup = path.with_file_name(format!("{file_name}.corrupt.{ts}.{seq}"));

    match write_private_atomic(&backup, &bytes) {
        Ok(()) => Some(backup),
        Err(error) => {
            tracing::warn!(
                path = %path.display(),
                backup = %backup.display(),
                %error,
                "failed to back up corrupt file"
            );
            None
        }
    }
}

fn ensure_private_dir(dir: &Path) -> Result<(), String> {
    let existed = dir.exists();
    fs::create_dir_all(dir).map_err(|e| format!("创建配置目录失败: {e}"))?;

    #[cfg(unix)]
    if !existed {
        use std::os::unix::fs::PermissionsExt;
        if let Ok(meta) = fs::metadata(dir) {
            let mut perms = meta.permissions();
            perms.set_mode(0o700);
            let _ = fs::set_permissions(dir, perms);
        }
    }

    #[cfg(not(unix))]
    let _ = existed;

    Ok(())
}

fn unique_temp_path(path: &Path) -> PathBuf {
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("file");
    let seq = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    path.with_file_name(format!(".{file_name}.{}.{seq}.tmp", std::process::id()))
}

#[cfg(unix)]
pub(crate) fn set_private_permissions(path: &Path) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;

    let mut permissions = fs::metadata(path)
        .map_err(|e| format!("读取文件权限失败: {e}"))?
        .permissions();
    permissions.set_mode(0o600);
    fs::set_permissions(path, permissions).map_err(|e| format!("设置文件权限失败: {e}"))
}

#[cfg(not(unix))]
pub(crate) fn set_private_permissions(_path: &Path) -> Result<(), String> {
    Ok(())
}

#[cfg(not(windows))]
fn replace_file_atomic(from: &Path, to: &Path) -> std::io::Result<()> {
    fs::rename(from, to)
}

#[cfg(windows)]
fn replace_file_atomic(from: &Path, to: &Path) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{
        MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH, MoveFileExW,
    };

    let from_wide: Vec<u16> = from
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let to_wide: Vec<u16> = to
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();

    // SAFETY: Both pointers are valid null-terminated UTF-16 buffers for the
    // duration of the Win32 call.
    let ok = unsafe {
        MoveFileExW(
            from_wide.as_ptr(),
            to_wide.as_ptr(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        )
    };

    if ok == 0 {
        Err(std::io::Error::last_os_error())
    } else {
        Ok(())
    }
}

#[cfg(windows)]
fn dpapi_protect(plaintext: &[u8]) -> Result<Vec<u8>, String> {
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN, CryptProtectData,
    };

    let mut input_buf = plaintext.to_vec();
    let input = CRYPT_INTEGER_BLOB {
        cbData: u32::try_from(input_buf.len())
            .map_err(|_| "凭据内容过大，无法加密".to_string())?,
        pbData: if input_buf.is_empty() {
            std::ptr::null_mut()
        } else {
            input_buf.as_mut_ptr()
        },
    };
    let mut output = CRYPT_INTEGER_BLOB::default();

    // SAFETY: `input` references `input_buf` for the duration of the call and
    // `output` is freed with `LocalFree` below when non-null.
    let ok = unsafe {
        CryptProtectData(
            &input,
            std::ptr::null(),
            std::ptr::null(),
            std::ptr::null(),
            std::ptr::null(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut output,
        )
    };

    if ok == 0 {
        return Err(format!("加密凭据失败: {}", std::io::Error::last_os_error()));
    }

    // SAFETY: On success `CryptProtectData` allocates `output.pbData` of
    // `output.cbData` bytes via `LocalAlloc`.
    let protected = unsafe {
        let slice = if output.pbData.is_null() || output.cbData == 0 {
            &[]
        } else {
            std::slice::from_raw_parts(output.pbData, output.cbData as usize)
        };
        let result = slice.to_vec();
        if !output.pbData.is_null() {
            LocalFree(output.pbData.cast());
        }
        result
    };

    Ok(protected)
}

#[cfg(windows)]
fn dpapi_unprotect(ciphertext: &[u8]) -> Result<Vec<u8>, String> {
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN, CryptUnprotectData,
    };

    let mut input_buf = ciphertext.to_vec();
    let input = CRYPT_INTEGER_BLOB {
        cbData: u32::try_from(input_buf.len())
            .map_err(|_| "凭据密文过大，无法解密".to_string())?,
        pbData: if input_buf.is_empty() {
            std::ptr::null_mut()
        } else {
            input_buf.as_mut_ptr()
        },
    };
    let mut output = CRYPT_INTEGER_BLOB::default();

    // SAFETY: `input` references `input_buf` for the duration of the call and
    // `output` is freed with `LocalFree` below when non-null.
    let ok = unsafe {
        CryptUnprotectData(
            &input,
            std::ptr::null_mut(),
            std::ptr::null(),
            std::ptr::null(),
            std::ptr::null(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut output,
        )
    };

    if ok == 0 {
        return Err(format!("解密凭据失败: {}", std::io::Error::last_os_error()));
    }

    // SAFETY: On success `CryptUnprotectData` allocates `output.pbData` of
    // `output.cbData` bytes via `LocalAlloc`.
    let plaintext = unsafe {
        let slice = if output.pbData.is_null() || output.cbData == 0 {
            &[]
        } else {
            std::slice::from_raw_parts(output.pbData, output.cbData as usize)
        };
        let result = slice.to_vec();
        if !output.pbData.is_null() {
            LocalFree(output.pbData.cast());
        }
        result
    };

    Ok(plaintext)
}

#[cfg(any(windows, test))]
fn encode_hex(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &byte in bytes {
        out.push(HEX[(byte >> 4) as usize] as char);
        out.push(HEX[(byte & 0x0f) as usize] as char);
    }
    out
}

#[cfg(any(windows, test))]
fn decode_hex(hex: &str) -> Result<Vec<u8>, String> {
    let bytes = hex.trim().as_bytes();
    let (pairs, remainder) = bytes.as_chunks::<2>();
    if !remainder.is_empty() {
        return Err("invalid hex length".into());
    }

    let mut out = Vec::with_capacity(pairs.len());
    for [high_byte, low_byte] in pairs {
        let high = hex_nibble(*high_byte)?;
        let low = hex_nibble(*low_byte)?;
        out.push((high << 4) | low);
    }
    Ok(out)
}

#[cfg(any(windows, test))]
fn hex_nibble(byte: u8) -> Result<u8, String> {
    match byte {
        b'0'..=b'9' => Ok(byte - b'0'),
        b'a'..=b'f' => Ok(byte - b'a' + 10),
        b'A'..=b'F' => Ok(byte - b'A' + 10),
        _ => Err("invalid hex character".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_path(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "paperflow-credentials-{}-{name}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("temp dir should be created");
        dir.join("credentials.json")
    }

    #[test]
    fn round_trips_keys() {
        let path = temp_path("roundtrip");
        let mut store = CredentialStore::load(path.clone());

        store.set("deepseek", "  sk-test  ".into());
        store.set("minimax", "sk-mini".into());
        assert!(store.has("deepseek"));
        assert_eq!(store.get("deepseek").as_deref(), Some("sk-test"));

        store.persist().expect("keys should persist");

        let reloaded = CredentialStore::load(path.clone());
        assert_eq!(reloaded.get("deepseek").as_deref(), Some("sk-test"));
        assert_eq!(reloaded.get("minimax").as_deref(), Some("sk-mini"));

        let _ = fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn persist_creates_missing_parent_directory() {
        let dir = std::env::temp_dir().join(format!(
            "paperflow-credentials-fresh-{}/nested/config",
            std::process::id()
        ));
        let root = dir.parent().unwrap().parent().unwrap().to_path_buf();
        let _ = fs::remove_dir_all(&root);

        let path = dir.join("credentials.json");
        let mut store = CredentialStore::load(path.clone());
        store.set("deepseek", "sk-fresh".into());
        store
            .persist()
            .expect("persist should create missing parent directories");

        let reloaded = CredentialStore::load(path);
        assert_eq!(reloaded.get("deepseek").as_deref(), Some("sk-fresh"));

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let dir_mode = fs::metadata(&dir).unwrap().permissions().mode() & 0o777;
            assert_eq!(dir_mode, 0o700);
        }

        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn corrupt_file_is_backed_up_before_starting_empty() {
        let path = temp_path("corrupt-backup");
        fs::write(&path, "{corrupt json").unwrap();

        let store = CredentialStore::load(path.clone());
        assert!(!store.has("deepseek"));

        let backups: Vec<_> = fs::read_dir(path.parent().unwrap())
            .unwrap()
            .filter_map(|entry| entry.ok())
            .filter(|entry| {
                entry
                    .file_name()
                    .to_string_lossy()
                    .starts_with("credentials.json.corrupt.")
            })
            .collect();
        assert_eq!(backups.len(), 1);
        assert_eq!(
            fs::read_to_string(backups[0].path()).unwrap(),
            "{corrupt json"
        );

        let _ = fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn hex_round_trip_and_rejection() {
        let encoded = encode_hex(&[0x00, 0x0f, 0xa5, 0xff]);
        assert_eq!(encoded, "000fa5ff");
        assert_eq!(decode_hex(&encoded).unwrap(), vec![0x00, 0x0f, 0xa5, 0xff]);
        assert!(decode_hex("abc").is_err());
        assert!(decode_hex("zz").is_err());
        assert_eq!(ENCODING_DPAPI_HEX, "dpapi-hex");
    }

    #[test]
    fn empty_value_removes_and_retain_prunes() {
        let path = temp_path("prune");
        let mut store = CredentialStore::load(path);

        store.set("a", "key-a".into());
        store.set("b", "key-b".into());
        store.set("a", "  ".into());
        assert!(!store.has("a"));

        let keep = HashSet::from(["b".to_string()]);
        store.retain(&keep);
        assert!(store.has("b"));
        assert_eq!(store.keys().len(), 1);
    }

    #[cfg(unix)]
    #[test]
    fn persisted_file_is_private_and_leaves_no_temp_files() {
        use std::os::unix::fs::PermissionsExt;

        let path = temp_path("permissions");
        let mut store = CredentialStore::load(path.clone());
        store.set("deepseek", "sk-test".into());
        store.persist().expect("keys should persist");

        let mode = fs::metadata(&path)
            .expect("file should exist")
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o600);

        let leftovers: Vec<_> = fs::read_dir(path.parent().unwrap())
            .unwrap()
            .filter_map(|entry| entry.ok())
            .filter(|entry| entry.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(leftovers.is_empty());

        let _ = fs::remove_dir_all(path.parent().unwrap());
    }
}
