//! Home-directory resolution generally: USERPROFILE-first `home_dir`, plus
//! grok-home (`$GROK_HOME` or `<home>/.grok`). Shared by `xai-grok-config`
//! and `xai-fast-worktree`.
//!
//! Which function to call:
//! - [`grok_home`]: the usual choice, a cached, created path to build on.
//! - [`user_grok_home`]: `None` instead of a cwd fallback when no home resolves.
//! - [`default_grok_home`]: the `<home>/.grok` default, ignoring `$GROK_HOME`, so callers can detect an override.
//! - [`resolve_grok_home`]: a fresh, uncached resolve.
//! - [`resolve_grok_home_with_source`]: [`resolve_grok_home`] plus where the path came from.
//! - [`home_dir`]: the home directory itself, for sibling dot dirs (`~/.claude`, `~/.agents`, ...).
//!
//! TODO: collapse these getters by threading the path through config as an
//! explicit value.

#![deny(clippy::indexing_slicing)]

use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

/// 品牌标识的唯一真相源。
///
/// rebrand 时**只改这里**：二进制名、显示名、环境变量前缀、home 目录名。
/// 其余 crate 一律引用本模块，不要在新代码里再写字面量 `"oaw"` / `".oaw"`。
///
/// 内部 crate 命名空间（`xai-*`）刻意不改：它们对终端用户不可见，
/// 改名会制造 2000+ 文件 diff 并让上游同步全部冲突。
pub mod brand {
    /// 二进制名，同时用作 clap 的 `name`（决定 `--help` 的 usage 行）。
    pub const CLI_NAME: &str = "oaw";
    /// 人类可读产品名（`--help` 的 about、状态栏、窗口标题）。
    pub const DISPLAY_NAME: &str = "OpenAWork CLI";
    /// 环境变量前缀：`OAW_HOME`、`OAW_CONFIG`、`OAW_AUTH_PATH` …
    pub const ENV_PREFIX: &str = "OAW";
    /// `<home>/<HOME_DIR_NAME>`：默认用户数据目录。
    pub const HOME_DIR_NAME: &str = ".oaw";
    /// 系统级配置目录名：`/etc/<SYSTEM_DIR_NAME>`。
    pub const SYSTEM_DIR_NAME: &str = "oaw";
    /// 过渡期兼容：仍接受 `GROK_*` 环境变量与 `~/.grok`。下个大版本删除。
    pub const LEGACY_ENV_PREFIX: &str = "GROK";
}

/// 读取品牌环境变量：`OAW_<suffix>` 优先，回退 `GROK_<suffix>`（过渡期兼容）。
///
/// 空字符串视为未设置 —— 否则 `OAW_HOME=` 会把 home 解析成空路径而不是回退。
pub fn brand_env_os(suffix: &str) -> Option<std::ffi::OsString> {
    for prefix in [brand::ENV_PREFIX, brand::LEGACY_ENV_PREFIX] {
        if let Some(value) = std::env::var_os(format!("{prefix}_{suffix}")) {
            if !value.is_empty() {
                return Some(value);
            }
        }
    }
    None
}

/// Where a resolved grok home came from, so "why did grok pick this
/// directory?" is answerable in diagnostics without re-reading the
/// environment at the asking site.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GrokHomeSource {
    /// A non-empty `$GROK_HOME` override.
    EnvOverride,
    /// `<home>/.grok` derived from the home directory.
    HomeDefault,
}

/// The user's home directory via [`std::env::home_dir`]: `HOME` on Unix, `USERPROFILE` on Windows.
/// Not `dirs::home_dir()`: on Windows `dirs` ignores a redirected `USERPROFILE`.
/// Every home-anchored path must come from this one function.
#[allow(deprecated, clippy::disallowed_methods)] // the one sanctioned std::env::home_dir call
pub fn home_dir() -> Option<PathBuf> {
    std::env::home_dir()
}

/// `<home>/.grok`, canonicalized via `dunce` (not `std::fs::canonicalize`,
/// which yields Windows `\\?\` verbatim paths).
fn grok_home_in(home: &Path) -> PathBuf {
    dunce::canonicalize(home)
        .unwrap_or_else(|_| home.to_path_buf())
        .join(brand::HOME_DIR_NAME)
}

