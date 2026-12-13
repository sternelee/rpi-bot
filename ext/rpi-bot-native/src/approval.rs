//! 工具审批：危险操作先拦下，等用户确认。
//!
//! ## 为什么不是「阻塞等确认」
//!
//! `before_tool_call` 是 agent loop 里的 async 闭包，返回 `block: bool`。
//! 它没有「挂起等外部事件」的语义 —— 在里面 await 用户点按钮会卡住整个
//! loop，而 UI 又跑在另一个线程上，容易死锁。
//!
//! 所以用「拦下 + 批准后放行」：
//!   1. 危险调用先 `block`，把一条待审批记录放进队列，UI 收到事件。
//!   2. 模型收到「被拒绝，等待用户确认」的错误结果，会停下来问用户。
//!   3. 用户点「允许」后，把这次调用的指纹记进 `APPROVED`。
//!   4. 用户再让模型重试时，同一指纹命中 `APPROVED`，直接放行。
//!
//! 指纹 = 工具名 + 参数，所以「批准一次」只对这一次具体调用有效，
//! 不会变成永久的通配授权。

use std::collections::HashSet;
use std::sync::{Mutex, OnceLock};

use nsh_core::prelude::*;
use serde::{Deserialize, Serialize};

/// 一条待审批的调用。
#[derive(Debug, Clone, Serialize, Deserialize, JsObject)]
pub struct PendingApproval {
    /// 指纹，批准时用它回填。
    pub id: String,
    /// 发起这个调用的 Bot id。群聊里靠它归属。
    pub bot_id: String,
    /// Bot 的显示名，卡片上写「研究员 想运行…」。
    pub bot_name: String,
    /// 工具名，如 `bash`。
    pub tool: String,
    /// 参数摘要，给用户看「要跑什么」。
    pub detail: String,
    /// 为什么被判定为危险。
    pub reason: String,
    /// 危险等级：`high`（删文件、sudo、管道到 shell）或 `medium`。
    pub level: String,
}

static PENDING: OnceLock<Mutex<Vec<PendingApproval>>> = OnceLock::new();
static APPROVED: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();

fn pending() -> &'static Mutex<Vec<PendingApproval>> {
    PENDING.get_or_init(|| Mutex::new(Vec::new()))
}

fn approved() -> &'static Mutex<HashSet<String>> {
    APPROVED.get_or_init(|| Mutex::new(HashSet::new()))
}

/// 调用指纹：工具名 + 规范化后的参数。
pub fn fingerprint(tool: &str, args: &serde_json::Value) -> String {
    let canonical = match tool {
        "bash" => args
            .get("command")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string(),
        _ => args.to_string(),
    };
    format!("{tool}\u{1}{canonical}")
}

/// 危险命令的判定规则。返回 `(level, reason)`，`None` 表示安全。
///
/// 这里刻意保守：宁可多问一次，也不让模型悄悄删东西。
fn classify_bash(cmd: &str) -> Option<(&'static str, &'static str)> {
    let c = cmd.to_lowercase();
    let has = |pat: &str| c.contains(pat);

    // 高危：不可逆或提权
    if has("rm -rf") || has("rm -fr") {
        return Some(("high", "递归强制删除"));
    }
    if has("sudo ") || c.starts_with("sudo") {
        return Some(("high", "提权执行"));
    }
    if has("mkfs") || has("dd if=") || has("diskutil erase") {
        return Some(("high", "格式化或裸写磁盘"));
    }
    if has(":(){") || has("fork bomb") {
        return Some(("high", "fork 炸弹"));
    }
    if has("chmod -r 777") || has("chown -r") {
        return Some(("high", "递归改权限或属主"));
    }
    if has("curl") && (has("| sh") || has("| bash") || has("|sh") || has("|bash")) {
        return Some(("high", "从网络下载并直接执行"));
    }
    if has("git push") && (has("--force") || has(" -f")) {
        return Some(("high", "强制推送，会覆盖远端历史"));
    }
    if has("shutdown") || has("reboot") || has("killall") {
        return Some(("high", "关机或杀进程"));
    }

    // 中危：会改文件系统，但可恢复
    if has("rm ") || has("rmdir") {
        return Some(("medium", "删除文件"));
    }
    if has("mv ") && has("/") {
        return Some(("medium", "移动文件"));
    }
    if has("> /") || has(">> /") {
        return Some(("medium", "写入系统路径"));
    }
    if has("git reset --hard") || has("git clean -") {
        return Some(("medium", "丢弃工作区改动"));
    }
    if has("npm publish") || has("cargo publish") {
        return Some(("medium", "发布到公共仓库"));
    }

    None
}

/// 写文件：只有真正逃出 workspace 才拦。
///
/// 绝对路径本身不危险 —— 模型经常用 `/Users/x/rpi-bot-workspace/a.txt`
/// 这种写法，它就在 workspace 里。要看的是规范化之后是否还在里面。
fn classify_write(path: &str) -> Option<(&'static str, &'static str)> {
    let p = path.trim();
    if p.is_empty() {
        return None;
    }
    if p.contains("..") {
        return Some(("medium", "路径含 ..，可能逃出 workspace"));
    }
    if !p.starts_with('/') {
        return None; // 相对路径，落在 workspace 内
    }

    let root = crate::runtime::workspace_root();
    let root = root.to_string_lossy();
    let root = root.trim_end_matches('/');
    if p == root || p.starts_with(&format!("{root}/")) {
        return None; // 绝对路径，但就在 workspace 里
    }
    Some(("medium", "写入 workspace 之外的路径"))
}

