// Agent chat 主界面。
//
// 布局对齐 pibot.space：
//   桌面（宽 >= 760）：左侧 300px 侧边栏（搜索 + Bot 列表 + 底部设置），右侧聊天
//   手机：单栏聊天，左上角按钮开侧边栏抽屉
//
// 数据流：Rust 侧每个 Bot 一个 AgentHarness（DeepSeek）→ AgentEvent →
// bridge channel → Bridge.nextEvents → 这里渲染。
import {
  batch,
  mount,
  Scroll,
  signal,
  Text,
  token,
  View,
  type ViewStyle,
  windowSize,
} from "nsh";
import { Input, TextView } from "nsh/base";
import { Window } from "nsh/desktop";
import {
  Approvals,
  A2ui,
  Bots,
  Bridge,
  Changes,
  Groups,
  Tasks,
  type BotProfile,
  type FileChange,
  type Group,
  type TaskItem,
  type UiDelta,
} from "rpi-bot-native";
import { BotAvatar, BotRow } from "./src/chat/avatar";
import { Glyph } from "./src/chat/glyphs";
import {
  ApprovalCard,
  AssistantHeader,
  Caret,
  FilterChip,
  ModeSwitch,
  UsageBar,
  ErrorRow,
  Spinner,
  SuggestionCard,
  ThinkingBlock,
  ToolCard,
  UserBubble,
} from "./src/chat/parts";
import { GroupEditor } from "./src/chat/group-editor";
import { ChangesPanel } from "./src/chat/changes-panel";
import { TaskPanel } from "./src/chat/task-panel";
import { SettingsScreen } from "./src/chat/settings";
import { A2uiSurface } from "./src/chat/a2ui";
import { a2uiStore, type A2uiAction } from "./src/chat/a2ui-core";

type ToolState = "running" | "done" | "failed";

interface ToolItem {
  id: string;
  name: string;
  state: ToolState;
  /** 参数摘要（运行中）或结果摘要（完成后）。 */
  detail: string;
}

interface Message {
  id: string;
  role: "user" | "assistant";
  /** 群聊里这条是谁说的（bot id）。私聊为空。 */
  speaker?: string;
  text: string;
  thinking: string;
  thinkingOpen: boolean;
  thinkingSeconds: number | null;
  tools: ToolItem[];
  /** 这条回复里被拦下、等用户确认的危险调用。 */
  approvals: ApprovalItem[];
  /** 这条回复里生成的 A2UI 界面（surfaceId），按出现顺序。之后被原地更新的界面仍留在这里。 */
  surfaces: string[];
  status: "streaming" | "done" | "error" | "stopped";
  error?: string;
}

interface ApprovalItem {
  id: string;
  tool: string;
  detail: string;
  reason: string;
  level: string;
  /** 发起这个调用的 Bot。群聊里靠它归属到具体 Bot。 */
  botId: string;
  botName: string;
}

/** 每个 Bot 的会话历史，切回来还在。 */
type Histories = Record<string, Message[]>;

const suggestions = [
  { glyph: "globe" as const, title: "查一下最新资料", note: "联网搜索并总结要点", prompt: "帮我查一下 Rust 1.88 有哪些新特性，用要点总结。" },
  { glyph: "terminal" as const, title: "写段代码", note: "生成并解释实现", prompt: "用 Rust 写一个带超时和重试的 HTTP 请求函数，并解释关键点。" },
  { glyph: "brain" as const, title: "想清楚再答", note: "先推理再给结论", prompt: "一个球拍和一个球共 1.10 元，球拍比球贵 1.00 元，球多少钱？" },
  { glyph: "file" as const, title: "整理成文档", note: "结构化的书面输出", prompt: "把「如何做一次代码评审」整理成一份清单，分准备、评审、跟进三部分。" },
];

const WIDE = 760;

