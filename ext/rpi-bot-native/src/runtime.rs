//! Agent 运行时的生命周期：专用 Tokio runtime、按 Bot 长驻的 `AgentHarness`。
//!
//! `AgentHarness` 是 `Send + Sync`（已实测），可以跨线程共享。但它的
//! `prompt_text` 必须在 Tokio runtime 上下文里 await，而 nsh 的 `async fn` 跑在
//! nsh core 自己的 runtime 上。两个 runtime 不能混用一个 `Handle`，所以这里起
//! 一个专用 runtime，所有 harness 操作投递过去。
//!
//! 每个 Bot 一个 harness：切换 Bot 就是切换 harness，会话、系统提示词各自独立。
//!
//! Provider：DeepSeek（OpenAI-compatible）。凭据从 `~/.rpi/agent/models.json` 读，
//! 与 `rpi` CLI 共用同一份配置，不在这里硬编码 key。

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};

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
use rpi_harness::types::{AgentHarnessOptions, HarnessTool};
use rpi_tools::{
    create_bash_tool, create_edit_tool, create_read_tool, create_write_tool, ExecutionEnv,
    ExecutionToolContext, FileSystem, MutatingEnv, OsExecutionEnv,
};
use tokio::runtime::Runtime;

use crate::approval;
use crate::bots;
use crate::changes;
use crate::groups;
use crate::bridge;
use crate::mcp;
use crate::models;

/// 运行时的全部可变状态。
struct Inner {
    runtime: Runtime,
    /// 每个 Bot 一个 harness，按 bot id 索引。
    harnesses: Mutex<HashMap<String, Arc<AgentHarness>>>,
    /// 当前选中的 Bot。
    current: Mutex<String>,
    emitter: Arc<BroadcastEmitter>,
}

static INNER: OnceLock<Inner> = OnceLock::new();

/// 群聊被审批打断时的断点：批准后从这里接着跑剩下的 Bot。
#[derive(Clone)]
struct GroupCheckpoint {
    group_id: String,
    /// 用户最初发的那条消息。
    text: String,
    /// 被审批拦下的那个 Bot。
    blocked_bot: String,
    /// 还没发言的 Bot id，按顺序。
    remaining: Vec<String>,
    /// 已经说过的话，后面的人要接着它说。
    transcript: String,
}

static CHECKPOINT: OnceLock<Mutex<Option<GroupCheckpoint>>> = OnceLock::new();

fn checkpoint() -> &'static Mutex<Option<GroupCheckpoint>> {
    CHECKPOINT.get_or_init(|| Mutex::new(None))
}

fn save_checkpoint(cp: GroupCheckpoint) {
    *checkpoint().lock().unwrap() = Some(cp);
}

fn take_checkpoint() -> Option<GroupCheckpoint> {
    checkpoint().lock().unwrap().take()
}

fn peek_checkpoint_group() -> Option<String> {
    checkpoint()
        .lock()
        .unwrap()
        .as_ref()
        .map(|c| c.group_id.clone())
}

/// 每个 Bot 最近一次的原始指令。批准后用它续跑，模型才知道要接着做什么。
static LAST_PROMPT: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();

fn last_prompts() -> &'static Mutex<HashMap<String, String>> {
    LAST_PROMPT.get_or_init(|| Mutex::new(HashMap::new()))
}

fn remember_prompt(bot_id: &str, text: &str) {
    last_prompts()
        .lock()
        .unwrap()
        .insert(bot_id.to_string(), text.to_string());
}

fn recall_prompt(bot_id: &str) -> Option<String> {
    last_prompts().lock().unwrap().get(bot_id).cloned()
}

/// 当前模式：`execute` 正常干活，`plan` 只分析不改文件不跑命令。
static MODE: OnceLock<Mutex<String>> = OnceLock::new();

fn mode() -> &'static Mutex<String> {
    MODE.get_or_init(|| Mutex::new("execute".to_string()))
}

/// 切换模式。`plan` 下模型被告知只做规划。
pub fn set_mode(m: String) -> Result<String, String> {
    let m = m.trim().to_lowercase();
    if m != "execute" && m != "plan" {
        return Err(format!("未知模式：{m}"));
    }
    *mode().lock().unwrap() = m.clone();
    Ok(m)
}

/// 当前模式。
pub fn current_mode() -> String {
    mode().lock().unwrap().clone()
}

fn inner() -> &'static Inner {
    INNER.get_or_init(|| {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .thread_name("rpi-agent")
            .build()
            .expect("failed to build the agent runtime");

        let (emitter, _rx) = BroadcastEmitter::new(1024);
        let first = bots::load_all()
            .first()
            .map(|b| b.id.clone())
            .unwrap_or_else(|| "assistant".into());

        Inner {
            runtime,
            harnesses: Mutex::new(HashMap::new()),
            current: Mutex::new(first),
            emitter: Arc::new(emitter),
        }
    })
}

/// 会话落盘目录：按项目分开（`<临时目录>/rpi-bot-sessions/<项目 id>`）。
///
/// 切项目不会把对话混在一起。放在临时目录是原来的位置：换成 `~/.rpi-bot` 之后
/// harness 的 staged 发布在这个环境下会失败（整轮报「could not append assistant
/// frame chunk」），所以保持不动；重启后会话本来就不保留，harness 缓存在内存里，
/// 同一次运行内切回来还能接着聊。
///
/// 移动端会换成 App Sandbox 路径。
fn sessions_root() -> PathBuf {
    std::env::temp_dir()
        .join("rpi-bot-sessions")
        .join(project_id())
}

