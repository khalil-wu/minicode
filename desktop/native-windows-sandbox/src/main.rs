use anyhow::Result;
use anyhow::Context;
use anyhow::bail;
use codex_windows_sandbox::WindowsSandboxProvisioningSettings;
use codex_windows_sandbox::run_elevated_provisioning_setup;
use codex_windows_sandbox::run_windows_sandbox_wrapper_main;
use codex_windows_sandbox::current_setup_user;
use codex_windows_sandbox::windows_sandbox_owner_identity;
use codex_windows_sandbox::windows_sandbox_owner_resources;
use codex_windows_sandbox::bind_windows_sandbox_owner;
use codex_windows_sandbox::clean_up_packaged_windows_sandbox;
use std::path::Path;
use std::fs::File;
use std::io::{Read, Write};
use std::os::windows::io::{FromRawHandle, RawHandle};
use std::sync::Arc;
use std::collections::HashMap;
use std::path::PathBuf;
use codex_protocol::config_types::WindowsSandboxLevel;
use codex_protocol::models::PermissionProfile;
use codex_utils_absolute_path::AbsolutePathBuf;

mod desktop_pty;
mod environment_transport;

#[cfg(test)]
use codex_windows_sandbox::{OwnerIdentity, sandbox_dir, sandbox_bin_dir, sandbox_secrets_dir};
#[cfg(test)]
use sha2::{Digest, Sha256};
#[cfg(test)]
use windows_sys::core::GUID;
#[cfg(test)]
#[path = "../owner_identity_tests.rs"]
mod tests;

fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.first().is_some_and(|arg| arg == "--desktop-pty") {
        return desktop_pty::run(&args[1..]);
    }
    if let [flag, request] = args.as_slice()
        && (flag == "--launch-restricted-windows-sandbox" || flag == "--launch-elevated-windows-sandbox")
    {
        let level = if flag == "--launch-elevated-windows-sandbox" {
            WindowsSandboxLevel::Elevated
        } else {
            WindowsSandboxLevel::RestrictedToken
        };
        if request == environment_transport::LAUNCH_PAYLOAD_ENV_ARG {
            let payload = environment_transport::decode(std::env::vars_os())?;
            return run_sandbox_launcher(&payload, level);
        }
        return run_sandbox_launcher(request, level);
    }
    if args.first().is_some_and(|arg| arg == "--run-as-pty") {
        return run_pty(&args[1..]);
    }
    if args.first().is_some_and(|arg| arg == "--run-as-windows-sandbox") {
        run_windows_sandbox_wrapper_main();
    }
    match args.as_slice() {
        [flag] if flag == "--version" => {
            println!("minicode-windows-sandbox 0.158.0-alpha.2.1 owner-v3");
            Ok(())
        }
        [sandbox, identity, home_flag, home]
            if sandbox == "sandbox" && identity == "identity" && home_flag == "--codex-home" =>
        {
            let owner = windows_sandbox_owner_identity(Path::new(home))?;
            println!("{}", serde_json::to_string(&windows_sandbox_owner_resources(&owner))?);
            Ok(())
        }
        [sandbox, ready, home_flag, home, settings_flag, settings]
            if sandbox == "sandbox" && ready == "network-ready" && home_flag == "--codex-home"
                && settings_flag == "--settings-json" =>
        {
            let settings: WindowsSandboxProvisioningSettings = serde_json::from_str(settings)?;
            bind_windows_sandbox_owner(Path::new(home), &current_setup_user()?)?;
            let ready = codex_windows_sandbox::sandbox_setup_is_complete_with_settings(Path::new(home), &settings);
            println!("{}", serde_json::json!({"ready":ready,"settings":settings}));
            Ok(())
        }
        [sandbox, setup, elevated, user_flag, user, home_flag, home, settings_flag, settings]
            if sandbox == "sandbox" && setup == "setup" && elevated == "--elevated"
                && user_flag == "--user" && home_flag == "--codex-home" && settings_flag == "--settings-json" =>
        {
            let settings: WindowsSandboxProvisioningSettings = serde_json::from_str(settings)?;
            codex_windows_sandbox::validate_local_directory_path(Path::new(home))?;
            std::fs::create_dir_all(home)?;
            bind_windows_sandbox_owner(Path::new(home), user)?;
            run_elevated_provisioning_setup(Path::new(home), user, settings)
        }
        [sandbox, setup, elevated, current_user, home_flag, home]
            if sandbox == "sandbox"
                && setup == "setup"
                && elevated == "--elevated"
                && current_user == "--current-user"
                && home_flag == "--codex-home" =>
        {
            let user = current_setup_user()?;
            codex_windows_sandbox::validate_local_directory_path(Path::new(home))?;
            std::fs::create_dir_all(home)?;
            bind_windows_sandbox_owner(Path::new(home), &user)?;
            run_elevated_provisioning_setup(
                Path::new(home),
                &user,
                WindowsSandboxProvisioningSettings::default(),
            )
        }
        [sandbox, setup, elevated, user_flag, user, home_flag, home]
            if sandbox == "sandbox"
                && setup == "setup"
                && elevated == "--elevated"
                && user_flag == "--user"
                && home_flag == "--codex-home" =>
        {
            codex_windows_sandbox::validate_local_directory_path(Path::new(home))?;
            std::fs::create_dir_all(home)?;
            bind_windows_sandbox_owner(Path::new(home), user)?;
            run_elevated_provisioning_setup(
                Path::new(home),
                user,
                WindowsSandboxProvisioningSettings::default(),
            )
        }
        [sandbox, cleanup, elevated, current_user, home_flag, home]
            if sandbox == "sandbox" && cleanup == "cleanup" && elevated == "--elevated"
                && current_user == "--current-user" && home_flag == "--codex-home" =>
        {
            bind_windows_sandbox_owner(Path::new(home), &current_setup_user()?)?;
            clean_up_packaged_windows_sandbox(Some(Path::new(home)), |line| println!("{line}"), || Ok(()))?;
            codex_windows_sandbox::remove_installation()
        }
        _ => bail!(
            "usage: codex.exe --run-as-windows-sandbox ... | \
             sandbox setup --elevated (--current-user | --user USER) --codex-home PATH | \
             sandbox identity --codex-home PATH | \
             sandbox cleanup --elevated --current-user --codex-home PATH"
        ),
    }
}


