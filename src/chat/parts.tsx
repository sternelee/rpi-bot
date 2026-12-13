// 聊天界面的可复用部件：气泡、工具卡、思考块、错误行。
import { signal, Text, token, View } from "nsh";
import { BotAvatar } from "./avatar";
import { Glyph, type GlyphName } from "./glyphs";

/** 一个转圈的加载环（用内置 spin keyframes）。 */
export function Spinner(props: { size?: number; tint?: string }) {
  const size = props.size ?? 14;
  return (
    <View
      style={{
        width: size,
        height: size,
        borderRadius: size / 2,
        borderWidth: 2,
        borderColor: token("border"),
        borderTopColor: props.tint ?? token("primary"),
        animationName: "spin",
        animationDuration: 800,
        animationTimingFunction: "linear",
        animationIterationCount: "infinite",
      }}
    />
  );
}

/** 流式输出时的光标，原生脉冲。 */
export function Caret() {
  return (
    <View
      style={{
        width: 8,
        height: 16,
        marginLeft: 2,
        borderRadius: 2,
        backgroundColor: token("primary"),
        animationName: "pulse",
        animationDuration: 900,
        animationIterationCount: "infinite",
      }}
    />
  );
}

/** 用户消息：右对齐的实心气泡。 */
export function UserBubble(props: { text: string }) {
  return (
    <View style={{ alignItems: "flex-end", paddingHorizontal: 16, paddingVertical: 6 }}>
      <View
        style={{
          maxWidth: "86%",
          paddingHorizontal: 14,
          paddingVertical: 10,
          borderRadius: 20,
          borderCurve: "continuous",
          backgroundColor: token("primary"),
        }}
      >
        <Text style={{ fontSize: 15, lineHeight: 21, color: token("primary-foreground") }}>
          {props.text}
        </Text>
      </View>
    </View>
  );
}

/** 助手消息的头部：Bot 头像 + 名字。 */
export function AssistantHeader(props: { model: string; streaming?: boolean; color?: number }) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 8, height: 26 }}>
      <BotAvatar color={props.color ?? 0} size={24} />
      <Text style={{ flex: 1, fontSize: 13, fontWeight: "600", color: token("muted-foreground") }}>
        {props.model}
      </Text>
      {props.streaming ? <Spinner size={12} tint={token("muted-foreground")} /> : null}
    </View>
  );
}

const stateLabel: Record<string, string> = {
  running: "运行中",
  done: "完成",
  failed: "失败",
};

/** 工具调用卡：头部是工具名与状态，下面是参数/结果摘要。 */
export function ToolCard(props: {
  name: string;
  state: "running" | "done" | "failed";
  /** 参数摘要（运行中）或结果摘要（完成后）。 */
  detail?: string;
}) {
  const running = props.state === "running";
  const failed = props.state === "failed";
  return (
    <View
      style={{
        borderRadius: 12,
        borderCurve: "continuous",
        backgroundColor: token("card"),
        borderWidth: 1,
        borderColor: failed ? token("destructive") : token("border"),
        overflow: "hidden",
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 10, padding: 11 }}>
        <View
          style={{
            width: 30,
            height: 30,
            borderRadius: 8,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: token("muted"),
            borderWidth: 1,
            borderColor: token("border"),
          }}
        >
          <Glyph
            name={failed ? "alert" : "terminal"}
            size={15}
            tint={failed ? token("destructive") : token("foreground")}
          />
        </View>
        <View style={{ flex: 1, gap: 1 }}>
          <Text style={{ fontSize: 14, fontWeight: "600", color: token("foreground") }}>
            {props.name}
          </Text>
          <Text style={{ numberOfLines: 1, fontSize: 12, color: token("muted-foreground") }}>
            {props.detail && props.detail.length > 0 ? props.detail : stateLabel[props.state]}
          </Text>
        </View>
        {running ? (
          <Spinner size={13} />
        ) : (
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 5,
              paddingHorizontal: 9,
              paddingVertical: 3,
              borderRadius: 10,
              backgroundColor: failed ? token("destructive") : token("muted"),
            }}
          >
            <Glyph
              name={failed ? "alert" : "check"}
              size={11}
              tint={failed ? token("primary-foreground") : token("muted-foreground")}
            />
            <Text
              style={{
                fontSize: 11,
                fontWeight: "600",
                color: failed ? token("primary-foreground") : token("muted-foreground"),
              }}
            >
              {stateLabel[props.state]}
            </Text>
          </View>
        )}
      </View>
    </View>
  );
}