/// Bot 读写文件、跑命令的工作目录：当前项目（`crate::projects`）。
///
/// 工具只能在这个目录里操作。沙箱的可写根、审批的 workspace 围栏也都跟着它，
/// 所以选了哪个项目，Bot 就只在哪个目录里干活。
pub fn workspace_root() -> PathBuf {
    crate::projects::current_root()
}

/// 当前项目的 id。会话键、harness 缓存、会话目录都按它隔离。
pub fn project_id() -> String {
    crate::projects::current_id()
}

/// 会话键：`<项目 id>/<Bot 或群 id>`。
///
/// 界面用同一个格式（`App.tsx` 的 `sessionKey`），事件按它路由；工具侧的任务、
/// 文件改动也挂在这里，切项目不会串。
pub fn session_key(id: &str) -> String {
    format!("{}/{}", project_id(), id)
}

/// 当前选中会话的键（群里是群，私聊是 Bot）。
pub fn current_session_key() -> String {
    let group = current_group();
    if group.is_empty() {
        session_key(&current_bot())
    } else {
        session_key(&group)
    }
}

/// 切项目之后：旧项目的待审批和群聊断点都不再适用。
/// harness 是按项目缓存的，不用清——切回来还是原来那段对话。
pub fn on_project_switched() {
    approval::reset_approved();
    let _ = take_checkpoint();
}

/// 工具调用前的审批拦截器。
///
/// 危险调用返回 `block: true`，模型会收到一条「等待用户确认」的错误结果，
/// 于是停下来问用户。用户批准后指纹进白名单，模型重试同一调用时放行。
fn make_guard(bot_id: String, bot_name: String) -> rpi_agent::hooks::BeforeToolCall {
    Arc::new(move |ctx, _signal| {
        let tool = ctx.tool_call.name.clone();
        let call_id = ctx.tool_call.id.clone();
        let args = ctx.args.clone();
        let bot = bot_id.clone();
        let name = bot_name.clone();
        Box::pin(async move {
            // 写文件前先快照，after_tool_call 里对比出 diff。
            changes::snapshot_before(&call_id, &tool, &args);

            // Plan 模式在代码层面拦截写操作，不依赖模型听话。
            if current_mode() == "plan"
                && matches!(tool.as_str(), "write" | "edit" | "bash" | "background")
            {
                return Some(rpi_agent::types::BeforeToolCallResult {
                    block: true,
                    reason: Some(
                        "当前是「只规划」模式：不会改文件或跑命令。请给出分析或计划，等用户切换到执行模式后再动手。".to_string(),
                    ),
                    terminate: false,
                    args: None,
                });
            }

            // 权限规则：deny 命中直接拒，allow 命中放行，都没命中才走危险级别判定。
            match crate::permissions::check(&tool, &args) {
                crate::permissions::Verdict::Allow => return None,
                crate::permissions::Verdict::Deny => {
                    return Some(rpi_agent::types::BeforeToolCallResult {
                        block: true,
                        reason: Some("这条调用被权限规则拒绝（deny 规则命中）。请告诉用户，不要自己重试。".to_string()),
                        terminate: false,
                        args: None,
                    });
                }
                crate::permissions::Verdict::Ask => {}
            }

            let Some((level, reason)) = approval::classify(&tool, &args) else {
                return None; // 安全调用，直接放行
            };
            if approval::is_approved(&tool, &args) {
                return None; // 用户已经批准过这一次
            }

            let item = approval::enqueue(&bot, &name, &tool, &args, level, reason);
            // 事件挂在「当前会话」上：群里是群 id，私聊是 bot id。
            // UI 靠 session_id 决定把卡片放进哪个对话。
            let session = current_session_key();
            bridge::push(bridge::UiDelta::approval(
                &session,
                &item.id,
                &item.tool,
                &item.detail,
                &item.reason,
                &item.bot_id,
                &item.bot_name,
            ));

            Some(rpi_agent::types::BeforeToolCallResult {
                block: true,
                reason: Some(format!(
                    "这条命令需要用户确认（{}）：{}。已把确认请求发给用户，请告诉用户你在等确认，不要自己重试。",
                    reason, item.detail
                )),
                terminate: false,
                args: None,
            })
        })
    })
}

/// 工具执行后的钩子：记录文件改动并推给 UI。
fn make_after(bot_id: String) -> rpi_agent::hooks::AfterToolCall {
    Arc::new(move |ctx, _signal| {
        let tool = ctx.tool_call.name.clone();
        let call_id = ctx.tool_call.id.clone();
        let bot = bot_id.clone();
        Box::pin(async move {
            let session = current_session_key();
            if let Some(change) = changes::record_after(&call_id, &tool, &session, &bot) {
                bridge::push_changes(&session, &changes::list(&session));
                let _ = change; // 列表里已经有了
            }
            None
        })
    })
}

