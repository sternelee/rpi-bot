// 设置页：模型、Bot 管理、关于。对齐 pibot.space 的分区式设置。
import { Scroll, signal, Text, token, View } from "nsh";
import { Input } from "nsh/base";
import { Bots, Bridge, Mcp, Memories, Models, type BotProfile, type McpServerInfo, type MemoryItem, type ModelOption } from "rpi-bot-native";
import { botColor, BotAvatar } from "./avatar";
import { Glyph } from "./glyphs";

/** 一行设置项：标题 + 说明 + 右侧值。 */
function Row(props: { title: string; note?: string; value?: string; onPress?: () => void }) {
  return (
    <View
      onPress={props.onPress}
      role={props.onPress ? "button" : undefined}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        paddingHorizontal: 14,
        paddingVertical: 13,
        minHeight: 52,
      }}
    >
      <View style={{ flex: 1, gap: 2 }}>
        <Text style={{ fontSize: 14.5, color: token("foreground") }}>{props.title}</Text>
        {props.note ? (
          <Text style={{ fontSize: 12.5, lineHeight: 17, color: token("muted-foreground") }}>
            {props.note}
          </Text>
        ) : null}
      </View>
      {props.value ? (
        <Text style={{ fontSize: 13.5, color: token("muted-foreground") }}>{props.value}</Text>
      ) : null}
      {props.onPress ? <Glyph name="caret-down" size={13} tint={token("muted-foreground")} /> : null}
    </View>
  );
}

/** 一组设置项，白卡片包起来。 */
function Group(props: { title: string; children: any }) {
  return (
    <View style={{ gap: 8 }}>
      <Text
        style={{
          fontSize: 12,
          fontWeight: "600",
          color: token("muted-foreground"),
          paddingHorizontal: 4,
        }}
      >
        {props.title}
      </Text>
      <View
        style={{
          borderRadius: 14,
          borderCurve: "continuous",
          backgroundColor: token("card"),
          borderWidth: 1,
          borderColor: token("border"),
          overflow: "hidden",
        }}
      >
        {props.children}
      </View>
    </View>
  );
}

function Divider() {
  return <View style={{ height: 1, backgroundColor: token("border"), marginLeft: 14 }} />;
}

