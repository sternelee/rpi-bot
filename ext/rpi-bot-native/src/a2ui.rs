//! A2UI（Agent-to-User Interface）1.0 的 agent 侧实现。
//!
//! A2UI 是开放协议：agent 发声明式的 JSON 消息（建界面、改组件、改数据），
//! 客户端用自己的原生组件渲染，不在客户端执行任何代码。这里的分工：
//!
//! - 本文件（agent 侧，一个静态注册的 rpi 扩展）：给模型一个 `a2ui` 工具，
//!   校验模型产出的消息、登记 surface 的归属、推给 UI；用户动作按登记找回 Bot。
//! - `bridge.rs`：把消息作为 `UiDelta { kind: "a2ui" }` 推过 nsh 边界；
//!   工具参数还在流式生成时，就把已经完整的消息逐条推出去（渐进渲染）。
//! - `src/chat/a2ui-core.ts` + `src/chat/a2ui.tsx`（渲染侧）：处理消息、维护
//!   数据模型、求值绑定和目录函数，用 nsh 组件渲染。
//!
//! ## 为什么是「静态扩展」而不是 `rpi-extensions`
//!
//! `rpi-extensions` 用 `libloading` 动态加载 cdylib 插件（ABI 在
//! `rpi-plugin-sdk`）。iOS 不允许运行时 `dlopen` 第三方动态库
//! （architecture.md `6.2），所以这里按它接入 harness 的同一组注入点静态注册：
//! 工具进 `AgentHarnessOptions::tools`，提示词片段进系统提示词，事件在 bridge 的
//! 事件泵里处理。模块边界和扩展一致（工具 / 提示词 / 事件）。
//!
//! ## 推理格式
//!
//! 官方默认的 Express 格式需要专门的编译器，官方也没有 Rust SDK。这里用
//! 「工具调用 + Direct JSON」：模型调用 `a2ui`，参数 `messages` 就是 1.0 的线协议
//! 消息数组（`version` 可省略），不需要编译，只做校验。
//!
//! 协议：https://a2ui.org/concepts/messages/
//! 目录：https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, OnceLock};

use async_trait::async_trait;
use rpi_agent::{AgentError, AgentTool, AgentToolResult, TextContentOrImage};
use rpi_ai::types::{AssistantMessage, Content, Schema, Tool};
use serde_json::{json, Value};
use tokio_util::sync::CancellationToken;

/// 支持的协议版本。
pub const PROTOCOL_VERSION: &str = "1.0";
/// 基础组件目录（渲染端实现了它的全部组件）。
pub const CATALOG_ID: &str = "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json";
/// 模型调用的工具名。
pub const TOOL_NAME: &str = "a2ui";

/// 一次调用最多处理多少条消息；一个 surface 一次最多多少个组件。
const MAX_MESSAGES: usize = 40;
const MAX_COMPONENTS: usize = 200;

/// 基础目录的 18 个组件。
const COMPONENTS: &[&str] = &[
    "Text",
    "Image",
    "Icon",
    "Video",
    "AudioPlayer",
    "Row",
    "Column",
    "List",
    "Card",
    "Tabs",
    "Modal",
    "Divider",
    "Button",
    "TextField",
    "CheckBox",
    "ChoicePicker",
    "Slider",
    "DateTimeInput",
];

/// 渲染端实现了的目录函数（给能力声明用）。
const RENDERER_FUNCTIONS: &[&str] = &[
    "required",
    "regex",
    "length",
    "numeric",
    "email",
    "formatString",
    "formatNumber",
    "formatCurrency",
    "formatDate",
    "pluralize",
    "openUrl",
    "and",
    "or",
    "not",
];

const MESSAGE_KEYS: &[&str] = &[
    "createSurface",
    "updateComponents",
    "updateDataModel",
    "deleteSurface",
];

/// 0.9 及更早版本的消息键：见到就提示模型改写，而不是含糊地说「认不出」。
const LEGACY_KEYS: &[&str] = &["surfaceUpdate", "dataModelUpdate", "beginRendering", "beginTransaction"];

// ---------------------------------------------------------------------------
// 消息：解析与校验
// ---------------------------------------------------------------------------

/// 解析出来的一条消息（已做过结构校验）。
#[derive(Debug)]
enum Parsed {
    Create {
        surface_id: String,
        components: Vec<Value>,
        #[allow(dead_code)]
        data_model: Option<Value>,
    },
    UpdateComponents {
        surface_id: String,
        components: Vec<Value>,
    },
    UpdateData {
        surface_id: String,
        path: String,
        value: Value,
    },
    Delete {
        surface_id: String,
    },
}

impl Parsed {
    fn surface_id(&self) -> &str {
        match self {
            Parsed::Create { surface_id, .. }
            | Parsed::UpdateComponents { surface_id, .. }
            | Parsed::UpdateData { surface_id, .. }
            | Parsed::Delete { surface_id } => surface_id,
        }
    }
}

type Obj = serde_json::Map<String, Value>;

fn non_empty_str(obj: &Obj, key: &str) -> Result<String, String> {
    match obj.get(key).and_then(Value::as_str) {
        Some(s) if !s.trim().is_empty() => Ok(s.to_string()),
        _ => Err(format!("缺少字符串字段 {key}")),
    }
}

/// 解析一条消息。错误信息是写给模型看的：说清楚哪里不对、应该怎么写。
fn parse_message(v: &Value) -> Result<Parsed, String> {
    let obj = v
        .as_object()
        .ok_or_else(|| format!("消息必须是 JSON 对象（收到 {v}）"))?;

    if let Some(ver) = obj.get("version") {
        let ver = ver.as_str().unwrap_or("");
        if ver != PROTOCOL_VERSION {
            return Err(format!(
                "version 只支持 \"{PROTOCOL_VERSION}\"（收到 {ver:?}）。\
                 0.9 的 surfaceUpdate / dataModelUpdate 已经换成 createSurface / updateComponents / updateDataModel"
            ));
        }
    }

    let present: Vec<&str> = MESSAGE_KEYS
        .iter()
        .copied()
        .filter(|k| obj.contains_key(*k))
        .collect();
    let key = match present.as_slice() {
        [one] => *one,
        [] => {
            if let Some(old) = LEGACY_KEYS.iter().find(|k| obj.contains_key(**k)) {
                return Err(format!(
                    "\"{old}\" 是 0.9 的写法。1.0 里用 createSurface（带 components 和 dataModel）、\
                     updateComponents、updateDataModel、deleteSurface"
                ));
            }
            if obj.contains_key("callRendererFunction") {
                return Err(
                    "这个渲染端没有让 agent 调用的函数（不支持 callRendererFunction）。\
                     界面上的交互用 Button 的 action.event"
                        .into(),
                );
            }
            let keys: Vec<&str> = obj.keys().map(String::as_str).collect();
            return Err(format!(
                "认不出这条消息：需要 createSurface / updateComponents / updateDataModel / deleteSurface 之一（收到的键：{}）",
                if keys.is_empty() { "（空）".to_string() } else { keys.join(", ") }
            ));
        }
        many => {
            return Err(format!(
                "一条消息只能有一个键，收到了 {}",
                many.join(" + ")
            ))
        }
    };

    let body = obj
        .get(key)
        .and_then(Value::as_object)
        .ok_or_else(|| format!("{key} 必须是对象"))?;

    match key {
        "createSurface" => {
            let surface_id = non_empty_str(body, "surfaceId")?;
            let components = match body.get("components") {
                None | Some(Value::Null) => Vec::new(),
                Some(Value::Array(a)) => a.clone(),
                Some(_) => return Err("createSurface.components 必须是数组".into()),
            };
            let data_model = match body.get("dataModel") {
                None | Some(Value::Null) => None,
                Some(d @ Value::Object(_)) => Some(d.clone()),
                Some(_) => return Err("createSurface.dataModel 必须是对象".into()),
            };
            Ok(Parsed::Create {
                surface_id,
                components,
                data_model,
            })
        }
        "updateComponents" => {
            let surface_id = non_empty_str(body, "surfaceId")?;
            let components = body
                .get("components")
                .and_then(Value::as_array)
                .filter(|a| !a.is_empty())
                .ok_or("updateComponents 需要非空的 components 数组")?;
            Ok(Parsed::UpdateComponents {
                surface_id,
                components: components.clone(),
            })
        }
        "updateDataModel" => {
            let surface_id = non_empty_str(body, "surfaceId")?;
            let value = body
                .get("value")
                .ok_or("updateDataModel 在 1.0 里必须带 value（删除这个键就把 value 设为 null）")?;
            let path = body
                .get("path")
                .and_then(Value::as_str)
                .unwrap_or("/");
            if !path.is_empty() && !path.starts_with('/') {
                return Err(format!(
                    "updateDataModel.path 必须是以 / 开头的 JSON Pointer（收到 {path:?}），例如 \"/form/name\""
                ));
            }
            Ok(Parsed::UpdateData {
                surface_id,
                path: path.to_string(),
                value: value.clone(),
            })
        }
        "deleteSurface" => {
            let surface_id = non_empty_str(body, "surfaceId")?;
            Ok(Parsed::Delete { surface_id })
        }
        _ => unreachable!("key 已按 MESSAGE_KEYS 筛过"),
    }
}

