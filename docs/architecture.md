# rpi-bot — 基于 `rpi` + `nsh` 的全平台开发设计

> 状态：设计基线 v1.0
> 日期：2026-12-10
> 仓库：`rpi-bot`（`nsh` Mixed 脚手架，`nsh 0.9.0`）
> 本文所有代码均在本机实际编译/运行验证，未验证项明确标注

---

## 0. 结论先行

四条判断，按重要性排序：

1. **`rpi` 可以直接当库用，不需要 `spawn` 子进程。** `rpi-ai` / `rpi-agent` / `rpi-harness` / `rpi-tools` / `rpi-durable` 全部在 crates.io（`1.0.1`），已在 `nshm` crate 内实测编译并跑通完整对话轮次。

2. **跨线程推 UI 不成立，必须改成 channel + `async fn` 拉取。** `nsh` 的 `Callback` 内部是 `Rc<dyn CallbackHandle>`，**不是 `Send`**；`host_post` 走 `act()`，只能在引擎线程调用。本文第 5 节给出可编译实现。

3. **`rpi-ai` 内部已经做了 delta batching（64 字节 / 40ms）。** 应用层不需要再写 32ms 聚合窗口，那是重复劳动。UI 层只需要按批消费。

4. **`rpi-durable` 的 SQLite 只有一张 `durable_journal` 表。** 所谓"三层记忆表""file_snapshots 表"在库里不存在，需要自己建表，不能假设库已提供。

---

## 1. 事实基线

### 1.1 版本（本机核实）

| 组件 | 版本 | 核实方式 |
| --- | --- | --- |
| `nsh` CLI | `0.9.0 (24aaed6)` | `nsh --version` |
| `nsh-core` / `nsh-base` | `0.9.0` | 工程 `Cargo.toml` |
| `nsh-extra` | `0.9.0` | `cargo info nsh-extra` |
| `rpi` CLI | `1.0.1` | `rpi --version` |
| `rpi-ai` / `rpi-agent` / `rpi-harness` / `rpi-tools` / `rpi-durable` | `1.0.1` | crates.io + 本地 registry 源码 |
| `objc2-event-kit` | `0.3.2` | `cargo search` |
| `cargo` | `1.102.0`（huacnlee fork） | `cargo --version` |

### 1.2 已实测通过

| 验证项 | 结果 |
| --- | --- |
| `nsh check`（现有脚手架） | ✓ 通过，43.6s |
| `rpi-*` + `tokio` 独立 bin | ✓ 36s 编译 |
| `rpi-*` + `nsh-core 0.9.0` 同 crate | ✓ 44s 编译 |
| 端到端：建会话 → faux → 跑一轮 | ✓ 9 事件，`Completed`，输出 "hello from faux" |
| 端到端：工具调用链路 | ✓ 20 事件，含 `tool_execution_start/end` |
| `steer` / `queued_messages` / `abort` | ✓ 全部可用 |
| 桥接层 `JsObject` 边界 | ✓ 编译通过 |
| iOS 提醒工具骨架 | ✓ 编译通过 |
| **Phase 1：`nsh test` 端到端** | ✓ **1 passed / 172ms**，流式增量真实上屏 |
| **Phase 1：`nsh check`（含 rpi 依赖）** | ✓ 通过，零警告 |
| **Phase 1：`nsh run` 桌面窗口** | ✓ 构建通过（1m 9s），无 class 警告 |
| **macOS `.app` 打包 + 运行** | ✓ 已打包并启动，界面正常 |
| **iOS `.ipa` 打包 + 真机安装** | ✓ iPhone SE 安装并运行（PID 10686） |
| **DeepSeek 真实对话** | ✓ `nsh test` 2 passed / 1.4s，屏幕输出 "你好" |
| **Agent chat UI** | ✓ 流式 Markdown、思考块、工具卡、插话/停止 |

**未实测**：iOS / Android 交叉编译。本机 `rustup target list --installed` 只有 `aarch64-apple-darwin` 和 `x86_64-unknown-linux-musl`。

### 1.3 真实 API（与常见误解的差异）

这一节是本文档的核心价值。网上关于 `rpi` 的描述有几处与 `1.0.1` 实际代码不符。

#### `AgentTool` 的真实签名

```rust
#[async_trait]
pub trait AgentTool: Send + Sync {
    fn schema(&self) -> &Tool;
    fn label(&self) -> &str;
    fn execution_mode(&self) -> ToolExecutionMode { ToolExecutionMode::Parallel }
    fn prepare_arguments(&self, args: Value) -> Result<Value, AgentError> { Ok(args) }

    async fn execute(
        &self,
        tool_call_id: &str,
        params: serde_json::Value,
        signal: CancellationToken,
        on_update: Arc<dyn Fn(ToolResultPartial) + Send + Sync>,
    ) -> Result<AgentToolResult, AgentError>;
}
```

**没有 `ExecutionEnv` 参数。** 工具自己持有它需要的环境（`Arc<dyn ExecutionEnv>` 作为字段），构造期注入，不是调用期替换。`ToolResultPartial` 是 `AgentToolResult` 的 type alias。

#### `AgentEvent` 的真实变体（11 个）

```
AgentStart
AgentEnd { messages }
RetryScheduled { attempt, max_retries, delay_ms, error }
TurnStart
TurnEnd { message, tool_results, pending_messages }
MessageStart { message, message_id }
MessageUpdate { message_id, message: Arc<AssistantMessage>, assistant_message_event }
MessageEnd { message, message_id }
ToolExecutionStart { tool_call_id, tool_name, args }
ToolExecutionUpdate { tool_call_id, tool_name, args, partial_result }
ToolExecutionEnd { tool_call_id, tool_name, result, is_error }
```

**没有 `TextDelta`，没有 `ToolCallStart`。** 文本增量在 `MessageUpdate` 里的 `AssistantMessageEvent::TextDelta`。

#### `AssistantMessageEvent` 的真实变体（12 个）

```
Start { partial }
TextStart { content_index, partial }
TextDelta { content_index, delta, partial }        ← 文本增量
TextEnd { content_index, content, partial }
ThinkingStart { content_index, partial }
ThinkingDelta { content_index, delta, partial }    ← 思考增量
ThinkingEnd { content_index, content, partial }
ToolCallStart { content_index, partial }
ToolCallDelta { content_index, delta, partial }
ToolCallEnd { content_index, tool_call, partial }
Done { reason, message }
Error { reason, error }
```

#### `HarnessEvent` 只有 3 个变体

`CompactionProgress`、`RunStart`、`RunEnd`。**流式 token 不走 `HarnessEvent`**，走 `AgentEvent`，通过 `AgentHarnessOptions::agent_emitter` 注入。

#### `AgentLane` 的关键方法

```rust
async fn prompt_text(&self, text: &str, images: Vec<ImageContent>) -> HarnessResult<RunResult>;
async fn steer(&self, message: AgentMessage) -> HarnessResult<QueueResult>;
async fn follow_up(&self, message: AgentMessage) -> HarnessResult<QueueResult>;
async fn next_run(&self, message: AgentMessage) -> HarnessResult<QueueResult>;
async fn abort(&self) -> HarnessResult<AbortResult>;
async fn queued_messages(&self) -> HarnessResult<QueuedMessages>;
async fn clear_queue(&self) -> HarnessResult<QueuedMessages>;
async fn compact(&self, custom_instructions: Option<&str>) -> HarnessResult<CompactionResult>;
async fn navigate_tree(&self, target_id: Option<&str>, summarize: bool,
                       custom_instructions: Option<&str>, label: Option<&str>)
    -> HarnessResult<NavigationResult>;
async fn wait_for_idle(&self) -> HarnessResult<()>;
async fn drain_session(&self);
```

**`steer` 是独立方法，直接收 `AgentMessage`**，不是 `send_message` + `SendMessageOptions`。这是移动端"运行中插话"的正确入口。

#### `AgentHarnessOptions` 关键字段

```rust
pub struct AgentHarnessOptions {
    pub model: Model,
    pub thinking_level: ThinkingLevel,
    pub active_tool_names: Vec<String>,
    pub tools: Vec<HarnessTool>,          // HarnessTool = { tool: Arc<dyn AgentTool>, replay: ToolReplay }
    pub system_prompt: Option<String>,
    pub resources: AgentHarnessResources,
    pub stream_options: AgentHarnessStreamOptions,
    pub retry: RetryPolicy,
    pub compaction: CompactionSettings,
    pub steering_mode: QueueMode,
    pub follow_up_mode: QueueMode,
    pub tool_execution: HarnessToolExecution,
    pub drive: DrivingMode,
    pub session: Session,                 // 必需
    pub allow_existing_session: bool,
    pub require_native_durable: bool,
    pub models: Vec<Arc<dyn Provider>>,   // provider 注册表
    pub to_provider_messages: Option<ConvertToLlm>,
    pub entry_projectors: BTreeMap<String, CustomEntryContextMessageProjector>,
    pub agent_emitter: Option<Arc<dyn rpi_agent::AgentEmitter>>,  // 流式事件入口
    pub before_tool_call: Option<BeforeToolCall>,   // 审批拦截点
    pub after_tool_call: Option<AfterToolCall>,
    pub transform_context: Option<TransformContext>,
    pub entry_transforms: Vec<ContextEntryTransform>,
    pub provider_hooks: Option<Arc<dyn ProviderHooks>>,
}
```

