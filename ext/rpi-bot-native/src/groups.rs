//! 群聊：一组 Bot 在同一个对话里分工。
//!
//! 存在 `~/.rpi-bot/groups.json`。一个群有自己的名字、成员 Bot 和配色，
//! 用户在群里发一条消息，群里的 Bot 依次回应，每个都能看到前面谁说过了什么。

use std::path::PathBuf;

use nsh_core::prelude::*;
use serde::{Deserialize, Serialize};

/// 一个群。
#[derive(Debug, Clone, Serialize, Deserialize, JsObject)]
pub struct Group {
    /// 稳定 id。
    pub id: String,
    /// 显示名，如「灵感小分队」。
    pub name: String,
    /// 成员 Bot 的 id，按发言顺序。
    pub bot_ids: Vec<String>,
    /// 0..=7，UI 用它挑一个预设色。
    pub color: u32,
}

fn store_path() -> PathBuf {
    let home = std::env::var("HOME").unwrap_or_else(|_| ".".into());
    PathBuf::from(home).join(".rpi-bot").join("groups.json")
}

fn defaults() -> Vec<Group> {
    vec![
        Group {
            id: "studio".into(),
            name: "灵感小分队".into(),
            bot_ids: vec!["researcher".into(), "writer".into(), "coder".into()],
            color: 0,
        },
        Group {
            id: "handoff".into(),
            name: "干活组".into(),
            bot_ids: vec!["coder".into(), "assistant".into()],
            color: 2,
        },
    ]
}

/// 读全部群。文件不存在或损坏时回落到默认并写盘。
pub fn load_all() -> Vec<Group> {
    let path = store_path();
    if let Ok(raw) = std::fs::read_to_string(&path) {
        if let Ok(list) = serde_json::from_str::<Vec<Group>>(&raw) {
            return list;
        }
    }
    let list = defaults();
    let _ = save_all(&list);
    list
}

pub(crate) fn save_all_public(list: &[Group]) -> Result<(), String> {
    save_all(list)
}

fn save_all(list: &[Group]) -> Result<(), String> {
    let path = store_path();
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("创建目录失败：{e}"))?;
    }
    let raw = serde_json::to_string_pretty(list).map_err(|e| format!("序列化失败：{e}"))?;
    std::fs::write(&path, raw).map_err(|e| format!("写入失败：{e}"))
}

/// 按 id 找群。
pub fn find(id: &str) -> Option<Group> {
    load_all().into_iter().find(|g| g.id == id)
}

/// 新建一个群。
pub fn create(name: String, bot_ids: Vec<String>) -> Result<Group, String> {
    let name = name.trim().to_string();
    if name.is_empty() {
        return Err("群名不能为空".into());
    }
    if bot_ids.is_empty() {
        return Err("群里至少要有一个 Bot".into());
    }
    let mut list = load_all();
    let base = slug(&name);
    let mut id = base.clone();
    let mut n = 2;
    while list.iter().any(|g| g.id == id) {
        id = format!("{base}-{n}");
        n += 1;
    }
    let group = Group {
        id,
        name,
        bot_ids,
        color: (list.len() as u32) % 8,
    };
    list.push(group.clone());
    save_all(&list)?;
    Ok(group)
}

/// 改一个群。
pub fn update(id: String, name: String, bot_ids: Vec<String>) -> Result<Group, String> {
    let mut list = load_all();
    let idx = list
        .iter()
        .position(|g| g.id == id)
        .ok_or_else(|| format!("没有这个群：{id}"))?;
    if !name.trim().is_empty() {
        list[idx].name = name.trim().to_string();
    }
    if !bot_ids.is_empty() {
        list[idx].bot_ids = bot_ids;
    }
    let group = list[idx].clone();
    save_all(&list)?;
    Ok(group)
}

/// 删一个群。
pub fn delete(id: &str) -> Result<(), String> {
    let mut list = load_all();
    let before = list.len();
    list.retain(|g| g.id != id);
    if list.len() == before {
        return Err(format!("没有这个群：{id}"));
    }
    save_all(&list)
}

fn slug(name: &str) -> String {
    let mut out = String::new();
    for c in name.chars() {
        if c.is_ascii_alphanumeric() {
            out.push(c.to_ascii_lowercase());
        } else if c.is_alphanumeric() {
            out.push(c);
        } else if !out.ends_with('-') {
            out.push('-');
        }
    }
    let trimmed = out.trim_matches('-').to_string();
    if trimmed.is_empty() {
        "group".into()
    } else {
        trimmed
    }
}