/// 把 Bot 自己的角色设定和工具说明拼成完整系统提示词。
fn compose_system_prompt(role: &str, workspace: &PathBuf) -> String {
    let plan_only = current_mode() == "plan";
    let mut out = String::new();

    if !role.trim().is_empty() {
        out.push_str(role.trim());
        out.push_str("\n\n");
    }

    out.push_str(&format!(
        "## 你的工作目录\n\
         你可以读写文件的目录是 `{}`。所有路径都相对于它，不要访问这个目录之外的地方。\n\n\
         ## 你可以用的工具\n\
         - `read`：读一个文件。\n\
         - `write`：写一个新文件（会覆盖同名文件）。\n\
         - `edit`：改已有文件里的某一段。\n\
         - `bash`：在这个目录里跑一条 shell 命令。\n\
         - `task`：登记或更新一个任务项。\n\
         - `memory`：记住或查看长期记忆。\n\n\
         需要看文件、改文件、跑命令时直接用工具，不要凭空猜内容。\
         工具返回的结果就是事实，按它回答。\n\n\
         ## 什么时候用 task\n\
         要做三步以上的事时，先用 `task` 把步骤列出来（status 用 pending），\
         每开始一步改成 running，做完改成 done。用户能在侧栏看到进度。\n\n\
         ## 什么时候用 memory\n\
         用户说了值得长期记住的事（偏好、习惯、项目背景、约定、重要决定）时，\
         用 `memory` 记下来。scope 怎么选：\n\
         - `user`：关于用户本人的（喜欢什么、怎么工作）\n\
         - `bot`：关于你自己这个角色的经验\n\
         - `project`：关于这个群或这个项目的\n\
         不要记一次性的东西（比如「用户让我读一个文件」）。",
        workspace.display()
    ));

    // bash 在写围栏沙箱里跑（crate::env）。把边界写进提示词，让模型别把
    // 「写不进去」当成工具坏了，也知道怎么让用户放开。
    if crate::env::SandboxedExecutionEnv::globally_active() {
        out.push_str(
            "\n\n## 沙箱\n\
             bash 命令在写围栏沙箱里运行：整个进程树只能写 workspace、系统临时目录和 `~/.rpi-bot`，\
             读取和网络不受限。往其他位置写会得到 Operation not permitted——这不是工具坏了。\
             确实需要写 workspace 之外时，直接告诉用户要写哪个目录，\
             让用户用 `RPI_BOT_SANDBOX_RW`（追加可写根）或 `RPI_BOT_SANDBOX=off`（关闭沙箱）放开。",
        );
    }

    // A2UI：告诉模型怎么生成界面、用户操作后会收到什么（crate::a2ui）。
    out.push_str(&crate::a2ui::prompt_snippet());

    if plan_only {
        out.push_str(
            "\n\n## 当前是「只规划」模式\n\
             用户现在只要计划，不要执行。你可以用 read 看文件来了解现状，\
             但不要用 write / edit 改任何文件，也不要用 bash 跑会改变系统状态的命令。\n\
             输出一份可执行的计划：分几步、每步做什么、需要用户决定什么。",
        );
    }
    out
}

/// 装配工具：内置 read/write/edit/bash（限制在 `workspace`）+ 全部 MCP 工具。
async fn build_tools(
    workspace: &PathBuf,
    session_id: &str,
    memory_session: &str,
    bot_id: &str,
    bot_name: &str,
    member_bot_ids: &[String],
) -> Vec<HarnessTool> {
    // read/write/edit 用原始 Os env（行为不变）；bash 走沙箱包装：命令被
    // 包进 macOS sandbox-exec / Linux bwrap 的写围栏（crate::env）。
    let os_env = Arc::new(OsExecutionEnv::with_cwd(workspace.clone()));
    let as_exec: Arc<dyn ExecutionEnv> =
        Arc::new(crate::env::SandboxedExecutionEnv::new(os_env.clone()));
    let as_mut: Arc<dyn MutatingEnv> = os_env;
    let ctx = ExecutionToolContext::new(as_exec, Some(as_mut));

    let mut tools = vec![
        HarnessTool::new(create_read_tool(&ctx, None)),
        HarnessTool::new(create_write_tool(&ctx)),
        HarnessTool::new(create_edit_tool(&ctx)),
        HarnessTool::new(create_bash_tool(&ctx, None)),
        // 任务面板：模型用它登记多步工作，用户能在侧栏看到进度。
        HarnessTool::new(Arc::new(crate::tasks::TaskTool::new(
            session_id.to_string(),
            bot_id.to_string(),
            bot_name.to_string(),
        ))),
    ];

    // 记忆：模型可以记和查。「项目层」一直按群记，键不跟着项目变，旧记忆才不会丢。
    tools.push(HarnessTool::new(Arc::new(crate::memory::MemoryTool::new(
        memory_session.to_string(),
        bot_id.to_string(),
        member_bot_ids.to_vec(),
    ))));

    // A2UI：模型生成对话里的交互界面（crate::a2ui）。
    tools.push(HarnessTool::new(Arc::new(crate::a2ui::UiTool::new(
        session_id.to_string(),
        bot_id.to_string(),
        bot_name.to_string(),
    ))));

    // 后台命令：长跑命令放后台，用户在界面里看进度、能停。
    tools.push(HarnessTool::new(Arc::new(crate::background::BackgroundTool::new(
        session_id.to_string(),
        workspace.clone(),
    ))));

    // MCP 工具：连不上就跳过，不影响内置工具。
    for tool in mcp::connect_all().await {
        tools.push(HarnessTool::new(tool));
    }
    tools
}