`Default` 存在，用 `faux` model + 内存 session。

#### `rpi-ai` 内置的 delta batching

`rpi-ai/src/providers/mod.rs`：

```rust
pub(crate) const DELTA_FLUSH_BYTES: usize = 64;
pub(crate) const DELTA_FLUSH_INTERVAL: Duration = Duration::from_millis(40);
```

注释说明得很清楚：每个 `AssistantMessageEvent` 都携带完整 `partial: Arc<AssistantMessage>` 快照，逐字节发事件会让长流变成 O(n²)（实测 8000 个单字节 delta 耗时约 105ms，且超线性）。所以库内部已经按 64 字节或 40ms 聚合。

**应用层不需要再聚合。** 直接消费即可。

#### `rpi-durable` 的 SQLite schema

只有一张表：

```sql
CREATE TABLE durable_journal (
    sequence INTEGER PRIMARY KEY,
    timestamp INTEGER NOT NULL,
    kind TEXT NOT NULL,
    payload TEXT NOT NULL
);
```

没有记忆表、没有快照表。需要自己建。

---

## 2. 当前脚手架的真实结构

```text
rpi-bot/
├── nsh.json                    # 只声明了 dependencies
├── App.tsx                     # 27 行，Badge/Counter 示例
├── App.test.tsx                # 11 行，nsh test
├── tsconfig.json
├── ext/
│   └── rpi-bot-native/         # nshm crate
│       ├── Cargo.toml          # nsh-core 0.9.0 + nsh-base 0.9.0
│       └── src/lib.rs          # Badge / Format / Counter
├── .nsh/types/                 # 生成的类型声明
└── docs/architecture.md        # 本文
```

`nsh.json` 当前内容：

```json
{
  "name": "rpi-bot",
  "id": "com.example.rpibot",
  "version": "1.0.0",
  "build": 1,
  "dependencies": {
    "rpi-bot-native": { "path": "ext/rpi-bot-native" }
  }
}
```

**没有 `capabilities`。** 按 `nsh-core/src/access.rs` 的语义，没有 `capabilities` 的独立 app 保留宽松默认（HTTP、webview、剪贴板、picker、share、speech、openUrl、application、homeDir 可用），但**文件系统、进程、raw socket、host 函数始终需要显式声明**。

---

## 3. 目标结构

在现有脚手架上扩展，不推翻：

```text
rpi-bot/
├── nsh.json                    # 加 capabilities / ios.infoPlist / android.permissions
├── App.tsx                     # 改成路由入口
├── src/                        # TSX
│   ├── stores/chat.ts          # Signals：会话列表、流式缓冲
│   ├── screens/
│   │   ├── ChatScreen.tsx      # 消息流 + 输入 + 审批 Sheet
│   │   └── SettingsScreen.tsx  # Provider / 模型 / 权限
│   └── components/
│       ├── MessageBubble.tsx
│       └── ToolActivityCard.tsx
├── ext/
│   ├── rpi-bot-native/         # 保留，作为 nshm 边界
│   │   ├── Cargo.toml          # 加 rpi-* 依赖
│   │   └── src/
│   │       ├── lib.rs          # #[native_module] 注册
│   │       ├── runtime.rs      # 独立 Tokio runtime + harness 生命周期
│   │       ├── bridge.rs       # channel + async fn 拉取
│   │       ├── env.rs          # 平台 ExecutionEnv
│   │       └── tools/          # 静态注册的平台工具
│   └── rpi-bot-tools-ios/      # iOS 专属（target 条件编译）
└── docs/
```

**关键决策：`ext/rpi-bot-native` 是唯一与 TSX 的边界。** 所有业务 crate 被它依赖，TSX 只认它导出的 API。`nsh` 的代码生成（`.nsh/types/rpi-bot-native.d.ts`）就是唯一类型契约。

---

## 4. 端到端启动路径（已验证）

这是整个方案最该先跑通的部分。以下代码实际运行输出：9 个事件、`outcome=Completed`、`"hello from faux"`。

```rust
use std::sync::Arc;
use rpi_ai::{Provider, providers::faux::{FauxProvider, FauxScript}};
use rpi_harness::{
    agent_harness::{AgentHarness, AgentLane},
    session::{
        jsonl::{JsonlSessionCreateOptions, JsonlSessionRepo, JsonlSessionRepoOptions},
        DefaultIdGenerator, Session, SystemClock,
    },
    types::AgentHarnessOptions,
};
use rpi_tools::{FileSystem, OsExecutionEnv};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let dir = tempfile::tempdir()?;
    let fs: Arc<dyn FileSystem> = Arc::new(OsExecutionEnv::with_cwd(dir.path().into()));
    let clock = Arc::new(SystemClock);
    let ids = Arc::new(DefaultIdGenerator::new());

    // 1) 建会话：JsonlSessionRepo::create_typed 是新建会话的正确入口
    let repo = JsonlSessionRepo::new(
        JsonlSessionRepoOptions {
            fs: fs.clone(),
            sessions_root: dir.path().to_string_lossy().into_owned(),
            clock: clock.clone(),
            ids: ids.clone(),
        },
        dir.path().to_string_lossy().into_owned(),
    );
    let storage = Arc::new(repo.create_typed(&JsonlSessionCreateOptions {
        id: None,
        parent_session_id: None,
        cwd: dir.path().to_string_lossy().into_owned(),
        metadata: None,
    }).await?);
    let session = Session::new(storage.clone(), None);

    // 2) provider
    let script = FauxScript::new().with_text("hello from faux");
    let provider = FauxProvider::new(script);
    let model = provider.models()[0].clone();

    // 3) 事件订阅
    let (emitter, mut rx) = rpi_agent::events::BroadcastEmitter::new(256);

    let harness = AgentHarness::create(AgentHarnessOptions {
        model,
        models: vec![provider],
        tools: Vec::new(),
        session,
        agent_emitter: Some(Arc::new(emitter)),
        ..Default::default()
    }).await?;

    // 4) 跑一轮
    let pump = tokio::spawn(async move {
        let mut n = 0;
        while let Ok(ev) = rx.recv().await {
            n += 1;
            println!("event[{n}]: {}", ev.type_tag());
            if ev.is_terminal() { break; }
        }
        n
    });

    let result = harness.prompt_text("hi", Vec::new()).await?;
    println!("run_id={}", result.run_id);
    println!("total events={}", pump.await?);
    Ok(())
}
```

**实际输出**：

```
event[1]: agent_start
event[2]: turn_start
event[3]: message_start
event[4]: message_update
event[5]: message_update
event[6]: message_update
event[7]: message_end
event[8]: turn_end
event[9]: agent_end
run_id=01a25dc1-6c7e-73ee-97bf-e4a7c5e7a0be
total events=9
```

### 4.1 三个容易踩的坑

1. **`prepare_restore` 要求文件已存在。** 新建会话必须用 `JsonlSessionRepo::create_typed`，不是 `prepare_restore`。用错会报 `NotFound: stat session history`。
2. **`provider.models()` 需要 `use rpi_ai::Provider;`。** 否则报 `no method named models`，编译器提示是 "private field" 会误导。
3. **`AgentHarness::create` 要求 `session` 非空。** `Default::default()` 给的是内存 session，可以跑但重启即丢。生产必须传 `create_typed` 出来的持久化 session。

---

## 5. 桥接层：核心难点与正解

### 5.1 为什么不能「后台线程推 UI」

三个硬约束叠在一起：

1. `Callback` 内部是 `Rc`，**不是 `Send`**，不能跨线程持有。
2. `host_post` 走 `act()`，只能在引擎线程调用。
3. `AgentEvent` 从 Tokio 多线程 runtime 产出。

所以「后台线程 → 直接调用 nsh API」这条路是死的。

### 5.2 正解：channel + `async fn` 拉取

```
[专用 std::thread]
  └─ tokio runtime
       ├─ AgentHarness（长驻）
       ├─ BroadcastEmitter → 订阅 AgentEvent
       └─ 转发任务 → mpsc::UnboundedSender<UiDelta>
                          │
                          ▼ (跨线程，mpsc 是 Send)
[引擎线程 / nsh core 的 tokio runtime]
  └─ async fn next_events() → 从 mpsc 拉一批 → Vec<UiDelta> → TSX Promise
```

TSX 侧：

```tsx
const [streaming, setStreaming] = createSignal("");
let running = true;

async function pump() {
  while (running) {
    const batch = await Bridge.nextEvents();   // async fn → Promise
    for (const d of batch) {
      if (d.kind === "text") setStreaming((s) => s + d.text);
    }
  }
}
```

### 5.3 可编译的 Rust 实现

以下代码在 `nsh-core 0.9.0` + `rpi 1.0.1` 下实际 `cargo check` 通过。

