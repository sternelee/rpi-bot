//! 后台命令：模型把长时间运行的命令放进后台跑，用户在聊天里看到进度并可以停止。
//!
//! 参考了 rpi-extension 的 `rpi-background-tasks`：
//! - `background` 工具：模型调用后 spawn 一个进程，立刻返回 job id。
//! - 输出有上限（行数 + 字节数），防止长跑进程把内存吃满。
//! - `stop` 只给当前会话的 job 用（跨会话不能互相杀）。

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};

use async_trait::async_trait;
use nsh_core::prelude::*;
use rpi_agent::{AgentError, AgentTool, AgentToolResult, TextContentOrImage};
use rpi_ai::types::{Schema, Tool};
use serde::{Deserialize, Serialize};
use tokio_util::sync::CancellationToken;

/// 一个后台命令。
#[derive(Debug, Clone, Serialize, Deserialize, JsObject)]
pub struct BackgroundJob {
    /// 稳定 id：`bg-1`、`bg-2`…
    pub id: String,
    /// 一句话说明这条命令做什么（模型在参数里给）。
    pub label: String,
    /// 实际执行的命令。
    pub command: String,
    /// `running` | `done` | `failed` | `stopped`
    pub status: String,
    /// 归属的会话（群 id 或 bot id）。stop 时按它隔离。
    pub session_id: String,
    /// 启动时间（毫秒）。
    pub started_ms: i64,
    /// 结束时间（毫秒），还在跑就是 0。
    pub finished_ms: i64,
    /// 输出尾部（最近几行），给用户看。
    pub tail: Vec<String>,
}

/// 输出上限：最多 200 行 / 64KB，超出丢最老的。
const MAX_LINES: usize = 200;
const MAX_BYTES: usize = 64 * 1024;
/// 回执里给模型的尾部行数。
const TAIL_LINES: usize = 20;

struct JobInner {
    meta: BackgroundJob,
    output: Vec<String>,
    bytes: usize,
    abort: CancellationToken,
}

static JOBS: OnceLock<Mutex<HashMap<String, JobInner>>> = OnceLock::new();
static SEQ: OnceLock<Mutex<u64>> = OnceLock::new();

fn jobs() -> &'static Mutex<HashMap<String, JobInner>> {
    JOBS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn next_id() -> String {
    let mut seq = SEQ.get_or_init(|| Mutex::new(0)).lock().unwrap();
    *seq += 1;
    format!("bg-{seq}")
}

/// 某个会话的后台命令列表（给 UI 和 `stop`）。
pub fn list(session_id: &str) -> Vec<BackgroundJob> {
    let map = jobs().lock().unwrap();
    let mut out: Vec<BackgroundJob> = map
        .values()
        .filter(|j| j.meta.session_id == session_id)
        .map(|j| j.meta.clone())
        .collect();
    out.sort_by(|a, b| a.started_ms.cmp(&b.started_ms));
    out
}

