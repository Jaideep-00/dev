use devchat_crypto::dpapi::{protect_secret, unprotect_secret};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::path::Path;
use thiserror::Error;

pub const MAX_WORKSPACE_JSON_BYTES: usize = 16 * 1024 * 1024;
pub const MAX_INDEX_ID_BYTES: usize = 128;
pub const MAX_INDEX_AUTHOR_BYTES: usize = 128;
pub const MAX_INDEX_BODY_BYTES: usize = 64 * 1024;
pub const MAX_FTS_QUERY_BYTES: usize = 256;
pub const MAX_FTS_SEARCH_LIMIT: usize = 200;

#[derive(Debug, Error)]
pub enum StoreError {
    #[error("sqlite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("crypto error: {0}")]
    Crypto(#[from] devchat_crypto::CryptoError),
    #[error("invalid protected payload encoding")]
    InvalidPayload,
    #[error("invalid store input: {0}")]
    InvalidInput(&'static str),
    #[error("utf-8 decode error: {0}")]
    Utf8(#[from] std::string::FromUtf8Error),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FtsSearchHit {
    pub message_id: String,
    pub room_id: String,
    pub author_name: String,
    pub body: String,
}

fn encode_protected_payload(author_name: &str, body: &str) -> Result<Vec<u8>, StoreError> {
    let author_bytes = author_name.as_bytes();
    let author_len = u32::try_from(author_bytes.len()).map_err(|_| StoreError::InvalidPayload)?;
    let mut out = Vec::with_capacity(4 + author_bytes.len() + body.len());
    out.extend_from_slice(&author_len.to_le_bytes());
    out.extend_from_slice(author_bytes);
    out.extend_from_slice(body.as_bytes());
    Ok(out)
}

fn decode_protected_payload(raw: &[u8]) -> Result<(String, String), StoreError> {
    if raw.len() < 4 {
        return Err(StoreError::InvalidPayload);
    }
    let author_len = u32::from_le_bytes([raw[0], raw[1], raw[2], raw[3]]) as usize;
    let end = 4usize
        .checked_add(author_len)
        .ok_or(StoreError::InvalidPayload)?;
    if end > raw.len() {
        return Err(StoreError::InvalidPayload);
    }
    let author_name = String::from_utf8(raw[4..end].to_vec())?;
    let body = String::from_utf8(raw[end..].to_vec())?;
    Ok((author_name, body))
}

/// Local persistence store.
///
/// On disk (`conn`), both workspace state and indexed message payloads are
/// encrypted at rest with Windows DPAPI (`CryptProtectData`). Full-text search
/// (`fts_conn`) lives strictly in memory and is hydrated from the DPAPI-protected
/// index on startup so no plaintext message bodies or FTS shadow tables touch disk.
pub struct LocalStore {
    conn: Connection,
    fts_conn: Connection,
}

impl LocalStore {
    pub fn open(path: &Path) -> Result<Self, StoreError> {
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let conn = Connection::open(path)?;
        let fts_conn = Connection::open_in_memory()?;
        let mut store = Self { conn, fts_conn };
        store.init_schema()?;
        store.migrate_legacy_plaintext_index()?;
        store.hydrate_memory_fts()?;
        Ok(store)
    }

    pub fn open_in_memory() -> Result<Self, StoreError> {
        let conn = Connection::open_in_memory()?;
        let fts_conn = Connection::open_in_memory()?;
        let mut store = Self { conn, fts_conn };
        store.init_schema()?;
        store.migrate_legacy_plaintext_index()?;
        store.hydrate_memory_fts()?;
        Ok(store)
    }

    fn init_schema(&self) -> Result<(), StoreError> {
        self.conn.execute_batch(
            r#"
            PRAGMA journal_mode = WAL;
            PRAGMA foreign_keys = ON;

            CREATE TABLE IF NOT EXISTS workspace_state (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                protected_blob BLOB NOT NULL,
                updated_at_ms INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS protected_message_index (
                message_id TEXT PRIMARY KEY,
                room_id TEXT NOT NULL,
                protected_payload BLOB NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_protected_message_room
                ON protected_message_index(room_id);
            "#,
        )?;

        self.fts_conn.execute_batch(
            r#"
            CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
                message_id UNINDEXED,
                room_id UNINDEXED,
                author_name,
                body
            );
            "#,
        )?;
        Ok(())
    }

    fn table_exists(&self, name: &str) -> Result<bool, StoreError> {
        let count: i64 = self.conn.query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE (type = 'table' OR type = 'view') AND name = ?1",
            params![name],
            |row| row.get(0),
        )?;
        Ok(count > 0)
    }

    /// Atomically migrates any legacy plaintext `message_index` rows into
    /// DPAPI-protected `protected_message_index` without deleting user data,
    /// then drops the plaintext `message_index` and `messages_fts` tables from
    /// disk and vacuums. If encryption fails on any row, the transaction rolls
    /// back and legacy data remains intact.
    fn migrate_legacy_plaintext_index(&mut self) -> Result<(), StoreError> {
        let has_legacy_index = self.table_exists("message_index")?;
        let has_legacy_fts = self.table_exists("messages_fts")?;

        if !has_legacy_index && !has_legacy_fts {
            return Ok(());
        }

        let tx = self.conn.transaction()?;
        if has_legacy_index {
            let mut stmt = tx.prepare(
                "SELECT message_id, room_id, author_name, body FROM message_index",
            )?;
            let rows = stmt.query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                ))
            })?;

            let mut migrated = Vec::new();
            for row in rows {
                migrated.push(row?);
            }
            drop(stmt);

            for (message_id, room_id, author_name, body) in migrated {
                let payload_bytes = encode_protected_payload(&author_name, &body)?;
                let protected = protect_secret(&payload_bytes)?;
                tx.execute(
                    r#"
                    INSERT OR IGNORE INTO protected_message_index (message_id, room_id, protected_payload)
                    VALUES (?1, ?2, ?3)
                    "#,
                    params![message_id, room_id, protected],
                )?;
            }
        }

