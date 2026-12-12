//! 多 Bot 路由与离线降级（architecture.md §8）—— Phase 3 的本地基座。
//!
//! Phase 3 的验收（「Mac 离线时本地 Bot 接管 web_search」）依赖 Phase 4 的
//! mesh 配对，但 roster + 决策逻辑可以先落地：现在所有 Bot 都是 `Local`
//! （单机），`resolve_route` 的全部分支与降级策略已经齐全并有单测覆盖；
//! Phase 4 接入远端节点时只需往 roster 里填 `RemoteOnline`/`RemoteOffline`。
//!
//! 与文档 §8.2 参考实现的差异（刻意为之，见测试）：
//! - 显式 @ 的 Bot 若不具备所需能力，按「未指定」处理往下找，而不是把
//!   任务派给一个干不了的 Bot。
//! - 没有任何 Bot 具备所需能力时返回 `Unroutable`，不假设 roster 非空。

use crate::bots::{self, BotProfile};

/// 一个 Bot 的在线状态。单机阶段全部是 `Local`；Phase 4 mesh 接入后
/// 由配对状态填充 `RemoteOnline` / `RemoteOffline`。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BotPresence {
    Local,
    RemoteOnline,
    RemoteOffline,
}

/// 路由表里的一条 Bot 描述。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BotDescriptor {
    /// 稳定 id（等于 BotProfile 的 id）。
    pub bot_id: String,
    /// 显示名。
    pub name: String,
    /// 承载这个 Bot 的设备节点。单机阶段固定 `local`。
    pub host_node_id: String,
    /// 能力标签：`bash`、`fs:workspace`、`web_search`、`git`、`mcp:<server>`…
    pub capabilities: Vec<String>,
    /// 在线状态。
    pub presence: BotPresence,
}

/// 路由决策。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RouteDecision {
    /// 本机直接执行。
    ExecuteLocal {
        bot_id: String,
    },
    /// 派给远端在线节点（Phase 4 之前不会出现）。
    DispatchRemote {
        bot_id: String,
        node_id: String,
    },
    /// 首选 Bot 离线，由本地同能力 Bot 顶替（回复里要标注是谁代劳的）。
    FallbackLocal {
        original: String,
        fallback: String,
    },
    /// 只能等目标设备上线：入队延迟执行。
    EnqueueDeferred {
        target: String,
        node: String,
        reason: String,
    },
    /// 没有任何 Bot 具备所需能力。
    Unroutable {
        reason: String,
    },
}

/// 从 Bot 档案推导能力标签。
///
/// 桌面端所有 Bot 都具备基础能力（bash / workspace 文件 / 进程内搜索）；
/// 角色相关的能力按 id 关键词补充；启用的 MCP server 对所有 Bot 可用
/// （MCP 连接是应用级的，不区分 Bot）。
pub fn capabilities_for(bot: &BotProfile, mcp_servers: &[String]) -> Vec<String> {
    let mut caps = vec![
        "bash".to_string(),
        "fs:workspace".to_string(),
        "web_search".to_string(),
        "web_fetch".to_string(),
    ];
    let id = bot.id.to_lowercase();
    if id.contains("research") {
        caps.push("research".to_string());
    }
    if id.contains("code") || id.contains("dev") || id.contains("git") {
        caps.push("git".to_string());
    }
    for s in mcp_servers {
        caps.push(format!("mcp:{s}"));
    }
    caps
}

/// 当前路由表：全部 Bot（`Local`）+ 启用的 MCP server 能力。
pub fn roster() -> Vec<BotDescriptor> {
    let mcp: Vec<String> = crate::mcp::server_info()
        .into_iter()
        .filter(|s| !s.disabled)
        .map(|s| s.name)
        .collect();
    roster_with(&mcp)
}

/// 同上，MCP server 名单由调用方给（便于测试与 Phase 4 注入远端节点）。
pub fn roster_with(mcp_servers: &[String]) -> Vec<BotDescriptor> {
    bots::load_all()
        .into_iter()
        .map(|bot| BotDescriptor {
            capabilities: capabilities_for(&bot, mcp_servers),
            bot_id: bot.id,
            name: bot.name,
            host_node_id: "local".to_string(),
            presence: BotPresence::Local,
        })
        .collect()
}

fn has_caps(bot: &BotDescriptor, required: &[String]) -> bool {
    required.iter().all(|r| bot.capabilities.iter().any(|c| c == r))
}

