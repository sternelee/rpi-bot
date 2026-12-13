//! 会话持久化：SQLite 存 UI 消息，重启后能翻旧对话、接着聊。
//!
//! 存的是 UI 层的消息（用户气泡、助手回复、工具摘要），不是 harness 的
//! JSONL transcript——那是模型上下文的事，归 `JsonlSessionRepo` 管。
//! 两层的分工：JSONL 决定模型记得什么，SQLite 决定用户看到什么。
//!
//! 每个 sessionKey（`<项目 id>/<Bot 或群 id>`）一行头 + 若干条消息，
//! 按会话整体覆盖写（一轮结束整条替换），避免部分写坏。

use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};

use nsh_core::prelude::*;
use rusqlite::Connection;
use serde::{Deserialize, Serialize};

/// 一条 UI 消息。
#[derive(Debug, Clone, Serialize, Deserialize, JsObject)]
pub struct StoredMessage {
    /// 稳定 id。
    pub id: String,
    /// 毫秒时间戳。
    pub at: i64,
    /// `user` | `assistant`
    pub role: String,
    /// 群聊里这条是谁说的（bot id），私聊为空。
    pub speaker: String,
    /// 正文（Markdown）。
    pub text: String,
    /// 思考块内容。
    pub thinking: String,
    /// 工具调用摘要（JSON 数组字符串）。
    pub tools: String,
    /// 状态：`done` | `error` | `stopped`。
    pub status: String,
    /// 错误信息（仅 error）。
    pub error: String,
}

/// 一个会话的概要，侧边栏列表用。
#[derive(Debug, Clone, Serialize, Deserialize, JsObject)]
pub struct SessionSummary {
    /// owner 键：`<项目 id>/<Bot 或群 id>`。
    pub owner: String,
    /// 首条用户消息的前 40 个字符（没有就「新对话」）。
    pub title: String,
    /// 最后一条消息的前 80 个字符。
    pub preview: String,
    /// 消息条数。
    pub message_count: i64,
    /// 最后一条消息的时间戳。
    pub updated_ms: i64,
}

static DB: OnceLock<Mutex<Option<Connection>>> = OnceLock::new();

fn db_path() -> PathBuf {
    let home = std::env::var("HOME").unwrap_or_else(|_| ".".into());
    PathBuf::from(home).join(".rpi-bot").join("sessions.db")
}

fn conn() -> &'static Mutex<Option<Connection>> {
    DB.get_or_init(|| Mutex::new(None))
}

fn open() -> Result<(), String> {
    let mut guard = conn().lock().unwrap();
    if guard.is_some() {
        return Ok(());
    }
    let path = db_path();
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("创建目录失败：{e}"))?;
    }
    let c = Connection::open(&path).map_err(|e| format!("打开数据库失败：{e}"))?;
    c.execute_batch(
        "PRAGMA journal_mode=WAL;
         CREATE TABLE IF NOT EXISTS messages (
             owner TEXT NOT NULL,
             seq INTEGER NOT NULL,
             id TEXT NOT NULL,
             at INTEGER NOT NULL,
             role TEXT NOT NULL,
             speaker TEXT NOT NULL DEFAULT '',
             text TEXT NOT NULL DEFAULT '',
             thinking TEXT NOT NULL DEFAULT '',
             tools TEXT NOT NULL DEFAULT '[]',
             status TEXT NOT NULL DEFAULT 'done',
             error TEXT NOT NULL DEFAULT '',
             PRIMARY KEY (owner, seq)
         );
         CREATE INDEX IF NOT EXISTS idx_messages_owner ON messages(owner, at);",
    )
    .map_err(|e| format!("建表失败：{e}"))?;
    *guard = Some(c);
    Ok(())
}

/// 某个 owner 的全部消息，按时间排。
pub fn messages(owner: &str) -> Vec<StoredMessage> {
    if open().is_err() {
        return Vec::new();
    }
    let guard = conn().lock().unwrap();
    let Some(c) = guard.as_ref() else { return Vec::new() };
    let mut stmt = match c.prepare(
        "SELECT id, at, role, speaker, text, thinking, tools, status, error
         FROM messages WHERE owner = ?1 ORDER BY seq",
    ) {
        Ok(s) => s,
        Err(_) => return Vec::new(),
    };
    let rows = stmt.query_map([owner], |r| {
        Ok(StoredMessage {
            id: r.get(0)?,
            at: r.get(1)?,
            role: r.get(2)?,
            speaker: r.get(3)?,
            text: r.get(4)?,
            thinking: r.get(5)?,
            tools: r.get(6)?,
            status: r.get(7)?,
            error: r.get(8)?,
        })
    });
    let Ok(rows) = rows else { return Vec::new() };
    rows.filter_map(|r| r.ok()).collect()
}