```rust
// ext/rpi-bot-native/src/bridge.rs
use nsh_core::prelude::*;
use rpi_agent::AgentEvent;
use rpi_ai::types::AssistantMessageEvent;
use std::sync::OnceLock;
use tokio::sync::mpsc;

/// 推给 UI 的增量。必须是 JsObject（nsh 跨语言边界要求）。
#[derive(Debug, Clone, JsObject)]
pub struct UiDelta {
    /// "text" | "thinking" | "toolStart" | "toolEnd" | "turnDone" | "lagged"
    pub kind: String,
    pub session_id: String,
    /// 文本/思考增量，或工具名。
    pub text: String,
    pub call_id: String,
    pub is_error: bool,
}

impl UiDelta {
    fn text(session_id: &str, chunk: String) -> Self {
        Self { kind: "text".into(), session_id: session_id.into(), text: chunk,
               call_id: String::new(), is_error: false }
    }
    fn thinking(session_id: &str, chunk: String) -> Self {
        Self { kind: "thinking".into(), session_id: session_id.into(), text: chunk,
               call_id: String::new(), is_error: false }
    }
    fn tool_start(session_id: &str, tool: String, call_id: String) -> Self {
        Self { kind: "toolStart".into(), session_id: session_id.into(), text: tool,
               call_id, is_error: false }
    }
    fn tool_end(session_id: &str, tool: String, call_id: String, is_error: bool) -> Self {
        Self { kind: "toolEnd".into(), session_id: session_id.into(), text: tool,
               call_id, is_error }
    }
    fn turn_done(session_id: &str) -> Self {
        Self { kind: "turnDone".into(), session_id: session_id.into(), text: String::new(),
               call_id: String::new(), is_error: false }
    }
    fn lagged(session_id: &str, dropped: u64) -> Self {
        Self { kind: "lagged".into(), session_id: session_id.into(), text: dropped.to_string(),
               call_id: String::new(), is_error: false }
    }
}

static TX: OnceLock<mpsc::UnboundedSender<UiDelta>> = OnceLock::new();
static RX: OnceLock<tokio::sync::Mutex<mpsc::UnboundedReceiver<UiDelta>>> = OnceLock::new();

fn channel() -> &'static mpsc::UnboundedSender<UiDelta> {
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

/// 订阅 AgentEvent，转发到 channel。
/// 注意：rpi-ai 内部已按 64 字节 / 40ms 聚合，这里不再重复聚合。
pub fn spawn_pump(mut rx: tokio::sync::broadcast::Receiver<AgentEvent>, session_id: String) {
    let tx = channel().clone();
    tokio::spawn(async move {
        loop {
            let ev = match rx.recv().await {
                Ok(ev) => ev,
                Err(tokio::sync::broadcast::error::RecvError::Lagged(n)) => {
                    let _ = tx.send(UiDelta::lagged(&session_id, n));
                    continue;
                }
                Err(_) => break,
            };

            match ev {
                AgentEvent::MessageUpdate { assistant_message_event, .. } => {
                    if let Some(t) = delta_text(&assistant_message_event) {
                        let _ = tx.send(UiDelta::text(&session_id, t.to_string()));
                    }
                    if let Some(t) = delta_thinking(&assistant_message_event) {
                        let _ = tx.send(UiDelta::thinking(&session_id, t.to_string()));
                    }
                }
                AgentEvent::ToolExecutionStart { tool_name, tool_call_id, .. } => {
                    let _ = tx.send(UiDelta::tool_start(&session_id, tool_name, tool_call_id));
                }
                AgentEvent::ToolExecutionEnd { tool_name, tool_call_id, is_error, .. } => {
                    let _ = tx.send(UiDelta::tool_end(&session_id, tool_name, tool_call_id, is_error));
                }
                AgentEvent::AgentEnd { .. } => {
                    let _ = tx.send(UiDelta::turn_done(&session_id));
                    break;
                }
                _ => {}
            }
        }
    });
}

/// 拉一批。空时 await 一条，不忙等、不阻塞 runtime。
pub async fn next_batch(max: usize) -> Vec<UiDelta> {
    channel();
    let rx = RX.get().unwrap();
    let mut g = rx.lock().await;
    let mut out = Vec::new();
    while let Ok(d) = g.try_recv() {
        out.push(d);
        if out.len() >= max {
            return out;
        }
    }
    if let Some(d) = g.recv().await {
        out.push(d);
    }
    out
}
```

### 5.4 五个实现要点（全是踩过的坑）

- **`UiDelta` 必须是 `#[derive(JsObject)]` 的 struct，不能是带字段的 enum。** nsh 跨语言边界要求 `JsValue`；`JsObject` 派生只支持具名 struct，`PropEnum` 只支持 unit 变体 enum。写成 enum 会报 `` `UiDelta` cannot cross to JS ``。
- **`rx.recv()` 的返回值必须先绑定再 `match`。** 直接 `match rx.recv() { Ok(ev) => ... }` 后再用 `ev` 是所有权错误。
- **`Mutex` 必须用 `tokio::sync::Mutex`。** `std::sync::Mutex` 的 guard 不能跨 `await`。
- **不要用 `blocking_recv()`。** 它在 async fn 里会阻塞整个 runtime worker。
- **crate 必须 `use nsh_core::prelude::*;`**，否则 `JsObject` 派生找不到 trait。

### 5.5 `async fn` 导出

```rust
// ext/rpi-bot-native/src/lib.rs
use nsh_core::prelude::*;

pub mod bridge;
use bridge::{next_batch, UiDelta};

#[native_module("rpi-bot-native")]
fn native(registry: &mut Registry) {
    registry.module::<Bridge>();
}

#[module]
pub struct Bridge;

#[module]
impl Bridge {
    /// 拉取一批待渲染的增量。空时 await 到有数据。
    pub async fn next_events() -> Vec<UiDelta> {
        next_batch(64).await
    }

    /// 发送用户消息并启动一轮。
    pub async fn send(text: String) -> Result<(), String> {
        crate::runtime::send_prompt(text).await.map_err(|e| e.to_string())
    }

    /// 运行中插话。
    pub async fn steer(text: String) -> Result<(), String> {
        crate::runtime::steer(text).await.map_err(|e| e.to_string())
    }

    /// 中断当前 run。
    pub async fn abort() -> Result<(), String> {
        crate::runtime::abort().await.map_err(|e| e.to_string())
    }
}
```

`async fn` 在 nsh 里自动变成 TS 的 `Promise`，类型声明由 `nsh` 生成到 `.nsh/types/rpi-bot-native.d.ts`。

### 5.6 为什么不用 `host_post`

`host_post` 走 `act(Action::HostPost { .. })`，把 action 压进当前 core 的队列。跨线程调用时没有「当前 core」，action 丢失。而且它需要 `capabilities.host` 授权，且只能单向 post，拿不到返回值。

`async fn` 拉取模型更简单：TSX 主动 `await`，Rust 只往 channel 写。没有授权配置，没有线程亲和性问题，类型声明自动生成。

---

## 6. 平台工具装配

### 6.1 装配矩阵

| 能力 | macOS/Linux | Windows | iOS | Android |
| --- | --- | --- | --- | --- |
| Agent Loop + Durable | 内置 | 内置 | 内置 | 内置 |
| MCP Client | stdio/SSE/HTTP | 同左 | 仅远端 HTTP/SSE | 仅远端 HTTP/SSE |
| Bash | `sandbox-exec`/`bwrap` | 无沙箱，逐条审批 | 禁用 | 禁用 |
| 文件读写 | 授权目录 | 授权目录 | App Sandbox | App Sandbox |
| 日历/提醒 | EventKit / 系统 | COM / Graph | `objc2-event-kit` | `CalendarContract` |
| 相册/语音/推送 | 系统 | 系统 | `nsh-extra` | `nsh-extra` |
| web_search/web_fetch | 内置 | 内置 | **内置** | **内置** |

最后一行是「全端对等」的关键：`web_search` / `web_fetch` 用纯 Rust `reqwest` 实现，放通用 crate，**iOS 本地 Bot 不依赖桌面就能做完整网页调研**。

### 6.2 Cargo 条件编译

```toml
# ext/rpi-bot-native/Cargo.toml
[dependencies]
nsh-core = "0.9.0"
nsh-base = { version = "0.9.0", default-features = false }
rpi-ai = { version = "1.0.1", features = ["providers"] }
rpi-agent = "1.0.1"
rpi-harness = { version = "1.0.1", features = ["durable-sqlite"] }
rpi-tools = "1.0.1"
tokio = { version = "1", features = ["rt-multi-thread", "sync", "time", "macros"] }
async-trait = "0.1"
tokio-util = "0.7"
serde = { version = "1", features = ["derive"] }
serde_json = "1"

[target.'cfg(target_os = "ios")'.dependencies]
objc2 = "0.6"
objc2-foundation = "0.3"
objc2-event-kit = "0.3"

[target.'cfg(target_os = "android")'.dependencies]
jni = "0.21"
```

**`rpi-extensions`（`cdylib` 动态加载）在移动端必须完全移除。** iOS 不允许运行时 `dlopen` 第三方动态库，App Store 审核会拒。替代方案是编译期静态注册。

### 6.3 `nsh.json` 目标配置

```json
{
  "name": "rpi-bot",
  "id": "com.example.rpibot",
  "version": "1.0.0",
  "build": 1,
  "dependencies": {
    "rpi-bot-native": { "path": "ext/rpi-bot-native" }
  },
  "capabilities": {
    "network": { "hosts": ["api.anthropic.com", "api.openai.com"] },
    "notifications": true,
    "speech": true,
    "share": true,
    "picker": true,
    "application": true,
    "openUrl": { "schemes": ["https"] }
  },
  "ios": {
    "infoPlist": {
      "NSRemindersFullAccessUsageDescription": "rpi-bot 需要访问提醒事项以创建和管理待办",
      "NSCalendarsFullAccessUsageDescription": "rpi-bot 需要访问日历以安排日程",
      "NSPhotoLibraryUsageDescription": "rpi-bot 需要访问相册以处理你选择的图片",
      "NSMicrophoneUsageDescription": "rpi-bot 需要麦克风以支持语音输入"
    }
  },
  "android": {
    "permissions": [
      "android.permission.READ_CALENDAR",
      "android.permission.WRITE_CALENDAR",
      "android.permission.POST_NOTIFICATIONS"
    ]
  }
}
```