/// 判定一次调用是否需要审批。返回 `None` 表示直接放行。
pub fn classify(tool: &str, args: &serde_json::Value) -> Option<(&'static str, &'static str)> {
    match tool {
        "bash" | "background" => {
            classify_bash(args.get("command").and_then(|v| v.as_str()).unwrap_or(""))
        }
        "write" | "edit" => classify_write(args.get("path").and_then(|v| v.as_str()).unwrap_or("")),
        // read 只读，不拦。
        _ => None,
    }
}

/// 这个调用是否已经被批准过。
pub fn is_approved(tool: &str, args: &serde_json::Value) -> bool {
    let set = approved().lock().unwrap();
    set.contains(&fingerprint(tool, args)) || set.contains(tool)
}

/// 记一条待审批，返回给 UI 的记录。
pub fn enqueue(
    bot_id: &str,
    bot_name: &str,
    tool: &str,
    args: &serde_json::Value,
    level: &str,
    reason: &str,
) -> PendingApproval {
    let id = fingerprint(tool, args);
    let detail = match tool {
        "bash" => args
            .get("command")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
        _ => args
            .get("path")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
    };
    let item = PendingApproval {
        id: id.clone(),
        bot_id: bot_id.to_string(),
        bot_name: bot_name.to_string(),
        tool: tool.to_string(),
        detail,
        reason: reason.to_string(),
        level: level.to_string(),
    };

    // 同一个调用不重复入队。
    let mut q = pending().lock().unwrap();
    if !q.iter().any(|p| p.id == id) {
        q.push(item.clone());
    }
    item
}

/// 全部待审批。
pub fn list_pending() -> Vec<PendingApproval> {
    pending().lock().unwrap().clone()
}

/// 只留这些 Bot 发起的待审批。群聊里用它筛出本群该看到的。
pub fn list_pending_for(bot_ids: &[String]) -> Vec<PendingApproval> {
    pending()
        .lock()
        .unwrap()
        .iter()
        .filter(|p| bot_ids.iter().any(|b| b == &p.bot_id))
        .cloned()
        .collect()
}

/// 批准一条：记进白名单并从队列移除。返回被批准的那条，调用方靠它决定怎么续跑。
pub fn approve(id: &str) -> Result<PendingApproval, String> {
    let item = {
        let mut q = pending().lock().unwrap();
        let pos = q
            .iter()
            .position(|p| p.id == id)
            .ok_or_else(|| format!("没有这条待审批：{id}"))?;
        q.remove(pos)
    };
    approved().lock().unwrap().insert(id.to_string());
    Ok(item)
}

/// 「本轮允许」：把这条的工具名记入白名单，本轮内同类型不再逐条问。
/// 白名单匹配时先查完整指纹（一次批准），再查工具名（本轮批准）。
pub fn approve_round(id: &str) -> Result<PendingApproval, String> {
    let item = {
        let mut q = pending().lock().unwrap();
        let pos = q
            .iter()
            .position(|p| p.id == id)
            .ok_or_else(|| format!("没有这条待审批：{id}"))?;
        q.remove(pos)
    };
    approved().lock().unwrap().insert(item.tool.clone());
    Ok(item)
}

/// 拒绝一条：只从队列移除，不记白名单。返回被拒绝的那条。
pub fn deny(id: &str) -> Result<PendingApproval, String> {
    let mut q = pending().lock().unwrap();
    let pos = q
        .iter()
        .position(|p| p.id == id)
        .ok_or_else(|| format!("没有这条待审批：{id}"))?;
    Ok(q.remove(pos))
}

/// 清空白名单。换 Bot 或开新对话时调用，避免旧授权带到新上下文。
pub fn reset_approved() {
    approved().lock().unwrap().clear();
    pending().lock().unwrap().clear();
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 两个测试都碰同一个全局白名单，cargo 并行跑时会互相踩。
    /// 锁住一把测试专用互斥量，让它们串行。
    static TEST_LOCK: Mutex<()> = Mutex::new(());

    #[test]
    fn approve_round_allows_same_tool_without_fingerprint() {
        let _guard = TEST_LOCK.lock().unwrap();
        reset_approved();
        let args = serde_json::json!({ "command": "echo hello" });
        let item = enqueue("bot", "Bot", "bash", &args, "medium", "测试原因");
        approve_round(&item.id).expect("round approve");
        // 另一条不同的 bash 命令也放行（同类型），write 不放行。
        let other = serde_json::json!({ "command": "ls" });
        assert!(is_approved("bash", &other));
        let write_args = serde_json::json!({ "path": "a.txt" });
        assert!(!is_approved("write", &write_args));
        reset_approved();
    }

    #[test]
    fn fingerprint_approval_still_scoped_to_one_call() {
        let _guard = TEST_LOCK.lock().unwrap();
        reset_approved();
        let args = serde_json::json!({ "command": "echo exact" });
        let item = enqueue("bot", "Bot", "bash", &args, "medium", "测试原因");
        approve(&item.id).expect("approve");
        assert!(is_approved("bash", &args));
        // 不同命令不共享一次性批准。
        let other = serde_json::json!({ "command": "ls" });
        assert!(!is_approved("bash", &other));
        reset_approved();
    }
}
