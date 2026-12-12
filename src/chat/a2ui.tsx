// A2UI 1.0 渲染端：把 surface 的组件树画成 nsh 组件。
//
// 数据和求值在 a2ui-core.ts，这里只管画。组件之间靠 id 引用（扁平邻接表，
// 不是嵌套），所以渲染是一个递归的 Node：按定义里的 component 字段分派。
// 基础目录 18 个组件都有落点；Video / AudioPlayer 用「打开链接」的卡片代替
// 播放器，DateTimeInput 用文本框录入 ISO 8601，Modal 在原地展开而不是盖住对话。
//
// 响应式：界面每变一次 tick 信号 +1，所有求值表达式先读它，于是数据模型或
// 组件表一变，绑定着的文字就跟着重算；而 Input 这类控件本身不会被重建
// （否则每敲一个字都会丢焦点）。

import { computed, effect, Image, openUrl, signal, Text, token, View, type ViewStyle } from "nsh";
import { Input, Slider, TextView } from "nsh/base";
import {
  a2uiStore,
  asString,
  buildAction,
  evalValue,
  failedChecks,
  toPath,
  type A2uiAction,
  type FnCtx,
  type Scope,
  type Surface,
} from "./a2ui-core";
import { Glyph, type GlyphName } from "./glyphs";

interface Ctx {
  sessionId: string;
  surfaceId: string;
  /** 界面每变一次 +1；求值表达式先读它来建立依赖。 */
  tick: () => number;
  surface: () => Surface | undefined;
  /** 用户触发了事件动作：交给对话去跑下一轮。 */
  fire: (action: A2uiAction) => void;
  /** 渲染端出了问题（比如用到了没接入的函数）：显示在界面上，不打断对话。 */
  report: (message: string) => void;
}

/** 嵌套深度的上限。超过就不再展开，不让渲染栈溢出。 */
const MAX_DEPTH = 48;

interface NodeProps {
  ctx: Ctx;
  /** 组件 id。列表模板里每一行的 id 相同，靠 base 区分。 */
  id: () => string;
  /** 当前的路径前缀：列表模板里是 "/列表路径/下标"，其余是空串。 */
  base: () => string;
  /** 嵌套深度，根组件是 0。Rust 侧会拒绝成环的引用，这里是兜底。 */
  depth?: number;
}

// ---------------------------------------------------------------------------
// 求值的小包装
// ---------------------------------------------------------------------------

function scopeOf(ctx: Ctx, base: string): Scope {
  const s = ctx.surface();
  return { data: s ? s.data : {}, base };
}

/** 当前项在列表里的下标：base 形如 "/guests/3"。 */
function indexOf(base: string): number {
  const n = Number(base.slice(base.lastIndexOf("/") + 1));
  return Number.isInteger(n) && n >= 0 ? n : 0;
}

// 属性绑定、校验条件、点击时 context 的求值都用这个上下文。刻意不带 openUrl：
// 目录规定 openUrl 必须由用户点击触发。带上它，一段 Text 的绑定就能在渲染时
// 打开浏览器，而且界面每重算一次都会再触发一次。点击走的 runFunctionCall
// 自己调 openUrl。
function fnCtx(_ctx: Ctx, base: string): FnCtx {
  return { index: indexOf(base) };
}

/** 求值一个动态值。出错（没有这个函数、路径写错）返回 undefined，界面其余部分照常。 */
function ev(ctx: Ctx, v: any, base: string): any {
  ctx.tick();
  try {
    return evalValue(v, scopeOf(ctx, base), fnCtx(ctx, base));
  } catch {
    return undefined;
  }
}

function evText(ctx: Ctx, v: any, base: string): string {
  return asString(ev(ctx, v, base));
}

/** 输入组件的 value 如果是绑定，返回它对应的绝对路径；是字面量返回空串。 */
function bindingPath(ctx: Ctx, binding: any, base: string): string {
  ctx.tick();
  if (!binding || typeof binding !== "object" || typeof binding["@path"] !== "string") return "";
  return toPath(scopeOf(ctx, base), binding["@path"]);
}

/** 这个组件没通过的校验。 */
function errorsOf(ctx: Ctx, def: any, base: string): string[] {
  ctx.tick();
  if (!def) return [];
  try {
    return failedChecks(def, scopeOf(ctx, base), fnCtx(ctx, base));
  } catch {
    return [];
  }
}

