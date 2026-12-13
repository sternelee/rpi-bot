// 侧边栏的版块部件：顶部导航、Bots 列表、Projects 分组与会话卡片。
//
// 版式参考桌面聊天应用的侧边栏：上面是「头像 + 名字 + 副标题」的行（谁可以聊），
// 下面是「文件夹 + 项目名」的分组，组里挂会话卡片（在这个项目里聊过什么）。
import { Text, token, View } from "nsh";
import { BotAvatar, GroupAvatar } from "./avatar";
import { Glyph, type GlyphName } from "./glyphs";

/** 多久之前，写得紧凑些：刚刚 / 5 分 / 3 小时 / 2 天 / 3 周。 */
export function ago(ms: number): string {
  const s = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (s < 60) return "刚刚";
  const m = Math.floor(s / 60);
  if (m < 60) return m + " 分";
  const h = Math.floor(m / 60);
  if (h < 24) return h + " 小时";
  const d = Math.floor(h / 24);
  if (d < 7) return d + " 天";
  return Math.floor(d / 7) + " 周";
}

/** 顶部导航的一行：图标 + 文字，没有底色。 */
export function NavRow(props: { glyph: GlyphName; label: string; onPress: () => void }) {
  return (
    <View
      onPress={props.onPress}
      role="button"
      accessibilityLabel={props.label}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        height: 36,
        paddingHorizontal: 10,
        borderRadius: 10,
      }}
    >
      <Glyph name={props.glyph} size={16} tint={token("muted-foreground")} />
      <Text style={{ fontSize: 14.5, color: token("foreground") }}>{props.label}</Text>
    </View>
  );
}

/** 版块标题：小字、灰色，自己不带底色。 */
export function SectionHeader(props: { label: string }) {
  return (
    <View style={{ paddingHorizontal: 10, paddingTop: 12, paddingBottom: 4 }}>
      <Text style={{ fontSize: 12, fontWeight: "500", color: token("muted-foreground") }}>
        {props.label}
      </Text>
    </View>
  );
}

/**
 * Bots 版块的一行：头像 + 名字 + 副标题，右侧是元信息。
 *
 * 群用叠头像（两个成员的 Bot 头像叠在一起），单个 Bot 用它自己的头像。
 * `meta` 是上次聊天的时间（没有就不显示），`badge` 是等用户处理的危险调用数。
 */
export function BuddyRow(props: {
  kind: "bot" | "group";
  colors: number[];
  name: string;
  subtitle: string;
  meta?: string;
  badge?: number;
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
        paddingVertical: 8,
        borderRadius: 12,
        backgroundColor: props.selected ? token("muted") : "transparent",
      }}
    >
      {props.kind === "group" ? (
        <GroupAvatar colors={props.colors} size={36} />
      ) : (
        <BotAvatar color={props.colors[0] ?? 0} size={36} />
      )}
      <View style={{ flex: 1, gap: 2 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Text
            style={{
              flex: 1,
              fontSize: 14,
              fontWeight: "600",
              color: token("foreground"),
              numberOfLines: 1,
            }}
          >
            {props.name}
          </Text>
          {props.badge && props.badge > 0 ? (
            <View
              style={{
                minWidth: 16,
                height: 16,
                borderRadius: 8,
                paddingHorizontal: 4,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: "#F59E0B",
              }}
            >
              <Text style={{ fontSize: 10, fontWeight: "700", color: "#FFFFFF" }}>
                {props.badge}
              </Text>
            </View>
          ) : null}
          {props.meta ? (
            <Text style={{ fontSize: 11.5, color: token("muted-foreground") }}>{props.meta}</Text>
          ) : null}
        </View>
        <Text style={{ fontSize: 12.5, color: token("muted-foreground"), numberOfLines: 1 }}>
          {props.subtitle}
        </Text>
      </View>
      {props.onEdit ? (
        <View
          onPress={props.onEdit}
          role="button"
          accessibilityLabel={"编辑 " + props.name}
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

/**
 * Projects 版块里的一行项目：文件夹图标 + 项目名。
 *
 * 当前项目带展开箭头（点它收起或展开会话），别的项目点一下就切过去。
 * `count` 是这个项目里聊过的会话数。
 */
export function ProjectHeader(props: {
  name: string;
  current: boolean;
  open: boolean;
  count: number;
  onPress: () => void;
}) {
  return (
    <View
      onPress={props.onPress}
      role="button"
      accessibilityLabel={props.current ? "项目 " + props.name : "切到项目 " + props.name}
      accessibilityState={{ selected: props.current, expanded: props.current ? props.open : false }}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        height: 34,
        paddingHorizontal: 10,
        borderRadius: 10,
      }}
    >
      <Glyph
        name="folder"
        size={15}
        tint={props.current ? token("foreground") : token("muted-foreground")}
      />
      <Text
        style={{
          flex: 1,
          fontSize: 14,
          fontWeight: props.current ? "600" : "500",
          color: props.current ? token("foreground") : token("muted-foreground"),
          numberOfLines: 1,
        }}
      >
        {props.name}
      </Text>
      {props.count > 0 ? (
        <Text style={{ fontSize: 11.5, color: token("muted-foreground") }}>{props.count}</Text>
      ) : null}
      {props.current ? (
        <View style={{ transform: props.open ? "rotate(0deg)" : "rotate(-90deg)" }}>
          <Glyph name="caret-down" size={12} tint={token("muted-foreground")} />
        </View>
      ) : null}
    </View>
  );
}

/** 项目里的一个会话卡片：标题 + 时间，下面是最后一句话。当前会话有底色。 */
export function SessionCard(props: {
  title: string;
  preview: string;
  time: string;
  active: boolean;
  onPress: () => void;
}) {
  return (
    <View
      onPress={props.onPress}
      role="button"
      accessibilityLabel={props.title}
      accessibilityState={{ selected: props.active }}
      style={{
        gap: 3,
        paddingHorizontal: 11,
        paddingVertical: 9,
        borderRadius: 11,
        backgroundColor: props.active ? token("muted") : "transparent",
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Text
          style={{
            flex: 1,
            fontSize: 13.5,
            fontWeight: "600",
            color: token("foreground"),
            numberOfLines: 1,
          }}
        >
          {props.title}
        </Text>
        <Text style={{ fontSize: 11.5, color: token("muted-foreground") }}>{props.time}</Text>
      </View>
      <Text style={{ fontSize: 12.5, color: token("muted-foreground"), numberOfLines: 1 }}>
        {props.preview}
      </Text>
    </View>
  );
}