function App() {
  let seq = 0;
  const nextId = () => `m${seq++}`;

  const botList = signal<BotProfile[]>(Bots.list());
  const currentBot = signal(Bridge.currentBot());
  const groupList = signal<Group[]>(Groups.list());
  const groups = (): Group[] => groupList();

  /** 侧边栏列表：群和单聊合成一个数组，用单个 Each 渲染。 */
  type Row =
    | { kind: "header"; id: string; label: string }
    | { kind: "group"; id: string; group: Group }
    | { kind: "bot"; id: string; bot: BotProfile };

  const sidebarRows = (): Row[] => {
    const out: Row[] = [];
    const gs = groups();
    if (gs.length > 0 && filter() !== "recent") {
      for (const g of gs) out.push({ kind: "group", id: `g-${g.id}`, group: g });
    }
    for (const b of filteredBots()) out.push({ kind: "bot", id: `b-${b.id}`, bot: b });
    return out;
  };
  const currentGroup = signal(Bridge.currentGroup());
  /** 群编辑器：`undefined` 关闭，`null` 新建，Group 编辑。 */
  const groupEditor = signal<Group | null | undefined>(undefined);
  /** 任务面板：当前会话的任务列表。 */
  const tasks = signal<TaskItem[]>([]);
  /** 面板是否收起（宽屏时用户手动关掉）。 */
  const tasksHidden = signal(false);
  /** 文件改动列表。 */
  const fileChanges = signal<FileChange[]>([]);
  const changesHidden = signal(false);
  const histories = signal<Histories>({});
  const draft = signal("");
  const modelName = signal(Bridge.modelLabel());
  const running = signal(false);
  const inputHeight = signal(20);
  const following = signal(true);
  const query = signal("");
  /** 侧边栏筛选：all / pending（有待审批）/ recent（今天聊过）。 */
  const filter = signal<"all" | "pending" | "recent">("all");
  /** 执行模式：execute 正常干活，plan 只规划。 */
  const mode = signal(Bridge.mode());
  /** 这一轮的用量统计。 */
  const usage = signal({ requests: 0, input: 0, output: 0, tools: 0, ms: 0 });
  let runStartedAt = 0;
  const drawer = signal(false);
  const settings = signal(false);

  const wide = () => windowSize().width >= WIDE;
  /** 宽屏时把消息和 composer 收进居中的阅读栏。 */
  const column = (): ViewStyle =>
    wide() ? { width: "100%", maxWidth: 820, alignSelf: "center" } : {};

  // 正在写的回复。
  const liveId = signal<string | null>(null);
  const liveText = signal("");
  const liveThinking = signal("");
  const liveThinkingOpen = signal(false);
  const liveThinkingSeconds = signal<number | null>(null);
  const liveTools = signal<ToolItem[]>([]);
  const liveApprovals = signal<ApprovalItem[]>([]);
  /** 这一轮生成的 A2UI 界面。 */
  const liveSurfaces = signal<string[]>([]);
  /** 界面动作失败时留底的信封：那条错误消息上的「重试」重发它，而不是发一句「重试」。 */
  const failedAction = signal<{ id: string; action: A2uiAction } | null>(null);
  const liveSpeaker = signal("");

  let pendingText = "";
  let pendingThinking = "";
  let thinkStartedAt = 0;

  const flush = () => {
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

  /** 当前会话的 key：在群里是群 id，私聊是 bot id。 */
  const sessionKey = () => currentGroup() || currentBot();

  /** 当前会话的消息列表。 */
  const messages = (): Message[] => histories()[sessionKey()] ?? [];

  const setMessages = (list: Message[]) => {
    histories.set({ ...histories(), [sessionKey()]: list });
  };

  const inGroup = () => currentGroup() !== "";
  const groupOf = (id: string): Group | undefined => groupList().find((g) => g.id === id);

  const botOf = (id: string): BotProfile | undefined => botList().find((b) => b.id === id);

  /** 把 live 状态冻结成一条已完成的消息。 */
  /** 把当前 live 内容冻结成一条消息。`speaker` 是群聊里的说话人。 */
  const freezeAs = (status: Message["status"], error: string | undefined, speaker: string) => {
    const text = liveText() + pendingText;
    const thinking = liveThinking() + pendingThinking;
    pendingText = "";
    pendingThinking = "";
    // 只生成了界面、没有文字的一轮，也要落成一条消息。
    if (!text && !thinking && !error && liveSurfaces().length === 0) return;

    const seconds =
      liveThinkingSeconds() ??
      (thinking ? Math.max(1, Math.round((Date.now() - thinkStartedAt) / 1000)) : null);

    const final: Message = {
      id: liveId() || nextId(),
      role: "assistant",
      speaker: speaker || undefined,
      text,
      thinking,
      thinkingOpen: false,
      thinkingSeconds: seconds,
      tools: liveTools().map((t) =>
        t.state === "running" ? { ...t, state: "failed" as ToolState } : t,
      ),
      approvals: liveApprovals(),
      surfaces: liveSurfaces(),
      status,
      error,
    };

    const list = messages();
    const id = liveId();
    const exists = id !== null && list.some((m) => m.id === id);
    setMessages(exists ? list.map((m) => (m.id === id ? final : m)) : [...list, final]);

    liveText.set("");
    liveThinking.set("");
    liveTools.set([]);
    liveApprovals.set([]);
    liveSurfaces.set([]);
    liveThinkingSeconds.set(null);
  };

  /** 群聊里换人说话时，把上一个人的内容落成一条消息。 */
  const freezeSpeaker = (speaker: string, status: Message["status"]) => {
    freezeAs(status, undefined, speaker);
  };

  /** 整轮结束：冻结最后一个人，清 live 状态。 */
  const freeze = (status: Message["status"], error?: string) => {
    freezeAs(status, error, liveSpeaker());
    liveId.set(null);
    liveSpeaker.set("");
    running.set(false);
    if (runStartedAt > 0) {
      usage.update((u) => ({ ...u, ms: Date.now() - runStartedAt }));
      runStartedAt = 0;
    }
  };

  /** 群聊里换人说话时，先把上一个人的内容冻结成一条消息，再把说话人切过去。 */
  const switchSpeaker = (who: string) => {
    if (!who || who === liveSpeaker()) return;
    if (liveSpeaker() && (liveText() || pendingText)) {
      freezeSpeaker(liveSpeaker(), "done");
    }
    liveSpeaker.set(who);
  };

  /**
   * 把一个界面挂进对话：正在生成时挂到当前这条回复上，否则单独成一条消息。
   * 同一个界面在一个会话里只挂一次——之后它原地更新，模型重发 createSurface 也不重复。
   */
  const attachSurface = (surfaceId: string) => {
    if (liveSurfaces().includes(surfaceId)) return;
    if (messages().some((m) => m.surfaces.includes(surfaceId))) return;
    if (running() && liveId() !== null) {
      liveSurfaces.set([...liveSurfaces(), surfaceId]);
      return;
    }
    setMessages([
      ...messages(),
      {
        id: nextId(),
        role: "assistant",
        text: "",
        thinking: "",
        thinkingOpen: false,
        thinkingSeconds: null,
        tools: [],
        approvals: [],
        surfaces: [surfaceId],
        status: "done",
      },
    ]);
  };

  const apply = (deltas: UiDelta[]) => {
    for (const d of deltas) {
      if (d.kind === "text") {
        switchSpeaker(d.speaker || "");
        pendingText += d.text;
        flush();
      } else if (d.kind === "thinking") {
        if (thinkStartedAt === 0) thinkStartedAt = Date.now();
        pendingThinking += d.text;
        flush();
      } else if (d.kind === "toolStart") {
        usage.update((u) => ({ ...u, tools: u.tools + 1 }));
        liveTools.set([
          ...liveTools(),
          { id: d.callId || `t${seq++}`, name: d.text, state: "running", detail: d.detail },
        ]);
      } else if (d.kind === "toolEnd") {
        liveTools.set(
          liveTools().map((t) =>
            t.id === d.callId
              ? {
                  ...t,
                  state: d.isError ? "failed" : "done",
                  // 完成后显示结果摘要，没有就保留参数摘要。
                  detail: d.detail && d.detail.length > 0 ? d.detail : t.detail,
                }
              : t,
          ),
        );
      } else if (d.kind === "speaker") {
        // 群聊里轮到某个 Bot 发言：把当前 live 消息的说话人切过去。
        liveSpeaker.set(d.text);
      } else if (d.kind === "changes") {
        try {
          fileChanges.set(JSON.parse(d.detail) as FileChange[]);
        } catch {
          // 解析失败忽略
        }
      } else if (d.kind === "tasks") {
        try {
          tasks.set(JSON.parse(d.detail) as TaskItem[]);
        } catch {
          // 解析失败就忽略，不影响对话。
        }
      } else if (d.kind === "approval") {
        // detail 是「原因｜命令｜bot_id｜bot_name」。
        const parts = d.detail.split("｜");
        const reason = parts[0] ?? "";
        const cmd = parts[1] ?? "";
        const botId = parts[2] ?? d.speaker ?? "";
        const botName = parts[3] ?? "";
        const item: ApprovalItem = {
          id: d.callId,
          tool: d.text,
          detail: cmd,
          reason,
          level: reason.includes("提权") || reason.includes("删除") ? "high" : "medium",
          botId,
          botName,
        };
        // 同一条不重复入列（模型可能重试同一调用）。
        if (!liveApprovals().some((a) => a.id === item.id)) {
          liveApprovals.set([...liveApprovals(), item]);
        }
      } else if (d.kind === "a2ui") {
        // A2UI 消息：交给内核更新 surface。新界面挂到当前这条回复上；
        // 别的会话的界面只更新数据，等切过去时再显示。
        let msg: unknown = null;
        try {
          msg = JSON.parse(d.detail);
        } catch {
          msg = null;
        }
        if (msg && typeof msg === "object") {
          const res = a2uiStore.apply(d.sessionId, msg);
          if (res.kind === "error") {
            console.warn("[a2ui]", res.error);
          } else if (d.sessionId === sessionKey()) {
            switchSpeaker(d.speaker || "");
            if (res.kind === "createSurface") attachSurface(res.surfaceId);
          }
        }
      } else if (d.kind === "usage") {
        const parts = d.detail.split(",");
        usage.update((u) => ({
          requests: u.requests + Number(d.text || 1),
          input: u.input + Number(parts[0] || 0),
          output: u.output + Number(parts[1] || 0),
          tools: u.tools,
          ms: u.ms,
        }));
      } else if (d.kind === "error") {
        freeze("error", d.text);
      } else if (d.kind === "turnDone") {
        freeze("done");
      }
    }
  };

  let pumping = false;
  const pump = async () => {
    if (pumping) return;
    pumping = true;
    for (;;) {
      try {
        apply(await Bridge.nextEvents());
      } catch (e) {
        pumping = false;
        if (liveId()) freeze("error", String(e));
        return;
      }
    }
  };

  // 事件泵常驻：不用等用户先发消息，Rust 侧主动推上来的东西（比如程序生成的界面）也能到 UI。
  void pump();

  /** 开始一轮：重置 live 状态，接下来这条助手消息用它流式显示。 */
  const beginTurn = () => {
    running.set(true);
    liveId.set(nextId());
    liveText.set("");
    liveThinking.set("");
    liveThinkingOpen.set(false);
    liveTools.set([]);
    liveApprovals.set([]);
    liveSurfaces.set([]);
    liveThinkingSeconds.set(null);
    following.set(true);
    thinkStartedAt = 0;
    pendingText = "";
    pendingThinking = "";
    runStartedAt = Date.now();
    usage.set({ requests: 0, input: 0, output: 0, tools: 0, ms: 0 });
    void pump();
  };

  /**
   * Rust 侧说这一轮结束了，但 UI 只认 turnDone。正常时 turnDone 已经由 pump
   * 送进（AgentEnd → freeze），这里只剩极短时间差；若 pump 失联（settle
   * barrier 扣住 AgentEnd 等）turnDone 永远不来，loading 和光标就永远
   * 挂着——宽限 1.5s 还挂着就强制收尾。
   */
  const settleSoon = () => {
    const sid = liveId();
    if (sid === null || !running()) return;
    setTimeout(() => {
      if (liveId() === sid && running()) freeze("done");
    }, 1500);
  };

  /** 用户在 A2UI 界面上做了操作：显示成一条用户消息，再让生成这个界面的 Bot 接着处理。 */
  const act = async (action: A2uiAction) => {
    if (running()) return;
    setMessages([
      ...messages(),
      {
        id: nextId(),
        role: "user",
        text: action.display,
        thinking: "",
        thinkingOpen: false,
        thinkingSeconds: null,
        tools: [],
        approvals: [],
        surfaces: [],
        status: "done",
      },
    ]);
    beginTurn();
    try {
      await A2ui.action(sessionKey(), JSON.stringify(action.envelope));
    } catch (e) {
      // 留底：冻结出来的那条错误消息的 id 就是 liveId，「重试」时按它找回信封。
      const failedId = liveId();
      if (failedId) failedAction.set({ id: failedId, action });
      if (liveId()) freeze("error", String(e));
      else running.set(false);
      return;
    }
    settleSoon();
  };

  const send = async (text?: string) => {
    const body = (text ?? draft()).trim();
    if (!body || running()) return;

    setMessages([
      ...messages(),
      { id: nextId(), role: "user", text: body, thinking: "", thinkingOpen: false, thinkingSeconds: null, tools: [], approvals: [], surfaces: [], status: "done" },
    ]);
    draft.set("");
    beginTurn();

    try {
      if (inGroup()) await Bridge.sendGroup(body);
      else await Bridge.send(body);
    } catch (e) {
      if (liveId()) freeze("error", String(e));
      else running.set(false);
      return;
    }
    settleSoon();
  };

  /** 错误行的重试：界面动作失败就重发那条动作，普通的一轮失败才发「重试」。 */
  const retry = (messageId: string) => {
    const failed = failedAction();
    if (failed && failed.id === messageId) void act(failed.action);
    else void send("重试");
  };

  const steer = async () => {
    const body = draft().trim();
    if (!body) return;
    draft.set("");
    setMessages([
      ...messages(),
      { id: nextId(), role: "user", text: `（插话）${body}`, thinking: "", thinkingOpen: false, thinkingSeconds: null, tools: [], approvals: [], surfaces: [], status: "done" },
    ]);
    try {
      await Bridge.steer(body);
    } catch (e) {
      setMessages([
        ...messages(),
        { id: nextId(), role: "assistant", text: "", thinking: "", thinkingOpen: false, thinkingSeconds: null, tools: [], approvals: [], surfaces: [], status: "error", error: String(e) },
      ]);
    }
  };

  const stop = async () => {
    try {
      await Bridge.abort();
    } catch {
      // run 已结束时 abort 返回 NoActiveRun，不算错误。
    }
    if (liveId()) freeze("stopped");
    running.set(false);
  };

  const switchBot = (id: string) => {
    if (running()) return;
    Bridge.selectGroup("");
    Bridge.selectBot(id);
    currentGroup.set("");
    currentBot.set(id);
    drawer.set(false);
    following.set(true);
    tasks.set(Tasks.list(id));
    tasksHidden.set(false);
    fileChanges.set(Changes.list(id));
    changesHidden.set(false);
  };

  const switchGroup = (id: string) => {
    if (running()) return;
    Bridge.selectGroup(id);
    currentGroup.set(id);
    drawer.set(false);
    following.set(true);
    tasks.set(Tasks.list(id));
    tasksHidden.set(false);
    fileChanges.set(Changes.list(id));
    changesHidden.set(false);
  };

  const newChat = () => {
    if (running()) return;
    // 真开新会话：丢掉 harness，Bot 不再记得之前说过的话。
    // 群里清全部成员的，私聊只清当前 Bot 的。
    try {
      Bridge.newSession(inGroup() ? "" : currentBot());
    } catch {
      // 清缓存失败不该挡住 UI 重置。
    }
    // 这个会话生成过的界面也一并清掉。
    A2ui.forget(sessionKey());
    a2uiStore.removeSession(sessionKey());
    setMessages([]);
    Tasks.clear(sessionKey());
    Changes.clear(sessionKey());
    tasks.set([]);
    tasksHidden.set(false);
    fileChanges.set([]);
    changesHidden.set(false);
    drawer.set(false);
    following.set(true);
  };

  const canSend = () => draft().trim().length > 0 && !running();

  const rows = (): Message[] => {
    const list = messages();
    const id = liveId();
    if (!id) return list;
    return [
      ...list,
      {
        id,
        role: "assistant",
        speaker: liveSpeaker() || undefined,
        text: liveText(),
        thinking: liveThinking(),
        thinkingOpen: liveThinkingOpen(),
        thinkingSeconds: liveThinkingSeconds(),
        tools: liveTools(),
        approvals: liveApprovals(),
        surfaces: liveSurfaces(),
        status: "streaming",
      },
    ];
  };

  const pendingCount = () => Approvals.pending().length;

  const filteredBots = () => {
    const q = query().trim().toLowerCase();
    let list = botList();
    if (q) {
      list = list.filter(
        (b) => b.name.toLowerCase().includes(q) || b.subtitle.toLowerCase().includes(q),
      );
    }
    if (filter() === "recent") {
      list = list.filter((b) => (histories()[b.id] ?? []).length > 0);
    }
    return list;
  };

  const renderMessage = (m: () => Message) => {
    if (m().role === "user") return <UserBubble text={m().text} />;

    const live = m().status === "streaming";
    // 群聊里按 speaker 取 Bot；私聊用当前 Bot。
    const speakerId = m().speaker;
    const bot = speakerId ? botOf(speakerId) : botOf(currentBot());

    return (
      <View style={{ paddingHorizontal: 16, paddingTop: 8, paddingBottom: 4, gap: 10 }}>
        <AssistantHeader model={bot?.name ?? modelName()} streaming={live} color={bot?.color ?? 0} />

        {m().thinking.length > 0 ? (
          <ThinkingBlock
            text={m().thinking}
            open={m().thinkingOpen}
            seconds={m().thinkingSeconds}
            onToggle={() => {
              if (live) return;
              setMessages(
                messages().map((x) =>
                  x.id === m().id ? { ...x, thinkingOpen: !x.thinkingOpen } : x,
                ),
              );
            }}
          />
        ) : null}

        {m().tools.length > 0 ? (
          <View style={{ gap: 8 }}>
            <Each of={m().tools} key={(t) => t.id}>
              {(t) => <ToolCard name={t().name} state={t().state} detail={t().detail} />}
            </Each>
          </View>
        ) : null}

        {m().approvals.length > 0 ? (
          <View style={{ gap: 8 }}>
            <Each of={m().approvals} key={(a) => a.id}>
              {(a) => (
                <ApprovalCard
                  tool={a().tool}
                  detail={a().detail}
                  reason={a().reason}
                  level={a().level}
                  botName={inGroup() ? a().botName : undefined}
                  botColor={botOf(a().botId)?.color ?? 0}
                  onApprove={() => {
                    // 先把卡片摘掉，再让 Bot 续跑（续跑会推新的流式事件）。
                    const id = a().id;
                    setMessages(
                      messages().map((x) =>
                        x.id === m().id
                          ? { ...x, approvals: x.approvals.filter((y) => y.id !== id) }
                          : x,
                      ),
                    );
                    liveApprovals.set(liveApprovals().filter((y) => y.id !== id));
                    // 批准后自动重试：Rust 侧给那个 Bot 发「已批准，继续」。
                    running.set(true);
                    void pump();
                    Approvals.approve(id)
                      .catch((e) => {
                        setMessages([
                          ...messages(),
                          {
                            id: nextId(),
                            role: "assistant",
                            text: "",
                            thinking: "",
                            thinkingOpen: false,
                            thinkingSeconds: null,
                            tools: [],
                            approvals: [],
                            surfaces: [],
                            status: "error",
                            error: `续跑失败：${e}`,
                          },
                        ]);
                      })
                      .finally(() => running.set(false));
                  }}
                  onDeny={() => {
                    Approvals.deny(a().id);
                    setMessages(
                      messages().map((x) =>
                        x.id === m().id
                          ? { ...x, approvals: x.approvals.filter((y) => y.id !== a().id) }
                          : x,
                      ),
                    );
                    liveApprovals.set(liveApprovals().filter((y) => y.id !== a().id));
                  }}
                />
              )}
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

        {m().surfaces.length > 0 ? (
          <View style={{ gap: 10 }}>
            <Each of={m().surfaces} key={(sid) => sid}>
              {(sid) => (
                // 一轮进行中界面不接受点击（点了会被丢弃），置灰让人看得出来。
                <View style={{ pointerEvents: running() ? "none" : "auto", opacity: running() ? 0.6 : 1 }}>
                  <A2uiSurface
                    sessionId={sessionKey()}
                    surfaceId={sid()}
                    onAction={(a) => void act(a)}
                  />
                </View>
              )}
            </Each>
          </View>
        ) : null}

        {m().status === "error" ? (
          <ErrorRow message={m().error ?? "出错了"} onRetry={() => retry(m().id)} />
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

  const emptyState = () => (
    <View style={{ ...column(), flex: 1, justifyContent: "center", paddingHorizontal: 20, paddingVertical: 24, gap: 20 }}>
      <View style={{ alignItems: "center", gap: 10 }}>
        <BotAvatar
          color={inGroup() ? (groupOf(currentGroup())?.color ?? 0) : (botOf(currentBot())?.color ?? 0)}
          size={56}
        />
        <Text style={{ fontSize: 21, fontWeight: "600", color: token("foreground") }}>
          {inGroup()
            ? (groupOf(currentGroup())?.name ?? "群聊")
            : (botOf(currentBot())?.name ?? "有什么可以帮你？")}
        </Text>
        <Text style={{ fontSize: 14, lineHeight: 20, color: token("muted-foreground"), textAlign: "center" }}>
          {inGroup()
            ? `成员：${groupOf(currentGroup())?.botIds.map((id) => botOf(id)?.name ?? id).join("、") ?? ""}`
            : (botOf(currentBot())?.subtitle ?? "本地运行的 rpi agent")}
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

  /** 侧边栏内容，桌面固定、手机抽屉复用。 */
  const sidebar = () => (
    <View
      style={{
        width: wide() ? 300 : "86%",
        height: "100%",
        backgroundColor: token("background"),
        borderRightWidth: wide() ? 1 : 0,
        borderRightColor: token("border"),
        paddingTop: "env(safe-area-inset-top)",
        paddingBottom: "env(safe-area-inset-bottom)",
      }}
    >
      {/* 顶部：标题 + 新建 */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          paddingHorizontal: 14,
          paddingTop: 10,
          paddingBottom: 8,
        }}
      >
        <Text style={{ flex: 1, fontSize: 17, fontWeight: "700", color: token("foreground") }}>
          rpi-bot
        </Text>
        <View
          onPress={newChat}
          role="button"
          accessibilityLabel="新对话"
          style={{ width: 30, height: 30, alignItems: "center", justifyContent: "center" }}
        >
          <Glyph name="plus" size={18} tint={token("foreground")} />
        </View>
        <View
          onPress={() => groupEditor.set(null)}
          role="button"
          accessibilityLabel="新建群"
          style={{
            width: 30,
            height: 30,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Glyph name="brain" size={17} tint={token("foreground")} />
        </View>
      </View>

      {/* 搜索 */}
      <View style={{ paddingHorizontal: 12, paddingBottom: 8 }}>
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 7,
            height: 34,
            paddingHorizontal: 10,
            borderRadius: 10,
            backgroundColor: token("muted"),
          }}
        >
          <Glyph name="globe" size={13} tint={token("muted-foreground")} />
          <Input
            value={query()}
            onChange={({ value }) => query.set(value)}
            placeholder="搜索"
            style={{
              flex: 1,
              fontSize: 13.5,
              color: token("foreground"),
              placeholderColor: token("muted-foreground"),
            }}
          />
        </View>
      </View>

      {/* 筛选 chip */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
          paddingHorizontal: 10,
          paddingBottom: 8,
        }}
      >
        <FilterChip
          label="待办"
          count={pendingCount()}
          tone="warn"
          active={filter() === "pending"}
          onPress={() => filter.set(filter() === "pending" ? "all" : "pending")}
        />
        <FilterChip
          label="聊过"
          active={filter() === "recent"}
          onPress={() => filter.set(filter() === "recent" ? "all" : "recent")}
        />
        <FilterChip
          label="全部"
          active={filter() === "all"}
          onPress={() => filter.set("all")}
        />
      </View>

      <Scroll style={{ flex: 1 }} contentClass="px-2 pb-2">
        <View>
          <Each of={groups()} key={(g) => "g" + g.id}>
            {(item) => {
              const g = item();
              return (
                <BotRow
                  name={g.name}
                  subtitle={g.botIds.map((id) => botOf(id)?.name ?? id).join("、")}
                  color={g.color}
                  selected={g.id === currentGroup()}
                  onPress={() => switchGroup(g.id)}
                  onEdit={() => groupEditor.set(g)}
                />
              );
            }}
          </Each>
          <Each of={filteredBots()} key={(b) => "b" + b.id}>
            {(item) => {
              const b = item();
              return (
                <BotRow
                  name={b.name}
                  subtitle={
                    b.id === currentBot() && pendingCount() > 0 ? "等你处理" : b.subtitle
                  }
                  color={b.color}
                  selected={!inGroup() && b.id === currentBot()}
                  onPress={() => switchBot(b.id)}
                />
              );
            }}
          </Each>
        </View>
      </Scroll>

      {/* 底部设置 */}
      <View style={{ padding: 10, borderTopWidth: 1, borderTopColor: token("border") }}>
        <View
          onPress={() => {
            settings.set(true);
            drawer.set(false);
          }}
          role="button"
          accessibilityLabel="设置"
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 10,
            paddingHorizontal: 10,
            paddingVertical: 9,
            borderRadius: 12,
            backgroundColor: token("muted"),
          }}
        >
          <View
            style={{
              width: 30,
              height: 30,
              borderRadius: 9,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: token("primary"),
            }}
          >
            <Glyph name="brain" size={15} tint={token("primary-foreground")} />
          </View>
          <View style={{ flex: 1, gap: 1 }}>
            <Text style={{ fontSize: 13.5, fontWeight: "600", color: token("foreground") }}>
              设置
            </Text>
            <Text style={{ fontSize: 11.5, color: token("muted-foreground") }}>
              模型 · Bot · 关于
            </Text>
          </View>
          <View style={{ transform: "rotate(-90deg)" }}>
            <Glyph name="caret-down" size={13} tint={token("muted-foreground")} />
          </View>
        </View>
      </View>
    </View>
  );

  /** 聊天区。 */
  const chat = () => (
    <View style={{ flex: 1, backgroundColor: token("background") }}>
      {/* 顶栏 */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 10,
          paddingHorizontal: 14,
          paddingTop: "env(safe-area-inset-top)",
          paddingBottom: 10,
          borderBottomWidth: 1,
          borderBottomColor: token("border"),
        }}
      >
        <If when={!wide()}>
          <View
            onPress={() => drawer.set(true)}
            role="button"
            accessibilityLabel="打开 Bot 列表"
            style={{ width: 30, height: 30, alignItems: "center", justifyContent: "center" }}
          >
            <BotAvatar color={botOf(currentBot())?.color ?? 0} size={26} />
          </View>
        </If>
        <View style={{ flex: 1, gap: 1 }}>
          <Text style={{ fontSize: 15.5, fontWeight: "600", color: token("foreground") }}>
            {inGroup()
              ? (groupOf(currentGroup())?.name ?? "群聊")
              : (botOf(currentBot())?.name ?? "rpi-bot")}
          </Text>
          <Text style={{ fontSize: 11.5, color: token("muted-foreground") }}>
            {inGroup()
              ? (groupOf(currentGroup())?.botIds
                  .map((id) => botOf(id)?.name ?? id)
                  .join("、") ?? "")
              : (botOf(currentBot())?.subtitle ?? modelName())}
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
          {running() ? <Spinner size={11} /> : null}
          <Text style={{ fontSize: 11, fontWeight: "500", color: token("muted-foreground") }}>
            {running() ? "生成中" : modelName()}
          </Text>
        </View>
      </View>

      {/* 窄屏任务进度 */}
      <If when={!wide() && tasks().length > 0}>
        <TaskPanel tasks={tasks()} compact grouped={inGroup()} />
      </If>

      {/* 消息区 */}
      <View style={{ flex: 1, paddingBottom: "env(keyboard-inset-height)" }}>
        <If when={rows().length > 0} else={emptyState()}>
          <Scroll style={{ flex: 1 }} contentClass="pt-2 pb-4">
            <View style={column()}>
              <Each of={rows()} key={(m) => m.id}>
                {(item) => renderMessage(item)}
              </Each>
            </View>
          </Scroll>
        </If>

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

      {/* composer */}
      <View
        style={{
          paddingHorizontal: 14,
          paddingTop: 8,
          paddingBottom: 8,
          gap: 8,
          borderTopWidth: 1,
          borderTopColor: token("border"),
          backgroundColor: token("background"),
        }}
      >
        <View style={column()}>
          <ModeSwitch
            mode={mode()}
            onChange={(m) => {
              Bridge.setMode(m);
              mode.set(m);
            }}
          />
        </View>

        <If when={usage().requests > 0}>
          <View style={column()}>
            <UsageBar
              requests={usage().requests}
              input={usage().input}
              output={usage().output}
              tools={usage().tools}
              ms={usage().ms}
            />
          </View>
        </If>

        <View
          style={{
            ...column(),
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
            placeholder={running() ? "运行中，可插话…" : inGroup() ? `在「${groupOf(currentGroup())?.name ?? "群聊"}」里说点什么` : `给 ${botOf(currentBot())?.name ?? "Bot"} 发消息`}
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

  return (
    <View style={{ flex: 1, flexDirection: "row", backgroundColor: token("background") }}>
      <If
        when={settings()}
        else={
          <>
            <If when={wide()}>{sidebar()}</If>
            {chat()}
            <If when={wide() && !tasksHidden() && tasks().length > 0}>
              <TaskPanel tasks={tasks()} grouped={inGroup()} onClose={() => tasksHidden.set(true)} />
            </If>
            <If when={wide() && !changesHidden() && fileChanges().length > 0}>
              <ChangesPanel
                sessionId={sessionKey()}
                changes={fileChanges()}
                onClose={() => changesHidden.set(true)}
              />
            </If>
            <If when={!wide() && drawer()}>
              <View
                style={{
                  position: "absolute",
                  top: 0,
                  left: 0,
                  right: 0,
                  bottom: 0,
                  backgroundColor: "rgba(0,0,0,0.35)",
                }}
                onPress={() => drawer.set(false)}
              />
              <View style={{ position: "absolute", top: 0, left: 0, bottom: 0 }}>
                {sidebar()}
              </View>
            </If>
          </>
        }
      >
        <SettingsScreen
          wide={wide()}
          onClose={() => {
            settings.set(false);
            botList.set(Bots.list());
            currentBot.set(Bridge.currentBot());
          }}
        />
      </If>

      <If when={groupEditor() !== undefined}>
        <GroupEditor
          bots={botList()}
          editing={groupEditor() ?? null}
          onClose={() => groupEditor.set(undefined)}
          onSaved={() => {
            groupEditor.set(undefined);
            groupList.set(Groups.list());
          }}
        />
      </If>
    </View>
  );
}

mount(() => (
  <Window id="main">
    <App />
  </Window>
));
