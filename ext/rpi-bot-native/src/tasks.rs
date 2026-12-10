//! 任务面板：Bot 自己登记的工作项。
//!
//! 模型通过 `task` 工具登记和更新任务，UI 从事件流里读到并渲染成侧栏。
//! 这是「计划」的可视化——用户能看到 Bot 打算做几步、做到哪了。
//!
//! 任务按会话隔离：群里是群 id，私聊是 bot id。

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};

use async_trait::async_trait;
use nsh_core::prelude::*;
use rpi_agent::{AgentError, AgentTool, AgentToolResult, TextContentOrImage};
use rpi_ai::types::{Schema, Tool};
use serde::{Deserialize, Serialize};
use tokio_util::sync::CancellationToken;

/// 一个任务项。
#[derive(Debug, Clone, Serialize, Deserialize, JsObject)]
pub struct TaskItem {
    /// 稳定 id，模型给或自动生成。
    pub id: String,
    /// 一句话说明要做什么。
    pub title: String,
    /// `pending` | `running` | `done` | `failed`
    pub status: String,
    /// 归属的会话（群 id 或 bot id）。
    pub session_id: String,
    /// 是哪个 Bot 登记的。
    pub bot_id: String,
    /// Bot 的显示名，群聊里靠它区分是谁的任务。
    pub bot_name: String,
}

static TASKS: OnceLock<Mutex<HashMap<String, Vec<TaskItem>>>> = OnceLock::new();

fn store() -> &'static Mutex<HashMap<String, Vec<TaskItem>>> {
    TASKS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 某个会话的全部任务。
pub fn list(session_id: &str) -> Vec<TaskItem> {
    store()
        .lock()
        .unwrap()
        .get(session_id)
        .cloned()
        .unwrap_or_default()
}

/// 登记或更新一个任务。
///
/// 同 id 就更新（改标题或状态），没有就追加。返回更新后的完整列表。
pub fn upsert(
    session_id: &str,
    bot_id: &str,
    bot_name: &str,
    id: &str,
    title: &str,
    status: &str,
) -> Vec<TaskItem> {
    let status = normalize_status(status);
    let mut all = store().lock().unwrap();
    let list = all.entry(session_id.to_string()).or_default();

    if let Some(existing) = list.iter_mut().find(|t| t.id == id) {
        if !title.trim().is_empty() {
            existing.title = title.trim().to_string();
        }
        existing.status = status;
    } else {
        list.push(TaskItem {
            id: id.to_string(),
            title: if title.trim().is_empty() {
                "未命名任务".to_string()
            } else {
                title.trim().to_string()
            },
            status,
            session_id: session_id.to_string(),
            bot_id: bot_id.to_string(),
            bot_name: bot_name.to_string(),
        });
    }
    list.clone()
}

/// 清空某个会话的任务。开新对话时调用。
pub fn clear(session_id: &str) {
    store().lock().unwrap().remove(session_id);
}

fn normalize_status(s: &str) -> String {
    match s.trim().to_lowercase().as_str() {
        "running" | "doing" | "in_progress" => "running".into(),
        "done" | "completed" | "finished" => "done".into(),
        "failed" | "error" | "blocked" => "failed".into(),
        _ => "pending".into(),
    }
}

/// 任务进度摘要：`已完成/总数`。
pub fn progress(session_id: &str) -> (u32, u32) {
    let list = list(session_id);
    let done = list.iter().filter(|t| t.status == "done").count() as u32;
    (done, list.len() as u32)
}


/// 给模型用的 `task` 工具：登记和更新任务。
///
/// 模型在做多步工作前先把步骤列出来，每完成一步更新状态。
/// 用户就能在侧栏看到进度，而不是等一大段回复。
pub struct TaskTool {
    schema: Tool,
    /// 这个工具归属的会话（群 id 或 bot id）。
    session_id: String,
    /// 登记任务的 Bot。
    bot_id: String,
    /// Bot 的显示名。
    bot_name: String,
}

impl TaskTool {
    pub fn new(session_id: String, bot_id: String, bot_name: String) -> Self {
        let schema = Tool {
            name: "task".into(),
            description: "登记或更新一个任务项。做多步工作前先把步骤列出来，\
每完成一步就更新它的状态。用户会在侧栏看到进度。"
                .into(),
            parameters: Schema(serde_json::json!({
                "type": "object",
                "properties": {
                    "id": {
                        "type": "string",
                        "description": "任务 id，自己起一个短的，如 step-1。同 id 会更新而不是新建。"
                    },
                    "title": {
                        "type": "string",
                        "description": "一句话说明这一步做什么。"
                    },
                    "status": {
                        "type": "string",
                        "enum": ["pending", "running", "done", "failed"],
                        "description": "这一步的状态。"
                    }
                },
                "required": ["id", "status"]
            })),
            constrained_sampling: None,
        };
        Self { schema, session_id, bot_id, bot_name }
    }
}

#[async_trait]
impl AgentTool for TaskTool {
    fn schema(&self) -> &Tool {
        &self.schema
    }

    fn label(&self) -> &str {
        "任务"
    }

    async fn execute(
        &self,
        _tool_call_id: &str,
        params: serde_json::Value,
        _signal: CancellationToken,
        _on_update: Arc<dyn Fn(AgentToolResult) + Send + Sync>,
    ) -> Result<AgentToolResult, AgentError> {
        let id = params["id"]
            .as_str()
            .ok_or_else(|| AgentError::Tool("缺 id".into()))?;
        let title = params["title"].as_str().unwrap_or("");
        let status = params["status"].as_str().unwrap_or("pending");

        let list = upsert(&self.session_id, &self.bot_id, &self.bot_name, id, title, status);

        // 推给 UI：整张列表一起发，UI 直接替换。
        crate::bridge::push_tasks(&self.session_id, &list);

        let done = list.iter().filter(|t| t.status == "done").count();
        Ok(AgentToolResult {
            content: vec![TextContentOrImage::text(format!(
                "任务已更新：{}（{}/{} 完成）",
                title,
                done,
                list.len()
            ))],
            details: serde_json::Value::Null,
            usage: None,
            added_tool_names: Vec::new(),
            terminate: false,
        })
    }
}