/// 动态值里的数据绑定 / 函数调用必须用 1.0 的 `@path` / `@call`。
///
/// `strict` 用在组件的动态属性上（Text 的 text、TextField 的 value 这类）：
/// 那里出现 0.9 的旧写法就指出来，模型下一轮就能改对。判断旧写法只认恰好
/// 那个形状的对象——只有 `path` 一个键且值以 / 开头，或 `call` 是字符串；
/// 多出一个键就是普通对象。`action.event.context` 的值不严格：那是模型要
/// 传的字面量，`{"path": "/etc/hosts"}` 是合法数据，当成旧写法拒掉会让
/// 模型把它改成 `@path`，值就变成一条指向不存在路径的绑定、悄悄丢了。
fn check_binding(v: &Value, at: &str, strict: bool) -> Result<(), String> {
    let Some(o) = v.as_object() else {
        return Ok(());
    };
    if let Some(p) = o.get("@path") {
        return match p.as_str() {
            Some(s) if !s.is_empty() => Ok(()),
            _ => Err(format!("{at}：\"@path\" 必须是非空字符串")),
        };
    }
    if let Some(c) = o.get("@call") {
        if c.as_str().map_or(true, str::is_empty) {
            return Err(format!("{at}：\"@call\" 必须是函数名"));
        }
        if let Some(args) = o.get("args") {
            if !args.is_object() {
                return Err(format!("{at}：函数的 args 必须是对象"));
            }
        }
        return Ok(());
    }
    if !strict {
        return Ok(());
    }
    // 只有恰好是旧写法的形状才算：多出一个键就是普通对象，不是绑定。
    let legacy_path = o.len() == 1
        && o
            .get("path")
            .and_then(Value::as_str)
            .is_some_and(|s| s.starts_with('/'));
    if legacy_path {
        return Err(format!(
            "{at}：1.0 的数据绑定写成 {{\"@path\": \"/…\"}}（键前面有 @）"
        ));
    }
    let legacy_call = o.get("call").is_some_and(Value::is_string);
    if legacy_call {
        return Err(format!(
            "{at}：1.0 的函数调用写成 {{\"@call\": \"函数名\", \"args\": {{…}}}}（键前面有 @）"
        ));
    }
    Ok(())
}

/// 必填的动态属性：可以是字面量，也可以是绑定或函数调用。
fn require_dynamic(obj: &Obj, key: &str) -> Result<(), String> {
    let Some(v) = obj.get(key) else {
        return Err(format!("缺少 {key}"));
    };
    if v.is_null() {
        return Err(format!("{key} 不能是 null"));
    }
    check_binding(v, key, true)
}

/// `children`：子组件 id 数组，或按数据循环的模板。
fn check_children(v: Option<&Value>) -> Result<(), String> {
    match v {
        Some(Value::Array(a)) => {
            for c in a {
                if c.as_str().map_or(true, |s| s.is_empty()) {
                    return Err("children 数组里的每一项都必须是子组件的 id（字符串）".into());
                }
            }
            Ok(())
        }
        Some(Value::Object(o)) => {
            if o.get("path").and_then(Value::as_str).map_or(true, str::is_empty) {
                return Err("children 模板的 path 必须是非空字符串".into());
            }
            if o.get("componentId").and_then(Value::as_str).map_or(true, str::is_empty) {
                return Err("children 模板的 componentId 必须是模板组件的 id".into());
            }
            Ok(())
        }
        _ => Err(
            "children 必须是子组件 id 数组，或 {\"path\": \"/数据里的数组\", \"componentId\": \"模板组件 id\"}"
                .into(),
        ),
    }
}

/// `Button.action`：`event`（发给模型）或 `functionCall`（渲染端函数），二选一。
fn check_action(v: Option<&Value>) -> Result<(), String> {
    let Some(a) = v.and_then(Value::as_object) else {
        return Err("Button 需要 action".into());
    };
    // 0.8 的写法：action: {name, context}
    if a.contains_key("name") || a.contains_key("context") {
        return Err(
            "1.0 的写法是 action: {\"event\": {\"name\": …, \"context\": {…}}}（或 {\"functionCall\": …}）".into(),
        );
    }
    match (a.get("event"), a.get("functionCall")) {
        (Some(e), None) => {
            let e = e
                .as_object()
                .ok_or("action.event 必须是对象")?;
            non_empty_str(e, "name").map_err(|_| "action.event 需要 name（事件名）".to_string())?;
            if let Some(c) = e.get("context") {
                let c = c
                    .as_object()
                    .ok_or("action.event.context 必须是对象")?;
                for (k, val) in c {
                    check_binding(val, &format!("action.event.context.{k}"), false)?;
                }
            }
            if let Some(u) = e.get("userMessage") {
                check_binding(u, "action.event.userMessage", false)?;
            }
            Ok(())
        }
        (None, Some(f)) => {
            let f = f
                .as_object()
                .ok_or("action.functionCall 必须是对象")?;
            if f.contains_key("call") {
                return Err("action.functionCall 里写 \"@call\"（键前面有 @）".into());
            }
            if f.get("@call").and_then(Value::as_str).map_or(true, str::is_empty) {
                return Err("action.functionCall 需要 \"@call\"（函数名）".into());
            }
            Ok(())
        }
        (None, None) => Err("action 里需要有 event（发给模型）或 functionCall（渲染端函数）".into()),
        (Some(_), Some(_)) => Err("action 里 event 和 functionCall 只能有一个".into()),
    }
}

/// 校验一个组件定义。`ids` 收集本批出现过的 id，用来查重。
fn validate_component(def: &Value, ids: &mut HashSet<String>) -> Result<(), String> {
    let obj = def
        .as_object()
        .ok_or_else(|| format!("组件必须是 JSON 对象（收到 {def}）"))?;
    let id = non_empty_str(obj, "id")?;
    if !ids.insert(id.clone()) {
        return Err(format!("组件 id 重复：{id}"));
    }
    let kind = non_empty_str(obj, "component")?;
    if !COMPONENTS.contains(&kind.as_str()) {
        return Err(format!(
            "组件 {id}：不支持 \"{kind}\"（可用：{}）",
            COMPONENTS.join(" / ")
        ));
    }
    let at = |what: String| format!("组件 {id}（{kind}）：{what}");
    let child = |key: &str| {
        non_empty_str(obj, key)
            .map(|_| ())
            .map_err(|_| at(format!("缺少 {key}（子组件的 id）")))
    };

    match kind.as_str() {
        "Row" | "Column" | "List" => {
            check_children(obj.get("children")).map_err(at)?;
        }
        "Card" => child("child")?,
        "Modal" => {
            child("trigger")?;
            child("content")?;
        }
        "Tabs" => {
            let tabs = obj
                .get("tabs")
                .and_then(Value::as_array)
                .filter(|t| !t.is_empty())
                .ok_or_else(|| at("tabs 必须是非空数组 [{title, child}]".into()))?;
            for (i, t) in tabs.iter().enumerate() {
                let t = t
                    .as_object()
                    .ok_or_else(|| at(format!("tabs[{i}] 必须是对象")))?;
                if t.get("title").map_or(true, Value::is_null) {
                    return Err(at(format!("tabs[{i}] 缺少 title")));
                }
                non_empty_str(t, "child").map_err(|_| at(format!("tabs[{i}] 缺少 child（子组件的 id）")))?;
            }
        }
        "Text" => require_dynamic(obj, "text").map_err(at)?,
        "Image" | "Video" | "AudioPlayer" => require_dynamic(obj, "url").map_err(at)?,
        "Icon" => require_dynamic(obj, "name").map_err(at)?,
        "Divider" => {}
        "Button" => {
            child("child")?;
            check_action(obj.get("action")).map_err(at)?;
        }
        "TextField" | "CheckBox" => {
            require_dynamic(obj, "label").map_err(at)?;
            require_dynamic(obj, "value").map_err(at)?;
        }
        "Slider" => {
            require_dynamic(obj, "value").map_err(at)?;
            if obj.get("max").and_then(Value::as_number).is_none() {
                return Err(at("需要数字类型的 max".into()));
            }
        }
        "DateTimeInput" => require_dynamic(obj, "value").map_err(at)?,
        "ChoicePicker" => {
            require_dynamic(obj, "value").map_err(at)?;
            let options = obj
                .get("options")
                .and_then(Value::as_array)
                .filter(|o| !o.is_empty())
                .ok_or_else(|| at("options 必须是非空数组 [{label, value}]".into()))?;
            for (i, o) in options.iter().enumerate() {
                let o = o
                    .as_object()
                    .ok_or_else(|| at(format!("options[{i}] 必须是对象")))?;
                if o.get("label").map_or(true, Value::is_null) {
                    return Err(at(format!("options[{i}] 缺少 label")));
                }
                non_empty_str(o, "value").map_err(|_| at(format!("options[{i}] 缺少 value")))?;
            }
        }
        _ => unreachable!("kind 已按 COMPONENTS 筛过"),
    }
    Ok(())
}

