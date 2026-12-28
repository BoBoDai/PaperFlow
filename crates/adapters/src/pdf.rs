//! PDF download adapter.
//!
//! The webview cannot fetch most publisher PDFs directly (CORS), so PDFs are
//! downloaded here and handed to the frontend as raw bytes. Downloads are
//! cached in the app cache directory.

use std::io;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use paperflow_core::{Error, Result};
use reqwest::dns::{Addrs, Name, Resolve, Resolving};
use reqwest::header::LOCATION;
use reqwest::{StatusCode, Url};

use crate::search::describe_error;

pub const MAX_PDF_BYTES: usize = 32 * 1024 * 1024;
pub const MAX_PDF_CACHE_BYTES: u64 = 500 * 1024 * 1024;
const MAX_REDIRECTS: usize = 5;
const PDF_HEADER_SCAN_BYTES: usize = 1024;

static CACHE_TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

/// DNS resolver that rejects private/reserved IPs at connection time so
/// reqwest connects only to validated public addresses (defeating DNS
/// rebinding).
struct PublicOnlyResolver;

impl Resolve for PublicOnlyResolver {
    fn resolve(&self, name: Name) -> Resolving {
        let host = name.as_str().to_string();
        Box::pin(async move {
            let normalized = host.trim().trim_end_matches('.').to_ascii_lowercase();
            let addresses: Vec<SocketAddr> = tokio::net::lookup_host((host.as_str(), 0))
                .await
                .map_err(|error| Box::new(error) as Box<dyn std::error::Error + Send + Sync>)?
                .collect();

            if addresses.is_empty() {
                return Err(Box::new(io::Error::new(
                    io::ErrorKind::NotFound,
                    "PDF 主机没有可用地址",
                ))
                    as Box<dyn std::error::Error + Send + Sync>);
            }

            // `validate_pdf_url` rejects `localhost` as a PDF target, so it can
            // only appear here when connecting to a local HTTP proxy configured
            // by the OS (e.g. macOS system proxy on localhost).
            if normalized != "localhost"
                && addresses.iter().any(|address| !is_public_ip(address.ip()))
            {
                return Err(Box::new(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    "PDF 主机解析到私网地址",
                ))
                    as Box<dyn std::error::Error + Send + Sync>);
            }

            let addrs: Addrs = Box::new(addresses.into_iter());
            Ok(addrs)
        })
    }
}

pub struct PdfFetcher {
    http: reqwest::Client,
    cache_dir: PathBuf,
    max_bytes: usize,
    max_cache_bytes: u64,
}

impl PdfFetcher {
    pub fn new(cache_dir: PathBuf) -> Result<Self> {
        let http = reqwest::Client::builder()
            .user_agent(concat!("PaperFlow/", env!("CARGO_PKG_VERSION")))
            .connect_timeout(Duration::from_secs(10))
            // Large PDFs through a slow proxy can take well over a minute.
            .read_timeout(Duration::from_secs(30))
            .timeout(Duration::from_secs(180))
            // Follow redirects manually in `fetch()` so every hop is both
            // lexically and DNS-validated before opening a connection.
            .redirect(reqwest::redirect::Policy::none())
            .dns_resolver(Arc::new(PublicOnlyResolver))
            .build()
            .map_err(|e| Error::Network(format!("failed to build PDF client: {e}")))?;

        Ok(Self {
            http,
            cache_dir,
            max_bytes: MAX_PDF_BYTES,
            max_cache_bytes: MAX_PDF_CACHE_BYTES,
        })
    }