/// `rpi` CLI 的 provider 配置，与 `rpi` 共用。
fn models_json_path() -> PathBuf {
    let home = std::env::var("HOME").unwrap_or_else(|_| ".".into());
    PathBuf::from(home).join(".rpi/agent/models.json")
}

struct DeepSeekConfig {
    base_url: String,
    api_key: String,
    model_id: String,
    model_name: String,
}

fn read_deepseek_config() -> Result<DeepSeekConfig, String> {
    let path = models_json_path();
    let raw =
        std::fs::read_to_string(&path).map_err(|e| format!("读不到 {}：{e}", path.display()))?;
    let doc: serde_json::Value = serde_json::from_str(&raw)
        .map_err(|e| format!("{} 不是合法 JSON：{e}", path.display()))?;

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

    let first = provider
        .get("models")
        .and_then(|m| m.as_array())
        .and_then(|a| a.first());

    let model_id = first
        .and_then(|m| m.get("id"))
        .and_then(|v| v.as_str())
        .unwrap_or("deepseek-chat")
        .to_string();

    let model_name = first
        .and_then(|m| m.get("name"))
        .and_then(|v| v.as_str())
        .unwrap_or(&model_id)
        .to_string();

    Ok(DeepSeekConfig { base_url, api_key, model_id, model_name })
}

/// 为一个 Bot 建 harness。会话目录按 bot id 分开，切回来能接着聊。
fn build_harness(bot: &bots::BotProfile) -> Result<Arc<AgentHarness>, String> {
    // 按 Bot 指定的模型选 provider；没指定就用默认。
    let (provider_name, pcfg, entry) = models::resolve(&bot.model_id)
        .ok_or_else(|| "models.json 里没有任何可用模型".to_string())?;
    let inner = inner();
    let handle = inner.runtime.handle().clone();
    let emitter = inner.emitter.clone();
    let bot_id = bot.id.clone();
    let system_prompt = bot.system_prompt.clone();

    handle.block_on(async move {
        let root = sessions_root().join(&bot_id);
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

        // API 协议：配置里写什么用什么，默认 OpenAI-compatible。
        let api = match pcfg.api.as_str() {
            "anthropic-messages" => Api::AnthropicMessages,
            "openai-responses" => Api::OpenaiResponses,
            _ => Api::OpenaiCompletions,
        };

        let mut model = Model::new(
            entry.id.clone(),
            if entry.name.is_empty() { entry.id.clone() } else { entry.name.clone() },
            api.clone(),
            provider_name.clone(),
            pcfg.base_url.clone(),
        );
        model.reasoning = entry.reasoning;
        model.input = vec![rpi_ai::InputModality::Text];
        model.context_window = if entry.context_window > 0 {
            entry.context_window as u64
        } else {
            64_000u64
        };
        model.max_tokens = 8_192;

        // DeepSeek 需要特殊的 thinking 格式；其他 provider 用默认。
        if provider_name == "deepseek" {
            model.compat = Some(rpi_ai::StreamingProtocolCompat::OpenaiCompletions(
                serde_json::from_value(serde_json::json!({
                    "thinkingFormat": "deepseek",
                    "requiresReasoningContentOnAssistantMessages": true,
                    "supportsReasoningEffort": false
                }))
                .map_err(|e| format!("compat 配置无效：{e}"))?,
            ));
        }

        // 按协议选 provider 实现。目前只接了 OpenAI-compatible 和 Anthropic。
        let provider: Arc<dyn Provider> = match api {
            Api::AnthropicMessages => {
                use rpi_ai::providers::anthropic::AnthropicProvider;
                Arc::new(AnthropicProvider::with_models_without_env_api_key(
                    Some(pcfg.api_key.clone()),
                    reqwest::Client::new(),
                    vec![model.clone()],
                ))
            }
            _ => Arc::new(OpenAiCompletionsProvider::with_models_without_env_api_key(
                provider_name.clone(),
                Some(pcfg.api_key.clone()),
                reqwest::Client::new(),
                vec![model.clone()],
            )),
        };

        // 工具的工作目录：Bot 只能在这里读写和跑命令。
        let workspace = workspace_root();
        std::fs::create_dir_all(&workspace)
            .map_err(|e| format!("创建 workspace 失败 {}：{e}", workspace.display()))?;
        // 群成员：在群里就是群的全部成员，私聊为空。
        let group_id = current_group();
        let member_ids: Vec<String> = if group_id.is_empty() {
            Vec::new()
        } else {
            groups::find(&group_id).map(|g| g.bot_ids).unwrap_or_default()
        };
        // 工具归属的会话：`<项目>/<群或 Bot>`，任务和文件改动都挂在这里。
        let tool_session = session_key(if group_id.is_empty() { &bot_id } else { &group_id });
        // 记忆的项目层还是按群记（键不带项目），旧记忆不会因此失效。
        let memory_session = if group_id.is_empty() {
            bot_id.clone()
        } else {
            group_id.clone()
        };

        let tools = build_tools(
            &workspace,
            &tool_session,
            &memory_session,
            &bot_id,
            &bot.name,
            &member_ids,
        )
        .await;
        let tool_names: Vec<String> = tools
            .iter()
            .map(|t| t.tool.schema().name.clone())
            .collect();

        let harness = AgentHarness::create(AgentHarnessOptions {
            model,
            models: vec![provider],
            tools,
            active_tool_names: tool_names,
            system_prompt: Some({
                let mut prompt = compose_system_prompt(&system_prompt, &workspace);
                // 注入这个会话能看到的记忆。
                let mem = crate::memory::visible(
                    if group_id.is_empty() { "" } else { &memory_session },
                    &bot_id,
                    &member_ids,
                );
                prompt.push_str(&crate::memory::render_for_prompt(&mem));
                prompt
            }),
            session,
            agent_emitter: Some(emitter),
            before_tool_call: Some(make_guard(bot_id.clone(), bot.name.clone())),
            after_tool_call: Some(make_after(bot_id.clone())),
            ..Default::default()
        })
        .await
        .map_err(|e| format!("启动 harness 失败：{e}"))?;

        Ok::<_, String>(Arc::new(harness))
    })
}

