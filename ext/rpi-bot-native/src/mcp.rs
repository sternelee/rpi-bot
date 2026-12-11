//! MCP 客户端：把外部 MCP server 的工具接成 `AgentTool`。
//!
//! `rpi` 本身没有 MCP 支持，这里用官方 Rust SDK `rmcp` 自己实现。
//!
//! 配置复用本机已有的 MCP 配置（`.perch/mcp.json`、`~/.cursor/mcp.json`），
//! 格式是 `{ "servers": { "<name>": { "command": ..., "args": [...] } } }`。
//!
//! 每个 server 起一个子进程，`tools/list` 拿到的工具逐个包成 `AgentTool`，
//! 名字加 `mcp__<server>__<tool>` 前缀，避免和内置工具撞名。

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};

use async_trait::async_trait;
use rpi_agent::{AgentError, AgentTool, AgentToolResult, TextContentOrImage};
use rpi_ai::types::{Schema, Tool};
use rmcp::model::CallToolRequestParams;
use rmcp::service::{Peer, RoleClient};
use rmcp::transport::TokioChildProcess;
use rmcp::ServiceExt;
use nsh_core::prelude::*;
use serde::{Deserialize, Serialize};
use tokio::process::Command;
use tokio_util::sync::CancellationToken;

/// 一个 MCP server 的配置。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ServerConfig {
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: HashMap<String, String>,
}

/// 配置文件的外层结构。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct ConfigFile {
    #[serde(default)]
    servers: HashMap<String, ServerConfig>,
}

/// 已连接的一个 server。
///
/// 必须持有 `RunningService` 本身：它 drop 时会杀掉子进程，只留 `Peer`
/// 的话 server 在 `connect_one` 返回时就没了，之后调用报 `Transport closed`。
struct Connection {
    name: String,
    #[allow(dead_code)]
    service: rmcp::service::RunningService<RoleClient, ()>,
    tools: Vec<String>,
}

static CONNECTIONS: OnceLock<Mutex<Vec<Connection>>> = OnceLock::new();

fn connections() -> &'static Mutex<Vec<Connection>> {
    CONNECTIONS.get_or_init(|| Mutex::new(Vec::new()))
}

/// 找本机的 MCP 配置文件，按优先级。
pub fn config_paths() -> Vec<PathBuf> {
    let home = std::env::var("HOME").unwrap_or_else(|_| ".".into());
    let home = PathBuf::from(home);
    vec![
        // 本 app 自己的
        home.join(".rpi-bot").join("mcp.json"),
        // Perch
        home.join(".perch").join("mcp.json"),
        // Cursor
        home.join(".cursor").join("mcp.json"),
    ]
}

/// 读全部配置，后面的文件覆盖前面的同名 server。
pub fn load_config() -> HashMap<String, ServerConfig> {
    let mut out = HashMap::new();
    for path in config_paths() {
        let Ok(raw) = std::fs::read_to_string(&path) else {
            continue;
        };
        let Ok(cfg) = serde_json::from_str::<ConfigFile>(&raw) else {
            continue;
        };
        for (name, server) in cfg.servers {
            out.insert(name, server);
        }
    }
    out
}

/// 本 app 自己的配置文件：增删改都写它（优先级最高）。
fn own_config_path() -> PathBuf {
    let home = std::env::var("HOME").unwrap_or_else(|_| ".".into());
    PathBuf::from(home).join(".rpi-bot").join("mcp.json")
}

fn save_own(cfg: &HashMap<String, ServerConfig>) -> Result<(), String> {
    let path = own_config_path();
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("创建目录失败：{e}"))?;
    }
    let file = ConfigFile { servers: cfg.clone() };
    let raw = serde_json::to_string_pretty(&file).map_err(|e| format!("序列化失败：{e}"))?;
    std::fs::write(&path, raw).map_err(|e| format!("写入失败：{e}"))
}

/// 只读本 app 自己的配置（增删改的对象）。
fn load_own() -> HashMap<String, ServerConfig> {
    let Ok(raw) = std::fs::read_to_string(own_config_path()) else {
        return HashMap::new();
    };
    serde_json::from_str::<ConfigFile>(&raw)
        .map(|c| c.servers)
        .unwrap_or_default()
}

/// 加或改一个 server。`args` 是命令行参数，`env` 是环境变量（`KEY=VALUE` 形式）。
pub fn upsert_server(
    name: &str,
    command: &str,
    args: Vec<String>,
    env: Vec<String>,
) -> Result<(), String> {
    let name = name.trim();
    let command = command.trim();
    if name.is_empty() {
        return Err("server 名字不能为空".into());
    }
    if command.is_empty() {
        return Err("命令不能为空".into());
    }

    let mut env_map = HashMap::new();
    for pair in env {
        let pair = pair.trim();
        if pair.is_empty() {
            continue;
        }
        let (k, v) = pair
            .split_once('=')
            .ok_or_else(|| format!("环境变量要写成 KEY=VALUE：{pair}"))?;
        env_map.insert(k.trim().to_string(), v.trim().to_string());
    }

    let mut cfg = load_own();
    cfg.insert(
        name.to_string(),
        ServerConfig {
            command: command.to_string(),
            args,
            env: env_map,
        },
    );
    save_own(&cfg)?;
    // 配置变了，已连的连接作废，下次建 harness 时重连。
    connections().lock().unwrap().clear();
    Ok(())
}

/// 删一个 server。只删本 app 自己配置里的。
pub fn remove_server(name: &str) -> Result<(), String> {
    let mut cfg = load_own();
    if cfg.remove(name).is_none() {
        return Err(format!("自己的配置里没有这个 server：{name}"));
    }
    save_own(&cfg)?;
    connections().lock().unwrap().clear();
    Ok(())
}

