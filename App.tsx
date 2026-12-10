// Agent chat 主界面。
//
// 数据流：Rust 侧 AgentHarness（DeepSeek）产出 AgentEvent → bridge 转成
// UiDelta 写进 mpsc → 这里用 `Bridge.nextEvents()` 拉取并渲染。
//
// 渲染策略参考 nsh gallery 的 chat demo：
// - 流式文本先攒在本地变量，每帧（requestAnimationFrame）刷一次信号，
//   避免每个 token 都触发一次重渲染。
// - 已完成的消息是普通数据，正在写的回复单独用 live 状态。
// - TextView 的 markdown + streaming 负责 Markdown 与代码块渲染。
import { batch, mount, Scroll, signal, Text, token, View } from "nsh";
import { Input, TextView } from "nsh/base";
import { Window } from "nsh/desktop";
import { Bridge, type UiDelta } from "rpi-bot-native";
import { Glyph } from "./src/chat/glyphs";
import {
  AssistantHeader,
  Caret,
  ErrorRow,
  Spinner,
  SuggestionCard,
  ThinkingBlock,
  ToolCard,
  UserBubble,
} from "./src/chat/parts";

type ToolState = "running" | "done" | "failed";

interface ToolItem {
  id: string;
  name: string;
  state: ToolState;
}

interface Message {
  id: string;
  role: "user" | "assistant";
  text: string;
  thinking: string;
  thinkingOpen: boolean;
  thinkingSeconds: number | null;
  tools: ToolItem[];
  status: "streaming" | "done" | "error" | "stopped";
  error?: string;
}

const suggestions = [
  { glyph: "globe" as const, title: "查一下最新资料", note: "联网搜索并总结要点", prompt: "帮我查一下 Rust 1.88 有哪些新特性，用要点总结。" },
  { glyph: "terminal" as const, title: "写段代码", note: "生成并解释实现", prompt: "用 Rust 写一个带超时和重试的 HTTP 请求函数，并解释关键点。" },
  { glyph: "brain" as const, title: "想清楚再答", note: "先推理再给结论", prompt: "一个球拍和一个球共 1.10 元，球拍比球贵 1.00 元，球多少钱？" },
  { glyph: "file" as const, title: "整理成文档", note: "结构化的书面输出", prompt: "把「如何做一次代码评审」整理成一份清单，分准备、评审、跟进三部分。" },
];