/// 一批组件里引用到的子组件 id（去重、有序）。
fn collect_refs(components: &[Value]) -> Vec<String> {
    let mut out = Vec::new();
    for c in components {
        out.extend(refs_of(c));
    }
    out.sort();
    out.dedup();
    out
}

/// 一个组件引用到的子组件 id：单子组件（child / trigger / content）、
/// 静态 children、Tabs 的各个标签页，以及按数据循环的模板 componentId。
///
/// 模板也算一条边：模板若是容器自己的祖先，渲染就会一层层无限展开。
fn refs_of(def: &Value) -> Vec<String> {
    let Some(obj) = def.as_object() else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for key in ["child", "trigger", "content"] {
        if let Some(s) = obj.get(key).and_then(Value::as_str) {
            out.push(s.to_string());
        }
    }
    match obj.get("children") {
        Some(Value::Array(a)) => out.extend(a.iter().filter_map(Value::as_str).map(str::to_string)),
        Some(Value::Object(o)) => {
            if let Some(s) = o.get("componentId").and_then(Value::as_str) {
                out.push(s.to_string());
            }
        }
        _ => {}
    }
    if let Some(tabs) = obj.get("tabs").and_then(Value::as_array) {
        out.extend(tabs.iter().filter_map(|t| t.get("child")).filter_map(Value::as_str).map(str::to_string));
    }
    out
}

/// 一个 surface 累计最多多少个组件：登记表和查环的开销都有上界。
const MAX_SURFACE_COMPONENTS: usize = 1000;

/// 把一批新组件并到 surface 现有的组件上：在副本上合并、查环，全部通过
/// 才把结果交给调用方落进登记表——被拒绝的消息不留半截，不然 surfaceId
/// 会被一条没有 root 的空记录占住。返回合并后的完整组件表。
fn merge_components(
    existing: Option<&HashMap<String, Value>>,
    components: &[Value],
    sid: &str,
) -> Result<HashMap<String, Value>, String> {
    let mut merged = existing.cloned().unwrap_or_default();
    for c in components {
        if let Some(id) = c.get("id").and_then(Value::as_str) {
            merged.insert(id.to_string(), c.clone());
        }
    }
    if merged.len() > MAX_SURFACE_COMPONENTS {
        return Err(format!("surface「{sid}」的组件太多：累计最多 {MAX_SURFACE_COMPONENTS} 个"));
    }
    if let Some(cycle) = find_cycle(&merged) {
        return Err(format!(
            "surface「{sid}」的组件引用成环：{}。组件只能引用别的组件，不能直接或间接引用自己；\
             按数据循环的列表，模板也不能是容器自己或它的祖先",
            cycle.join(" → ")
        ));
    }
    Ok(merged)
}

/// 在「id → 定义」的组件图里找一个环，返回环上的路径（首尾相同、从 id
/// 最小的那个开始，报错文字才是确定的）。只算已经定义过的 id：引用了但
/// 没定义的另行提醒，不算环。
fn find_cycle(components: &HashMap<String, Value>) -> Option<Vec<String>> {
    #[derive(Clone, Copy, PartialEq)]
    enum Mark {
        Unseen,
        Open,
        Done,
    }
    let mut mark: HashMap<&str, Mark> = components
        .keys()
        .map(|k| (k.as_str(), Mark::Unseen))
        .collect();
    // 当前这条路径上每个节点的前驱。
    let mut parent: HashMap<&str, &str> = HashMap::new();
    for start in components.keys() {
        if mark[start.as_str()] != Mark::Unseen {
            continue;
        }
        // 显式栈的深度优先：(节点, 下一条边的下标)，图很深也不占调用栈。
        let mut stack: Vec<(&str, usize)> = vec![(start.as_str(), 0)];
        mark.insert(start.as_str(), Mark::Open);
        while let Some((node, next)) = stack.last().copied() {
            let edges = refs_of(&components[node]);
            if next >= edges.len() {
                mark.insert(node, Mark::Done);
                stack.pop();
                continue;
            }
            let target = edges[next].as_str();
            stack.last_mut().unwrap().1 += 1;
            // 键用登记表里的那一份，它的生命周期和图一致。
            let Some((key, _)) = components.get_key_value(target) else {
                continue;
            };
            let to: &str = key.as_str();
            match mark[to] {
                Mark::Done => {}
                Mark::Open => {
                    let mut path: Vec<&str> = vec![to];
                    let mut cur = node;
                    while cur != to {
                        path.push(cur);
                        cur = parent[cur];
                    }
                    // 首尾相同：to → … → node → to。
                    path.push(to);
                    return Some(canonical_cycle(path));
                }
                Mark::Unseen => {
                    parent.insert(to, node);
                    mark.insert(to, Mark::Open);
                    stack.push((to, 0));
                }
            }
        }
    }
    None
}

/// 把环写成确定的形式：去掉末尾重复的起点，从 id 最小的那个开始，再补回首尾相同。
fn canonical_cycle(mut nodes: Vec<&str>) -> Vec<String> {
    if nodes.len() > 1 {
        nodes.pop();
    }
    let mut min_i = 0;
    for i in 1..nodes.len() {
        if nodes[i] < nodes[min_i] {
            min_i = i;
        }
    }
    nodes.rotate_left(min_i);
    let mut out: Vec<String> = nodes.iter().map(|n| n.to_string()).collect();
    if let Some(first) = out.first().cloned() {
        out.push(first);
    }
    out
}


// ---------------------------------------------------------------------------
// surface 登记：记下每个界面属于哪个会话、哪个 Bot
// ---------------------------------------------------------------------------

#[derive(Clone)]
struct SurfaceMeta {
    session_id: String,
    bot_id: String,
    bot_name: String,
    /// 这个 surface 上已经定义过的组件（跨多条消息累积）：id → 定义。
    /// 用来查悬空引用和引用成环。
    components: HashMap<String, Value>,
    has_root: bool,
}

/// 查到的归属。
pub(crate) struct SurfaceInfo {
    pub session_id: String,
    pub bot_id: String,
    pub bot_name: String,
}

type Registry = HashMap<(String, String), SurfaceMeta>;

static SURFACES: OnceLock<Mutex<Registry>> = OnceLock::new();

fn surfaces() -> &'static Mutex<Registry> {
    SURFACES.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 按（会话, surfaceId）找界面的归属。
pub(crate) fn lookup(session_id: &str, surface_id: &str) -> Option<SurfaceInfo> {
    surfaces()
        .lock()
        .unwrap()
        .get(&(session_id.to_string(), surface_id.to_string()))
        .map(|m| SurfaceInfo {
            session_id: m.session_id.clone(),
            bot_id: m.bot_id.clone(),
            bot_name: m.bot_name.clone(),
        })
}

