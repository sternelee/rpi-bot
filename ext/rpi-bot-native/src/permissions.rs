//! 权限规则：allow / deny 规则 + glob 匹配，决定一次工具调用是放行、拦下还是直接拒绝。
//!
//! 参考了 rpi-extension 的 `rpi-permissions`：规则形如 `bash(echo *)`、`write(*.md)`，
//! `*` 匹配任意字符串。匹配顺序：deny 优先 → allow 次之 → 有 allow 但没匹配到就拦。
//! 规则存 `~/.rpi-bot/permissions.json`，用户能在设置页看到。

use std::path::PathBuf;
use std::sync::Mutex;
use std::sync::OnceLock;

use nsh_core::prelude::*;
use serde::{Deserialize, Serialize};

/// 一组 allow / deny 规则。
#[derive(Debug, Clone, Default, Serialize, Deserialize, JsObject)]
pub struct Rules {
    /// 允许的规则列表。
    pub allow: Vec<String>,
    /// 拒绝的规则列表。
    pub deny: Vec<String>,
}

fn store() -> &'static Mutex<Option<Rules>> {
    static STORE: OnceLock<Mutex<Option<Rules>>> = OnceLock::new();
    STORE.get_or_init(|| Mutex::new(None))
}

fn path() -> PathBuf {
    let home = std::env::var("HOME").unwrap_or_else(|_| ".".into());
    PathBuf::from(home).join(".rpi-bot").join("permissions.json")
}

fn ensure_loaded() {
    let mut guard = store().lock().unwrap();
    if guard.is_some() {
        return;
    }
    let rules = std::fs::read_to_string(path())
        .ok()
        .and_then(|raw| serde_json::from_str::<Rules>(&raw).ok())
        .unwrap_or_default();
    *guard = Some(rules);
}

fn persist(rules: &Rules) {
    let p = path();
    if let Some(dir) = p.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    if let Ok(raw) = serde_json::to_string_pretty(rules) {
        let _ = std::fs::write(&p, raw);
    }
}

fn current() -> Rules {
    ensure_loaded();
    store().lock().unwrap().clone().unwrap_or_default()
}

fn save(rules: Rules) {
    persist(&rules);
    *store().lock().unwrap() = Some(rules);
}

/// 把一条规则拆成 (工具名, 通配符)。没有括号就是 (任意工具, 整条)。
fn split_rule(rule: &str) -> (&str, &str) {
    if let Some(open) = rule.find('(') {
        if rule.ends_with(')') && open > 0 {
            return (&rule[..open], &rule[open + 1..rule.len() - 1]);
        }
    }
    ("*", rule)
}

/// glob 匹配：`*` 匹配任意字符串。
pub fn glob_matches(pattern: &str, value: &str) -> bool {
    let (mut pi, mut vi, mut star, mut mark) = (0usize, 0usize, None, 0usize);
    let p = pattern.as_bytes();
    let v = value.as_bytes();
    while vi < v.len() {
        if pi < p.len() && p[pi] == v[vi] {
            pi += 1;
            vi += 1;
        } else if pi < p.len() && p[pi] == b'*' {
            star = Some(pi);
            pi += 1;
            mark = vi;
        } else if let Some(s) = star {
            pi = s + 1;
            mark += 1;
            vi = mark;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == b'*' {
        pi += 1;
    }
    pi == p.len()
}

/// 一条规则是否命中某个 (工具名, 目标) 组合。
pub fn rule_matches(rule: &str, tool: &str, target: &str) -> bool {
    let (rule_tool, pattern) = split_rule(rule);
    (rule_tool == "*" || rule_tool.eq_ignore_ascii_case(tool)) && glob_matches(pattern, target)
}

/// 从参数里取比对目标：bash 用 command，write/edit 用 path。
fn target_of(tool: &str, args: &serde_json::Value) -> String {
    match tool {
        "bash" => args.get("command").and_then(|v| v.as_str()).unwrap_or("").to_string(),
        _ => args.get("path").and_then(|v| v.as_str()).unwrap_or("").to_string(),
    }
}

/// 判定一次调用：deny 命中 → 拒绝；allow 命中 → 放行；有 allow 但没命中 → 拦下问用户。
/// 返回 `None` 表示不归这个引擎管（继续走原有的危险级别判定）。
pub enum Verdict {
    Allow,
    Deny,
    Ask,
}

pub fn check(tool: &str, args: &serde_json::Value) -> Verdict {
    let rules = current();
    let target = target_of(tool, args);
    if rules.deny.iter().any(|r| rule_matches(r, tool, &target)) {
        return Verdict::Deny;
    }
    let has_allow = rules
        .allow
        .iter()
        .any(|r| split_rule(r).0 == "*" || split_rule(r).0.eq_ignore_ascii_case(tool));
    if !has_allow {
        return Verdict::Ask;
    }
    if rules.allow.iter().any(|r| rule_matches(r, tool, &target)) {
        Verdict::Allow
    } else {
        Verdict::Ask
    }
}

/// 全部规则（给设置页）。
pub fn list() -> Rules {
    current()
}

/// 加一条规则。`effect` 是 `allow` 或 `deny`，重复加幂等。
pub fn grant(rule: &str, effect: &str) -> Result<(), String> {
    let rule = rule.trim().to_string();
    if rule.is_empty() || rule.len() > 200 {
        return Err("规则必须是 1-200 个字符".into());
    }
    if effect != "allow" && effect != "deny" {
        return Err(format!("effect 必须是 allow 或 deny，收到的是：{effect}"));
    }
    let mut rules = current();
    rules.allow.retain(|r| *r != rule);
    rules.deny.retain(|r| *r != rule);
    if effect == "allow" {
        rules.allow.push(rule);
    } else {
        rules.deny.push(rule);
    }
    save(rules);
    Ok(())
}

/// 撤一条规则（allow / deny 里都删）。
pub fn revoke(rule: &str) {
    let mut rules = current();
    rules.allow.retain(|r| *r != rule);
    rules.deny.retain(|r| *r != rule);
    save(rules);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn glob_and_split() {
        assert_eq!(split_rule("bash(echo *)"), ("bash", "echo *"));
        assert_eq!(split_rule("*.md"), ("*", "*.md"));
        assert!(glob_matches("echo *", "echo hello"));
        assert!(!glob_matches("echo *", "cat file"));
        assert!(rule_matches("bash(echo *)", "bash", "echo hi"));
        assert!(!rule_matches("bash(echo *)", "write", "echo hi"));
    }

    #[test]
    fn verdicts_allow_deny_ask() {
        save(Rules {
            allow: vec!["bash(echo *)".into()],
            deny: vec!["bash(rm *)".into()],
        });
        let args = serde_json::json!({ "command": "echo hi" });
        assert!(matches!(check("bash", &args), Verdict::Allow));
        let deny_args = serde_json::json!({ "command": "rm -rf /tmp/x" });
        assert!(matches!(check("bash", &deny_args), Verdict::Deny));
        let other_args = serde_json::json!({ "command": "ls" });
        assert!(matches!(check("bash", &other_args), Verdict::Ask));
        save(Rules::default());
    }
}
