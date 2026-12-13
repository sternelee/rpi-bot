// Bot 头像：圆形底色 + 两只眼睛，对齐 pibot.space 的视觉语言。
import { token, View } from "nsh";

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

/**
 * 群的头像：把前两个成员的 Bot 头像斜着叠在一起，各带一圈底色隔开。
 * 只有一个成员就退化成那个成员的头像。
 */
export function GroupAvatar(props: { colors: number[]; size?: number }) {
  const s = props.size ?? 36;
  const colors = props.colors.length > 0 ? props.colors : [0];
  if (colors.length === 1) return <BotAvatar color={colors[0]} size={s} />;
  const d = Math.round(s * 0.68);
  return (
    <View style={{ width: s, height: s }}>
      <View
        style={{
          position: "absolute",
          left: 0,
          top: 0,
          padding: 2,
          borderRadius: 99,
          backgroundColor: token("background"),
        }}
      >
        <BotAvatar color={colors[0]} size={d} />
      </View>
      <View
        style={{
          position: "absolute",
          right: 0,
          bottom: 0,
          padding: 2,
          borderRadius: 99,
          backgroundColor: token("background"),
        }}
      >
        <BotAvatar color={colors[1]} size={d} />
      </View>
    </View>
  );
}