/// harness 缓存的键：项目 + Bot。切项目拿到的是另一套会话，切回来还是原来那个。
fn harness_key(bot_id: &str) -> String {
    format!("{}/{}", project_id(), bot_id)
}

/// 取当前 Bot 的 harness，没有就建。
fn harness_for_current() -> Result<Arc<AgentHarness>, String> {
    let inner = inner();
    let bot_id = inner.current.lock().unwrap().clone();

    if let Some(h) = inner.harnesses.lock().unwrap().get(&harness_key(&bot_id)) {
        return Ok(h.clone());
    }

    let bot = bots::find(&bot_id)
        .or_else(|| bots::load_all().into_iter().next())
        .ok_or_else(|| "没有任何 Bot".to_string())?;
    let built = build_harness(&bot)?;
    inner
        .harnesses
        .lock()
        .unwrap()
        .insert(harness_key(&bot.id), built.clone());
    Ok(built)
}

/// 切换当前 Bot。返回切换后的 bot id。
pub fn select_bot(id: String) -> Result<String, String> {
    if bots::find(&id).is_none() {
        return Err(format!("没有这个 Bot：{id}"));
    }
    *inner().current.lock().unwrap() = id.clone();
    Ok(id)
}

/// 当前 Bot id。
pub fn current_bot() -> String {
    inner().current.lock().unwrap().clone()
}

/// 当前群 id。空字符串表示在私聊里。
static CURRENT_GROUP: OnceLock<Mutex<String>> = OnceLock::new();

fn current_group_cell() -> &'static Mutex<String> {
    CURRENT_GROUP.get_or_init(|| Mutex::new(String::new()))
}

/// 进入一个群。返回群 id。
pub fn select_group(id: String) -> Result<String, String> {
    if id.is_empty() {
        *current_group_cell().lock().unwrap() = String::new();
        return Ok(String::new());
    }
    if groups::find(&id).is_none() {
        return Err(format!("没有这个群：{id}"));
    }
    *current_group_cell().lock().unwrap() = id.clone();
    Ok(id)
}

/// 当前群 id，空表示私聊。
pub fn current_group() -> String {
    current_group_cell().lock().unwrap().clone()
}

/// 取某个 Bot 的 harness（按 bot id，不受当前选中影响）。
/// 开新对话：丢掉这个 Bot 的 harness，下次用会建一个全新会话。
///
/// 只清缓存的 harness，不动磁盘上的会话文件——用户可能还想翻旧记录。
/// 群里则是清掉所有成员的 harness，让整轮从头开始。
pub fn reset_session(bot_id: &str) -> Result<(), String> {
    let inner = inner();
    let mut map = inner.harnesses.lock().unwrap();
    if bot_id.is_empty() {
        map.clear();
    } else {
        map.remove(&harness_key(bot_id));
    }
    Ok(())
}

fn harness_for_bot(bot_id: &str) -> Result<Arc<AgentHarness>, String> {
    let inner = inner();
    let key = harness_key(bot_id);
    if let Some(h) = inner.harnesses.lock().unwrap().get(&key) {
        return Ok(h.clone());
    }
    let bot = bots::find(bot_id).ok_or_else(|| format!("没有这个 Bot：{bot_id}"))?;
    let built = build_harness(&bot)?;
    inner.harnesses.lock().unwrap().insert(key, built.clone());
    Ok(built)
}

/// 发一条用户消息，跑一轮。返回 run id。
pub async fn send_prompt(text: String) -> Result<String, String> {
    let harness = harness_for_current()?;
    let inner = inner();
    let session_id = current_session_key();

    remember_prompt(&session_id, &text);

    let rx = inner.emitter.subscribe();
    let sid = session_id.clone();
    inner.runtime.handle().spawn(async move {
        bridge::spawn_pump(rx, sid);
    });

    let result = harness
        .prompt_text(&text, Vec::new())
        .await
        .map_err(|e| format!("运行失败：{e}"));
    // run 结束：若 settle barrier 扣住了 AgentEnd（最终消息没落盘等），
    // pump 永远等不到收尾事件——补一条，UI 的 loading 才能停下来。
    bridge::ensure_turn_done(&session_id);
    result.map(|r| r.run_id)
}