/** 思考块：可折叠，运行中显示计时。 */
export function ThinkingBlock(props: {
  text: string;
  open: boolean;
  seconds: number | null;
  onToggle: () => void;
}) {
  return (
    <View style={{ gap: 8 }}>
      <View
        onPress={props.onToggle}
        role="button"
        accessibilityLabel="思考过程"
        accessibilityState={{ selected: props.open }}
        style={{ flexDirection: "row", alignItems: "center", gap: 8, height: 30, alignSelf: "flex-start" }}
      >
        {props.seconds === null ? (
          <Spinner size={13} tint={token("muted-foreground")} />
        ) : (
          <Glyph name="brain" size={15} tint={token("muted-foreground")} />
        )}
        <Text style={{ fontSize: 13, color: token("muted-foreground") }}>
          {props.seconds === null ? "思考中…" : `思考了 ${props.seconds} 秒`}
        </Text>
        <View
          style={{
            transform: props.open ? "rotate(0deg)" : "rotate(-90deg)",
            transitionProperty: "transform",
            transitionDuration: 200,
            transitionTimingFunction: "ease-out",
          }}
        >
          <Glyph name="caret-down" size={13} tint={token("muted-foreground")} />
        </View>
      </View>
      {props.open ? (
        <View style={{ flexDirection: "row", gap: 10, paddingLeft: 6 }}>
          <View style={{ width: 2, borderRadius: 1, backgroundColor: token("border") }} />
          <Text
            style={{
              userSelect: "text",
              flex: 1,
              fontSize: 13,
              lineHeight: 19,
              color: token("muted-foreground"),
            }}
          >
            {props.text}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

/** 错误行：说明 + 重试。 */
export function ErrorRow(props: { message: string; onRetry?: () => void }) {
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        padding: 11,
        borderRadius: 12,
        borderCurve: "continuous",
        backgroundColor: token("muted"),
        borderWidth: 1,
        borderColor: token("destructive"),
      }}
    >
      <Glyph name="alert" size={17} tint={token("destructive")} />
      <Text style={{ flex: 1, fontSize: 13, lineHeight: 18, color: token("foreground") }}>
        {props.message}
      </Text>
      {props.onRetry ? (
        <View
          onPress={props.onRetry}
          role="button"
          accessibilityLabel="重试"
          style={{
            height: 30,
            paddingHorizontal: 12,
            borderRadius: 15,
            flexDirection: "row",
            alignItems: "center",
            gap: 5,
            backgroundColor: token("secondary"),
          }}
        >
          <Glyph name="regenerate" size={12} tint={token("secondary-foreground")} />
          <Text style={{ fontSize: 12, fontWeight: "600", color: token("secondary-foreground") }}>
            重试
          </Text>
        </View>
      ) : null}
    </View>
  );
}

/** 空状态里的建议卡。 */
export function SuggestionCard(props: {
  glyph: GlyphName;
  title: string;
  note: string;
  onPress: () => void;
}) {
  return (
    <View
      onPress={props.onPress}
      role="button"
      accessibilityLabel={props.title}
      style={{
        minHeight: 92,
        padding: 12,
        gap: 7,
        borderRadius: 14,
        borderCurve: "continuous",
        backgroundColor: token("card"),
        borderWidth: 1,
        borderColor: token("border"),
      }}
    >
      <Glyph name={props.glyph} size={17} tint={token("primary")} />
      <Text style={{ fontSize: 14, fontWeight: "600", color: token("foreground") }}>
        {props.title}
      </Text>
      <Text style={{ fontSize: 12, lineHeight: 16, color: token("muted-foreground") }}>
        {props.note}
      </Text>
    </View>
  );
}

/** 危险调用的审批卡：说明谁想做什么、为什么危险，给允许/拒绝。 */
export function ApprovalCard(props: {
  tool: string;
  detail: string;
  reason: string;
  level: string;
  /** 发起这个调用的 Bot 名。群聊里必填，私聊可空。 */
  botName?: string;
  /** 群聊里显示 Bot 头像。 */
  botColor?: number;
  onApprove: () => void;
  /** 「本轮允许」：本轮内同类型工具不再逐条询问。 */
  onApproveRound?: () => void;
  onDeny: () => void;
}) {
  const high = props.level === "high";
  const whyOpen = signal(false);
  return (
    <View
      style={{
        borderRadius: 14,
        borderCurve: "continuous",
        backgroundColor: token("card"),
        borderWidth: 1,
        borderColor: high ? token("destructive") : token("border"),
        padding: 13,
        gap: 10,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 9 }}>
        <View
          style={{
            width: 28,
            height: 28,
            borderRadius: 8,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: token("muted"),
          }}
        >
          <Glyph name="alert" size={15} tint={token("destructive")} />
        </View>
        <View style={{ flex: 1, gap: 1 }}>
          <Text style={{ fontSize: 14, fontWeight: "600", color: token("foreground") }}>
            {props.botName ? `${props.botName} 需要你确认` : "需要你确认"}
          </Text>
          <Text style={{ fontSize: 12, color: token("muted-foreground") }}>
            {props.reason}
          </Text>
        </View>
      </View>

      <View
        style={{
          borderRadius: 9,
          backgroundColor: token("muted"),
          paddingHorizontal: 10,
          paddingVertical: 8,
        }}
      >
        <Text
          style={{
            userSelect: "text",
            fontFamily: "monospace",
            fontSize: 12.5,
            lineHeight: 18,
            color: token("foreground"),
          }}
        >
          {props.tool} {props.detail}
        </Text>
      </View>

      <View style={{ flexDirection: "row", gap: 8, justifyContent: "flex-end" }}>
        <View
          onPress={props.onDeny}
          role="button"
          accessibilityLabel="拒绝"
          style={{
            height: 34,
            paddingHorizontal: 14,
            borderRadius: 17,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: token("muted"),
          }}
        >
          <Text style={{ fontSize: 13, color: token("foreground") }}>拒绝</Text>
        </View>
        {props.onApproveRound ? (
          <View
            onPress={props.onApproveRound}
            role="button"
            accessibilityLabel="本轮允许"
            style={{
              height: 34,
              paddingHorizontal: 14,
              borderRadius: 17,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: token("secondary"),
            }}
          >
            <Text
              style={{
                fontSize: 13,
                fontWeight: "600",
                color: token("secondary-foreground"),
              }}
            >
              本轮允许
            </Text>
          </View>
        ) : null}
        <View
          onPress={props.onApprove}
          role="button"
          accessibilityLabel="允许"
          style={{
            height: 34,
            paddingHorizontal: 16,
            borderRadius: 17,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: high ? token("destructive") : token("primary"),
          }}
        >
          <Text
            style={{
              fontSize: 13,
              fontWeight: "600",
              color: token("primary-foreground"),
            }}
          >
            允许
          </Text>
        </View>
      </View>

      <View
        onPress={() => whyOpen.set(!whyOpen())}
        role="button"
        accessibilityLabel="为什么需要确认"
        style={{ alignSelf: "flex-start" }}
      >
        <Text style={{ fontSize: 11.5, color: token("muted-foreground") }}>
          {whyOpen() ? "收起" : "为什么需要确认？"}
        </Text>
      </View>
      {whyOpen() ? (
        <Text style={{ fontSize: 12, lineHeight: 17, color: token("muted-foreground") }}>
          {props.reason}。危险等级：{props.level === "high" ? "高" : "中"}。允许只是放行这一次调用，
          不会给 Bot 永久授权；点「本轮允许」会让本轮内同类型工具不再逐条询问。
        </Text>
      ) : null}
    </View>
  );
}

/** 侧边栏的筛选 chip：待办 / 记录 / 全部。 */
export function FilterChip(props: {
  label: string;
  count?: number;
  active: boolean;
  tone?: "warn" | "info" | "neutral";
  onPress: () => void;
}) {
  const tint =
    props.tone === "warn"
      ? "#F59E0B"
      : props.tone === "info"
        ? token("primary")
        : token("muted-foreground");
  return (
    <View
      onPress={props.onPress}
      role="button"
      accessibilityLabel={props.label}
      accessibilityState={{ selected: props.active }}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 5,
        height: 28,
        paddingHorizontal: 10,
        borderRadius: 14,
        backgroundColor: props.active ? token("secondary") : "transparent",
      }}
    >
      <Text
        style={{
          fontSize: 12.5,
          fontWeight: props.active ? "600" : "500",
          color: props.active ? token("secondary-foreground") : token("muted-foreground"),
        }}
      >
        {props.label}
      </Text>
      {props.count !== undefined && props.count > 0 ? (
        <View
          style={{
            minWidth: 16,
            height: 16,
            borderRadius: 8,
            paddingHorizontal: 4,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: tint,
          }}
        >
          <Text style={{ fontSize: 10, fontWeight: "700", color: "#FFFFFF" }}>
            {props.count}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

/** 执行 / 只规划 的分段切换。 */
export function ModeSwitch(props: { mode: string; onChange: (m: string) => void }) {
  const plan = props.mode === "plan";
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingHorizontal: 11,
        paddingVertical: 8,
        borderRadius: 12,
        backgroundColor: plan ? token("secondary") : token("muted"),
      }}
    >
      <Glyph
        name={plan ? "brain" : "terminal"}
        size={14}
        tint={plan ? token("secondary-foreground") : token("muted-foreground")}
      />
      <Text
        style={{
          flex: 1,
          fontSize: 12.5,
          color: plan ? token("secondary-foreground") : token("muted-foreground"),
        }}
      >
        {plan ? "只规划：只看和分析，不会改文件或运行命令" : "执行：可以改文件、跑命令"}
      </Text>
      <View
        onPress={() => props.onChange(plan ? "execute" : "plan")}
        role="button"
        accessibilityLabel={plan ? "改成执行" : "改成只规划"}
        style={{
          height: 26,
          paddingHorizontal: 10,
          borderRadius: 13,
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: token("card"),
          borderWidth: 1,
          borderColor: token("border"),
        }}
      >
        <Text style={{ fontSize: 12, fontWeight: "600", color: token("foreground") }}>
          {plan ? "改成执行" : "只规划"}
        </Text>
      </View>
    </View>
  );
}

