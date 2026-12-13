// 设置页：全页布局 + 分段标签 + 卡片网格，对齐 pibot.space 的「连接」页。
//
// 五段：Bot / 模型 / MCP / 记忆 / 权限。
// 每段是一组卡片，不是滚动列表——宽屏时两列，窄屏一列。
import { Scroll, signal, Text, token, View } from "nsh";
import { Combobox, Input, type SelectItem } from "nsh/base";
import {
  Bots,
  Bridge,
  Mcp,
  Memories,
  Models,
  Permissions,
  type BotProfile,
  type Rules,
  type McpServerInfo,
  type MemoryItem,
  type ModelOption,
} from "rpi-bot-native";
import { botColor, BotAvatar } from "./avatar";
import { Glyph } from "./glyphs";

type Tab = "bots" | "models" | "mcp" | "memory" | "permissions";

const tabs: { id: Tab; label: string }[] = [
  { id: "bots", label: "Bot" },
  { id: "models", label: "模型" },
  { id: "mcp", label: "MCP" },
  { id: "memory", label: "记忆" },
  { id: "permissions", label: "权限" },
];

/** 分段控件：一个胶囊，选中项白底。 */
function Segmented(props: {
  items: { id: string; label: string; count?: number }[];
  value: string;
  onChange: (id: string) => void;
}) {
  // 故意不用 Each：Each 的行只对 item() 响应，父组件的 props.value
  // 变化不会重算行内的 on，选中态会永远停在初始项上。
  // 固定几项直接 map，tab 变化整行重渲染。
  return (
    <View
      style={{
        flexDirection: "row",
        gap: 2,
        padding: 3,
        borderRadius: 12,
        backgroundColor: token("muted"),
      }}
    >
      {props.items.map((it) => {
        const on = props.value === it.id;
        return (
          <View
            onPress={() => props.onChange(it.id)}
            role="tab"
            accessibilityLabel={it.label}
            accessibilityState={{ selected: on }}
            style={{
              flex: 1,
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "center",
              gap: 5,
              height: 32,
              borderRadius: 9,
              // 选中：主题色的浅底 + 主题色文字，和未选中拉开差距
              // （muted 轨道上的 background 底色几乎看不出区别）。
              backgroundColor: on ? token("secondary") : "transparent",
            }}
          >
            <Text
              style={{
                fontSize: 13,
                fontWeight: on ? "700" : "500",
                color: on ? token("primary") : token("muted-foreground"),
              }}
            >
              {it.label}
            </Text>
            {it.count !== undefined && it.count > 0 ? (
              <View
                style={{
                  paddingHorizontal: 5,
                  paddingVertical: 1,
                  borderRadius: 7,
                  backgroundColor: on ? token("primary") : token("border"),
                }}
              >
                <Text
                  style={{
                    fontSize: 10.5,
                    fontWeight: "600",
                    color: on ? token("primary-foreground") : token("muted-foreground"),
                  }}
                >
                  {it.count}
                </Text>
              </View>
            ) : null}
          </View>
        );
      })}
    </View>
  );
}

/** 一张卡片：图标 + 标题 + 说明 + 右侧动作。 */
function Card(props: {
  color?: string;
  glyph?: "brain" | "globe" | "terminal" | "file" | "check";
  title: string;
  note: string;
  badge?: string;
  badgeTone?: "on" | "off";
  action?: string;
  onAction?: () => void;
  onPress?: () => void;
  children?: any;
}) {
  return (
    <View
      onPress={props.onPress}
      role={props.onPress ? "button" : undefined}
      accessibilityLabel={props.title}
      style={{
        flexGrow: 1,
        flexBasis: 320,
        maxWidth: 480,
        borderRadius: 14,
        borderCurve: "continuous",
        backgroundColor: token("card"),
        borderWidth: 1,
        borderColor: token("border"),
        padding: 14,
        gap: 10,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 11 }}>
        <View
          style={{
            width: 34,
            height: 34,
            borderRadius: 10,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: props.color ?? token("primary"),
          }}
        >
          <Glyph name={props.glyph ?? "brain"} size={17} tint="#FFFFFF" />
        </View>
        <View style={{ flex: 1, gap: 2 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 7 }}>
            <Text style={{ fontSize: 14.5, fontWeight: "600", color: token("foreground") }}>
              {props.title}
            </Text>
            {props.badge ? (
              <View
                style={{
                  paddingHorizontal: 7,
                  paddingVertical: 2,
                  borderRadius: 8,
                  backgroundColor:
                    props.badgeTone === "on" ? "rgba(34,197,94,0.14)" : token("muted"),
                }}
              >
                <Text
                  style={{
                    fontSize: 10.5,
                    color: props.badgeTone === "on" ? "#16A34A" : token("muted-foreground"),
                  }}
                >
                  {props.badge}
                </Text>
              </View>
            ) : null}
          </View>
          <Text
            style={{ fontSize: 12.5, color: token("muted-foreground"), numberOfLines: 2 }}
          >
            {props.note}
          </Text>
        </View>
      </View>

      {props.children}

      {props.action ? (
        <View style={{ flexDirection: "row", justifyContent: "flex-end" }}>
          <View
            onPress={props.onAction}
            role="button"
            accessibilityLabel={props.action}
            style={{
              height: 30,
              paddingHorizontal: 13,
              borderRadius: 15,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: token("muted"),
            }}
          >
            <Text style={{ fontSize: 12.5, fontWeight: "500", color: token("foreground") }}>
              {props.action}
            </Text>
          </View>
        </View>
      ) : null}
    </View>
  );
}