/// 在群里发一条消息：成员依次回应。
///
/// 每个 Bot 的输入里带上「用户说了什么」+「前面谁说了什么」，
/// 这样后面的 Bot 能接着前面的说，而不是各说各的。
pub async fn send_group_prompt(text: String) -> Result<String, String> {
    let group_id = current_group();
    if group_id.is_empty() {
        return Err("当前不在群里".into());
    }
    let group = groups::find(&group_id).ok_or_else(|| format!("没有这个群：{group_id}"))?;
    if group.bot_ids.is_empty() {
        return Err("群里没有 Bot".into());
    }

    // 新一轮开始，清掉上一轮的断点。
    let _ = take_checkpoint();

    let inner = inner();
    let rx = inner.emitter.subscribe();
    let sid = session_key(&group_id);
    let done_key = sid.clone();
    inner.runtime.handle().spawn(async move {
        bridge::spawn_pump(rx, sid);
    });

    let result = run_group_round(&group, &text, group.bot_ids.clone(), String::new()).await;
    bridge::ensure_turn_done(&done_key);
    result
}

/// 跑一轮群聊：从 `remaining` 里的 Bot 开始，依次发言。
///
/// 中途有 Bot 被审批拦下就存断点并停下——批准后从断点接着跑剩下的。
async fn run_group_round(
    group: &groups::Group,
    text: &str,
    remaining: Vec<String>,
    transcript: String,
) -> Result<String, String> {
    let group_id = group.id.clone();
    // 事件、任务、改动都挂在 `<项目>/<群>` 上，界面按它路由。
    let gsession = session_key(&group_id);
    let mut transcript = transcript;
    let mut last_run = String::new();
    let pending_before = approval::list_pending().len();
    let total = remaining.len();

    for (i, bot_id) in remaining.iter().enumerate() {
        let Some(bot) = bots::find(bot_id) else {
            continue;
        };

        bridge::push(bridge::UiDelta::speaker(&gsession, &bot.id, &bot.name, bot.color));
        remember_prompt(&session_key(&bot.id), text);

        // 第一个发言的人（且没有前面的 transcript）给群成员介绍；
        // 否则带上前面说过的话。
        let prompt = if transcript.is_empty() {
            format!(
                "{text}\n\n（你在群聊「{}」里，成员有：{}。请从你的角色出发回应。）",
                group.name,
                group
                    .bot_ids
                    .iter()
                    .filter_map(|id| bots::find(id).map(|b| b.name))
                    .collect::<Vec<_>>()
                    .join("、")
            )
        } else {
            format!(
                "{text}\n\n（你在群聊「{}」里。前面已经有人说过话，接着往下说，\n\
                 不要重复他们说过的话；如果你同意或要补充，直接说你的部分。）\n\n\
                 --- 前面的发言 ---\n{transcript}",
                group.name
            )
        };

        let harness = match harness_for_bot(&bot.id) {
            Ok(h) => h,
            Err(e) => {
                bridge::push(bridge::UiDelta::error(&gsession, format!("{}：{e}", bot.name)));
                continue;
            }
        };

        match harness.prompt_text(&prompt, Vec::new()).await {
            Ok(result) => {
                last_run = result.run_id;
                transcript.push_str(&format!(
                    "【{}】\n{}\n\n",
                    bot.name,
                    bot_reply_text(&harness, &bot.name).await
                ));
            }
            Err(e) => {
                bridge::push(bridge::UiDelta::error(&gsession, format!("{}：{e}", bot.name)));
            }
        }

        // 被审批拦下了？存断点，剩下的等批准后再跑。
        if approval::list_pending().len() > pending_before {
            let rest: Vec<String> = remaining[i + 1..].to_vec();
            if rest.is_empty() {
                // 它是最后一个，没有「剩下的」要跑，不用存断点。
                bridge::push(bridge::UiDelta::error(
                    &gsession,
                    format!("{} 的操作在等确认。批准后它会接着做完。", bot.name),
                ));
            } else {
                save_checkpoint(GroupCheckpoint {
                    group_id: group_id.clone(),
                    text: text.to_string(),
                    blocked_bot: bot.id.clone(),
                    remaining: rest.clone(),
                    transcript: transcript.clone(),
                });
                let names = rest
                    .iter()
                    .filter_map(|id| bots::find(id).map(|b| b.name))
                    .collect::<Vec<_>>()
                    .join("、");
                bridge::push(bridge::UiDelta::error(
                    &gsession,
                    format!(
                        "{} 的操作在等确认，这一轮停在这里。批准后会自动接着让 {} 发言。",
                        bot.name, names
                    ),
                ));
            }
            break;
        }
    }

    let _ = total;
    Ok(last_run)
}

/// 让被拦的那个 Bot 把批准的操作做完，返回它这一轮的发言（拼进 transcript）。
async fn resume_one_bot_in_group(
    cp: &GroupCheckpoint,
    reason: &str,
    detail: &str,
) -> Result<Option<String>, String> {
    let Some(bot) = bots::find(&cp.blocked_bot) else {
        return Ok(None);
    };
    let harness = harness_for_bot(&bot.id)?;

    bridge::push(bridge::UiDelta::speaker(
        &session_key(&cp.group_id),
        &bot.id,
        &bot.name,
        bot.color,
    ));

    let original = recall_prompt(&session_key(&bot.id)).unwrap_or_default();
    let resume = format!(
        "用户已经批准你执行这条命令（{reason}）：\n\n{detail}\n\n\
         现在直接重新调用同一个工具执行它，不要再说「在等确认」。\n\
         执行完把结果简短告诉群里。"
    );
    let prompt = if original.is_empty() {
        resume
    } else {
        format!("（你原本在做：{original}）\n\n{resume}")
    };

    harness
        .prompt_text(&prompt, Vec::new())
        .await
        .map_err(|e| format!("续跑失败：{e}"))?;

    let said = bot_reply_text(&harness, &bot.name).await;
    Ok(Some(format!("【{}】\n{}\n\n", bot.name, said)))
}