/// 路由决策（architecture.md §8.2）。`required` 是完成请求需要的能力标签；
/// `preferred` 是显式 @ 指定的 Bot id（None 表示未指定）。
pub fn resolve_route(
    required: &[String],
    preferred: Option<&str>,
    roster: &[BotDescriptor],
) -> RouteDecision {
    // 1. 显式 @ 优先——但前提是它真的具备所需能力。
    if let Some(id) = preferred {
        if let Some(bot) = roster.iter().find(|b| b.bot_id == id) {
            if has_caps(bot, required) {
                match bot.presence {
                    BotPresence::Local => {
                        return RouteDecision::ExecuteLocal { bot_id: bot.bot_id.clone() };
                    }
                    BotPresence::RemoteOnline => {
                        return RouteDecision::DispatchRemote {
                            bot_id: bot.bot_id.clone(),
                            node_id: bot.host_node_id.clone(),
                        };
                    }
                    BotPresence::RemoteOffline => {
                        // 同能力本地平替；没有就入队等它上线。
                        if let Some(alt) = roster
                            .iter()
                            .find(|b| b.presence == BotPresence::Local && has_caps(b, required))
                        {
                            return RouteDecision::FallbackLocal {
                                original: bot.bot_id.clone(),
                                fallback: alt.bot_id.clone(),
                            };
                        }
                        return RouteDecision::EnqueueDeferred {
                            target: bot.bot_id.clone(),
                            node: bot.host_node_id.clone(),
                            reason: "目标设备离线".to_string(),
                        };
                    }
                }
            }
        }
    }

    // 2. 未指定：本地优先（最低延迟）。
    if let Some(b) = roster
        .iter()
        .find(|b| b.presence == BotPresence::Local && has_caps(b, required))
    {
        return RouteDecision::ExecuteLocal { bot_id: b.bot_id.clone() };
    }
    // 3. 远端在线。
    if let Some(b) = roster
        .iter()
        .find(|b| b.presence == BotPresence::RemoteOnline && has_caps(b, required))
    {
        return RouteDecision::DispatchRemote {
            bot_id: b.bot_id.clone(),
            node_id: b.host_node_id.clone(),
        };
    }
    // 4. 兜底：入队等上线。
    if let Some(b) = roster.iter().find(|b| has_caps(b, required)) {
        let reason = if b.presence == BotPresence::RemoteOffline {
            "能力仅在离线设备上可用"
        } else {
            "本地没有可用执行端"
        };
        return RouteDecision::EnqueueDeferred {
            target: b.bot_id.clone(),
            node: b.host_node_id.clone(),
            reason: reason.to_string(),
        };
    }
    // 5. 没人干得了。
    RouteDecision::Unroutable {
        reason: format!("没有 Bot 具备所需能力：{}", required.join(", ")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn desc(id: &str, presence: BotPresence, caps: &[&str]) -> BotDescriptor {
        BotDescriptor {
            bot_id: id.to_string(),
            name: id.to_string(),
            host_node_id: if presence == BotPresence::Local {
                "local".into()
            } else {
                format!("node-{id}")
            },
            capabilities: caps.iter().map(|c| (*c).to_string()).collect(),
            presence,
        }
    }

    #[test]
    fn preferred_local_executes_locally() {
        let roster = vec![desc("pi", BotPresence::Local, &["bash"])];
        assert_eq!(
            resolve_route(&["bash".into()], Some("pi"), &roster),
            RouteDecision::ExecuteLocal { bot_id: "pi".into() }
        );
    }

    #[test]
    fn unspecified_prefers_local_over_remote() {
        let roster = vec![
            desc("mac", BotPresence::RemoteOnline, &["web_search"]),
            desc("phone", BotPresence::Local, &["web_search"]),
        ];
        assert_eq!(
            resolve_route(&["web_search".into()], None, &roster),
            RouteDecision::ExecuteLocal { bot_id: "phone".into() }
        );
    }

    #[test]
    fn offline_preferred_falls_back_to_capable_local() {
        let roster = vec![
            desc("mac", BotPresence::RemoteOffline, &["web_search"]),
            desc("phone", BotPresence::Local, &["web_search"]),
        ];
        assert_eq!(
            resolve_route(&["web_search".into()], Some("mac"), &roster),
            RouteDecision::FallbackLocal { original: "mac".into(), fallback: "phone".into() }
        );
    }

    #[test]
    fn offline_preferred_without_alternative_is_deferred() {
        let roster = vec![desc("mac", BotPresence::RemoteOffline, &["web_search"])];
        assert_eq!(
            resolve_route(&["web_search".into()], Some("mac"), &roster),
            RouteDecision::EnqueueDeferred {
                target: "mac".into(),
                node: "node-mac".into(),
                reason: "目标设备离线".into(),
            }
        );
    }

    #[test]
    fn remote_online_dispatches_when_no_local_can() {
        let roster = vec![
            desc("vps", BotPresence::RemoteOnline, &["bash"]),
            desc("phone", BotPresence::Local, &[]),
        ];
        assert_eq!(
            resolve_route(&["bash".into()], None, &roster),
            RouteDecision::DispatchRemote { bot_id: "vps".into(), node_id: "node-vps".into() }
        );
    }

    #[test]
    fn preferred_without_required_caps_falls_through() {
        // @ 了研究员但要跑 git：它没有 git 能力，按未指定处理。
        let roster = vec![
            desc("researcher", BotPresence::Local, &["web_search"]),
            desc("coder", BotPresence::Local, &["git"]),
        ];
        assert_eq!(
            resolve_route(&["git".into()], Some("researcher"), &roster),
            RouteDecision::ExecuteLocal { bot_id: "coder".into() }
        );
    }

    #[test]
    fn nobody_capable_is_unroutable() {
        let roster = vec![desc("pi", BotPresence::Local, &["bash"])];
        assert!(matches!(
            resolve_route(&["ios:reminders".into()], None, &roster),
            RouteDecision::Unroutable { .. }
        ));
    }

    #[test]
    fn capabilities_include_base_and_mcp() {
        let bot = BotProfile {
            id: "researcher".into(),
            name: "研究员".into(),
            subtitle: String::new(),
            color: 1,
            system_prompt: String::new(),
            model_id: String::new(),
        };
        let caps = capabilities_for(&bot, &["github".to_string()]);
        for c in ["bash", "fs:workspace", "web_search", "web_fetch", "research", "mcp:github"] {
            assert!(caps.contains(&c.to_string()), "缺 {c}：{caps:?}");
        }
        // 非 coder 不带 git。
        assert!(!caps.contains(&"git".to_string()));
    }
}
