//! Agent 运行时的生命周期：专用 Tokio runtime、长驻 `AgentHarness`、会话创建。
//!
//! `AgentHarness` 是 `Send + Sync`（已实测），可以放在 `OnceLock` 里跨线程共享。
//! 但它的 `prompt_text` 必须在 Tokio runtime 上下文里 await，而 nsh 的 `async fn`
//! 跑在 nsh core 自己的 runtime 上。两个 runtime 不能混用一个 `Handle`，所以这里
//! 起一个专用 runtime，所有 harness 操作通过 `handle.block_on` / `spawn` 投递过去。
//!
//! Provider：DeepSeek（OpenAI-compatible）。凭据从 `~/.rpi/agent/models.json` 读，
//! 与 `rpi` CLI 共用同一份配置，不在这里硬编码 key。

use std::path::PathBuf;
use std::sync::{Arc, OnceLock};

use rpi_agent::events::BroadcastEmitter;
use rpi_agent::message::AgentMessage;
use rpi_ai::providers::openai_completions::OpenAiCompletionsProvider;
use rpi_ai::types::{UserContent, UserMessage};
use rpi_ai::{Api, Model, Provider};
use rpi_harness::agent_harness::{AgentHarness, AgentLane};
use rpi_harness::session::jsonl::{
    JsonlSessionCreateOptions, JsonlSessionRepo, JsonlSessionRepoOptions,
};
use rpi_harness::session::{DefaultIdGenerator, Session, SystemClock};
use rpi_harness::types::AgentHarnessOptions;
use rpi_tools::{FileSystem, OsExecutionEnv};
use tokio::runtime::Runtime;

use crate::bridge;

/// 运行时的全部可变状态。`harness` 在第一次 `send` 时惰性创建。
struct Inner {
    runtime: Runtime,
    harness: OnceLock<Arc<AgentHarness>>,
    session_id: String,
    emitter: Arc<BroadcastEmitter>,
}

static INNER: OnceLock<Inner> = OnceLock::new();

fn inner() -> &'static Inner {
    INNER.get_or_init(|| {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .thread_name("rpi-agent")
            .build()
            .expect("failed to build the agent runtime");

        let (emitter, _rx) = BroadcastEmitter::new(1024);

        Inner {
            runtime,
            harness: OnceLock::new(),
            session_id: "main".to_string(),
            emitter: Arc::new(emitter),
        }
    })
}

/// 会话落盘目录。移动端会换成 App Sandbox 路径。
fn sessions_root() -> PathBuf {
    std::env::temp_dir().join("rpi-bot-sessions")
}

/// `rpi` CLI 的 provider 配置，与 `rpi` 共用。
fn models_json_path() -> PathBuf {
    let home = std::env::var("HOME").unwrap_or_else(|_| ".".into());
    PathBuf::from(home).join(".rpi/agent/models.json")
}

/// 从 `models.json` 读 DeepSeek 的 baseUrl / apiKey / 模型 id。
struct DeepSeekConfig {
    base_url: String,
    api_key: String,
    model_id: String,
    model_name: String,
}

fn read_deepseek_config() -> Result<DeepSeekConfig, String> {
    let path = models_json_path();
    let raw = std::fs::read_to_string(&path)
        .map_err(|e| format!("读不到 {}：{e}", path.display()))?;
    let doc: serde_json::Value =
        serde_json::from_str(&raw).map_err(|e| format!("{} 不是合法 JSON：{e}", path.display()))?;

    let provider = doc
        .get("providers")
        .and_then(|p| p.get("deepseek"))
        .ok_or_else(|| format!("{} 里没有 providers.deepseek", path.display()))?;

    let base_url = provider
        .get("baseUrl")
        .and_then(|v| v.as_str())
        .unwrap_or("https://api.deepseek.com")
        .to_string();

    let api_key = provider
        .get("apiKey")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .or_else(|| std::env::var("DEEPSEEK_API_KEY").ok())
        .ok_or_else(|| "models.json 里没有 apiKey，环境变量 DEEPSEEK_API_KEY 也没设".to_string())?;

    let first_model = provider
        .get("models")
        .and_then(|m| m.as_array())
        .and_then(|a| a.first());

    let model_id = first_model
        .and_then(|m| m.get("id"))
        .and_then(|v| v.as_str())
        .unwrap_or("deepseek-chat")
        .to_string();

    let model_name = first_model
        .and_then(|m| m.get("name"))
        .and_then(|v| v.as_str())
        .unwrap_or(&model_id)
        .to_string();

    Ok(DeepSeekConfig { base_url, api_key, model_id, model_name })
}