/** 这个组件的定义。界面任意变化时重算；没被动过的组件还是同一个对象。 */
function defOf(props: NodeProps) {
  return computed(() => {
    props.ctx.tick();
    const s = props.ctx.surface();
    return s ? s.components[props.id()] : undefined;
  });
}

function childIdOf(def: any, key: string): string {
  return def && typeof def[key] === "string" ? String(def[key]) : "";
}

/** Button 的 child 是 Text 时取它的文字当按钮标签；是别的（比如 Icon）返回 null。 */
function childLabel(ctx: Ctx, def: any, base: string): string | null {
  const id = childIdOf(def, "child");
  if (!id) return null;
  const s = ctx.surface();
  const child = s ? s.components[id] : undefined;
  // 引用的组件还没到（流式中）：先给空标签，按钮照样画出来。
  if (!child) return "";
  if (child.component === "Text") return evText(ctx, child.text, base);
  return null;
}

// ---------------------------------------------------------------------------
// 样式
// ---------------------------------------------------------------------------

const fieldLabel = () => ({ fontSize: 12.5, fontWeight: "500", color: token("muted-foreground") } as const);

const cardStyle = (): ViewStyle => ({
  borderRadius: 14,
  borderCurve: "continuous",
  borderWidth: 1,
  borderColor: token("border"),
  backgroundColor: token("card"),
  padding: 12,
  gap: 10,
});

const innerCardStyle = (): ViewStyle => ({
  borderRadius: 12,
  borderCurve: "continuous",
  borderWidth: 1,
  borderColor: token("border"),
  backgroundColor: token("background"),
  padding: 12,
});


function buttonStyle(variant: string): ViewStyle {
  const shape = {
    height: 36,
    flexDirection: "row" as const,
    alignItems: "center" as const,
    justifyContent: "center" as const,
    gap: 6,
  };
  if (variant === "borderless") {
    return { ...shape, height: 30, paddingHorizontal: 6, backgroundColor: "transparent" };
  }
  if (variant === "primary") return { ...shape, paddingHorizontal: 16, borderRadius: 10, backgroundColor: token("primary") };
  return { ...shape, paddingHorizontal: 16, borderRadius: 10, backgroundColor: token("secondary") };
}

function buttonInk(variant: string): string {
  if (variant === "primary") return token("primary-foreground");
  if (variant === "borderless") return token("primary");
  return token("secondary-foreground");
}

function boxStyle(def: any, direction: "row" | "column"): ViewStyle {
  const row = direction === "row";
  const justify = String(def && def.justify ? def.justify : "start");
  const align = String(def && def.align ? def.align : "stretch");
  return {
    flexDirection: row ? "row" : "column",
    flexWrap: "nowrap",
    justifyContent:
      justify === "center"
        ? "center"
        : justify === "end"
          ? "flex-end"
          : justify === "spaceBetween"
            ? "space-between"
            : justify === "spaceAround"
              ? "space-around"
              : justify === "spaceEvenly" || justify === "stretch"
                ? "space-evenly"
                : "flex-start",
    alignItems: align === "center" ? "center" : align === "end" ? "flex-end" : align === "start" ? "flex-start" : "stretch",
    gap: 8,
  };
}

// ---------------------------------------------------------------------------
// 动作
// ---------------------------------------------------------------------------

/** 渲染端函数（action.functionCall）。目录里只有 openUrl 是给动作用的；其余是 agent 侧函数。 */
function runFunctionCall(ctx: Ctx, call: any, base: string) {
  const name = String(call && typeof call === "object" ? call["@call"] ?? call.call ?? "" : "");
  const args = ev(ctx, call ? call.args : undefined, base);
  if (name === "openUrl") {
    const url = String((args && args.url) ?? "");
    if (url) openUrl(url).catch(() => ctx.report("打不开链接：" + url));
    return;
  }
  // agent 侧的远程函数这个渲染端没有接：明说，而不是静默吞掉。
  ctx.report("这个界面用到了还没接入的函数「" + name + "」");
}

function runAction(ctx: Ctx, def: any, base: string, label: string) {
  const action: any = def && typeof def === "object" ? def.action : undefined;
  if (!action || typeof action !== "object") return;
  if (action.functionCall && typeof action.functionCall === "object") {
    runFunctionCall(ctx, action.functionCall, base);
    return;
  }
  const built = buildAction(ctx.surface(), def, scopeOf(ctx, base), fnCtx(ctx, base), label !== "" ? "点了「" + label + "」" : "点了界面上的按钮");
  if (built) ctx.fire(built);
}

