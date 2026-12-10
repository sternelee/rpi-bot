// 任务面板：Bot 登记的工作项，显示在聊天区右侧。
import { Scroll, Text, token, View } from "nsh";
import type { TaskItem } from "rpi-bot-native";
import { Glyph } from "./glyphs";

const statusLabel: Record<string, string> = {
  pending: "待办",
  running: "进行中",
  done: "完成",
  failed: "失败",
};

/** 一个任务项：状态点 + 标题。 */
function TaskRow(props: { task: TaskItem; index: number; showBot?: boolean }) {
  const t = props.task;
  const done = t.status === "done";
  const failed = t.status === "failed";
  const running = t.status === "running";

  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "flex-start",
        gap: 9,
        paddingVertical: 7,
        paddingHorizontal: 10,
        borderRadius: 9,
        backgroundColor: running ? token("secondary") : "transparent",
      }}
    >
      {/* 状态标记 */}
      <View
        style={{
          width: 18,
          height: 18,
          borderRadius: 9,
          alignItems: "center",
          justifyContent: "center",
          marginTop: 1,
          backgroundColor: done
            ? token("primary")
            : failed
              ? token("destructive")
              : "transparent",
          borderWidth: done || failed ? 0 : 1.5,
          borderColor: running ? token("primary") : token("border"),
        }}
      >
        {done ? (
          <Glyph name="check" size={11} tint={token("primary-foreground")} />
        ) : failed ? (
          <Glyph name="close" size={10} tint={token("primary-foreground")} />
        ) : running ? (
          <View
            style={{
              width: 6,
              height: 6,
              borderRadius: 3,
              backgroundColor: token("primary"),
            }}
          />
        ) : null}
      </View>

      <View style={{ flex: 1, gap: 1 }}>
        <Text
          style={{
            fontSize: 13,
            lineHeight: 18,
            color: done ? token("muted-foreground") : token("foreground"),
          }}
        >
          {t.title}
        </Text>
        <Text style={{ fontSize: 11, color: token("muted-foreground") }}>
          {props.showBot && t.botName ? `${t.botName} · ` : ""}
          {statusLabel[t.status] ?? t.status}
        </Text>
      </View>
    </View>
  );
}

/**
 * 右侧任务面板。
 *
 * 只在有任务时显示，避免空占位。宽屏时固定在右侧，窄屏时收进聊天区顶部。
 */
export function TaskPanel(props: {
  tasks: TaskItem[];
  /** 窄屏：横排紧凑版。 */
  compact?: boolean;
  onClose?: () => void;
  /** 群聊里按 Bot 分组显示。 */
  grouped?: boolean;
}) {
  const done = props.tasks.filter((t) => t.status === "done").length;
  const total = props.tasks.length;
  if (total === 0) return null;

  /** 按 Bot 分组，保持出现顺序。 */
  const groups = (): { botId: string; botName: string; items: TaskItem[] }[] => {
    const out: { botId: string; botName: string; items: TaskItem[] }[] = [];
    for (const t of props.tasks) {
      const g = out.find((x) => x.botId === t.botId);
      if (g) g.items.push(t);
      else out.push({ botId: t.botId, botName: t.botName || t.botId, items: [t] });
    }
    return out;
  };

  const pct = total > 0 ? Math.round((done / total) * 100) : 0;

  if (props.compact) {
    return (
      <View
        style={{
          marginHorizontal: 14,
          marginBottom: 8,
          padding: 10,
          borderRadius: 12,
          backgroundColor: token("muted"),
          gap: 7,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Glyph name="check" size={13} tint={token("primary")} />
          <Text style={{ flex: 1, fontSize: 12.5, fontWeight: "600", color: token("foreground") }}>
            任务进度 {done}/{total}
          </Text>
          <Text style={{ fontSize: 11.5, color: token("muted-foreground") }}>{pct}%</Text>
        </View>
        <View
          style={{
            height: 4,
            borderRadius: 2,
            backgroundColor: token("border"),
            overflow: "hidden",
          }}
        >
          <View
            style={{
              width: `${pct}%`,
              height: 4,
              borderRadius: 2,
              backgroundColor: token("primary"),
            }}
          />
        </View>
        <Text style={{ fontSize: 12, color: token("muted-foreground"), numberOfLines: 1 }}>
          {(() => {
            const cur =
              props.tasks.find((t) => t.status === "running") ??
              props.tasks.find((t) => t.status === "pending");
            if (!cur) return "全部完成";
            return props.grouped && cur.botName
              ? `${cur.botName}：${cur.title}`
              : cur.title;
          })()}
        </Text>
      </View>
    );
  }

  return (
    <View
      style={{
        width: 260,
        height: "100%",
        borderLeftWidth: 1,
        borderLeftColor: token("border"),
        backgroundColor: token("background"),
        paddingTop: "env(safe-area-inset-top)",
      }}
    >
      {/* 头部 */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          paddingHorizontal: 14,
          paddingTop: 12,
          paddingBottom: 8,
        }}
      >
        <Text style={{ flex: 1, fontSize: 14, fontWeight: "600", color: token("foreground") }}>
          任务
        </Text>
        <Text style={{ fontSize: 12, color: token("muted-foreground") }}>
          {done}/{total}
        </Text>
        {props.onClose ? (
          <View
            onPress={props.onClose}
            role="button"
            accessibilityLabel="收起任务面板"
            style={{ width: 24, height: 24, alignItems: "center", justifyContent: "center" }}
          >
            <Glyph name="close" size={13} tint={token("muted-foreground")} />
          </View>
        ) : null}
      </View>

      {/* 进度条 */}
      <View style={{ paddingHorizontal: 14, paddingBottom: 10 }}>
        <View
          style={{
            height: 4,
            borderRadius: 2,
            backgroundColor: token("border"),
            overflow: "hidden",
          }}
        >
          <View
            style={{
              width: `${pct}%`,
              height: 4,
              borderRadius: 2,
              backgroundColor: token("primary"),
            }}
          />
        </View>
      </View>

      {/* 任务列表 */}
      <Scroll style={{ flex: 1 }} contentClass="px-2 pb-3">
        <If
          when={props.grouped && groups().length > 1}
          else={
            <Each of={props.tasks} key={(t) => t.id}>
              {(item, i) => <TaskRow task={item()} index={i()} />}
            </Each>
          }
        >
          <Each of={groups()} key={(g) => g.botId}>
            {(item) => {
              const g = item();
              const gDone = g.items.filter((t) => t.status === "done").length;
              return (
                <View style={{ gap: 2, marginBottom: 6 }}>
                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 6,
                      paddingHorizontal: 10,
                      paddingTop: 6,
                      paddingBottom: 2,
                    }}
                  >
                    <Text
                      style={{
                        flex: 1,
                        fontSize: 11,
                        fontWeight: "600",
                        color: token("muted-foreground"),
                      }}
                    >
                      {g.botName}
                    </Text>
                    <Text style={{ fontSize: 10.5, color: token("muted-foreground") }}>
                      {gDone}/{g.items.length}
                    </Text>
                  </View>
                  <Each of={g.items} key={(t) => t.id}>
                    {(task, i) => <TaskRow task={task()} index={i()} />}
                  </Each>
                </View>
              );
            }}
          </Each>
        </If>
      </Scroll>
    </View>
  );
}
