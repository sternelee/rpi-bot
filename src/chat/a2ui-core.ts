// A2UI 1.0 渲染端内核：消息处理、数据模型、绑定求值、目录函数。
//
// 只有数据逻辑，不碰 UI（渲染在 a2ui.tsx），所以可以脱开界面直接测。
// 协议：https://a2ui.org/concepts/messages/ · https://a2ui.org/concepts/data-binding/
// 目录：https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json
//
// JSON 一律用 any：消息和组件定义是模型生成的，结构在 Rust 侧（a2ui.rs）
// 校验过，渲染端对缺失或类型不对的字段一律宽容，不让一处小错弄坏整张界面。

/** 一个 surface：扁平的组件表（靠 id 互相引用）+ 一份数据模型。 */
export interface Surface {
  id: string;
  /** id → 组件定义。 */
  components: Record<string, any>;
  /** 数据模型的根。 */
  data: any;
  /** 建界面时带了 sendDataModel：动作回传时把整份数据模型附上。 */
  sendDataModel: boolean;
  /** 每次变化 +1。 */
  rev: number;
}

export type ApplyResult =
  | { kind: "createSurface" | "updateComponents" | "updateDataModel" | "deleteSurface"; surfaceId: string }
  | { kind: "error"; error: string };

const MESSAGE_KEYS = ["createSurface", "updateComponents", "updateDataModel", "deleteSurface"] as const;

/** 所有会话的 surface。surfaceId 按会话隔离（协议：在渲染上下文内唯一）。 */
export class A2uiStore {
  private surfaces = new Map<string, Surface>();
  private listeners = new Set<() => void>();
  /** 每次变化 +1。 */
  version = 0;

  get(sessionId: string, surfaceId: string): Surface | undefined {
    return this.surfaces.get(key(sessionId, surfaceId));
  }

  /** 订阅变化，返回取消订阅的函数。 */
  onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  /** 处理一条 agent → 渲染端的消息。 */
  apply(sessionId: string, msg: any): ApplyResult {
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
      return { kind: "error", error: "消息必须是对象" };
    }
    const kind = MESSAGE_KEYS.find((k) => k in msg);
    if (!kind) return { kind: "error", error: "认不出消息键" };
    const body: any = msg[kind] && typeof msg[kind] === "object" ? msg[kind] : {};
    const surfaceId = typeof body.surfaceId === "string" ? body.surfaceId : "";
    if (!surfaceId) return { kind: "error", error: "缺少 surfaceId" };
    const k = key(sessionId, surfaceId);

    try {
      if (kind === "createSurface") {
        // 同一个 surfaceId 再次 create：合并（流式阶段可能已经推过一遍）。
        const s: Surface = this.surfaces.get(k) ?? {
          id: surfaceId,
          components: {},
          data: {},
          sendDataModel: false,
          rev: 0,
        };
        if (Array.isArray(body.components)) {
          for (const c of body.components) {
            if (c && typeof c === "object" && typeof c.id === "string") s.components[c.id] = c;
          }
        }
        if (body.dataModel && typeof body.dataModel === "object") s.data = body.dataModel;
        if (body.sendDataModel === true) s.sendDataModel = true;
        this.surfaces.set(k, s);
        this.touch(s);
        return { kind, surfaceId };
      }
      const s = this.surfaces.get(k);
      if (!s) return { kind: "error", error: "surface「" + surfaceId + "」不存在" };

      if (kind === "updateComponents") {
        if (Array.isArray(body.components)) {
          for (const c of body.components) {
            if (c && typeof c === "object" && typeof c.id === "string") s.components[c.id] = c;
          }
        }
        this.touch(s);
        return { kind, surfaceId };
      }
      if (kind === "updateDataModel") {
        const path = typeof body.path === "string" && body.path !== "" ? body.path : "/";
        // 1.0：value 必填，null 表示删除这个键。
        s.data = setPointer(s.data, path, body.value);
        this.touch(s);
        return { kind, surfaceId };
      }
      this.surfaces.delete(k);
      this.touch(s);
      return { kind: "deleteSurface", surfaceId };
    } catch (e) {
      return { kind: "error", error: String(e) };
    }
  }

  /** 写数据模型（输入组件的双向绑定走这里）。 */
  set(sessionId: string, surfaceId: string, path: string, value: any): void {
    const s = this.get(sessionId, surfaceId);
    if (!s) return;
    try {
      s.data = setPointer(s.data, path, value);
    } catch {
      return;
    }
    this.touch(s);
  }

  /** 开新对话：这个会话的界面都清掉。 */
  removeSession(sessionId: string): void {
    const prefix = sessionId + "\u0000";
    let changed = false;
    for (const k of Array.from(this.surfaces.keys())) {
      if (k.startsWith(prefix)) {
        this.surfaces.delete(k);
        changed = true;
      }
    }
    if (changed) this.version += 1;
  }

  private touch(s: Surface): void {
    s.rev += 1;
    this.version += 1;
    for (const fn of this.listeners) fn();
  }
}

