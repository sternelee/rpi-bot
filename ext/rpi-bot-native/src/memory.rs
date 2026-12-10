//! 三层记忆：关于用户的、这个 Bot 的、这个项目的。
//!
//! 模型通过 `memory` 工具读写，用户能在设置页看到、改、删。
//! 记忆注入系统提示词——这是它区别于普通对话历史的地方：
//! 跨会话、跨 Bot（User 层）或跟着 Bot 走（Bot 层）或跟着群走（Project 层）。
//!
//! 存储：`~/.rpi-bot/memory.json`，一个扁平列表，每条带 scope 和 owner。

use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};

use async_trait::async_trait;
use nsh_core::prelude::*;
use rpi_agent::{AgentError, AgentTool, AgentToolResult, TextContentOrImage};
use rpi_ai::types::{Schema, Tool};
use serde::{Deserialize, Serialize};
use tokio_util::sync::CancellationToken;

/// 记忆的作用域。
#[derive(Debug, Clone, Serialize, Deserialize, JsObject)]
pub struct MemoryItem {
    /// 稳定 id。
    pub id: String,
    /// `user` | `bot` | `project`
    pub scope: String,
    /// 归属：user 层为空；bot 层是 bot id；project 层是群 id。
    pub owner: String,
    /// 一句话记的事。
    pub text: String,
    /// 创建时间（毫秒）。
    pub at: i64,
}

static STORE: OnceLock<Mutex<Vec<MemoryItem>>> = OnceLock::new();

fn store() -> &'static Mutex<Vec<MemoryItem>> {
    STORE.get_or_init(|| Mutex::new(Vec::new()))
}

fn path() -> PathBuf {
    let home = std::env::var("HOME").unwrap_or_else(|_| ".".into());
    PathBuf::from(home).join(".rpi-bot").join("memory.json")
}

/// 从磁盘读进内存（首次调用时）。
fn ensure_loaded() {
    let mut all = store().lock().unwrap();
    if !all.is_empty() {
        return;
    }
    let Ok(raw) = std::fs::read_to_string(path()) else {
        return;
    };
    if let Ok(list) = serde_json::from_str::<Vec<MemoryItem>>(&raw) {
        *all = list;
    }
}

fn persist(all: &[MemoryItem]) -> Result<(), String> {
    let p = path();
    if let Some(dir) = p.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("创建目录失败：{e}"))?;
    }
    let raw = serde_json::to_string_pretty(all).map_err(|e| format!("序列化失败：{e}"))?;
    std::fs::write(&p, raw).map_err(|e| format!("写入失败：{e}"))
}

fn normalize_scope(s: &str) -> &'static str {
    match s.trim().to_lowercase().as_str() {
        "bot" => "bot",
        "project" | "group" => "project",
        _ => "user",
    }
}

/// 某个会话能看到的全部记忆。
///
/// 群里（`group_id` 非空）能看到：user 层 + 本群 project 层 + 群成员的 bot 层。
/// 私聊（`group_id` 空）能看到：user 层 + 这个 bot 的 bot 层。
pub fn visible(group_id: &str, bot_id: &str, member_bot_ids: &[String]) -> Vec<MemoryItem> {
    ensure_loaded();
    let all = store().lock().unwrap();
    all.iter()
        .filter(|m| match m.scope.as_str() {
            "user" => true,
            "bot" => {
                if group_id.is_empty() {
                    m.owner == bot_id
                } else {
                    member_bot_ids.iter().any(|b| b == &m.owner)
                }
            }
            "project" => !group_id.is_empty() && m.owner == group_id,
            _ => false,
        })
        .cloned()
        .collect()
}

/// 全部记忆，给设置页。
pub fn list_all() -> Vec<MemoryItem> {
    ensure_loaded();
    let mut list = store().lock().unwrap().clone();
    list.sort_by(|a, b| b.at.cmp(&a.at));
    list
}

/// 记一条。同 scope + owner + text 已存在就不重复记。
pub fn add(scope: &str, owner: &str, text: &str) -> Result<MemoryItem, String> {
    let text = text.trim();
    if text.is_empty() {
        return Err("记忆内容不能为空".into());
    }
    ensure_loaded();

    let scope = normalize_scope(scope);
    let owner = if scope == "user" { "" } else { owner.trim() };
    if scope != "user" && owner.is_empty() {
        return Err(format!("{scope} 层记忆需要指定归属"));
    }

    let mut all = store().lock().unwrap();
    if let Some(existing) = all
        .iter()
        .find(|m| m.scope == scope && m.owner == owner && m.text == text)
    {
        return Ok(existing.clone());
    }

    let item = MemoryItem {
        id: format!("m{}-{}", now_ms(), all.len()),
        scope: scope.to_string(),
        owner: owner.to_string(),
        text: text.to_string(),
        at: now_ms(),
    };
    all.push(item.clone());
    persist(&all)?;
    Ok(item)
}

/// 改一条记忆的内容。
pub fn update(id: &str, text: &str) -> Result<MemoryItem, String> {
    let text = text.trim();
    if text.is_empty() {
        return Err("记忆内容不能为空".into());
    }
    ensure_loaded();
    let mut all = store().lock().unwrap();
    let item = all
        .iter_mut()
        .find(|m| m.id == id)
        .ok_or_else(|| format!("没有这条记忆：{id}"))?;
    item.text = text.to_string();
    item.at = now_ms();
    let out = item.clone();
    persist(&all)?;
    Ok(out)
}

