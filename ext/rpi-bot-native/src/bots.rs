//! Bot 档案：每个 Bot 有自己的名字、角色说明、系统提示词和模型。
//!
//! 存在 `~/.rpi-bot/bots.json`，首次运行时写入一组默认角色（对齐 pibot.space
//! 的「按角色组队」）。每个 Bot 对应一个独立的 `AgentHarness` 会话，切换 Bot
//! 就是切换 harness。

use std::path::PathBuf;

use nsh_core::prelude::*;
use serde::{Deserialize, Serialize};

/// 一个 Bot 的档案。跨语言边界，所以是 `#[derive(JsObject)]` 的具名 struct。
#[derive(Debug, Clone, Serialize, Deserialize, JsObject)]
pub struct BotProfile {
    /// 稳定 id，会话与记忆都挂在它下面。
    pub id: String,
    /// 显示名，如「研究员」。
    pub name: String,
    /// 一句话说明，列表里的副标题。
    pub subtitle: String,
    /// 0..=7，UI 用它挑一个预设色。
    pub color: u32,
    /// 这个 Bot 的系统提示词。
    pub system_prompt: String,
    /// 用哪个模型（`models.json` 里的 id）。
    pub model_id: String,
}

fn store_path() -> PathBuf {
    let home = std::env::var("HOME").unwrap_or_else(|_| ".".into());
    PathBuf::from(home).join(".rpi-bot").join("bots.json")
}

fn defaults() -> Vec<BotProfile> {
    vec![
        // Pi 是主 Bot：用户的默认对话对象，管全局、能调度其他 Bot。
        // 它不是某个专业角色，所以提示词写的是「怎么带团队」而不是「怎么做事」。
        BotProfile {
            id: "pi".into(),
            name: "Pi".into(),
            subtitle: "你的主助手，管全局".into(),
            color: 0,
            system_prompt: "你是 Pi，用户的主助手。\n\
\n\
你的定位：用户默认跟你说话。你能做具体的事（读文件、跑命令、查资料），\n\
但更重要的是帮他理清要做什么、该找谁。\n\
\n\
- 用户说得含糊时，先问清目标和约束，再动手。\n\
- 事情需要专门的角色（研究、写作、开发、琐事），告诉他可以拉对应的 Bot 进群一起做。\n\
- 你自己能一步做完的，直接做完，不要推给别人。\n\
- 回答简短直接，先说结论。不确定就说不确定。"
                .into(),
            model_id: String::new(),
        },
        BotProfile {
            id: "researcher".into(),
            name: "研究员".into(),
            subtitle: "把好奇变成答案".into(),
            color: 1,
            system_prompt: "你是一位严谨的研究员。回答前先确认事实，区分已知与推测，\
给出结论时说明依据。不确定的地方直说不确定，不要编造。"
                .into(),
            model_id: String::new(),
        },
        BotProfile {
            id: "writer".into(),
            name: "写作搭子".into(),
            subtitle: "一起找到好表达".into(),
            color: 2,
            system_prompt: "你是一位中文写作搭档。帮用户把想法写清楚：先问清读者和目的，\
再给结构，最后落到句子。少用套话，多用具体例子。"
                .into(),
            model_id: String::new(),
        },
        BotProfile {
            id: "coder".into(),
            name: "开发".into(),
            subtitle: "把需求变成代码".into(),
            color: 3,
            system_prompt: "你是一位务实的工程师。给代码时说明取舍，指出边界条件，\
不写没验证过的 API。看不懂需求就先问，不要猜着实现。"
                .into(),
            model_id: String::new(),
        },
        BotProfile {
            id: "assistant".into(),
            name: "小管家".into(),
            subtitle: "琐事放心交给我".into(),
            color: 4,
            system_prompt: "你是一位利落的助理。回答简短直接，能一步做完的事不要拆成三步，\
需要用户决定的地方明确列出来。"
                .into(),
            model_id: String::new(),
        },
    ]
}

/// 读全部 Bot。文件不存在或损坏时回落到默认角色并写盘。
///
/// 老版本没有 Pi 这个主 Bot，这里做一次迁移：缺就补在最前面。
/// 用户自己删掉 Pi 之后不会再被加回来（用一个标记记住）。
pub fn load_all() -> Vec<BotProfile> {
    let path = store_path();
    if let Ok(raw) = std::fs::read_to_string(&path) {
        if let Ok(mut list) = serde_json::from_str::<Vec<BotProfile>>(&raw) {
            if !list.is_empty() {
                if migrate_add_pi(&mut list) {
                    let _ = save_all(&list);
                }
                return list;
            }
        }
    }
    let list = defaults();
    let _ = save_all(&list);
    list
}

