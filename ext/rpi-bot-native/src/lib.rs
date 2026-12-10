//! The app's Rust, an nshm of its own (`nsh.json` `"dependencies"`): what
//! `App.tsx` imports from `rpi-bot-native`. Their TypeScript declarations are
//! generated from these types into `.nsh/types/rpi-bot-native.d.ts`.
//!
//! Phase 1 结构：
//! - `bridge`  — `AgentEvent` → `UiDelta`，channel + `async fn` 拉取
//! - `runtime` — 专用 Tokio runtime + 长驻 `AgentHarness`
//!
//! `Bridge` 是唯一暴露给 TSX 的入口。`Badge` / `Format` / `Counter` 是脚手架
//! 自带的示例，暂时保留以便 `App.test.tsx` 继续通过。

use nsh_base::theme;
use nsh_core::prelude::*;

pub mod bridge;
pub mod runtime;

use bridge::UiDelta;

/// What the nshm exports to TSX, imported from `rpi-bot-native`.
#[native_module("rpi-bot-native")]
fn native(registry: &mut Registry) {
    registry
        .register::<Badge>()
        .module::<Format>()
        .class::<Counter>()
        .module::<Bridge>();
}

/// The agent bridge: 发消息、插话、中断、拉流式增量。
#[module]
pub struct Bridge;

#[module]
impl Bridge {
    /// 拉取一批待渲染的增量。
    ///
    /// 空时 `await` 到有数据才返回，所以 TSX 侧的 `while` 循环不会空转。
    /// 单批上限 64 条，避免一次跨语言传太多。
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

    /// 当前会话 id。
    pub fn session_id() -> String {
        runtime::session_id()
    }

    /// 当前模型名，给 UI 显示。
    pub fn model_label() -> String {
        runtime::model_label()
    }
}

// ---------------------------------------------------------------------------
// 以下为脚手架自带示例，保留以免破坏 App.test.tsx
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
