//! 项目：一个目录，Bot 在里面干活。
//!
//! 之前工作目录是写死的（`RPI_BOT_WORKSPACE` 或 `~/rpi-bot-workspace`）。
//! 现在可以管一组项目：每个项目是一个目录，选中哪个，Bot 就在哪个目录里
//! 读写文件、跑命令（沙箱可写根、审批的 workspace 围栏也都跟着它）。
//!
//! 清单存在 `~/.rpi-bot/projects.json`：
//!
//! ```json
//! { "current": "rpi-bot", "projects": [{ "id": "rpi-bot", "name": "rpi-bot", "path": "/Users/x/www/rpi-bot", "last_opened_ms": 0 }] }
//! ```
//!
//! 首次使用时把原来那个工作目录建成「默认项目」，所以升级后行为不变、
//! 旧会话仍在原处。会话本身按项目分开存（`runtime::sessions_root`）。

use std::path::{Path, PathBuf};

use nsh_core::prelude::*;
use serde::{Deserialize, Serialize};

/// 一个项目。
#[derive(Debug, Clone, Serialize, Deserialize, JsObject)]
pub struct Project {
    /// 稳定 id，由名字派生并去重。
    pub id: String,
    /// 显示名，默认取目录名。
    pub name: String,
    /// 目录的绝对路径（已规范化）。
    pub path: String,
    /// 最近一次打开的毫秒时间戳，界面用它排序。
    pub last_opened_ms: i64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct Catalog {
    /// 当前项目的 id。空表示用清单里的第一个。
    #[serde(default)]
    current: String,
    #[serde(default)]
    projects: Vec<Project>,
}

fn home() -> PathBuf {
    PathBuf::from(std::env::var("HOME").unwrap_or_else(|_| ".".into()))
}

fn store_path() -> PathBuf {
    home().join(".rpi-bot").join("projects.json")
}

/// 第一次启动时的默认项目目录：沿用原来的工作目录。
fn default_root() -> PathBuf {
    if let Ok(p) = std::env::var("RPI_BOT_WORKSPACE") {
        let p = p.trim();
        if !p.is_empty() {
            return PathBuf::from(p);
        }
    }
    home().join("rpi-bot-workspace")
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn read_catalog() -> Catalog {
    let path = store_path();
    let raw = match std::fs::read_to_string(&path) {
        Ok(raw) => raw,
        Err(_) => return Catalog::default(),
    };
    serde_json::from_str::<Catalog>(&raw).unwrap_or_default()
}

fn write_catalog(catalog: &Catalog) -> Result<(), String> {
    let path = store_path();
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("创建目录失败：{e}"))?;
    }
    let raw = serde_json::to_string_pretty(catalog).map_err(|e| format!("序列化失败：{e}"))?;
    std::fs::write(&path, raw).map_err(|e| format!("写入失败：{e}"))
}

/// 把 `~` 展开成家目录。项目路径基本都这么写，比要求绝对路径友好。
fn expand(path: &str) -> PathBuf {
    let p = path.trim();
    if p == "~" {
        return home();
    }
    if let Some(rest) = p.strip_prefix("~/") {
        return home().join(rest);
    }
    PathBuf::from(p)
}

/// 目录名，用作默认的项目名。
fn dir_name(path: &Path) -> String {
    path.file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .filter(|n| !n.is_empty())
        .unwrap_or_else(|| path.to_string_lossy().into_owned())
}

fn slug(name: &str) -> String {
    let mut out = String::new();
    for c in name.chars() {
        if c.is_ascii_alphanumeric() {
            out.push(c.to_ascii_lowercase());
        } else if c.is_alphanumeric() {
            out.push(c);
        } else if !out.ends_with('-') {
            out.push('-');
        }
    }
    let trimmed = out.trim_matches('-').to_string();
    if trimmed.is_empty() {
        "project".into()
    } else {
        trimmed
    }
}