/// 开新对话：这个会话的界面都不再有效。
pub(crate) fn forget_session(session_id: &str) {
    surfaces()
        .lock()
        .unwrap()
        .retain(|(s, _), _| s != session_id);
}

/// 这批消息属于谁：哪个会话、哪个 Bot 生成的。动作回传时按它找回 Bot。
#[derive(Clone, Copy)]
pub(crate) struct Target<'a> {
    pub session_id: &'a str,
    pub bot_id: &'a str,
    pub bot_name: &'a str,
}

struct Outcome {
    summary: String,
    missing: Vec<String>,
    has_root: bool,
}

/// 把一条解析过的消息落到登记表里。
fn apply_parsed(p: &Parsed, t: &Target, map: &mut Registry) -> Result<Outcome, String> {
    let sid = p.surface_id().to_string();
    let key = (t.session_id.to_string(), sid.clone());
    let missing = |meta: &SurfaceMeta, components: &[Value]| -> Vec<String> {
        collect_refs(components)
            .into_iter()
            .filter(|r| !meta.components.contains_key(r))
            .collect()
    };

    match p {
        Parsed::Create { components, .. } => {
            if components.len() > MAX_COMPONENTS {
                return Err(format!("组件太多：一次最多 {MAX_COMPONENTS} 个"));
            }
            let mut ids = HashSet::new();
            for c in components {
                validate_component(c, &mut ids)?;
            }
            // 先在现有的组件表上合并、查环，全部通过才落进登记表。
            let merged =
                merge_components(map.get(&key).map(|m| &m.components), components, &sid)?;
            let meta = map.entry(key).or_insert_with(|| SurfaceMeta {
                session_id: t.session_id.to_string(),
                bot_id: t.bot_id.to_string(),
                bot_name: t.bot_name.to_string(),
                components: HashMap::new(),
                has_root: false,
            });
            // 同一个 surfaceId 再次 createSurface：合并，不报错。
            // 流式阶段可能已经推过一遍，重发时界面不该闪一下再重建。
            meta.has_root |= merged.contains_key("root");
            meta.components = merged;
            let missing = missing(meta, components);
            Ok(Outcome {
                summary: format!("createSurface {sid}"),
                missing,
                has_root: meta.has_root,
            })
        }
        Parsed::UpdateComponents { components, .. } => {
            if components.len() > MAX_COMPONENTS {
                return Err(format!("组件太多：一次最多 {MAX_COMPONENTS} 个"));
            }
            let mut ids = HashSet::new();
            for c in components {
                validate_component(c, &mut ids)?;
            }
            let meta = map.get_mut(&key).ok_or_else(|| {
                format!(
                    "surface「{sid}」还不存在：先用 createSurface 建出来，或者检查 surfaceId 是否写对"
                )
            })?;
            let merged = merge_components(Some(&meta.components), components, &sid)?;
            meta.has_root |= merged.contains_key("root");
            meta.components = merged;
            let missing = missing(meta, components);
            Ok(Outcome {
                summary: format!("updateComponents {sid}"),
                missing,
                has_root: meta.has_root,
            })
        }
        Parsed::UpdateData { path, .. } => {
            if !map.contains_key(&key) {
                return Err(format!(
                    "surface「{sid}」还不存在，没法更新它的数据：先用 createSurface 建出来"
                ));
            }
            Ok(Outcome {
                summary: format!("updateDataModel {sid} {path}"),
                missing: Vec::new(),
                has_root: true,
            })
        }
        Parsed::Delete { .. } => {
            // 不存在也当作成功：删除是幂等的。
            map.remove(&key);
            Ok(Outcome {
                summary: format!("deleteSurface {sid}"),
                missing: Vec::new(),
                has_root: true,
            })
        }
    }
}

/// 处理一条消息：校验 → 登记 → 推给 UI。
///
/// 推给 UI 的是补全后的 1.0 信封（带 `version` 和 `catalogId`），渲染端
/// 不用再关心模型省略了什么。返回一句给模型看的摘要。
fn handle(msg: &Value, t: &Target) -> Result<String, String> {
    let parsed = parse_message(msg)?;
    let outcome = {
        let mut map = surfaces().lock().unwrap();
        apply_parsed(&parsed, t, &mut map)?
    };

    let mut envelope = msg.clone();
    if let Some(o) = envelope.as_object_mut() {
        o.insert("version".into(), json!(PROTOCOL_VERSION));
        if let Some(Value::Object(c)) = o.get_mut("createSurface") {
            c.entry("catalogId").or_insert_with(|| json!(CATALOG_ID));
        }
    }
    crate::bridge::push(crate::bridge::UiDelta::a2ui(
        t.session_id,
        parsed.surface_id(),
        &envelope.to_string(),
        t.bot_id,
    ));

    let mut text = outcome.summary;
    if !outcome.has_root {
        text.push_str("（注意：还没有 id 为 \"root\" 的组件，界面上不会显示任何内容）");
    }
    if !outcome.missing.is_empty() {
        text.push_str(&format!(
            "（注意：这些 id 被引用了但还没有定义：{}）",
            outcome.missing.join("、")
        ));
    }
    Ok(text)
}

/// 一批消息的处理结果。
#[derive(Debug, Default)]
pub(crate) struct Report {
    /// 已生效的，每条一句摘要。
    pub applied: Vec<String>,
    /// 没生效的，每条带序号和原因。
    pub errors: Vec<String>,
}

/// 按顺序处理一批消息。`done` 是流式阶段已经提前生效的序号，跳过它们。
pub(crate) fn run_batch(messages: &[Value], t: &Target, done: Option<HashSet<usize>>) -> Report {
    let mut done = done;
    let mut report = Report::default();
    for (i, m) in messages.iter().enumerate() {
        if done.as_ref().is_some_and(|d| d.contains(&i)) {
            report.applied.push(format!("第 {} 条（生成时已生效）", i + 1));
            continue;
        }
        match handle(m, t) {
            Ok(text) => {
                report.applied.push(text);
                if let Some(d) = done.as_mut() {
                    d.insert(i);
                }
            }
            Err(e) => report.errors.push(format!("第 {} 条消息没有生效：{e}", i + 1)),
        }
    }
    report
}

fn report_text(r: &Report) -> String {
    let mut out: Vec<String> = Vec::new();
    if !r.applied.is_empty() {
        out.push(format!("已生效 {} 条：{}", r.applied.len(), r.applied.join("；")));
    }
    if !r.errors.is_empty() {
        out.push(format!(
            "{}。修正后只重发出错的消息，已经生效的不要重发。",
            r.errors.join("；")
        ));
    }
    out.join("\n")
}

/// 从参数里取出消息数组。接受三种写法：数组本身、`{messages: [...]}`（工具参数）、单个消息对象。
fn extract_messages(v: &Value) -> Result<Vec<Value>, String> {
    let list: Vec<Value> = match v {
        Value::Array(a) => a.clone(),
        Value::Object(o) if o.contains_key("messages") => match o.get("messages") {
            Some(Value::Array(a)) => a.clone(),
            Some(one @ Value::Object(_)) => vec![one.clone()],
            Some(other) => return Err(format!("messages 必须是消息数组（收到 {other}）")),
            None => unreachable!("contains_key 已确认存在"),
        },
        Value::Object(_) => vec![v.clone()],
        other => return Err(format!("messages 必须是消息数组（收到 {other}）")),
    };
    if list.is_empty() {
        return Err("messages 是空的：至少要有一条消息".into());
    }
    if list.len() > MAX_MESSAGES {
        return Err(format!(
            "一次最多 {MAX_MESSAGES} 条消息（收到 {}），多的下次再发",
            list.len()
        ));
    }
    Ok(list)
}

// ---------------------------------------------------------------------------
// 流式渐进渲染
// ---------------------------------------------------------------------------

/// 每个工具调用里，已经提前生效的消息序号。
static DISPATCHED: OnceLock<Mutex<HashMap<String, HashSet<usize>>>> = OnceLock::new();

fn dispatched() -> &'static Mutex<HashMap<String, HashSet<usize>>> {
    DISPATCHED.get_or_init(|| Mutex::new(HashMap::new()))
}

