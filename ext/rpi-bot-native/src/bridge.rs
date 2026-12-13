//! 从 rpi 的 `AgentEvent` 到 TSX 的增量桥。
//!
//! 线程模型：rpi 的 harness 跑在专用 Tokio runtime 上（见 `runtime.rs`），
//! 它产出的 `AgentEvent` 在这里被转发进一个 `mpsc` channel。TSX 侧通过
//! `Bridge.next_events()`（`async fn`，nsh 里就是 Promise）拉取。
//!
//! 为什么不直接推：nsh 的 `Callback` 内部是 `Rc<dyn CallbackHandle>`，不是
//! `Send`；`host_post` 走 `act()`，只能在引擎线程调用。两者都不能跨线程用。
//!
//! 为什么这里不再做时间窗口聚合：`rpi-ai` 内部已按 64 字节 / 40ms 聚合
//! （`providers/mod.rs` 的 `DELTA_FLUSH_BYTES` / `DELTA_FLUSH_INTERVAL`），
//! 应用层重复聚合只会增加延迟。

use nsh_core::prelude::*;
use rpi_agent::AgentEvent;
use rpi_ai::types::AssistantMessageEvent;
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use tokio::sync::mpsc;

/// 推给 UI 的一条增量。
///
/// 必须是 `#[derive(JsObject)]` 的具名 struct：nsh 的跨语言边界要求类型实现
/// `JsValue`，而 `JsObject` 派生只支持具名 struct，`PropEnum` 只支持 unit
/// 变体 enum。带字段的 enum 会报 `` `UiDelta` cannot cross to JS ``。
#[derive(Debug, Clone, JsObject)]
pub struct UiDelta {
    /// `text` | `thinking` | `toolStart` | `toolEnd` | `turnDone` | `error`
    /// | `lagged` | `approval` | `usage` | `speaker` | `tasks` | `changes`
    /// | `memory`
    pub kind: String,
    /// 产生这条增量的会话。
    pub session_id: String,
    /// 文本/思考增量；工具事件里是工具名；`error` 里是错误消息。
    pub text: String,
    /// 工具调用的 id（仅工具事件）。
    pub call_id: String,
    /// 工具是否失败（仅 `toolEnd`）。
    pub is_error: bool,
    /// 工具参数或结果的摘要，给 UI 显示。
    pub detail: String,
    /// 群聊里这一条是谁说的（bot id）。私聊时为空。
    pub speaker: String,
}

impl UiDelta {
    fn text(session_id: &str, chunk: impl Into<String>) -> Self {
        Self {
            kind: "text".into(),
            session_id: session_id.into(),
            text: chunk.into(),
            call_id: String::new(),
            is_error: false,
            detail: String::new(),
            speaker: String::new(),
        }
    }

    fn thinking(session_id: &str, chunk: impl Into<String>) -> Self {
        Self {
            kind: "thinking".into(),
            session_id: session_id.into(),
            text: chunk.into(),
            call_id: String::new(),
            is_error: false,
            detail: String::new(),
            speaker: String::new(),
        }
    }

    fn tool_start(
        session_id: &str,
        tool: impl Into<String>,
        call_id: impl Into<String>,
        detail: impl Into<String>,
    ) -> Self {
        Self {
            kind: "toolStart".into(),
            session_id: session_id.into(),
            text: tool.into(),
            call_id: call_id.into(),
            is_error: false,
            detail: detail.into(),
            speaker: String::new(),
        }
    }

    fn tool_end(
        session_id: &str,
        tool: impl Into<String>,
        call_id: impl Into<String>,
        is_error: bool,
        detail: impl Into<String>,
    ) -> Self {
        Self {
            kind: "toolEnd".into(),
            session_id: session_id.into(),
            text: tool.into(),
            call_id: call_id.into(),
            is_error,
            detail: detail.into(),
            speaker: String::new(),
        }
    }