// ---------------------------------------------------------------------------
// 基础部件
// ---------------------------------------------------------------------------

/** 一个可点的按钮外观。按钮和别的组件（比如 Modal 的触发器）共用。 */
function ButtonFace(props: { label: () => string; variant: () => string; disabled: () => boolean; onPress: () => void }) {
  return (
    <View
      onPress={props.onPress}
      role="button"
      accessibilityLabel={props.label()}
      accessibilityState={{ disabled: props.disabled() }}
      style={{
        ...buttonStyle(props.variant()),
        opacity: props.disabled() ? 0.45 : 1,
        pointerEvents: props.disabled() ? "none" : "auto",
      }}
    >
      <Text style={{ fontSize: 13.5, fontWeight: "600", color: buttonInk(props.variant()) }}>{props.label()}</Text>
    </View>
  );
}

/** 复选框外观的一行。CheckBox 和 ChoicePicker 的复选样式共用。 */
function CheckRow(props: { label: () => string; checked: () => boolean; onToggle: () => void }) {
  return (
    <View
      onPress={props.onToggle}
      role="checkbox"
      accessibilityLabel={props.label()}
      accessibilityState={{ checked: props.checked() }}
      style={{ flexDirection: "row", alignItems: "center", gap: 8, minHeight: 28 }}
    >
      <View
        style={{
          width: 18,
          height: 18,
          borderRadius: 5,
          borderWidth: 1.5,
          alignItems: "center",
          justifyContent: "center",
          borderColor: props.checked() ? token("primary") : token("muted-foreground"),
          backgroundColor: props.checked() ? token("primary") : "transparent",
        }}
      >
        {props.checked() ? <Glyph name="check" size={11} tint={token("primary-foreground")} /> : null}
      </View>
      <Text style={{ flex: 1, fontSize: 14, color: token("foreground") }}>{props.label()}</Text>
    </View>
  );
}

/** 可选中的小胶囊。 */
function Chip(props: { label: () => string; selected: () => boolean; onPress: () => void }) {
  return (
    <View
      onPress={props.onPress}
      role="button"
      accessibilityLabel={props.label()}
      accessibilityState={{ selected: props.selected() }}
      style={{
        minHeight: 30,
        paddingHorizontal: 12,
        borderRadius: 15,
        borderWidth: 1,
        alignItems: "center",
        justifyContent: "center",
        borderColor: props.selected() ? token("primary") : token("border"),
        backgroundColor: props.selected() ? token("secondary") : token("muted"),
      }}
    >
      <Text style={{ fontSize: 13, fontWeight: props.selected() ? "600" : "500", color: props.selected() ? token("primary") : token("foreground") }}>
        {props.label()}
      </Text>
    </View>
  );
}

// ---------------------------------------------------------------------------
// 基础目录的 18 个组件
// ---------------------------------------------------------------------------

function TextNode(props: NodeProps) {
  const def = defOf(props);
  const text = computed(() => evText(props.ctx, def() ? def().text : undefined, props.base()));
  const caption = computed(() => !!def() && def().variant === "caption");
  return (
    <TextView
      markdown={text()}
      selectable={false}
      styles={{
        root: {
          gap: 4,
          fontSize: caption() ? 12.5 : 14.5,
          lineHeight: caption() ? 18 : 21,
          color: caption() ? token("muted-foreground") : token("foreground"),
        },
      }}
    />
  );
}

function ButtonNode(props: NodeProps) {
  const ctx = props.ctx;
  const def = defOf(props);
  const variant = computed(() => String((def() && def().variant) || "default"));
  const label = computed(() => childLabel(ctx, def(), props.base()));
  const child = computed(() => childIdOf(def(), "child"));
  const disabled = computed(() => {
    const d = def();
    if (!d || !d.action || typeof d.action !== "object") return true;
    return errorsOf(ctx, d, props.base()).length > 0;
  });
  const press = () => {
    const d = def();
    if (!d || disabled()) return;
    runAction(ctx, d, props.base(), label() ?? "");
  };
  return (
    <View
      onPress={press}
      role="button"
      accessibilityLabel={label() ?? undefined}
      accessibilityState={{ disabled: disabled() }}
      style={{
        ...buttonStyle(variant()),
        opacity: disabled() ? 0.45 : 1,
        pointerEvents: disabled() ? "none" : "auto",
      }}
    >
      {label() !== null ? (
        <Text style={{ fontSize: 13.5, fontWeight: "600", color: buttonInk(variant()) }}>{label()}</Text>
      ) : (
        <Node ctx={ctx} id={() => child()} base={props.base} depth={(props.depth ?? 0) + 1} />
      )}
    </View>
  );
}