/// 覆盖写某个 owner 的全部消息。一轮结束整条替换，简单且不会部分坏。
pub fn replace_all(owner: &str, list: &[StoredMessage]) -> Result<(), String> {
    open()?;
    let guard = conn().lock().unwrap();
    let Some(c) = guard.as_ref() else { return Err("数据库未打开".into()) };
    let tx = c.unchecked_transaction().map_err(|e| format!("事务失败：{e}"))?;
    tx.execute("DELETE FROM messages WHERE owner = ?1", [owner])
        .map_err(|e| format!("清旧失败：{e}"))?;
    for (i, m) in list.iter().enumerate() {
        tx.execute(
            "INSERT INTO messages (owner, seq, id, at, role, speaker, text, thinking, tools, status, error)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
            rusqlite::params![
                owner,
                i as i64,
                m.id,
                m.at,
                m.role,
                m.speaker,
                m.text,
                m.thinking,
                m.tools,
                m.status,
                m.error
            ],
        )
        .map_err(|e| format!("写入失败：{e}"))?;
    }
    tx.commit().map_err(|e| format!("提交失败：{e}"))
}

/// 全部会话概要，按最近更新排。侧边栏的会话列表用。
pub fn list() -> Vec<SessionSummary> {
    if open().is_err() {
        return Vec::new();
    }
    let guard = conn().lock().unwrap();
    let Some(c) = guard.as_ref() else { return Vec::new() };
    let mut stmt = match c.prepare(
        "SELECT owner,
                COALESCE((SELECT text FROM messages m2 WHERE m2.owner = m.owner AND m2.role = 'user' ORDER BY seq LIMIT 1), '新对话'),
                COALESCE((SELECT text FROM messages m3 WHERE m3.owner = m.owner ORDER BY seq DESC LIMIT 1), ''),
                COUNT(*),
                COALESCE(MAX(at), 0)
         FROM messages m
         GROUP BY owner
         ORDER BY MAX(at) DESC",
    ) {
        Ok(s) => s,
        Err(_) => return Vec::new(),
    };
    let rows = stmt.query_map([], |r| {
        let title: String = r.get(1)?;
        let preview: String = r.get(2)?;
        Ok(SessionSummary {
            owner: r.get(0)?,
            title: title.chars().take(40).collect(),
            preview: preview.chars().take(80).collect(),
            message_count: r.get(3)?,
            updated_ms: r.get(4)?,
        })
    });
    let Ok(rows) = rows else { return Vec::new() };
    rows.filter_map(|r| r.ok()).collect()
}

/// 删掉某个 owner 的全部消息（开新对话时旧记录归档用；目前直接删）。
pub fn clear(owner: &str) -> Result<(), String> {
    open()?;
    let guard = conn().lock().unwrap();
    let Some(c) = guard.as_ref() else { return Err("数据库未打开".into()) };
    c.execute("DELETE FROM messages WHERE owner = ?1", [owner])
        .map_err(|e| format!("删除失败：{e}"))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trip_and_clear() {
        // 用临时 HOME 隔离测试库，不动真实数据。
        let original_home = std::env::var("HOME").unwrap_or_default();
        let dir = std::env::temp_dir().join(format!("rpi-sessions-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("create temp home");
        // SAFETY：测试进程是单线程跑这个用例，没有别的线程读 HOME。
        unsafe { std::env::set_var("HOME", &dir) };

        let owner = "proj/bot-under-test";
        clear(owner).ok();
        let sample = vec![
            StoredMessage {
                id: "m1".into(),
                at: 1,
                role: "user".into(),
                speaker: String::new(),
                text: "你好".into(),
                thinking: String::new(),
                tools: "[]".into(),
                status: "done".into(),
                error: String::new(),
            },
            StoredMessage {
                id: "m2".into(),
                at: 2,
                role: "assistant".into(),
                speaker: String::new(),
                text: "你好！".into(),
                thinking: String::new(),
                tools: "[]".into(),
                status: "done".into(),
                error: String::new(),
            },
        ];
        replace_all(owner, &sample).expect("save");
        let back = messages(owner);
        assert_eq!(back.len(), 2);
        assert_eq!(back[0].text, "你好");
        assert_eq!(back[1].text, "你好！");

        let summaries = list();
        let found = summaries.iter().find(|s| s.owner == owner);
        assert!(found.is_some());
        assert_eq!(found.unwrap().title, "你好");

        clear(owner).expect("clear");
        assert!(messages(owner).is_empty());

        // SAFETY：同上，单线程。
        unsafe { std::env::set_var("HOME", &original_home) };
        let _ = std::fs::remove_dir_all(&dir);
    }
}