/// 校验并规范化一个目录：必须存在、是目录。
fn validate_dir(path: &str) -> Result<(String, String), String> {
    let p = expand(path);
    if p.as_os_str().is_empty() {
        return Err("路径不能为空".into());
    }
    if !p.exists() {
        return Err(format!("目录不存在：{}", p.display()));
    }
    if !p.is_dir() {
        return Err(format!("不是目录：{}", p.display()));
    }
    let canonical = std::fs::canonicalize(&p)
        .map_err(|e| format!("读不到这个目录（{}）：{e}", p.display()))?;
    Ok((
        canonical.to_string_lossy().into_owned(),
        dir_name(&canonical),
    ))
}

/// 确保清单里至少有一个项目：没有就把默认工作目录建出来。
fn seeded(mut catalog: Catalog) -> Catalog {
    if !catalog.projects.is_empty() {
        return catalog;
    }
    let root = default_root();
    let _ = std::fs::create_dir_all(&root);
    let (path, name) = match validate_dir(&root.to_string_lossy()) {
        Ok(x) => x,
        Err(_) => (root.to_string_lossy().into_owned(), "默认项目".to_string()),
    };
    catalog.projects.push(Project {
        id: slug(&name),
        name,
        path,
        last_opened_ms: now_ms(),
    });
    catalog.current = catalog.projects[0].id.clone();
    catalog
}

/// 全部项目，最近打开的在前。
pub fn list() -> Vec<Project> {
    let catalog = seeded(read_catalog());
    // 第一次（或清单为空）把种子写回去，界面下次看到的才稳定。
    if read_catalog().projects.is_empty() {
        let _ = write_catalog(&catalog);
    }
    let mut out = catalog.projects;
    out.sort_by(|a, b| b.last_opened_ms.cmp(&a.last_opened_ms).then(a.name.cmp(&b.name)));
    out
}

/// 当前项目 id。
pub fn current_id() -> String {
    let catalog = seeded(read_catalog());
    if !catalog.current.is_empty() {
        return catalog.current;
    }
    catalog
        .projects
        .first()
        .map(|p| p.id.clone())
        .unwrap_or_default()
}

/// 当前项目。清单总是有至少一个项目，所以理论上不会返回 None。
pub fn current() -> Option<Project> {
    let catalog = seeded(read_catalog());
    let id = current_id();
    catalog.projects.into_iter().find(|p| p.id == id)
}

/// 当前项目的工作目录。目录被删了也照样返回（工具会报「工作目录不存在」），
/// 免得悄悄地跑到别的地方去。
pub fn current_root() -> PathBuf {
    match current() {
        Some(p) => PathBuf::from(p.path),
        None => default_root(),
    }
}

/// 加一个项目。同一个目录不会重复加，重复时把名字改成新给的。
pub fn add(name: String, path: String, open: bool) -> Result<Project, String> {
    let (path, dir) = validate_dir(&path)?;
    let name = {
        let n = name.trim();
        if n.is_empty() {
            dir
        } else {
            n.to_string()
        }
    };
    let mut catalog = seeded(read_catalog());

    if let Some(existing) = catalog.projects.iter_mut().find(|p| p.path == path) {
        existing.name = name;
        if open {
            existing.last_opened_ms = now_ms();
            catalog.current = existing.id.clone();
        }
        let out = existing.clone();
        write_catalog(&catalog)?;
        return Ok(out);
    }

    let base = slug(&name);
    let mut id = base.clone();
    let mut n = 2;
    while catalog.projects.iter().any(|p| p.id == id) {
        id = format!("{base}-{n}");
        n += 1;
    }
    let project = Project {
        id,
        name,
        path,
        last_opened_ms: now_ms(),
    };
    catalog.projects.push(project.clone());
    if catalog.current.is_empty() || open {
        catalog.current = project.id.clone();
    }
    write_catalog(&catalog)?;
    Ok(project)
}

/// 切到一个项目。返回切换后的项目。
pub fn open(id: String) -> Result<Project, String> {
    let mut catalog = seeded(read_catalog());
    let project = catalog
        .projects
        .iter_mut()
        .find(|p| p.id == id)
        .ok_or_else(|| format!("没有这个项目：{id}"))?;
    // 目录被删了就别切过去：工具会在一个不存在的地方干活。
    if !Path::new(&project.path).is_dir() {
        return Err(format!("项目目录不在了：{}", project.path));
    }
    project.last_opened_ms = now_ms();
    let out = project.clone();
    catalog.current = out.id.clone();
    write_catalog(&catalog)?;
    Ok(out)
}