        tx.execute_batch(
            r#"
            DROP TABLE IF EXISTS messages_fts;
            DROP TABLE IF EXISTS message_index;
            "#,
        )?;
        tx.commit()?;

        self.conn.execute_batch(
            r#"
            PRAGMA wal_checkpoint(TRUNCATE);
            VACUUM;
            "#,
        )?;
        Ok(())
    }

    fn hydrate_memory_fts(&self) -> Result<(), StoreError> {
        let mut stmt = self.conn.prepare(
            "SELECT message_id, room_id, protected_payload FROM protected_message_index",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, Vec<u8>>(2)?,
            ))
        })?;

        for row in rows {
            let (message_id, room_id, blob) = row?;
            let raw = match unprotect_secret(&blob) {
                Ok(bytes) => bytes,
                Err(err @ devchat_crypto::CryptoError::UnsupportedPlatform) => {
                    return Err(StoreError::Crypto(err));
                }
                Err(_) => continue,
            };
            let Ok((author_name, body)) = decode_protected_payload(&raw) else {
                continue;
            };
            self.fts_conn.execute(
                "INSERT INTO messages_fts (message_id, room_id, author_name, body) VALUES (?1, ?2, ?3, ?4)",
                params![message_id, room_id, author_name, body],
            )?;
        }
        Ok(())
    }

    /// Saves the full workspace JSON encrypted via Windows DPAPI on Windows hosts.
    pub fn save_workspace_json(&self, workspace_json: &str, now_ms: i64) -> Result<(), StoreError> {
        if workspace_json.is_empty() || workspace_json.len() > MAX_WORKSPACE_JSON_BYTES {
            return Err(StoreError::InvalidInput("workspace JSON length out of bounds"));
        }
        let protected = protect_secret(workspace_json.as_bytes())?;
        self.conn.execute(
            r#"
            INSERT INTO workspace_state (id, protected_blob, updated_at_ms)
            VALUES (1, ?1, ?2)
            ON CONFLICT(id) DO UPDATE SET
                protected_blob = excluded.protected_blob,
                updated_at_ms = excluded.updated_at_ms
            "#,
            params![protected, now_ms],
        )?;
        Ok(())
    }

    /// Loads and DPAPI-unprotects the stored workspace JSON, if present.
    pub fn load_workspace_json(&self) -> Result<Option<String>, StoreError> {
        let blob: Option<Vec<u8>> = self
            .conn
            .query_row(
                "SELECT protected_blob FROM workspace_state WHERE id = 1",
                [],
                |row| row.get(0),
            )
            .optional()?;

        match blob {
            Some(bytes) => {
                let raw = unprotect_secret(&bytes)?;
                Ok(Some(String::from_utf8(raw)?))
            }
            None => Ok(None),
        }
    }

    /// Indexes a message using DPAPI-protected on-disk storage and an in-memory FTS5 index.
    pub fn index_message(
        &self,
        message_id: &str,
        room_id: &str,
        author_name: &str,
        body: &str,
    ) -> Result<(), StoreError> {
        if message_id.is_empty() || message_id.len() > MAX_INDEX_ID_BYTES {
            return Err(StoreError::InvalidInput("message id length out of bounds"));
        }
        if room_id.is_empty() || room_id.len() > MAX_INDEX_ID_BYTES {
            return Err(StoreError::InvalidInput("room id length out of bounds"));
        }
        if author_name.is_empty() || author_name.len() > MAX_INDEX_AUTHOR_BYTES {
            return Err(StoreError::InvalidInput("author name length out of bounds"));
        }
        if body.len() > MAX_INDEX_BODY_BYTES {
            return Err(StoreError::InvalidInput("message body exceeds index ceiling"));
        }
        let payload_bytes = encode_protected_payload(author_name, body)?;
        let protected = protect_secret(&payload_bytes)?;
        self.conn.execute(
            r#"
            INSERT OR REPLACE INTO protected_message_index (message_id, room_id, protected_payload)
            VALUES (?1, ?2, ?3)
            "#,
            params![message_id, room_id, protected],
        )?;

        self.fts_conn.execute(
            "DELETE FROM messages_fts WHERE message_id = ?1",
            params![message_id],
        )?;
        self.fts_conn.execute(
            "INSERT INTO messages_fts (message_id, room_id, author_name, body) VALUES (?1, ?2, ?3, ?4)",
            params![message_id, room_id, author_name, body],
        )?;
        Ok(())
    }

    /// Executes an instant SQLite FTS5 search within a room using the in-memory index.
    pub fn search_room_fts(
        &self,
        room_id: &str,
        query: &str,
        limit: usize,
    ) -> Result<Vec<FtsSearchHit>, StoreError> {
        if room_id.is_empty() || room_id.len() > MAX_INDEX_ID_BYTES {
            return Err(StoreError::InvalidInput("room id length out of bounds"));
        }
        let trimmed = query.trim();
        if trimmed.is_empty() || limit == 0 {
            return Ok(Vec::new());
        }
        if trimmed.len() > MAX_FTS_QUERY_BYTES {
            return Err(StoreError::InvalidInput("search query too long"));
        }
        let capped_limit = limit.clamp(1, MAX_FTS_SEARCH_LIMIT);

        let mut stmt = self.fts_conn.prepare(
            r#"
            SELECT message_id, room_id, author_name, body
            FROM messages_fts
            WHERE room_id = ?1 AND messages_fts MATCH ?2
            LIMIT ?3
            "#,
        )?;

        let rows = stmt.query_map(params![room_id, trimmed, capped_limit as i64], |row| {
            Ok(FtsSearchHit {
                message_id: row.get(0)?,
                room_id: row.get(1)?,
                author_name: row.get(2)?,
                body: row.get(3)?,
            })
        })?;

        let mut hits = Vec::new();
        for hit in rows {
            hits.push(hit?);
        }
        Ok(hits)
    }

    /// Deletes indexed history for a specific room from both disk and memory.
    pub fn delete_room_messages(&self, room_id: &str) -> Result<(), StoreError> {
        if room_id.is_empty() || room_id.len() > MAX_INDEX_ID_BYTES {
            return Err(StoreError::InvalidInput("room id length out of bounds"));
        }
        self.conn.execute(
            "DELETE FROM protected_message_index WHERE room_id = ?1",
            params![room_id],
        )?;
        self.fts_conn.execute(
            "DELETE FROM messages_fts WHERE room_id = ?1",
            params![room_id],
        )?;
        Ok(())
    }

    pub fn clear_workspace(&self) -> Result<(), StoreError> {
        self.conn.execute_batch(
            r#"
            DELETE FROM workspace_state;
            DELETE FROM protected_message_index;
            PRAGMA wal_checkpoint(TRUNCATE);
            VACUUM;
            "#,
        )?;
        self.fts_conn.execute_batch("DELETE FROM messages_fts;")?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn unique_temp_db_path(label: &str) -> std::path::PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        std::env::temp_dir().join(format!("devchat_test_{label}_{nanos}.db"))
    }

    #[test]
    fn saves_loads_and_searches_fts5() {
        let store = LocalStore::open_in_memory().unwrap();
        store
            .save_workspace_json(r#"{"theme":"dark"}"#, 1_700_000_000_000)
            .unwrap();
        let loaded = store.load_workspace_json().unwrap().unwrap();
        assert_eq!(loaded, r#"{"theme":"dark"}"#);

        store
            .index_message(
                "a:1",
                "room-1",
                "Jaideep",
                "Compiled Rust SQLite FTS5 index cleanly",
            )
            .unwrap();
        let hits = store.search_room_fts("room-1", "SQLite", 10).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].message_id, "a:1");
        assert_eq!(hits[0].body, "Compiled Rust SQLite FTS5 index cleanly");

        store.delete_room_messages("room-1").unwrap();
        assert!(store.search_room_fts("room-1", "SQLite", 10).unwrap().is_empty());
    }

    #[test]
    fn stores_no_plaintext_on_disk_and_migrates_legacy_tables() {
        let db_path = unique_temp_db_path("phase5_migrate");

        // Create a legacy plaintext SQLite database with old tables.
        {
            let legacy = Connection::open(&db_path).unwrap();
            legacy
                .execute_batch(
                    r#"
                    CREATE TABLE message_index (
                        message_id TEXT PRIMARY KEY,
                        room_id TEXT NOT NULL,
                        author_name TEXT NOT NULL,
                        body TEXT NOT NULL
                    );
                    CREATE VIRTUAL TABLE messages_fts USING fts5(
                        message_id UNINDEXED,
                        room_id UNINDEXED,
                        author_name,
                        body
                    );
                    INSERT INTO message_index (message_id, room_id, author_name, body)
                    VALUES ('a:1', 'room-legacy', 'Alice', 'LEGACY_PLAINTEXT_SECRET_TOKEN_98765');
                    INSERT INTO messages_fts (message_id, room_id, author_name, body)
                    VALUES ('a:1', 'room-legacy', 'Alice', 'LEGACY_PLAINTEXT_SECRET_TOKEN_98765');
                    "#,
                )
                .unwrap();
        }

        // Opening with LocalStore migrates legacy rows, scrubs plaintext tables,
        // and hydrates in-memory FTS5 search.
        {
            let store = LocalStore::open(&db_path).unwrap();
            store
                .index_message(
                    "b:2",
                    "room-legacy",
                    "Bob",
                    "NEW_PROTECTED_MESSAGE_TOKEN_12345",
                )
                .unwrap();

            let legacy_hits = store
                .search_room_fts("room-legacy", "LEGACY_PLAINTEXT_SECRET_TOKEN_98765", 10)
                .unwrap();
            assert_eq!(legacy_hits.len(), 1);
            assert_eq!(legacy_hits[0].author_name, "Alice");

            let new_hits = store
                .search_room_fts("room-legacy", "NEW_PROTECTED_MESSAGE_TOKEN_12345", 10)
                .unwrap();
            assert_eq!(new_hits.len(), 1);
            assert_eq!(new_hits[0].author_name, "Bob");
        }

        // Re-opening after restart preserves searchability from DPAPI-protected store.
        {
            let reopened = LocalStore::open(&db_path).unwrap();
            assert_eq!(
                reopened
                    .search_room_fts("room-legacy", "NEW_PROTECTED_MESSAGE_TOKEN_12345", 10)
                    .unwrap()
                    .len(),
                1
            );
            assert!(!reopened.table_exists("message_index").unwrap());
            assert!(!reopened.table_exists("messages_fts").unwrap());
        }

        // On Windows (where DPAPI is active), verify raw DB bytes contain zero plaintext message bodies.
        if devchat_crypto::dpapi::is_dpapi_active() {
            let db_bytes = std::fs::read(&db_path).unwrap();
            let as_lossy = String::from_utf8_lossy(&db_bytes);
            assert!(!as_lossy.contains("LEGACY_PLAINTEXT_SECRET_TOKEN_98765"));
            assert!(!as_lossy.contains("NEW_PROTECTED_MESSAGE_TOKEN_12345"));
        }

        let _ = std::fs::remove_file(&db_path);
        let _ = std::fs::remove_file(db_path.with_extension("db-wal"));
        let _ = std::fs::remove_file(db_path.with_extension("db-shm"));
    }

    #[test]
    fn corrupted_workspace_blob_fails_closed_with_error() {
        let store = LocalStore::open_in_memory().unwrap();
        store
            .conn
            .execute(
                "INSERT INTO workspace_state (id, protected_blob, updated_at_ms) VALUES (1, ?1, 1)",
                params![b"corrupted-not-dpapi-bytes".to_vec()],
            )
            .unwrap();
        assert!(store.load_workspace_json().is_err());
    }

    #[test]
    fn enforces_store_input_and_limit_bounds() {
        let store = LocalStore::open_in_memory().unwrap();
        assert!(matches!(
            store.save_workspace_json("", 1),
            Err(StoreError::InvalidInput(_))
        ));
        assert!(matches!(
            store.index_message("", "room-1", "Alice", "hi"),
            Err(StoreError::InvalidInput(_))
        ));
        assert!(matches!(
            store.index_message(
                "a:1",
                "room-1",
                "Alice",
                &"x".repeat(MAX_INDEX_BODY_BYTES + 1)
            ),
            Err(StoreError::InvalidInput(_))
        ));
        assert!(matches!(
            store.search_room_fts("room-1", &"a".repeat(MAX_FTS_QUERY_BYTES + 1), 10),
            Err(StoreError::InvalidInput(_))
        ));
        // usize::MAX must clamp cleanly to MAX_FTS_SEARCH_LIMIT without overflowing to SQLite LIMIT -1
        for i in 1..=(MAX_FTS_SEARCH_LIMIT + 5) {
            store
                .index_message(&format!("a:{i}"), "room-cap", "Alice", "searchterm")
                .unwrap();
        }
        let hits = store
            .search_room_fts("room-cap", "searchterm", usize::MAX)
            .unwrap();
        assert_eq!(hits.len(), MAX_FTS_SEARCH_LIMIT);
    }
}