function TextFieldNode(props: NodeProps) {
  const ctx = props.ctx;
  const def = defOf(props);
  // value 没绑定数据模型时，用户输入只能记在本地。
  const local = signal<string | null>(null);
  const touched = signal(false);
  const variant = computed(() => String((def() && def().variant) || "shortText"));
  const label = computed(() => evText(ctx, def() ? def().label : undefined, props.base()));
  const placeholder = computed(() => evText(ctx, def() ? def().placeholder : undefined, props.base()));
  const value = computed(() => {
    const l = local();
    if (l !== null) return l;
    return evText(ctx, def() ? def().value : undefined, props.base());
  });
  const errors = computed(() => (touched() ? errorsOf(ctx, def(), props.base()) : []));
  const write = (text: string) => {
    touched.set(true);
    const d = def();
    const bound = bindingPath(ctx, d ? d.value : undefined, props.base());
    if (!bound) {
      local.set(text);
      return;
    }
    // number 类型写回数字，数据模型里别把数值变成字符串。输入不是合法数字时
    // 保留原文：NaN 存进去，序列化后会变成 null，模型拿到的就是错的。
    const n = Number(text);
    a2uiStore.set(
      ctx.sessionId,
      ctx.surfaceId,
      bound,
      variant() === "number" && text.trim() !== "" && Number.isFinite(n) ? n : text,
    );
  };
  const name = label() !== "" ? label() : placeholder();
  return (
    <View style={{ gap: 6 }}>
      {label() !== "" ? <Text style={fieldLabel()}>{label()}</Text> : null}
      <Input
        value={value()}
        onChange={({ value: v }) => write(v)}
        placeholder={placeholder()}
        accessibilityLabel={name}
        accessibilityState={{ invalid: errors().length > 0 }}
        multiline={variant() === "longText"}
        masked={variant() === "obscured"}
        style={{
          minHeight: variant() === "longText" ? 72 : 38,
          fontSize: 14,
          color: token("foreground"),
          placeholderColor: token("muted-foreground"),
          paddingHorizontal: 10,
          paddingVertical: 8,
          borderRadius: 10,
          backgroundColor: token("muted"),
        }}
      />
      {errors().length > 0 ? <Text style={{ fontSize: 12, color: token("destructive") }}>{errors()[0]}</Text> : null}
    </View>
  );
}

function CheckBoxNode(props: NodeProps) {
  const ctx = props.ctx;
  const def = defOf(props);
  const local = signal<boolean | null>(null);
  const checked = computed(() => {
    const l = local();
    if (l !== null) return l;
    return ev(ctx, def() ? def().value : undefined, props.base()) === true;
  });
  const label = computed(() => evText(ctx, def() ? def().label : undefined, props.base()));
  const toggle = () => {
    const next = !checked();
    const d = def();
    const bound = bindingPath(ctx, d ? d.value : undefined, props.base());
    if (bound) a2uiStore.set(ctx.sessionId, ctx.surfaceId, bound, next);
    else local.set(next);
  };
  return <CheckRow label={label} checked={checked} onToggle={toggle} />;
}