/// 改项目名。
pub fn rename(id: String, name: String) -> Result<Project, String> {
    let name = name.trim();
    if name.is_empty() {
        return Err("名字不能为空".into());
    }
    let mut catalog = seeded(read_catalog());
    let project = catalog
        .projects
        .iter_mut()
        .find(|p| p.id == id)
        .ok_or_else(|| format!("没有这个项目：{id}"))?;
    project.name = name.to_string();
    let out = project.clone();
    write_catalog(&catalog)?;
    Ok(out)
}

/// 移除一个项目。当前项目、以及最后一个项目不能移除。
pub fn remove(id: String) -> Result<(), String> {
    let mut catalog = seeded(read_catalog());
    if catalog.current == id {
        return Err("这是当前项目：先切到别的项目再移除".into());
    }
    if catalog.projects.len() <= 1 {
        return Err("至少保留一个项目".into());
    }
    let before = catalog.projects.len();
    catalog.projects.retain(|p| p.id != id);
    if catalog.projects.len() == before {
        return Err(format!("没有这个项目：{id}"));
    }
    write_catalog(&catalog)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn unique(prefix: &str) -> PathBuf {
        let p = std::env::temp_dir().join(format!("{prefix}-{}-{}", std::process::id(), now_ms()));
        std::fs::create_dir_all(&p).unwrap();
        p
    }

    #[test]
    fn slug_and_names() {
        assert_eq!(slug("My Project"), "my-project");
        assert_eq!(slug("  "), "project");
        assert_eq!(slug("中文项目"), "中文项目");
        assert_eq!(dir_name(Path::new("/a/b/rpi-bot")), "rpi-bot");
    }

    #[test]
    fn expand_tilde() {
        let home = super::home();
        assert_eq!(expand("~"), home);
        assert_eq!(expand("~/x"), home.join("x"));
        assert_eq!(expand("/abs"), PathBuf::from("/abs"));
    }

    #[test]
    fn validate_dir_rules() {
        let dir = unique("rpi-project-validate");
        let (path, name) = validate_dir(&dir.to_string_lossy()).unwrap();
        assert!(Path::new(&path).is_absolute());
        assert!(name.starts_with("rpi-project-validate"));

        assert!(validate_dir("/definitely/not/here").is_err());
        let file = dir.join("a.txt");
        std::fs::write(&file, b"x").unwrap();
        assert!(validate_dir(&file.to_string_lossy()).unwrap_err().contains("不是目录"));
        assert!(validate_dir("   ").is_err());
    }

    #[test]
    fn catalog_round_trip_and_rules() {
        // 直接测清单的纯规则：用临时目录里的文件，不动用户的 projects.json。
        let dir_a = unique("rpi-proj-a");
        let dir_b = unique("rpi-proj-b");
        let (pa, _) = validate_dir(&dir_a.to_string_lossy()).unwrap();
        let (pb, _) = validate_dir(&dir_b.to_string_lossy()).unwrap();

        let mut catalog = Catalog::default();
        catalog.projects.push(Project {
            id: "a".into(),
            name: "A".into(),
            path: pa.clone(),
            last_opened_ms: 1,
        });
        catalog.projects.push(Project {
            id: "b".into(),
            name: "B".into(),
            path: pb.clone(),
            last_opened_ms: 2,
        });
        catalog.current = "a".into();
        let text = serde_json::to_string(&catalog).unwrap();
        let back: Catalog = serde_json::from_str(&text).unwrap();
        assert_eq!(back.projects.len(), 2);
        assert_eq!(back.current, "a");

        // 旧清单没有 current 字段也能读。
        let legacy: Catalog = serde_json::from_str(r#"{"projects":[]}"#).unwrap();
        assert_eq!(legacy.current, "");
    }

    #[test]
    fn seeded_always_has_a_project() {
        let catalog = seeded(Catalog::default());
        assert_eq!(catalog.projects.len(), 1);
        assert!(!catalog.current.is_empty());
        assert_eq!(catalog.projects[0].id, catalog.current);
        // 已经有项目就不动它。
        let again = seeded(catalog.clone());
        assert_eq!(again.projects.len(), 1);
    }
}