/** 这一轮用了多少：请求数、token、工具数、时长。 */
export function UsageBar(props: {
  requests: number;
  input: number;
  output: number;
  tools: number;
  ms: number;
}) {
  const secs = Math.max(0, Math.round(props.ms / 1000));
  const time =
    secs >= 60 ? `${Math.floor(secs / 60)} 分 ${secs % 60} 秒` : `${secs} 秒`;
  const cell = (value: string, label: string) => (
    <View style={{ flex: 1, gap: 2 }}>
      <Text style={{ fontSize: 15, fontWeight: "600", color: token("foreground") }}>
        {value}
      </Text>
      <Text style={{ fontSize: 11, color: token("muted-foreground") }}>{label}</Text>
    </View>
  );
  return (
    <View
      style={{
        flexDirection: "row",
        gap: 10,
        paddingHorizontal: 12,
        paddingVertical: 10,
        borderRadius: 12,
        backgroundColor: token("muted"),
      }}
    >
      {cell(String(props.tools), "工具")}
      {cell(String(props.requests), "模型请求")}
      {cell(`${props.input + props.output}`, "token")}
      {cell(time, "运行时间")}
    </View>
  );
}

/** 一轮结束后折叠的执行回执：工具、审批、耗时。点击展开详细统计。 */
export function ReceiptCard(props: {
  requests: number;
  input: number;
  output: number;
  tools: number;
  approvals: number;
  ms: number;
}) {
  const open = signal(false);
  const secs = Math.max(0, Math.round(props.ms / 1000));
  const time = secs >= 60 ? `${Math.floor(secs / 60)} 分 ${secs % 60} 秒` : `${secs} 秒`;
  return (
    <View
      style={{
        marginTop: 4,
        borderRadius: 10,
        backgroundColor: token("muted"),
        paddingHorizontal: 10,
        paddingVertical: 7,
        gap: 4,
      }}
    >
      <View
        onPress={() => open.set(!open())}
        role="button"
        accessibilityLabel="执行回执"
        style={{ flexDirection: "row", alignItems: "center", gap: 6 }}
      >
        <Glyph name="check" size={13} tint={token("muted-foreground")} />
        <Text style={{ flex: 1, fontSize: 12, color: token("muted-foreground") }}>
          {props.tools} 个工具 · {props.approvals} 次审批 · {time}
        </Text>
        <Text style={{ fontSize: 11.5, color: token("muted-foreground") }}>
          {open() ? "收起" : "详情"}
        </Text>
      </View>
      {open() ? (
        <View style={{ gap: 2 }}>
          <Text style={{ fontSize: 11.5, color: token("muted-foreground") }}>
            模型请求 {props.requests} · 输入 {props.input} · 输出 {props.output} token
          </Text>
          <Text style={{ fontSize: 11.5, color: token("muted-foreground") }}>
            运行时间 {time}
          </Text>
        </View>
      ) : null}
    </View>
  );
}