    fn turn_done(session_id: &str) -> Self {
        Self {
            kind: "turnDone".into(),
            session_id: session_id.into(),
            text: String::new(),
            call_id: String::new(),
            is_error: false,
            detail: String::new(),
            speaker: String::new(),
        }
    }

    /// 补发的收尾信号：本轮的 pump 已结束但从未发过 `turnDone`。
    ///
    /// harness 有几条路径不广播 `AgentEnd`（如最终助手消息没落盘时被
    /// settle barrier 扣住、run 出错走 Err 分支），UI 只认 `turnDone`
    /// 关 loading——丢了就永远转圈。调用方在 run 结束后补一条。
    pub(crate) fn turn_done_recovered(session_id: &str) -> Self {
        Self {
            kind: "turnDone".into(),
            session_id: session_id.into(),
            text: "recovered".into(),
            call_id: String::new(),
            is_error: false,
            detail: String::new(),
            speaker: String::new(),
        }
    }

    pub(crate) fn error(session_id: &str, message: impl Into<String>) -> Self {
        Self {
            kind: "error".into(),
            session_id: session_id.into(),
            text: message.into(),
            call_id: String::new(),
            is_error: true,
            detail: String::new(),
            speaker: String::new(),
        }
    }

    /// 一条待审批的危险调用。`call_id` 是指纹，`text` 是工具名，
    /// `detail` 是要执行的命令/路径。
    pub(crate) fn approval(
        session_id: &str,
        id: &str,
        tool: &str,
        detail: &str,
        reason: &str,
        bot_id: &str,
        bot_name: &str,
    ) -> Self {
        Self {
            kind: "approval".into(),
            session_id: session_id.into(),
            text: tool.into(),
            call_id: id.into(),
            is_error: false,
            // 原因｜命令｜bot_id｜bot_name
            detail: format!("{reason}｜{detail}｜{bot_id}｜{bot_name}"),
            speaker: bot_id.into(),
        }
    }

    /// 一轮结束时的用量：`text` = 模型请求数，`detail` = "输入,输出,工具数"。
    pub(crate) fn usage(session_id: &str, requests: u32, input: u64, output: u64, tools: u32) -> Self {
        Self {
            kind: "usage".into(),
            session_id: session_id.into(),
            text: requests.to_string(),
            call_id: String::new(),
            is_error: false,
            detail: format!("{input},{output},{tools}"),
            speaker: String::new(),
        }
    }

    /// 群聊里轮到某个 Bot 发言。`text` = bot id，`call_id` = bot 名，
    /// `detail` = 配色索引。
    pub(crate) fn speaker(session_id: &str, bot_id: &str, bot_name: &str, color: u32) -> Self {
        Self {
            kind: "speaker".into(),
            session_id: session_id.into(),
            text: bot_id.into(),
            call_id: bot_name.into(),
            is_error: false,
            detail: color.to_string(),
            speaker: bot_id.into(),
        }
    }

    /// 标上说话人（群聊用）。
    fn with_speaker(mut self, speaker: &str) -> Self {
        if !speaker.is_empty() {
            self.speaker = speaker.to_string();
        }
        self
    }

    /// 一条 A2UI 消息（agent → 渲染端）。`call_id` 是 surfaceId，
    /// `detail` 是完整的 1.0 消息 JSON，`speaker` 是生成它的 Bot。
    pub(crate) fn a2ui(
        session_id: &str,
        surface_id: &str,
        message_json: &str,
        bot_id: &str,
    ) -> Self {
        Self {
            kind: "a2ui".into(),
            session_id: session_id.into(),
            text: String::new(),
            call_id: surface_id.into(),
            is_error: false,
            detail: message_json.into(),
            speaker: bot_id.into(),
        }
    }

    fn lagged(session_id: &str, dropped: u64) -> Self {
        Self {
            kind: "lagged".into(),
            session_id: session_id.into(),
            text: dropped.to_string(),
            call_id: String::new(),
            is_error: false,
            detail: String::new(),
            speaker: String::new(),
        }
    }
}