function ChoicePickerNode(props: NodeProps) {
  const ctx = props.ctx;
  const def = defOf(props);
  const local = signal<string[] | null>(null);
  const multi = computed(() => !!def() && def().variant === "multipleSelection");
  const chips = computed(() => !def() || def().displayStyle !== "checkbox");
  const options = computed((): { label: string; value: string }[] => {
    const d = def();
    const list: any[] = d && Array.isArray(d.options) ? d.options : [];
    return list.map((o: any) => ({ label: evText(ctx, o ? o.label : undefined, props.base()), value: String((o && o.value) ?? "") }));
  });
  // value 始终是字符串数组（单选也是），和目录定义一致。
  const selected = computed((): string[] => {
    const l = local();
    if (l !== null) return l;
    const v = ev(ctx, def() ? def().value : undefined, props.base());
    if (Array.isArray(v)) return v.map(String);
    return typeof v === "string" && v !== "" ? [v] : [];
  });
  const label = computed(() => evText(ctx, def() ? def().label : undefined, props.base()));
  const toggle = (value: string) => {
    const has = selected().includes(value);
    const next = multi() ? (has ? selected().filter((x) => x !== value) : [...selected(), value]) : has ? [] : [value];
    const d = def();
    const bound = bindingPath(ctx, d ? d.value : undefined, props.base());
    if (bound) a2uiStore.set(ctx.sessionId, ctx.surfaceId, bound, next);
    else local.set(next);
  };
  return (
    <View style={{ gap: 6 }}>
      {label() !== "" ? <Text style={fieldLabel()}>{label()}</Text> : null}
      <View style={{ flexDirection: chips() ? "row" : "column", flexWrap: chips() ? "wrap" : "nowrap", gap: 6 }}>
        <Each of={options()} key={(_o, i) => i}>
          {(o, i) =>
            chips() ? (
              <Chip label={() => o().label} selected={() => selected().includes(o().value)} onPress={() => toggle(o().value)} />
            ) : (
              <CheckRow label={() => o().label} checked={() => selected().includes(o().value)} onToggle={() => toggle(o().value)} />
            )
          }
        </Each>
      </View>
    </View>
  );
}

function SliderNode(props: NodeProps) {
  const ctx = props.ctx;
  const def = defOf(props);
  const local = signal<number | null>(null);
  const min = computed(() => {
    const n = Number(def() ? def().min : undefined);
    return Number.isFinite(n) ? n : 0;
  });
  const max = computed(() => {
    const n = Number(def() ? def().max : undefined);
    return Number.isFinite(n) ? Math.max(n, min() + 1e-6) : min() + 100;
  });
  const step = computed(() => {
    const d = def();
    const steps = Number(d ? d.steps : undefined);
    return Number.isInteger(steps) && steps >= 1 ? (max() - min()) / steps : undefined;
  });
  const value = computed(() => {
    const l = local();
    if (l !== null) return l;
    const n = Number(ev(ctx, def() ? def().value : undefined, props.base()));
    return Number.isFinite(n) ? n : min();
  });
  const label = computed(() => evText(ctx, def() ? def().label : undefined, props.base()));
  const write = (n: number) => {
    const s = step();
    const snapped = s ? Math.round((n - min()) / s) * s + min() : n;
    const d = def();
    const bound = bindingPath(ctx, d ? d.value : undefined, props.base());
    if (bound) a2uiStore.set(ctx.sessionId, ctx.surfaceId, bound, snapped);
    else local.set(snapped);
  };
  return (
    <View style={{ gap: 6 }}>
      {label() !== "" ? (
        <Text style={fieldLabel()}>
          {label()}　{Math.round(value() * 100) / 100}
        </Text>
      ) : null}
      <Slider
        value={value()}
        min={min()}
        max={max()}
        step={step()}
        onChange={({ value: v }) => write(Number(v))}
        accessibilityLabel={label() !== "" ? label() : "滑块"}
      />
    </View>
  );
}

function DateTimeInputNode(props: NodeProps) {
  const ctx = props.ctx;
  const def = defOf(props);
  const local = signal<string | null>(null);
  const label = computed(() => evText(ctx, def() ? def().label : undefined, props.base()));
  const hint = computed(() => {
    const d = def();
    const time = !!d && d.enableTime === true;
    const date = (!!d && d.enableDate === true) || (!time && (!d || d.enableDate !== false));
    return date && time ? "YYYY-MM-DD HH:mm" : time ? "HH:mm" : "YYYY-MM-DD";
  });
  const value = computed(() => {
    const l = local();
    if (l !== null) return l;
    return evText(ctx, def() ? def().value : undefined, props.base());
  });
  const write = (text: string) => {
    const d = def();
    const bound = bindingPath(ctx, d ? d.value : undefined, props.base());
    if (bound) a2uiStore.set(ctx.sessionId, ctx.surfaceId, bound, text);
    else local.set(text);
  };
  return (
    <View style={{ gap: 6 }}>
      {label() !== "" ? <Text style={fieldLabel()}>{label()}</Text> : null}
      <Input
        value={value()}
        onChange={({ value: v }) => write(v)}
        placeholder={hint()}
        accessibilityLabel={label() !== "" ? label() : hint()}
        style={{
          minHeight: 38,
          fontSize: 14,
          color: token("foreground"),
          placeholderColor: token("muted-foreground"),
          paddingHorizontal: 10,
          paddingVertical: 8,
          borderRadius: 10,
          backgroundColor: token("muted"),
        }}
      />
    </View>
  );
}