function key(sessionId: string, surfaceId: string): string {
  return sessionId + "\u0000" + surfaceId;
}

// ---------------------------------------------------------------------------
// JSON Pointer（RFC 6901）
// ---------------------------------------------------------------------------

export function parsePointer(path: string): string[] {
  if (!path || path === "/") return [];
  if (!path.startsWith("/")) throw new Error("JSON Pointer 必须以 / 开头：" + path);
  return path.slice(1).split("/").map((t) => t.replace(/~1/g, "/").replace(/~0/g, "~"));
}

export function getPointer(root: any, path: string): any {
  let cur = root;
  for (const tok of parsePointer(path)) {
    if (cur === null || cur === undefined) return undefined;
    if (Array.isArray(cur)) {
      const i = Number(tok);
      if (!Number.isInteger(i) || i < 0 || i >= cur.length) return undefined;
      cur = cur[i];
    } else {
      cur = cur[tok];
    }
  }
  return cur;
}

/** 就地写入，返回（可能被替换的）根。value 为 null 时删除该键（1.0 的语义）。 */
export function setPointer(root: any, path: string, value: any): any {
  const tokens = parsePointer(path);
  if (tokens.length === 0) return value === null ? {} : value;
  // 删除一个本来就不存在的键：什么都不动，免得留下一串空对象。
  if (value === null && getPointer(root, path) === undefined) return root;
  let base = root;
  if (base === null || typeof base !== "object") base = {};
  let cur = base;
  for (let i = 0; i < tokens.length - 1; i++) {
    const tok = tokens[i];
    const next = tokens[i + 1];
    let child: any = Array.isArray(cur) ? cur[Number(tok)] : cur[tok];
    if (child === null || typeof child !== "object") {
      child = /^\d+$/.test(next) ? [] : {};
      assign(cur, tok, child);
    }
    cur = child;
  }
  assign(cur, tokens[tokens.length - 1], value);
  return base;
}

function assign(container: any, tok: string, value: any): void {
  if (Array.isArray(container)) {
    const i = Number(tok);
    if (!Number.isInteger(i) || i < 0) return;
    while (container.length < i) container.push(null);
    if (value === null) {
      if (i < container.length) container.splice(i, 1);
    } else {
      container[i] = value;
    }
  } else if (value === null) {
    delete container[tok];
  } else {
    container[tok] = value;
  }
}

// ---------------------------------------------------------------------------
// 绑定求值与目录函数
// ---------------------------------------------------------------------------

/** 求值时的上下文：surface 的数据 + 当前的路径前缀（列表模板里是 "/列表/下标"）。 */
export interface Scope {
  data: any;
  base: string;
}

/** 函数运行时可能用到的外部能力。 */
export interface FnCtx {
  /** 列表模板里当前项的下标，供 @index 用。 */
  index: number;
  /** 打开外部链接（目录函数 openUrl）。没提供就静默跳过。 */
  openUrl?: (url: string) => void;
}

export interface ValidationResult {
  isValid: boolean;
  message?: string;
  errorCode?: string;
}

