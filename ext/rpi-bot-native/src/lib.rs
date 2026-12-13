//! The app's Rust, an nshm of its own (`nsh.json` `"dependencies"`): what
//! `App.tsx` imports from `rpi-bot-native`. Their TypeScript declarations are
//! generated from these types into `.nsh/types/rpi-bot-native.d.ts`.
//!
//! 结构：
//! - `bots`    — Bot 档案（名字、角色、系统提示词），存 `~/.rpi-bot/bots.json`
//! - `bridge`  — `AgentEvent` → `UiDelta`，channel + `async fn` 拉取
//! - `runtime` — 专用 Tokio runtime + 每个 Bot 一个长驻 `AgentHarness`
//!
//! `Bridge` 是唯一暴露给 TSX 的入口。

use nsh_base::theme;
use nsh_core::prelude::*;

pub mod a2ui;
pub mod approval;
pub mod background;
pub mod bots;
pub mod bridge;
pub mod changes;
pub mod env;
pub mod groups;
pub mod mcp;
pub mod memory;
pub mod models;
pub mod permissions;
pub mod projects;
pub mod router;
pub mod runtime;
pub mod sessions;
pub mod tasks;

use approval::PendingApproval;
use groups::Group;
use mcp::{McpConfig, McpServerInfo};
use projects::Project;
use changes::FileChange;
use memory::MemoryItem;
use models::ModelOption;
use tasks::TaskItem;
use bots::BotProfile;
use bridge::UiDelta;

/// What the nshm exports to TSX, imported from `rpi-bot-native`.
#[native_module("rpi-bot-native")]
fn native(registry: &mut Registry) {
    registry
        .register::<Badge>()
        .module::<Format>()
        .class::<Counter>()
        .module::<Bridge>()
        .module::<Bots>()
        .module::<Approvals>()
        .module::<Mcp>()
        .module::<Groups>()
        .module::<Tasks>()
        .module::<Models>()
        .module::<Changes>()
        .module::<Memories>()
        .module::<A2ui>()
        .module::<Projects>()
        .module::<Permissions>()
        .module::<Sessions>();
}

/// The agent bridge: 发消息、插话、中断、拉流式增量。
#[module]
pub struct Bridge;

#[module]
impl Bridge {
    /// 拉取一批待渲染的增量。
    ///
    /// 空时 `await` 到有数据才返回，所以 TSX 侧的 `while` 循环不会空转。
    pub async fn next_events() -> Vec<UiDelta> {
        bridge::next_batch(64).await
    }

    /// 发一条用户消息并跑一轮。返回 run id。
    pub async fn send(text: String) -> Result<String, String> {
        runtime::send_prompt(text).await
    }

    /// 运行中插话，不等当前轮结束。
    pub async fn steer(text: String) -> Result<String, String> {
        runtime::steer(text).await
    }

    /// 中断当前 run。
    pub async fn abort() -> Result<String, String> {
        runtime::abort().await
    }

    /// 当前会话 id（等于当前 Bot id）。
    pub fn session_id() -> String {
        runtime::session_id()
    }

    /// 当前的会话键：`<项目 id>/<群或 Bot id>`。界面用同一个格式给事件路由、
    /// 读写任务和文件改动。
    pub fn session_key() -> String {
        runtime::current_session_key()
    }

    /// 当前项目的 id。
    pub fn project_id() -> String {
        runtime::project_id()
    }

    /// 当前模型名，给 UI 显示。
    pub fn model_label() -> String {
        runtime::model_label()
    }

    /// 切换当前 Bot，返回切换后的 id。
    pub fn select_bot(id: String) -> Result<String, String> {
        runtime::select_bot(id)
    }

    /// 当前 Bot id。
    pub fn current_bot() -> String {
        runtime::current_bot()
    }

    /// Bot 的工作目录：读写文件和跑命令都限制在这里。
    pub fn workspace() -> String {
        runtime::workspace_root().to_string_lossy().into_owned()
    }

    /// 切换模式：`execute` 正常干活，`plan` 只规划不动手。
    pub fn set_mode(mode: String) -> Result<String, String> {
        runtime::set_mode(mode)
    }

    /// 当前模式。
    pub fn mode() -> String {
        runtime::current_mode()
    }

    /// 进入一个群。传空字符串回到私聊。
    pub fn select_group(id: String) -> Result<String, String> {
        runtime::select_group(id)
    }

    /// 当前群 id，空表示私聊。
    pub fn current_group() -> String {
        runtime::current_group()
    }

    /// 在群里发一条消息，成员依次回应。
    pub async fn send_group(text: String) -> Result<String, String> {
        runtime::send_group_prompt(text).await
    }

