//! Local SQLite persistence for saved/read paper state, FTS5 library search,
//! and model/prompt-versioned summary & review caching.

use std::fs;
use std::path::Path;
use std::sync::Mutex;

use chrono::{DateTime, Utc};
use paperflow_core::{
    Error, LibraryFilter, LibraryPaper, PageTranslation, Paper, PaperNote, PaperState, Result,
    ReviewContext, ReviewResult, ReviewVerdict, Summary,
};
use rusqlite::{Connection, OptionalExtension, params};

const LIBRARY_MAX_LIMIT: usize = 200;

/// Persistence contract for the local paper library and LLM result caches.
pub trait PaperStore: Send + Sync {
    fn toggle_saved(&self, paper: &Paper) -> Result<bool>;
    fn set_read(&self, paper: &Paper, is_read: bool) -> Result<()>;
    fn set_last_page(&self, paper: &Paper, page: usize) -> Result<()>;
    fn get_last_page(&self, paper_id: &str) -> Result<Option<usize>>;
    fn get_states(&self, ids: &[String]) -> Result<Vec<PaperState>>;
    fn list_library(
        &self,
        filter: LibraryFilter,
        query: Option<&str>,
        limit: usize,
    ) -> Result<Vec<LibraryPaper>>;
    fn list_notes(&self, paper_id: &str) -> Result<Vec<PaperNote>>;
    fn add_note(
        &self,
        paper: &Paper,
        page: Option<usize>,
        quote: &str,
        note: &str,
    ) -> Result<PaperNote>;
    fn delete_note(&self, note_id: i64) -> Result<()>;
    fn delete_paper(&self, paper_id: &str) -> Result<()>;
    fn get_cached_summary(
        &self,
        paper_id: &str,
        model: &str,
        prompt_version: &str,
    ) -> Result<Option<Summary>>;
    fn put_cached_summary(&self, paper_id: &str, summary: &Summary) -> Result<()>;
    fn get_cached_review(
        &self,
        paper_id: &str,
        context: ReviewContext,
        model: &str,
        prompt_version: &str,
    ) -> Result<Option<ReviewResult>>;
    fn put_cached_review(&self, review: &ReviewResult) -> Result<()>;
    fn list_cached_page_translations(
        &self,
        paper_id: &str,
        model: &str,
        prompt_version: &str,
    ) -> Result<Vec<PageTranslation>>;
    fn put_cached_page_translation(&self, translation: &PageTranslation) -> Result<()>;
    fn clear_cached_page_translations(
        &self,
        paper_id: &str,
        model: &str,
        prompt_version: &str,
    ) -> Result<()>;
}

/// Thread-safe SQLite-backed library and cache store.
pub struct SqlitePaperStore {
    conn: Mutex<Connection>,
}

impl SqlitePaperStore {
    /// Open (or create) the SQLite database at `path` with WAL mode and schema
    /// initialization.
    pub fn open(path: impl AsRef<Path>) -> Result<Self> {
        let path = path.as_ref();
        if let Some(parent) = path.parent()
            && !parent.as_os_str().is_empty()
        {
            fs::create_dir_all(parent)
                .map_err(|e| Error::Storage(format!("failed to create database directory: {e}")))?;
        }

        let conn = Connection::open(path)
            .map_err(|e| Error::Storage(format!("failed to open SQLite store: {e}")))?;

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if let Ok(meta) = fs::metadata(path) {
                let mut perms = meta.permissions();
                perms.set_mode(0o600);
                let _ = fs::set_permissions(path, perms);
            }
        }