static TX: OnceLock<mpsc::UnboundedSender<UiDelta>> = OnceLock::new();
static RX: OnceLock<tokio::sync::Mutex<mpsc::UnboundedReceiver<UiDelta>>> = OnceLock::new();

/// 全局 channel。必须在任何发送/接收之前调用一次。
pub(crate) fn channel() -> &'static mpsc::UnboundedSender<UiDelta> {
    TX.get_or_init(|| {
        let (tx, rx) = mpsc::unbounded_channel();
        let _ = RX.set(tokio::sync::Mutex::new(rx));
        tx
    })
}

fn delta_text(ev: &AssistantMessageEvent) -> Option<&str> {
    match ev {
        AssistantMessageEvent::TextDelta { delta, .. } => Some(delta.as_str()),
        _ => None,
    }
}

fn delta_thinking(ev: &AssistantMessageEvent) -> Option<&str> {
    match ev {
        AssistantMessageEvent::ThinkingDelta { delta, .. } => Some(delta.as_str()),
        _ => None,
    }
}

/// 订阅一轮 run 的 `AgentEvent`，转发进 channel。
///
/// 在 `AgentEnd` 时发一条 `turnDone` 并结束。`Lagged` 说明 UI 消费太慢、
/// broadcast 缓冲溢出，丢掉的事件数报给 UI，不静默。
pub(crate) fn spawn_pump(
    mut rx: tokio::sync::broadcast::Receiver<AgentEvent>,
    session_id: String,
) {
    spawn_pump_for(rx, session_id, String::new())
}

/// 带说话人的 pump：群聊里每个 Bot 一个，事件都标上是谁。
pub(crate) fn spawn_pump_for(
    mut rx: tokio::sync::broadcast::Receiver<AgentEvent>,
    session_id: String,
    speaker: String,
) {
    let tx = channel().clone();
    // 新一轮 pump：重置收尾标记（群聊里每个 Bot 一个 pump，各自跟踪）。
    begin_turn(&session_id);
    // A2UI 渐进渲染：a2ui 工具的参数还在流式生成时，就把其中已经完整的
    // 界面消息先推出去（crate::a2ui::stream_delta）。私聊的 pump 没有说话人，
    // 归属算在当前选中的 Bot 上。
    let ui_bot = if speaker.is_empty() {
        crate::runtime::current_bot()
    } else {
        speaker.clone()
    };
    let ui_bot_name = crate::bots::find(&ui_bot)
        .map(|b| b.name)
        .unwrap_or_default();
    tokio::spawn(async move {
        let mut ui_bufs: HashMap<(String, usize), String> = HashMap::new();
        loop {
            let ev = match rx.recv().await {
                Ok(ev) => ev,
                Err(tokio::sync::broadcast::error::RecvError::Lagged(n)) => {
                    let _ = tx.send(UiDelta::lagged(&session_id, n).with_speaker(&speaker));
                    continue;
                }
                Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
            };

            match ev {
                AgentEvent::MessageUpdate {
                    message_id,
                    assistant_message_event,
                    ..
                } => {
                    if let Some(t) = delta_text(&assistant_message_event) {
                        let _ = tx.send(UiDelta::text(&session_id, t).with_speaker(&speaker));
                    }
                    if let Some(t) = delta_thinking(&assistant_message_event) {
                        let _ = tx.send(UiDelta::thinking(&session_id, t).with_speaker(&speaker));
                    }
                    // a2ui 工具的参数还没写完：把其中已经完整的界面消息先推出去。
                    if let AssistantMessageEvent::ToolCallDelta {
                        content_index,
                        delta,
                        partial,
                    } = &*assistant_message_event
                    {
                        if let Some((call_id, call_name)) =
                            crate::a2ui::tool_call_at(partial, *content_index)
                        {
                            crate::a2ui::stream_delta(
                                &mut ui_bufs,
                                message_id.as_deref().unwrap_or_default(),
                                *content_index,
                                delta,
                                call_id,
                                call_name,
                                &crate::a2ui::Target {
                                    session_id: &session_id,
                                    bot_id: &ui_bot,
                                    bot_name: &ui_bot_name,
                                },
                            );
                        }
                    }
                }
                AgentEvent::ToolExecutionStart {
                    tool_name,
                    tool_call_id,
                    args,
                } => {
                    // 带上参数摘要，UI 才能显示「读哪个文件」「跑什么命令」。
                    let detail = summarize_args(&tool_name, &args);
                    let _ = tx.send(UiDelta::tool_start(
                        &session_id,
                        tool_name,
                        tool_call_id,
                        detail,
                    ));
                }
                AgentEvent::ToolExecutionEnd {
                    tool_name,
                    tool_call_id,
                    result,
                    is_error,
                } => {
                    let detail = summarize_result(&result);
                    let _ = tx.send(
                        UiDelta::tool_end(&session_id, tool_name, tool_call_id, is_error, detail)
                            .with_speaker(&speaker),
                    );
                }
                AgentEvent::RetryScheduled { error, attempt, .. } => {
                    let _ = tx.send(UiDelta::error(
                        &session_id,
                        format!("重试 #{attempt}：{error}"),
                    ));
                }
                AgentEvent::TurnEnd { message, .. } => {
                    // 从 assistant message 里取这一轮的 token 用量。
                    if let rpi_agent::AgentMessage::Assistant(a) = &message {
                        let u = &a.usage;
                        let _ = tx.send(
                            UiDelta::usage(&session_id, 1, u.input as u64, u.output as u64, 0)
                                .with_speaker(&speaker),
                        );
                    }
                }
                AgentEvent::AgentEnd { .. } => {
                    mark_turn_done(&session_id);
                    let _ = tx.send(UiDelta::turn_done(&session_id).with_speaker(&speaker));
                    break;
                }
                _ => {}
            }
        }
    });
}

