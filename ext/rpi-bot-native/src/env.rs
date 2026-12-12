//! Bash 沙箱执行环境：Phase 2 收尾项（architecture.md §6.1、§11 Phase 2 的
//! 「`env.rs`：macOS `sandbox-exec` / Linux `bwrap` 沙箱 `ExecutionEnv`」）。
//!
//! 包装 `OsExecutionEnv`：
//! - `FileSystem` 全部原样委托 —— read/write/edit 工具的行为一点不变
//!   （写文件走 Rust 侧工具，本来就被 workspace 审批围栏管着）。
//! - `Shell::exec` / `exec_streamed` 把命令包进写围栏：整个 bash 进程树
//!   只能写 workspace、系统临时目录和 `~/.rpi-bot`（读不受限、网络不受限）。
//!
//! 可写根可用 `RPI_BOT_SANDBOX_RW`（冒号分隔）追加；`RPI_BOT_SANDBOX=off`
//! 或机器上没有 sandbox-exec / bwrap 时退回直接执行，审批逻辑不受影响。
//!
//! 实现要点：不把 profile 拼进 shell 命令字符串（转义地狱），而是设置
//! `ShellExecOptions::shell = Some(ShellOverride)`，让底层按 argv 直接
//! spawn `sandbox-exec -p <profile> /bin/bash -c <command>`，命令原样作为
//! 最后一个 argv 传入，零转义。

use std::path::{Path, PathBuf};
use std::sync::Arc;

use async_trait::async_trait;
use tokio_util::sync::CancellationToken;

use rpi_tools::env::{AppendFile, ReadFile, ShellOverride};
use rpi_tools::{
    ExecutionEnv, FileContent, FileInfo, FileKind, FileSystem, Shell, ShellExecOptions,
    ShellOutput, WriterLease,
};
use rpi_tools::error::{ExecutionError, FileError};

/// 沙箱的落点。
#[derive(Debug, Clone, PartialEq, Eq)]
enum SandboxMode {
    /// 机器上有 sandbox-exec（macOS）。
    Macos(PathBuf),
    /// 机器上有 bwrap（Linux）。
    Linux(PathBuf),
    /// 关闭（开关设了 off，或找不到沙箱工具）：命令直接跑。
    Off,
}

/// bash 写围栏沙箱。构造一次，工具装配时作为 `Arc<dyn ExecutionEnv>` 传进去。
pub struct SandboxedExecutionEnv {
    inner: Arc<dyn ExecutionEnv>,
    /// 可写的工作区根（同时是环境 cwd）。
    workspace: PathBuf,
    mode: SandboxMode,
}

impl SandboxedExecutionEnv {
    /// 包装一个真实 env。workspace 取 `inner.cwd()`。
    pub fn new(inner: Arc<dyn ExecutionEnv>) -> Self {
        let workspace = inner.cwd().to_path_buf();
        let mode = Self::detect();
        Self { inner, workspace, mode }
    }

    /// 这个实例会不会真正包命令。
    pub fn active(&self) -> bool {
        self.mode != SandboxMode::Off
    }

    /// 全局开关状态（构造 env 之前也能问，给系统提示词用）。
    pub fn globally_active() -> bool {
        Self::detect() != SandboxMode::Off
    }

    fn detect() -> SandboxMode {
        let off = std::env::var("RPI_BOT_SANDBOX").ok();
        let macos = if cfg!(target_os = "macos") && Path::new("/usr/bin/sandbox-exec").is_file() {
            Some(PathBuf::from("/usr/bin/sandbox-exec"))
        } else {
            None
        };
        let linux = if cfg!(target_os = "linux") { find_bwrap() } else { None };
        Self::choose(off.as_deref(), macos, linux)
    }

    /// 纯决策，便于测试：off 开关最优先，其次 macOS，其次 Linux。
    fn choose(off: Option<&str>, macos: Option<PathBuf>, linux: Option<PathBuf>) -> SandboxMode {
        if off == Some("off") {
            return SandboxMode::Off;
        }
        if let Some(p) = macos {
            return SandboxMode::Macos(p);
        }
        if let Some(p) = linux {
            return SandboxMode::Linux(p);
        }
        SandboxMode::Off
    }

