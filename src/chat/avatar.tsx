// Bot 头像：圆形底色 + 两只眼睛，对齐 pibot.space 的视觉语言。
import { Text, token, View } from "nsh";
import { Glyph } from "./glyphs";

/** 8 个预设色，按 Bot 的 `color` 索引。 */
const palette = [
  "#7C5CFF", // 紫
  "#F0508C", // 粉
  "#2E7BF6", // 蓝
  "#12B886", // 青
  "#F59E0B", // 橙
  "#8B5CF6", // 靛
  "#0EA5E9", // 天蓝
  "#EF4444", // 红
];

export function botColor(index: number): string {
  return palette[((index % palette.length) + palette.length) % palette.length];
}

/** 圆形头像，里面两只眼睛（pibot 的 Bot 造型）。 */
export function BotAvatar(props: { color: number; size?: number; online?: boolean }) {
  const s = props.size ?? 40;
  const bg = botColor(props.color);
  const eyeW = Math.max(3, Math.round(s * 0.11));
  const eyeH = Math.max(5, Math.round(s * 0.2));
  const gap = Math.max(3, Math.round(s * 0.13));
  return (
    <View style={{ width: s, height: s }}>
      <View
        style={{
          width: s,
          height: s,
          borderRadius: s / 2,
          backgroundColor: bg,
          alignItems: "center",
          justifyContent: "center",
          flexDirection: "row",
          gap,
        }}
      >
        <View style={{ width: eyeW, height: eyeH, borderRadius: eyeW / 2, backgroundColor: "#FFFFFF" }} />
        <View style={{ width: eyeW, height: eyeH, borderRadius: eyeW / 2, backgroundColor: "#FFFFFF" }} />
      </View>
      {props.online ? (
        <View
          style={{
            position: "absolute",
            right: -1,
            bottom: -1,
            width: Math.max(9, Math.round(s * 0.26)),
            height: Math.max(9, Math.round(s * 0.26)),
            borderRadius: 99,
            backgroundColor: "#22C55E",
            borderWidth: 2,
            borderColor: token("background"),
          }}
        />
      ) : null}
    </View>
  );
}

/** 侧边栏的一行：头像 + 名字 + 副标题 + 时间。 */
export function BotRow(props: {
  name: string;
  subtitle: string;
  color: number;
  time?: string;
  selected: boolean;
  onPress: () => void;
  /** 有它才显示右侧的编辑按钮（群行用）。 */
  onEdit?: () => void;
}) {
  return (
    <View
      onPress={props.onPress}
      role="button"
      accessibilityLabel={props.name}
      accessibilityState={{ selected: props.selected }}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 11,
        paddingHorizontal: 10,
        paddingVertical: 9,
        borderRadius: 12,
        backgroundColor: props.selected ? token("muted") : "transparent",
      }}
    >
      <BotAvatar color={props.color} size={38} />
      <View style={{ flex: 1, gap: 2 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Text
            style={{
              flex: 1,
              fontSize: 14.5,
              fontWeight: "600",
              color: token("foreground"),
              numberOfLines: 1,
            }}
          >
            {props.name}
          </Text>
          {props.time ? (
            <Text style={{ fontSize: 11.5, color: token("muted-foreground") }}>{props.time}</Text>
          ) : null}
        </View>
        <Text
          style={{
            fontSize: 12.5,
            color: token("muted-foreground"),
            numberOfLines: 1,
          }}
        >
          {props.subtitle}
        </Text>
      </View>
      {props.onEdit ? (
        <View
          onPress={props.onEdit}
          role="button"
          accessibilityLabel={`编辑 ${props.name}`}
          style={{
            width: 26,
            height: 26,
            alignItems: "center",
            justifyContent: "center",
            borderRadius: 13,
          }}
        >
          <Glyph name="caret-down" size={12} tint={token("muted-foreground")} />
        </View>
      ) : null}
    </View>
  );
}
