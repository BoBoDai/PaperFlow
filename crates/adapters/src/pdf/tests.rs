use super::*;

#[test]
fn rejects_unsafe_urls() {
    assert!(validate_pdf_url("").is_err());
    assert!(validate_pdf_url("http://arxiv.org/pdf/1706.03762").is_err());
    assert!(validate_pdf_url("https://user:pass@arxiv.org/a.pdf").is_err());
    assert!(validate_pdf_url("https://localhost/a.pdf").is_err());
    assert!(validate_pdf_url("https://localhost./a.pdf").is_err());
    assert!(validate_pdf_url("https://printer.local/a.pdf").is_err());
    assert!(validate_pdf_url("https://printer.local./a.pdf").is_err());
    assert!(validate_pdf_url("https://service.internal./a.pdf").is_err());
    assert!(validate_pdf_url("https://intranet/a.pdf").is_err());
    assert!(validate_pdf_url("https://127.0.0.1/a.pdf").is_err());
    assert!(validate_pdf_url("https://10.0.0.1/a.pdf").is_err());
    assert!(validate_pdf_url("https://[::1]/a.pdf").is_err());
    assert!(validate_pdf_url("https://[::ffff:127.0.0.1]/a.pdf").is_err());
    assert!(validate_pdf_url("https://[::127.0.0.1]/a.pdf").is_err());
    assert!(validate_pdf_url("https://[64:ff9b::127.0.0.1]/a.pdf").is_err());
    assert!(validate_pdf_url("https://[fc00::1]/a.pdf").is_err());
}

#[test]
fn accepts_public_pdf_urls() {
    assert!(validate_pdf_url("https://arxiv.org/pdf/1706.03762").is_ok());
    assert!(validate_pdf_url("https://example.com/paper.pdf").is_ok());
    assert!(validate_pdf_url("https://[2606:4700:4700::1111]/paper.pdf").is_ok());
}

#[test]
fn classifies_public_and_private_ips() {
    for private in [
        "127.0.0.1",
        "10.1.2.3",
        "172.16.0.1",
        "192.168.1.1",
        "192.88.99.1",
        "169.254.1.1",
        "100.64.0.1",
        "0.0.0.0",
        "224.0.0.1",
        "::",
        "::1",
        "::127.0.0.1",
        "::ffff:127.0.0.1",
        "::ffff:0:127.0.0.1",
        "64:ff9b::127.0.0.1",
        "64:ff9b:1::1",
        "100::1",
        "2001::1",
        "2001:2::1",
        "2001:db8::1",
        "2002:7f00:0001::1",
        "3fff::1",
        "3fff:0fff::1",
        "fc00::1",
        "fe80::1",
        "fec0::1",
        "ff02::1",
    ] {
        assert!(
            !is_public_ip(private.parse().unwrap()),
            "{private} should be private"
        );
    }

    for public in [
        "1.1.1.1",
        "8.8.8.8",
        "2001:4860:4860::8888",
        "2606:4700:4700::1111",
    ] {
        assert!(
            is_public_ip(public.parse().unwrap()),
            "{public} should be public"
        );
    }
}

#[test]
fn resolves_and_validates_redirect_targets() {
    let base = Url::parse("https://arxiv.org/pdf/1706.03762").unwrap();

    let relative = resolve_redirect_url(&base, "/pdf/1706.03762.pdf")
        .expect("relative HTTPS redirect should succeed");
    assert_eq!(relative.as_str(), "https://arxiv.org/pdf/1706.03762.pdf");

    assert!(resolve_redirect_url(&base, "http://arxiv.org/pdf/1706.03762.pdf").is_err());
    assert!(resolve_redirect_url(&base, "https://127.0.0.1/secret.pdf").is_err());
    assert!(resolve_redirect_url(&base, "https://localhost./secret.pdf").is_err());
    assert!(resolve_redirect_url(&base, "https://metadata.internal/latest").is_err());
}