fn mark_dispatched(call_id: &str, i: usize) -> bool {
    dispatched()
        .lock()
        .unwrap()
        .entry(call_id.to_string())
        .or_default()
        .insert(i)
}

fn unmark_dispatched(call_id: &str, i: usize) {
    if let Some(set) = dispatched().lock().unwrap().get_mut(call_id) {
        set.remove(&i);
    }
}

/// 工具执行时取走「已经提前生效」的序号，并清掉记录。
fn take_dispatched(call_id: &str) -> Option<HashSet<usize>> {
    dispatched().lock().unwrap().remove(call_id)
}

fn skip_ws(b: &[u8], mut i: usize) -> usize {
    while matches!(b.get(i), Some(b' ' | b'\n' | b'\r' | b'\t')) {
        i += 1;
    }
    i
}

/// 读一个 JSON 字符串（`b[i]` 是开头的引号），返回（内容，结束位置之后）。没读完返回 `None`。
fn read_string(b: &[u8], i: usize) -> Option<(String, usize)> {
    let mut j = i + 1;
    loop {
        match b.get(j) {
            None => return None,
            Some(b'\\') => j += 2,
            Some(b'"') => {
                return Some((String::from_utf8_lossy(&b[i + 1..j]).into_owned(), j + 1))
            }
            _ => j += 1,
        }
    }
}

/// 从 `i` 开始的那个 JSON 值，结束后一个字节的位置。值还没结束返回 `None`。
fn value_end(b: &[u8], i: usize) -> Option<usize> {
    match b.get(i)? {
        b'"' => read_string(b, i).map(|(_, end)| end),
        b'{' | b'[' => {
            let mut depth = 0usize;
            let mut j = i;
            loop {
                match b.get(j)? {
                    b'"' => {
                        j = read_string(b, j)?.1;
                        continue;
                    }
                    b'{' | b'[' => depth += 1,
                    b'}' | b']' => {
                        depth -= 1;
                        if depth == 0 {
                            return Some(j + 1);
                        }
                    }
                    _ => {}
                }
                j += 1;
            }
        }
        _ => {
            // 数字 / 字面量：遇到分隔符才算写完。第一个字符就是分隔符的话
            // 这里根本不是值（比如残缺输入里的一个孤立括号）：返回 None。
            // 否则外层会拿到「原地」的结束位置，循环永远不前进。
            let mut j = i;
            while let Some(c) = b.get(j) {
                if matches!(c, b',' | b']' | b'}' | b' ' | b'\n' | b'\r' | b'\t') {
                    return (j > i).then_some(j);
                }
                j += 1;
            }
            None
        }
    }
}

/// 从一段还没写完的工具参数文本里，取出 `messages` 数组中已经完整的元素。
///
/// 模型的工具参数是流式到达的。界面消息往往有好几 KB，等整段写完再显示，
/// 用户要对着转圈看好几秒；这里按括号深度切出已经闭合的元素，每完整一条
/// 就能推出去一条。只认顶层对象里键名正好是 `messages` 的数组，
/// 其余结构（比如把单个对象当参数）不提前处理，留给工具执行时按常规处理。
///
/// 返回（数组下标, 解析出的值）。只认 ASCII 的结构字符，字符串里的括号和
/// 转义都跳过，所以多字节字符不会被切坏。
pub(crate) fn complete_elements(buf: &str) -> Vec<(usize, Value)> {
    let b = buf.as_bytes();
    let mut out = Vec::new();
    let mut i = skip_ws(b, 0);
    if b.get(i) != Some(&b'{') {
        return out;
    }
    i += 1;
    loop {
        i = skip_ws(b, i);
        match b.get(i) {
            None | Some(b'}') => return out,
            // 逗号之后回到循环开头：键名前面可能有空白（", "b""）。
            Some(b',') => {
                i += 1;
                continue;
            }
            Some(b'"') => {}
            _ => return out,
        }
        let (key, next) = match read_string(b, i) {
            Some(x) => x,
            None => return out,
        };
        i = skip_ws(b, next);
        if b.get(i) != Some(&b':') {
            return out;
        }
        i = skip_ws(b, i + 1);

        if key != "messages" {
            // 别的属性：整段跳过。
            match b.get(i) {
                Some(b'"') => match read_string(b, i) {
                    Some((_, end)) => i = end,
                    None => return out,
                },
                _ => match value_end(b, i) {
                    Some(end) if end > i => i = end,
                    _ => return out,
                },
            }
            continue;
        }

        if b.get(i) != Some(&b'[') {
            return out;
        }
        i += 1;
        let mut idx = 0usize;
        loop {
            i = skip_ws(b, i);
            match b.get(i) {
                None | Some(b']') => return out,
                Some(b',') => i += 1,
                _ => {
                    // 硬性保证每轮都前进：结束位置不在前面的，一律当作没写完。
                    let Some(end) = value_end(b, i).filter(|end| *end > i) else {
                        return out;
                    };
                    if let Ok(v) = serde_json::from_slice::<Value>(&b[i..end]) {
                        out.push((idx, v));
                    }
                    idx += 1;
                    i = end;
                }
            }
        }
    }
}

/// `partial` 里第 `content_index` 块如果是工具调用，返回 (id, name)。
pub(crate) fn tool_call_at(partial: &AssistantMessage, content_index: usize) -> Option<(&str, &str)> {
    match partial.content.get(content_index)? {
        Content::ToolCall(c) => Some((c.id.as_str(), c.name.as_str())),
        _ => None,
    }
}

/// 工具参数又来了一段：把其中新完整的 `a2ui` 消息提前推给界面。
///
/// `bufs` 按 assistant 消息 + 内容块缓存参数文本。有问题的消息不提前生效
/// （撤回序号），留给工具执行时把错误报给模型。
#[allow(clippy::too_many_arguments)]
pub(crate) fn stream_delta(
    bufs: &mut HashMap<(String, usize), String>,
    message_id: &str,
    content_index: usize,
    delta: &str,
    call_id: &str,
    call_name: &str,
    t: &Target,
) {
    if call_name != TOOL_NAME || call_id.is_empty() || message_id.is_empty() {
        return;
    }
    let buf = bufs
        .entry((message_id.to_string(), content_index))
        .or_default();
    buf.push_str(delta);
    for (i, value) in complete_elements(buf) {
        if !mark_dispatched(call_id, i) {
            continue;
        }
        if handle(&value, t).is_err() {
            unmark_dispatched(call_id, i);
        }
    }
}

// ---------------------------------------------------------------------------
// 给模型的东西：工具、提示词、能力声明
// ---------------------------------------------------------------------------

/// 系统提示词里讲 A2UI 的部分（例子单独放在 `PROMPT_EXAMPLE`，便于校验它本身合法）。
const PROMPT_GUIDE: &str = r#"## 交互界面（a2ui 工具）

需要用户填写、选择、确认，或者内容适合用卡片 / 列表 / 表单呈现时，不要只输出文字：调用 `a2ui` 工具，界面会原生渲染在对话里，用户的操作再作为一条 action 消息回到你这里。纯问答、解释、代码片段照旧用文字回答。界面要克制：三五个控件够用就不要铺满。

### 消息
`messages` 是按顺序处理的数组，每条只有一个键（version 可省略）：
- 新建：`createSurface`：`surfaceId`（整个会话内唯一，取有意义的英文名）+ `components` + `dataModel`
- 改结构：`updateComponents`：`surfaceId` + `components`（同 id 的组件整体替换）
- 只改数据：`updateDataModel`：`surfaceId` + `path`（如 "/form/name"）+ `value`
- 删除：`deleteSurface`：`surfaceId`

### 组件
`components` 是扁平列表，组件之间用 id 引用（不是嵌套），必须有 id 为 "root" 的组件：
- `Column` / `Row` / `List`：`children` 是子组件 id 数组，或 {"path": "/数组路径", "componentId": "模板id"} 按数据逐项渲染（模板里用不带开头 / 的相对路径）
- `Text`：`text`（支持简单 Markdown）；`Image`：`url`；`Icon`：`name`；`Divider`
- `Card`：`child`；`Tabs`：tabs: [{title, child}]；`Modal`：trigger, content
- `Button`：`child`（指向一个 Text）、`variant`（primary | default | borderless）、`action`
- `TextField`：label, value, placeholder, variant（shortText | longText | number | obscured）
- `CheckBox`：label, value；`Slider`：label, value, min, max；`DateTimeInput`：label, value（ISO 8601）, enableDate, enableTime
- `ChoicePicker`：label, options: [{label, value}], value（字符串数组）, variant（mutuallyExclusive | multipleSelection）