/** 相对路径接在当前作用域上；以 / 开头的是根路径。 */
export function toPath(scope: Scope, p: string): string {
  if (p.startsWith("/")) return p;
  return scope.base === "" ? "/" + p : scope.base + "/" + p;
}

export function lookup(scope: Scope, p: string): any {
  return getPointer(scope.data, toPath(scope, p));
}

export function asString(v: any): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "string") return v;
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

function numOf(v: any, what: string): number {
  const n = typeof v === "number" ? v : Number(v);
  if (v === null || v === "" || typeof v === "boolean" || !Number.isFinite(n)) {
    throw new Error(what + " 不是数字");
  }
  return n;
}

/** 求值一个动态值：字面量原样返回，{"@path"} 读数据模型，{"@call"} 调目录函数。 */
export function evalValue(v: any, scope: Scope, ctx: FnCtx): any {
  if (v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) {
    const out: any[] = [];
    for (const item of v) out.push(evalValue(item, scope, ctx));
    return out;
  }
  if ("@path" in v) return lookup(scope, String(v["@path"]));
  if ("@call" in v) return callFunction(String(v["@call"]), v.args, scope, ctx);
  const out: any = {};
  for (const k of Object.keys(v)) out[k] = evalValue(v[k], scope, ctx);
  return out;
}

type Args = Record<string, any>;
type CatalogFn = (args: Args, scope: Scope, ctx: FnCtx) => any;

const ok = (): ValidationResult => ({ isValid: true });
const bad = (message: string, errorCode = "VALIDATION_ERROR"): ValidationResult => ({
  isValid: false,
  message,
  errorCode,
});

function decimalDigits(n: number, width: number): string {
  let s = String(Math.trunc(Math.abs(n)));
  while (s.length < width) s = "0" + s;
  return s;
}

