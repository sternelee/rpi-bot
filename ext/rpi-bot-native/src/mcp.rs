//! MCP 客户端：把外部 MCP server 的工具接成 `AgentTool`。
//!
//! `rpi` 本身没有 MCP 支持，这里用官方 Rust SDK `rmcp` 自己实现。
//!
//! 桌面端主配置就是 rpi 的本地配置 `~/.rpi/agent/mcp.json`（能读也能改），
//! 旧来源（`~/.rpi-bot/mcp.json`、`~/.perch/mcp.json`、`~/.cursor/mcp.json`）
//! 降级为只读兼容。两种顶层键都认：rpi 系的 `mcpServers` 优先，
//! 旧的 `servers` 兜底。server 支持 stdio（`command`/`args`）和
//! http（`url`/`headers`）两种，`disabled: true` 的只显示不连接。
//!
//! stdio server 每个起一个子进程，http server 走 streamable HTTP；
//! `tools/list` 拿到的工具逐个包成 `AgentTool`，名字加 `mcp__<server>__<tool>`
//! 前缀，避免和内置工具撞名。

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};

use async_trait::async_trait;
use rpi_agent::{AgentError, AgentTool, AgentToolResult, TextContentOrImage};
use rpi_ai::types::{Schema, Tool};
use rmcp::model::CallToolRequestParams;
use rmcp::service::{Peer, RoleClient, RunningService, ServiceExt};
use rmcp::transport::{StreamableHttpClientTransport, TokioChildProcess};
use rmcp::transport::streamable_http_client::StreamableHttpClientTransportConfig;
use nsh_core::prelude::*;
use serde::{Deserialize, Serialize};
use tokio::process::Command;
use tokio_util::sync::CancellationToken;

use http::{HeaderName, HeaderValue};

/// 一个 MCP server 的配置。
///
/// 两种形态二选一：stdio 用 `command`/`args`，http 用 `url`/`headers`。
/// `disabled` 的 server 只显示，不连接。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ServerConfig {
    /// stdio：要启动的命令。
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub command: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub args: Vec<String>,
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub env: HashMap<String, String>,
    /// http：Streamable HTTP 端点（一般以 `/mcp` 结尾）。
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub url: String,
    /// http：随每个请求发送的自定义请求头（如 `Authorization`）。
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub headers: HashMap<String, String>,
    /// rpi 系配置里的类型标记（`stdio`/`http`），只用于写回时保形，
    /// 读的时候靠 command/url 自己判断。
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub r#type: String,
    /// 停用：保留配置但跳过连接。
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub disabled: bool,
}

impl ServerConfig {
    /// 是 http server（有 url 没有 command）。
    fn is_http(&self) -> bool {
        !self.url.is_empty() && self.command.is_empty()
    }

    /// 是 stdio server（有 command）。
    fn is_stdio(&self) -> bool {
        !self.command.is_empty()
    }
}

/// 配置文件的外层结构。
///
/// rpi 系配置的顶层键是 `mcpServers`（驼峰），旧格式是 `servers`；
/// 读的时候两个都认（rename + alias），写的时候固定 `mcpServers`。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct ConfigFile {
    #[serde(rename = "mcpServers", alias = "servers", default)]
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

/// 配置文件读写互斥锁：多个引擎（测试里每个用例一个）共享同一份
/// 配置文件，load→save 必须串行，否则并发保存会丢掉彼此的写入。
static FILE_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

fn file_lock() -> &'static Mutex<()> {
    FILE_LOCK.get_or_init(|| Mutex::new(()))
}

/// 找本机的 MCP 配置文件，按优先级（前面的覆盖后面的同名 server）。
///
/// 第一个是 rpi 的本地配置，也是唯一可写的：增删改都落在这里，
/// 让本 app 和 `rpi` 命令行看到同一份 MCP server。其余是旧来源，只读。
pub fn config_paths() -> Vec<PathBuf> {
    let home = std::env::var("HOME").unwrap_or_else(|_| ".".into());
    let home = PathBuf::from(home);
    vec![
        // rpi 本地配置（主，可读写）
        home.join(".rpi").join("agent").join("mcp.json"),
        // 本 app 自己的旧位置（只读兼容）
        home.join(".rpi-bot").join("mcp.json"),
        // Perch（只读）
        home.join(".perch").join("mcp.json"),
        // Cursor（只读）
        home.join(".cursor").join("mcp.json"),
    ]
}