### 数据与动作
- 动态属性写 {"@path": "/dataModel/里的/路径"}。输入类组件（TextField / CheckBox / Slider / ChoicePicker / DateTimeInput）的 value 是双向绑定：用户输入会写回数据模型。
- 按钮点击："action": {"event": {"name": "事件名", "context": {"键": 值或 {"@path": "..."}}, "userMessage": ...}}。提交表单时把各输入项绑定的路径放进 context。
- 字符串拼接只能用函数：{"@call": "formatString", "args": {"value": "合计 ${/total} 元"}}
- 校验：输入组件和 Button 上写 "@checks": [{"condition": {"@call": "required", "args": {"value": {"@path": "/form/x"}}}, "message": "提示"}]，可用 required / regex / length / numeric / email。Button 的校验不过时它是禁用的。

### 用户操作之后
你会收到一条这样的消息：
{"version":"1.0","action":{"name":"事件名","surfaceId":"…","sourceComponentId":"…","context":{…},"userMessage":"…"}}
按 name 和 context 理解意图，然后对同一个 surfaceId 发 updateComponents / updateDataModel 让界面原地更新（例如把表单换成结果卡片），并用一两句话说明。

### 例子
```json
"#;

/// 提示词里的例子：一张提交反馈的表单。
const PROMPT_EXAMPLE: &str = r#"[{"createSurface":{"surfaceId":"feedback","components":[
  {"id":"root","component":"Column","children":["title","comment","send","sendLabel"]},
  {"id":"title","component":"Text","text":"还有什么想补充的？"},
  {"id":"comment","component":"TextField","label":"补充说明","value":{"@path":"/comment"},"placeholder":"可留空","variant":"longText"},
  {"id":"send","component":"Button","child":"sendLabel","variant":"primary","action":{"event":{"name":"submit_feedback","context":{"comment":{"@path":"/comment"}},"userMessage":{"@call":"formatString","args":{"value":"我补充了：${/comment}"}}}}},
  {"id":"sendLabel","component":"Text","text":"提交"}]},
  "dataModel":{"comment":""}}]
"#;

/// 拼出完整的提示词片段。
pub fn prompt_snippet() -> String {
    format!("{PROMPT_GUIDE}{PROMPT_EXAMPLE}```\n")
}

/// 渲染端能力声明（协议里的 a2uiRendererCapabilities）。
pub fn capabilities_json() -> String {
    json!({
        "protocolVersion": PROTOCOL_VERSION,
        "supportedCatalogIds": [CATALOG_ID],
        "components": COMPONENTS,
        "functions": RENDERER_FUNCTIONS,
    })
    .to_string()
}

/// 不经过模型，直接发一批 A2UI 消息：程序化界面、测试都走这里。
/// 归属算在当前选中的 Bot 上。返回处理报告。
pub fn emit(session_id: String, messages_json: String) -> Result<String, String> {
    let v: Value = serde_json::from_str(&messages_json)
        .map_err(|e| format!("messages 不是合法 JSON：{e}"))?;
    let messages = extract_messages(&v)?;
    let bot_id = crate::runtime::current_bot();
    let bot_name = crate::bots::find(&bot_id)
        .map(|b| b.name)
        .unwrap_or_default();
    let report = run_batch(
        &messages,
        &Target {
            session_id: &session_id,
            bot_id: &bot_id,
            bot_name: &bot_name,
        },
        None,
    );
    Ok(report_text(&report))
}

/// 给模型用的 `a2ui` 工具：生成或更新对话里的界面。
pub struct UiTool {
    schema: Tool,
    /// 这个工具归属的会话（群 id 或 bot id）。
    session_id: String,
    /// 生成界面的 Bot。
    bot_id: String,
    /// Bot 的显示名。
    bot_name: String,
}

impl UiTool {
    pub fn new(session_id: String, bot_id: String, bot_name: String) -> Self {
        let schema = Tool {
            name: TOOL_NAME.into(),
            description: "在对话里生成或更新原生交互界面（A2UI 1.0）。\
参数 messages 是按顺序处理的消息数组，每条形如 {\"createSurface\": {…}} / \
{\"updateComponents\": {…}} / {\"updateDataModel\": {…}} / {\"deleteSurface\": {…}}。\
需要用户填写、选择、确认，或适合用卡片 / 表单呈现内容时用它；\
用户在界面上的操作会作为 action 消息回到对话。"
                .into(),
            parameters: Schema(json!({
                "type": "object",
                "properties": {
                    "messages": {
                        "type": "array",
                        "description": "A2UI 1.0 消息数组，按顺序处理。version 可以省略。",
                        "items": {
                            "type": "object",
                            "description": "一条消息：createSurface | updateComponents | updateDataModel | deleteSurface 之一",
                            "additionalProperties": true
                        }
                    }
                },
                "required": ["messages"],
                "additionalProperties": false
            })),
            constrained_sampling: None,
        };
        Self {
            schema,
            session_id,
            bot_id,
            bot_name,
        }
    }
}

#[async_trait]
impl AgentTool for UiTool {
    fn schema(&self) -> &Tool {
        &self.schema
    }

    fn label(&self) -> &str {
        "界面"
    }

