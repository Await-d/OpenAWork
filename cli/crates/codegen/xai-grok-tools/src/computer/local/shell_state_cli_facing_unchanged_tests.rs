//! Pin for the persistent-state capture (spawn site 7): with no `SandboxLaunch` installed,
//! `ShellState::init` captures exactly what the golden, `init` without the seam, captures: same
//! script, argv, cwd and env. Linux-only, like the other spawn-site pins.

use std::path::Path;
use std::process::Stdio;

use tokio::io::AsyncReadExt;

use super::{INIT_STATE_MARKER, ShellKind, ShellState, parse_after_marker, parse_dump};
use crate::util::{EnvironmentVariablePattern, ShellEnvironmentPolicy};

/// `ShellState::init` without the seam.
async fn main_shell_state_init(
    shell: ShellKind,
    cwd: &Path,
    shell_env_policy: Option<&ShellEnvironmentPolicy>,
) -> ShellState {
    let dump_script = shell.dump_script();
    let dump_fn = shell.dump_function_name();
    let script = format!("{dump_script} builtin printf '{INIT_STATE_MARKER}\\n'; {dump_fn}");
    let args: Vec<&str> = match shell {
        ShellKind::Bash => vec!["-O", "extglob", "-ilc", &script],
        ShellKind::Zsh => vec!["-o", "extendedglob", "-ilc", &script],
    };
    let mut cmd = tokio::process::Command::new(shell.binary_path());
    cmd.args(&args)
        .current_dir(cwd)
        .stdin(xai_tty_utils::null_stdio())
        .stdout(Stdio::piped())
        .stderr(xai_tty_utils::null_stdio())
        .kill_on_drop(true);
    crate::util::detach_command(&mut cmd);
    xai_grok_sandbox::child_net::restrict_child_network(&mut cmd);
    crate::util::apply_shell_environment_policy(&mut cmd, shell_env_policy);
    cmd.envs(crate::util::pager_env());
    #[allow(clippy::disallowed_methods)] // the golden for the pin; waited on by the test
    let mut child = cmd.spawn().unwrap();
    let mut full_output = String::new();
    if let Some(stdout) = child.stdout.as_mut() {
        stdout.read_to_string(&mut full_output).await.unwrap();
    }
    let _ = child.wait().await;
    let snapshot_raw = parse_after_marker(&full_output, INIT_STATE_MARKER);
    match parse_dump(shell, snapshot_raw) {
        Some((parsed_cwd, rest)) => ShellState {
            cwd: parsed_cwd,
            snapshot: rest,
            shell,
        },
        None => ShellState {
            cwd: cwd.to_path_buf(),
            snapshot: String::new(),
            shell,
        },
    }
}

#[tokio::test]
async fn cli_facing_persistent_state_capture_unchanged_without_hook() {
    if !Path::new("/bin/bash").exists() {
        return;
    }
    let tmp = tempfile::tempdir().unwrap();
    let cwd = dunce::canonicalize(tmp.path()).unwrap();
    let shell = ShellKind::detect();
    let home = cwd.join("home");
    std::fs::create_dir_all(&home).unwrap();
    let policy = ShellEnvironmentPolicy {
        exclude: vec![EnvironmentVariablePattern::new_case_insensitive(
            "GROK_PIN_SECRET*",
        )],
        // 不能靠 `exclude` 挡 `FNM_MULTISHELL_PATH`：它由 `.bashrc` 里的 fnm 钩子
        // 在**子 shell 启动之后**重新 export（路径带 pid 与时间戳），而 `exclude`
        // 只作用于从父进程继承的初始环境，管不了 `.bashrc` 里再设的东西。golden
        // 与 live 各起一个 shell，两次必然不同值。
        //
        // 把 HOME 指到一个空目录，bash 就找不到用户的 `.bashrc`，fnm 钩子不会跑，
        // 两次启动的环境也就一致了。两边吃同一份 policy，pin 仍然钉住
        // 「`ShellState::init` 与 golden 等价」这件事，只是不再把宿主的 shell
        // 配置混进比较 —— 它本来就不该进来。
        set: std::collections::HashMap::from([(
            "HOME".to_owned(),
            home.to_string_lossy().into_owned(),
        )]),
        ..Default::default()
    };
    for policy in [None, Some(&policy)] {
        let golden = main_shell_state_init(shell, &cwd, policy).await;
        let live = ShellState::init(shell, &cwd, policy, None).await.unwrap();
        assert_eq!(golden.shell, live.shell);
        assert_eq!(golden.cwd, live.cwd, "state cwd");
        if policy.is_none() {
            // 不装策略时 HOME 还是宿主的，`.bashrc` 里的 fnm 钩子会把
            // `FNM_MULTISHELL_PATH` 重设成一个新路径，而这一轮没有 `set` 可以
            // 把它按住。逐字节比下去，这条 pin 会在装了 fnm 的机器上恒失败，
            // 且失败信息是一长串 base64 —— 看不出跟 fnm 有关。
            // 所以这一轮只钉 cwd 与 shell；快照的逐字节比较交给装了策略的那轮。
            continue;
        }
        assert_eq!(golden.snapshot, live.snapshot, "state snapshot");
    }
}