**`capabilities` 是白名单语义**：声明之后只有列出的能力可用。生产环境必须列具体域名，不要用 `"*"`。

### 6.4 移动端 `ExecutionEnv`

`rpi-tools` 的 `ExecutionEnv = FileSystem + Shell`，是**两个独立 trait 的组合**（`env.rs:555`）。

- `FileSystem`：路径限制在 App Sandbox 内，拒绝 `..` 逃逸，拒绝绝对路径指向沙箱外。
- `Shell`：iOS 直接返回 `ExecutionError`（禁止 `fork/exec`）；Android 可选实现受限 shell。

`InMemoryExecutionEnv` 可作为测试替身，生产必须用真实沙箱实现。

**`ExecutionEnv` 是构造期注入到工具里的**，不是 `execute` 的参数。所以 `MobileExecutionEnv` 在初始化时构造一次，`Arc` 分发给所有文件类工具。

---

## 7. iOS 原生集成

### 7.1 EventKit 工具骨架

`objc2-event-kit 0.3.2` 提供 EventKit 绑定。以下 `AgentTool` 实现部分（trait 签名、`AgentError` 构造、`AgentToolResult` 字段、`spawn_blocking`）已实际编译验证；EventKit 调用本身是占位，需按真实 API 填充。

```rust
use std::sync::Arc;
use async_trait::async_trait;
use rpi_agent::{AgentTool, AgentToolResult, AgentError, TextContentOrImage};
use rpi_ai::types::{Tool, Schema};
use tokio_util::sync::CancellationToken;

pub struct CreateReminderTool { schema: Tool }

impl CreateReminderTool {
    pub fn new() -> Self {
        Self { schema: Tool {
            name: "ios_create_reminder".into(),
            description: "在系统提醒事项中创建一条提醒".into(),
            parameters: Schema(serde_json::json!({
                "type": "object",
                "properties": {
                    "title": { "type": "string" },
                    "notes": { "type": "string" },
                    "due_iso8601": { "type": "string" }
                },
                "required": ["title"]
            })),
            constrained_sampling: None,
        }}
    }
}

#[async_trait]
impl AgentTool for CreateReminderTool {
    fn schema(&self) -> &Tool { &self.schema }
    fn label(&self) -> &str { "创建提醒" }

    async fn execute(
        &self,
        _tool_call_id: &str,
        params: serde_json::Value,
        _signal: CancellationToken,
        _on_update: Arc<dyn Fn(AgentToolResult) + Send + Sync>,
    ) -> Result<AgentToolResult, AgentError> {
        let title = params["title"]
            .as_str()
            .ok_or_else(|| AgentError::Tool("missing title".into()))?
            .to_string();

        // EventKit 调用必须在专用线程，不能阻塞 Tokio worker
        let result = tokio::task::spawn_blocking(move || {
            // 实际实现：EKEventStore::new() → requestFullAccessToReminders
            // → EKReminder → saveReminder
            Ok::<String, String>(title)
        })
        .await
        .map_err(|e| AgentError::Tool(e.to_string()))?
        .map_err(AgentError::Tool)?;

        Ok(AgentToolResult {
            content: vec![TextContentOrImage::text(format!("已创建提醒：{result}"))],
            details: serde_json::Value::Null,
            usage: None,
            added_tool_names: vec![],
            terminate: false,
        })
    }
}
```

### 7.2 权限声明

必须在 `Info.plist` 声明，通过 `nsh.json` 的 `ios.infoPlist` 注入：

- `NSRemindersFullAccessUsageDescription`
- `NSCalendarsFullAccessUsageDescription`
- `NSPhotoLibraryUsageDescription`
- `NSMicrophoneUsageDescription`

缺少任何一个，系统会在调用时直接拒绝，且不会弹权限框。

---

## 8. 多 Bot 路由与离线降级

### 8.1 Bot 描述符

```rust
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub enum BotPresence {
    Local,           // 本机，零延迟
    RemoteOnline,    // 远端在线
    RemoteOffline,   // 远端离线
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BotDescriptor {
    pub bot_id: String,
    pub name: String,
    pub host_node_id: String,
    pub model_profile: String,
    pub capabilities: Vec<String>,
    pub presence: BotPresence,
}
```

能力标签用命名空间前缀：`web_search`、`ios:reminders`、`ios:calendar`、`bash`、`fs:workspace`、`git`、`mcp:github`。

### 8.2 路由决策

```rust
pub enum RouteDecision {
    ExecuteLocal { bot_id: String },
    DispatchRemote { bot_id: String, node_id: String },
    FallbackLocal { original: String, fallback: String },
    EnqueueDeferred { target: String, node: String, reason: String },
}

pub fn resolve_route(
    required: &[String],
    preferred: Option<&str>,
    roster: &[BotDescriptor],
) -> RouteDecision {
    // 1. 显式 @ 优先
    if let Some(id) = preferred {
        if let Some(bot) = roster.iter().find(|b| b.bot_id == id) {
            match bot.presence {
                BotPresence::Local => return RouteDecision::ExecuteLocal { bot_id: bot.bot_id.clone() },
                BotPresence::RemoteOnline => return RouteDecision::DispatchRemote {
                    bot_id: bot.bot_id.clone(),
                    node_id: bot.host_node_id.clone(),
                },
                BotPresence::RemoteOffline => {
                    if let Some(alt) = find_local_capable(required, roster) {
                        return RouteDecision::FallbackLocal {
                            original: bot.bot_id.clone(),
                            fallback: alt.bot_id.clone(),
                        };
                    }
                    return RouteDecision::EnqueueDeferred {
                        target: bot.bot_id.clone(),
                        node: bot.host_node_id.clone(),
                        reason: "目标设备离线".into(),
                    };
                }
            }
        }
    }

    // 2. 未指定：本地优先（最低延迟）
    if let Some(b) = find_local_capable(required, roster) {
        return RouteDecision::ExecuteLocal { bot_id: b.bot_id.clone() };
    }
    if let Some(b) = find_remote_online_capable(required, roster) {
        return RouteDecision::DispatchRemote {
            bot_id: b.bot_id.clone(),
            node_id: b.host_node_id.clone(),
        };
    }

    // 3. 兜底：入队等上线
    let b = find_any_capable(required, roster);
    RouteDecision::EnqueueDeferred {
        target: b.bot_id.clone(),
        node: b.host_node_id.clone(),
        reason: "能力仅在离线设备上可用".into(),
    }
}
```

### 8.3 三种降级策略

1. **同能力本地平替**：Mac 离线但 iOS 也有 `web_search`，本地顶替，回复头部标注「Mac 离线，已由本机助理代为查询」。
2. **部分完成 + 延迟入队**：强依赖 PC 的任务（`bash`、本地 MCP）封装成 `DeferredTask` 写本地队列，mesh 检测到上线后推送确认卡。
3. **显式不可用**：纯离线独占能力且用户没开延迟队列，秒回提示，不烧 token。

---

## 9. 无中心同步

### 9.1 为什么不用 CRDT

`rpi-harness` 的会话是带 `parent_id` 的 Entry 树，本身就是 DAG。多端各自追加消息，本质是「DAG 分叉」，不是「同一字段并发写」。CRDT 解决的是后者，用在这里是过度设计。

### 9.2 同步协议

1. **Entry ID 用 UUIDv7**：`DefaultIdGenerator` 已经是 uuidv7，自带时间戳有序性。
2. **重连时交换 head 集合**：各自报告当前分支的叶子节点 ID。
3. **拉缺失子树**：只请求对方有而本地没有的 Entry。
4. **冲突展示**：同一 `parent_id` 下两端各有新消息时，UI 按 HLC 线性化展示，底层保留分支引用。

### 9.3 委托令牌

桌面在线时，可为某 Bot 签发 **24h Ed25519 委托令牌**，同步加密的模型配置到手机 Keychain/Keystore。桌面离线时手机端激活本地 agent，凭令牌指挥已配对的 daemon。离线模式强制逐条审批，YOLO 失效。

---

## 10. 安全与审批

### 10.1 拦截点

`AgentHarnessOptions::before_tool_call` 是唯一的工具调用前置钩子：

```rust
pub before_tool_call: Option<BeforeToolCall>,
// (context, signal) -> Option<BeforeToolCallResult>
```

返回 `Some(result)` 可以阻断调用。所有审批逻辑挂在这里，不要散落在各工具内部。

### 10.2 三级判定

- `Allow`：静默放行，写审计。
- `Deny`：硬拦截（密码管理器、未授权目录）。
- `RequireApproval`：挂起，向活跃设备推审批卡。

### 10.3 YOLO 边界

- 只绑定当前 `session_id`，不跨话题。
- 不覆盖硬性 `Deny`。
- Windows 无沙箱命令、离线自治模式强制失效。

### 10.4 凭据

API Key 与 mesh 私钥存各平台原生安全存储：Keychain / Credential Manager / Secret Service / Keystore。**永不注入模型上下文**。

---

## 11. 落地路线

### Phase 1：内核接入 + 流式 UI —— 已完成（桌面端）

落地状态：