/// 读全部配置，后面的文件覆盖前面的同名 server——反了，这里是按优先级
/// 从高到低排的，先到先得：先读 `~/.rpi/agent`，同名 server 不被旧来源覆盖。
pub fn load_config() -> HashMap<String, ServerConfig> {
    let mut out = HashMap::new();
    for path in config_paths() {
        let Ok(raw) = std::fs::read_to_string(&path) else {
            continue;
        };
        let Ok(cfg) = serde_json::from_str::<ConfigFile>(&raw) else {
            eprintln!("[mcp] 配置文件解析失败，跳过：{}", path.display());
            continue;
        };
        for (name, server) in cfg.servers {
            out.entry(name).or_insert(server);
        }
    }
    out
}

/// 一个 server 的配置详情，给编辑弹层回填用。
///
/// `args` 每行一个，`env` 每行 `KEY=VALUE`——跟输入框的格式一致，
/// UI 不用再转换。
#[derive(Debug, Clone, Serialize, Deserialize, JsObject)]
pub struct McpConfig {
    pub name: String,
    /// stdio 命令；http server 为空。
    pub command: String,
    /// stdio 参数，每行一个；http server 为空。
    pub args: String,
    /// stdio 环境变量，每行 `KEY=VALUE`。
    pub env: String,
    /// http 端点；stdio server 为空。
    pub url: String,
    /// http 请求头，每行 `Key: Value`。
    pub headers: String,
    /// 停用：保留配置但不连接。
    pub disabled: bool,
    /// 这个 server 是不是 rpi 本地配置里的（只有自己能改）。
    pub owned: bool,
}

/// 读某个 server 的配置详情。
///
/// 找不到返回 `None`。`owned` 表示它在 rpi 本地配置里——只有 owned 的
/// 才能编辑/删除，别的文件里来的只能看。
pub fn config_of(name: &str) -> Option<McpConfig> {
    let own = load_own();
    let owned = own.contains_key(name);
    let cfg = own.get(name).cloned().or_else(|| load_config().get(name).cloned())?;

    let mut env_pairs: Vec<String> = cfg
        .env
        .iter()
        .map(|(k, v)| format!("{k}={v}"))
        .collect();
    env_pairs.sort();
    let mut header_pairs: Vec<String> = cfg
        .headers
        .iter()
        .map(|(k, v)| format!("{k}: {v}"))
        .collect();
    header_pairs.sort();

    Some(McpConfig {
        name: name.to_string(),
        command: cfg.command,
        args: cfg.args.join("\n"),
        env: env_pairs.join("\n"),
        url: cfg.url,
        headers: header_pairs.join("\n"),
        disabled: cfg.disabled,
        owned,
    })
}

/// rpi 本地配置文件：增删改都写它（优先级最高，和 rpi 命令行共用）。
fn own_config_path() -> PathBuf {
    let home = std::env::var("HOME").unwrap_or_else(|_| ".".into());
    PathBuf::from(home).join(".rpi").join("agent").join("mcp.json")
}

fn save_own(cfg: &HashMap<String, ServerConfig>) -> Result<(), String> {
    let _guard = file_lock().lock().unwrap();
    let path = own_config_path();
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("创建目录失败：{e}"))?;
    }
    let file = ConfigFile { servers: cfg.clone() };
    let raw = serde_json::to_string_pretty(&file).map_err(|e| format!("序列化失败：{e}"))?;
    std::fs::write(&path, raw).map_err(|e| format!("写入失败：{e}"))
}

/// 只读 rpi 本地配置（增删改的对象）。
fn load_own() -> HashMap<String, ServerConfig> {
    let _guard = file_lock().lock().unwrap();
    let Ok(raw) = std::fs::read_to_string(own_config_path()) else {
        return HashMap::new();
    };
    serde_json::from_str::<ConfigFile>(&raw)
        .map(|c| c.servers)
        .unwrap_or_default()
}

/// 加或改一个 server（stdio：command + args + env）。
///
/// 保留 rpi 本地配置里同名 server 已有的 `type`/`disabled` 等字段，
/// 只更新本次给出的 stdio 部分。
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
    let mut entry = cfg.get(name).cloned().unwrap_or_default();
    entry.command = command.to_string();
    entry.args = args;
    entry.env = env_map;
    entry.url = String::new();
    entry.headers = HashMap::new();
    entry.r#type = "stdio".into();
    cfg.insert(name.to_string(), entry);
    save_own(&cfg)?;
    // 配置变了，已连的连接作废，下次建 harness 时重连。
    connections().lock().unwrap().clear();
    Ok(())
}