    /// 开新对话：丢掉这个 Bot（或全部）的 harness，下次用会建新会话。
    pub fn new_session(bot_id: String) -> Result<(), String> {
        runtime::reset_session(&bot_id)
    }

    /// 当前会话的后台命令列表。
    pub fn background_jobs() -> Vec<crate::background::BackgroundJob> {
        crate::background::list(&runtime::current_session_key())
    }

    /// 停一个后台命令。
    pub fn stop_background(job_id: String) -> Result<(), String> {
        crate::background::stop(&runtime::current_session_key(), &job_id)
    }
}

/// Bot 档案管理：列表、新建、修改、删除。
#[module]
pub struct Bots;

#[module]
impl Bots {
    /// 全部 Bot，按创建顺序。
    pub fn list() -> Vec<BotProfile> {
        bots::load_all()
    }

    /// 新建一个 Bot。`color` 是 0..=7 的预设色，传 -1 表示自动分配。
    pub fn create(
        name: String,
        subtitle: String,
        system_prompt: String,
        color: i32,
        model_id: String,
    ) -> Result<BotProfile, String> {
        let c = if (0..8).contains(&color) {
            Some(color as u32)
        } else {
            None
        };
        bots::create(name, subtitle, system_prompt, c, model_id)
    }

    /// 改一个 Bot 的档案。`color` 传 -1 表示不改。
    pub fn update(
        id: String,
        name: String,
        subtitle: String,
        system_prompt: String,
        color: i32,
        model_id: String,
    ) -> Result<BotProfile, String> {
        let c = if (0..8).contains(&color) {
            Some(color as u32)
        } else {
            None
        };
        bots::update(id, name, subtitle, system_prompt, c, model_id)
    }

    /// 删一个 Bot。至少留一个。
    pub fn remove(id: String) -> Result<(), String> {
        bots::delete(&id)
    }
}

/// 工具审批：查看待确认的危险调用，批准或拒绝。
#[module]
pub struct Approvals;

#[module]
impl Approvals {
    /// 全部待审批的调用。
    pub fn pending() -> Vec<PendingApproval> {
        approval::list_pending()
    }

    /// 只留这些 Bot 发起的待审批。群聊里用它筛出本群该看到的。
    pub fn pending_for(bot_ids: Vec<String>) -> Vec<PendingApproval> {
        approval::list_pending_for(&bot_ids)
    }

    /// 批准一条。批准后会自动让那个 Bot 接着跑。
    pub async fn approve(id: String) -> Result<(), String> {
        runtime::approve_and_resume(id).await
    }

    /// 「本轮允许」：批准这条，本轮内同类型工具不再逐条询问。
    pub async fn approve_round(id: String) -> Result<(), String> {
        runtime::approve_round_and_resume(id).await
    }

    /// 拒绝一条。
    pub fn deny(id: String) -> Result<(), String> {
        approval::deny(&id).map(|_| ())
    }

    /// 清空全部待审批与已批准记录。换 Bot 或开新对话时调用。
    pub fn reset() {
        approval::reset_approved()
    }
}

/// 群聊：一组 Bot 在同一个对话里分工。
#[module]
pub struct Groups;

#[module]
impl Groups {
    /// 全部群。
    pub fn list() -> Vec<Group> {
        groups::load_all()
    }

    /// 新建一个群。
    pub fn create(name: String, bot_ids: Vec<String>) -> Result<Group, String> {
        groups::create(name, bot_ids)
    }

    /// 改一个群。
    pub fn update(id: String, name: String, bot_ids: Vec<String>) -> Result<Group, String> {
        groups::update(id, name, bot_ids)
    }

    /// 删一个群。
    pub fn remove(id: String) -> Result<(), String> {
        groups::delete(&id)
    }
}

/// 记忆：三层（用户 / Bot / 项目）。
#[module]
pub struct Memories;

#[module]
impl Memories {
    /// 全部记忆，最新的在前。
    pub fn list() -> Vec<MemoryItem> {
        memory::list_all()
    }

    /// 某个会话能看到的记忆。
    pub fn visible(session_id: String, bot_id: String, member_bot_ids: Vec<String>) -> Vec<MemoryItem> {
        let is_group = !member_bot_ids.is_empty();
        memory::visible(if is_group { &session_id } else { "" }, &bot_id, &member_bot_ids)
    }

    /// 记一条。
    pub fn add(scope: String, owner: String, text: String) -> Result<MemoryItem, String> {
        memory::add(&scope, &owner, &text)
    }

    /// 改一条。
    pub fn update(id: String, text: String) -> Result<MemoryItem, String> {
        memory::update(&id, &text)
    }