function BoxNode(props: NodeProps & { direction: "row" | "column" }) {
  const ctx = props.ctx;
  const def = defOf(props);
  const template = computed(() => {
    const c = def() ? def().children : undefined;
    return c && typeof c === "object" && !Array.isArray(c) && typeof c.path === "string" ? { path: c.path, id: String(c.componentId ?? "") } : null;
  });
  const items = computed((): any[] => {
    const t = template();
    if (!t) return [];
    const v = ev(ctx, { "@path": t.path }, props.base());
    return Array.isArray(v) ? v : [];
  });
  const staticIds = computed((): string[] => {
    const c = def() ? def().children : undefined;
    return Array.isArray(c) ? c.filter((x) => typeof x === "string") : [];
  });
  // 列表模板里每一项的路径前缀：/列表路径/下标（相对路径在它下面解析）。
  const baseOf = (index: () => number) => () => toPath(scopeOf(ctx, props.base()), template() ? (template() as { path: string }).path : "") + "/" + index();
  return (
    <View style={boxStyle(def(), props.direction)}>
      <Each of={template() ? [] : staticIds()} key={(cid) => cid}>
        {(cid) => <Node ctx={ctx} id={() => cid()} base={props.base} depth={(props.depth ?? 0) + 1} />}
      </Each>
      <If when={template() !== null}>
        <Each of={items()} key={(_item, i) => i}>
          {(_item, i) => <Node ctx={ctx} id={() => (template() ? template()!.id : "")} base={baseOf(i)} depth={(props.depth ?? 0) + 1} />}
        </Each>
      </If>
    </View>
  );
}

function ListNode(props: NodeProps) {
  const def = defOf(props);
  const horizontal = computed(() => !!def() && def().direction === "horizontal");
  return (
    <>
      {horizontal() ? (
        <BoxNode ctx={props.ctx} id={props.id} base={props.base} direction="row" depth={props.depth} />
      ) : (
        <BoxNode ctx={props.ctx} id={props.id} base={props.base} direction="column" depth={props.depth} />
      )}
    </>
  );
}

function CardNode(props: NodeProps) {
  const def = defOf(props);
  const child = computed(() => childIdOf(def(), "child"));
  return (
    <View style={innerCardStyle()}>
      <Node ctx={props.ctx} id={() => child()} base={props.base} depth={(props.depth ?? 0) + 1} />
    </View>
  );
}

function DividerNode(props: NodeProps) {
  const def = defOf(props);
  return (
    <View
      style={
        !!def() && def().axis === "vertical"
          ? { width: 1, alignSelf: "stretch", backgroundColor: token("border") }
          : { height: 1, backgroundColor: token("border") }
      }
    />
  );
}

// 基础目录的图标名 → 应用自绘的 Glyph。目录有 57 个图标名，这里只映射了
// 形状对得上的；其余不画（Icon 组件本身没有文字，不影响布局）。
const ICONS: Record<string, GlyphName> = {
  add: "plus",
  attachFile: "file",
  check: "check",
  close: "close",
  download: "arrow-down",
  error: "alert",
  folder: "file",
  refresh: "regenerate",
  send: "send",
  stop: "stop",
  warning: "alert",
};

/** 只认对象自己的键：ICONS 是普通对象，"__proto__" 这类继承来的键也是真值。 */
function glyphFor(name: string): GlyphName | undefined {
  return Object.prototype.hasOwnProperty.call(ICONS, name) ? ICONS[name] : undefined;
}

function IconNode(props: NodeProps) {
  const def = defOf(props);
  const name = computed(() => {
    const n = def() ? def().name : undefined;
    return typeof n === "string" ? n : "";
  });
  return (
    <View style={{ width: 20, height: 20, alignItems: "center", justifyContent: "center" }}>
      {glyphFor(name()) ? <Glyph name={glyphFor(name())!} size={16} tint={token("muted-foreground")} /> : null}
    </View>
  );
}

function ImageNode(props: NodeProps) {
  const def = defOf(props);
  const url = computed(() => evText(props.ctx, def() ? def().url : undefined, props.base()));
  const height = computed(() => {
    const v = String((def() && def().variant) || "");
    return v === "icon" ? 24 : v === "avatar" ? 40 : v === "header" ? 200 : v === "mediumFeature" ? 120 : v === "smallFeature" ? 56 : 160;
  });
  return (
    <If when={url() !== ""}>
      <Image src={url()} style={{ width: "100%", height: height(), borderRadius: 10, backgroundColor: token("muted") }} />
    </If>
  );
}