        Self::init(conn)
    }

    #[cfg(test)]
    pub fn open_in_memory() -> Result<Self> {
        let conn = Connection::open_in_memory()
            .map_err(|e| Error::Storage(format!("failed to open in-memory SQLite store: {e}")))?;
        Self::init(conn)
    }

    fn init(conn: Connection) -> Result<Self> {
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = NORMAL;
             PRAGMA busy_timeout = 5000;

             CREATE TABLE IF NOT EXISTS papers (
                 id TEXT PRIMARY KEY,
                 paper_json TEXT NOT NULL,
                 title TEXT NOT NULL,
                 abstract_text TEXT NOT NULL,
                 is_saved INTEGER NOT NULL DEFAULT 0,
                 is_read INTEGER NOT NULL DEFAULT 0,
                 updated_at TEXT NOT NULL
             );

             CREATE INDEX IF NOT EXISTS idx_papers_saved_updated
                 ON papers (is_saved, updated_at DESC);
             CREATE INDEX IF NOT EXISTS idx_papers_read_updated
                 ON papers (is_read, updated_at DESC);

             CREATE VIRTUAL TABLE IF NOT EXISTS papers_fts USING fts5(
                 id UNINDEXED,
                 title,
                 abstract_text
             );

             CREATE TABLE IF NOT EXISTS summaries (
                 paper_id TEXT NOT NULL,
                 model TEXT NOT NULL,
                 prompt_version TEXT NOT NULL,
                 summary_json TEXT NOT NULL,
                 created_at TEXT NOT NULL,
                 PRIMARY KEY (paper_id, model, prompt_version)
             );

             CREATE TABLE IF NOT EXISTS reviews (
                 paper_id TEXT NOT NULL,
                 context_kind TEXT NOT NULL,
                 model TEXT NOT NULL,
                 prompt_version TEXT NOT NULL,
                 review_json TEXT NOT NULL,
                 created_at TEXT NOT NULL,
                 PRIMARY KEY (paper_id, context_kind, model, prompt_version)
             );

             CREATE TABLE IF NOT EXISTS notes (
                 id INTEGER PRIMARY KEY AUTOINCREMENT,
                 paper_id TEXT NOT NULL,
                 page INTEGER,
                 quote TEXT NOT NULL DEFAULT '',
                 note TEXT NOT NULL DEFAULT '',
                 created_at TEXT NOT NULL
             );

             CREATE INDEX IF NOT EXISTS idx_notes_paper_created
                 ON notes (paper_id, created_at DESC);

             CREATE TABLE IF NOT EXISTS page_translations (
                 paper_id TEXT NOT NULL,
                 page INTEGER NOT NULL,
                 model TEXT NOT NULL,
                 prompt_version TEXT NOT NULL,
                 translation_json TEXT NOT NULL,
                 created_at TEXT NOT NULL,
                 PRIMARY KEY (paper_id, page, model, prompt_version)
             );",
        )
        .map_err(|e| Error::Storage(format!("failed to initialize SQLite schema: {e}")))?;

        // Idempotent migration: add `last_page` column to existing databases.
        let has_last_page = {
            let mut stmt = conn
                .prepare("PRAGMA table_info(papers)")
                .map_err(|e| Error::Storage(format!("failed to inspect papers schema: {e}")))?;
            let cols = stmt
                .query_map([], |row| row.get::<_, String>(1))
                .map_err(|e| Error::Storage(format!("failed to read papers columns: {e}")))?;
            cols.filter_map(|c| c.ok()).any(|name| name == "last_page")
        };
        if !has_last_page {
            conn.execute("ALTER TABLE papers ADD COLUMN last_page INTEGER", [])
                .map_err(|e| Error::Storage(format!("failed to add last_page column: {e}")))?;
        }

        Ok(Self {
            conn: Mutex::new(conn),
        })
    }

    /// Toggle the saved/bookmarked flag on `paper` and return its new state.
    pub fn toggle_saved(&self, paper: &Paper) -> Result<bool> {
        let conn = self.conn.lock().unwrap_or_else(|e| e.into_inner());
        let (was_saved, is_read) = conn
            .query_row(
                "SELECT is_saved, is_read FROM papers WHERE id = ?1",
                params![paper.id],
                |row| Ok((row.get::<_, i64>(0)? != 0, row.get::<_, i64>(1)? != 0)),
            )
            .optional()
            .map_err(|e| Error::Storage(format!("failed to query paper state: {e}")))?
            .unwrap_or((false, false));

        let next_saved = !was_saved;
        upsert_paper_locked(&conn, paper, next_saved, is_read)?;
        Ok(next_saved)
    }

    /// Mark `paper` as read or unread, inserting the paper record if absent.
    pub fn set_read(&self, paper: &Paper, is_read: bool) -> Result<()> {
        let conn = self.conn.lock().unwrap_or_else(|e| e.into_inner());
        let is_saved = conn
            .query_row(
                "SELECT is_saved FROM papers WHERE id = ?1",
                params![paper.id],
                |row| row.get::<_, i64>(0),
            )
            .optional()
            .map_err(|e| Error::Storage(format!("failed to query paper saved state: {e}")))?
            .unwrap_or(0)
            != 0;

        upsert_paper_locked(&conn, paper, is_saved, is_read)
    }

    /// Persist the last visited PDF page for `paper` and mark it as read.
    ///
    /// Fast path updates `last_page` in place when the paper already exists,
    /// avoiding JSON re-serialization and FTS5 table scans on every page scroll.
    pub fn set_last_page(&self, paper: &Paper, page: usize) -> Result<()> {
        if page == 0 {
            return Ok(());
        }
        let conn = self.conn.lock().unwrap_or_else(|e| e.into_inner());
        let now = Utc::now().to_rfc3339();
        let updated = conn
            .execute(
                "UPDATE papers SET is_read = 1, last_page = ?2, updated_at = ?3 WHERE id = ?1",
                params![paper.id, page as i64, now],
            )
            .map_err(|e| Error::Storage(format!("failed to persist reading progress: {e}")))?;

        if updated > 0 {
            return Ok(());
        }

        upsert_paper_locked(&conn, paper, false, true)?;
        conn.execute(
            "UPDATE papers SET last_page = ?2 WHERE id = ?1",
            params![paper.id, page as i64],
        )
        .map_err(|e| Error::Storage(format!("failed to persist reading progress: {e}")))?;
        Ok(())
    }

    /// Return the last visited PDF page for `paper_id`, if recorded.
    pub fn get_last_page(&self, paper_id: &str) -> Result<Option<usize>> {
        let conn = self.conn.lock().unwrap_or_else(|e| e.into_inner());
        let page: Option<Option<i64>> = conn
            .query_row(
                "SELECT last_page FROM papers WHERE id = ?1",
                params![paper_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| Error::Storage(format!("failed to query reading progress: {e}")))?;

        Ok(page
            .flatten()
            .and_then(|value| usize::try_from(value).ok())
            .filter(|value| *value > 0))
    }

    /// List all saved excerpts and notes for `paper_id`, newest first.
    pub fn list_notes(&self, paper_id: &str) -> Result<Vec<PaperNote>> {
        let conn = self.conn.lock().unwrap_or_else(|e| e.into_inner());
        let mut stmt = conn
            .prepare(
                "SELECT id, paper_id, page, quote, note, created_at
                 FROM notes
                 WHERE paper_id = ?1
                 ORDER BY id DESC",
            )
            .map_err(|e| Error::Storage(format!("failed to prepare notes query: {e}")))?;
        let rows = stmt
            .query_map(params![paper_id], |row| {
                let id: i64 = row.get(0)?;
                let paper_id: String = row.get(1)?;
                let page: Option<i64> = row.get(2)?;
                let quote: String = row.get(3)?;
                let note: String = row.get(4)?;
                let created_raw: String = row.get(5)?;
                let created_at = DateTime::parse_from_rfc3339(&created_raw)
                    .map(|dt| dt.with_timezone(&Utc))
                    .unwrap_or_else(|_| Utc::now());
                Ok(PaperNote {
                    id,
                    paper_id,
                    page: page
                        .and_then(|v| usize::try_from(v).ok())
                        .filter(|v| *v > 0),
                    quote,
                    note,
                    created_at,
                })
            })
            .map_err(|e| Error::Storage(format!("failed to query notes: {e}")))?;

        let mut notes = Vec::new();
        for row in rows {
            notes.push(row.map_err(|e| Error::Storage(format!("failed to decode note: {e}")))?);
        }
        Ok(notes)
    }

    /// Persist a new excerpt or note on `paper`, archiving the paper record if absent.
    pub fn add_note(
        &self,
        paper: &Paper,
        page: Option<usize>,
        quote: &str,
        note: &str,
    ) -> Result<PaperNote> {
        let quote = quote.trim();
        let note = note.trim();
        if quote.is_empty() && note.is_empty() {
            return Err(Error::InvalidInput("摘录和笔记不能同时为空".into()));
        }

        let conn = self.conn.lock().unwrap_or_else(|e| e.into_inner());
        let (is_saved, is_read) = conn
            .query_row(
                "SELECT is_saved, is_read FROM papers WHERE id = ?1",
                params![paper.id],
                |row| Ok((row.get::<_, i64>(0)? != 0, row.get::<_, i64>(1)? != 0)),
            )
            .optional()
            .map_err(|e| Error::Storage(format!("failed to query paper state: {e}")))?
            .unwrap_or((false, true));
        upsert_paper_locked(&conn, paper, is_saved, is_read || true)?;

        let created_at = Utc::now();
        let page_db = page.filter(|p| *p > 0).map(|p| p as i64);
        conn.execute(
            "INSERT INTO notes (paper_id, page, quote, note, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![paper.id, page_db, quote, note, created_at.to_rfc3339()],
        )
        .map_err(|e| Error::Storage(format!("failed to insert note: {e}")))?;

        let id = conn.last_insert_rowid();
        Ok(PaperNote {
            id,
            paper_id: paper.id.clone(),
            page: page.filter(|p| *p > 0),
            quote: quote.to_string(),
            note: note.to_string(),
            created_at,
        })
    }

    /// Delete a saved note by ID.
    pub fn delete_note(&self, note_id: i64) -> Result<()> {
        let conn = self.conn.lock().unwrap_or_else(|e| e.into_inner());
        conn.execute("DELETE FROM notes WHERE id = ?1", params![note_id])
            .map_err(|e| Error::Storage(format!("failed to delete note: {e}")))?;
        Ok(())
    }

    /// Permanently remove a paper and its associated notes and caches from the local library.
    pub fn delete_paper(&self, paper_id: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap_or_else(|e| e.into_inner());
        let tx = conn
            .unchecked_transaction()
            .map_err(|e| Error::Storage(format!("failed to begin delete transaction: {e}")))?;
        tx.execute("DELETE FROM papers WHERE id = ?1", params![paper_id])
            .map_err(|e| Error::Storage(format!("failed to delete paper: {e}")))?;
        tx.execute("DELETE FROM papers_fts WHERE id = ?1", params![paper_id])
            .map_err(|e| Error::Storage(format!("failed to delete FTS row: {e}")))?;
        tx.execute("DELETE FROM notes WHERE paper_id = ?1", params![paper_id])
            .map_err(|e| Error::Storage(format!("failed to delete paper notes: {e}")))?;
        tx.execute("DELETE FROM summaries WHERE paper_id = ?1", params![paper_id])
            .map_err(|e| Error::Storage(format!("failed to delete paper summaries: {e}")))?;
        tx.execute("DELETE FROM reviews WHERE paper_id = ?1", params![paper_id])
            .map_err(|e| Error::Storage(format!("failed to delete paper reviews: {e}")))?;
        tx.execute(
            "DELETE FROM page_translations WHERE paper_id = ?1",
            params![paper_id],
        )
        .map_err(|e| Error::Storage(format!("failed to delete paper translations: {e}")))?;
        tx.commit()
            .map_err(|e| Error::Storage(format!("failed to commit delete transaction: {e}")))?;
        Ok(())
    }

    /// Fetch persisted saved/read flags and reading progress for a batch of paper IDs.
    pub fn get_states(&self, ids: &[String]) -> Result<Vec<PaperState>> {
        if ids.is_empty() {
            return Ok(Vec::new());
        }

        let conn = self.conn.lock().unwrap_or_else(|e| e.into_inner());
        let mut stmt = conn
            .prepare_cached("SELECT is_saved, is_read, last_page FROM papers WHERE id = ?1")
            .map_err(|e| Error::Storage(format!("failed to prepare state query: {e}")))?;

        let mut states = Vec::with_capacity(ids.len());
        for id in ids {
            if let Some((saved, read, last_page)) = stmt
                .query_row(params![id], |row| {
                    Ok((
                        row.get::<_, i64>(0)? != 0,
                        row.get::<_, i64>(1)? != 0,
                        row.get::<_, Option<i64>>(2)?,
                    ))
                })
                .optional()
                .map_err(|e| Error::Storage(format!("failed to read paper state: {e}")))?
            {
                states.push(PaperState {
                    id: id.clone(),
                    is_saved: saved,
                    is_read: read,
                    last_page: last_page
                        .and_then(|v| usize::try_from(v).ok())
                        .filter(|v| *v > 0),
                });
            }
        }

        Ok(states)
    }

    /// List or full-text search papers in the local library.
    pub fn list_library(
        &self,
        filter: LibraryFilter,
        query: Option<&str>,
        limit: usize,
    ) -> Result<Vec<LibraryPaper>> {
        let conn = self.conn.lock().unwrap_or_else(|e| e.into_inner());
        let limit = limit.clamp(1, LIBRARY_MAX_LIMIT) as i64;
        let filter_clause = match filter {
            LibraryFilter::All => "(p.is_saved = 1 OR p.is_read = 1)",
            LibraryFilter::Saved => "p.is_saved = 1",
            LibraryFilter::Read => "p.is_read = 1",
        };

        let raw_query = query.map(str::trim).unwrap_or_default();
        if !raw_query.is_empty() {
            let like_pattern = format!("%{}%", escape_like(raw_query));
            let fts_query = build_fts_query(raw_query);

            // Combine FTS5 title/abstract search with LIKE substring matching
            // across titles, abstracts, and saved notes so both CJK substrings
            // and user notes are searchable.
            let (sql, out) = if let Some(fts) = fts_query {
                let sql = format!(
                    "SELECT p.paper_json, p.is_saved, p.is_read, p.last_page, p.updated_at
                     FROM papers p
                     WHERE {filter_clause} AND (
                         p.id IN (SELECT id FROM papers_fts WHERE papers_fts MATCH ?1)
                         OR p.title LIKE ?2 ESCAPE '\\'
                         OR p.abstract_text LIKE ?2 ESCAPE '\\'
                         OR EXISTS (
                             SELECT 1 FROM notes n
                             WHERE n.paper_id = p.id
                               AND (n.quote LIKE ?2 ESCAPE '\\' OR n.note LIKE ?2 ESCAPE '\\')
                         )
                     )
                     ORDER BY p.updated_at DESC
                     LIMIT ?3"
                );
                let mut stmt = conn
                    .prepare(&sql)
                    .map_err(|e| Error::Storage(format!("failed to prepare library search: {e}")))?;
                let rows = stmt
                    .query_map(params![fts, like_pattern, limit], row_to_library_paper)
                    .map_err(|e| Error::Storage(format!("failed to execute library search: {e}")))?;
                let mut out = Vec::new();
                for row in rows {
                    match row {
                        Ok(item) => out.push(item),
                        Err(error) => {
                            tracing::warn!(%error, "skipping corrupt library row");
                        }
                    }
                }
                (sql, out)
            } else {
                let sql = format!(
                    "SELECT p.paper_json, p.is_saved, p.is_read, p.last_page, p.updated_at
                     FROM papers p
                     WHERE {filter_clause} AND (
                         p.title LIKE ?1 ESCAPE '\\'
                         OR p.abstract_text LIKE ?1 ESCAPE '\\'
                         OR EXISTS (
                             SELECT 1 FROM notes n
                             WHERE n.paper_id = p.id
                               AND (n.quote LIKE ?1 ESCAPE '\\' OR n.note LIKE ?1 ESCAPE '\\')
                         )
                     )
                     ORDER BY p.updated_at DESC
                     LIMIT ?2"
                );
                let mut stmt = conn
                    .prepare(&sql)
                    .map_err(|e| Error::Storage(format!("failed to prepare library search: {e}")))?;
                let rows = stmt
                    .query_map(params![like_pattern, limit], row_to_library_paper)
                    .map_err(|e| Error::Storage(format!("failed to execute library search: {e}")))?;
                let mut out = Vec::new();
                for row in rows {
                    match row {
                        Ok(item) => out.push(item),
                        Err(error) => {
                            tracing::warn!(%error, "skipping corrupt library row");
                        }
                    }
                }
                (sql, out)
            };
            let _ = sql;
            return Ok(out);
        }

        let sql = format!(
            "SELECT p.paper_json, p.is_saved, p.is_read, p.last_page, p.updated_at
             FROM papers p
             WHERE {filter_clause}
             ORDER BY p.updated_at DESC
             LIMIT ?1"
        );
        let mut stmt = conn
            .prepare(&sql)
            .map_err(|e| Error::Storage(format!("failed to prepare library query: {e}")))?;
        let rows = stmt
            .query_map(params![limit], row_to_library_paper)
            .map_err(|e| Error::Storage(format!("failed to execute library query: {e}")))?;

        let mut out = Vec::new();
        for row in rows {
            match row {
                Ok(item) => out.push(item),
                Err(error) => {
                    tracing::warn!(%error, "skipping corrupt library row");
                }
            }
        }
        Ok(out)
    }

    /// Look up a cached summary for `(paper_id, model, prompt_version)`.
    pub fn get_cached_summary(
        &self,
        paper_id: &str,
        model: &str,
        prompt_version: &str,
    ) -> Result<Option<Summary>> {
        let conn = self.conn.lock().unwrap_or_else(|e| e.into_inner());
        let raw: Option<String> = conn
            .query_row(
                "SELECT summary_json FROM summaries
                 WHERE paper_id = ?1 AND model = ?2 AND prompt_version = ?3",
                params![paper_id, model.trim(), prompt_version],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| Error::Storage(format!("failed to query cached summary: {e}")))?;

        match raw {
            Some(json) => match serde_json::from_str::<Summary>(&json) {
                Ok(summary) => Ok(Some(summary)),
                Err(error) => {
                    tracing::warn!(%error, paper_id, "ignoring corrupt cached summary");
                    Ok(None)
                }
            },
            None => Ok(None),
        }
    }

    /// Persist a validated summary under `(paper_id, model, prompt_version)`.
    pub fn put_cached_summary(&self, paper_id: &str, summary: &Summary) -> Result<()> {
        let model = summary.model.trim();
        if paper_id.trim().is_empty() || model.is_empty() {
            return Ok(());
        }

        let json = serde_json::to_string(summary)
            .map_err(|e| Error::Storage(format!("failed to serialize summary: {e}")))?;
        let now = Utc::now().to_rfc3339();
        let conn = self.conn.lock().unwrap_or_else(|e| e.into_inner());
        conn.execute(
            "INSERT INTO summaries (paper_id, model, prompt_version, summary_json, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(paper_id, model, prompt_version)
             DO UPDATE SET summary_json = excluded.summary_json, created_at = excluded.created_at",
            params![paper_id, model, summary.prompt_version, json, now],
        )
        .map_err(|e| Error::Storage(format!("failed to persist summary cache: {e}")))?;

        Ok(())
    }

    /// Look up a cached complete review for `(paper_id, context, model, prompt_version)`.
    pub fn get_cached_review(
        &self,
        paper_id: &str,
        context: ReviewContext,
        model: &str,
        prompt_version: &str,
    ) -> Result<Option<ReviewResult>> {
        let conn = self.conn.lock().unwrap_or_else(|e| e.into_inner());
        let raw: Option<String> = conn
            .query_row(
                "SELECT review_json FROM reviews
                 WHERE paper_id = ?1 AND context_kind = ?2 AND model = ?3 AND prompt_version = ?4",
                params![paper_id, review_context_key(context), model.trim(), prompt_version],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| Error::Storage(format!("failed to query cached review: {e}")))?;

        match raw {
            Some(json) => match serde_json::from_str::<ReviewResult>(&json) {
                Ok(review) => Ok(Some(review)),
                Err(error) => {
                    tracing::warn!(%error, paper_id, "ignoring corrupt cached review");
                    Ok(None)
                }
            },
            None => Ok(None),
        }
    }

    /// Persist a complete review result. Incomplete reviews (where any lens
    /// failed) are never cached so retrying always re-runs cleanly.
    pub fn put_cached_review(&self, review: &ReviewResult) -> Result<()> {
        if review.verdict == ReviewVerdict::Incomplete
            || review.paper_id.trim().is_empty()
            || review.model.trim().is_empty()
        {
            return Ok(());
        }

        let json = serde_json::to_string(review)
            .map_err(|e| Error::Storage(format!("failed to serialize review: {e}")))?;
        let now = Utc::now().to_rfc3339();
        let conn = self.conn.lock().unwrap_or_else(|e| e.into_inner());
        conn.execute(
            "INSERT INTO reviews (paper_id, context_kind, model, prompt_version, review_json, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(paper_id, context_kind, model, prompt_version)
             DO UPDATE SET review_json = excluded.review_json, created_at = excluded.created_at",
            params![
                review.paper_id,
                review_context_key(review.context),
                review.model.trim(),
                review.prompt_version,
                json,
                now
            ],
        )
        .map_err(|e| Error::Storage(format!("failed to persist review cache: {e}")))?;

        Ok(())
    }

    /// List all cached page translations for `(paper_id, model, prompt_version)` ordered by page.
    pub fn list_cached_page_translations(
        &self,
        paper_id: &str,
        model: &str,
        prompt_version: &str,
    ) -> Result<Vec<PageTranslation>> {
        let conn = self.conn.lock().unwrap_or_else(|e| e.into_inner());
        let mut stmt = conn
            .prepare(
                "SELECT translation_json FROM page_translations
                 WHERE paper_id = ?1 AND model = ?2 AND prompt_version = ?3
                 ORDER BY page ASC",
            )
            .map_err(|e| {
                Error::Storage(format!("failed to prepare page translations query: {e}"))
            })?;

        let rows = stmt
            .query_map(params![paper_id, model.trim(), prompt_version], |row| {
                row.get::<_, String>(0)
            })
            .map_err(|e| Error::Storage(format!("failed to query page translations: {e}")))?;

        let mut results = Vec::new();
        for row in rows {
            let json = row.map_err(|e| {
                Error::Storage(format!("failed to read page translation row: {e}"))
            })?;
            match serde_json::from_str::<PageTranslation>(&json) {
                Ok(item) => results.push(item),
                Err(error) => {
                    tracing::warn!(%error, paper_id, "ignoring corrupt cached page translation");
                }
            }
        }
        Ok(results)
    }

    /// Persist a page translation for `(paper_id, page, model, prompt_version)`.
    pub fn put_cached_page_translation(&self, translation: &PageTranslation) -> Result<()> {
        let model = translation.model.trim();
        if translation.paper_id.trim().is_empty()
            || translation.page == 0
            || model.is_empty()
            || translation.blocks.is_empty()
        {
            return Ok(());
        }

        let json = serde_json::to_string(translation)
            .map_err(|e| Error::Storage(format!("failed to serialize page translation: {e}")))?;
        let now = Utc::now().to_rfc3339();
        let conn = self.conn.lock().unwrap_or_else(|e| e.into_inner());
        conn.execute(
            "INSERT INTO page_translations
                (paper_id, page, model, prompt_version, translation_json, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(paper_id, page, model, prompt_version)
             DO UPDATE SET
                translation_json = excluded.translation_json,
                created_at = excluded.created_at",
            params![
                translation.paper_id,
                translation.page as i64,
                model,
                translation.prompt_version,
                json,
                now
            ],
        )
        .map_err(|e| Error::Storage(format!("failed to persist page translation cache: {e}")))?;

        Ok(())
    }

    /// Clear cached page translations for `(paper_id, model, prompt_version)`.
    pub fn clear_cached_page_translations(
        &self,
        paper_id: &str,
        model: &str,
        prompt_version: &str,
    ) -> Result<()> {
        let conn = self.conn.lock().unwrap_or_else(|e| e.into_inner());
        conn.execute(
            "DELETE FROM page_translations
             WHERE paper_id = ?1 AND model = ?2 AND prompt_version = ?3",
            params![paper_id, model.trim(), prompt_version],
        )
        .map_err(|e| Error::Storage(format!("failed to clear page translation cache: {e}")))?;
        Ok(())
    }
}

impl PaperStore for SqlitePaperStore {
    fn toggle_saved(&self, paper: &Paper) -> Result<bool> {
        Self::toggle_saved(self, paper)
    }

    fn set_read(&self, paper: &Paper, is_read: bool) -> Result<()> {
        Self::set_read(self, paper, is_read)
    }

    fn set_last_page(&self, paper: &Paper, page: usize) -> Result<()> {
        Self::set_last_page(self, paper, page)
    }

    fn get_last_page(&self, paper_id: &str) -> Result<Option<usize>> {
        Self::get_last_page(self, paper_id)
    }

    fn get_states(&self, ids: &[String]) -> Result<Vec<PaperState>> {
        Self::get_states(self, ids)
    }

    fn list_library(
        &self,
        filter: LibraryFilter,
        query: Option<&str>,
        limit: usize,
    ) -> Result<Vec<LibraryPaper>> {
        Self::list_library(self, filter, query, limit)
    }

    fn list_notes(&self, paper_id: &str) -> Result<Vec<PaperNote>> {
        Self::list_notes(self, paper_id)
    }

    fn add_note(
        &self,
        paper: &Paper,
        page: Option<usize>,
        quote: &str,
        note: &str,
    ) -> Result<PaperNote> {
        Self::add_note(self, paper, page, quote, note)
    }

    fn delete_note(&self, note_id: i64) -> Result<()> {
        Self::delete_note(self, note_id)
    }

    fn delete_paper(&self, paper_id: &str) -> Result<()> {
        Self::delete_paper(self, paper_id)
    }

    fn get_cached_summary(
        &self,
        paper_id: &str,
        model: &str,
        prompt_version: &str,
    ) -> Result<Option<Summary>> {
        Self::get_cached_summary(self, paper_id, model, prompt_version)
    }

    fn put_cached_summary(&self, paper_id: &str, summary: &Summary) -> Result<()> {
        Self::put_cached_summary(self, paper_id, summary)
    }

    fn get_cached_review(
        &self,
        paper_id: &str,
        context: ReviewContext,
        model: &str,
        prompt_version: &str,
    ) -> Result<Option<ReviewResult>> {
        Self::get_cached_review(self, paper_id, context, model, prompt_version)
    }

    fn put_cached_review(&self, review: &ReviewResult) -> Result<()> {
        Self::put_cached_review(self, review)
    }

    fn list_cached_page_translations(
        &self,
        paper_id: &str,
        model: &str,
        prompt_version: &str,
    ) -> Result<Vec<PageTranslation>> {
        Self::list_cached_page_translations(self, paper_id, model, prompt_version)
    }

    fn put_cached_page_translation(&self, translation: &PageTranslation) -> Result<()> {
        Self::put_cached_page_translation(self, translation)
    }

    fn clear_cached_page_translations(
        &self,
        paper_id: &str,
        model: &str,
        prompt_version: &str,
    ) -> Result<()> {
        Self::clear_cached_page_translations(self, paper_id, model, prompt_version)
    }
}

fn upsert_paper_locked(
    conn: &Connection,
    paper: &Paper,
    is_saved: bool,
    is_read: bool,
) -> Result<()> {
    let paper_json = serde_json::to_string(paper)
        .map_err(|e| Error::Storage(format!("failed to serialize paper: {e}")))?;
    let now = Utc::now().to_rfc3339();

    let tx = conn
        .unchecked_transaction()
        .map_err(|e| Error::Storage(format!("failed to begin upsert transaction: {e}")))?;

    tx.execute(
        "INSERT INTO papers (id, paper_json, title, abstract_text, is_saved, is_read, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT(id) DO UPDATE SET
             paper_json = excluded.paper_json,
             title = excluded.title,
             abstract_text = excluded.abstract_text,
             is_saved = excluded.is_saved,
             is_read = excluded.is_read,
             updated_at = excluded.updated_at",
        params![
            paper.id,
            paper_json,
            paper.title,
            paper.abstract_text,
            i64::from(is_saved),
            i64::from(is_read),
            now
        ],
    )
    .map_err(|e| Error::Storage(format!("failed to upsert paper: {e}")))?;

    tx.execute("DELETE FROM papers_fts WHERE id = ?1", params![paper.id])
        .map_err(|e| Error::Storage(format!("failed to refresh FTS row: {e}")))?;
    tx.execute(
        "INSERT INTO papers_fts (id, title, abstract_text) VALUES (?1, ?2, ?3)",
        params![paper.id, paper.title, paper.abstract_text],
    )
    .map_err(|e| Error::Storage(format!("failed to index paper in FTS5: {e}")))?;

    tx.commit()
        .map_err(|e| Error::Storage(format!("failed to commit upsert transaction: {e}")))?;

    Ok(())
}

fn row_to_library_paper(row: &rusqlite::Row<'_>) -> rusqlite::Result<LibraryPaper> {
    let json: String = row.get(0)?;
    let is_saved = row.get::<_, i64>(1)? != 0;
    let is_read = row.get::<_, i64>(2)? != 0;
    let last_page_raw: Option<i64> = row.get(3)?;
    let updated_raw: String = row.get(4)?;

    let paper: Paper = serde_json::from_str(&json).map_err(|e| {
        rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, Box::new(e))
    })?;
    let updated_at = DateTime::parse_from_rfc3339(&updated_raw)
        .map(|dt| dt.with_timezone(&Utc))
        .unwrap_or_else(|_| Utc::now());

    Ok(LibraryPaper {
        paper,
        is_saved,
        is_read,
        last_page: last_page_raw
            .and_then(|v| usize::try_from(v).ok())
            .filter(|v| *v > 0),
        updated_at,
    })
}

