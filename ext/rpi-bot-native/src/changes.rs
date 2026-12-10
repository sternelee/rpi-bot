//! 文件改动记录：Bot 每次写文件前后拍了什么照。
//!
//! `before_tool_call` 里对 write/edit 的目标文件做快照，`after_tool_call`
//! 里对比出 diff，推给 UI。用户能看到改了什么，也能撤回。
//!
//! 快照只存文本文件、只存 workspace 内的路径，且限制大小——不做通用版本控制。

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};

use nsh_core::prelude::*;
use serde::{Deserialize, Serialize};

/// 一次文件改动。
#[derive(Debug, Clone, Serialize, Deserialize, JsObject)]
pub struct FileChange {
    /// 稳定 id，撤回时用它。
    pub id: String,
    /// 相对 workspace 的路径。
    pub path: String,
    /// `write` 或 `edit`。
    pub tool: String,
    /// 改之前的内容（新建时为空）。
    pub before: String,
    /// 改之后的内容。
    pub after: String,
    /// 是新建还是修改。
    pub created: bool,
    /// 归属会话。
    pub session_id: String,
    /// 哪个 Bot 改的。
    pub bot_id: String,
    /// 时间戳（毫秒）。
    pub at: i64,
}

/// 快照：工具调用 id → 改之前的内容。
static SNAPSHOTS: OnceLock<Mutex<HashMap<String, (String, String)>>> = OnceLock::new();
/// 改动记录：会话 id → 改动列表。
static CHANGES: OnceLock<Mutex<HashMap<String, Vec<FileChange>>>> = OnceLock::new();

fn snapshots() -> &'static Mutex<HashMap<String, (String, String)>> {
    SNAPSHOTS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn changes() -> &'static Mutex<HashMap<String, Vec<FileChange>>> {
    CHANGES.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 快照上限：超过就不记，避免把大文件塞进内存。
const MAX_SNAPSHOT_BYTES: usize = 256 * 1024;

fn workspace() -> PathBuf {
    crate::runtime::workspace_root()
}

/// 把工具给的路径规范化成 workspace 内的相对路径。
///
/// 绝对路径在 workspace 里就转相对；不在或含 `..` 就返回 `None`。
fn relative_path(raw: &str) -> Option<String> {
    let p = raw.trim();
    if p.is_empty() || p.contains("..") {
        return None;
    }
    let root = workspace();
    let root_str = root.to_string_lossy();
    let root_str = root_str.trim_end_matches('/');

    if p.starts_with('/') {
        if p == root_str {
            return None;
        }
        let rest = p.strip_prefix(root_str)?.strip_prefix('/')?;
        return Some(rest.to_string());
    }
    Some(p.to_string())
}

/// 在工具执行前快照目标文件。
pub fn snapshot_before(tool_call_id: &str, tool: &str, args: &serde_json::Value) {
    if tool != "write" && tool != "edit" {
        return;
    }
    let Some(raw) = args.get("path").and_then(|v| v.as_str()) else {
        return;
    };
    let Some(rel) = relative_path(raw) else {
        return;
    };

    let abs = workspace().join(&rel);
    let before = match std::fs::read(&abs) {
        Ok(bytes) if bytes.len() <= MAX_SNAPSHOT_BYTES => {
            String::from_utf8(bytes).unwrap_or_default()
        }
        Ok(_) => return, // 太大，不记
        Err(_) => String::new(), // 不存在 = 新建
    };

    snapshots()
        .lock()
        .unwrap()
        .insert(tool_call_id.to_string(), (rel, before));
}

/// 在工具执行后对比，记一条改动。返回给 UI 的记录（没有变化就 `None`）。
pub fn record_after(
    tool_call_id: &str,
    tool: &str,
    session_id: &str,
    bot_id: &str,
) -> Option<FileChange> {
    let (rel, before) = snapshots().lock().unwrap().remove(tool_call_id)?;

    let abs = workspace().join(&rel);
    let after = match std::fs::read(&abs) {
        Ok(bytes) if bytes.len() <= MAX_SNAPSHOT_BYTES => {
            String::from_utf8(bytes).unwrap_or_default()
        }
        _ => return None,
    };

    if before == after {
        return None; // 内容没变，不算改动
    }

    let change = FileChange {
        id: format!("{tool_call_id}:{rel}"),
        path: rel,
        tool: tool.to_string(),
        created: before.is_empty(),
        before,
        after,
        session_id: session_id.to_string(),
        bot_id: bot_id.to_string(),
        at: now_ms(),
    };

    changes()
        .lock()
        .unwrap()
        .entry(session_id.to_string())
        .or_default()
        .push(change.clone());

    Some(change)
}

/// 某个会话的全部改动，最新的在前。
pub fn list(session_id: &str) -> Vec<FileChange> {
    let mut list = changes()
        .lock()
        .unwrap()
        .get(session_id)
        .cloned()
        .unwrap_or_default();
    list.reverse();
    list
}

/// 撤回一条改动：把文件写回 `before`。
///
/// 新建的文件直接删掉。返回撤回后的路径。
pub fn revert(session_id: &str, change_id: &str) -> Result<String, String> {
    let change = {
        let all = changes().lock().unwrap();
        all.get(session_id)
            .and_then(|l| l.iter().find(|c| c.id == change_id))
            .cloned()
            .ok_or_else(|| format!("没有这条改动：{change_id}"))?
    };

    let abs = workspace().join(&change.path);
    if change.created {
        std::fs::remove_file(&abs).map_err(|e| format!("删除失败：{e}"))?;
    } else {
        std::fs::write(&abs, &change.before).map_err(|e| format!("写回失败：{e}"))?;
    }

    // 从记录里移除
    changes()
        .lock()
        .unwrap()
        .entry(session_id.to_string())
        .or_default()
        .retain(|c| c.id != change_id);

    Ok(change.path)
}

/// 清空某个会话的改动记录（不还原文件）。
pub fn clear(session_id: &str) {
    changes().lock().unwrap().remove(session_id);
}

/// 生成一个简单的行级 diff，给 UI 显示。
///
/// 不做 LCS——只标出「删了哪些行、加了哪些行」，够看就行。
pub fn diff_lines(before: &str, after: &str) -> Vec<(String, String)> {
    let b: Vec<&str> = before.lines().collect();
    let a: Vec<&str> = after.lines().collect();
    let mut out = Vec::new();

    let max = b.len().max(a.len());
    for i in 0..max {
        match (b.get(i), a.get(i)) {
            (Some(x), Some(y)) if x == y => out.push(("same".into(), (*x).to_string())),
            (Some(x), Some(y)) => {
                out.push(("del".into(), (*x).to_string()));
                out.push(("add".into(), (*y).to_string()));
            }
            (Some(x), None) => out.push(("del".into(), (*x).to_string())),
            (None, Some(y)) => out.push(("add".into(), (*y).to_string())),
            (None, None) => {}
        }
    }
    out
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}