    pub async fn fetch(&self, raw_url: &str) -> Result<Vec<u8>> {
        let initial_url = validate_pdf_url(raw_url).map_err(Error::Config)?;
        let cache_path = self
            .cache_dir
            .join(format!("{}.pdf", cache_key(initial_url.as_str())));

        if let Ok(bytes) = tokio::fs::read(&cache_path).await
            && bytes.len() <= self.max_bytes
            && looks_like_pdf(&bytes)
        {
            tracing::debug!(url = %redacted_url(&initial_url), "PDF cache hit");
            return Ok(bytes);
        }

        let mut current_url = initial_url;
        let mut redirects = 0usize;

        let mut response = loop {
            ensure_public_host(&current_url)
                .await
                .map_err(Error::Config)?;

            let response = self
                .http
                .get(current_url.clone())
                .header(
                    "Accept",
                    "application/pdf, application/octet-stream;q=0.9, */*;q=0.1",
                )
                .send()
                .await
                .map_err(|e| Error::Network(describe_error("PDF 下载失败", &e)))?;

            if response.status().is_redirection() {
                let location = response
                    .headers()
                    .get(LOCATION)
                    .and_then(|value| value.to_str().ok())
                    .ok_or_else(|| Error::Network("PDF 重定向缺少 Location 头".into()))?;

                if redirects >= MAX_REDIRECTS {
                    return Err(Error::Network("PDF 重定向次数过多".into()));
                }

                current_url = resolve_redirect_url(&current_url, location).map_err(Error::Config)?;
                redirects += 1;
                continue;
            }

            break response;
        };

        if !response.status().is_success() {
            return Err(download_status_error(response.status()));
        }

        if let Some(length) = response.content_length()
            && length > self.max_bytes as u64
        {
            return Err(too_large_error(self.max_bytes));
        }

        let mut bytes = Vec::new();
        let mut header_checked = false;

        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|e| Error::Network(describe_error("读取 PDF 失败", &e)))?
        {
            if bytes.len().saturating_add(chunk.len()) > self.max_bytes {
                return Err(too_large_error(self.max_bytes));
            }
            bytes.extend_from_slice(&chunk);

            // Fail fast once we have enough leading bytes to cover all 1024
            // possible `%PDF-` start offsets (needs 1024 + 4 bytes).
            if !header_checked && bytes.len() >= PDF_HEADER_SCAN_BYTES + 4 {
                if !looks_like_pdf(&bytes) {
                    return Err(not_pdf_error());
                }
                header_checked = true;
            }
        }

        if !header_checked && !looks_like_pdf(&bytes) {
            return Err(not_pdf_error());
        }

        if let Err(error) = self.write_cache(&cache_path, &bytes).await {
            tracing::warn!(%error, "failed to cache PDF");
        }

        Ok(bytes)
    }

    async fn write_cache(&self, path: &Path, bytes: &[u8]) -> Result<()> {
        if let Some(parent) = path.parent() {
            tokio::fs::create_dir_all(parent)
                .await
                .map_err(|e| Error::Storage(format!("创建 PDF 缓存目录失败: {e}")))?;
        }

        let file_name = path
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("paper.pdf");
        let seq = CACHE_TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
        let temp = path.with_file_name(format!(".{file_name}.{}.{seq}.part", std::process::id()));

        if let Err(error) = tokio::fs::write(&temp, bytes).await {
            let _ = tokio::fs::remove_file(&temp).await;
            return Err(Error::Storage(format!("写入 PDF 缓存失败: {error}")));
        }

        if let Err(error) = tokio::fs::rename(&temp, path).await {
            let _ = tokio::fs::remove_file(&temp).await;
            return Err(Error::Storage(format!("保存 PDF 缓存失败: {error}")));
        }

        if let Err(error) = self.evict_cache_if_needed(path).await {
            tracing::warn!(%error, "failed to prune PDF cache");
        }

        Ok(())
    }

    async fn evict_cache_if_needed(&self, keep: &Path) -> io::Result<()> {
        let mut entries = Vec::new();
        let mut total: u64 = 0;

        let mut dir = tokio::fs::read_dir(&self.cache_dir).await?;
        while let Some(entry) = dir.next_entry().await? {
            let path = entry.path();
            if path.extension().and_then(|ext| ext.to_str()) != Some("pdf") {
                continue;
            }
            let Ok(meta) = entry.metadata().await else {
                continue;
            };
            if !meta.is_file() {
                continue;
            }
            let size = meta.len();
            let modified = meta.modified().unwrap_or(std::time::SystemTime::UNIX_EPOCH);
            total = total.saturating_add(size);
            entries.push((path, size, modified));
        }

        if total <= self.max_cache_bytes {
            return Ok(());
        }

        // Evict oldest cached PDFs first while keeping the newly written entry.
        entries.sort_by_key(|(_, _, modified)| *modified);
        for (path, size, _) in entries {
            if total <= self.max_cache_bytes {
                break;
            }
            if path == keep {
                continue;
            }
            if tokio::fs::remove_file(&path).await.is_ok() {
                total = total.saturating_sub(size);
            }
        }

        Ok(())
    }
}