    /// 把沙箱前缀塞进 `options.shell`。调用方已经指定解释器（如 PowerShell
    /// 工具）时不动它；沙箱关闭时也不动。
    fn apply_sandbox(&self, options: &mut ShellExecOptions<'_>) {
        if options.shell.is_some() || !self.active() {
            return;
        }
        let roots = allowed_roots(&self.workspace);
        let (program, mut prefix) = match &self.mode {
            SandboxMode::Macos(p) => (p.clone(), vec!["-p".into(), sandbox_profile(&roots)]),
            SandboxMode::Linux(p) => (p.clone(), bwrap_argv(&roots)),
            SandboxMode::Off => return,
        };
        // 与 OsExecutionEnv 的 bash 发现保持一致：/bin/bash 优先。
        let bash = if Path::new("/bin/bash").is_file() { "/bin/bash" } else { "bash" };
        prefix.push(bash.to_string());
        prefix.push("-c".into());
        options.shell = Some(ShellOverride { program, args: prefix });
    }
}

/// Linux 上找 bwrap，找不到就不包（与 macOS 缺工具的行为一致）。
fn find_bwrap() -> Option<PathBuf> {
    ["/usr/bin/bwrap", "/usr/local/bin/bwrap", "/snap/bin/bwrap"]
        .iter()
        .map(PathBuf::from)
        .find(|p| p.is_file())
}

/// 沙箱允许写入的根：workspace、系统临时目录、应用自己的状态目录，
/// 外加 `RPI_BOT_SANDBOX_RW` 里用户追加的根。
fn allowed_roots(workspace: &Path) -> Vec<PathBuf> {
    let mut roots = vec![
        workspace.to_path_buf(),
        std::env::temp_dir(),
        PathBuf::from("/private/var/folders"),
        PathBuf::from("/tmp"),
        PathBuf::from("/private/tmp"),
    ];
    if let Some(home) = std::env::var_os("HOME") {
        roots.push(PathBuf::from(home).join(".rpi-bot"));
    }
    if let Ok(extra) = std::env::var("RPI_BOT_SANDBOX_RW") {
        for p in extra.split(':') {
            let p = p.trim();
            if !p.is_empty() {
                roots.push(PathBuf::from(p));
            }
        }
    }
    roots
}

/// macOS sandbox-exec 的 profile：默认全放行，只把 `file-write*` 收进
/// 白名单根。写围栏，不是读围栏——模型需要读系统里的工具链和文档。
fn sandbox_profile(roots: &[PathBuf]) -> String {
    let mut p = String::from("(version 1)\n(allow default)\n(deny file-write*)\n(allow file-write*");
    for r in roots {
        let s = r.to_string_lossy();
        if s.is_empty() {
            continue;
        }
        p.push_str(&format!("\n  (subpath \"{s}\")"));
    }
    // 2>/dev/null 是命令的常态写法，别让它变成一次莫名失败。
    p.push_str("\n  (literal \"/dev/null\")\n)");
    p
}

/// Linux bwrap 的参数：根目录只读挂载，白名单根可写。
fn bwrap_argv(roots: &[PathBuf]) -> Vec<String> {
    let mut a: Vec<String> = [
        "--ro-bind", "/", "/",
        "--dev", "/dev",
        "--proc", "/proc",
    ]
    .iter()
    .map(|s| (*s).to_string())
    .collect();
    for r in roots {
        let s = r.to_string_lossy().into_owned();
        a.push("--bind".into());
        a.push(s.clone());
        a.push(s);
    }
    a.push("--".into());
    a
}

#[async_trait]
impl FileSystem for SandboxedExecutionEnv {
    fn cwd(&self) -> &Path {
        self.inner.cwd()
    }

    fn native_file_path(&self, path: &str) -> Option<PathBuf> {
        self.inner.native_file_path(path)
    }

    async fn absolute_path(
        &self,
        path: &str,
        cancel: Option<&CancellationToken>,
    ) -> Result<PathBuf, FileError> {
        self.inner.absolute_path(path, cancel).await
    }

    async fn join_path(
        &self,
        parts: &[&str],
        cancel: Option<&CancellationToken>,
    ) -> Result<PathBuf, FileError> {
        self.inner.join_path(parts, cancel).await
    }

    async fn read_text_file(
        &self,
        path: &str,
        cancel: Option<&CancellationToken>,
    ) -> Result<String, FileError> {
        self.inner.read_text_file(path, cancel).await
    }

    async fn read_text_file_bounded(
        &self,
        path: &str,
        max_bytes: usize,
        cancel: Option<&CancellationToken>,
    ) -> Result<Option<String>, FileError> {
        self.inner.read_text_file_bounded(path, max_bytes, cancel).await
    }

    async fn read_text_lines(
        &self,
        path: &str,
        max_lines: Option<usize>,
        cancel: Option<&CancellationToken>,
    ) -> Result<Vec<String>, FileError> {
        self.inner.read_text_lines(path, max_lines, cancel).await
    }

    async fn read_binary_file(
        &self,
        path: &str,
        cancel: Option<&CancellationToken>,
    ) -> Result<Vec<u8>, FileError> {
        self.inner.read_binary_file(path, cancel).await
    }