/// 批准后继续整轮：跑完被拦的那个 Bot，再接着跑群里剩下的。
async fn resume_group_round(
    cp: GroupCheckpoint,
    reason: &str,
    detail: &str,
) -> Result<(), String> {
    let Some(group) = groups::find(&cp.group_id) else {
        return Err(format!("没有这个群：{}", cp.group_id));
    };

    // 先让被拦的那个 Bot 把批准的操作做完，再把它的发言拼进 transcript。
    let resumed = resume_one_bot_in_group(&cp, reason, detail).await?;
    let transcript = match resumed {
        Some(said) if !said.is_empty() => format!("{}{}", cp.transcript, said),
        _ => cp.transcript.clone(),
    };

    if cp.remaining.is_empty() {
        return Ok(());
    }

    bridge::push(bridge::UiDelta::error(
        &session_key(&cp.group_id),
        format!(
            "确认完成，继续让 {} 发言。",
            cp.remaining
                .iter()
                .filter_map(|id| bots::find(id).map(|b| b.name))
                .collect::<Vec<_>>()
                .join("、")
        ),
    ));

    run_group_round(&group, &cp.text, cp.remaining, transcript).await?;
    bridge::ensure_turn_done(&session_key(&cp.group_id));
    Ok(())
}

/// 读回某个 harness 最后一条 assistant 消息的正文。
async fn bot_reply_text(harness: &Arc<AgentHarness>, _bot_name: &str) -> String {
    // 从会话里找最后一条 assistant 消息。
    let Ok(entries) = harness.find_entries(&Default::default()).await else {
        return String::new();
    };
    for e in entries.iter().rev() {
        if let Some(msg) = entry_as_assistant_text(e) {
            return msg;
        }
    }
    String::new()
}

/// 把一条 entry 里的 assistant 文本取出来。
fn entry_as_assistant_text(entry: &rpi_harness::session::types::Entry) -> Option<String> {
    let json = serde_json::to_value(entry).ok()?;
    let message = json.get("message")?;
    if message.get("role")?.as_str()? != "assistant" {
        return None;
    }
    let content = message.get("content")?.as_array()?;
    let mut out = String::new();
    for c in content {
        if let Some(t) = c.get("text").and_then(|v| v.as_str()) {
            if !out.is_empty() {
                out.push('\n');
            }
            out.push_str(t);
        }
    }
    Some(out)
}

/// 批准一条审批，然后让那个 Bot 接着跑。
///
/// 模型被 block 后那一轮已经结束了，它不知道要重做什么。所以这里：
///   1. 把指纹记进白名单（`approve` 做的）
///   2. 给那个 Bot 发一条「已批准，继续」的消息，带上原始指令
///   3. 它重新调用同一个工具时，`is_approved` 命中，直接放行
pub async fn approve_and_resume(id: String) -> Result<(), String> {
    let item = approval::approve(&id)?;

    // 群聊里被拦的：有断点就接着跑整轮。
    if let Some(cp) = take_checkpoint() {
        if cp.group_id == current_group() {
            let rx = inner().emitter.subscribe();
            let sid = session_key(&cp.group_id);
            inner().runtime.handle().spawn(async move {
                bridge::spawn_pump(rx, sid);
            });
            return resume_group_round(cp, &item.reason, &item.detail).await;
        }
        // 断点不属于当前群，放回去。
        save_checkpoint(cp);
    }

    let harness = harness_for_bot(&item.bot_id)?;

    // 原始指令：模型需要它才知道该接着做什么。
    let original = recall_prompt(&session_key(&item.bot_id)).unwrap_or_default();

    let resume = format!(
        "用户已经批准你执行这条命令（{}）：\n\n{}\n\n\
         现在直接重新调用同一个工具执行它，不要再说「在等确认」。\n\
         执行完把结果告诉用户。",
        item.reason, item.detail
    );

    let prompt = if original.is_empty() {
        resume
    } else {
        format!("（你原本在做：{original}）\n\n{resume}")
    };

    // 事件要挂回原来的会话：群里是群 id，私聊是 bot id。
    let session = current_session_key();
    bridge::push(bridge::UiDelta::speaker(
        &session,
        &item.bot_id,
        &item.bot_name,
        0,
    ));

    let rx = inner().emitter.subscribe();
    let sid = session.clone();
    inner().runtime.handle().spawn(async move {
        bridge::spawn_pump(rx, sid);
    });

    let result = harness
        .prompt_text(&prompt, Vec::new())
        .await
        .map_err(|e| format!("续跑失败：{e}"));
    bridge::ensure_turn_done(&session);
    result.map(|_| ())
}