/** 按位数分组（1,234,567）。不用 Intl：nsh 的 JS 运行时不一定带。 */
function group(digits: string): string {
  return digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

export function formatNumber(value: any, decimals?: number, grouping = true): string {
  const n = numOf(value, "formatNumber.value");
  const d =
    typeof decimals === "number" && Number.isFinite(decimals)
      ? Math.max(0, Math.trunc(decimals))
      : Number.isInteger(n)
        ? 0
        : 2;
  const fixed = Math.abs(n).toFixed(d);
  const dot = fixed.indexOf(".");
  const intPart = dot < 0 ? fixed : fixed.slice(0, dot);
  const frac = dot < 0 ? "" : fixed.slice(dot);
  return (n < 0 ? "-" : "") + (grouping ? group(intPart) : intPart) + frac;
}

const CURRENCY_SYMBOLS: Record<string, string> = {
  USD: "$",
  EUR: "€",
  GBP: "£",
  CNY: "¥",
  RMB: "¥",
  JPY: "¥",
  HKD: "HK$",
  TWD: "NT$",
  KRW: "₩",
  INR: "₹",
  RUB: "₽",
  BRL: "R$",
  AUD: "A$",
  CAD: "C$",
  SGD: "S$",
  CHF: "CHF ",
};
/** 这些货币日常不带小数。 */
const ZERO_DECIMAL = ["JPY", "KRW", "CLP", "ISK"];

export function formatCurrency(value: any, currency: any, decimals?: number, grouping = true): string {
  const code = String(currency ?? "").toUpperCase();
  // 货币默认两位小数；日元、韩元这类零小数货币才是 0 位。
  const d = typeof decimals === "number" && Number.isFinite(decimals) ? decimals : ZERO_DECIMAL.includes(code) ? 0 : 2;
  const text = formatNumber(Math.abs(numOf(value, "formatCurrency.value")), d, grouping);
  const n = numOf(value, "formatCurrency.value");
  const sym = CURRENCY_SYMBOLS[code];
  const sign = n < 0 ? "-" : "";
  return sym ? sign + sym + text : sign + text + " " + (code || "");
}

/** formatDate 的模式字母（年、月、日、星期、时、分、秒、上下午）。 */
const DATE_TOKEN_LETTERS = ["y", "M", "d", "E", "h", "H", "m", "s", "a"];

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const MONTHS_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const DAYS_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** 时间戳（毫秒 / ISO 字符串 / Date）→ Date。 */
export function toDate(value: any): Date {
  if (value instanceof Date) return value;
  const d = typeof value === "number" ? new Date(value) : new Date(String(value ?? ""));
  if (Number.isNaN(d.getTime())) throw new Error("不是有效的时间：" + String(value));
  return d;
}

/** Unicode TR35 日期模式的常用部分（英文名称）。 */
export function formatDate(value: any, pattern: any): string {
  const d = toDate(value);
  const fmt = String(pattern ?? "yyyy-MM-dd");
  let out = "";
  let i = 0;
  while (i < fmt.length) {
    const c = fmt[i];
    if (c === "'") {
      // 单引号里是字面量；'' 是一个单引号。
      if (fmt[i + 1] === "'") {
        out += "'";
        i += 2;
        continue;
      }
      const end = fmt.indexOf("'", i + 1);
      if (end < 0) {
        out += fmt.slice(i + 1);
        break;
      }
      out += fmt.slice(i + 1, end);
      i = end + 1;
      continue;
    }
    if (!DATE_TOKEN_LETTERS.includes(c)) {
      out += c;
      i += 1;
      continue;
    }
    let n = 1;
    while (fmt[i + n] === c) n += 1;
    const tok = c.repeat(n);
    const h12 = d.getHours() % 12 === 0 ? 12 : d.getHours() % 12;
    const parts: Record<string, string> = {
      yy: decimalDigits(d.getFullYear() % 100, 2),
      yyyy: String(d.getFullYear()),
      M: String(d.getMonth() + 1),
      MM: decimalDigits(d.getMonth() + 1, 2),
      MMM: MONTHS_SHORT[d.getMonth()],
      MMMM: MONTHS[d.getMonth()],
      d: String(d.getDate()),
      dd: decimalDigits(d.getDate(), 2),
      E: DAYS_SHORT[d.getDay()],
      EEEE: DAYS[d.getDay()],
      h: String(h12),
      hh: decimalDigits(h12, 2),
      H: String(d.getHours()),
      HH: decimalDigits(d.getHours(), 2),
      mm: decimalDigits(d.getMinutes(), 2),
      ss: decimalDigits(d.getSeconds(), 2),
      a: d.getHours() < 12 ? "AM" : "PM",
    };
    out += parts[tok] ?? tok;
    i += n;
  }
  return out;
}

/** 英文规则：0 → zero（给了的话），1 → one（给了的话），其余 → other。 */
export function pluralize(args: Args): string {
  const n = numOf(args.value, "pluralize.value");
  const category = n === 0 ? "zero" : n === 1 ? "one" : n === 2 ? "two" : "other";
  const picked = args[category];
  return picked === undefined || picked === null ? asString(args.other) : asString(picked);
}

/** 从 start（" 之后）找到配对的 " 的下标。 */
function matchExpr(s: string, start: number): number {
  let depth = 1;
  let quote = "";
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      if (c === "\\") i += 1;
      else if (c === quote) quote = "";
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      continue;
    }
    if (c === "$" && s[i + 1] === "{") {
      depth += 1;
      i += 1;
      continue;
    }
    if (c === "}") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** 顶层逗号切分（引号、括号、嵌套插值里的逗号不算）。 */
function splitTop(s: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote = "";
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      if (c === "\\") i += 1;
      else if (c === quote) quote = "";
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      continue;
    }
    if (c === "$" && s[i + 1] === "{") {
      depth += 1;
      i += 1;
      continue;
    }
    if (c === "(" || c === "[" || c === "{") {
      depth += 1;
      continue;
    }
    if (c === ")" || c === "]" || c === "}") {
      depth -= 1;
      continue;
    }
    if (c === "," && depth === 0) {
      parts.push(s.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(s.slice(start));
  return parts;
}

function unquote(s: string): string {
  const q = s[0];
  return s
    .slice(1, -1)
    .replace(/\\'/g, "'")
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, "\\");
}

/** 插值表达式：路径、字面量、嵌套的 "${…}"、或带具名参数的函数调用。 */
function evalExpr(src: string, scope: Scope, ctx: FnCtx): any {
  const s = src.trim();
  if (s.startsWith("${") && s.endsWith("}")) return evalExpr(s.slice(2, -1), scope, ctx);
  if (s.startsWith("/")) return getPointer(scope.data, s);
  if ((s[0] === "'" || s[0] === '"') && s.length >= 2 && s[s.length - 1] === s[0]) return unquote(s);
  if (/^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(s)) return Number(s);
  if (s === "true") return true;
  if (s === "false") return false;
  if (s === "null") return null;
  // 函数名可以带 @（系统函数 @index）。
  const call = /^(@?[A-Za-z_]\w*)\s*\((.*)\)$/s.exec(s);
  if (call) {
    const args: Args = {};
    const body = call[2].trim();
    if (body) {
      for (const part of splitTop(body)) {
        const ci = part.indexOf(":");
        if (ci < 0) continue;
        args[part.slice(0, ci).trim()] = evalExpr(part.slice(ci + 1), scope, ctx);
      }
    }
    return callFunction(call[1], args, scope, ctx);
  }
  // 相对路径（列表模板里）。
  return getPointer(scope.data, toPath(scope, s));
}

/** 目录函数 formatString：把 "${表达式}" 换成数据模型里的值或函数结果。 */
export function formatString(template: string, scope: Scope, ctx: FnCtx): string {
  let out = "";
  let i = 0;
  while (i < template.length) {
    const c = template[i];
    // "\${" 是字面量的 "${"
    if (c === "\\" && template[i + 1] === "$" && template[i + 2] === "{") {
      out += "${";
      i += 3;
      continue;
    }
    if (c === "$" && template[i + 1] === "{") {
      const end = matchExpr(template, i + 2);
      if (end < 0) {
        out += template.slice(i);
        break;
      }
      let v: any;
      try {
        v = evalExpr(template.slice(i + 2, end), scope, ctx);
      } catch {
        v = "";
      }
      out += v === undefined || v === null ? "" : typeof v === "string" ? v : JSON.stringify(v);
      i = end + 1;
      continue;
    }
    out += c;
    i += 1;
  }
  return out;
}

/** 目录的正则方言：不超过 256 个字符，不支持反向引用、后行断言、命名分组和 \p{…}。 */
const MAX_REGEX_LENGTH = 256;

/** 跳过一个字符类 [...]，返回它右括号的下标；没闭合就停在末尾。 */
function skipCharClass(pattern: string, open: number): number {
  let j = open + 1;
  if (pattern[j] === "^") j += 1;
  if (pattern[j] === "]") j += 1;
  while (j < pattern.length && pattern[j] !== "]") {
    if (pattern[j] === "\\") j += 1;
    j += 1;
  }
  return Math.min(j, pattern.length - 1);
}

/** 开区间量词：*、+、{n,}。{n} 和 {n,m} 有上界，不算。 */
function isOpenQuantifier(pattern: string, at: number): boolean {
  const c = pattern[at];
  return c === "*" || c === "+" || (c === "{" && /^\{\d+,\}/.test(pattern.slice(at)));
}

/**
 * 可能灾难性回溯的形态：带开区间量词的分组里面还有开区间量词，比如 (a+)+、(\w+\s?)*。
 * 没有可靠的静态判断，这里按「星高」这个保守的启发式来；前后断言里的量词
 * 不会让外面的分组回溯，不算。
 */
function hasNestedQuantifier(pattern: string): boolean {
  // 每一项：quantified = 组里有没有开区间量词，look = 是不是前后断言。
  const stack: { quantified: boolean; look: boolean }[] = [];
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "\\") {
      i += 1;
    } else if (c === "[") {
      i = skipCharClass(pattern, i);
    } else if (c === "(") {
      const look = pattern[i + 1] === "?" && (pattern[i + 2] === "=" || pattern[i + 2] === "!");
      stack.push({ quantified: false, look });
    } else if (c === ")" && stack.length > 0) {
      const group = stack.pop()!;
      if (group.quantified && !group.look && isOpenQuantifier(pattern, i + 1)) return true;
      if (stack.length > 0 && !group.look) {
        const parent = stack[stack.length - 1];
        parent.quantified = parent.quantified || group.quantified || isOpenQuantifier(pattern, i + 1);
      }
    } else if (isOpenQuantifier(pattern, i)) {
      if (pattern[i] === "{") {
        const end = pattern.indexOf("}", i);
        if (end > i) i = end;
      }
      if (stack.length > 0) stack[stack.length - 1].quantified = true;
    }
  }
  return false;
}