#[test]
fn download_status_error_reports_actual_401_and_403_codes() {
    let e401 = download_status_error(StatusCode::UNAUTHORIZED).to_string();
    assert!(e401.contains("HTTP 401"));
    assert!(!e401.contains("HTTP 403"));

    let e403 = download_status_error(StatusCode::FORBIDDEN).to_string();
    assert!(e403.contains("HTTP 403"));
}

#[test]
fn detects_pdf_headers_and_html() {
    assert!(looks_like_pdf(b"%PDF-1.7\n..."));
    assert!(looks_like_pdf(
        &[0; 100]
            .iter()
            .copied()
            .chain(*b"%PDF-1.4")
            .collect::<Vec<_>>()
    ));
    assert!(!looks_like_pdf(b"<html><body>login</body></html>"));
    assert!(!looks_like_pdf(b""));
}

#[test]
fn cache_key_is_stable_and_url_specific() {
    let first = cache_key("https://arxiv.org/pdf/1706.03762");
    assert_eq!(first, cache_key("https://arxiv.org/pdf/1706.03762"));
    assert_eq!(first, cache_key("https://arxiv.org/pdf/1706.03762#page=3"));
    assert_ne!(first, cache_key("https://arxiv.org/pdf/1512.03385"));
    assert_eq!(first.len(), 16);
}

#[tokio::test]
async fn concurrent_cache_writes_do_not_corrupt_or_leave_part_files() {
    let dir = std::env::temp_dir().join(format!("paperflow-pdf-cache-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);

    let fetcher = Arc::new(PdfFetcher::new(dir.clone()).expect("client should build"));
    let target = dir.join("sample.pdf");
    let payload = b"%PDF-1.7\nconcurrent payload".to_vec();

    let mut handles = Vec::new();
    for _ in 0..8 {
        let fetcher = Arc::clone(&fetcher);
        let target = target.clone();
        let payload = payload.clone();
        handles.push(tokio::spawn(async move {
            fetcher.write_cache(&target, &payload).await
        }));
    }

    for handle in handles {
        handle.await.unwrap().expect("cache write should succeed");
    }

    assert_eq!(std::fs::read(&target).unwrap(), payload);
    let part_files: Vec<_> = std::fs::read_dir(&dir)
        .unwrap()
        .filter_map(|entry| entry.ok())
        .filter(|entry| entry.file_name().to_string_lossy().ends_with(".part"))
        .collect();
    assert!(part_files.is_empty());

    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn cache_evicts_oldest_entries_when_quota_is_exceeded() {
    let dir = std::env::temp_dir().join(format!("paperflow-pdf-lru-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);

    let mut fetcher = PdfFetcher::new(dir.clone()).expect("client should build");
    fetcher.max_cache_bytes = 200;

    let first = dir.join("old.pdf");
    let second = dir.join("mid.pdf");
    let third = dir.join("new.pdf");

    fetcher.write_cache(&first, &[b'a'; 120]).await.unwrap();
    tokio::time::sleep(Duration::from_millis(20)).await;
    fetcher.write_cache(&second, &[b'b'; 120]).await.unwrap();
    tokio::time::sleep(Duration::from_millis(20)).await;
    fetcher.write_cache(&third, &[b'c'; 120]).await.unwrap();

    assert!(!first.exists(), "oldest cached PDF should be evicted");
    assert!(third.exists(), "newest cached PDF must be kept");

    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
#[ignore = "downloads a real PDF from arXiv"]
async fn downloads_a_real_arxiv_pdf() {
    let dir = std::env::temp_dir().join(format!("paperflow-pdf-test-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);

    let fetcher = PdfFetcher::new(dir.clone()).expect("client should build");
    let bytes = fetcher
        .fetch("https://arxiv.org/pdf/1706.03762")
        .await
        .expect("download should succeed");

    assert!(looks_like_pdf(&bytes));
    assert!(bytes.len() > 1000);

    let _ = std::fs::remove_dir_all(dir);
}