    async fn execute(
        &self,
        tool_call_id: &str,
        params: serde_json::Value,
        _signal: CancellationToken,
        _on_update: Arc<dyn Fn(AgentToolResult) + Send + Sync>,
    ) -> Result<AgentToolResult, AgentError> {
        let messages = extract_messages(&params).map_err(AgentError::Tool)?;
        // 参数流式生成时已经提前生效的消息不再重发。
        let done = take_dispatched(tool_call_id);
        let report = run_batch(
            &messages,
            &Target {
                session_id: &self.session_id,
                bot_id: &self.bot_id,
                bot_name: &self.bot_name,
            },
            done,
        );
        let text = report_text(&report);
        if report.applied.is_empty() {
            return Err(AgentError::Tool(text));
        }
        Ok(AgentToolResult {
            content: vec![TextContentOrImage::text(text)],
            details: json!({
                "applied": report.applied,
                "errors": report.errors,
            }),
            usage: None,
            added_tool_names: Vec::new(),
            terminate: false,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn target(session: &'static str) -> Target<'static> {
        Target {
            session_id: session,
            bot_id: "pi",
            bot_name: "Pi",
        }
    }

    fn form() -> Value {
        json!([{"createSurface": {"surfaceId": "form", "components": [
            {"id": "root", "component": "Column", "children": ["name", "send"]},
            {"id": "name", "component": "TextField", "label": "姓名", "value": {"@path": "/form/name"}},
            {"id": "send", "component": "Button", "child": "sendLabel", "variant": "primary",
             "action": {"event": {"name": "submit", "context": {"name": {"@path": "/form/name"}}}}},
            {"id": "sendLabel", "component": "Text", "text": "提交"}
        ], "dataModel": {"form": {"name": ""}}}}])
    }

    #[test]
    fn parses_all_four_message_kinds() {
        assert!(matches!(
            parse_message(&json!({"createSurface": {"surfaceId": "s"}})),
            Ok(Parsed::Create { .. })
        ));
        assert!(matches!(
            parse_message(&json!({"version": "1.0", "deleteSurface": {"surfaceId": "s"}})),
            Ok(Parsed::Delete { .. })
        ));
        assert!(matches!(
            parse_message(&json!({"updateComponents": {"surfaceId": "s", "components": [{"id": "root", "component": "Divider"}]}})),
            Ok(Parsed::UpdateComponents { .. })
        ));
        assert!(matches!(
            parse_message(&json!({"updateDataModel": {"surfaceId": "s", "path": "/a", "value": 1}})),
            Ok(Parsed::UpdateData { .. })
        ));
        // 1.0 里 value 必填；path 必须是 JSON Pointer。
        assert!(parse_message(&json!({"updateDataModel": {"surfaceId": "s", "path": "/a"}})).is_err());
        assert!(
            parse_message(&json!({"updateDataModel": {"surfaceId": "s", "path": "a", "value": 1}}))
                .unwrap_err()
                .contains("JSON Pointer")
        );
    }

    #[test]
    fn rejects_legacy_and_ambiguous_messages_with_a_hint() {
        let e = parse_message(&json!({"version": "v0.9", "createSurface": {"surfaceId": "s"}}))
            .unwrap_err();
        assert!(e.contains("1.0"), "{e}");

        let e = parse_message(&json!({"surfaceUpdate": {"surfaceId": "s"}})).unwrap_err();
        assert!(e.contains("createSurface"), "{e}");

        let two = json!({"createSurface": {"surfaceId": "s"}, "deleteSurface": {"surfaceId": "s"}});
        let e = parse_message(&two).unwrap_err();
        assert!(e.contains("只能有一个键"), "{e}");

        let e = parse_message(&json!({"callRendererFunction": {"functionCallId": "x"}})).unwrap_err();
        assert!(e.contains("action.event"), "{e}");

        let e = parse_message(&json!({"foo": 1})).unwrap_err();
        assert!(e.contains("foo"), "{e}");
    }

    #[test]
    fn validation_errors_name_the_component_and_the_fix() {
        let t = target("validate");
        // 组件的结构校验在落到登记表时做（apply_parsed），所以要走 run_batch。
        let with = |components: Value| -> Result<(), String> {
            let m = json!({"createSurface": {"surfaceId": "s", "components": components}});
            let r = run_batch(&[m], &t, None);
            if r.errors.is_empty() {
                Ok(())
            } else {
                Err(r.errors.join("|"))
            }
        };

        let e = with(json!([{"id": "a", "component": "Sparkline"}])).unwrap_err();
        assert!(e.contains("Sparkline") && e.contains("Column"), "{e}");

        let dup = json!([{"id": "a", "component": "Divider"}, {"id": "a", "component": "Divider"}]);
        let e = with(dup).unwrap_err();
        assert!(e.contains("重复"), "{e}");

        let e = with(json!([{"id": "a", "component": "Button", "child": "b"}]))
            .unwrap_err();
        assert!(e.contains("action"), "{e}");

        let old = json!([
            {"id": "a", "component": "Column", "children": ["b"]},
            {"id": "b", "component": "Text", "text": {"path": "/x"}}
        ]);
        let e = with(old).unwrap_err();
        assert!(e.contains("@path"), "{e}");

        let old_action = json!([
            {"id": "a", "component": "Button", "child": "b", "action": {"name": "go"}},
            {"id": "b", "component": "Text", "text": "x"}
        ]);
        let e = with(old_action).unwrap_err();
        assert!(e.contains("event"), "{e}");

        let e = with(json!([{"id": "a", "component": "Column", "children": {"path": "/xs"}}]))
            .unwrap_err();
        assert!(e.contains("componentId"), "{e}");
    }

    #[test]
    fn batch_lifecycle_and_ownership() {
        let t = target("lifecycle");

        // 还没建就改：报错并指路。
        let early = json!({"updateComponents": {"surfaceId": "form", "components": [{"id": "root", "component": "Divider"}]}});
        let r = run_batch(&[early], &t, None);
        assert_eq!(r.errors.len(), 1);
        assert!(r.errors[0].contains("createSurface"), "{}", r.errors[0]);

        // 引用了没定义的组件：生效，但提醒。
        let dangling = json!({"createSurface": {"surfaceId": "s2", "components": [
            {"id": "root", "component": "Column", "children": ["ghost"]}
        ]}});
        let r = run_batch(&[dangling], &t, None);
        assert_eq!(r.errors.len(), 0, "{:?}", r.errors);
        assert!(r.applied[0].contains("ghost"), "{}", r.applied[0]);

        // 没有 root：生效，但提醒界面上不会显示。
        let no_root = json!({"createSurface": {"surfaceId": "s3", "components": [
            {"id": "a", "component": "Divider"}
        ]}});
        let r = run_batch(&[no_root], &t, None);
        assert!(r.applied[0].contains("root"), "{}", r.applied[0]);

        let msgs = form().as_array().unwrap().clone();
        let r = run_batch(&msgs, &t, None);
        assert_eq!(r.errors.len(), 0, "{:?}", r.errors);
        assert_eq!(r.applied[0], "createSurface form", "{}", r.applied[0]);

        let info = lookup("lifecycle", "form").expect("登记了归属");
        assert_eq!(info.session_id, "lifecycle");
        assert_eq!(info.bot_id, "pi");
        assert_eq!(info.bot_name, "Pi");
        // surfaceId 按会话隔离：别的会话同名不串。
        assert!(lookup("other-session", "form").is_none());

        // 删除是幂等的。
        for _ in 0..2 {
            let r = run_batch(&[json!({"deleteSurface": {"surfaceId": "form"}})], &t, None);
            assert_eq!(r.errors.len(), 0);
        }
        assert!(lookup("lifecycle", "form").is_none());

        forget_session("lifecycle");
        assert!(lookup("lifecycle", "s2").is_none());
    }

    #[test]
    fn already_streamed_messages_are_not_processed_again() {
        let t = target("stream-once");
        let msgs = form().as_array().unwrap().clone();
        // 模拟流式阶段：第 1 条已经生效。
        handle(&msgs[0], &t).unwrap();
        let r = run_batch(&msgs, &t, Some(HashSet::from([0])));
        assert!(r.applied[0].contains("生成时已生效"), "{}", r.applied[0]);
        forget_session("stream-once");
    }

    const STREAMED: &str = r#"{"messages":[{"version":"1.0","createSurface":{"surfaceId":"orders","components":[{"id":"root","component":"Column","children":["a","b"]},{"id":"a","component":"Text","text":"你好 {\"括号\"} \\\" 引号"},{"id":"b","component":"Divider"}],"dataModel":{"n":1}}},{"updateDataModel":{"surfaceId":"orders","path":"/n","value":[1,2,{"k":"}]"}]}}],"note":"messages 不是键名"}"#;

    #[test]
    fn complete_elements_only_yields_whole_messages() {
        let full = complete_elements(STREAMED);
        assert_eq!(full.len(), 2);
        assert_eq!(full[0].0, 0);
        assert_eq!(full[0].1["createSurface"]["components"][2]["component"], "Divider");
        assert_eq!(full[1].0, 1);
        assert_eq!(full[1].1["updateDataModel"]["value"][2]["k"], "}]");

        // 在任意位置截断，结果都只能是完整结果的前缀：绝不会交出半条消息。
        let mut cuts = 0;
        for cut in 0..STREAMED.len() {
            if !STREAMED.is_char_boundary(cut) {
                continue;
            }
            cuts += 1;
            let got = complete_elements(&STREAMED[..cut]);
            let got_idx: Vec<usize> = got.iter().map(|(i, _)| *i).collect();
            let want_idx: Vec<usize> = full.iter().take(got.len()).map(|(i, _)| *i).collect();
            assert_eq!(got_idx, want_idx, "cut {cut}");
            for (i, v) in &got {
                assert_eq!(v, &full.iter().find(|(j, _)| j == i).unwrap().1, "cut {cut}");
            }
        }
        assert!(cuts > 100, "确实扫过很多截断点");
        // 第二条消息写完之前只有第一条。
        let cut = STREAMED.find("\"updateDataModel\"").unwrap();
        assert_eq!(complete_elements(&STREAMED[..cut]).len(), 1);
    }

    #[test]
    fn complete_elements_ignores_unexpected_shapes() {
        assert!(complete_elements("").is_empty());
        assert!(complete_elements("{").is_empty());
        assert!(complete_elements(r#"{"messages": {"createSurface": {}}}"#).is_empty());
        // 键名出现在字符串里、或不在顶层，都不算。
        assert!(complete_elements(r#"{"text": "messages: [1, 2]", "messages": ["#).is_empty());
        assert!(complete_elements("[{\"a\":1}]").is_empty());
        // 残缺输入里元素位置上是个孤立的括号：必须直接退出，不能原地打转。
        assert!(complete_elements(r#"{"messages":[}"#).is_empty());
        assert!(complete_elements(r#"{"messages":[1,}"#).len() == 1);
        assert!(complete_elements(r#"{"a":}"#).is_empty());
        // 别的属性先出现、且是对象 / 带转义的字符串。
        let s = r#" {"a": {"x": [1,{"y":"messages"}]}, "b": "m\"essages", "messages": [7, {"@path": "/x"}]}"#;
        let got = complete_elements(s);
        assert_eq!(got.len(), 2);
        assert_eq!(got[0].0, 0);
        assert_eq!(got[0].1, json!(7));
        assert_eq!(got[1].1, json!({"@path": "/x"}));
    }

    #[test]
    fn stream_delta_dispatches_each_complete_message_once() {
        let t = target("stream-delta");
        let mut bufs = HashMap::new();
        let mut handled = 0;
        for ch in STREAMED.chars() {
            let before = lookup("stream-delta", "orders").is_some();
            stream_delta(&mut bufs, "m1", 0, &ch.to_string(), "call-1", TOOL_NAME, &t);
            if lookup("stream-delta", "orders").is_some() && !before {
                handled += 1;
            }
        }
        assert_eq!(handled, 1, "createSurface 只该生效一次");
        let done = dispatched().lock().unwrap()["call-1"].clone();
        assert_eq!(done, HashSet::from([0, 1]), "两条都已提前生效");

        // 工具执行时取走并清掉记录。
        assert_eq!(take_dispatched("call-1"), Some(HashSet::from([0, 1])));
        assert!(take_dispatched("call-1").is_none());

        // 没有 id、不是 a2ui：都不处理。
        let mut other = HashMap::new();
        stream_delta(&mut other, "m2", 0, STREAMED, "", TOOL_NAME, &t);
        stream_delta(&mut other, "m2", 0, STREAMED, "c9", "bash", &t);
        stream_delta(&mut other, "", 0, STREAMED, "c9", TOOL_NAME, &t);
        assert!(other.is_empty());
        forget_session("stream-delta");
    }

    #[test]
    fn invalid_streamed_message_is_left_for_the_tool_to_report() {
        let t = target("stream-invalid");
        let mut bufs = HashMap::new();
        let args = r#"{"messages":[{"deleteSurface":{"surfaceId":""}},{"deleteSurface":{"surfaceId":"ok"}}]}"#;
        stream_delta(&mut bufs, "m9", 0, args, "call-9", TOOL_NAME, &t);
        // 第一条缺 surfaceId：没有提前生效；第二条照常。
        assert_eq!(take_dispatched("call-9"), Some(HashSet::from([1])));
        forget_session("stream-invalid");
    }

    #[test]
    fn emit_reports_errors_without_a_model() {
        let r = emit(
            "emit-test".into(),
            r#"[{"updateComponents":{"surfaceId":"nope","components":[{"id":"root","component":"Divider"}]}}]"#.into(),
        )
        .unwrap();
        assert!(r.contains("createSurface"), "{r}");
        assert!(r.contains("没有生效"), "{r}");
    }

    #[test]
    fn prompt_example_is_a_valid_batch() {
        let msgs: Vec<Value> = serde_json::from_str(PROMPT_EXAMPLE).expect("例子是合法 JSON");
        let t = target("snippet");
        let r = run_batch(&msgs, &t, None);
        assert!(r.errors.is_empty(), "{:?}", r.errors);
        // 例子自洽：没有悬空引用，有 root。
        assert_eq!(r.applied[0], "createSurface feedback", "{}", r.applied[0]);
        forget_session("snippet");

        let snippet = prompt_snippet();
        assert!(snippet.contains(PROMPT_EXAMPLE));
        assert!(snippet.trim_end().ends_with("```"), "代码围栏要闭合");
        assert!(snippet.contains("${/total}"), "插值示例要保留");
    }

    #[test]
    fn cyclic_references_are_rejected() {
        let t = target("cycle");
        let create = |components: Value| {
            let m = json!({"createSurface": {"surfaceId": "c", "components": components}});
            run_batch(&[m], &t, None)
        };

        // 自己引用自己：最常见的笔误。报错里把环写出来。
        let r = create(json!([
            {"id": "root", "component": "Column", "children": ["root", "title"]},
            {"id": "title", "component": "Text", "text": "x"}
        ]));
        assert_eq!(r.errors.len(), 1);
        assert!(r.errors[0].contains("root → root"), "{}", r.errors[0]);
        assert!(lookup("cycle", "c").is_none(), "有环的消息不登记");

        // 经过 Card 绕一圈。报错文字与遍历顺序无关：从 id 最小的开始。
        let r = create(json!([
            {"id": "root", "component": "Card", "child": "inner"},
            {"id": "inner", "component": "Column", "children": ["root"]}
        ]));
        assert_eq!(r.errors.len(), 1);
        assert!(r.errors[0].contains("inner → root → inner"), "{}", r.errors[0]);

        // 列表模板指向容器自己：渲染会一层层无限展开。
        let r = create(json!([
            {"id": "root", "component": "Column", "children": {"path": "/xs", "componentId": "root"}}
        ]));
        assert_eq!(r.errors.len(), 1);
        assert!(r.errors[0].contains("成环"), "{}", r.errors[0]);

        // 菱形不是环：两个父组件引用同一个子组件。
        let ok = create(json!([
            {"id": "root", "component": "Column", "children": ["a", "b"]},
            {"id": "a", "component": "Card", "child": "c"},
            {"id": "b", "component": "Card", "child": "c"},
            {"id": "c", "component": "Text", "text": "x"}
        ]));
        assert_eq!(ok.errors.len(), 0, "{:?}", ok.errors);

        // 模板引用一个普通的兄弟组件没问题。
        let ok = create(json!([
            {"id": "root", "component": "Column", "children": {"path": "/xs", "componentId": "row"}},
            {"id": "row", "component": "Text", "text": "x"}
        ]));
        assert_eq!(ok.errors.len(), 0, "{:?}", ok.errors);

        // 之后用 updateComponents 引入环：同样拒绝，原来的界面留在登记表里。
        let later = json!({"updateComponents": {"surfaceId": "c", "components": [
            {"id": "row", "component": "Card", "child": "root"}
        ]}});
        let r = run_batch(&[later], &t, None);
        assert_eq!(r.errors.len(), 1);
        assert!(r.errors[0].contains("root → row → root"), "{}", r.errors[0]);
        assert!(lookup("cycle", "c").is_some());
        forget_session("cycle");
    }

    #[test]
    fn literal_objects_in_context_are_not_mistaken_for_bindings() {
        let t = target("ctx-literal");
        // context 里带 path / call 键的对象是模型要传的字面量，不是 0.9 的绑定写法。
        let r = run_batch(&[json!({"createSurface": {"surfaceId": "c", "components": [
            {"id": "root", "component": "Button", "child": "l", "action": {"event": {"name": "open", "context": {
                "file": {"path": "/etc/hosts", "mode": "r"},
                "note": {"path": "/x"},
                "todo": {"call": "go"}
            }}}},
            {"id": "l", "component": "Text", "text": "x"}
        ]}})], &t, None);
        assert_eq!(r.errors.len(), 0, "{:?}", r.errors);

        // 组件的动态属性上：多一个键的普通对象放行；恰好是旧写法形状的才提示。
        let r = run_batch(&[json!({"createSurface": {"surfaceId": "d", "components": [
            {"id": "root", "component": "Text", "text": {"path": "/x", "note": "literal"}}
        ]}})], &t, None);
        assert_eq!(r.errors.len(), 0, "{:?}", r.errors);
        let r = run_batch(&[json!({"createSurface": {"surfaceId": "e", "components": [
            {"id": "root", "component": "Text", "text": {"path": "/x"}}
        ]}})], &t, None);
        assert_eq!(r.errors.len(), 1);
        assert!(r.errors[0].contains("@path"), "{}", r.errors[0]);
        forget_session("ctx-literal");
    }

    #[test]
    fn capabilities_match_the_basic_catalog() {
        let caps: Value = serde_json::from_str(&capabilities_json()).unwrap();
        assert_eq!(caps["protocolVersion"], "1.0");
        assert_eq!(caps["components"].as_array().unwrap().len(), 18);
        assert_eq!(caps["functions"].as_array().unwrap().len(), 14);
        assert_eq!(caps["supportedCatalogIds"][0], CATALOG_ID);
    }
}