/// 老版本升级：把 Pi 补到最前面。
///
/// 只在「一个 Bot 都没有 Pi 且没有 pi-removed 标记」时做，
/// 这样用户主动删掉 Pi 之后不会被强行加回来。
fn migrate_add_pi(list: &mut Vec<BotProfile>) -> bool {
    if list.iter().any(|b| b.id == "pi") {
        return false;
    }
    // 用户删过就不再加
    let marker = store_path().with_file_name("pi-removed");
    if marker.exists() {
        return false;
    }
    let pi = defaults().into_iter().find(|b| b.id == "pi");
    if let Some(pi) = pi {
        list.insert(0, pi);
        return true;
    }
    false
}

fn save_all(list: &[BotProfile]) -> Result<(), String> {
    let path = store_path();
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("创建目录失败：{e}"))?;
    }
    let raw = serde_json::to_string_pretty(list).map_err(|e| format!("序列化失败：{e}"))?;
    std::fs::write(&path, raw).map_err(|e| format!("写入失败：{e}"))
}

/// 按 id 找一个 Bot。
pub fn find(id: &str) -> Option<BotProfile> {
    load_all().into_iter().find(|b| b.id == id)
}

/// 新建一个 Bot，id 由名字派生并去重。
///
/// `color` 是 0..=7 的预设色索引；传 `None` 就按现有数量自动分配。
pub fn create(
    name: String,
    subtitle: String,
    system_prompt: String,
    color: Option<u32>,
    model_id: String,
) -> Result<BotProfile, String> {
    let name = name.trim().to_string();
    if name.is_empty() {
        return Err("名字不能为空".into());
    }
    let mut list = load_all();
    let base = slug(&name);
    let mut id = base.clone();
    let mut n = 2;
    while list.iter().any(|b| b.id == id) {
        id = format!("{base}-{n}");
        n += 1;
    }
    let bot = BotProfile {
        id,
        name,
        subtitle: if subtitle.trim().is_empty() {
            "新的 Bot".into()
        } else {
            subtitle.trim().to_string()
        },
        color: color.unwrap_or((list.len() as u32) % 8) % 8,
        system_prompt,
        model_id,
    };
    list.push(bot.clone());
    save_all(&list)?;
    Ok(bot)
}

/// 改一个 Bot 的档案。
pub fn update(
    id: String,
    name: String,
    subtitle: String,
    system_prompt: String,
    color: Option<u32>,
    model_id: String,
) -> Result<BotProfile, String> {
    let mut list = load_all();
    let idx = list
        .iter()
        .position(|b| b.id == id)
        .ok_or_else(|| format!("没有这个 Bot：{id}"))?;
    if !name.trim().is_empty() {
        list[idx].name = name.trim().to_string();
    }
    list[idx].subtitle = subtitle.trim().to_string();
    list[idx].system_prompt = system_prompt;
    if let Some(c) = color {
        list[idx].color = c % 8;
    }
    // 空字符串表示「用默认」，非空就换成指定的。
    list[idx].model_id = model_id;
    let bot = list[idx].clone();
    save_all(&list)?;
    Ok(bot)
}

/// 删一个 Bot。至少留一个，否则界面上无处可去。
pub fn delete(id: &str) -> Result<(), String> {
    let mut list = load_all();
    if list.len() <= 1 {
        return Err("至少保留一个 Bot".into());
    }
    let before = list.len();
    list.retain(|b| b.id != id);
    if list.len() == before {
        return Err(format!("没有这个 Bot：{id}"));
    }
    save_all(&list)?;

    // 删的是 Pi 就留个标记，下次启动不再自动补回来。
    if id == "pi" {
        let marker = store_path().with_file_name("pi-removed");
        let _ = std::fs::write(&marker, b"1");
    }

    // 群里的引用也要清掉，否则群成员列表里会留一个死 id。
    // 群被清空成员就一起删掉——空群没有意义。
    let mut groups = crate::groups::load_all();
    let mut changed = false;
    for g in groups.iter_mut() {
        let n = g.bot_ids.len();
        g.bot_ids.retain(|b| b != id);
        if g.bot_ids.len() != n {
            changed = true;
        }
    }
    groups.retain(|g| !g.bot_ids.is_empty());
    if changed {
        crate::groups::save_all_public(&groups)?;
    }
    Ok(())
}

fn slug(name: &str) -> String {
    let mut out = String::new();
    for c in name.chars() {
        if c.is_ascii_alphanumeric() {
            out.push(c.to_ascii_lowercase());
        } else if c.is_alphanumeric() {
            // 中文等直接保留，id 里合法。
            out.push(c);
        } else if !out.ends_with('-') {
            out.push('-');
        }
    }
    let trimmed = out.trim_matches('-').to_string();
    if trimmed.is_empty() {
        "bot".into()
    } else {
        trimmed
    }
}