    async fn write_file(
        &self,
        path: &str,
        content: FileContent,
        cancel: Option<&CancellationToken>,
    ) -> Result<(), FileError> {
        self.inner.write_file(path, content, cancel).await
    }

    async fn write_new_file(
        &self,
        path: &str,
        content: FileContent,
        cancel: Option<&CancellationToken>,
    ) -> Result<(), FileError> {
        self.inner.write_new_file(path, content, cancel).await
    }

    async fn append_file(
        &self,
        path: &str,
        content: FileContent,
        cancel: Option<&CancellationToken>,
    ) -> Result<(), FileError> {
        self.inner.append_file(path, content, cancel).await
    }

    async fn open_append_file(
        &self,
        path: &str,
    ) -> Result<Option<Box<dyn AppendFile>>, FileError> {
        self.inner.open_append_file(path).await
    }

    async fn try_acquire_writer_lease(
        &self,
        path: &str,
    ) -> Result<Option<Box<dyn WriterLease>>, FileError> {
        self.inner.try_acquire_writer_lease(path).await
    }

    async fn sync_file(
        &self,
        path: &str,
        data_only: bool,
        cancel: Option<&CancellationToken>,
    ) -> Result<(), FileError> {
        self.inner.sync_file(path, data_only, cancel).await
    }

    async fn sync_directory(
        &self,
        path: &str,
        cancel: Option<&CancellationToken>,
    ) -> Result<(), FileError> {
        self.inner.sync_directory(path, cancel).await
    }

    async fn sync_file_and_parent(
        &self,
        path: &str,
        cancel: Option<&CancellationToken>,
    ) -> Result<(), FileError> {
        self.inner.sync_file_and_parent(path, cancel).await
    }

    async fn open_read_file(
        &self,
        path: &str,
    ) -> Result<Option<Arc<dyn ReadFile>>, FileError> {
        self.inner.open_read_file(path).await
    }

    async fn truncate_file(
        &self,
        path: &str,
        len: u64,
        cancel: Option<&CancellationToken>,
    ) -> Result<(), FileError> {
        self.inner.truncate_file(path, len, cancel).await
    }

    async fn rename_file(
        &self,
        source: &str,
        dest: &str,
        cancel: Option<&CancellationToken>,
    ) -> Result<(), FileError> {
        self.inner.rename_file(source, dest, cancel).await
    }

    async fn file_info(
        &self,
        path: &str,
        cancel: Option<&CancellationToken>,
    ) -> Result<FileInfo, FileError> {
        self.inner.file_info(path, cancel).await
    }

    async fn list_dir(
        &self,
        path: &str,
        cancel: Option<&CancellationToken>,
    ) -> Result<Vec<FileInfo>, FileError> {
        self.inner.list_dir(path, cancel).await
    }

    async fn has_file_with_suffix(
        &self,
        path: &str,
        suffix: &str,
        cancel: Option<&CancellationToken>,
    ) -> Result<bool, FileError> {
        self.inner.has_file_with_suffix(path, suffix, cancel).await
    }

    async fn canonical_path(
        &self,
        path: &str,
        cancel: Option<&CancellationToken>,
    ) -> Result<PathBuf, FileError> {
        self.inner.canonical_path(path, cancel).await
    }

    async fn exists(&self, path: &str, cancel: Option<&CancellationToken>) -> Result<bool, FileError> {
        self.inner.exists(path, cancel).await
    }

    async fn create_dir(
        &self,
        path: &str,
        recursive: bool,
        cancel: Option<&CancellationToken>,
    ) -> Result<(), FileError> {
        self.inner.create_dir(path, recursive, cancel).await
    }

    async fn remove(
        &self,
        path: &str,
        recursive: bool,
        force: bool,
        cancel: Option<&CancellationToken>,
    ) -> Result<(), FileError> {
        self.inner.remove(path, recursive, force, cancel).await
    }

    async fn create_temp_dir(
        &self,
        prefix: Option<&str>,
        cancel: Option<&CancellationToken>,
    ) -> Result<PathBuf, FileError> {
        self.inner.create_temp_dir(prefix, cancel).await
    }

    async fn create_temp_file(
        &self,
        prefix: &str,
        suffix: &str,
        cancel: Option<&CancellationToken>,
    ) -> Result<PathBuf, FileError> {
        self.inner.create_temp_file(prefix, suffix, cancel).await
    }

    async fn cleanup(&self) {
        // cleanup 在 FileSystem 和 Shell 上重名，显式限定到 FileSystem。
        FileSystem::cleanup(self.inner.as_ref()).await
    }
}

