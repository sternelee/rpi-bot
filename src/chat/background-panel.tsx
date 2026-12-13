// 后台命令面板：显示正在跑/已结束的后台命令，能停。
import { Text, token, View } from "nsh";
import type { BackgroundJob } from "rpi-bot-native";
import { Glyph } from "./glyphs";

const STATUS_LABEL: Record<string, string> = {
  running: "运行中",
  done: "完成",
  failed: "失败",
  stopped: "已停止",
};

const STATUS_TINT: Record<string, string> = {
  running: "#22C55E",
  done: token("muted-foreground"),
  failed: token("destructive"),
  stopped: token("muted-foreground"),
};

function JobRow(props: { job: BackgroundJob; onStop: (id: string) => void }) {
  const job = props.job;
  const running = job.status === "running";
  return (
    <View
      style={{
        borderRadius: 10,
        borderWidth: 1,
        borderColor: running ? "#22C55E33" : token("border"),
        backgroundColor: token("card"),
        padding: 10,
        gap: 6,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 7 }}>
        {running ? <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: "#22C55E" }} /> : null}
        <Text style={{ flex: 1, fontSize: 13, fontWeight: "600", color: token("foreground"), numberOfLines: 1 }}>
          {job.label}
        </Text>
        <Text style={{ fontSize: 11, color: STATUS_TINT[job.status] ?? token("muted-foreground") }}>
          {STATUS_LABEL[job.status] ?? job.status}
        </Text>
        {running ? (
          <View
            onPress={() => props.onStop(job.id)}
            role="button"
            accessibilityLabel="停止"
            style={{
              height: 24,
              paddingHorizontal: 9,
              borderRadius: 12,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: token("destructive"),
            }}
          >
            <Text style={{ fontSize: 11.5, fontWeight: "600", color: token("primary-foreground") }}>停止</Text>
          </View>
        ) : null}
      </View>
      <Text
        style={{
          fontFamily: "monospace",
          fontSize: 11.5,
          lineHeight: 16,
          color: token("muted-foreground"),
          numberOfLines: 3,
        }}
      >
        {job.command}
      </Text>
      {job.tail.length > 0 ? (
        <View style={{ borderRadius: 8, backgroundColor: token("muted"), padding: 8, gap: 1 }}>
          <Each of={job.tail.slice(-5)} key="index">
            {(item) => (
              <Text style={{ fontFamily: "monospace", fontSize: 11, color: token("muted-foreground"), numberOfLines: 1 }}>
                {item()}
              </Text>
            )}
          </Each>
        </View>
      ) : null}
    </View>
  );
}

export function BackgroundPanel(props: {
  jobs: BackgroundJob[];
  onStop: (id: string) => void;
}) {
  if (props.jobs.length === 0) return null;
  return (
    <View style={{ gap: 6, paddingHorizontal: 16, paddingBottom: 6 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
        <Glyph name="terminal" size={13} tint={token("muted-foreground")} />
        <Text style={{ fontSize: 12, fontWeight: "500", color: token("muted-foreground") }}>
          后台命令（{props.jobs.length}）
        </Text>
      </View>
      <Each of={props.jobs} key={(job) => job.id}>
        {(item) => <JobRow job={item()} onStop={props.onStop} />}
      </Each>
    </View>
  );
}