/// `$GROK_HOME` verbatim when non-empty, else `<home>/.grok`.
/// Used as-is (not canonicalized) so literal prefix checks and symlink guards still see original components.
fn resolve_grok_home_from(
    grok_home_env: Option<&OsStr>,
    os_home: Option<&Path>,
) -> Option<(PathBuf, GrokHomeSource)> {
    if let Some(env) = grok_home_env.filter(|env| !env.is_empty()) {
        return Some((PathBuf::from(env), GrokHomeSource::EnvOverride));
    }
    os_home.map(|home| (grok_home_in(home), GrokHomeSource::HomeDefault))
}

/// Resolve the grok home from the environment (fresh, no cache); `None` if neither resolves.
pub fn resolve_grok_home() -> Option<PathBuf> {
    resolve_grok_home_with_source().map(|(home, _)| home)
}

/// [`resolve_grok_home`] plus the [`GrokHomeSource`] the path came from.
pub fn resolve_grok_home_with_source() -> Option<(PathBuf, GrokHomeSource)> {
    let env_home = brand_env_os("HOME");
    resolve_grok_home_from(env_home.as_deref(), home_dir().as_deref())
}

/// The default `<home>/.grok`, used when `$GROK_HOME` is unset.
pub fn default_grok_home() -> PathBuf {
    grok_home_in(&home_dir().unwrap_or_else(|| PathBuf::from(".")))
}

/// The grok home, created if missing and cached for the process; falls back to
/// [`default_grok_home`] when neither `$GROK_HOME` nor a home resolves.
pub fn grok_home() -> PathBuf {
    static GROK_HOME: OnceLock<PathBuf> = OnceLock::new();
    GROK_HOME
        .get_or_init(|| {
            let home = resolve_grok_home().unwrap_or_else(default_grok_home);
            if let Err(err) = std::fs::create_dir_all(&home) {
                tracing::warn!(path = %home.display(), %err, "failed to create grok home");
            }
            home
        })
        .clone()
}

/// Like [`grok_home`], but `None` when no home resolves (no cwd fallback).
pub fn user_grok_home() -> Option<PathBuf> {
    resolve_grok_home().is_some().then(grok_home)
}

#[cfg(test)]
mod tests {
    use super::*;
    use pretty_assertions::assert_eq;
    use std::ffi::OsString;

    #[test]
    fn env_wins_over_os_home() {
        let resolved =
            resolve_grok_home_from(Some(OsStr::new("/custom/home")), Some(Path::new("/home/u")));
        assert_eq!(
            resolved,
            Some((PathBuf::from("/custom/home"), GrokHomeSource::EnvOverride))
        );
    }

    #[test]
    fn env_used_verbatim_even_when_it_exists() {
        // A real, existing dir whose canonical form differs (macOS symlinks
        // `/var` -> `/private/var`): the env value must come back unchanged.
        let tmp = tempfile::tempdir().unwrap();
        let resolved = resolve_grok_home_from(Some(tmp.path().as_os_str()), None);
        assert_eq!(
            resolved,
            Some((tmp.path().to_path_buf(), GrokHomeSource::EnvOverride))
        );
    }

    #[test]
    fn empty_env_falls_through_to_os_home() {
        let tmp = tempfile::tempdir().unwrap();
        let resolved = resolve_grok_home_from(Some(&OsString::new()), Some(tmp.path()));
        assert_eq!(
            resolved,
            Some((
                dunce::canonicalize(tmp.path()).unwrap().join(brand::HOME_DIR_NAME),
                GrokHomeSource::HomeDefault
            ))
        );
    }

    #[test]
    fn default_grok_home_has_no_verbatim_prefix() {
        // The reason we canonicalize via dunce: std::fs::canonicalize yields
        // `\\?\` verbatim paths on Windows that break git and byte-exact
        // comparisons. No-op assertion on Unix.
        let home = default_grok_home();
        assert!(!home.to_string_lossy().starts_with(r"\\?\"));
        assert!(home.ends_with(brand::HOME_DIR_NAME));
    }

    #[test]
    fn none_when_nothing_resolves() {
        assert_eq!(
            resolve_grok_home_from(/* grok_home_env */ None, /* os_home */ None),
            None
        );
    }
}
