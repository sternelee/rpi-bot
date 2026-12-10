// 文件改动面板：Bot 改过哪些文件，能看 diff、能撤回。
import { Scroll, signal, Text, token, View } from "nsh";
import { Changes, type FileChange } from "rpi-bot-native";
import { Glyph } from "./glyphs";

/** 行级 diff 的一行。 */
function DiffLine(props: { kind: string; text: string }) {
  const add = props.kind === "add";
  const del = props.kind === "del";
  return (
    <View
      style={{
        flexDirection: "row",
        paddingHorizontal: 8,
        paddingVertical: 1,
        backgroundColor: add
          ? "rgba(34,197,94,0.12)"
          : del
            ? "rgba(239,68,68,0.12)"
            : "transparent",
      }}
    >
      <Text
        style={{
          width: 12,
          fontSize: 11.5,
          fontFamily: "monospace",
          color: add ? "#22C55E" : del ? "#EF4444" : token("muted-foreground"),
        }}
      >
        {add ? "+" : del ? "-" : " "}
      </Text>
      <Text
        style={{
          flex: 1,
          fontSize: 11.5,
          lineHeight: 16,
          fontFamily: "monospace",
          color: token("foreground"),
          userSelect: "text",
        }}
      >
        {props.text}
      </Text>
    </View>
  );
}

/** 一条改动：路径 + 新建/修改 + 展开看 diff + 撤回。 */
function ChangeCard(props: {
  change: FileChange;
  open: boolean;
  onToggle: () => void;
  onRevert: () => void;
}) {
  const c = props.change;
  const beforeLines = c.before ? c.before.split("\n") : [];
  const afterLines = c.after ? c.after.split("\n") : [];

  // 简单行级对比：逐行比，不同就标出来。
  const rows: { kind: string; text: string }[] = [];
  const max = Math.max(beforeLines.length, afterLines.length);
  for (let i = 0; i < max; i++) {
    const b = beforeLines[i];
    const a = afterLines[i];
    if (b === a) {
      if (a !== undefined) rows.push({ kind: "same", text: a });
    } else {
      if (b !== undefined) rows.push({ kind: "del", text: b });
      if (a !== undefined) rows.push({ kind: "add", text: a });
    }
  }
  const added = rows.filter((r) => r.kind === "add").length;
  const removed = rows.filter((r) => r.kind === "del").length;

  return (
    <View
      style={{
        borderRadius: 10,
        backgroundColor: token("card"),
        borderWidth: 1,
        borderColor: token("border"),
        overflow: "hidden",
      }}
    >
      <View
        onPress={props.onToggle}
        role="button"
        accessibilityLabel={c.path}
        accessibilityState={{ expanded: props.open }}
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          paddingHorizontal: 10,
          paddingVertical: 9,
        }}
      >
        <Glyph
          name={c.created ? "plus" : "file"}
          size={13}
          tint={c.created ? "#22C55E" : token("muted-foreground")}
        />
        <View style={{ flex: 1, gap: 1 }}>
          <Text
            style={{ fontSize: 12.5, color: token("foreground"), numberOfLines: 1 }}
          >
            {c.path}
          </Text>
          <Text style={{ fontSize: 10.5, color: token("muted-foreground") }}>
            {c.created ? "新建" : "修改"}
            {added > 0 ? ` · +${added}` : ""}
            {removed > 0 ? ` −${removed}` : ""}
          </Text>
        </View>
        <View
          style={{
            transform: props.open ? "rotate(0deg)" : "rotate(-90deg)",
            transitionProperty: "transform",
            transitionDuration: 180,
          }}
        >
          <Glyph name="caret-down" size={12} tint={token("muted-foreground")} />
        </View>
      </View>

      {props.open ? (
        <View>
          <View
            style={{
              borderTopWidth: 1,
              borderTopColor: token("border"),
              backgroundColor: token("muted"),
              paddingVertical: 4,
              maxHeight: 240,
            }}
          >
            <Scroll style={{ maxHeight: 236 }}>
              <Each of={rows} key={(r, i) => `${i}-${r.kind}`}>
                {(item) => <DiffLine kind={item().kind} text={item().text} />}
              </Each>
            </Scroll>
          </View>
          <View
            style={{
              flexDirection: "row",
              justifyContent: "flex-end",
              paddingHorizontal: 10,
              paddingVertical: 7,
              borderTopWidth: 1,
              borderTopColor: token("border"),
            }}
          >
            <View
              onPress={props.onRevert}
              role="button"
              accessibilityLabel={`撤回 ${c.path}`}
              style={{
                height: 28,
                paddingHorizontal: 12,
                borderRadius: 14,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: token("muted"),
              }}
            >
              <Text style={{ fontSize: 12, color: token("destructive") }}>撤回</Text>
            </View>
          </View>
        </View>
      ) : null}
    </View>
  );
}

/**
 * 文件改动面板。宽屏时和任务面板并列在右侧。
 */
export function ChangesPanel(props: {
  sessionId: string;
  changes: FileChange[];
  onClose?: () => void;
}) {
  const openId = signal<string | null>(null);
  const error = signal("");

  const revert = (id: string) => {
    try {
      Changes.revert(props.sessionId, id);
      openId.set(null);
      error.set("");
    } catch (e) {
      error.set(String(e));
    }
  };

  if (props.changes.length === 0) return null;

  return (
    <View
      style={{
        width: 280,
        height: "100%",
        borderLeftWidth: 1,
        borderLeftColor: token("border"),
        backgroundColor: token("background"),
        paddingTop: "env(safe-area-inset-top)",
      }}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          paddingHorizontal: 14,
          paddingTop: 12,
          paddingBottom: 10,
        }}
      >
        <Text style={{ flex: 1, fontSize: 14, fontWeight: "600", color: token("foreground") }}>
          文件改动
        </Text>
        <Text style={{ fontSize: 12, color: token("muted-foreground") }}>
          {props.changes.length}
        </Text>
        {props.onClose ? (
          <View
            onPress={props.onClose}
            role="button"
            accessibilityLabel="收起文件改动"
            style={{ width: 24, height: 24, alignItems: "center", justifyContent: "center" }}
          >
            <Glyph name="close" size={13} tint={token("muted-foreground")} />
          </View>
        ) : null}
      </View>

      <Scroll style={{ flex: 1 }} contentClass="px-2 pb-3 gap-2">
        <Each of={props.changes} key={(c) => c.id}>
          {(item) => {
            const c = item();
            return (
              <ChangeCard
                change={c}
                open={openId() === c.id}
                onToggle={() => openId.set(openId() === c.id ? null : c.id)}
                onRevert={() => revert(c.id)}
              />
            );
          }}
        </Each>
      </Scroll>

      {error().length > 0 ? (
        <Text
          style={{
            fontSize: 12,
            color: token("destructive"),
            paddingHorizontal: 14,
            paddingBottom: 10,
          }}
        >
          {error()}
        </Text>
      ) : null}
    </View>
  );
}