/// 惰性创建 harness。第一次调用时建会话、装 DeepSeek provider、起 harness。
fn harness() -> Result<Arc<AgentHarness>, String> {
    let inner = inner();

    if let Some(h) = inner.harness.get() {
        return Ok(h.clone());
    }

    let cfg = read_deepseek_config()?;
    let handle = inner.runtime.handle().clone();
    let emitter = inner.emitter.clone();

    let built = handle.block_on(async move {
        let root = sessions_root();
        std::fs::create_dir_all(&root).map_err(|e| format!("创建会话目录失败：{e}"))?;

        let fs: Arc<dyn FileSystem> = Arc::new(OsExecutionEnv::with_cwd(root.clone()));
        let clock = Arc::new(SystemClock);
        let ids = Arc::new(DefaultIdGenerator::new());

        let repo = JsonlSessionRepo::new(
            JsonlSessionRepoOptions {
                fs: fs.clone(),
                sessions_root: root.to_string_lossy().into_owned(),
                clock: clock.clone(),
                ids: ids.clone(),
            },
            root.to_string_lossy().into_owned(),
        );

        // 新建会话必须走 create_typed；prepare_restore 要求文件已存在。
        let storage = Arc::new(
            repo.create_typed(&JsonlSessionCreateOptions {
                id: None,
                parent_session_id: None,
                cwd: root.to_string_lossy().into_owned(),
                metadata: None,
            })
            .await
            .map_err(|e| format!("创建会话失败：{e}"))?,
        );
        let session = Session::new(storage, None);

        // DeepSeek 走 OpenAI-compatible 协议，thinkingFormat 用 deepseek。
        let mut model = Model::new(
            cfg.model_id.clone(),
            cfg.model_name.clone(),
            Api::OpenaiCompletions,
            "deepseek",
            cfg.base_url.clone(),
        );
        model.reasoning = cfg.model_id.contains("reason");
        model.input = vec![rpi_ai::InputModality::Text];
        model.context_window = 64_000;
        model.max_tokens = 8_192;
        model.compat = Some(rpi_ai::StreamingProtocolCompat::OpenaiCompletions(
            serde_json::from_value(serde_json::json!({
                "thinkingFormat": "deepseek",
                "requiresReasoningContentOnAssistantMessages": true,
                "supportsReasoningEffort": false
            }))
            .map_err(|e| format!("compat 配置无效：{e}"))?,
        ));

        let provider = OpenAiCompletionsProvider::with_models_without_env_api_key(
            "deepseek",
            Some(cfg.api_key.clone()),
            reqwest::Client::new(),
            vec![model.clone()],
        );

        let harness = AgentHarness::create(AgentHarnessOptions {
            model,
            models: vec![Arc::new(provider) as Arc<dyn Provider>],
            tools: Vec::new(),
            session,
            agent_emitter: Some(emitter),
            ..Default::default()
        })
        .await
        .map_err(|e| format!("启动 harness 失败：{e}"))?;

        Ok::<_, String>(Arc::new(harness))
    })?;

    let _ = inner.harness.set(built.clone());
    Ok(built)
}

/// 发一条用户消息，跑一轮。返回 run id。
pub async fn send_prompt(text: String) -> Result<String, String> {
    let harness = harness()?;
    let inner = inner();
    let session_id = inner.session_id.clone();

    // 每轮一个新订阅，pump 在 AgentEnd 时自行结束。
    let rx = inner.emitter.subscribe();
    inner.runtime.handle().spawn(async move {
        bridge::spawn_pump(rx, session_id);
    });

    let result = harness
        .prompt_text(&text, Vec::new())
        .await
        .map_err(|e| format!("运行失败：{e}"))?;

    Ok(result.run_id)
}

/// 运行中插话。`steer` 是 `AgentLane` 的独立方法，直接收 `AgentMessage`。
pub async fn steer(text: String) -> Result<String, String> {
    let harness = harness()?;
    let message = AgentMessage::User(UserMessage::new(UserContent::Text(text), now_ms()));
    let queued = harness
        .steer(message)
        .await
        .map_err(|e| format!("插话失败：{e}"))?;
    Ok(queued.entry_id)
}

/// 中断当前 run。
pub async fn abort() -> Result<String, String> {
    let harness = harness()?;
    let result = harness.abort().await.map_err(|e| format!("中断失败：{e}"))?;
    Ok(result.run_id)
}

/// 当前会话 id。
pub fn session_id() -> String {
    inner().session_id.clone()
}

/// 当前用的模型名，给 UI 显示。
pub fn model_label() -> String {
    match read_deepseek_config() {
        Ok(c) => c.model_name,
        Err(_) => "DeepSeek".to_string(),
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}