fn not_pdf_error() -> Error {
    Error::Parse("下载到的内容不是 PDF（可能是出版商登录页或订阅页）".into())
}

fn too_large_error(max_bytes: usize) -> Error {
    Error::Parse(format!("PDF 超过 {} MiB 上限", max_bytes / (1024 * 1024)))
}

fn download_status_error(status: StatusCode) -> Error {
    match status.as_u16() {
        401 | 403 => Error::Network(format!(
            "该 PDF 需要订阅或登录，无法直接下载（HTTP {}）",
            status.as_u16()
        )),
        404 => Error::Network("PDF 链接不存在（HTTP 404）".into()),
        429 => Error::Network("PDF 下载被限流，请稍后重试（HTTP 429）".into()),
        500..=599 => Error::Network(format!("PDF 服务器错误（HTTP {status}）")),
        _ => Error::Network(format!("PDF 下载失败（HTTP {status}）")),
    }
}

pub(crate) fn resolve_redirect_url(current: &Url, location: &str) -> std::result::Result<Url, String> {
    let next = current
        .join(location.trim())
        .map_err(|e| format!("PDF 重定向链接无效: {e}"))?;
    validate_pdf_url(next.as_str())
}

pub(crate) fn validate_pdf_url(raw: &str) -> std::result::Result<Url, String> {
    let raw = raw.trim();
    if raw.is_empty() {
        return Err("PDF 链接为空".into());
    }

    let url = Url::parse(raw).map_err(|e| format!("PDF 链接无效: {e}"))?;

    if url.scheme() != "https" {
        return Err("只允许打开 HTTPS PDF 链接".into());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("PDF 链接不能包含用户名或密码".into());
    }

    let host = url
        .host_str()
        .ok_or_else(|| "PDF 链接缺少主机名".to_string())?;
    validate_host(host)?;

    Ok(url)
}

fn validate_host(raw_host: &str) -> std::result::Result<(), String> {
    let host = raw_host
        .trim()
        .trim_matches(['[', ']'])
        .trim_end_matches('.')
        .to_ascii_lowercase();

    if host.is_empty() {
        return Err("PDF 链接缺少主机名".into());
    }

    // Parse IP literals before checking for dots so valid public IPv6 literals
    // (which contain colons rather than dots) are classified accurately.
    if let Ok(ip) = host.parse::<IpAddr>() {
        if !is_public_ip(ip) {
            return Err("不允许访问私网 IP".into());
        }
        return Ok(());
    }

    if host == "localhost"
        || host.ends_with(".localhost")
        || host.ends_with(".local")
        || host.ends_with(".internal")
        || host.ends_with(".home.arpa")
    {
        return Err("不允许访问本地或内网地址".into());
    }
    if !host.contains('.') {
        return Err("不允许使用单标签主机名".into());
    }

    Ok(())
}

async fn ensure_public_host(url: &Url) -> std::result::Result<(), String> {
    let host = url
        .host_str()
        .ok_or_else(|| "PDF 链接缺少主机名".to_string())?;
    validate_host(host)?;

    if host.trim_matches(['[', ']']).parse::<IpAddr>().is_ok() {
        return Ok(());
    }

    let port = url.port_or_known_default().unwrap_or(443);
    let addresses: Vec<_> = tokio::net::lookup_host((host, port))
        .await
        .map_err(|e| format!("无法解析 PDF 主机: {e}"))?
        .collect();

    if addresses.is_empty() {
        return Err("PDF 主机没有可用地址".into());
    }
    if addresses.iter().any(|address| !is_public_ip(address.ip())) {
        return Err("PDF 主机解析到私网地址".into());
    }

    Ok(())
}