#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct RestrictedSandboxRequest {
    codex_home: PathBuf,
    command_cwd: AbsolutePathBuf,
    workspace_roots: Vec<AbsolutePathBuf>,
    env: HashMap<String, String>,
    permission_profile: PermissionProfile,
    argv: Vec<String>,
    tty: bool,
    #[serde(default)]
    proxy_enforced: bool,
    #[serde(default)]
    network_proxy_restricting_sid: Option<String>,
    #[serde(default)]
    read_roots_override: Option<Vec<PathBuf>>,
    #[serde(default)]
    read_roots_include_platform_defaults: bool,
    #[serde(default)]
    write_roots_override: Option<Vec<PathBuf>>,
    #[serde(default)]
    deny_read_paths_override: Vec<AbsolutePathBuf>,
    #[serde(default)]
    deny_write_paths_override: Vec<AbsolutePathBuf>,
    #[serde(default)]
    allow_network: Option<bool>,
    #[serde(default)]
    isolate_temp: Option<bool>,
}

struct PrivateTempGuard(Option<PathBuf>);

impl Drop for PrivateTempGuard {
    fn drop(&mut self) {
        if let Some(dir) = self.0.take() {
            let _ = std::fs::remove_dir_all(dir);
        }
    }
}

fn permission_profile_allows_network(profile: &PermissionProfile) -> bool {
    let Ok(value) = serde_json::to_value(profile) else {
        return false;
    };
    match value.get("network") {
        Some(serde_json::Value::String(mode)) => mode.eq_ignore_ascii_case("enabled"),
        Some(serde_json::Value::Object(obj)) => obj
            .get("enabled")
            .and_then(serde_json::Value::as_bool)
            .unwrap_or(false),
        _ => false,
    }
}