/** 这个模式能不能交给 JS 的正则引擎执行。不能就返回原因。 */
function regexProblem(pattern: string): string | null {
  if (Array.from(pattern).length > MAX_REGEX_LENGTH) return "正则表达式太长（最多 256 个字符）";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "\\") {
      const next = pattern[i + 1] ?? "";
      if ((next >= "1" && next <= "9") || next === "k") return "正则表达式不支持反向引用";
      if (next === "p" || next === "P") return "正则表达式不支持 \\p{…}";
      i += 1;
    } else if (c === "[") {
      i = skipCharClass(pattern, i);
    } else if (c === "(" && pattern[i + 1] === "?" && pattern[i + 2] === "<") {
      return "正则表达式不支持后行断言和命名分组";
    }
  }
  return hasNestedQuantifier(pattern) ? "正则表达式有嵌套的量词，可能卡住界面，已拒绝执行" : null;
}

const FUNCTIONS: Record<string, CatalogFn> = {
  required: ({ value }) => {
    const empty =
      value === null ||
      value === undefined ||
      (typeof value === "string" && value.trim() === "") ||
      (Array.isArray(value) && value.length === 0);
    return empty ? bad("必填") : ok();
  },
  regex: ({ value, pattern }) => {
    // 目录的限制先过一遍：不支持的模式判无效、不执行，而不是拿去跑。
    const unsupported = regexProblem(String(pattern ?? ""));
    if (unsupported) return bad(unsupported, "REGEX_INVALID");
    try {
      return new RegExp(String(pattern ?? ""), "u").test(asString(value)) ? ok() : bad("格式不正确", "REGEX_MISMATCH");
    } catch {
      return bad("正则表达式无效", "REGEX_INVALID");
    }
  },
  length: ({ value, min, max }) => {
    const n = typeof value === "string" ? value.length : Array.isArray(value) ? value.length : -1;
    if (n < 0) return bad("类型不对", "TYPE_MISMATCH");
    if (min !== undefined && n < Number(min)) return bad("太短了", "LENGTH_OUT_OF_RANGE");
    if (max !== undefined && n > Number(max)) return bad("太长了", "LENGTH_OUT_OF_RANGE");
    return ok();
  },
  numeric: ({ value, min, max }) => {
    if (value === null || value === undefined || value === "" || typeof value === "boolean") return bad("请输入数字");
    const n = Number(value);
    if (!Number.isFinite(n)) return bad("请输入数字", "NOT_A_NUMBER");
    if (min !== undefined && n < Number(min)) return bad("不能小于 " + min, "OUT_OF_RANGE");
    if (max !== undefined && n > Number(max)) return bad("不能大于 " + max, "OUT_OF_RANGE");
    return ok();
  },
  email: ({ value }) => {
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(asString(value)) ? ok() : bad("邮箱格式不对", "INVALID_EMAIL");
  },
  formatString: ({ value }, scope, ctx) => formatString(asString(value), scope, ctx),
  formatNumber: ({ value, decimals, grouping }) =>
    formatNumber(value, decimals, grouping === undefined ? true : Boolean(grouping)),
  formatCurrency: ({ value, currency, decimals, grouping }) =>
    formatCurrency(value, currency, decimals, grouping === undefined ? true : Boolean(grouping)),
  formatDate: ({ value, format }) => formatDate(value, format),
  pluralize,
  openUrl: ({ url }, _scope, ctx) => {
    if (ctx.openUrl && url) ctx.openUrl(String(url));
    return null;
  },
  and: ({ values }) => (Array.isArray(values) ? values : []).every(Boolean),
  or: ({ values }) => (Array.isArray(values) ? values : []).some(Boolean),
  not: ({ value }) => !value,
  // 目录说明的示例里用到 now()（基础目录没把它列为函数），这里补上。
  now: () => Date.now(),
};

