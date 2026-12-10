//! 模型目录：从 `~/.rpi/agent/models.json` 读所有 provider 和它们的模型。
//!
//! 每个 Bot 可以指定用哪个模型（`BotProfile.model_id`，格式 `provider/model`）。
//! 空字符串表示用默认（第一个可用的）。

use std::path::PathBuf;

use nsh_core::prelude::*;
use serde::{Deserialize, Serialize};

/// 一个可选模型。
#[derive(Debug, Clone, Serialize, Deserialize, JsObject)]
pub struct ModelOption {
    /// `provider/model`，存进 `BotProfile.model_id` 的就是它。
    pub id: String,
    /// 显示名，如 `DeepSeek Flash`。
    pub label: String,
    /// 服务商，如 `deepseek`。
    pub provider: String,
    /// 上下文窗口（token），0 表示未知。
    pub context: u32,
}

/// models.json 里的一个 provider。
#[derive(Debug, Clone, Deserialize)]
pub struct ProviderConfig {
    #[serde(rename = "baseUrl", default)]
    pub base_url: String,
    #[serde(rename = "apiKey", default)]
    pub api_key: String,
    /// `openai-completions` / `anthropic-messages` 等。
    #[serde(default)]
    pub api: String,
    #[serde(default)]
    pub models: Vec<ModelEntry>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ModelEntry {
    pub id: String,
    #[serde(default)]
    pub name: String,
    /// 有些配置带 contextWindow。
    #[serde(rename = "contextWindow", default)]
    pub context_window: u32,
    #[serde(default)]
    pub reasoning: bool,
}

#[derive(Debug, Deserialize)]
struct ConfigFile {
    #[serde(default)]
    providers: std::collections::HashMap<String, ProviderConfig>,
}

fn config_path() -> PathBuf {
    let home = std::env::var("HOME").unwrap_or_else(|_| ".".into());
    PathBuf::from(home).join(".rpi/agent/models.json")
}

/// 读全部 provider 配置。
pub fn providers() -> std::collections::HashMap<String, ProviderConfig> {
    let Ok(raw) = std::fs::read_to_string(config_path()) else {
        return Default::default();
    };
    let Ok(cfg) = serde_json::from_str::<ConfigFile>(&raw) else {
        return Default::default();
    };
    cfg.providers
}

/// 全部可选模型，按 provider 分组排序。
pub fn list() -> Vec<ModelOption> {
    let mut out = Vec::new();
    let mut provs: Vec<_> = providers().into_iter().collect();
    provs.sort_by(|a, b| a.0.cmp(&b.0));

    for (pname, pcfg) in provs {
        for m in &pcfg.models {
            out.push(ModelOption {
                id: format!("{pname}/{}", m.id),
                label: if m.name.is_empty() {
                    m.id.clone()
                } else {
                    m.name.clone()
                },
                provider: pname.clone(),
                context: m.context_window,
            });
        }
    }
    out
}

/// 按 `provider/model` 找模型配置。
///
/// 返回 `(provider 名, provider 配置, 模型条目)`。找不到就回落到第一个
/// 有模型的 provider——总比启动失败强。
pub fn resolve(model_id: &str) -> Option<(String, ProviderConfig, ModelEntry)> {
    let provs = providers();
    if provs.is_empty() {
        return None;
    }

    // 指定了就用指定的
    if !model_id.trim().is_empty() {
        if let Some((pname, mid)) = model_id.split_once('/') {
            if let Some(pcfg) = provs.get(pname) {
                if let Some(m) = pcfg.models.iter().find(|m| m.id == mid) {
                    return Some((pname.to_string(), pcfg.clone(), m.clone()));
                }
            }
        }
    }

    // 没指定或找不到：挑第一个有模型的
    let mut names: Vec<_> = provs.keys().cloned().collect();
    names.sort();
    for n in names {
        let pcfg = provs.get(&n)?;
        if let Some(m) = pcfg.models.first() {
            return Some((n, pcfg.clone(), m.clone()));
        }
    }
    None
}

/// 默认模型的显示名，给 UI 在没有指定时显示。
pub fn default_label() -> String {
    resolve("")
        .map(|(_, _, m)| if m.name.is_empty() { m.id } else { m.name })
        .unwrap_or_else(|| "未配置".into())
}