/// 删一条。
pub fn remove(id: &str) -> Result<(), String> {
    ensure_loaded();
    let mut all = store().lock().unwrap();
    let before = all.len();
    all.retain(|m| m.id != id);
    if all.len() == before {
        return Err(format!("没有这条记忆：{id}"));
    }
    persist(&all)
}

/// 把记忆渲染成系统提示词里的一段。
pub fn render_for_prompt(items: &[MemoryItem]) -> String {
    if items.is_empty() {
        return String::new();
    }
    let mut out = String::from("\n\n## 你记得的事\n");
    let mut has = false;

    let user: Vec<_> = items.iter().filter(|m| m.scope == "user").collect();
    if !user.is_empty() {
        has = true;
        out.push_str("关于用户：\n");
        for m in user {
            out.push_str(&format!("- {}\n", m.text));
        }
    }

    let bot: Vec<_> = items.iter().filter(|m| m.scope == "bot").collect();
    if !bot.is_empty() {
        has = true;
        out.push_str("关于你自己（或群里的同伴）：\n");
        for m in bot {
            out.push_str(&format!("- {}\n", m.text));
        }
    }

    let project: Vec<_> = items.iter().filter(|m| m.scope == "project").collect();
    if !project.is_empty() {
        has = true;
        out.push_str("关于这个群或项目：\n");
        for m in project {
            out.push_str(&format!("- {}\n", m.text));
        }
    }

    if !has {
        return String::new();
    }
    out.push_str("\n这些是之前记下的，按它们回答；如果和现在的情况冲突，以现在为准。\n");
    out
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}


/// 给模型用的 `memory` 工具：记和查。
///
/// 三个 scope：
/// - `user`：关于用户的（偏好、习惯），跨所有 Bot 共享
/// - `bot`：关于这个 Bot 自己的经验
/// - `project`：关于这个群或项目的
///
/// 只有 `add` 和 `list`——改和删留给用户在设置页做，
/// 避免模型自己改掉不该改的记忆。
pub struct MemoryTool {
    schema: Tool,
    /// 当前会话（群 id 或 bot id）。
    session_id: String,
    /// 当前 Bot。
    bot_id: String,
    /// 群成员（私聊时为空）。
    member_bot_ids: Vec<String>,
}

impl MemoryTool {
    pub fn new(session_id: String, bot_id: String, member_bot_ids: Vec<String>) -> Self {
        let schema = Tool {
            name: "memory".into(),
            description: "记住一件事，或查看已经记住的事。\
用户说了值得长期记住的东西（偏好、习惯、项目背景、约定）时用它记下来。"
                .into(),
            parameters: Schema(serde_json::json!({
                "type": "object",
                "properties": {
                    "action": {
                        "type": "string",
                        "enum": ["add", "list"],
                        "description": "add 记一条，list 看已经记了什么。"
                    },
                    "scope": {
                        "type": "string",
                        "enum": ["user", "bot", "project"],
                        "description": "user=关于用户的（跨 Bot 共享）；bot=关于你自己的；project=关于这个群或项目的。"
                    },
                    "text": {
                        "type": "string",
                        "description": "要记的一句话。add 时必填。"
                    }
                },
                "required": ["action"]
            })),
            constrained_sampling: None,
        };
        Self { schema, session_id, bot_id, member_bot_ids }
    }
}

#[async_trait]
impl AgentTool for MemoryTool {
    fn schema(&self) -> &Tool {
        &self.schema
    }

    fn label(&self) -> &str {
        "记忆"
    }

    async fn execute(
        &self,
        _tool_call_id: &str,
        params: serde_json::Value,
        _signal: CancellationToken,
        _on_update: Arc<dyn Fn(AgentToolResult) + Send + Sync>,
    ) -> Result<AgentToolResult, AgentError> {
        let action = params["action"].as_str().unwrap_or("list");

        if action == "add" {
            let scope = params["scope"].as_str().unwrap_or("user");
            let text = params["text"].as_str().unwrap_or("");
            // owner：user 层空；bot 层是当前 Bot；project 层是当前群。
            let owner = match scope {
                "bot" => self.bot_id.clone(),
                "project" => self.session_id.clone(),
                _ => String::new(),
            };
            let item = add(scope, &owner, text).map_err(AgentError::Tool)?;
            // 推给 UI
            crate::bridge::push_memory(&self.session_id, &list_all());
            return Ok(AgentToolResult {
                content: vec![TextContentOrImage::text(format!(
                    "记住了（{} 层）：{}",
                    item.scope, item.text
                ))],
                details: serde_json::Value::Null,
                usage: None,
                added_tool_names: Vec::new(),
                terminate: false,
            });
        }

        // list
        let is_group = !self.member_bot_ids.is_empty();
        let items = visible(
            if is_group { &self.session_id } else { "" },
            &self.bot_id,
            &self.member_bot_ids,
        );
        let body = if items.is_empty() {
            "还没有记住任何事。".to_string()
        } else {
            items
                .iter()
                .map(|m| format!("[{}] {}", m.scope, m.text))
                .collect::<Vec<_>>()
                .join("\n")
        };
        Ok(AgentToolResult {
            content: vec![TextContentOrImage::text(body)],
            details: serde_json::Value::Null,
            usage: None,
            added_tool_names: Vec::new(),
            terminate: false,
        })
    }
}