/** Video / AudioPlayer：原生播放器还没接，先给一张能打开链接的卡片。 */
function MediaNode(props: NodeProps, kind: "video" | "audio") {
  const ctx = props.ctx;
  const def = defOf(props);
  const url = computed(() => evText(ctx, def() ? def().url : undefined, props.base()));
  const description = computed(() => evText(ctx, def() ? def().description : undefined, props.base()));
  const open = () => {
    const u = url();
    if (u) openUrl(u).catch(() => ctx.report("打不开链接：" + u));
  };
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 10, padding: 10, borderRadius: 10, backgroundColor: token("muted") }}>
      <View style={{ width: 32, height: 32, borderRadius: 16, alignItems: "center", justifyContent: "center", backgroundColor: token("secondary") }}>
        <Glyph name="file" size={15} tint={token("secondary-foreground")} />
      </View>
      <View style={{ flex: 1, gap: 2 }}>
        <Text style={{ fontSize: 13.5, fontWeight: "600", color: token("foreground"), numberOfLines: 1 }}>
          {description() !== "" ? description() : kind === "video" ? "视频" : "音频"}
        </Text>
        <Text style={{ fontSize: 11.5, color: token("muted-foreground"), numberOfLines: 1 }}>
          {url()}
        </Text>
      </View>
      <ButtonFace label={() => "打开"} variant={() => "default"} disabled={() => url() === ""} onPress={open} />
    </View>
  );
}

function TabsNode(props: NodeProps) {
  const ctx = props.ctx;
  const def = defOf(props);
  const selected = signal(0);
  const tabs = computed((): any[] => {
    const d = def();
    return d && Array.isArray(d.tabs) ? d.tabs : [];
  });
  const titles = computed((): string[] => tabs().map((t: any) => evText(ctx, t ? t.title : undefined, props.base())));
  // 标签变少时把选中项拉回范围内。
  const active = computed(() => Math.min(selected(), Math.max(tabs().length - 1, 0)));
  const activeChild = computed(() => {
    const t = tabs()[active()];
    return t && typeof t.child === "string" ? t.child : "";
  });
  return (
    <View style={{ borderRadius: 12, borderWidth: 1, borderColor: token("border"), overflow: "hidden", backgroundColor: token("background") }}>
      <View style={{ flexDirection: "row", backgroundColor: token("muted"), padding: 3, gap: 3 }}>
        <Each of={titles()} key={(_t, i) => i}>
          {(t, i) => (
            <View
              onPress={() => selected.set(i())}
              role="tab"
              accessibilityLabel={t()}
              accessibilityState={{ selected: active() === i() }}
              style={{
                flex: 1,
                height: 30,
                borderRadius: 8,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: active() === i() ? token("secondary") : "transparent",
              }}
            >
              <Text
                style={{
                  fontSize: 12.5,
                  fontWeight: active() === i() ? "700" : "500",
                  color: active() === i() ? token("primary") : token("muted-foreground"),
                  numberOfLines: 1,
                }}
              >
                {t()}
              </Text>
            </View>
          )}
        </Each>
      </View>
      <View style={{ padding: 12 }}>
        <Node ctx={ctx} id={() => activeChild()} base={props.base} depth={(props.depth ?? 0) + 1} />
      </View>
    </View>
  );
}

/** Modal：触发器点了之后在原地展开内容（不盖住对话），再点一次或点关闭收起。 */
function ModalNode(props: NodeProps) {
  const ctx = props.ctx;
  const def = defOf(props);
  const open = signal(false);
  const trigger = computed(() => {
    const id = childIdOf(def(), "trigger");
    const s = ctx.surface();
    return s && id ? s.components[id] : undefined;
  });
  const label = computed(() => childLabel(ctx, trigger(), props.base()) ?? "查看");
  const variant = computed(() => String((trigger() && trigger().variant) || "default"));
  const content = computed(() => childIdOf(def(), "content"));
  const press = () => {
    open.set(!open());
    // 触发器自己的 action（如果有）照常发出：打开弹层和它的动作不互斥。
    const t = trigger();
    if (t && t.action) runAction(ctx, t, props.base(), label() ?? "");
  };
  return (
    <View style={{ gap: 8 }}>
      <ButtonFace label={label} variant={variant} disabled={() => content() === ""} onPress={press} />
      <If when={open()}>
        <View style={innerCardStyle()}>
          <View style={{ flexDirection: "row", justifyContent: "flex-end" }}>
            <View
              onPress={() => open.set(false)}
              role="button"
              accessibilityLabel="关闭"
              style={{ width: 26, height: 26, alignItems: "center", justifyContent: "center" }}
            >
              <Glyph name="close" size={14} tint={token("muted-foreground")} />
            </View>
          </View>
          <Node ctx={ctx} id={() => content()} base={props.base} depth={(props.depth ?? 0) + 1} />
        </View>
      </If>
    </View>
  );
}