/// 加或改一个 http server（url + headers，每行 `Key: Value`）。
pub fn upsert_http_server(
    name: &str,
    url: &str,
    headers: Vec<String>,
    disabled: bool,
) -> Result<(), String> {
    let name = name.trim();
    let url = url.trim();
    if name.is_empty() {
        return Err("server 名字不能为空".into());
    }
    if !url.starts_with("http://") && !url.starts_with("https://") {
        return Err("URL 要以 http:// 或 https:// 开头".into());
    }

    let mut header_map = HashMap::new();
    for line in headers {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let (k, v) = line
            .split_once(':')
            .ok_or_else(|| format!("请求头要写成 Key: Value：{line}"))?;
        header_map.insert(k.trim().to_string(), v.trim().to_string());
    }

    let mut cfg = load_own();
    let mut entry = cfg.get(name).cloned().unwrap_or_default();
    entry.url = url.to_string();
    entry.headers = header_map;
    entry.command = String::new();
    entry.args = Vec::new();
    entry.env = HashMap::new();
    entry.r#type = "http".into();
    entry.disabled = disabled;
    cfg.insert(name.to_string(), entry);
    save_own(&cfg)?;
    connections().lock().unwrap().clear();
    Ok(())
}

/// 改一个 server 的停用状态（stdio/http 都适用）。
pub fn set_disabled(name: &str, disabled: bool) -> Result<(), String> {
    let mut cfg = load_own();
    let entry = cfg
        .get_mut(name)
        .ok_or_else(|| format!("自己的配置里没有这个 server：{name}"))?;
    entry.disabled = disabled;
    save_own(&cfg)?;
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

/// 连一个 stdio server（子进程），返回它的工具。
async fn connect_stdio(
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
    finish_connect(name, client).await
}

/// 连一个 http server（streamable HTTP），返回它的工具。
async fn connect_http(
    name: &str,
    cfg: &ServerConfig,
) -> Result<Vec<Arc<dyn AgentTool>>, String> {
    let mut config = StreamableHttpClientTransportConfig::with_uri(cfg.url.clone());
    for (k, v) in &cfg.headers {
        let header_name = HeaderName::from_bytes(k.as_bytes())
            .map_err(|e| format!("{name} 的请求头名字不合法（{k}）：{e}"))?;
        let header_value = HeaderValue::from_str(v)
            .map_err(|e| format!("{name} 的请求头值不合法（{k}）：{e}"))?;
        config.custom_headers.insert(header_name, header_value);
    }

    let transport = StreamableHttpClientTransport::from_config(config);
    let client = ()
        .serve(transport)
        .await
        .map_err(|e| format!("握手 {name} 失败：{e}"))?;
    finish_connect(name, client).await
}

/// 握手完成后的公共收尾：列工具、包装、记连接。
async fn finish_connect(
    name: &str,
    client: RunningService<RoleClient, ()>,
) -> Result<Vec<Arc<dyn AgentTool>>, String> {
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
/// `disabled` 的 server 只保留配置，不连接。
pub async fn connect_all() -> Vec<Arc<dyn AgentTool>> {
    let cfg = load_config();
    let mut out = Vec::new();

    for (name, server) in cfg {
        if server.disabled {
            eprintln!("[mcp] {name}: 已停用，跳过");
            continue;
        }
        let result = if server.is_http() {
            connect_http(&name, &server).await
        } else if server.is_stdio() {
            connect_stdio(&name, &server).await
        } else {
            Err("配置里既没有 command 也没有 url，不知道怎么连".to_string())
        };
        match result {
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
    /// http 远程 server（不是本地子进程）。
    pub remote: bool,
    /// 配置里标记了停用。
    pub disabled: bool,
}

/// 当前连接状态。
pub fn server_info() -> Vec<McpServerInfo> {
    let cfg = load_config();
    let conns = connections().lock().unwrap();
    cfg.iter()
        .map(|(name, server)| {
            let found = conns.iter().find(|c| &c.name == name);
            McpServerInfo {
                name: name.clone(),
                tool_count: found.map(|c| c.tools.len() as u32).unwrap_or(0),
                connected: found.is_some(),
                remote: server.is_http(),
                disabled: server.disabled,
            }
        })
        .collect()
}