/** 调一个目录函数。args 里的绑定先求值。不认识的函数抛错，由调用方决定怎么显示。 */
export function callFunction(name: string, rawArgs: any, scope: Scope, ctx: FnCtx): any {
  if (name === "@index") return ctx.index + numOf(rawArgs && rawArgs.offset !== undefined ? rawArgs.offset : 0, "@index.offset");
  const fn = FUNCTIONS[name];
  if (!fn) throw new Error("目录里没有函数「" + name + "」");
  const args: Args = {};
  if (rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)) {
    for (const k of Object.keys(rawArgs)) args[k] = evalValue(rawArgs[k], scope, ctx);
  }
  return fn(args, scope, ctx);
}

/** 组件上没通过的校验（@checks），返回它们的提示文字。没有校验返回空数组。 */
export function failedChecks(def: any, scope: Scope, ctx: FnCtx): string[] {
  const checks = def && typeof def === "object" ? def["@checks"] ?? def.checks : undefined;
  if (!Array.isArray(checks)) return [];
  const out: string[] = [];
  for (const check of checks) {
    if (!check || typeof check !== "object") continue;
    let failed = false;
    let message = "";
    try {
      const r = evalValue(check.condition, scope, ctx);
      failed = !(r && r.isValid === true);
      message = typeof r?.message === "string" ? r.message : "";
    } catch {
      failed = true;
    }
    if (failed) out.push(typeof check.message === "string" && check.message !== "" ? check.message : message || "无效");
  }
  return out;
}