pub(crate) fn is_public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(address) => is_public_v4(address),
        IpAddr::V6(address) => is_public_v6(address),
    }
}

fn is_public_v6(address: Ipv6Addr) -> bool {
    if let Some(mapped) = address.to_ipv4_mapped() {
        return is_public_v4(mapped);
    }

    let segments = address.segments();
    if address.is_unspecified() || address.is_loopback() {
        return false;
    }
    // Deprecated IPv4-compatible `::/96` (e.g. `::127.0.0.1`).
    if segments[0..6] == [0; 6] {
        return false;
    }
    // IPv4-translated `::ffff:0:0:0/96`.
    if segments[0..4] == [0; 4] && segments[4] == 0xffff && segments[5] == 0 {
        return false;
    }
    // NAT64 well-known `64:ff9b::/96` and local-use `64:ff9b:1::/48`.
    if segments[0] == 0x0064
        && segments[1] == 0xff9b
        && (segments[2..6] == [0; 4] || segments[2] == 0x0001)
    {
        return false;
    }
    // Discard-only `100::/64`.
    if segments[0] == 0x0100 && segments[1..4] == [0; 3] {
        return false;
    }
    // Teredo `2001::/32`, benchmarking `2001:2::/48`, documentation `2001:db8::/32`.
    if segments[0] == 0x2001
        && (segments[1] == 0x0000
            || (segments[1] == 0x0002 && segments[2] == 0)
            || segments[1] == 0x0db8)
    {
        return false;
    }
    // 6to4 `2002::/16` (can embed arbitrary private IPv4).
    if segments[0] == 0x2002 {
        return false;
    }
    // RFC 9637 documentation `3fff::/20`.
    if segments[0] == 0x3fff && (segments[1] & 0xf000) == 0 {
        return false;
    }
    if segments[0] & 0xfe00 == 0xfc00 {
        return false; // fc00::/7 unique local
    }
    if segments[0] & 0xffc0 == 0xfe80 {
        return false; // fe80::/10 link local
    }
    if segments[0] & 0xffc0 == 0xfec0 {
        return false; // fec0::/10 deprecated site-local
    }
    if segments[0] & 0xff00 == 0xff00 {
        return false; // ff00::/8 multicast
    }

    true
}

fn is_public_v4(address: Ipv4Addr) -> bool {
    let octets = address.octets();

    !(octets[0] == 0
        || octets[0] == 10
        || (octets[0] == 100 && (64..=127).contains(&octets[1]))
        || octets[0] == 127
        || (octets[0] == 169 && octets[1] == 254)
        || (octets[0] == 172 && (16..=31).contains(&octets[1]))
        || (octets[0] == 192 && octets[1] == 0 && octets[2] == 0)
        || (octets[0] == 192 && octets[1] == 0 && octets[2] == 2)
        || (octets[0] == 192 && octets[1] == 88 && octets[2] == 99)
        || (octets[0] == 192 && octets[1] == 168)
        || (octets[0] == 198 && (octets[1] == 18 || octets[1] == 19))
        || (octets[0] == 198 && octets[1] == 51 && octets[2] == 100)
        || (octets[0] == 203 && octets[1] == 0 && octets[2] == 113)
        || octets[0] >= 224)
}

pub(crate) fn looks_like_pdf(bytes: &[u8]) -> bool {
    bytes
        .windows(5)
        .take(PDF_HEADER_SCAN_BYTES)
        .any(|window| window == b"%PDF-")
}

pub(crate) fn cache_key(url: &str) -> String {
    // Strip URL fragments (e.g. `#page=3`) so identical PDFs share one cache entry.
    let canonical = url.split('#').next().unwrap_or(url);
    let mut hash = 0xcbf2_9ce4_8422_2325_u64;
    for byte in canonical.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("{hash:016x}")
}

fn redacted_url(url: &Url) -> String {
    format!(
        "{}://{}{}",
        url.scheme(),
        url.host_str().unwrap_or_default(),
        url.path()
    )
}

#[cfg(test)]
mod tests;