function App() {
  let seq = 0;
  const nextId = () => `m${seq++}`;

  const messages = signal<Message[]>([]);
  const draft = signal("");
  const modelName = signal(Bridge.modelLabel());
  const running = signal(false);
  const inputHeight = signal(20);
  const following = signal(true);

  // 正在写的回复。完成后冻结进 messages。
  const liveId = signal<string | null>(null);
  const liveText = signal("");
  const liveThinking = signal("");
  const liveThinkingOpen = signal(false);
  const liveThinkingStart = signal(0);
  const liveThinkingSeconds = signal<number | null>(null);
  const liveTools = signal<ToolItem[]>([]);

  // 每帧合并一次 token，避免逐 token 重渲染。
  let pendingText = "";
  let pendingThinking = "";
  let frameQueued = false;
  let thinkStartedAt = 0;

  // 把攒下的 token 写进信号。同步执行，不依赖 requestAnimationFrame：
  // headless 测试里 rAF 不一定触发，而流式渲染的正确性不该依赖帧调度。
  const flush = () => {
    frameQueued = false;
    if (pendingThinking) {
      const t = pendingThinking;
      pendingThinking = "";
      liveThinking.set(liveThinking() + t);
    }
    if (pendingText) {
      const t = pendingText;
      pendingText = "";
      liveText.set(liveText() + t);
    }
  };
  const queueFlush = () => {
    flush();
  };

  /** 把 live 状态冻结成一条已完成的消息。 */
  const freeze = (status: Message["status"], error?: string) => {
    const id = liveId();
    if (!id) return;
    // 直接把攒下的 token 和已落地的合并，不依赖 flush 的时序。
    const text = liveText() + pendingText;
    const thinking = liveThinking() + pendingThinking;
    pendingText = "";
    pendingThinking = "";
    const seconds =
      liveThinkingSeconds() ??
      (thinking ? Math.max(1, Math.round((Date.now() - thinkStartedAt) / 1000)) : null);

    const final: Message = {
      id,
      role: "assistant",
      text,
      thinking,
      thinkingOpen: false,
      thinkingSeconds: seconds,
      tools: liveTools().map((t) =>
        t.state === "running" ? { ...t, state: "failed" as ToolState } : t,
      ),
      status,
      error,
    };

    // 先把消息落进 messages，再清 live 状态：反过来的话 rows() 会有一瞬
    // 读到「live 已清空、messages 还没加」的空窗。
    const list = messages();
    const exists = list.some((m) => m.id === id);
    messages.set(exists ? list.map((m) => (m.id === id ? final : m)) : [...list, final]);
    liveId.set(null);
    liveText.set("");
    liveThinking.set("");
    liveTools.set([]);
    liveThinkingSeconds.set(null);
    running.set(false);
  };

  /** 把一批增量并进 live 状态。 */
  const apply = (batchDeltas: UiDelta[]) => {
    for (const d of batchDeltas) {
      if (d.kind === "text") {
        pendingText += d.text;
        queueFlush();
      } else if (d.kind === "thinking") {
        if (thinkStartedAt === 0) thinkStartedAt = Date.now();
        pendingThinking += d.text;
        queueFlush();
      } else if (d.kind === "toolStart") {
        liveTools.set([
          ...liveTools(),
          { id: d.callId || `t${seq++}`, name: d.text, state: "running" },
        ]);
      } else if (d.kind === "toolEnd") {
        liveTools.set(
          liveTools().map((t) =>
            t.id === d.callId ? { ...t, state: d.isError ? "failed" : "done" } : t,
          ),
        );
      } else if (d.kind === "error") {
        freeze("error", d.text);
      } else if (d.kind === "lagged") {
        // 事件积压：不打断，只在状态里提示。
        console.warn(`dropped ${d.text} events`);
      } else if (d.kind === "turnDone") {
        freeze("done");
      }
    }
  };

  // 拉取循环。nextEvents 在无数据时挂起，不会空转。
  let pumping = false;
  const pump = async () => {
    if (pumping) return;
    pumping = true;
    for (;;) {
      try {
        const batchDeltas = await Bridge.nextEvents();
        apply(batchDeltas);
      } catch (e) {
        pumping = false;
        if (liveId()) freeze("error", String(e));
        return;
      }
    }
  };

  const send = async (text?: string) => {
    const body = (text ?? draft()).trim();
    if (!body || running()) return;

    const userId = nextId();
    const assistantId = nextId();

    batch(() => {
      messages.set([...messages(), { id: userId, role: "user", text: body, thinking: "", thinkingOpen: false, thinkingSeconds: null, tools: [], status: "done" }]);
      draft.set("");
      running.set(true);
      liveId.set(assistantId);
      liveText.set("");
      liveThinking.set("");
      liveThinkingOpen.set(false);
      liveTools.set([]);
      liveThinkingSeconds.set(null);
      following.set(true);
    });
    thinkStartedAt = 0;
    pendingText = "";
    pendingThinking = "";

    void pump();

    try {
      await Bridge.send(body);
    } catch (e) {
      if (liveId()) freeze("error", String(e));
      else running.set(false);
    }
  };

  const steer = async () => {
    const body = draft().trim();
    if (!body) return;
    draft.set("");
    messages.update((l) => [
      ...l,
      { id: nextId(), role: "user", text: `（插话）${body}`, thinking: "", thinkingOpen: false, thinkingSeconds: null, tools: [], status: "done" },
    ]);
    try {
      await Bridge.steer(body);
    } catch (e) {
      messages.update((l) => [
        ...l,
        { id: nextId(), role: "assistant", text: "", thinking: "", thinkingOpen: false, thinkingSeconds: null, tools: [], status: "error", error: String(e) },
      ]);
    }
  };

  const stop = async () => {
    try {
      await Bridge.abort();
    } catch {
      // abort 在 run 已结束时返回 NoActiveRun，不算错误。
    }
    if (liveId()) freeze("stopped");
    running.set(false);
  };

  const canSend = () => draft().trim().length > 0 && !running();

  // 消息列表：已完成的 + 正在写的
  const rows = () => {
    const list = messages();
    const id = liveId();
    if (!id) return list;
    const live: Message = {
      id,
      role: "assistant",
      text: liveText(),
      thinking: liveThinking(),
      thinkingOpen: liveThinkingOpen(),
      thinkingSeconds: liveThinkingSeconds(),
      tools: liveTools(),
      status: "streaming",
    };
    return [...list, live];
  };

  const streaming = () => liveId() !== null;
  const empty = () => rows().length === 0;

  const renderMessage = (m: () => Message) => {
    if (m().role === "user") return <UserBubble text={m().text} />;

    const live = m().status === "streaming";
    const hasThinking = m().thinking.length > 0;

    return (
      <View style={{ paddingHorizontal: 16, paddingTop: 8, paddingBottom: 4, gap: 10 }}>
        <AssistantHeader model={modelName()} streaming={live} />

        {hasThinking ? (
          <ThinkingBlock
            text={m().thinking}
            open={m().thinkingOpen}
            seconds={m().thinkingSeconds}
            onToggle={() => {
              if (live) return;
              messages.update((list) =>
                list.map((x) =>
                  x.id === m().id ? { ...x, thinkingOpen: !x.thinkingOpen } : x,
                ),
              );
            }}
          />
        ) : null}

        {m().tools.length > 0 ? (
          <View style={{ gap: 8 }}>
            <Each of={m().tools} key={(t) => t.id}>
              {(t) => <ToolCard name={t().name} state={t().state} />}
            </Each>
          </View>
        ) : null}

        {m().text.length > 0 ? (
          <TextView
            markdown={m().text}
            options={{ streaming: live }}
            selectable
            codeBlockScrollbar={false}
            streamingCaret={live ? <Caret /> : undefined}
            styles={{
              root: { gap: 10, fontSize: 15, lineHeight: 22, color: token("foreground") },
              heading1: { fontSize: 20, lineHeight: 26 },
              heading2: { fontSize: 17, lineHeight: 22 },
              heading3: { fontSize: 15, lineHeight: 22 },
              code: { color: token("foreground") },
              codeBlockCode: { color: token("foreground") },
              link: { color: token("primary") },
            }}
          />
        ) : live ? (
          <View style={{ flexDirection: "row", height: 22, alignItems: "center" }}>
            <Caret />
          </View>
        ) : null}

        {m().status === "error" ? (
          <ErrorRow message={m().error ?? "出错了"} onRetry={() => void send(m().text || "重试")} />
        ) : null}

        {m().status === "stopped" ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 7 }}>
            <Glyph name="stop" size={11} tint={token("muted-foreground")} />
            <Text style={{ fontSize: 12, color: token("muted-foreground") }}>已停止</Text>
          </View>
        ) : null}
      </View>
    );
  };

  const emptyState = (
    <View style={{ flex: 1, justifyContent: "center", paddingHorizontal: 20, paddingVertical: 24, gap: 20 }}>
      <View style={{ alignItems: "center", gap: 10 }}>
        <View
          style={{
            width: 52,
            height: 52,
            borderRadius: 16,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: token("muted"),
            borderWidth: 1,
            borderColor: token("border"),
          }}
        >
          <Glyph name="brain" size={26} tint={token("primary")} />
        </View>
        <Text style={{ fontSize: 21, fontWeight: "600", color: token("foreground") }}>
          有什么可以帮你？
        </Text>
        <Text style={{ fontSize: 14, lineHeight: 20, color: token("muted-foreground"), textAlign: "center" }}>
          本地运行的 rpi agent，模型 {modelName()}
        </Text>
      </View>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 10 }}>
        <Each of={suggestions}>
          {(s) => (
            <View style={{ width: "47%", flexGrow: 1 }}>
              <SuggestionCard
                glyph={s().glyph}
                title={s().title}
                note={s().note}
                onPress={() => void send(s().prompt)}
              />
            </View>
          )}
        </Each>
      </View>
    </View>
  );

  return (
    <View style={{ flex: 1, backgroundColor: token("background") }}>
      {/* 顶栏 */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          paddingHorizontal: 16,
          paddingTop: "env(safe-area-inset-top)",
          paddingBottom: 10,
          borderBottomWidth: 1,
          borderBottomColor: token("border"),
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Glyph name="brain" size={17} tint={token("primary")} />
          <Text style={{ fontSize: 16, fontWeight: "600", color: token("foreground") }}>
            rpi-bot
          </Text>
        </View>
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
            paddingHorizontal: 9,
            paddingVertical: 4,
            borderRadius: 11,
            backgroundColor: token("muted"),
          }}
        >
          {streaming() ? <Spinner size={11} /> : null}
          <Text style={{ fontSize: 11, fontWeight: "500", color: token("muted-foreground") }}>
            {streaming() ? "生成中" : modelName()}
          </Text>
        </View>
      </View>

      {/* 消息区 */}
      <View style={{ flex: 1, paddingBottom: "env(keyboard-inset-height)" }}>
        <If when={!empty()} else={emptyState}>
          <Scroll style={{ flex: 1 }} contentClass="pb-4">
            <Each of={rows()} key={(m) => m.id}>
              {(item) => renderMessage(item)}
            </Each>
          </Scroll>
        </If>

        {/* 回到底部 */}
        <If when={!following()}>
          <View style={{ position: "absolute", right: 16, bottom: 12 }}>
            <View
              onPress={() => following.set(true)}
              role="button"
              accessibilityLabel="回到底部"
              style={{
                width: 38,
                height: 38,
                borderRadius: 19,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: token("card"),
                borderWidth: 1,
                borderColor: token("border"),
              }}
            >
              <Glyph name="arrow-down" size={16} tint={token("foreground")} />
            </View>
          </View>
        </If>
      </View>

      {/* 输入区 */}
      <View
        style={{
          paddingHorizontal: 14,
          paddingTop: 8,
          paddingBottom: 8 + 0,
          gap: 8,
          borderTopWidth: 1,
          borderTopColor: token("border"),
          backgroundColor: token("background"),
        }}
      >
        <View
          style={{
            borderRadius: 22,
            borderCurve: "continuous",
            backgroundColor: token("card"),
            borderWidth: 1,
            borderColor: token("border"),
            padding: 6,
            gap: 4,
          }}
        >
          <Input
            value={draft()}
            onChange={({ value }) => draft.set(value)}
            multiline
            submitBehavior="newline"
            placeholder={running() ? "运行中，可插话…" : "说点什么"}
            onContentSizeChange={({ size }) => inputHeight.set(Math.min(100, Math.max(20, size.height)))}
            style={{
              placeholderColor: token("muted-foreground"),
              caretColor: token("primary"),
              selectionColor: token("primary"),
              height: inputHeight() + 20,
              fontSize: 15,
              lineHeight: 20,
              color: token("foreground"),
              paddingHorizontal: 10,
              paddingVertical: 10,
            }}
          />
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <View style={{ flex: 1 }}>
              <Text style={{ fontSize: 11, color: token("muted-foreground") }}>
                {running() ? "生成中 · 可插话或停止" : modelName()}
              </Text>
            </View>
            <If
              when={running()}
              else={
                <View style={{ pointerEvents: canSend() ? "auto" : "none", opacity: canSend() ? 1 : 0.35 }}>
                  <View
                    onPress={() => void send()}
                    role="button"
                    accessibilityLabel="发送"
                    style={{
                      width: 36,
                      height: 36,
                      borderRadius: 18,
                      alignItems: "center",
                      justifyContent: "center",
                      backgroundColor: token("primary"),
                    }}
                  >
                    <Glyph name="send" size={16} tint={token("primary-foreground")} />
                  </View>
                </View>
              }
            >
              <View
                onPress={() => void steer()}
                role="button"
                accessibilityLabel="插话"
                style={{
                  height: 32,
                  paddingHorizontal: 12,
                  borderRadius: 16,
                  alignItems: "center",
                  justifyContent: "center",
                  backgroundColor: token("secondary"),
                }}
              >
                <Text style={{ fontSize: 12, fontWeight: "600", color: token("secondary-foreground") }}>
                  插话
                </Text>
              </View>
              <View
                onPress={() => void stop()}
                role="button"
                accessibilityLabel="停止"
                style={{
                  width: 36,
                  height: 36,
                  borderRadius: 18,
                  alignItems: "center",
                  justifyContent: "center",
                  backgroundColor: token("foreground"),
                }}
              >
                <Glyph name="stop" size={14} tint={token("background")} />
              </View>
            </If>
          </View>
        </View>
      </View>
    </View>
  );
}

mount(() => (
  <Window id="main">
    <App />
  </Window>
));