/** 设置页。 */
export function SettingsScreen(props: { onClose: () => void }) {
  const bots = signal<BotProfile[]>(Bots.list());
  const current = signal(Bridge.currentBot());
  const editing = signal<BotProfile | null>(null);
  /** 是否在新建（编辑弹层复用，但保存走 create）。 */
  const creating = signal(false);
  const draftName = signal("");
  const draftSubtitle = signal("");
  const draftPrompt = signal("");
  const draftColor = signal(0);
  const draftModel = signal("");
  const allModels = signal<ModelOption[]>(Models.list());
  const memories = signal<MemoryItem[]>(Memories.list());
  const editingMemory = signal<string | null>(null);
  const draftMemory = signal("");
  const error = signal("");

  const modelName = Bridge.modelLabel();
  const mcpServers = signal<McpServerInfo[]>([]);
  // 每次进设置页重新读：MCP 连接是在建 harness 时才建立的，
  // 启动时读一次会永远显示「未连接」。
  const refreshMcp = () => mcpServers.set(Mcp.servers());
  refreshMcp();

  const beginEdit = (b: BotProfile) => {
    editing.set(b);
    draftName.set(b.name);
    draftSubtitle.set(b.subtitle);
    draftPrompt.set(b.systemPrompt);
    draftColor.set(b.color);
    draftModel.set(b.modelId);
    error.set("");
  };

  const save = () => {
    const b = editing();
    if (!b) return;
    try {
      Bots.update(b.id, draftName(), draftSubtitle(), draftPrompt(), draftColor(), draftModel());
      bots.set(Bots.list());
      editing.set(null);
    } catch (e) {
      error.set(String(e));
    }
  };

  const remove = (b: BotProfile) => {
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

  /** 新建：开一个空白编辑器，保存时才真正建。 */
  const addBot = () => {
    editing.set(null);
    creating.set(true);
    draftName.set("");
    draftSubtitle.set("");
    draftPrompt.set("");
    draftModel.set("");
    // 挑一个还没被占用的配色
    const used = new Set(bots().map((b) => b.color));
    let c = 0;
    while (c < 8 && used.has(c)) c++;
    draftColor.set(c % 8);
    error.set("");
  };

  /** 新建时保存。 */
  const createBot = () => {
    try {
      const b = Bots.create(draftName(), draftSubtitle(), draftPrompt(), draftColor(), draftModel());
      bots.set(Bots.list());
      creating.set(false);
      // 建完直接进编辑态，方便继续调
      beginEdit(b);
    } catch (e) {
      error.set(String(e));
    }
  };

  return (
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
        <Text style={{ fontSize: 17, fontWeight: "600", color: token("foreground") }}>设置</Text>
      </View>

      <Scroll style={{ flex: 1 }} contentClass="p-4 gap-5">
        {/* 模型 */}
        <Group title="模型">
          <Row title="当前模型" note="来自 ~/.rpi/agent/models.json" value={modelName} />
          <Divider />
          <Row title="服务商" value="DeepSeek" />
        </Group>

        {/* Bot 管理 */}
        <Group title="Bot">
          <Each of={bots()} key={(b) => b.id}>
            {(item) => {
              const b = item();
              return (
                <View>
                  <View
                    onPress={() => beginEdit(b)}
                    role="button"
                    accessibilityLabel={b.name}
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 11,
                      paddingHorizontal: 14,
                      paddingVertical: 11,
                    }}
                  >
                    <BotAvatar color={b.color} size={34} />
                    <View style={{ flex: 1, gap: 1 }}>
                      <Text style={{ fontSize: 14.5, fontWeight: "500", color: token("foreground") }}>
                        {b.name}
                      </Text>
                      <Text
                        style={{ fontSize: 12.5, color: token("muted-foreground"), numberOfLines: 1 }}
                      >
                        {b.subtitle}
                        {b.modelId ? ` · ${b.modelId.split("/").pop()}` : ""}
                      </Text>
                    </View>
                    <Glyph name="caret-down" size={13} tint={token("muted-foreground")} />
                  </View>
                  <Divider />
                </View>
              );
            }}
          </Each>
          <View
            onPress={addBot}
            role="button"
            accessibilityLabel="新建 Bot"
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 8,
              paddingHorizontal: 14,
              paddingVertical: 13,
            }}
          >
            <Glyph name="plus" size={15} tint={token("primary")} />
            <Text style={{ fontSize: 14.5, color: token("primary") }}>新建 Bot</Text>
          </View>
        </Group>

        {/* 工具 */}
        <Group title="工具">
          <Row title="工作目录" note="Bot 只能在这里读写文件和跑命令" value={Bridge.workspace()} />
          <Divider />
          <Row title="可用工具" value="read · write · edit · bash" />
        </Group>

        {/* 记忆 */}
        <Group title="记忆">
          <If
            when={memories().length > 0}
            else={<Row title="还没有记忆" note="Bot 会在对话中记下要紧的事" />}
          >
            <Each of={memories()} key={(m) => m.id}>
              {(item) => {
                const m = item();
                const editing = editingMemory() === m.id;
                const scopeLabel =
                  m.scope === "user" ? "用户" : m.scope === "bot" ? "Bot" : "项目";
                return (
                  <View>
                    <View
                      style={{
                        paddingHorizontal: 14,
                        paddingVertical: 10,
                        gap: 6,
                      }}
                    >
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                        <View
                          style={{
                            paddingHorizontal: 7,
                            paddingVertical: 2,
                            borderRadius: 8,
                            backgroundColor: token("muted"),
                          }}
                        >
                          <Text style={{ fontSize: 10.5, color: token("muted-foreground") }}>
                            {scopeLabel}
                          </Text>
                        </View>
                        <Text
                          style={{
                            flex: 1,
                            fontSize: 11,
                            color: token("muted-foreground"),
                          }}
                        >
                          {m.owner || "—"}
                        </Text>
                        <View
                          onPress={() => {
                            editingMemory.set(editing ? null : m.id);
                            draftMemory.set(m.text);
                          }}
                          role="button"
                          accessibilityLabel="编辑记忆"
                          style={{ width: 24, height: 24, alignItems: "center", justifyContent: "center" }}
                        >
                          <Glyph name="caret-down" size={12} tint={token("muted-foreground")} />
                        </View>
                        <View
                          onPress={() => {
                            Memories.remove(m.id);
                            memories.set(Memories.list());
                          }}
                          role="button"
                          accessibilityLabel="删除记忆"
                          style={{ width: 24, height: 24, alignItems: "center", justifyContent: "center" }}
                        >
                          <Glyph name="close" size={12} tint={token("destructive")} />
                        </View>
                      </View>

                      <If
                        when={editing}
                        else={
                          <Text style={{ fontSize: 13.5, lineHeight: 19, color: token("foreground") }}>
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
                              height: 60,
                              fontSize: 13.5,
                              lineHeight: 19,
                              color: token("foreground"),
                              paddingHorizontal: 9,
                              paddingVertical: 7,
                              borderRadius: 8,
                              backgroundColor: token("muted"),
                            }}
                          />
                          <View style={{ flexDirection: "row", gap: 6, justifyContent: "flex-end" }}>
                            <View
                              onPress={() => editingMemory.set(null)}
                              role="button"
                              accessibilityLabel="取消编辑"
                              style={{
                                height: 28,
                                paddingHorizontal: 12,
                                borderRadius: 14,
                                alignItems: "center",
                                justifyContent: "center",
                                backgroundColor: token("muted"),
                              }}
                            >
                              <Text style={{ fontSize: 12, color: token("foreground") }}>取消</Text>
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
                    </View>
                    <Divider />
                  </View>
                );
              }}
            </Each>
          </If>
        </Group>

        {/* MCP */}
        <Group title="MCP">
          <If
            when={mcpServers().length > 0}
            else={<Row title="没有配置 MCP server" note="在 ~/.rpi-bot/mcp.json 里加 servers" />}
          >
            <Each of={mcpServers()} key={(s) => s.name}>
              {(item) => {
                const s = item();
                return (
                  <View>
                    <Row
                      title={s.name}
                      note={s.connected ? `${s.toolCount} 个工具` : "未连接"}
                      value={s.connected ? "已连接" : "—"}
                    />
                    <Divider />
                  </View>
                );
              }}
            </Each>
          </If>
        </Group>

        {/* 关于 */}
        <Group title="关于">
          <Row title="rpi-bot" note="本地运行的 Agent，基于 rpi + nsh" value="1.0.0" />
          <Divider />
          <Row title="会话存储" note="~/Library/Caches 下的临时目录" />
        </Group>

        {error().length > 0 ? (
          <Text style={{ fontSize: 13, color: token("destructive"), paddingHorizontal: 4 }}>
            {error()}
          </Text>
        ) : null}
      </Scroll>

      {/* 编辑弹层 */}
      <If when={editing() !== null || creating()}>
        <View
          style={{
            position: "absolute",
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            backgroundColor: "rgba(0,0,0,0.35)",
          }}
          onPress={() => editing.set(null)}
        />
        <View
          style={{
            position: "absolute",
            left: 12,
            right: 12,
            bottom: 12,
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
            <BotAvatar color={draftColor()} size={30} />
            <Text style={{ flex: 1, fontSize: 16, fontWeight: "600", color: token("foreground") }}>
              {creating() ? "新建 Bot" : "编辑 Bot"}
            </Text>
          </View>

          <View style={{ gap: 6 }}>
            <Text style={{ fontSize: 12, color: token("muted-foreground") }}>名字</Text>
            <Input
              value={draftName()}
              onChange={({ value }) => draftName.set(value)}
              placeholder="研究员"
              style={{
                height: 40,
                fontSize: 14.5,
                color: token("foreground"),
                placeholderColor: token("muted-foreground"),
                paddingHorizontal: 10,
                borderRadius: 10,
                backgroundColor: token("muted"),
              }}
            />
          </View>

          <View style={{ gap: 6 }}>
            <Text style={{ fontSize: 12, color: token("muted-foreground") }}>一句话说明</Text>
            <Input
              value={draftSubtitle()}
              onChange={({ value }) => draftSubtitle.set(value)}
              placeholder="把好奇变成答案"
              style={{
                height: 40,
                fontSize: 14.5,
                color: token("foreground"),
                placeholderColor: token("muted-foreground"),
                paddingHorizontal: 10,
                borderRadius: 10,
                backgroundColor: token("muted"),
              }}
            />
          </View>

          <View style={{ gap: 6 }}>
            <Text style={{ fontSize: 12, color: token("muted-foreground") }}>配色</Text>
            <View style={{ flexDirection: "row", gap: 8 }}>
              <Each of={[0, 1, 2, 3, 4, 5, 6, 7]}>
                {(item) => {
                  const c = item();
                  const picked = draftColor() === c;
                  return (
                    <View
                      onPress={() => draftColor.set(c)}
                      role="button"
                      accessibilityLabel={`配色 ${c + 1}`}
                      accessibilityState={{ selected: picked }}
                      style={{
                        width: 30,
                        height: 30,
                        borderRadius: 15,
                        alignItems: "center",
                        justifyContent: "center",
                        backgroundColor: botColor(c),
                        borderWidth: picked ? 2.5 : 0,
                        borderColor: token("foreground"),
                      }}
                    >
                      {picked ? <Glyph name="check" size={13} tint="#FFFFFF" /> : null}
                    </View>
                  );
                }}
              </Each>
            </View>
          </View>

          <View style={{ gap: 6 }}>
            <Text style={{ fontSize: 12, color: token("muted-foreground") }}>
              模型（留空用默认：{Models.defaultLabel()}）
            </Text>
            <View
              style={{
                borderRadius: 10,
                backgroundColor: token("muted"),
                padding: 4,
                maxHeight: 168,
              }}
            >
              <Scroll style={{ maxHeight: 160 }} contentClass="gap-1">
                <View
                  onPress={() => draftModel.set("")}
                  role="button"
                  accessibilityLabel="默认模型"
                  accessibilityState={{ selected: draftModel() === "" }}
                  style={{
                    paddingHorizontal: 10,
                    paddingVertical: 8,
                    borderRadius: 8,
                    backgroundColor:
                      draftModel() === "" ? token("secondary") : "transparent",
                  }}
                >
                  <Text style={{ fontSize: 13, color: token("foreground") }}>
                    默认（{Models.defaultLabel()}）
                  </Text>
                </View>
                <Each of={allModels()} key={(m) => m.id}>
                  {(item) => {
                    const m = item();
                    const picked = draftModel() === m.id;
                    return (
                      <View
                        onPress={() => draftModel.set(m.id)}
                        role="button"
                        accessibilityLabel={m.label}
                        accessibilityState={{ selected: picked }}
                        style={{
                          paddingHorizontal: 10,
                          paddingVertical: 8,
                          borderRadius: 8,
                          backgroundColor: picked ? token("secondary") : "transparent",
                        }}
                      >
                        <Text style={{ fontSize: 13, color: token("foreground") }}>
                          {m.label}
                        </Text>
                        <Text style={{ fontSize: 11, color: token("muted-foreground") }}>
                          {m.provider}
                          {m.context > 0 ? ` · ${Math.round(m.context / 1000)}K` : ""}
                        </Text>
                      </View>
                    );
                  }}
                </Each>
              </Scroll>
            </View>
          </View>

          <View style={{ gap: 6 }}>
            <Text style={{ fontSize: 12, color: token("muted-foreground") }}>系统提示词</Text>
            <Input
              value={draftPrompt()}
              onChange={({ value }) => draftPrompt.set(value)}
              multiline
              placeholder="你是一位…"
              style={{
                height: 96,
                fontSize: 14,
                lineHeight: 20,
                color: token("foreground"),
                placeholderColor: token("muted-foreground"),
                paddingHorizontal: 10,
                paddingVertical: 9,
                borderRadius: 10,
                backgroundColor: token("muted"),
              }}
            />
          </View>

          <View style={{ flexDirection: "row", gap: 8, justifyContent: "flex-end" }}>
            <If when={!creating()}>
              <View
                onPress={() => remove(editing()!)}
                role="button"
                accessibilityLabel="删除"
                style={{
                  height: 36,
                  paddingHorizontal: 14,
                  borderRadius: 18,
                  alignItems: "center",
                  justifyContent: "center",
                  backgroundColor: token("muted"),
                }}
              >
                <Text style={{ fontSize: 13.5, color: token("destructive") }}>删除</Text>
              </View>
            </If>
            <View style={{ flex: 1 }} />
            <View
              onPress={() => {
                editing.set(null);
                creating.set(false);
                error.set("");
              }}
              role="button"
              accessibilityLabel="取消"
              style={{
                height: 36,
                paddingHorizontal: 14,
                borderRadius: 18,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: token("muted"),
              }}
            >
              <Text style={{ fontSize: 13.5, color: token("foreground") }}>取消</Text>
            </View>
            <View
              onPress={() => (creating() ? createBot() : save())}
              role="button"
              accessibilityLabel={creating() ? "创建" : "保存"}
              style={{
                height: 36,
                paddingHorizontal: 16,
                borderRadius: 18,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: token("primary"),
              }}
            >
              <Text style={{ fontSize: 13.5, fontWeight: "600", color: token("primary-foreground") }}>
                {creating() ? "创建" : "保存"}
              </Text>
            </View>
          </View>
        </View>
      </If>
    </View>
  );
}