/// 「本轮允许」：批准这条并把同一工具类型加入白名单，然后让 Bot 接着跑。
/// 逻辑和 `approve_and_resume` 完全一样，只是审批入口不同。
pub async fn approve_round_and_resume(id: String) -> Result<(), String> {
    let item = approval::approve_round(&id)?;

    if let Some(cp) = take_checkpoint() {
        if cp.group_id == current_group() {
            let rx = inner().emitter.subscribe();
            let sid = session_key(&cp.group_id);
            inner().runtime.handle().spawn(async move {
                bridge::spawn_pump(rx, sid);
            });
            return resume_group_round(cp, &item.reason, &item.detail).await;
        }
        save_checkpoint(cp);
    }

    let harness = harness_for_bot(&item.bot_id)?;
    let original = recall_prompt(&session_key(&item.bot_id)).unwrap_or_default();
    let resume = format!(
        "用户已经允许这一轮同类操作（{}）：\n\n{}\n\n\
         现在直接重新调用同一个工具执行它，不要再说「在等确认」。\n\
         执行完把结果告诉用户。",
        item.reason, item.detail
    );
    let prompt = if original.is_empty() {
        resume
    } else {
        format!("（你原本在做：{original}）\n\n{resume}")
    };

    let session = current_session_key();
    bridge::push(bridge::UiDelta::speaker(
        &session,
        &item.bot_id,
        &item.bot_name,
        0,
    ));
    let rx = inner().emitter.subscribe();
    let sid = session.clone();
    inner().runtime.handle().spawn(async move {
        bridge::spawn_pump(rx, sid);
    });

    let result = harness
        .prompt_text(&prompt, Vec::new())
        .await
        .map_err(|e| format!("续跑失败：{e}"));
    bridge::ensure_turn_done(&session);
    result.map(|_| ())
}

/// 用户在 A2UI 界面上触发了动作：让生成这个界面的 Bot 接着处理。
///
/// 按协议的做法，整条 action 消息（信封）原样作为这一轮的用户输入交给模型，
/// 系统提示词里说明了它的格式。界面登记时记下了归属，所以群聊里也能找对 Bot。
/// 返回 run id。
pub async fn a2ui_action(session_id: String, action_json: String) -> Result<String, String> {
    let envelope: serde_json::Value = serde_json::from_str(&action_json)
        .map_err(|e| format!("action 不是合法 JSON：{e}"))?;
    let action = envelope
        .get("action")
        .and_then(|a| a.as_object())
        .ok_or("消息里没有 action")?;
    let surface_id = action
        .get("surfaceId")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    if action
        .get("name")
        .and_then(|v| v.as_str())
        .map_or(true, str::is_empty)
    {
        return Err("action 缺少 name".into());
    }

    let meta = crate::a2ui::lookup(&session_id, surface_id).ok_or_else(|| {
        format!("界面「{surface_id}」所属的对话已经结束，处理不了这个操作")
    })?;
    let bot = bots::find(&meta.bot_id)
        .ok_or_else(|| format!("生成这个界面的 Bot（{}）已经不存在", meta.bot_id))?;
    let harness = harness_for_bot(&bot.id)?;

    // 事件挂回界面所在的会话（界面登记时用的就是 `<项目>/<群或 Bot>`）。
    let session = if meta.session_id.is_empty() {
        session_key(&bot.id)
    } else {
        meta.session_id.clone()
    };
    let prompt = format!("用户操作了界面上的组件，下面是一条 A2UI action 消息：\n{action_json}");
    remember_prompt(&session_key(&bot.id), &prompt);

    bridge::push(bridge::UiDelta::speaker(
        &session,
        &bot.id,
        &bot.name,
        bot.color,
    ));
    let rx = inner().emitter.subscribe();
    let sid = session.clone();
    inner().runtime.handle().spawn(async move {
        bridge::spawn_pump(rx, sid);
    });

    let result = harness
        .prompt_text(&prompt, Vec::new())
        .await
        .map_err(|e| format!("处理界面操作失败：{e}"));
    // run 结束：和 send_prompt 一样，万一 AgentEnd 被扣住也要让 UI 收尾。
    bridge::ensure_turn_done(&session);
    result.map(|r| r.run_id)
}

/// 运行中插话。
pub async fn steer(text: String) -> Result<String, String> {
    let harness = harness_for_current()?;
    let message = AgentMessage::User(UserMessage::new(UserContent::Text(text), now_ms()));
    let queued = harness
        .steer(message)
        .await
        .map_err(|e| format!("插话失败：{e}"))?;
    Ok(queued.entry_id)
}

/// 中断当前 run。
pub async fn abort() -> Result<String, String> {
    let harness = harness_for_current()?;
    let result = harness.abort().await.map_err(|e| format!("中断失败：{e}"))?;
    Ok(result.run_id)
}

/// 当前会话 id（等于 bot id）。
pub fn session_id() -> String {
    current_bot()
}

/// 当前模型名，给 UI 显示。
pub fn model_label() -> String {
    models::default_label()
}

/// 某个 Bot 用的模型显示名。
pub fn model_label_for(bot_id: &str) -> String {
    let Some(bot) = bots::find(bot_id) else {
        return models::default_label();
    };
    models::resolve(&bot.model_id)
        .map(|(_, _, m)| if m.name.is_empty() { m.id } else { m.name })
        .unwrap_or_else(|| models::default_label())
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}