/// 某个 server 的工具名列表（已连接时才有）。
pub fn tools_of(name: &str) -> Vec<String> {
    connections()
        .lock()
        .unwrap()
        .iter()
        .find(|c| c.name == name)
        .map(|c| c.tools.clone())
        .unwrap_or_default()
}

/// 一个 MCP 工具，包成 `AgentTool`。
struct McpTool {
    /// 暴露给模型的名字：`mcp__<server>__<tool>`。
    exposed: String,
    /// server 里的原始名字。
    remote: String,
    server: String,
    schema: Tool,
    peer: Peer<RoleClient>,
}

#[async_trait]
impl AgentTool for McpTool {
    fn schema(&self) -> &Tool {
        &self.schema
    }

    fn label(&self) -> &str {
        &self.exposed
    }

    async fn execute(
        &self,
        _tool_call_id: &str,
        params: serde_json::Value,
        _signal: CancellationToken,
        _on_update: Arc<dyn Fn(AgentToolResult) + Send + Sync>,
    ) -> Result<AgentToolResult, AgentError> {
        let arguments = match params {
            serde_json::Value::Object(m) => Some(m),
            serde_json::Value::Null => None,
            other => {
                return Err(AgentError::Tool(format!(
                    "MCP 工具参数必须是对象，收到 {other}"
                )))
            }
        };

        let mut req = CallToolRequestParams::new(self.remote.clone());
        req.arguments = arguments;

        let result = self
            .peer
            .call_tool(req)
            .await
            .map_err(|e| AgentError::Tool(format!("MCP 调用失败（{}）：{e}", self.server)))?;

        // 把 MCP 的 content 块拼成文本。
        let mut text = String::new();
        for c in &result.content {
            if let Some(t) = c.as_text() {
                if !text.is_empty() {
                    text.push('\n');
                }
                text.push_str(&t.text);
            }
        }
        if text.is_empty() {
            text = "(MCP 返回了空内容)".to_string();
        }

        Ok(AgentToolResult {
            content: vec![TextContentOrImage::text(text)],
            details: serde_json::Value::Null,
            usage: None,
            added_tool_names: Vec::new(),
            terminate: false,
        })
    }
}

/// 连一个 server，返回它的工具。
async fn connect_one(
    name: &str,
    cfg: &ServerConfig,
) -> Result<Vec<Arc<dyn AgentTool>>, String> {
    let mut cmd = Command::new(&cfg.command);
    cmd.args(&cfg.args);
    for (k, v) in &cfg.env {
        cmd.env(k, v);
    }

    let transport =
        TokioChildProcess::new(cmd).map_err(|e| format!("启动 {name} 失败：{e}"))?;
    let client = ()
        .serve(transport)
        .await
        .map_err(|e| format!("握手 {name} 失败：{e}"))?;

    let peer = client.peer().clone();
    let listed = peer
        .list_tools(None)
        .await
        .map_err(|e| format!("{name} 列工具失败：{e}"))?;

    let mut tools: Vec<Arc<dyn AgentTool>> = Vec::new();
    let mut names = Vec::new();
    for t in listed.tools {
        let remote = t.name.to_string();
        let exposed = format!("mcp__{name}__{remote}");
        names.push(remote.clone());

        // MCP 的 inputSchema 是 JSON Schema，直接转成 rpi 的 Schema。
        let params = serde_json::to_value(&t.input_schema)
            .unwrap_or_else(|_| serde_json::json!({"type": "object", "properties": {}}));

        let schema = Tool {
            name: exposed.clone(),
            description: t
                .description
                .as_deref()
                .map(|d| format!("[MCP {name}] {d}"))
                .unwrap_or_else(|| format!("[MCP {name}] {remote}")),
            parameters: Schema(params),
            constrained_sampling: None,
        };

        tools.push(Arc::new(McpTool {
            exposed,
            remote,
            server: name.to_string(),
            schema,
            peer: peer.clone(),
        }) as Arc<dyn AgentTool>);
    }

    // 记下连接。service 一起存，否则子进程会被回收。
    connections().lock().unwrap().push(Connection {
        name: name.to_string(),
        service: client,
        tools: names,
    });

    Ok(tools)
}

/// 连上全部配置里的 server，返回所有工具。
///
/// 单个 server 失败不影响其他 server：MCP 是可选能力，坏了就跳过。
pub async fn connect_all() -> Vec<Arc<dyn AgentTool>> {
    let cfg = load_config();
    let mut out = Vec::new();

    for (name, server) in cfg {
        match connect_one(&name, &server).await {
            Ok(tools) => {
                eprintln!("[mcp] {name}: {} 个工具", tools.len());
                out.extend(tools);
            }
            Err(e) => {
                eprintln!("[mcp] 跳过 {name}：{e}");
            }
        }
    }
    out
}

/// 已连接的 server 概况，给设置页显示。
#[derive(Debug, Clone, Serialize, Deserialize, JsObject)]
pub struct McpServerInfo {
    pub name: String,
    pub tool_count: u32,
    pub connected: bool,
}

/// 当前连接状态。
pub fn server_info() -> Vec<McpServerInfo> {
    let cfg = load_config();
    let conns = connections().lock().unwrap();
    cfg.keys()
        .map(|name| {
            let found = conns.iter().find(|c| &c.name == name);
            McpServerInfo {
                name: name.clone(),
                tool_count: found.map(|c| c.tools.len() as u32).unwrap_or(0),
                connected: found.is_some(),
            }
        })
        .collect()
}