- ✅ `ext/rpi-bot-native/Cargo.toml` 接入 `rpi-*` 全套依赖
- ✅ `src/runtime.rs`：专用 Tokio runtime + 长驻 `AgentHarness` + 会话创建
- ✅ `src/bridge.rs`：`AgentEvent` → `UiDelta`，channel + `async fn` 拉取
- ✅ `src/lib.rs`：`Bridge` 模块导出（`nextEvents` / `send` / `steer` / `abort` / `sessionId`）
- ✅ `App.tsx`：流式聊天界面，含插话/停止双态
- ✅ `App.test.tsx`：端到端测试，**1 passed / 172ms**
- ⬜ iOS Simulator 交叉编译（本机无 `aarch64-apple-ios` target）

验收证据（`nsh test` 实际输出）：

```
✓ built the Rust crate rpi-bot-native (4.6s)
✓ bundled App.tsx (6881 B)
✓ App.test.tsx › 流式渲染一轮 faux 对话 (172ms)
✓ 1 test: 1 passed, 0 failed (10.2s)
```

测试覆盖的完整链路：

```
TSX 点发送 → Bridge.send → Rust harness → faux provider
  → AgentEvent → bridge channel → Bridge.nextEvents → TSX 信号 → 文本上屏
```

**Phase 1 全部完成**，含真机安装。

### Phase 2：平台工具 —— 桌面端完成，iOS 剩余

落地状态：

- ✅ `before_tool_call` 接入 + 审批 UI：`approval.rs` 三级判定（high/medium）、
  指纹白名单、批准后自动续跑（私聊 + 群聊断点恢复），见 §10
- ✅ `tools/`：文件读写 + 快照撤回：`changes.rs`（写前快照、diff 记录、revert）
- ✅ `env.rs`：bash 写围栏沙箱（2026-12-12）。`SandboxedExecutionEnv` 包装
  `OsExecutionEnv`：`FileSystem` 全委托（read/write/edit 行为不变），
  `Shell::exec/exec_streamed` 通过 `ShellExecOptions::shell = ShellOverride`
  按 argv 直接 spawn `sandbox-exec -p <profile> /bin/bash -c <command>`（零转义）。
  可写根 = workspace + 系统临时目录 + `~/.rpi-bot` + `RPI_BOT_SANDBOX_RW`
  追加；`RPI_BOT_SANDBOX=off` 或机器上没有沙箱工具时退回直接执行；
  Linux 走 `bwrap --ro-bind / /`（本机是 macOS，bwrap 分支未实测）。
  系统提示词已注入沙箱边界说明，模型不会把「写不进去」当工具故障。
- ⬜ iOS：`objc2-event-kit` 提醒/日历读写（§7 骨架已编译通过，真实实现
  需要 `aarch64-apple-ios` 工具链 + 真机验证）

验收：iOS 上「帮我下午 3 点加个提醒」端到端可用（依赖上面最后一项）。

### Phase 3：多 Bot 与记忆 —— 基座完成，跨设备部分归 Phase 4

落地状态：

- ✅ 记忆表（自己建，库不提供）：`memory.rs` 三层（user/bot/project），
  模型侧 `MemoryTool` + 提示词注入 + 设置页管理
- ✅ 群聊 UI：群创建/编辑、审批断点恢复整轮、per-bot 模型
- ✅ `roster` / `router` 基座（2026-12-12）：`router.rs` 提供 `BotDescriptor`
  （presence + 能力标签推导）与 `resolve_route` 全分支决策（本地执行 /
  远程派发 / 同能力本地平替 / 延迟入队 / Unroutable）+ 单测。
  与 §8.2 参考实现的差异：@ 指定的 Bot 不具备所需能力时按未指定处理；
  没有任何 Bot 具备能力时返回 `Unroutable` 而不是假设 roster 非空。
  单机阶段全部 `Local`，Phase 4 mesh 接入后只需往 roster 填
  `RemoteOnline`/`RemoteOffline`
- ⬜ `sync`（无中心同步，§9）：依赖 mesh 配对，归入 Phase 4
- ⬜ Handoff：跨设备接管，同上

验收：iOS 群聊里有本地 Bot + 远端 Mac Bot，Mac 离线时本地 Bot 接管
`web_search` 任务（依赖 mesh）。

### Phase 4：Mesh 与 Daemon（3 周）

- `iroh` 扫码配对、反向工具调用、24h 委托令牌。
- 无头执行端。
- 断网增量同步。

验收：手机派发 `cargo test` 到 VPS daemon，只回传 stdout + `git diff --stat`。

---

## 12. 风险清单

| # | 风险 | 状态 | 缓解 |
| --- | --- | --- | --- |
| 1 | iOS 交叉编译未验证 | **未核实** | Phase 1 第一件事。本机无 `aarch64-apple-ios` target |
| 2 | `Callback` 非 `Send` | 已核实 | channel + `async fn`，见第 5 节 |
| 3 | 带字段 enum 不能跨 JS | **已核实** | 必须 `#[derive(JsObject)]` struct |
| 4 | `std::sync::Mutex` guard 跨 `await` | **已核实** | 必须 `tokio::sync::Mutex` |
| 5 | iOS 禁止 `dlopen` | 已核实（平台约束） | 移除 `rpi-extensions`，静态注册 |
| 6 | `capabilities` 白名单语义 | 已核实 | 生产列具体域名，不用 `*` |
| 7 | `rpi-durable` 只有一张表 | **已核实** | 记忆/快照表需自建 |
| 8 | Android JNI 桥接工作量 | 未核实 | Phase 2 评估，必要时用 `nsh-extra` 兜底 |
| 9 | `iroh` 移动端后台保活 | 未核实 | Phase 4 验证，备选 WebSocket 中继 |

---

## 13. 与常见描述的差异

诚实记录改动，避免后来者困惑：

| 常见描述 | 实际 | 原因 |
| --- | --- | --- |
| `execute(&self, args, env)` | `execute(&self, call_id, params, signal, on_update)` | 真实 trait 无 `env` 参数 |
| `AgentEvent::TextDelta` | `MessageUpdate` → `AssistantMessageEvent::TextDelta` | `TextDelta` 不在 `AgentEvent` 里 |
| `AgentEvent::ToolCallStart` | `AgentEvent::ToolExecutionStart` | 变体名不同 |
| 跨线程 `emit_to_nsh` | channel + `async fn` 拉取 | `Callback` 非 `Send` |
| `host_post` 推流 | 同上 | 仅引擎线程可用 |
| `lane.steer(...)` | `AgentLane::steer(AgentMessage)` | 独立方法，非 `send_message` |
| 应用层 32ms 聚合 | 不需要 | `rpi-ai` 内部已按 64B/40ms 聚合 |
| `durable-sqlite` 有多张表 | 只有 `durable_journal` | 记忆/快照表需自建 |
| `UiDelta` 用 Rust enum | `#[derive(JsObject)]` struct | nsh 边界不支持带字段 enum |

---

## 14. A2UI：对话里的原生交互界面

> 落地日期：2026-12-12 · 协议版本：A2UI v1.0 · 规范：https://a2ui.org/concepts/messages/