// ---------------------------------------------------------------------------
// 用户动作：拼出回传给 agent 的 action 消息
// ---------------------------------------------------------------------------

/** 用户在界面上触发了一个事件。 */
export interface A2uiAction {
  /** 规范的 1.0 action 消息（信封），原样交给 agent。 */
  envelope: any;
  /** 这次操作在对话里显示成什么（用户气泡）。 */
  display: string;
}

/**
 * 组件带着 action.event：解析它引用的数据，拼出回传的 action 消息。
 * 不是事件动作（或 surface 已经没了）返回 null。
 */
export function buildAction(
  surface: Surface | undefined,
  def: any,
  scope: Scope,
  ctx: FnCtx,
  fallbackDisplay: string,
): A2uiAction | null {
  const event: any = def && typeof def === "object" ? def.action && def.action.event : null;
  if (!event || typeof event !== "object" || !surface) return null;
  const name = String(event.name ?? "");
  if (!name) return null;

  // context 里的绑定先按当前数据模型求值（协议要求发出去的就是求值后的值）。
  const raw: any = evalValue(event.context, scope, ctx);
  const context = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  // userMessage 是「替用户说的话」。规范里它是 formatString 的结果；
  // 普通字符串就是字面量，原样发——不做「顺手插值」，否则一句话里碰巧
  // 带着模板写法（比如「把 ${name} 换成…」）就会被悄悄改掉。
  const userMessage = asString(evalValue(event.userMessage, scope, ctx));

  const envelope: any = {
    version: "1.0",
    action: {
      name,
      surfaceId: surface.id,
      sourceComponentId: String(def.id ?? ""),
      timestamp: new Date().toISOString(),
      context,
    },
  };
  if (userMessage !== "") envelope.action.userMessage = userMessage;
  // 建界面时要求了 sendDataModel：把整份数据模型附上。
  if (surface.sendDataModel) {
    envelope.action.metadata = {
      a2uiRendererDataModel: { version: "1.0", surfaces: { [surface.id]: surface.data } },
    };
  }
  return { envelope, display: userMessage !== "" ? userMessage : fallbackDisplay };
}

/** 整个应用共用的一份 surface 存储（Rust 侧的事件通道也是全局的）。 */
export const a2uiStore = new A2uiStore();
