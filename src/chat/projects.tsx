// 项目面板：选一个目录作为工作目录，Bot 在里面干活。
//
// 项目 = 一个目录。切换项目就等于换工作目录：工具读写、跑命令、沙箱可写范围、
// 审批的 workspace 围栏都跟着它；会话也按项目分开，切回来接着聊。
import { signal, Text, token, View } from "nsh";
import { Input } from "nsh/base";
import { type Project } from "rpi-bot-native";
import { Glyph } from "./glyphs";

/** 一行项目：名字、路径、当前标记。整行可点 = 切过去。 */
function ProjectRow(props: {
  project: Project;
  current: boolean;
  onOpen: () => void;
  onRemove: () => void;
}) {
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        paddingHorizontal: 10,
        paddingVertical: 9,
        borderRadius: 10,
        backgroundColor: props.current ? token("secondary") : "transparent",
      }}
    >
      <View
        onPress={props.onOpen}
        role="button"
        accessibilityLabel={props.project.name}
        style={{ flex: 1, gap: 2 }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Text
            style={{
              fontSize: 14,
              fontWeight: props.current ? "700" : "500",
              color: props.current ? token("primary") : token("foreground"),
              numberOfLines: 1,
            }}
          >
            {props.project.name}
          </Text>
          {props.current ? (
            <Text style={{ fontSize: 10.5, fontWeight: "600", color: token("primary") }}>当前</Text>
          ) : null}
        </View>
        <Text
          style={{ fontSize: 11.5, color: token("muted-foreground"), numberOfLines: 1 }}
        >
          {props.project.path}
        </Text>
      </View>
      {props.current ? null : (
        <View
          onPress={props.onRemove}
          role="button"
          accessibilityLabel={"移除项目 " + props.project.name}
          style={{ width: 28, height: 28, alignItems: "center", justifyContent: "center" }}
        >
          <Glyph name="close" size={13} tint={token("muted-foreground")} />
        </View>
      )}
    </View>
  );
}

/**
 * 项目管理：列表 + 添加。
 *
 * 原生没有目录选择器，所以目录用路径填（支持 `~/…`）。添加后直接切过去。
 */
export function ProjectsSheet(props: {
  projects: Project[];
  currentId: string;
  onOpen: (id: string) => void;
  onAdd: (name: string, path: string) => void;
  onRemove: (id: string) => void;
  onClose: () => void;
}) {
  const name = signal("");
  const path = signal("");
  const error = signal("");

  const add = () => {
    const p = path().trim();
    if (!p) {
      error.set("填一个目录的路径");
      return;
    }
    try {
      props.onAdd(name().trim(), p);
      name.set("");
      path.set("");
      error.set("");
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
        backgroundColor: "rgba(0,0,0,0.35)",
        alignItems: "center",
        justifyContent: "center",
        padding: 20,
      }}
      onPress={props.onClose}
    >
      <View
        style={{
          width: "100%",
          maxWidth: 520,
          maxHeight: "86%",
          borderRadius: 18,
          borderCurve: "continuous",
          backgroundColor: token("card"),
          borderWidth: 1,
          borderColor: token("border"),
          padding: 16,
          gap: 12,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center" }}>
          <View style={{ flex: 1, gap: 2 }}>
            <Text style={{ fontSize: 15.5, fontWeight: "700", color: token("foreground") }}>
              管理项目
            </Text>
            <Text style={{ fontSize: 11.5, color: token("muted-foreground") }}>
              项目就是一个目录，Bot 在里面读写文件、跑命令。侧边栏里点项目名切换
            </Text>
          </View>
          <View
            onPress={props.onClose}
            role="button"
            accessibilityLabel="关闭"
            style={{ width: 30, height: 30, alignItems: "center", justifyContent: "center" }}
          >
            <Glyph name="close" size={15} tint={token("muted-foreground")} />
          </View>
        </View>

        <View style={{ gap: 2 }}>
          <Each of={props.projects} key={(p) => p.id}>
            {(item) => (
              <ProjectRow
                project={item()}
                current={item().id === props.currentId}
                onOpen={() => props.onOpen(item().id)}
                onRemove={() => {
                  try {
                    props.onRemove(item().id);
                  } catch (e) {
                    error.set(String(e));
                  }
                }}
              />
            )}
          </Each>
        </View>

        <View
          style={{
            borderTopWidth: 1,
            borderTopColor: token("border"),
            paddingTop: 12,
            gap: 8,
          }}
        >
          <Text style={{ fontSize: 12, fontWeight: "600", color: token("muted-foreground") }}>
            添加目录
          </Text>
          <View style={{ flexDirection: "row", gap: 8 }}>
            <View style={{ flex: 1 }}>
              <Input
                value={name()}
                onChange={({ value }) => name.set(value)}
                accessibilityLabel="项目名字"
                placeholder="名字（可留空，用目录名）"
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
          </View>
          <View style={{ flexDirection: "row", gap: 8 }}>
            <View style={{ flex: 1 }}>
              <Input
                value={path()}
                onChange={({ value }) => path.set(value)}
                accessibilityLabel="项目目录"
                placeholder="~/www/my-project"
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
            <View
              onPress={add}
              role="button"
              accessibilityLabel="添加并切换"
              style={{
                height: 38,
                paddingHorizontal: 14,
                borderRadius: 9,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: token("primary"),
              }}
            >
              <Text style={{ fontSize: 13, fontWeight: "600", color: token("primary-foreground") }}>
                添加并切换
              </Text>
            </View>
          </View>
          {error() !== "" ? (
            <Text style={{ fontSize: 12, color: token("destructive") }}>{error()}</Text>
          ) : null}
        </View>
      </View>
    </View>
  );
}