fn scrub_offline_proxy_vars(env: &mut HashMap<String, String>) {
    env.retain(|key, _| {
        !key.eq_ignore_ascii_case("HTTP_PROXY")
            && !key.eq_ignore_ascii_case("HTTPS_PROXY")
            && !key.eq_ignore_ascii_case("ALL_PROXY")
            && !key.eq_ignore_ascii_case("NO_PROXY")
    });
}

fn install_isolated_temp_dir(codex_home: &Path, env: &mut HashMap<String, String>) -> Result<PathBuf> {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let temp_dir = codex_home
        .join("sandbox-tmp")
        .join(format!("rt-{}-{nanos}", std::process::id()));
    std::fs::create_dir_all(&temp_dir)?;
    env.retain(|key, _| !key.eq_ignore_ascii_case("TEMP") && !key.eq_ignore_ascii_case("TMP"));
    let value = temp_dir.to_string_lossy().into_owned();
    env.insert("TEMP".to_string(), value.clone());
    env.insert("TMP".to_string(), value);
    Ok(temp_dir)
}

fn run_sandbox_launcher(payload: &str, sandbox_level: WindowsSandboxLevel) -> Result<()> {
    use std::os::windows::process::CommandExt;

    let mut request: RestrictedSandboxRequest = serde_json::from_str(payload)?;
    bind_windows_sandbox_owner(&request.codex_home, &current_setup_user()?)?;
    // Never leak launcher-only payload transport variables into the sandboxed workload.
    request
        .env
        .retain(|key, _| !environment_transport::is_key(key.as_ref()));
    // NAT-08: When running offline without an enforced managed proxy, strip inherited host
    // HTTP_PROXY/HTTPS_PROXY/ALL_PROXY/NO_PROXY so apply_no_network_to_env's 127.0.0.1:9
    // blackhole cannot be bypassed by corporate/system proxy environment variables.
    let network_allowed = request
        .allow_network
        .unwrap_or_else(|| permission_profile_allows_network(&request.permission_profile));
    if !request.proxy_enforced && !network_allowed {
        scrub_offline_proxy_vars(&mut request.env);
    }
    // NAT-08 & NAT-09: Isolate TEMP/TMP per invocation and clean it directly after child exit
    // without spawning a second PowerShell cleanup shell.
    let mut temp_guard = PrivateTempGuard(None);
    if request.isolate_temp.unwrap_or(true) {
        let isolated_temp = install_isolated_temp_dir(&request.codex_home, &mut request.env)?;
        if let Some(roots) = request.write_roots_override.as_mut() {
            roots.push(isolated_temp.clone());
        }
        temp_guard = PrivateTempGuard(Some(isolated_temp));
    }
    // NAT-09: Source's create_windows_sandbox_command_args_for_permission_profile reuses
    // SHARED_PRIVATE_DESKTOPS (shared_private_desktop_for_user for Elevated, shared_legacy_name
    // for RestrictedToken) so repeated commands never exhaust Windows Session Desktop Heap.
    let mut args = codex_windows_sandbox::create_windows_sandbox_command_args_for_permission_profile(
        request.argv,
        &request.command_cwd,
        &request.workspace_roots,
        &request.env,
        &request.permission_profile,
        sandbox_level,
        request.proxy_enforced,
        request.network_proxy_restricting_sid.as_deref(),
        codex_windows_sandbox::WindowsSandboxProxySettingsMode::Reconcile,
        request.read_roots_override.as_deref(),
        request.read_roots_include_platform_defaults,
        request.write_roots_override.as_deref(),
        &request.deny_read_paths_override,
        &request.deny_write_paths_override,
        &request.codex_home,
    )?;
    if request.tty {
        if let Some(separator) = args.iter().position(|arg| arg == "--") {
            args.insert(separator, "--tty".into());
        }
    }
    // NAT-07: Transport oversized wrapper argv (>24k UTF-16 units) through bounded
    // 16 KiB CODEX_SANDBOX_LAUNCH_* environment variables so CreateProcessW never hits 32 KiB.
    let mut spawn_env = request.env;
    if args.len() > 1 && args[1] != environment_transport::LAUNCH_PAYLOAD_ENV_ARG {
        let serialized_args = serde_json::to_string(&args[1..])?;
        if environment_transport::needs_environment(&serialized_args) {
            environment_transport::encode(&serialized_args, &mut spawn_env)?;
            args = vec![
                args[0].clone(),
                environment_transport::LAUNCH_PAYLOAD_ENV_ARG.to_string(),
            ];
        }
    }
    let status = std::process::Command::new(std::env::current_exe()?)
        .args(args)
        .env_clear()
        .envs(spawn_env)
        .stdin(std::process::Stdio::inherit())
        .stdout(std::process::Stdio::inherit())
        .stderr(std::process::Stdio::inherit())
        .creation_flags(0x08000000)
        .status()?;
    drop(temp_guard);
    std::process::exit(status.code().context("Source sandbox wrapper exited without a status")?);
}