/// 工具参数的摘要：读/写哪个文件、跑什么命令。
fn summarize_args(tool: &str, args: &serde_json::Value) -> String {
    let pick = |key: &str| args.get(key).and_then(|v| v.as_str()).unwrap_or("");
    match tool {
        "bash" => {
            let cmd = pick("command");
            truncate(cmd, 80)
        }
        "read" | "write" | "edit" => truncate(pick("path"), 80),
        _ => {
            let s = args.to_string();
            truncate(&s, 80)
        }
    }
}

/// 工具结果的摘要：取第一行文本，太长就截断。
fn summarize_result(result: &rpi_agent::AgentToolResult) -> String {
    for c in &result.content {
        if let rpi_agent::TextContentOrImage::Text(t) = c {
            let first = t.text.lines().next().unwrap_or("");
            return truncate(first, 100);
        }
    }
    String::new()
}

fn truncate(s: &str, max: usize) -> String {
    let s = s.trim();
    if s.chars().count() <= max {
        return s.to_string();
    }
    let head: String = s.chars().take(max).collect();
    format!("{head}…")
}

/// 把整张任务列表推给 UI。`detail` 是 JSON 数组，UI 直接替换。
pub(crate) fn push_tasks(session_id: &str, list: &[crate::tasks::TaskItem]) {
    let json = serde_json::to_string(list).unwrap_or_else(|_| "[]".into());
    let _ = channel().send(UiDelta {
        kind: "tasks".into(),
        session_id: session_id.into(),
        text: String::new(),
        call_id: String::new(),
        is_error: false,
        detail: json,
        speaker: String::new(),
    });
}