/// 停一个后台命令。找不到或已经结束了就报错。
pub fn stop(session_id: &str, job_id: &str) -> Result<(), String> {
    let mut map = jobs().lock().unwrap();
    let job = map
        .get_mut(job_id)
        .filter(|j| j.meta.session_id == session_id)
        .ok_or_else(|| format!("没有这个后台命令（或不属于当前会话）：{job_id}"))?;
    if job.meta.status != "running" {
        return Err(format!("这个命令已经结束（{}）", job.meta.status));
    }
    job.abort.cancel();
    job.meta.status = "stopped".into();
    job.meta.finished_ms = now_ms();
    Ok(())
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 启动一个后台命令。spawn 后立刻返回，输出在后台积累。
fn spawn_job(session_id: &str, command: &str, label: &str, workspace: &std::path::Path) -> String {
    let id = next_id();
    let abort = CancellationToken::new();
    let meta = BackgroundJob {
        id: id.clone(),
        label: label.to_string(),
        command: command.to_string(),
        status: "running".into(),
        session_id: session_id.to_string(),
        started_ms: now_ms(),
        finished_ms: 0,
        tail: Vec::new(),
    };
    jobs().lock().unwrap().insert(
        id.clone(),
        JobInner {
            meta,
            output: Vec::new(),
            bytes: 0,
            abort: abort.clone(),
        },
    );

    // 后台线程：spawn 进程，逐行收输出，结束更新状态。
    let sid = session_id.to_string();
    let cmd = command.to_string();
    let ws = workspace.to_path_buf();
    let job_id = id.clone();
    tokio::task::spawn_blocking(move || {
        use std::io::BufRead;
        use std::process::{Command, Stdio};

        let mut child = match Command::new("/bin/bash")
            .arg("-c")
            .arg(&cmd)
            .current_dir(&ws)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
        {
            Ok(c) => c,
            Err(e) => {
                let mut map = jobs().lock().unwrap();
                if let Some(job) = map.get_mut(&job_id) {
                    job.meta.status = "failed".into();
                    job.meta.finished_ms = now_ms();
                    job.output.push(format!("启动失败：{e}"));
                    job.meta.tail = job.output.clone();
                }
                crate::bridge::push_background(&sid, &list(&sid));
                return;
            }
        };

        let stdout = child.stdout.take().unwrap();
        let stderr = child.stderr.take().unwrap();
        let mut lines: Vec<String> = Vec::new();
        let mut bytes: usize = 0;
        for line in std::io::BufReader::new(stdout)
            .lines()
            .chain(std::io::BufReader::new(stderr).lines())
        {
            if abort.is_cancelled() {
                let _ = child.kill();
                break;
            }
            let Ok(line) = line else { continue };
            bytes += line.len() + 1;
            lines.push(line);
            while lines.len() > MAX_LINES || bytes > MAX_BYTES {
                if lines.is_empty() {
                    break;
                }
                let dropped = lines.remove(0).len() + 1;
                bytes = bytes.saturating_sub(dropped);
            }
            // 每 20 行更新一次 UI，避免高频推送。
            if lines.len() % 20 == 0 {
                {
                    let mut map = jobs().lock().unwrap();
                    if let Some(job) = map.get_mut(&job_id) {
                        job.output = lines.clone();
                        job.bytes = bytes;
                        let start = lines.len().saturating_sub(TAIL_LINES);
                        job.meta.tail = lines[start..].to_vec();
                    }
                }
                crate::bridge::push_background(&sid, &list(&sid));
            }
        }

        let status = if abort.is_cancelled() {
            "stopped"
        } else {
            match child.wait() {
                Ok(code) if code.success() => "done",
                Ok(_) => "failed",
                Err(_) => "failed",
            }
        };
        {
            let mut map = jobs().lock().unwrap();
            if let Some(job) = map.get_mut(&job_id) {
                job.output = lines.clone();
                job.bytes = bytes;
                job.meta.status = status.into();
                job.meta.finished_ms = now_ms();
                let start = lines.len().saturating_sub(TAIL_LINES);
                job.meta.tail = lines[start..].to_vec();
            }
        }
        crate::bridge::push_background(&sid, &list(&sid));
    });

    id
}

/// `background` 工具：模型调用后把命令放进后台跑。
pub struct BackgroundTool {
    schema: Tool,
    session_id: String,
    workspace: std::path::PathBuf,
}

impl BackgroundTool {
    pub fn new(session_id: String, workspace: std::path::PathBuf) -> Self {
        let schema = Tool {
            name: "background".into(),
            description: "把一条命令放进后台跑，适合启动开发服务器、长时间构建、文件监听等。\
返回 job id，用户能在界面里看到进度并随时停止。不要用它跑普通的短命令。"
                .into(),
            parameters: Schema(serde_json::json!({
                "type": "object",
                "properties": {
                    "command": { "type": "string", "description": "要执行的命令" },
                    "label": { "type": "string", "description": "一句话说明这条命令做什么" }
                },
                "required": ["command"]
            })),
            constrained_sampling: None,
        };
        Self {
            schema,
            session_id,
            workspace,
        }
    }
}

#[async_trait]
impl AgentTool for BackgroundTool {
    fn schema(&self) -> &Tool {
        &self.schema
    }

    fn label(&self) -> &str {
        "后台命令"
    }

    async fn execute(
        &self,
        _tool_call_id: &str,
        params: serde_json::Value,
        _signal: CancellationToken,
        _on_update: Arc<dyn Fn(AgentToolResult) + Send + Sync>,
    ) -> Result<AgentToolResult, AgentError> {
        let command = params["command"]
            .as_str()
            .ok_or_else(|| AgentError::Tool("缺 command".into()))?;
        let label = params["label"].as_str().unwrap_or(command);
        let id = spawn_job(&self.session_id, command, label, &self.workspace);
        crate::bridge::push_background(&self.session_id, &list(&self.session_id));
        Ok(AgentToolResult {
            content: vec![TextContentOrImage::text(format!(
                "已在后台启动（job {id}）：{label}。用户能在界面上看到进度并可以停止。"
            ))],
            details: serde_json::Value::Null,
            usage: None,
            added_tool_names: Vec::new(),
            terminate: false,
        })
    }
}