fn run_pty(args: &[String]) -> Result<()> {
    let mut rest = args;
    let mut control = None;
    let mut initial_size = codex_utils_pty::TerminalSize::default();
    loop {
        match rest {
            [flag, input, output, tail @ ..] if flag == "--control-handles" => {
                let input = input.parse::<usize>()? as RawHandle;
                let output = output.parse::<usize>()? as RawHandle;
                // Only the wrapper inherits these handles. Source's ConPTY
                // CreateProcessW uses bInheritHandles=FALSE for the shell.
                control = Some(unsafe { (File::from_raw_handle(input), File::from_raw_handle(output)) });
                rest = tail;
            }
            [flag, cols, tail @ ..] if flag == "--cols" => {
                initial_size.cols = cols.parse::<u16>().context("invalid --cols value")?;
                rest = tail;
            }
            [flag, rows, tail @ ..] if flag == "--rows" => {
                initial_size.rows = rows.parse::<u16>().context("invalid --rows value")?;
                rest = tail;
            }
            _ => break,
        }
    }
    let [cwd_flag, cwd, separator, program, arguments @ ..] = rest else {
        bail!("usage: --run-as-pty [--control-handles IN OUT] [--cols N] [--rows M] --command-cwd PATH -- PROGRAM [ARGS...]");
    };
    if cwd_flag != "--command-cwd" || separator != "--" {
        bail!("usage: --run-as-pty [--control-handles IN OUT] [--cols N] [--rows M] --command-cwd PATH -- PROGRAM [ARGS...]");
    }
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build()?;
    let exit_code = runtime.block_on(async {
        let spawned = codex_utils_pty::spawn_pty_process(
            program, arguments, Path::new(cwd), &std::env::vars().collect(),
            &None, initial_size, &[],
        ).await?;
        Ok::<_, anyhow::Error>(codex_windows_sandbox::forward_sandbox_session_stdio_with_session(spawned, move |session| {
            if let Some((input, output)) = control {
                std::thread::spawn(move || {
                    if let Err(error) = resize_pty(session, input, output) {
                        eprintln!("Windows PTY resize channel failed: {error:#}");
                    }
                });
            }
        }).await)
    })?;
    std::process::exit(exit_code);
}

fn resize_pty(session: Arc<codex_utils_pty::ProcessHandle>, mut input: File, mut output: File) -> Result<()> {
    loop {
        let mut size = [0u8; 4];
        if input.read(&mut size[..1])? == 0 {
            return Ok(());
        }
        input.read_exact(&mut size[1..])?;
        let size = codex_utils_pty::TerminalSize {
            cols: u16::from_be_bytes([size[0], size[1]]),
            rows: u16::from_be_bytes([size[2], size[3]]),
        };
        let response = match session.resize(size) {
            Ok(()) => serde_json::json!({"resized": true}),
            Err(error) => serde_json::json!({"error": format!("{error:#}")}),
        };
        serde_json::to_writer(&mut output, &response)?;
        output.write_all(b"\n")?;
        output.flush()?;
    }
}