    /// 删一条。
    pub fn remove(id: String) -> Result<(), String> {
        memory::remove(&id)
    }
}

/// 文件改动：Bot 改过什么，能撤回。
#[module]
pub struct Changes;

#[module]
impl Changes {
    /// 某个会话的全部改动，最新的在前。
    pub fn list(session_id: String) -> Vec<FileChange> {
        changes::list(&session_id)
    }

    /// 撤回一条改动。
    pub fn revert(session_id: String, change_id: String) -> Result<String, String> {
        changes::revert(&session_id, &change_id)
    }

    /// 清空某个会话的改动记录（不还原文件）。
    pub fn clear(session_id: String) {
        changes::clear(&session_id);
    }
}

/// 模型目录：可选模型列表。
#[module]
pub struct Models;

#[module]
impl Models {
    /// 全部可选模型，格式 `provider/model`。
    pub fn list() -> Vec<ModelOption> {
        models::list()
    }

    /// 默认模型的显示名。
    pub fn default_label() -> String {
        models::default_label()
    }
}

/// 任务面板：Bot 登记的工作项。
#[module]
pub struct Tasks;

#[module]
impl Tasks {
    /// 某个会话的全部任务。
    pub fn list(session_id: String) -> Vec<TaskItem> {
        tasks::list(&session_id)
    }

    /// 清空某个会话的任务。
    pub fn clear(session_id: String) {
        tasks::clear(&session_id);
    }
}

/// MCP：外部 server 的连接状态。
#[module]
pub struct Mcp;

#[module]
impl Mcp {
    /// 配置里的全部 server 及连接状态。
    pub fn servers() -> Vec<McpServerInfo> {
        mcp::server_info()
    }

    /// 配置文件路径（按优先级）。
    pub fn config_paths() -> Vec<String> {
        mcp::config_paths()
            .into_iter()
            .map(|p| p.to_string_lossy().into_owned())
            .collect()
    }

    /// 加或改一个 stdio server。`args` / `env` 是每行一个。
    pub fn upsert(name: String, command: String, args: Vec<String>, env: Vec<String>) -> Result<(), String> {
        mcp::upsert_server(&name, &command, args, env)
    }

    /// 加或改一个 http server。`headers` 每行 `Key: Value`，`disabled` 为 true 时保留配置但连接。
    pub fn upsertHttp(name: String, url: String, headers: Vec<String>, disabled: bool) -> Result<(), String> {
        mcp::upsert_http_server(&name, &url, headers, disabled)
    }

    /// 启用/停用一个 server（stdio 和 http 都适用）。
    pub fn setDisabled(name: String, disabled: bool) -> Result<(), String> {
        mcp::set_disabled(&name, disabled)
    }

    /// 删一个 server。
    pub fn remove(name: String) -> Result<(), String> {
        mcp::remove_server(&name)
    }

    /// 某个 server 的工具名列表（已连接时才有）。
    pub fn tools(name: String) -> Vec<String> {
        mcp::tools_of(&name)
    }

    /// 某个 server 的配置详情，给编辑弹层回填。找不到返回 null。
    pub fn config(name: String) -> Option<McpConfig> {
        mcp::config_of(&name)
    }
}

/// 项目：一个目录，Bot 在里面干活。选了哪个项目，工作目录、沙箱和会话都跟着它。
#[module]
pub struct Projects;

/// 权限规则：allow / deny，决定哪些调用放行、哪些拦下问用户、哪些直接拒。
#[module]
pub struct Permissions;

#[module]
impl Permissions {
    /// 全部规则。
    pub fn list() -> crate::permissions::Rules {
        crate::permissions::list()
    }

    /// 加一条规则。`effect` 是 `allow` 或 `deny`。
    pub fn grant(rule: String, effect: String) -> Result<(), String> {
        crate::permissions::grant(&rule, &effect)
    }

    /// 撤一条规则。
    pub fn revoke(rule: String) {
        crate::permissions::revoke(&rule)
    }
}

/// 会话持久化：SQLite 存 UI 消息，重启后能翻旧对话。
#[module]
pub struct Sessions;

#[module]
impl Sessions {
    /// 某个会话键的全部消息。
    pub fn messages(owner: String) -> Vec<crate::sessions::StoredMessage> {
        crate::sessions::messages(&owner)
    }

    /// 覆盖写某个会话键的全部消息。
    pub fn save(owner: String, messages: Vec<crate::sessions::StoredMessage>) -> Result<(), String> {
        crate::sessions::replace_all(&owner, &messages)
    }

    /// 全部会话概要，按最近更新排。
    pub fn list() -> Vec<crate::sessions::SessionSummary> {
        crate::sessions::list()
    }