[A2UI](https://a2ui.org/)（Agent-to-User Interface）是开放协议：agent 发声明式的 JSON 消息（建界面、改组件、改数据），
客户端用自己的原生组件渲染，客户端不执行任何 agent 给的代码。需要用户填写、选择、确认时，Bot 不再只能输出文字，
而是在对话里给出一张原生界面；用户的操作再作为一条消息回到 Bot。

它由三块现有的东西搭起来，没有引入新依赖：

- **nsh 组件框架**（渲染端）：基础目录的 18 个组件都映射到 nsh 的 `View` / `Text` / `Input` / `Slider` / `TextView` / `Image`。
- **rpi agent 后端**：模型通过普通的 `AgentTool` 生成界面；界面消息和文字、工具卡走同一条事件流（`bridge`）。
- **rpi 的扩展点**：按扩展接入 harness 的同一组位置静态注册——工具进 `tools`，提示词片段进系统提示词，事件在事件泵里处理。

### 14.1 分工

| 位置 | 职责 |
| --- | --- |
| `ext/rpi-bot-native/src/a2ui.rs` | agent 侧：`a2ui` 工具、消息校验、surface 归属登记、流式渐进解析、提示词片段、能力声明 |
| `ext/rpi-bot-native/src/bridge.rs` | 消息作为 `UiDelta { kind: "a2ui" }` 推过 nsh 边界；事件泵把流式的工具参数喂给 `a2ui::stream_delta` |
| `ext/rpi-bot-native/src/runtime.rs` | 装配工具、拼接提示词、`a2ui_action`（用户动作 → Bot 的新一轮） |
| `src/chat/a2ui-core.ts` | 渲染端内核（纯数据，不依赖 nsh）：消息处理、数据模型（JSON Pointer）、绑定求值、目录函数、拼 action 消息 |
| `src/chat/a2ui.tsx` | 渲染：18 个基础组件 → nsh 组件 |
| `App.tsx` | 消息里挂界面；用户动作显示成一条用户消息并触发新一轮 |

数据流：

```text
模型调用 a2ui 工具（参数 = v1.0 消息数组）
  ├─ 流式阶段：ToolCallDelta → bridge 事件泵 → a2ui::stream_delta
  │     每完整一条消息就：校验 → 登记 → UiDelta(a2ui) ──┐
  └─ 执行阶段：UiTool::execute 处理还没提前生效的消息 ───┤
                                                        ▼
      Bridge.nextEvents → App.apply → a2uiStore.apply → A2uiSurface（nsh 组件）

用户点按钮 → buildAction（求值 context / userMessage）→ A2ui.action
  → runtime::a2ui_action（按登记找出生成界面的 Bot）→ prompt_text(action 信封) → 新一轮
```

### 14.2 设计决定

1. **推理格式：工具调用 + Direct JSON。** 官方默认的 Express 是一门需要编译器的 DSL，官方也没有 Rust SDK。
   这里让模型直接在工具参数里写 v1.0 的线协议消息（`version` 可省略），agent 侧只校验不编译。
   校验的错误信息是写给模型看的（比如「`path` 是 0.9 的写法，1.0 用 `@path`」），下一轮就能改对；
   一批消息里部分出错时，没出错的照常生效，报告里只让模型重发出错的那几条。
2. **静态扩展，不用 `rpi-extensions`。** `rpi-extensions` 用 `libloading` 动态加载 cdylib，iOS 不允许（`6.2）。
   A2UI 的模块边界和扩展一致（工具 / 提示词 / 事件），以后要给 `rpi` 命令行复用，包成 cdylib 即可。
3. **渐进渲染靠扫描括号深度。** 模型的工具参数是流式到达的，一张界面常常有好几 KB，等整段写完再显示，
   用户要对着转圈看好几秒。`complete_elements` 只认顶层对象里键名为 `messages` 的数组，按括号深度切出
   已经闭合的元素。单测对每一个字符边界截断点都验证了「结果只能是完整结果的前缀」。
   两条硬约束：分隔符不算值的开始、每轮循环必须前进——否则畸形输入会让事件泵原地打转（开发时真踩到过）。
4. **动作按登记找回 Bot。** surface 登记时记下（会话, surfaceId）→ 生成它的 Bot。用户点了按钮，整条 `action`
   信封作为用户输入交给这个 Bot（协议推荐的用法），群聊里也能找对人。surfaceId 按会话隔离：官方例子都叫
   `main`，不同对话的同名界面不能串。
5. **渲染端只做数据逻辑和画。** 内核不依赖 nsh，可以脱开界面测。渲染层里所有求值表达式先读界面的 `tick`
   信号，数据一变、绑定着的文字就重算，而 `Input` 本身不重建（否则每敲一个字都会丢焦点）。
6. **引用成环在 agent 侧就被拒绝。** 登记表保存每个 surface 的完整组件表，并入新组件时先在副本上查环
   （子组件边 + 列表模板边），有环就整条拒绝、不留半截，报错把环写出来（`root → a → root`）。
   渲染端另有嵌套深度上限兜底。
7. **`openUrl` 只在用户点击时执行。** 属性绑定、校验条件、`context` 求值用的上下文不带它，在那里调
   `openUrl` 是空操作——目录规定它必须由用户触发，否则一段 `Text` 的绑定就能在渲染时打开浏览器。

### 14.3 支持范围

| 类别 | 支持情况 |
| --- | --- |
| 消息 | `createSurface`（可带 `components` / `dataModel` / `sendDataModel`）、`updateComponents`、`updateDataModel`、`deleteSurface` |
| 组件 | 基础目录 18 个全部有落点。`Video` / `AudioPlayer` 是「打开链接」的卡片（没接原生播放器）；`DateTimeInput` 是按 ISO 8601 录入的文本框；`Modal` 在原地展开，不盖住对话 |
| 动态值 | 字面量、`{"@path"}`、`{"@call", "args"}`；列表模板的相对路径和 `@index` |
| 函数 | 基础目录 14 个（`formatDate` 用英文的月份 / 星期名，没有依赖 `Intl`） |
| 动作 | `action.event` 回传给模型；`action.functionCall` 里只有 `openUrl` 在渲染端执行（必须由点击触发），其余明确提示「还没接入」 |

**没做**：`callRendererFunction` 与 agent 函数（`callAgentFunction`）、Express 推理格式、主题。
模型发这些时会得到明确的错误，而不是被静默忽略。

### 14.4 用法

- **模型**：系统提示词里的 `a2ui::PROMPT_GUIDE` 讲清了消息、组件、绑定、动作，并带一个能直接通过的例子。
  需要用户填写 / 选择 / 确认，或内容适合用卡片 / 表单呈现时，模型会调用 `a2ui`；纯问答仍然用文字。
- **程序**：`A2ui.emit(sessionKey, messagesJson)` 不经过模型直接发一批消息，返回处理报告（测试和程序化界面都走这里）。
  `sessionKey` 是会话键 `<项目 id>/<Bot 或群 id>`（`Bridge.sessionKey()`），界面按它把事件挂到正确的对话上。
- **能力声明**：`A2ui.capabilities()` 返回协议里的 `a2uiRendererCapabilities`（协议版本、目录、组件、函数）。

### 14.5 验证

2026-12-12 在本机实测：

| 检查 | 结果 |
| --- | --- |
| `cargo test`（crate 内单测） | 28 个全过：a2ui 14、router 8、env 6 |
| `nsh check` | 通过 |
| `nsh test --filter A2UI` | 11 个用例全过，其中 2 个是真实模型的端到端 |
| 全量 `nsh test` | 65 项里 58 通过；7 个失败都是 A2UI 之前就有的，与基线逐个对应 |

那 7 个既有失败：1 个是 bash 的沙箱在受限环境里不可用（`sandbox-exec` 存在但施加不了配置），
6 个是真实模型用例在几百毫秒内返回且没有调用工具，原因没有查明。

Rust 单测覆盖：四种消息的解析、0.9 / 0.8 旧写法的提示、组件校验（含引用成环、`context` 里的字面量对象）、surface 的生命周期与归属、
`complete_elements` 在每一个字符边界截断点上都只交出完整的消息、流式阶段提前生效的消息在执行阶段不重复处理。

TSX 用例覆盖：JSON Pointer、surface 的生命周期、绑定与 14 个目录函数、校验与 action 消息；
界面上的生成、双向绑定（两个方向）、原地更新、选择器、校验不过时按钮禁用、Tab、Modal、点击回传、
`openUrl` 只在点击时触发、数字输入框对非数字输入的处理、动作失败后的重试；
以及两个真实模型的端到端：模型调用 `a2ui` 工具生成界面、点按钮后 Bot 接着处理。

在受限的工具会话里（不能删除文件、不能再套一层 `sandbox-exec`），huacnlee 版 cargo 写不进共享缓存，
改用上游 cargo 和一个独立的构建目录就能跑通：

```sh
PATH=~/.rustup/toolchains/stable-aarch64-apple-darwin/bin:$PATH CARGO_TARGET_DIR=$PWD/target-session nsh test
```

### 14.6 已知限制

- 程序化发出的界面（`A2ui.emit`）：Bot 事先不知道界面上有什么，用户点了按钮，它只看到 action 消息。
  需要 Bot 理解界面时，让模型自己生成，或者把必要的信息写进 `userMessage` / `context`。
- `Icon` 只映射了形状对得上的 11 个目录图标名，其余不画。
- 每个请求的系统提示词多了一段 A2UI 的说明（消息、组件、绑定、动作，加一个例子）。
- `regex` 校验按目录的限制执行：超过 256 个字符、含反向引用 / 后行断言 / 命名分组 / `\p{…}`，或带嵌套量词
  （如 `(a+)+`、`(\w+\s?)*`）的模式一律判无效、不执行。嵌套量词是保守的启发式，个别安全的写法也会被拒。

## 15. Projects：选一个目录干活

> 落地日期：2026-12-12

之前工作目录是写死的（`RPI_BOT_WORKSPACE` 或 `~/rpi-bot-workspace`）。现在可以管一组项目：
**项目 = 一个目录**，选中哪个，Bot 就在哪个目录里读写文件、跑命令。和 rpi 的项目模式一样，
区别是这边把「项目」和「Bot」两个维度分开：Bot 还是那几个角色，项目决定它们在哪个仓库里干活。

### 15.1 模型

- 清单在 `~/.rpi-bot/projects.json`：`{ current, projects: [{ id, name, path, last_opened_ms }] }`。
- 首次使用时把原来的工作目录建成「默认项目」，升级后行为不变，旧会话还在原处。
- 项目路径添加时规范化（必须存在、必须是目录），同一个目录不会重复加。
- 当前项目和最后一个项目不能移除。

### 15.2 切换项目时什么跟着变

| 东西 | 行为 |
| --- | --- |
| 工作目录 | `runtime::workspace_root()` 返回当前项目，read / write / edit / bash 都在它下面 |
| 沙箱 | 可写根就是当前项目（`env.rs` 用同一个 workspace） |
| 审批围栏 | 写 workspace 之外的路径才拦，判断基准是当前项目 |
| 会话 | 存到 `<临时目录>/rpi-bot-sessions/<项目 id>/<Bot id>`；harness 缓存的键是 `<项目>/<Bot>`，同一次运行内切回来接着聊（重启后会话本来就不保留） |
| 事件与会话键 | 统一成 `<项目 id>/<Bot 或群 id>`（Rust `runtime::session_key`，界面 `sessionKey()`），任务、文件改动、A2UI 界面都挂在这个键上，切项目天然隔离 |
| 待审批 / 群聊断点 | 切项目时清掉（属于旧项目） |
| 记忆 | 不变：user 层跨项目共享，bot / project 层仍按 Bot 与群记（键不带项目，旧记忆不失效） |

### 15.3 界面

侧边栏按「谁可以聊」和「在哪干活」分成两个版块（`App.tsx` 的 `sidebar()`，部件在 `src/chat/sidebar.tsx`）：

- **顶部导航**：新对话、新建群、管理项目三行（图标 + 文字）。
- **Bots**：群在前、Bot 在后，每行是头像 + 名字 + 副标题，右侧是这个会话上次聊天的时间或待审批数；
  群用两个成员的头像叠在一起。超过 5 行折叠成「显示全部 N」。搜索和「待办 / 聊过 / 全部」筛选都作用在这一列。
- **项目**：每个项目一行（文件夹图标 + 名字 + 会话数）。当前项目展开，下面挂这个项目里聊过的会话卡片
  （标题 + 时间 + 最后一句话，当前会话有底色）；别的项目点一下就切过去，切不过去（目录没了）在版块里显示原因。
- **管理项目面板**：列出全部项目（带路径、当前标记）、非当前项目可移除；底部填名字与目录「添加并切换」。
  nsh 没有目录选择器（`Picker` 只有文件和图片），所以目录用路径输入，支持 `~/…`。

会话卡片的数据来自界面里的 `histories`（键是 `<项目 id>/<Bot 或群 id>`），所以只列这次运行里聊过的会话；
每条消息带 `at` 时间戳，卡片上的「多久之前」由它算。

### 15.4 验证

| 检查 | 结果 |
| --- | --- |
| `nsh check` | 通过 |
| `cargo test` | 33 个全过，其中 `projects` 5 个（slug、`~` 展开、目录校验、清单往返、种子项目） |
| TSX 用例 | 项目：添加/切换（路径、会话键、移除规则）；界面里添加并切换；侧边栏里点项目名切过去 |
| 全量 `nsh test` | 73 项里 65 通过；8 个失败都是改动前就有的（1 个沙箱在本会话环境不可用，6 个真实模型几百毫秒返回且没调工具，1 个模型这轮自己决定不调工具） |

**没做**：项目级 `AGENTS.md` / 信任标记、项目内单独的工作区配置、从项目面板创建目录（要建目录得先用系统工具建好）。

## 16. 参考 PiBot 的新增功能

> 落地日期：2026-12-13。参考了 [PiBot-main](file:///Users/sternelee/Downloads/PiBot-main) 的功能设计与
> [rpi-extension](file:///Users/sternelee/www/github/rpi-extension) 的官方扩展实现。

### 16.1 执行回执（Receipt）

每轮对话结束后，最后一条助手消息下方出现一行折叠的执行回执：`N 个工具 · N 次审批 · 耗时`。
点「详情」展开模型请求数、输入/输出 token。数据来源：

- `usage` 事件（bridge 里已有的）提供请求数、token；
- `approval` 事件的推送次数（UI 侧的 `approvalCount` 变量）；
- `runStartedAt` 到 `freeze()` 的耗时。

回执随消息冻结挂到 `Message.receipt`，只有 `status === "done"` 才显示。错误/停止的轮次不显示。

### 16.2 后台命令（Background）

参考 `rpi-background-tasks`：模型通过 `background` 工具把长跑命令放进后台，立刻拿到 job id，
用户在聊天里看到进度并可以停止。实现在 `ext/rpi-bot-native/src/background.rs`：

- `spawn_job()` 用 `tokio::task::spawn_blocking` 起一个 `/bin/bash -c <command>` 子进程，
  `stdout` 和 `stderr` 都收进一个 `Vec<String>`（上限 200 行 / 64KB，超出丢最老的）。
- 输出每积累 20 行推一次 `background` 事件给 UI（整张列表，`detail` 是 JSON 数组）。
- `BackgroundJob` 带 `abort: CancellationToken`；`stop()` 把它 cancel 掉，进程被 kill，
  状态变成 `stopped`。
- 按 `session_id` 隔离：跨会话的 job 互相看不见、停不了。

UI 侧 `src/chat/background-panel.tsx` 显示每个 job 的状态灯（running 绿点）、label、命令和尾部输出，
running 的行有「停止」按钮。事件挂在当前会话键上，切项目/切 Bot 自动隔离。

### 16.3 Plan 模式硬拦截

之前 Plan 模式只改系统提示词，模型可能不听话仍然调 `bash`。现在在 `make_guard()` 里代码层面拦截：

```rust
if current_mode() == "plan" && matches!(tool.as_str(), "write" | "edit" | "bash") {
    return Some(BeforeToolCallResult { block: true, reason: Some("当前是「只规划」模式…".into()), .. });
}
```

`read` / `task` / `memory` / `a2ui` 不受影响，Plan 模式下模型还能看文件、登记任务、生成界面。

### 16.4 权限规则（Permissions）

参考 `rpi-permissions` 的 allow / deny 规则 + glob 匹配。实现在 `ext/rpi-bot-native/src/permissions.rs`：

- 规则形如 `bash(echo *)`、`write(*.md)`；没有括号的整条都是通配符。
- `glob_matches()` 是一个手写的 glob 实现（`*` 匹配任意字符串，无 `?` / 字符类）。
- 判定顺序：deny 命中 → 直接拒绝（模型收到错误，不弹审批卡）；allow 命中 → 放行；
  有 allow 但没命中 → 拦下问用户；没有 allow 规则 → 走原有的危险级别判定。
- 规则存 `~/.rpi-bot/permissions.json`，设置页的「权限」标签里可以加/删。

接入点在 `make_guard()`：权限判定在 Plan 拦截之后、危险级别判定之前，优先级最高（deny > allow > 危险级别）。

### 16.5 「本轮允许」审批按钮

审批卡多了一个「本轮允许」按钮：批准这条的同时把它的**工具名**（如 `bash`）记入白名单，
本轮内同类型调用不再逐条询问。与「允许」（一次批准，指纹精确匹配）的区别：

| 按钮 | 白名单记录 | 生效范围 |
| --- | --- | --- |
| 允许 | 完整指纹（工具名 + 规范化参数） | 这一次具体调用 |
| 本轮允许 | 工具名 | 本轮内同类型的所有调用 |

白名单在 `approval::reset_approved()` 时清空（换 Bot / 开新对话），所以「本轮」的边界就是会话边界。
高危操作（`rm -rf`、`sudo` 等）不推荐用「本轮允许」——它等于说这轮内所有 bash 都放行。

### 16.6 验证

| 检查 | 结果 |
| --- | --- |
| `cargo test` | 37 个全过（新增 `permissions` 2 个 + `approval` round 2 个） |
| `npx tsc --noEmit` | 通过 |
| 后台命令 / 权限规则的 TSX 用例 | 已写入 `App.test.tsx`（未跑全量 nsh test，见 15.4 的已知环境问题） |

## 17. 会话持久化（SQLite）

> 落地日期：2026-12-13。用 nshm 内直接依赖 `rusqlite`（bundled），不是独立 extension。

### 17.1 两层分工

模型上下文和 UI 消息是两层，各管各的：

| 层 | 存储 | 归属 | 生命周期 |
| --- | --- | --- | --- |
| 模型上下文 | `JsonlSessionRepo` 的 JSONL | harness（`ext/rpi-bot-native/src/runtime.rs:494`） | 重启后不保留（harness 缓存在内存里） |
| UI 消息 | `rusqlite`（bundled）SQLite | `Sessions` 模块（`ext/rpi-bot-native/src/sessions.rs`） | 重启后还在，侧边栏能翻旧对话 |

JSONL 决定模型记得什么；SQLite 决定用户看到什么。两者 owner 都是 `<项目 id>/<Bot 或群 id>`，
但物理位置不同（JSONL 在临时目录，SQLite 在 `~/.rpi-bot/sessions.db`）。

### 17.2 表结构与 API

一张 `messages` 表，`(owner, seq)` 是主键：

```sql
CREATE TABLE messages (
    owner TEXT NOT NULL, seq INTEGER NOT NULL,
    id TEXT, at INTEGER, role TEXT, speaker TEXT,
    text TEXT, thinking TEXT, tools TEXT,
    status TEXT, error TEXT,
    PRIMARY KEY (owner, seq)
);
```

`Sessions` 模块（nshm）暴露四个方法：

```ts
Sessions.messages(owner: string): StoredMessage[]   // 按时间读
Sessions.save(owner: string, messages: StoredMessage[]): void  // 整条覆盖写（事务）
Sessions.list(): SessionSummary[]                   // 全部 owner 的概要，按最近更新排
Sessions.clear(owner: string): void                 // 开新对话时清库
```

覆盖写用 `unchecked_transaction` 包 `DELETE + 批量 INSERT`，不会部分写坏；数据库开 WAL 提高并发读。

### 17.3 UI 接入点

| 时机 | 动作 |
| --- | --- |
| `setMessages()`（`App.tsx:292`） | 每次消息列表变化同步落库（streaming 中间态会被 `persistMessages` 归一成 `done`） |
| 切 Bot / 切群 / 切项目 / 加项目 | `restoreMessages()` 从 SQLite 读回该 owner 的消息，替换内存 signal |
| 「新对话」（`App.tsx:765`） | `Sessions.clear()` 清掉该 owner 的旧记录，再清内存 |

落库失败只打日志，不打断对话——持久化是尽力而为，不是关键路径。

### 17.4 为什么不用独立 extension

`rpi-extension` 是给 rpi CLI 宿主加载的 cdylib（`rpi-plugin-sdk` ABI），当前 app 的 UI 边界是 nshm。
直接依赖 `rusqlite` 写在 `ext/rpi-bot-native` 里最短路径；以后如果 rpi CLI 也要这能力，
再把核心读写抽成独立 crate，包两层皮（nshm + extension），不重复造轮子。

### 17.5 验证

| 检查 | 结果 |
| --- | --- |
| `cargo test` | 38 个全过（新增 `sessions::tests::round_trip_and_clear`，用临时 HOME 隔离测试库） |
| `npx tsc --noEmit` | 通过 |

## 附录 A：Agent chat UI 与 DeepSeek 接入（实测）

### A.1 数据流

```
TSX 点发送 → Bridge.send → Rust harness（DeepSeek）
  → AgentEvent → bridge channel → Bridge.nextEvents
  → TSX apply() → live 信号 → TextView(markdown, streaming) → 上屏
```

### A.2 五个必须知道的 nsh 约束

这轮调试花了最久的就是这几条，全是真实踩过的：

1. **`Each` 的 children 必须收 accessor，不能提前求值。**
   ```tsx
   // 错：item() 在首次渲染时求值一次，之后不更新
   <Each of={rows()}>{(item) => renderMessage(item())}</Each>
   // 对：传 accessor，内部每次读 item() 都拿到最新值
   <Each of={rows()}>{(item) => renderMessage(item)}</Each>
   ```
   这是流式文本「数据到了但不上屏」的根因。

2. **颜色不能用 `var(--x)`，要用 `token("x")`。**
   `backgroundColor: "var(--background)"` 会被静默丢弃并打 warn：
   `invalid value for style backgroundColor: Str("var(--background)")`。

3. **JSX 属性里的表达式要包 `{}`。**
   `tint=token("primary")` 是语法错误，必须 `tint={token("primary")}`。

4. **`requestAnimationFrame` 是全局函数，不要从 `nsh` import。**
   而且 headless 测试里不一定触发，流式渲染的正确性不该依赖帧调度。
   直接同步 flush 更稳。

5. **`src/` 下的模块导入路径要写 `./src/chat/xxx`，不是 `./chat/xxx`。**
   `App.tsx` 在根目录，相对路径从根算起。

### A.3 `nsh check` 的 describe 缓存

`nsh check` 用 `.nsh/rust-describe/description.json` 缓存 Rust 侧的导出声明，
带 `stamp` 字段校验。改了 `#[module]` 的方法后如果 d.ts 没更新，说明 stamp 没变。

强制刷新：

```sh
# 直接跑 describe 二进制，把结果写回缓存
D=.nsh/rust-describe/target/describe/nsh-app-rpi-bot-native-describe
"$D" > /tmp/fresh.json
python3 -c "
import json
old = json.load(open('.nsh/rust-describe/description.json'))
old['description'] = open('/tmp/fresh.json').read().strip()
json.dump(old, open('.nsh/rust-describe/description.json','w'), ensure_ascii=False)
"
```

### A.4 DeepSeek 配置

复用 `rpi` CLI 的 `~/.rpi/agent/models.json`，不硬编码 key：

```json
{
  "providers": {
    "deepseek": {
      "baseUrl": "https://api.deepseek.com",
      "apiKey": "sk-...",
      "api": "openai-completions",
      "models": [{ "id": "deepseek-flash", "name": "Deepseek Flash" }]
    }
  }
}
```

`nsh.json` 必须放行域名，否则请求被 `capabilities.network` 白名单拦掉：

```json
"capabilities": {
  "network": { "hosts": ["api.deepseek.com"] }
}
```

Provider 构造（`runtime.rs`）：

```rust
let mut model = Model::new(
    cfg.model_id, cfg.model_name,
    Api::OpenaiCompletions, "deepseek", cfg.base_url,
);
model.compat = Some(StreamingProtocolCompat::OpenaiCompletions(
    serde_json::from_value(json!({
        "thinkingFormat": "deepseek",
        "requiresReasoningContentOnAssistantMessages": true,
        "supportsReasoningEffort": false
    }))?
));

let provider = OpenAiCompletionsProvider::with_models_without_env_api_key(
    "deepseek", Some(cfg.api_key), reqwest::Client::new(), vec![model.clone()],
);
```

### A.5 实测结果

```
✓ App.test.tsx › 空状态渲染 (17ms)
✓ App.test.tsx › 真实对话：DeepSeek 流式回复 (1.4s)
✓ 2 tests: 2 passed, 0 failed

SCREEN: rpi-bot
Deepseek Flash
只回复两个字：你好
Deepseek Flash
你好￼
Deepseek Flash
```

`你好￼` 里的 `￼` 是流式光标（`Caret`）。

## 附录 B：打包与真机安装（实测）

### A.1 关键坑：`runner` profile 的 `strip = true` 会毁掉 proc-macro

`nsh package` 用 `.nsh/rust/Cargo.toml` 里的 `[profile.runner]`，它默认是：

```toml
[profile.runner]
inherits = "release"
lto = "fat"
codegen-units = 1
strip = true
```

在当前 rustc 1.97.1 下，`strip = true` 会破坏 proc-macro 动态库的 LINKEDIT 结构，导致
`dlopen` 失败，表现为一连串 `can't find crate for rustversion / tokio_macros / serde_derive`。

**解法**：打包时用环境变量覆盖，不要改 `.nsh/rust/Cargo.toml`（nsh 会重写它）：

```sh
CARGO_PROFILE_RUNNER_STRIP=false nsh package --target macos
```

已实测：加了这个变量后 macOS 和 iOS 都能正常打包。

### A.2 诊断方法

共享缓存里坏掉的 dylib 可以用 `ctypes.CDLL` 逐个探测（`otool` 会误报 ok）：

```python
import ctypes, glob, os
for p in glob.glob(os.path.expanduser("~/.cargo/targets/shared-deps/**/*.dylib"), recursive=True):
    try:
        ctypes.CDLL(p)
    except OSError:
        print("BROKEN", p)
```

实测 `runner` profile 下 16 个坏、`debug`/`release`/`describe`/`web-dev` 全好，
进一步确认是 `strip = true` 的问题。

### A.3 iOS 真机安装

需要匹配的 provisioning profile。用 Xcode 自动生成（`xcodegen` + `-allowProvisioningUpdates`）：

```sh
# 1. 建一个最小工程，bundle id 与 nsh.json 一致
# 2. 让它自动签名，Xcode 会拉取 profile 到
#    ~/Library/Developer/Xcode/UserData/Provisioning Profiles/
xcodebuild -project ProfGen.xcodeproj -scheme ProfGen \
  -destination "id=<UDID>" -allowProvisioningUpdates build

# 3. 用生成的 profile 打包
CARGO_PROFILE_RUNNER_STRIP=false nsh package --target ios \
  --sign "<证书 SHA-1>" \
  --profile "/path/to/generated.mobileprovision"

# 4. 安装并启动
xcrun devicectl device install app --device <UDID> .nsh/out/rpi-bot.ipa
xcrun devicectl device process launch --device <UDID> com.example.rpibot
```

**注意**：`--sign` 用证书名会报 `ambiguous`（同名证书有两张），必须用 SHA-1：

```sh
security find-identity -v -p codesigning   # 拿 SHA-1
```

### A.4 实测结果

| 端 | 产物 | 状态 |
| --- | --- | --- |
| macOS | `.nsh/out/rpi-bot.app`（ad hoc 签名） | ✓ 启动，界面正常 |
| iOS | `.nsh/out/rpi-bot.ipa`（Apple Development 签名） | ✓ iPhone SE 安装并运行 |

iOS 验证证据：

```
App installed:
• bundleID: com.example.rpibot
• installationURL: file:///private/var/containers/Bundle/Application/60464367-.../rpi-bot.app/

Launched application with com.example.rpibot bundle identifier.
```

进程确认：`10686 /private/var/containers/Bundle/Application/.../rpi-bot.app/rpibot`

## 附录 C：验证命令

```sh
# 版本
nsh --version          # 0.9.0
rpi --version          # 1.0.1
cargo --version

# 本工程
nsh check
nsh test
nsh run --target ios
```

## 附录 D：关键源码位置

| 内容 | 路径 |
| --- | --- |
| `AgentTool` trait | `rpi-agent-1.0.1/src/agent_tool.rs` |
| `AgentEvent` | `rpi-agent-1.0.1/src/events.rs` |
| `AssistantMessageEvent` | `rpi-ai-1.0.1/src/types.rs:924` |
| delta batching 常量 | `rpi-ai-1.0.1/src/providers/mod.rs` |
| `AgentHarnessOptions` | `rpi-harness-1.0.1/src/types.rs:419` |
| `AgentLane` trait | `rpi-harness-1.0.1/src/agent_harness.rs:442` |
| `HarnessEvent` | `rpi-harness-1.0.1/src/events.rs:146` |
| `ExecutionEnv` | `rpi-tools-1.0.1/src/env.rs:555` |
| SQLite schema | `rpi-durable-1.0.1/src/storage/sqlite.rs:21` |
| `Callback` | `nsh-core-0.9.0/src/element/callback.rs:178` |
| `host_post` | `nsh-core-0.9.0/src/element/ambient.rs:1398` |
| `Capabilities` | `nsh-core-0.9.0/src/access.rs:640` |