#[async_trait]
impl Shell for SandboxedExecutionEnv {
    async fn exec<'a>(
        &'a self,
        command: &str,
        mut options: ShellExecOptions<'a>,
    ) -> Result<ShellOutput, ExecutionError> {
        self.apply_sandbox(&mut options);
        self.inner.exec(command, options).await
    }

    async fn exec_streamed<'a>(
        &'a self,
        command: &str,
        mut options: ShellExecOptions<'a>,
        output: tokio::sync::mpsc::Sender<String>,
    ) -> Result<i32, ExecutionError> {
        self.apply_sandbox(&mut options);
        self.inner.exec_streamed(command, options, output).await
    }

    async fn cleanup(&self) {
        FileSystem::cleanup(self).await
    }
}

#[async_trait]
impl ExecutionEnv for SandboxedExecutionEnv {}

#[cfg(test)]
mod tests {
    use super::*;

    fn roots(ws: &str) -> Vec<PathBuf> {
        vec![
            PathBuf::from(ws),
            PathBuf::from("/private/var/folders"),
            PathBuf::from("/tmp"),
        ]
    }

    #[test]
    fn profile_denies_writes_outside_allowed_roots() {
        let p = sandbox_profile(&roots("/Users/u/rpi-bot-workspace"));
        assert!(p.contains("(deny file-write*)"), "{p}");
        assert!(p.contains("(subpath \"/Users/u/rpi-bot-workspace\")"), "{p}");
        assert!(p.contains("(literal \"/dev/null\")"), "{p}");
    }

    #[test]
    fn bwrap_readonly_root_with_writable_roots() {
        let a = bwrap_argv(&roots("/home/u/ws"));
        assert_eq!(&a[0..3], &["--ro-bind".to_string(), "/".to_string(), "/".to_string()]);
        assert!(a.contains(&"--bind".to_string()));
        assert!(a.contains(&"/home/u/ws".to_string()));
        assert_eq!(a.last().unwrap(), "--");
    }

    #[test]
    fn choose_off_switch_beats_everything() {
        let m = SandboxedExecutionEnv::choose(
            Some("off"),
            Some(PathBuf::from("/usr/bin/sandbox-exec")),
            None,
        );
        assert_eq!(m, SandboxMode::Off);
    }

    #[test]
    fn choose_missing_tools_means_off() {
        assert_eq!(SandboxedExecutionEnv::choose(None, None, None), SandboxMode::Off);
    }

    #[test]
    fn choose_prefers_macos_then_linux() {
        assert_eq!(
            SandboxedExecutionEnv::choose(None, Some(PathBuf::from("/s")), Some(PathBuf::from("/b"))),
            SandboxMode::Macos(PathBuf::from("/s"))
        );
        assert_eq!(
            SandboxedExecutionEnv::choose(None, None, Some(PathBuf::from("/b"))),
            SandboxMode::Linux(PathBuf::from("/b"))
        );
    }

    /// 真跑一条沙箱里的命令：workspace 内写成功，HOME 下写被拒。
    /// 没有 sandbox-exec 的机器直接跳过。
    ///
    /// 刻意不用 tempfile：它的 Drop 要删目录，而本会话的 shell 对 unlink
    /// 有限制；测试目录留在 /var/folders 里让系统自己清。
    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn sandboxed_bash_writes_inside_workspace_and_denies_outside() {
        let ws = std::env::temp_dir().join(format!("rpi-sandbox-test-{}", std::process::id()));
        std::fs::create_dir_all(&ws).expect("create test workspace");
        let env = SandboxedExecutionEnv::new(Arc::new(rpi_tools::OsExecutionEnv::with_cwd(
            ws.clone(),
        )));
        if !env.active() {
            return;
        }

        let ok = env
            .exec("echo hi > inside.txt && cat inside.txt", ShellExecOptions::default())
            .await
            .expect("exec inside");
        // 已经跑在某个沙箱里的进程（比如受限的 CI/工具会话）无法再嵌套
        // sandbox-exec（报 sandbox_apply: Operation not permitted）。这不是
        // 实现的问题，跳过断言；真实环境（用户终端）会走完整验证。
        if ok.stderr.contains("sandbox_apply") {
            eprintln!("跳过嵌套沙箱环境：{}", ok.stderr.trim());
            return;
        }
        assert_eq!(ok.exit_code, 0, "stderr: {}", ok.stderr);
        assert_eq!(ok.stdout.trim(), "hi");
        assert!(ws.join("inside.txt").exists(), "workspace 内写入应成功");

        let denied = env
            .exec("echo x > \"$HOME/rpi-sandbox-should-deny.txt\"", ShellExecOptions::default())
            .await
            .expect("exec outside");
        assert_ne!(denied.exit_code, 0, "workspace 外写入必须被沙箱拒绝");
    }
}
