// 新建 / 编辑群的弹层：群名 + 勾选成员 Bot。
import { signal, Text, token, View } from "nsh";
import { Input } from "nsh/base";
import { Groups, type BotProfile, type Group } from "rpi-bot-native";
import { BotAvatar } from "./avatar";
import { Glyph } from "./glyphs";

/** 一个可勾选的 Bot 行。 */
function MemberRow(props: {
  bot: BotProfile;
  picked: boolean;
  onToggle: () => void;
}) {
  return (
    <View
      onPress={props.onToggle}
      role="checkbox"
      accessibilityLabel={props.bot.name}
      accessibilityState={{ checked: props.picked }}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        paddingHorizontal: 12,
        paddingVertical: 9,
        borderRadius: 10,
        backgroundColor: props.picked ? token("secondary") : "transparent",
      }}
    >
      <BotAvatar color={props.bot.color} size={30} />
      <View style={{ flex: 1, gap: 1 }}>
        <Text style={{ fontSize: 14, fontWeight: "500", color: token("foreground") }}>
          {props.bot.name}
        </Text>
        <Text style={{ fontSize: 11.5, color: token("muted-foreground"), numberOfLines: 1 }}>
          {props.bot.subtitle}
        </Text>
      </View>
      <View
        style={{
          width: 20,
          height: 20,
          borderRadius: 10,
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: props.picked ? token("primary") : "transparent",
          borderWidth: props.picked ? 0 : 1.5,
          borderColor: token("border"),
        }}
      >
        {props.picked ? <Glyph name="check" size={12} tint={token("primary-foreground")} /> : null}
      </View>
    </View>
  );
}

/**
 * 新建 / 编辑群。
 *
 * `editing` 为空是新建，否则是编辑那个群。
 * 成员至少选一个，否则建群没有意义。
 */
export function GroupEditor(props: {
  bots: BotProfile[];
  editing: Group | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const name = signal(props.editing?.name ?? "");
  const picked = signal<string[]>(props.editing?.botIds ?? []);
  const error = signal("");

  const toggle = (id: string) => {
    const cur = picked();
    picked.set(cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]);
  };

  const save = () => {
    const n = name().trim();
    if (!n) {
      error.set("给群起个名字");
      return;
    }
    if (picked().length === 0) {
      error.set("至少选一个 Bot");
      return;
    }
    try {
      if (props.editing) {
        Groups.update(props.editing.id, n, picked());
      } else {
        Groups.create(n, picked());
      }
      props.onSaved();
    } catch (e) {
      error.set(String(e));
    }
  };

  const remove = () => {
    if (!props.editing) return;
    try {
      Groups.remove(props.editing.id);
      props.onSaved();
    } catch (e) {
      error.set(String(e));
    }
  };

  return (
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
      onPress={props.onClose}
    >
      <View
        onPress={() => {}}
        style={{
          width: "100%",
          maxWidth: 420,
          maxHeight: "86%",
          borderRadius: 18,
          borderCurve: "continuous",
          backgroundColor: token("card"),
          borderWidth: 1,
          borderColor: token("border"),
          padding: 16,
          gap: 14,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center" }}>
          <Text style={{ flex: 1, fontSize: 16, fontWeight: "600", color: token("foreground") }}>
            {props.editing ? "编辑群" : "新建群"}
          </Text>
          <View
            onPress={props.onClose}
            role="button"
            accessibilityLabel="关闭"
            style={{ width: 28, height: 28, alignItems: "center", justifyContent: "center" }}
          >
            <Glyph name="close" size={15} tint={token("muted-foreground")} />
          </View>
        </View>

        {/* 群名 */}
        <View style={{ gap: 6 }}>
          <Text style={{ fontSize: 12, color: token("muted-foreground") }}>群名</Text>
          <Input
            value={name()}
            onChange={({ value }) => name.set(value)}
            placeholder="灵感小分队"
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

        {/* 成员 */}
        <View style={{ gap: 6, flexShrink: 1 }}>
          <View style={{ flexDirection: "row", alignItems: "center" }}>
            <Text style={{ flex: 1, fontSize: 12, color: token("muted-foreground") }}>
              成员
            </Text>
            <Text style={{ fontSize: 11.5, color: token("muted-foreground") }}>
              已选 {picked().length}
            </Text>
          </View>
          <View
            style={{
              borderRadius: 12,
              backgroundColor: token("muted"),
              padding: 4,
            }}
          >
            <Each of={props.bots} key={(b) => b.id}>
              {(item) => {
                const b = item();
                return (
                  <MemberRow
                    bot={b}
                    picked={picked().includes(b.id)}
                    onToggle={() => toggle(b.id)}
                  />
                );
              }}
            </Each>
          </View>
        </View>

        {error().length > 0 ? (
          <Text style={{ fontSize: 12.5, color: token("destructive") }}>{error()}</Text>
        ) : null}

        {/* 操作 */}
        <View style={{ flexDirection: "row", gap: 8, justifyContent: "flex-end" }}>
          {props.editing ? (
            <View
              onPress={remove}
              role="button"
              accessibilityLabel="删除群"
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
          ) : null}
          <View style={{ flex: 1 }} />
          <View
            onPress={props.onClose}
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
            onPress={save}
            role="button"
            accessibilityLabel="保存"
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
              {props.editing ? "保存" : "建群"}
            </Text>
          </View>
        </View>
      </View>
    </View>
  );
}