function UnknownNode(props: { kind: () => string }) {
  return <Text style={{ fontSize: 12.5, color: token("muted-foreground") }}>（暂不支持显示的组件：{props.kind()}）</Text>;
}

const RENDERERS: Record<string, (props: NodeProps) => any> = {
  Text: TextNode,
  Image: ImageNode,
  Icon: IconNode,
  Video: (p) => MediaNode(p, "video"),
  AudioPlayer: (p) => MediaNode(p, "audio"),
  Row: (p) => <BoxNode ctx={p.ctx} id={p.id} base={p.base} direction="row" depth={p.depth} />,
  Column: (p) => <BoxNode ctx={p.ctx} id={p.id} base={p.base} direction="column" depth={p.depth} />,
  List: ListNode,
  Card: CardNode,
  Tabs: TabsNode,
  Modal: ModalNode,
  Divider: DividerNode,
  Button: ButtonNode,
  TextField: TextFieldNode,
  CheckBox: CheckBoxNode,
  ChoicePicker: ChoicePickerNode,
  Slider: SliderNode,
  DateTimeInput: DateTimeInputNode,
};

/** 画一个组件：按定义的 component 字段分派。weight（flex-grow）只对 Row / Column 的直接子组件有意义。 */
function Node(props: NodeProps) {
  const ctx = props.ctx;
  const depth = props.depth ?? 0;
  const kind = computed(() => {
    ctx.tick();
    const s = ctx.surface();
    const d = s ? s.components[props.id()] : undefined;
    return d && typeof d.component === "string" ? d.component : "";
  });
  const weight = computed(() => {
    ctx.tick();
    const s = ctx.surface();
    const d = s ? s.components[props.id()] : undefined;
    return !!d && typeof d.weight === "number" && d.weight > 0 ? d.weight : undefined;
  });
  const tree = () => {
    // 兜底：Rust 侧会拒绝成环的引用，这里保证即使漏过来也不会栈溢出。
    if (depth > MAX_DEPTH) {
      return <Text style={{ fontSize: 12.5, color: token("muted-foreground") }}>（嵌套过深，已停止展开）</Text>;
    }
    const k = kind();
    const render = RENDERERS[k];
    return render ? render(props) : k ? <UnknownNode kind={() => k} /> : null;
  };
  return (
    <>
      {weight() === undefined ? (
        tree()
      ) : (
        <View style={{ flexGrow: weight(), flexBasis: 0, flexShrink: 1, minWidth: 0 }}>
          {tree()}
        </View>
      )}
    </>
  );
}

/**
 * 对话里的一个 A2UI 界面。surface 不在了（被 deleteSurface）、或 root 组件还没到
 * （流式生成中），就什么都不画——不然会先闪出一个空卡片框。
 */
export function A2uiSurface(props: { sessionId: string; surfaceId: string; onAction: (action: A2uiAction) => void }) {
  const tick = signal(0);
  effect(() => a2uiStore.onChange(() => tick.set(tick() + 1)));
  const notice = signal("");
  const ctx: Ctx = {
    sessionId: props.sessionId,
    surfaceId: props.surfaceId,
    tick,
    surface: () => a2uiStore.get(props.sessionId, props.surfaceId),
    fire: props.onAction,
    report: (message) => notice.set(message),
  };
  const ready = computed(() => {
    tick();
    const s = a2uiStore.get(props.sessionId, props.surfaceId);
    return !!(s && s.components.root);
  });
  return (
    <If when={ready()}>
      <View style={cardStyle()}>
        <Node ctx={ctx} id={() => "root"} base={() => ""} depth={0} />
        {notice() !== "" ? <Text style={{ fontSize: 12, color: token("destructive") }}>{notice()}</Text> : null}
      </View>
    </If>
  );
}