    /// 删掉某个会话键的全部消息。
    pub fn clear(owner: String) -> Result<(), String> {
        crate::sessions::clear(&owner)
    }
}

#[module]
impl Projects {
    /// 全部项目，最近打开的在前。
    pub fn list() -> Vec<Project> {
        projects::list()
    }

    /// 当前项目。
    pub fn current() -> Option<Project> {
        projects::current()
    }

    /// 加一个项目（目录）。同一个目录不会重复加。
    pub fn add(name: String, path: String) -> Result<Project, String> {
        projects::add(name, path, false)
    }

    /// 加一个项目并切过去。
    pub fn open_path(name: String, path: String) -> Result<Project, String> {
        let project = projects::add(name, path, true)?;
        runtime::on_project_switched();
        Ok(project)
    }

    /// 切到一个项目。返回切换后的项目。
    pub fn open(id: String) -> Result<Project, String> {
        let project = projects::open(id)?;
        runtime::on_project_switched();
        Ok(project)
    }

    /// 改项目名。
    pub fn rename(id: String, name: String) -> Result<Project, String> {
        projects::rename(id, name)
    }

    /// 移除一个项目。当前项目和最后一个项目不能移除。
    pub fn remove(id: String) -> Result<(), String> {
        projects::remove(id)
    }
}

/// A2UI：对话里的原生交互界面。模型通过 `a2ui` 工具生成，这里是不经过模型的入口。
#[module]
pub struct A2ui;

#[module]
impl A2ui {
    /// 渲染端支持的协议版本、组件和函数（协议里的 a2uiRendererCapabilities），一段 JSON。
    pub fn capabilities() -> String {
        a2ui::capabilities_json()
    }

    /// 直接给某个会话发一批 A2UI 1.0 消息（JSON 数组），不经过模型。
    /// 返回处理报告；有消息没生效时报告里会写明是哪条、为什么。
    pub fn emit(session_id: String, messages_json: String) -> Result<String, String> {
        a2ui::emit(session_id, messages_json)
    }

    /// 用户在界面上做了操作：把这条 action 消息（完整信封的 JSON）交给
    /// 生成这个界面的 Bot，它会接着跑一轮。返回 run id。
    pub async fn action(session_id: String, action_json: String) -> Result<String, String> {
        runtime::a2ui_action(session_id, action_json).await
    }

    /// 开新对话：这个会话里生成过的界面都不再接受操作。
    pub fn forget(session_id: String) {
        a2ui::forget_session(&session_id);
    }
}

// ---------------------------------------------------------------------------
// 以下为脚手架自带示例，保留以免破坏旧测试
// ---------------------------------------------------------------------------

// A component: `<Badge label="…" onPress={…} />`. The function's doc comment
// is the component's in TS, the fields' its props'.
/// The props of [`Badge`].
#[derive(Debug, Clone, PartialEq, Props)]
pub struct BadgeProps {
    /// The text.
    pub label: Prop<SharedString>,
}

/// The events of a [`Badge`].
#[derive(Debug, Clone, PartialEq, Event)]
pub enum BadgeEvent {
    /// The badge was pressed.
    Press,
}

/// A pill with a label; pressing it reports `onPress`.
#[component]
pub fn Badge(props: BadgeProps, cx: Scope<BadgeEvent>) -> impl IntoElement {
    view()
        .px_4()
        .py_2()
        .rounded_full()
        .bg(move || theme().primary)
        .active(|s| s.bg(move || theme().primary.opacity(0.9)))
        .on_press(move || cx.emit(BadgeEvent::Press))
        .child(text(props.label).text_color(move || theme().primary_foreground))
}

/// Text helpers.
#[module]
pub struct Format;

// A module: `Format.times(3)`. The struct's doc comment is the module's in
// TS (`#[module]` on it and on this block).
#[module]
impl Format {
    /// "once", "twice", "3 times".
    pub fn times(count: u32) -> String {
        match count {
            1 => "once".to_owned(),
            2 => "twice".to_owned(),
            n => format!("{n} times"),
        }
    }
}

/// A count kept in Rust.
#[class]
pub struct Counter {
    count: u32,
}

// A class: `new Counter()`, `counter.increment()`, `counter.count`.
#[class]
impl Counter {
    /// A counter at 0.
    pub fn new() -> Self {
        Counter { count: 0 }
    }

    /// Adds one; the new count.
    pub fn increment(&mut self) -> u32 {
        self.count += 1;
        self.count
    }

    /// The count.
    #[getter]
    pub fn count(&self) -> u32 {
        self.count
    }
}