/** 一个配色圆点。 */
function ColorSwatch(props: {
  index: number;
  current: number;
  onPick: (i: number) => void;
}) {
  const picked = props.current === props.index;
  return (
    <View
      onPress={() => props.onPick(props.index)}
      role="button"
      accessibilityLabel={`配色 ${props.index + 1}`}
      accessibilityState={{ selected: picked }}
      // 圆点本身 28pt，外面套 36pt 的点击区，手指更容易命中。
      style={{
        width: 36,
        height: 36,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <View
        style={{
          width: 28,
          height: 28,
          borderRadius: 14,
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: botColor(props.index),
          borderWidth: picked ? 2.5 : 0,
          borderColor: token("foreground"),
        }}
      >
        {picked ? <Glyph name="check" size={12} tint="#FFFFFF" /> : null}
      </View>
    </View>
  );
}

/** 卡片网格：宽屏两列，窄屏一列。 */
function Grid(props: { children: any }) {
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 12 }}>
      {props.children}
    </View>
  );
}

/** 设置页。 */
export function SettingsScreen(props: { onClose: () => void; wide: boolean }) {
  const tab = signal<Tab>("bots");

  const bots = signal<BotProfile[]>(Bots.list());
  const current = signal(Bridge.currentBot());
  const allModels = signal<ModelOption[]>(Models.list());
  const mcpServers = signal<McpServerInfo[]>([]);
  const memories = signal<MemoryItem[]>(Memories.list());
  const rules = signal<Rules>(Permissions.list());
  const draftRule = signal("");
  const draftEffect = signal<"allow" | "deny">("allow");

  // Bot 编辑
  const editing = signal<BotProfile | null>(null);
  const creating = signal(false);
  const draftName = signal("");
  const draftSubtitle = signal("");
  const draftPrompt = signal("");
  const draftColor = signal(0);
  const draftModel = signal("");
  const error = signal("");

  // 记忆编辑
  const editingMemory = signal<string | null>(null);
  const draftMemory = signal("");

  // MCP 编辑：`null` 关闭，`""` 新建，其他是正在编辑的 server 名。
  const mcpEditing = signal<string | null>(null);
  const mcpName = signal("");
  const mcpCommand = signal("");
  const mcpArgs = signal("");
  const mcpEnv = signal("");
  const mcpUrl = signal("");
  const mcpHeaders = signal("");
  const mcpDisabled = signal(false);
  /** 新建时选的类型：stdio（本地命令）或 http（远程服务）。 */
  const mcpKind = signal<"stdio" | "http">("stdio");
  /** 展开了工具列表的 server。 */
  const mcpOpen = signal<string | null>(null);
  /** 各 server 的工具名，按需拉。 */
  const mcpTools = signal<Record<string, string[]>>({});

  const refreshMcp = () => mcpServers.set(Mcp.servers());
  refreshMcp();

  /** 打开「添加 MCP server」。 */
  const beginMcpCreate = (kind: "stdio" | "http") => {
    mcpEditing.set("");
    mcpName.set("");
    mcpKind.set(kind);
    mcpCommand.set(kind === "stdio" ? "npx" : "");
    mcpArgs.set(kind === "stdio" ? "-y" : "");
    mcpEnv.set("");
    mcpUrl.set("");
    mcpHeaders.set("");
    mcpDisabled.set(false);
    error.set("");
  };

  /** 打开某个 server 的编辑，回填它当前的配置。 */
  const beginMcpEdit = (name: string) => {
    mcpEditing.set(name);
    mcpName.set(name);
    error.set("");
    try {
      const cfg = Mcp.config(name);
      if (cfg) {
        const isHttp = cfg.url.length > 0;
        mcpKind.set(isHttp ? "http" : "stdio");
        mcpCommand.set(cfg.command);
        mcpArgs.set(cfg.args);
        mcpEnv.set(cfg.env);
        mcpUrl.set(cfg.url);
        mcpHeaders.set(cfg.headers);
        mcpDisabled.set(cfg.disabled);
        // 不是本 app 配置的（不在 ~/.rpi/agent/mcp.json 里），
        // 改不了——提示用户去原文件改。
        if (!cfg.owned) {
          error.set(`${name} 来自别的配置文件，只能看不能改。`);
        }
      } else {
        mcpKind.set("stdio");
        mcpCommand.set("");
        mcpArgs.set("");
        mcpEnv.set("");
        mcpUrl.set("");
        mcpHeaders.set("");
        mcpDisabled.set(false);
      }
    } catch (e) {
      error.set(String(e));
      mcpCommand.set("");
      mcpArgs.set("");
      mcpEnv.set("");
      mcpUrl.set("");
      mcpHeaders.set("");
      mcpDisabled.set(false);
    }
  };

  /** 保存 MCP server：按类型走 stdio 或 http 的保存路径。 */
  const saveMcp = () => {
    try {
      if (mcpKind() === "http") {
        const headers = mcpHeaders()
          .split("\n")
          .map((x) => x.trim())
          .filter((x) => x.length > 0);
        Mcp.upsertHttp(mcpName(), mcpUrl(), headers, mcpDisabled());
      } else {
        const args = mcpArgs()
          .split("\n")
          .map((x) => x.trim())
          .filter((x) => x.length > 0);
        const env = mcpEnv()
          .split("\n")
          .map((x) => x.trim())
          .filter((x) => x.length > 0);
        Mcp.upsert(mcpName(), mcpCommand(), args, env);
      }
      refreshMcp();
      mcpEditing.set(null);
      error.set("");
    } catch (e) {
      error.set(String(e));
    }
  };

  /** 展开/收起某个 server 的工具列表。 */
  const toggleMcpTools = (name: string) => {
    if (mcpOpen() === name) {
      mcpOpen.set(null);
      return;
    }
    mcpOpen.set(name);
    try {
      const list = Mcp.tools(name);
      mcpTools.set({ ...mcpTools(), [name]: list });
    } catch {
      mcpTools.set({ ...mcpTools(), [name]: [] });
    }
  };

  /** 模型下拉的选项：默认 + 全部模型，按 provider 分组。 */
  const modelItems = (): SelectItem[] => {
    const items: SelectItem[] = [
      { value: "", title: `默认（${Models.defaultLabel()}）`, group: "默认" },
    ];
    for (const m of allModels()) {
      items.push({
        value: m.id,
        title: m.label,
        group: m.provider,
      });
    }
    return items;
  };

  const beginEdit = (b: BotProfile) => {
    editing.set(b);
    creating.set(false);
    draftName.set(b.name);
    draftSubtitle.set(b.subtitle);
    draftPrompt.set(b.systemPrompt);
    draftColor.set(b.color);
    draftModel.set(b.modelId);
    error.set("");
  };

  const beginCreate = () => {
    editing.set(null);
    creating.set(true);
    draftName.set("");
    draftSubtitle.set("");
    draftPrompt.set("");
    draftModel.set("");
    const used = new Set(bots().map((b) => b.color));
    let c = 0;
    while (c < 8 && used.has(c)) c++;
    draftColor.set(c % 8);
    error.set("");
  };

  const save = () => {
    console.log("[save] draft =", JSON.stringify({
      name: draftName(), subtitle: draftSubtitle(), color: draftColor(),
      model: draftModel(), creating: creating(),
      editingId: editing()?.id ?? null,
    }));
    try {
      if (creating()) {
        Bots.create(draftName(), draftSubtitle(), draftPrompt(), draftColor(), draftModel());
      } else {
        const b = editing();
        if (!b) return;
        Bots.update(b.id, draftName(), draftSubtitle(), draftPrompt(), draftColor(), draftModel());
      }
      bots.set(Bots.list());
      editing.set(null);
      creating.set(false);
      error.set("");
    } catch (e) {
      error.set(String(e));
    }
  };

  const removeBot = (b: BotProfile) => {
    try {
      Bots.remove(b.id);
      const next = Bots.list();
      bots.set(next);
      if (current() === b.id && next.length > 0) {
        Bridge.selectBot(next[0].id);
        current.set(next[0].id);
      }
      editing.set(null);
    } catch (e) {
      error.set(String(e));
    }
  };

  const editorOpen = () => editing() !== null || creating();

  return (
    <View style={{ flex: 1, backgroundColor: token("background") }}>
      {/* 顶栏 */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 10,
          paddingHorizontal: 18,
          paddingTop: "env(safe-area-inset-top)",
          paddingBottom: 12,
        }}
      >
        <View
          onPress={props.onClose}
          role="button"
          accessibilityLabel="返回"
          style={{
            width: 32,
            height: 32,
            borderRadius: 16,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <View style={{ transform: "rotate(90deg)" }}>
            <Glyph name="caret-down" size={18} tint={token("foreground")} />
          </View>
        </View>
        <Text style={{ flex: 1, fontSize: 18, fontWeight: "600", color: token("foreground") }}>
          设置
        </Text>
        <If when={tab() === "bots"}>
          <View
            onPress={beginCreate}
            role="button"
            accessibilityLabel="新建 Bot"
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
              height: 32,
              paddingHorizontal: 14,
              borderRadius: 16,
              backgroundColor: token("primary"),
            }}
          >
            <Glyph name="plus" size={13} tint={token("primary-foreground")} />
            <Text
              style={{ fontSize: 13, fontWeight: "600", color: token("primary-foreground") }}
            >
              新建
            </Text>
          </View>
        </If>
      </View>

      {/* 分段标签 */}
      <View style={{ paddingHorizontal: 18, paddingBottom: 14 }}>
        <Segmented
          items={tabs.map((t) => ({
            id: t.id,
            label: t.label,
            count:
              t.id === "bots"
                ? bots().length
                : t.id === "models"
                  ? allModels().length
                  : t.id === "mcp"
                    ? mcpServers().length
                    : memories().length,
          }))}
          value={tab()}
          onChange={(id) => tab.set(id as Tab)}
        />
      </View>

      <Scroll style={{ flex: 1 }} contentClass="px-5 pb-6">
        {/* Bot */}
        <If when={tab() === "bots"}>
          <Grid>
            <Each of={bots()} key={(b) => b.id}>
              {(item) => {
                const b = item();
                const modelLabel = b.modelId
                  ? (allModels().find((m) => m.id === b.modelId)?.label ?? b.modelId)
                  : `默认（${Models.defaultLabel()}）`;
                return (
                  <Card
                    color={botColor(b.color)}
                    glyph="brain"
                    title={b.name}
                    note={b.subtitle}
                    badge={modelLabel}
                    onPress={() => beginEdit(b)}
                    action="编辑"
                    onAction={() => beginEdit(b)}
                  />
                );
              }}
            </Each>
          </Grid>
        </If>

        {/* 模型 */}
        <If when={tab() === "models"}>
          <View style={{ gap: 10 }}>
            <Text style={{ fontSize: 12.5, color: token("muted-foreground") }}>
              来自 ~/.rpi/agent/models.json。每个 Bot 可以在自己的设置里选一个。
            </Text>
            <Grid>
              <Each of={allModels()} key={(m) => m.id}>
                {(item) => {
                  const m = item();
                  const usedBy = bots().filter((b) => b.modelId === m.id).length;
                  return (
                    <Card
                      color={token("primary")}
                      glyph="globe"
                      title={m.label}
                      note={`${m.provider}${m.context > 0 ? ` · ${Math.round(m.context / 1000)}K` : ""}`}
                      badge={usedBy > 0 ? `${usedBy} 个 Bot 在用` : undefined}
                      badgeTone={usedBy > 0 ? "on" : "off"}
                    />
                  );
                }}
              </Each>
            </Grid>
          </View>
        </If>

        {/* MCP */}
        <If when={tab() === "mcp"}>
          <View style={{ gap: 10 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
              <Text style={{ flex: 1, fontSize: 12.5, color: token("muted-foreground") }}>
                增删改写 ~/.rpi/agent/mcp.json（rpi 本地配置，与 rpi 命令行共用）。
                连上后它的工具会出现在 Bot 的工具列表里。
              </Text>
              <View
                onPress={() => beginMcpCreate("stdio")}
                role="button"
                accessibilityLabel="添加 MCP server"
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 5,
                  height: 30,
                  paddingHorizontal: 12,
                  borderRadius: 15,
                  backgroundColor: token("primary"),
                }}
              >
                <Glyph name="plus" size={12} tint={token("primary-foreground")} />
                <Text
                  style={{ fontSize: 12.5, fontWeight: "600", color: token("primary-foreground") }}
                >
                  添加
                </Text>
              </View>
            </View>

            <If
              when={mcpServers().length > 0}
              else={
                <Grid>
                  <Card
                    color={token("muted-foreground")}
                    glyph="terminal"
                    title="还没有 MCP server"
                    note="点右上「添加」接一个外部工具服务"
                  />
                </Grid>
              }
            >
              <Grid>
                <Each of={mcpServers()} key={(s) => s.name}>
                  {(item) => {
                    const s = item();
                    const open = mcpOpen() === s.name;
                    const tools = mcpTools()[s.name] ?? [];
                    return (
                      <Card
                        color={s.disabled ? "#F59F00" : s.connected ? "#12B886" : token("muted-foreground")}
                        glyph={s.remote ? "globe" : "terminal"}
                        title={s.name}
                        note={
                          s.disabled
                            ? "已停用，不连接"
                            : s.connected
                              ? `${s.toolCount} 个工具可用`
                              : s.remote
                                ? "远程服务，未连接（下次建会话时重试）"
                                : "未连接（下次建会话时重试）"
                        }
                        badge={s.disabled ? "已停用" : s.remote ? "远程" : s.connected ? "已连接" : "未连接"}
                        badgeTone={s.disabled ? "off" : s.connected ? "on" : "off"}
                        action={open ? "收起" : "工具"}
                        onAction={() => toggleMcpTools(s.name)}
                      >
                        <View style={{ flexDirection: "row", gap: 6 }}>
                          <View
                            onPress={() => beginMcpEdit(s.name)}
                            role="button"
                            accessibilityLabel={`编辑 ${s.name}`}
                            style={{
                              height: 26,
                              paddingHorizontal: 10,
                              borderRadius: 13,
                              alignItems: "center",
                              justifyContent: "center",
                              backgroundColor: token("muted"),
                            }}
                          >
                            <Text style={{ fontSize: 11.5, color: token("foreground") }}>
                              编辑
                            </Text>
                          </View>
                          <If when={(() => { try { return Mcp.config(s.name)?.owned ?? false; } catch { return false; } })()}>
                          <View
                            onPress={() => {
                              try {
                                Mcp.remove(s.name);
                                refreshMcp();
                                error.set("");
                              } catch (e) {
                                error.set(String(e));
                              }
                            }}
                            role="button"
                            accessibilityLabel={`删除 ${s.name}`}
                            style={{
                              height: 26,
                              paddingHorizontal: 10,
                              borderRadius: 13,
                              alignItems: "center",
                              justifyContent: "center",
                              backgroundColor: token("muted"),
                            }}
                          >
                            <Text style={{ fontSize: 11.5, color: token("destructive") }}>
                              删除
                            </Text>
                          </View>
                          </If>
                        </View>

                        <If when={open}>
                          <View
                            style={{
                              borderRadius: 8,
                              backgroundColor: token("muted"),
                              padding: 8,
                              gap: 3,
                            }}
                          >
                            <If
                              when={tools.length > 0}
                              else={
                                <Text style={{ fontSize: 11.5, color: token("muted-foreground") }}>
                                  还没有连上，看不到工具列表。
                                </Text>
                              }
                            >
                              <Each of={tools} key={(t) => t}>
                                {(t) => (
                                  <Text
                                    style={{
                                      fontSize: 11.5,
                                      fontFamily: "monospace",
                                      color: token("foreground"),
                                    }}
                                  >
                                    {t()}
                                  </Text>
                                )}
                              </Each>
                            </If>
                          </View>
                        </If>
                      </Card>
                    );
                  }}
                </Each>
              </Grid>
            </If>
          </View>
        </If>

        {/* 记忆 */}
        <If when={tab() === "memory"}>
          <View style={{ gap: 10 }}>
            <Text style={{ fontSize: 12.5, color: token("muted-foreground") }}>
              三层：用户（跨 Bot 共享）、Bot（角色经验）、项目（群或项目）。
              Bot 会在对话里自己记，你也可以在这里改和删。
            </Text>
            <If
              when={memories().length > 0}
              else={
                <Grid>
                  <Card
                    color={token("muted-foreground")}
                    glyph="file"
                    title="还没有记忆"
                    note="Bot 会在对话中记下要紧的事"
                  />
                </Grid>
              }
            >
              <Grid>
                <Each of={memories()} key={(m) => m.id}>
                  {(item) => {
                    const m = item();
                    const isEditing = editingMemory() === m.id;
                    const scopeLabel =
                      m.scope === "user" ? "用户" : m.scope === "bot" ? "Bot" : "项目";
                    return (
                      <Card
                        color={
                          m.scope === "user"
                            ? "#7C5CFF"
                            : m.scope === "bot"
                              ? "#2E7BF6"
                              : "#12B886"
                        }
                        glyph="file"
                        title={scopeLabel}
                        note={m.owner || "全局"}
                        action={isEditing ? "取消" : "编辑"}
                        onAction={() => {
                          editingMemory.set(isEditing ? null : m.id);
                          draftMemory.set(m.text);
                        }}
                      >
                        <If
                          when={isEditing}
                          else={
                            <Text
                              style={{
                                fontSize: 13.5,
                                lineHeight: 19,
                                color: token("foreground"),
                              }}
                            >
                              {m.text}
                            </Text>
                          }
                        >
                          <View style={{ gap: 6 }}>
                            <Input
                              value={draftMemory()}
                              onChange={({ value }) => draftMemory.set(value)}
                              multiline
                              style={{
                                height: 64,
                                fontSize: 13.5,
                                lineHeight: 19,
                                color: token("foreground"),
                                paddingHorizontal: 9,
                                paddingVertical: 7,
                                borderRadius: 8,
                                backgroundColor: token("muted"),
                              }}
                            />
                            <View
                              style={{ flexDirection: "row", gap: 6, justifyContent: "flex-end" }}
                            >
                              <View
                                onPress={() => {
                                  Memories.remove(m.id);
                                  memories.set(Memories.list());
                                  editingMemory.set(null);
                                }}
                                role="button"
                                accessibilityLabel="删除记忆"
                                style={{
                                  height: 28,
                                  paddingHorizontal: 12,
                                  borderRadius: 14,
                                  alignItems: "center",
                                  justifyContent: "center",
                                  backgroundColor: token("muted"),
                                }}
                              >
                                <Text style={{ fontSize: 12, color: token("destructive") }}>
                                  删除
                                </Text>
                              </View>
                              <View
                                onPress={() => {
                                  Memories.update(m.id, draftMemory());
                                  memories.set(Memories.list());
                                  editingMemory.set(null);
                                }}
                                role="button"
                                accessibilityLabel="保存记忆"
                                style={{
                                  height: 28,
                                  paddingHorizontal: 14,
                                  borderRadius: 14,
                                  alignItems: "center",
                                  justifyContent: "center",
                                  backgroundColor: token("primary"),
                                }}
                              >
                                <Text
                                  style={{
                                    fontSize: 12,
                                    fontWeight: "600",
                                    color: token("primary-foreground"),
                                  }}
                                >
                                  保存
                                </Text>
                              </View>
                            </View>
                          </View>
                        </If>
                      </Card>
                    );
                  }}
                </Each>
              </Grid>
            </If>
          </View>
        </If>

        <If when={tab() === "permissions"}>
          <View style={{ gap: 10 }}>
            <Text style={{ fontSize: 12.5, color: token("muted-foreground") }}>
              规则形如 bash(echo *)、write(*.md)。deny 命中直接拒，allow 命中放行，
              都没命中才拦下问用户。没有 allow 规则时走默认的危险级别判定。
            </Text>

            <Card
              color={token("primary")}
              glyph="check"
              title="添加规则"
              note="工具名(通配符)，如 bash(echo *)"
            >
              <View style={{ gap: 8 }}>
                <Input
                  value={draftRule()}
                  onChange={({ value }) => draftRule.set(value)}
                  placeholder="bash(echo *)"
                  style={{
                    height: 36,
                    fontSize: 13.5,
                    color: token("foreground"),
                    paddingHorizontal: 10,
                    borderRadius: 9,
                    backgroundColor: token("muted"),
                  }}
                />
                <View style={{ flexDirection: "row", gap: 6, alignItems: "center" }}>
                  <View
                    onPress={() => draftEffect.set("allow")}
                    role="button"
                    accessibilityLabel="效果 允许"
                    style={{
                      flex: 1,
                      height: 34,
                      borderRadius: 10,
                      alignItems: "center",
                      justifyContent: "center",
                      backgroundColor: draftEffect() === "allow" ? token("primary") : token("muted"),
                    }}
                  >
                    <Text
                      style={{
                        fontSize: 13,
                        fontWeight: "600",
                        color: draftEffect() === "allow" ? token("primary-foreground") : token("muted-foreground"),
                      }}
                    >
                      允许
                    </Text>
                  </View>
                  <View
                    onPress={() => draftEffect.set("deny")}
                    role="button"
                    accessibilityLabel="效果 拒绝"
                    style={{
                      flex: 1,
                      height: 34,
                      borderRadius: 10,
                      alignItems: "center",
                      justifyContent: "center",
                      backgroundColor: draftEffect() === "deny" ? token("destructive") : token("muted"),
                    }}
                  >
                    <Text
                      style={{
                        fontSize: 13,
                        fontWeight: "600",
                        color: draftEffect() === "deny" ? token("primary-foreground") : token("muted-foreground"),
                      }}
                    >
                      拒绝
                    </Text>
                  </View>
                  <View
                    onPress={() => {
                      try {
                        Permissions.grant(draftRule(), draftEffect());
                        rules.set(Permissions.list());
                        draftRule.set("");
                        error.set("");
                      } catch (e) {
                        error.set(String(e));
                      }
                    }}
                    role="button"
                    accessibilityLabel="添加规则"
                    style={{
                      height: 34,
                      paddingHorizontal: 16,
                      borderRadius: 17,
                      alignItems: "center",
                      justifyContent: "center",
                      backgroundColor: token("primary"),
                    }}
                  >
                    <Text style={{ fontSize: 13, fontWeight: "600", color: token("primary-foreground") }}>
                      添加
                    </Text>
                  </View>
                </View>
              </View>
            </Card>

            {rules().allow.length === 0 && rules().deny.length === 0 ? (
              <Grid>
                <Card color={token("muted-foreground")} glyph="file" title="还没有规则" note="加一条试试" />
              </Grid>
            ) : null}

            {rules().allow.length > 0 ? (
              <View style={{ gap: 6 }}>
                <Text style={{ fontSize: 12, fontWeight: "500", color: token("muted-foreground") }}>
                  允许（{rules().allow.length}）
                </Text>
                <Each of={rules().allow} key="index">
                  {(item) => {
                    const rule = item();
                    return (
                      <View
                        style={{
                          flexDirection: "row",
                          alignItems: "center",
                          gap: 8,
                          paddingHorizontal: 12,
                          paddingVertical: 8,
                          borderRadius: 10,
                          backgroundColor: token("card"),
                          borderWidth: 1,
                          borderColor: token("border"),
                        }}
                      >
                        <Text style={{ flex: 1, fontFamily: "monospace", fontSize: 12.5, color: token("foreground") }}>
                          {rule}
                        </Text>
                        <View
                          onPress={() => {
                            Permissions.revoke(rule);
                            rules.set(Permissions.list());
                          }}
                          role="button"
                          accessibilityLabel="删除规则"
                          style={{ height: 26, paddingHorizontal: 10, borderRadius: 13, alignItems: "center", justifyContent: "center", backgroundColor: token("muted") }}
                        >
                          <Text style={{ fontSize: 11.5, color: token("destructive") }}>删除</Text>
                        </View>
                      </View>
                    );
                  }}
                </Each>
              </View>
            ) : null}

            {rules().deny.length > 0 ? (
              <View style={{ gap: 6 }}>
                <Text style={{ fontSize: 12, fontWeight: "500", color: token("muted-foreground") }}>
                  拒绝（{rules().deny.length}）
                </Text>
                <Each of={rules().deny} key="index">
                  {(item) => {
                    const rule = item();
                    return (
                      <View
                        style={{
                          flexDirection: "row",
                          alignItems: "center",
                          gap: 8,
                          paddingHorizontal: 12,
                          paddingVertical: 8,
                          borderRadius: 10,
                          backgroundColor: token("card"),
                          borderWidth: 1,
                          borderColor: token("destructive"),
                        }}
                      >
                        <Text style={{ flex: 1, fontFamily: "monospace", fontSize: 12.5, color: token("foreground") }}>
                          {rule}
                        </Text>
                        <View
                          onPress={() => {
                            Permissions.revoke(rule);
                            rules.set(Permissions.list());
                          }}
                          role="button"
                          accessibilityLabel="删除规则"
                          style={{ height: 26, paddingHorizontal: 10, borderRadius: 13, alignItems: "center", justifyContent: "center", backgroundColor: token("muted") }}
                        >
                          <Text style={{ fontSize: 11.5, color: token("destructive") }}>删除</Text>
                        </View>
                      </View>
                    );
                  }}
                </Each>
              </View>
            ) : null}
          </View>
        </If>

        {error().length > 0 ? (
          <Text style={{ fontSize: 13, color: token("destructive"), paddingTop: 12 }}>
            {error()}
          </Text>
        ) : null}
      </Scroll>

      {/* MCP 编辑弹层 */}
      <If when={mcpEditing() !== null}>
        <>
        <View
          style={{
            position: "absolute",
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            backgroundColor: "rgba(0,0,0,0.4)",
          }}
        />
        <View
          style={{
            position: "absolute",
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            alignItems: "center",
            justifyContent: "center",
            padding: 20,
          }}
        >
          <View
            style={{
              width: props.wide ? 480 : "100%",
              maxHeight: "88%",
              borderRadius: 18,
              borderCurve: "continuous",
              backgroundColor: token("card"),
              borderWidth: 1,
              borderColor: token("border"),
              padding: 16,
              gap: 12,
            }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
              <View
                style={{
                  width: 32,
                  height: 32,
                  borderRadius: 10,
                  alignItems: "center",
                  justifyContent: "center",
                  backgroundColor: "#12B886",
                }}
              >
                <Glyph name="terminal" size={16} tint="#FFFFFF" />
              </View>
              <Text
                style={{ flex: 1, fontSize: 16, fontWeight: "600", color: token("foreground") }}
              >
                {mcpEditing() === "" ? "添加 MCP server" : "编辑 MCP server"}
              </Text>
              <View
                onPress={() => mcpEditing.set(null)}
                role="button"
                accessibilityLabel="关闭 MCP 编辑"
                style={{ width: 26, height: 26, alignItems: "center", justifyContent: "center" }}
              >
                <Glyph name="close" size={14} tint={token("muted-foreground")} />
              </View>
            </View>

            <View style={{ gap: 6 }}>
              <Text style={{ fontSize: 12, color: token("muted-foreground") }}>名字</Text>
              <Input
                value={mcpName()}
                onChange={({ value }) => mcpName.set(value)}
                accessibilityLabel="MCP 名字"
                placeholder="fs"
                style={{
                  height: 38,
                  fontSize: 14,
                  color: token("foreground"),
                  placeholderColor: token("muted-foreground"),
                  paddingHorizontal: 10,
                  borderRadius: 9,
                  backgroundColor: token("muted"),
                }}
              />
            </View>

            <If when={mcpEditing() === ""}>
              <View style={{ flexDirection: "row", gap: 8 }}>
                <View
                  onPress={() => mcpKind.set("stdio")}
                  role="button"
                  accessibilityLabel="类型 本地命令"
                  style={{
                    flex: 1,
                    height: 34,
                    borderRadius: 10,
                    alignItems: "center",
                    justifyContent: "center",
                    backgroundColor: mcpKind() === "stdio" ? token("primary") : token("muted"),
                  }}
                >
                  <Text
                    style={{
                      fontSize: 13,
                      fontWeight: "600",
                      color: mcpKind() === "stdio" ? token("primary-foreground") : token("muted-foreground"),
                    }}
                  >
                    本地命令
                  </Text>
                </View>
                <View
                  onPress={() => mcpKind.set("http")}
                  role="button"
                  accessibilityLabel="类型 远程服务"
                  style={{
                    flex: 1,
                    height: 34,
                    borderRadius: 10,
                    alignItems: "center",
                    justifyContent: "center",
                    backgroundColor: mcpKind() === "http" ? token("primary") : token("muted"),
                  }}
                >
                  <Text
                    style={{
                      fontSize: 13,
                      fontWeight: "600",
                      color: mcpKind() === "http" ? token("primary-foreground") : token("muted-foreground"),
                    }}
                  >
                    远程服务
                  </Text>
                </View>
              </View>
            </If>

            <If when={mcpKind() === "http"}>
              <>
                <View style={{ gap: 6 }}>
                  <Text style={{ fontSize: 12, color: token("muted-foreground") }}>URL</Text>
                  <Input
                    value={mcpUrl()}
                    onChange={({ value }) => mcpUrl.set(value)}
                    accessibilityLabel="MCP URL"
                    placeholder="http://127.0.0.1:7331/mcp"
                    style={{
                      height: 38,
                      fontSize: 13,
                      fontFamily: "monospace",
                      color: token("foreground"),
                      placeholderColor: token("muted-foreground"),
                      paddingHorizontal: 10,
                      borderRadius: 9,
                      backgroundColor: token("muted"),
                    }}
                  />
                </View>

                <View style={{ gap: 6 }}>
                  <Text style={{ fontSize: 12, color: token("muted-foreground") }}>
                    请求头（每行 Key: Value）
                  </Text>
                  <Input
                    value={mcpHeaders()}
                    onChange={({ value }) => mcpHeaders.set(value)}
                    accessibilityLabel="MCP 请求头"
                    multiline
                    placeholder="Authorization: Bearer ..."
                    style={{
                      height: 60,
                      fontSize: 13,
                      lineHeight: 18,
                      fontFamily: "monospace",
                      color: token("foreground"),
                      placeholderColor: token("muted-foreground"),
                      paddingHorizontal: 10,
                      paddingVertical: 8,
                      borderRadius: 9,
                      backgroundColor: token("muted"),
                    }}
                  />
                </View>
              </>
            </If>

            <If when={mcpKind() === "stdio"}>
              <>
            <View style={{ gap: 6 }}>
              <Text style={{ fontSize: 12, color: token("muted-foreground") }}>命令</Text>
              <Input
                value={mcpCommand()}
                onChange={({ value }) => mcpCommand.set(value)}
                accessibilityLabel="MCP 命令"
                placeholder="npx"
                style={{
                  height: 38,
                  fontSize: 14,
                  color: token("foreground"),
                  placeholderColor: token("muted-foreground"),
                  paddingHorizontal: 10,
                  borderRadius: 9,
                  backgroundColor: token("muted"),
                }}
              />
            </View>

            <View style={{ gap: 6 }}>
              <Text style={{ fontSize: 12, color: token("muted-foreground") }}>
                参数（每行一个）
              </Text>
              <Input
                value={mcpArgs()}
                onChange={({ value }) => mcpArgs.set(value)}
                accessibilityLabel="MCP 参数"
                multiline
                placeholder={"-y\n@modelcontextprotocol/server-filesystem\n/Users/me/workspace"}
                style={{
                  height: 76,
                  fontSize: 13,
                  lineHeight: 18,
                  fontFamily: "monospace",
                  color: token("foreground"),
                  placeholderColor: token("muted-foreground"),
                  paddingHorizontal: 10,
                  paddingVertical: 8,
                  borderRadius: 9,
                  backgroundColor: token("muted"),
                }}
              />
            </View>

            <View style={{ gap: 6 }}>
              <Text style={{ fontSize: 12, color: token("muted-foreground") }}>
                环境变量（每行 KEY=VALUE）
              </Text>
              <Input
                value={mcpEnv()}
                onChange={({ value }) => mcpEnv.set(value)}
                accessibilityLabel="MCP 环境变量"
                multiline
                placeholder="API_KEY=..."
                style={{
                  height: 60,
                  fontSize: 13,
                  lineHeight: 18,
                  fontFamily: "monospace",
                  color: token("foreground"),
                  placeholderColor: token("muted-foreground"),
                  paddingHorizontal: 10,
                  paddingVertical: 8,
                  borderRadius: 9,
                  backgroundColor: token("muted"),
                }}
              />
            </View>
              </>
            </If>

            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <View
                onPress={() => mcpDisabled.set(!mcpDisabled())}
                role="button"
                accessibilityLabel="MCP 停用开关"
                style={{
                  height: 30,
                  paddingHorizontal: 12,
                  borderRadius: 15,
                  alignItems: "center",
                  justifyContent: "center",
                  backgroundColor: mcpDisabled() ? token("destructive") : token("muted"),
                }}
              >
                <Text
                  style={{
                    fontSize: 12,
                    fontWeight: "600",
                    color: mcpDisabled() ? "#FFFFFF" : token("muted-foreground"),
                  }}
                >
                  {mcpDisabled() ? "已停用（点此启用）" : "启用中（点此停用）"}
                </Text>
              </View>
              <View style={{ flex: 1 }} />
              <View
                onPress={() => mcpEditing.set(null)}
                role="button"
                accessibilityLabel="取消 MCP"
                style={{
                  height: 34,
                  paddingHorizontal: 14,
                  borderRadius: 17,
                  alignItems: "center",
                  justifyContent: "center",
                  backgroundColor: token("muted"),
                }}
              >
                <Text style={{ fontSize: 13, color: token("foreground") }}>取消</Text>
              </View>
              <View
                onPress={saveMcp}
                role="button"
                accessibilityLabel="保存 MCP"
                style={{
                  height: 34,
                  paddingHorizontal: 16,
                  borderRadius: 17,
                  alignItems: "center",
                  justifyContent: "center",
                  backgroundColor: token("primary"),
                }}
              >
                <Text
                  style={{ fontSize: 13, fontWeight: "600", color: token("primary-foreground") }}
                >
                  保存
                </Text>
              </View>
            </View>
          </View>
        </View>
        </>
      </If>

      {/* Bot 编辑弹层 */}
      <If when={editorOpen()}>
        <>
        <View
          style={{
            position: "absolute",
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            backgroundColor: "rgba(0,0,0,0.4)",
            alignItems: "center",
            justifyContent: "center",
            padding: 20,
          }}
        />
        <View
          style={{
            position: "absolute",
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            alignItems: "center",
            justifyContent: "center",
            padding: 20,
          }}
        >
        <View
          style={{
            width: props.wide ? 460 : "100%",
            maxHeight: "88%",
            borderRadius: 18,
            borderCurve: "continuous",
            backgroundColor: token("card"),
            borderWidth: 1,
            borderColor: token("border"),
            padding: 16,
            gap: 12,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
            <BotAvatar color={draftColor()} size={32} />
            <Text style={{ flex: 1, fontSize: 16, fontWeight: "600", color: token("foreground") }}>
              {creating() ? "新建 Bot" : "编辑 Bot"}
            </Text>
            <View
              onPress={() => {
                editing.set(null);
                creating.set(false);
              }}
              role="button"
              accessibilityLabel="关闭"
              style={{ width: 26, height: 26, alignItems: "center", justifyContent: "center" }}
            >
              <Glyph name="close" size={14} tint={token("muted-foreground")} />
            </View>
          </View>

          <View style={{ gap: 12 }}>
            <View style={{ gap: 6 }}>
              <Text style={{ fontSize: 12, color: token("muted-foreground") }}>名字</Text>
              <Input
                value={draftName()}
                onChange={({ value }) => draftName.set(value)}
                accessibilityLabel="Bot 名字"
                placeholder="研究员"
                style={{
                  height: 38,
                  fontSize: 14,
                  color: token("foreground"),
                  placeholderColor: token("muted-foreground"),
                  paddingHorizontal: 10,
                  borderRadius: 9,
                  backgroundColor: token("muted"),
                }}
              />
            </View>

            <View style={{ gap: 6 }}>
              <Text style={{ fontSize: 12, color: token("muted-foreground") }}>一句话说明</Text>
              <Input
                value={draftSubtitle()}
                onChange={({ value }) => draftSubtitle.set(value)}
                accessibilityLabel="Bot 说明"
                placeholder="把好奇变成答案"
                style={{
                  height: 38,
                  fontSize: 14,
                  color: token("foreground"),
                  placeholderColor: token("muted-foreground"),
                  paddingHorizontal: 10,
                  borderRadius: 9,
                  backgroundColor: token("muted"),
                }}
              />
            </View>

            <View style={{ gap: 6 }}>
              <Text style={{ fontSize: 12, color: token("muted-foreground") }}>模型</Text>
              <View style={{ width: "100%" }}>
              <Combobox
                style={{ width: "100%" }}
                items={modelItems()}
                value={[draftModel()]}
                onChange={({ value }) => draftModel.set(value[0] ?? "")}
                placeholder="选一个模型"
                accessibilityLabel="模型"
                cleanable
                // 列表限高，32 个模型不撑满屏幕。
                listStyle={{ maxHeight: 280, backgroundColor: token("card") }}
                popupStyle={{
                  backgroundColor: token("card"),
                  borderWidth: 1,
                  borderColor: token("border"),
                  borderRadius: 10,
                  maxHeight: 320,
                }}
                inputStyle={{
                  width: "100%",
                  height: 38,
                  color: token("foreground"),
                  fontSize: 13.5,
                  placeholderColor: token("muted-foreground"),
                  paddingHorizontal: 10,
                  borderRadius: 9,
                  backgroundColor: token("muted"),
                }}
                // 行和分组标题自己画：默认样式在深色主题下是黑字。
                renderItem={(e) => (
                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 8,
                      paddingHorizontal: 10,
                      paddingVertical: 8,
                    }}
                  >
                    <Text
                      style={{
                        flex: 1,
                        fontSize: 13.5,
                        color: e.disabled
                          ? token("muted-foreground")
                          : token("foreground"),
                      }}
                    >
                      {e.title}
                    </Text>
                    {draftModel() === e.value ? (
                      <Glyph name="check" size={13} tint={token("primary")} />
                    ) : null}
                  </View>
                )}
                renderGroup={(g) => (
                  <View style={{ paddingHorizontal: 10, paddingTop: 8, paddingBottom: 4 }}>
                    <Text
                      style={{
                        fontSize: 11,
                        fontWeight: "600",
                        color: token("muted-foreground"),
                      }}
                    >
                      {g.title}
                    </Text>
                  </View>
                )}
              />
              </View>
            </View>

            <View style={{ gap: 6 }}>
              <Text style={{ fontSize: 12, color: token("muted-foreground") }}>配色</Text>
              <View style={{ flexDirection: "row", gap: 7 }}>
                <ColorSwatch index={0} current={draftColor()} onPick={draftColor.set} />
                <ColorSwatch index={1} current={draftColor()} onPick={draftColor.set} />
                <ColorSwatch index={2} current={draftColor()} onPick={draftColor.set} />
                <ColorSwatch index={3} current={draftColor()} onPick={draftColor.set} />
                <ColorSwatch index={4} current={draftColor()} onPick={draftColor.set} />
                <ColorSwatch index={5} current={draftColor()} onPick={draftColor.set} />
                <ColorSwatch index={6} current={draftColor()} onPick={draftColor.set} />
                <ColorSwatch index={7} current={draftColor()} onPick={draftColor.set} />
              </View>
            </View>

            <View style={{ gap: 6 }}>
              <Text style={{ fontSize: 12, color: token("muted-foreground") }}>系统提示词</Text>
              <Input
                value={draftPrompt()}
                onChange={({ value }) => draftPrompt.set(value)}
                accessibilityLabel="Bot 提示词"
                multiline
                placeholder="你是一位…"
                style={{
                  height: 88,
                  fontSize: 13.5,
                  lineHeight: 19,
                  color: token("foreground"),
                  placeholderColor: token("muted-foreground"),
                  paddingHorizontal: 10,
                  paddingVertical: 8,
                  borderRadius: 9,
                  backgroundColor: token("muted"),
                }}
              />
            </View>
          </View>

          <View style={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
            <If when={!creating()}>
              <View
                onPress={() => removeBot(editing()!)}
                role="button"
                accessibilityLabel="删除 Bot"
                style={{
                  height: 34,
                  paddingHorizontal: 13,
                  borderRadius: 17,
                  alignItems: "center",
                  justifyContent: "center",
                  backgroundColor: token("muted"),
                }}
              >
                <Text style={{ fontSize: 13, color: token("destructive") }}>删除</Text>
              </View>
            </If>
            <View style={{ flex: 1 }} />
            <View
              onPress={() => {
                editing.set(null);
                creating.set(false);
              }}
              role="button"
              accessibilityLabel="取消"
              style={{
                height: 34,
                paddingHorizontal: 14,
                borderRadius: 17,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: token("muted"),
              }}
            >
              <Text style={{ fontSize: 13, color: token("foreground") }}>取消</Text>
            </View>
            <View
              onPress={save}
              role="button"
              accessibilityLabel={creating() ? "创建" : "保存"}
              style={{
                height: 34,
                paddingHorizontal: 16,
                borderRadius: 17,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: token("primary"),
              }}
            >
              <Text
                style={{ fontSize: 13, fontWeight: "600", color: token("primary-foreground") }}
              >
                {creating() ? "创建" : "保存"}
              </Text>
            </View>
          </View>
        </View>
        </View>
        </>
      </If>
    </View>
  );
}