fn escape_like(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        match ch {
            '\\' | '%' | '_' => {
                out.push('\\');
                out.push(ch);
            }
            other => out.push(other),
        }
    }
    out
}

fn review_context_key(context: ReviewContext) -> &'static str {
    match context {
        ReviewContext::Abstract => "abstract",
        ReviewContext::FullText => "full_text",
    }
}

/// Convert a free-text query into a safe FTS5 `MATCH` expression by quoting
/// each alphanumeric token with prefix matching (`"token"*`), preventing FTS5
/// operator syntax errors on punctuation such as `-`, `:`, `"`, or `/`.
fn build_fts_query(raw: &str) -> Option<String> {
    let tokens: Vec<String> = raw
        .split(|c: char| !c.is_alphanumeric())
        .map(str::trim)
        .filter(|token| !token.is_empty())
        .map(|token| format!("\"{token}\"*"))
        .collect();

    if tokens.is_empty() {
        None
    } else {
        Some(tokens.join(" AND "))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use paperflow_core::{PersonaId, PersonaOutcome, PersonaReview, Source, Stance};

    fn sample_paper(id: &str, title: &str, abstract_text: &str) -> Paper {
        Paper {
            id: id.into(),
            title: title.into(),
            authors: vec!["Alice".into()],
            abstract_text: abstract_text.into(),
            categories: vec!["cs.AI".into()],
            published: Utc::now(),
            pdf_url: format!("https://arxiv.org/pdf/{id}"),
            source: Source::Arxiv,
            venue: None,
        }
    }

    #[test]
    fn toggle_save_mark_read_and_fts_search() {
        let store = SqlitePaperStore::open_in_memory().expect("store should open");
        let p1 = sample_paper(
            "2501.0001",
            "Self-Supervised Diffusion Models",
            "We propose a faster sampler.",
        );
        let p2 = sample_paper(
            "2501.0002",
            "Reinforcement Learning for Robotics",
            "Control policies on quadrupeds.",
        );

        assert!(store.toggle_saved(&p1).unwrap());
        store.set_read(&p2, true).unwrap();

        let states = store
            .get_states(&[p1.id.clone(), p2.id.clone(), "missing".into()])
            .unwrap();
        assert_eq!(states.len(), 2);
        assert!(states.iter().any(|s| s.id == p1.id && s.is_saved && !s.is_read));
        assert!(states.iter().any(|s| s.id == p2.id && !s.is_saved && s.is_read));

        // FTS5 query with punctuation must not error and should match p1 only.
        let hits = store
            .list_library(LibraryFilter::All, Some("self-supervised: diff"), 20)
            .unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].paper.id, p1.id);

        // Unsaving removes p1 from Saved filter while preserving read state.
        store.set_read(&p1, true).unwrap();
        assert!(!store.toggle_saved(&p1).unwrap());
        let saved = store.list_library(LibraryFilter::Saved, None, 20).unwrap();
        assert!(saved.is_empty());
        let updated = store.get_states(std::slice::from_ref(&p1.id)).unwrap();
        assert_eq!(updated.len(), 1);
        assert!(!updated[0].is_saved);
        assert!(updated[0].is_read);
    }

    #[test]
    fn caches_summaries_and_invalidates_on_model_or_prompt_version_change() {
        let store = SqlitePaperStore::open_in_memory().expect("store should open");
        let summary = Summary {
            short: "一句话".into(),
            detailed: "详细分析".into(),
            key_points: vec!["要点一".into()],
            model: "deepseek-chat".into(),
            prompt_version: Summary::PROMPT_VERSION.into(),
        };

        store.put_cached_summary("p1", &summary).unwrap();
        assert_eq!(
            store
                .get_cached_summary(
                    "p1",
                    "deepseek-chat",
                    Summary::prompt_version_for(paperflow_core::OutputLanguage::Zh)
                )
                .unwrap(),
            Some(summary.clone())
        );
        // English cache key (`v1-en`) must stay isolated from Chinese (`v1`).
        assert!(
            store
                .get_cached_summary(
                    "p1",
                    "deepseek-chat",
                    Summary::prompt_version_for(paperflow_core::OutputLanguage::En)
                )
                .unwrap()
                .is_none()
        );
        let en_summary = Summary {
            short: "One-sentence summary".into(),
            detailed: "Detailed English analysis.".into(),
            key_points: vec!["Point one".into()],
            model: "deepseek-chat".into(),
            prompt_version: Summary::prompt_version_for(paperflow_core::OutputLanguage::En).into(),
        };
        store.put_cached_summary("p1", &en_summary).unwrap();
        assert_eq!(
            store
                .get_cached_summary(
                    "p1",
                    "deepseek-chat",
                    Summary::prompt_version_for(paperflow_core::OutputLanguage::En)
                )
                .unwrap(),
            Some(en_summary)
        );
        assert_eq!(
            store
                .get_cached_summary(
                    "p1",
                    "deepseek-chat",
                    Summary::prompt_version_for(paperflow_core::OutputLanguage::Zh)
                )
                .unwrap(),
            Some(summary)
        );
        assert!(
            store
                .get_cached_summary("p1", "gpt-4o-mini", Summary::PROMPT_VERSION)
                .unwrap()
                .is_none()
        );
        assert!(
            store
                .get_cached_summary("p1", "deepseek-chat", "v2")
                .unwrap()
                .is_none()
        );
    }

    #[test]
    fn caches_complete_reviews_per_context_and_skips_incomplete() {
        let store = SqlitePaperStore::open_in_memory().expect("store should open");
        let mk_review = |verdict, context| ReviewResult {
            paper_id: "p1".into(),
            outcomes: vec![PersonaOutcome::Ok {
                review: PersonaReview {
                    persona: PersonaId::Rigor,
                    stance: Stance::Support,
                    confidence: 80,
                    summary: "solid".into(),
                    strengths: vec!["good".into()],
                    concerns: vec!["minor".into()],
                    riskiest_claim: "claim".into(),
                    would_change_mind: "ablation".into(),
                    model: "deepseek-chat".into(),
                },
            }],
            verdict,
            context,
            model: "deepseek-chat".into(),
            prompt_version: ReviewResult::PROMPT_VERSION.into(),
        };

        let incomplete = mk_review(ReviewVerdict::Incomplete, ReviewContext::FullText);
        store.put_cached_review(&incomplete).unwrap();
        assert!(
            store
                .get_cached_review(
                    "p1",
                    ReviewContext::FullText,
                    "deepseek-chat",
                    ReviewResult::PROMPT_VERSION
                )
                .unwrap()
                .is_none()
        );

        let complete = mk_review(
            ReviewVerdict::Consensus {
                stance: Stance::Support,
            },
            ReviewContext::FullText,
        );
        store.put_cached_review(&complete).unwrap();
        assert_eq!(
            store
                .get_cached_review(
                    "p1",
                    ReviewContext::FullText,
                    "deepseek-chat",
                    ReviewResult::PROMPT_VERSION
                )
                .unwrap(),
            Some(complete)
        );
        // Abstract cache key must remain distinct from FullText.
        assert!(
            store
                .get_cached_review(
                    "p1",
                    ReviewContext::Abstract,
                    "deepseek-chat",
                    ReviewResult::PROMPT_VERSION
                )
                .unwrap()
                .is_none()
        );
    }

    #[cfg(unix)]
    #[test]
    fn disk_database_uses_private_permissions() {
        use std::os::unix::fs::PermissionsExt;

        let dir = std::env::temp_dir().join(format!(
            "paperflow-sqlite-test-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        let db_path = dir.join("paperflow.db");

        let store = SqlitePaperStore::open(&db_path).expect("disk store should open");
        let paper = sample_paper("p1", "Title", "Abstract");
        assert!(store.toggle_saved(&paper).unwrap());

        let mode = fs::metadata(&db_path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);

        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn persists_reading_progress_and_notes_per_paper() {
        let store = SqlitePaperStore::open_in_memory().expect("store should open");
        let p1 = sample_paper("2502.0001", "Flow Matching", "Fast generative ODEs.");

        assert_eq!(store.get_last_page(&p1.id).unwrap(), None);

        store.set_last_page(&p1, 7).unwrap();
        assert_eq!(store.get_last_page(&p1.id).unwrap(), Some(7));

        // Toggling saved must preserve last_page and read status.
        assert!(store.toggle_saved(&p1).unwrap());
        let states = store.get_states(std::slice::from_ref(&p1.id)).unwrap();
        assert_eq!(states.len(), 1);
        assert!(states[0].is_saved);
        assert!(states[0].is_read);
        assert_eq!(states[0].last_page, Some(7));

        // Empty quote + empty note must be rejected.
        assert!(store.add_note(&p1, Some(3), "   ", " ").is_err());

        let n1 = store
            .add_note(&p1, Some(3), "Theorem 1", "Check boundary condition.")
            .unwrap();
        let n2 = store
            .add_note(&p1, Some(7), "", "Great ablation on step count.")
            .unwrap();

        let listed = store.list_notes(&p1.id).unwrap();
        assert_eq!(listed.len(), 2);
        // Newest note comes first.
        assert_eq!(listed[0].id, n2.id);
        assert_eq!(listed[0].page, Some(7));
        assert_eq!(listed[1].id, n1.id);
        assert_eq!(listed[1].quote, "Theorem 1");

        store.delete_note(n1.id).unwrap();
        let after_delete = store.list_notes(&p1.id).unwrap();
        assert_eq!(after_delete.len(), 1);
        assert_eq!(after_delete[0].id, n2.id);
    }

    #[test]
    fn caches_and_isolates_page_translations_by_model_and_language() {
        let store = SqlitePaperStore::open_in_memory().expect("store should open");
        let zh_ver = paperflow_core::PageTranslation::prompt_version_for(
            paperflow_core::TranslationLanguage::ZhCn,
            paperflow_core::PageTranslationEngine::Fast,
        );
        let en_ver = paperflow_core::PageTranslation::prompt_version_for(
            paperflow_core::TranslationLanguage::En,
            paperflow_core::PageTranslationEngine::Fast,
        );
        let p2 = paperflow_core::PageTranslation {
            paper_id: "2612.22573".into(),
            page: 2,
            blocks: vec![paperflow_core::TranslatedBlock {
                id: 1,
                text: "第二页译文".into(),
            }],
            model: paperflow_core::PageTranslation::FAST_MODEL.into(),
            prompt_version: zh_ver.into(),
        };
        let p1 = paperflow_core::PageTranslation {
            paper_id: "2612.22573".into(),
            page: 1,
            blocks: vec![paperflow_core::TranslatedBlock {
                id: 1,
                text: "第一页译文".into(),
            }],
            model: paperflow_core::PageTranslation::FAST_MODEL.into(),
            prompt_version: zh_ver.into(),
        };

        store.put_cached_page_translation(&p2).unwrap();
        store.put_cached_page_translation(&p1).unwrap();

        let listed = store
            .list_cached_page_translations(
                "2612.22573",
                paperflow_core::PageTranslation::FAST_MODEL,
                zh_ver,
            )
            .unwrap();
        assert_eq!(listed.len(), 2);
        assert_eq!(listed[0].page, 1);
        assert_eq!(listed[1].page, 2);

        // English cache key must remain isolated.
        assert!(
            store
                .list_cached_page_translations(
                    "2612.22573",
                    paperflow_core::PageTranslation::FAST_MODEL,
                    en_ver
                )
                .unwrap()
                .is_empty()
        );

        store
            .clear_cached_page_translations(
                "2612.22573",
                paperflow_core::PageTranslation::FAST_MODEL,
                zh_ver,
            )
            .unwrap();
        assert!(
            store
                .list_cached_page_translations(
                    "2612.22573",
                    paperflow_core::PageTranslation::FAST_MODEL,
                    zh_ver
                )
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn list_library_searches_cjk_and_notes_and_returns_last_page() {
        let store = SqlitePaperStore::open_in_memory().expect("store should open");
        let p1 = sample_paper(
            "2502.11111",
            "Diffusion Policies for Manipulation",
            "Visuomotor diffusion policy abstract.",
        );
        let p2 = sample_paper(
            "2502.22222",
            "Reinforcement Learning with Human Feedback",
            "Alignment reward modeling abstract.",
        );

        store.toggle_saved(&p1).unwrap();
        store.set_last_page(&p1, 9).unwrap();
        store
            .add_note(&p1, Some(4), "Table 3 ablation", "关键消融实验证明 100% 提升")
            .unwrap();
        store.toggle_saved(&p2).unwrap();

        // Fast-path set_last_page updates page and preserves saved state.
        store.set_last_page(&p1, 11).unwrap();
        assert_eq!(store.get_last_page(&p1.id).unwrap(), Some(11));

        let all = store.list_library(LibraryFilter::All, None, 20).unwrap();
        let entry1 = all.iter().find(|item| item.paper.id == p1.id).unwrap();
        assert_eq!(entry1.last_page, Some(11));
        assert!(entry1.is_saved);

        // CJK substring match inside user notes must find the paper.
        let cjk_hits = store
            .list_library(LibraryFilter::All, Some("消融实验"), 20)
            .unwrap();
        assert_eq!(cjk_hits.len(), 1);
        assert_eq!(cjk_hits[0].paper.id, p1.id);

        // Literal `%` in query must not act as an unescaped SQL wildcard matching p2.
        let pct_hits = store
            .list_library(LibraryFilter::All, Some("100%"), 20)
            .unwrap();
        assert_eq!(pct_hits.len(), 1);
        assert_eq!(pct_hits[0].paper.id, p1.id);
    }

    #[test]
    fn delete_paper_removes_record_notes_and_caches() {
        let store = SqlitePaperStore::open_in_memory().expect("store should open");
        let p1 = sample_paper("local:zombie-123", "Old Draft PDF", "");
        store.set_read(&p1, true).unwrap();
        store.add_note(&p1, Some(2), "quote", "note").unwrap();
        store
            .put_cached_summary(
                &p1.id,
                &paperflow_core::Summary {
                    short: "s".into(),
                    detailed: "d".into(),
                    key_points: vec!["k".into()],
                    model: "m".into(),
                    prompt_version: "v1".into(),
                },
            )
            .unwrap();

        store.delete_paper(&p1.id).unwrap();

        assert!(
            store
                .list_library(LibraryFilter::All, None, 20)
                .unwrap()
                .is_empty()
        );
        assert!(store.list_notes(&p1.id).unwrap().is_empty());
        assert!(
            store
                .get_cached_summary(&p1.id, "m", "v1")
                .unwrap()
                .is_none()
        );
        assert!(store.get_states(&[p1.id]).unwrap().is_empty());
    }
}