/// 把后台命令列表推给 UI。`detail` 是 JSON 数组。
pub(crate) fn push_background(session_id: &str, list: &[crate::background::BackgroundJob]) {
    let json = serde_json::to_string(list).unwrap_or_else(|_| "[]".into());
    let _ = channel().send(UiDelta {
        kind: "background".into(),
        session_id: session_id.into(),
        text: String::new(),
        call_id: String::new(),
        is_error: false,
        detail: json,
        speaker: String::new(),
    });
}

/// 把整张文件改动列表推给 UI。`detail` 是 JSON 数组。
pub(crate) fn push_changes(session_id: &str, list: &[crate::changes::FileChange]) {
    let json = serde_json::to_string(list).unwrap_or_else(|_| "[]".into());
    let _ = channel().send(UiDelta {
        kind: "changes".into(),
        session_id: session_id.into(),
        text: String::new(),
        call_id: String::new(),
        is_error: false,
        detail: json,
        speaker: String::new(),
    });
}

/// 把记忆列表推给 UI。`detail` 是 JSON 数组。
pub(crate) fn push_memory(session_id: &str, list: &[crate::memory::MemoryItem]) {
    let json = serde_json::to_string(list).unwrap_or_else(|_| "[]".into());
    let _ = channel().send(UiDelta {
        kind: "memory".into(),
        session_id: session_id.into(),
        text: String::new(),
        call_id: String::new(),
        is_error: false,
        detail: json,
        speaker: String::new(),
    });
}

/// 从别处（审批拦截器）往 channel 里塞一条增量。
pub(crate) fn push(delta: UiDelta) {
    let _ = channel().send(delta);
}

/// 全局标记：本轮的 pump 是否发过 `turnDone`。
///
/// 每次 `spawn_pump_for` 启动时清零，发 `turnDone` 时置位；run 结束后
/// 调用方用它决定要不要补发收尾信号。`Mutex<Option<bool>>` 般的
/// 简单同步就够：只在本机 tokio 线程上读写。
static TURN_DONE_SENT: OnceLock<Mutex<HashMap<String, bool>>> = OnceLock::new();

fn turn_done_sent() -> &'static Mutex<HashMap<String, bool>> {
    TURN_DONE_SENT.get_or_init(|| Mutex::new(HashMap::new()))
}

/// pump 启动：重置该会话的标记。
pub(crate) fn begin_turn(session_id: &str) {
    turn_done_sent()
        .lock()
        .unwrap()
        .insert(session_id.to_string(), false);
}

/// pump 发出 `turnDone`：置位。
fn mark_turn_done(session_id: &str) {
    turn_done_sent()
        .lock()
        .unwrap()
        .insert(session_id.to_string(), true);
}

/// run 已结束：如果本轮 pump 从未发过 `turnDone`，补发一条，保证 UI
/// 的 loading 一定能收尾。幂等：已发过就不重复。
pub(crate) fn ensure_turn_done(session_id: &str) {
    let mut map = turn_done_sent().lock().unwrap();
    let sent = map.insert(session_id.to_string(), true);
    if !sent.unwrap_or(false) {
        let _ = channel().send(UiDelta::turn_done_recovered(session_id));
    }
}

/// 拉一批增量给 UI。
///
/// 先非阻塞地尽量多取（上限 `max`），取空了就 `await` 一条。这样 TSX 侧的
/// `while` 循环天然被挂起，不会空转，也不需要每帧一次跨语言调用。
///
/// 注意用 `tokio::sync::Mutex`：`std::sync::Mutex` 的 guard 不能跨 `await`。
pub async fn next_batch(max: usize) -> Vec<UiDelta> {
    channel();
    let rx = RX.get().expect("bridge channel not initialized");
    let mut guard = rx.lock().await;

    let mut out = Vec::new();
    while let Ok(delta) = guard.try_recv() {
        out.push(delta);
        if out.len() >= max {
            return out;
        }
    }

    if let Some(delta) = guard.recv().await {
        out.push(delta);
    }
    out
}
