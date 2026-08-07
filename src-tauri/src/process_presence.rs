use screen_watch_core::config::WatchConfig;
use serde_json::Value;
use std::{
    env,
    time::{Duration, Instant},
};

// Busy-process throttling is opt-in. A DNF process can stay alive while the
// user is working in another application, and a default cadence change would
// make OCR less responsive without an explicit request.
pub const DEFAULT_BUSY_PROCESS_POLL_SECONDS: f64 = 3.0;
pub const DEFAULT_BUSY_PROCESS_NAMES: &[&str] = &["DNF.exe", "vmware.exe", "vmware-vmx.exe"];
pub const BUSY_PROCESS_ANYWHERE_ENV: &str = "SCREENWATCH_BUSY_PROCESS_ANYWHERE";
pub const BUSY_PROCESS_THROTTLE_ENV: &str = "SCREENWATCH_BUSY_PROCESS_THROTTLE";
const DEFAULT_PROBE_INTERVAL: Duration = Duration::from_secs(1);

#[derive(Debug, Clone, PartialEq)]
pub struct BusyProcessPollPolicy {
    pub process_names: Vec<String>,
    pub relaxed_interval: Option<Duration>,
    pub probe_interval: Duration,
}

impl BusyProcessPollPolicy {
    pub fn from_config(config: &WatchConfig) -> Self {
        Self {
            process_names: resolve_busy_process_names(config),
            relaxed_interval: resolve_busy_process_poll_interval(config),
            probe_interval: DEFAULT_PROBE_INTERVAL,
        }
    }

    pub fn is_enabled(&self) -> bool {
        self.relaxed_interval.is_some() && !self.process_names.is_empty()
    }
}

#[derive(Debug, Clone)]
pub struct BusyProcessProbe {
    policy: BusyProcessPollPolicy,
    last_check: Option<Instant>,
    last_active: bool,
}

impl BusyProcessProbe {
    pub fn new(policy: BusyProcessPollPolicy) -> Self {
        Self {
            policy,
            last_check: None,
            last_active: false,
        }
    }

    pub fn is_active(&mut self) -> bool {
        if !self.policy.is_enabled() {
            self.last_active = false;
            return false;
        }
        let due = self
            .last_check
            .map(|last| last.elapsed() >= self.policy.probe_interval)
            .unwrap_or(true);
        if due {
            self.last_check = Some(Instant::now());
            self.last_active = busy_process_active(&self.policy.process_names);
        }
        self.last_active
    }
}

pub fn effective_poll_interval(
    base: Duration,
    policy: &BusyProcessPollPolicy,
    busy_active: bool,
) -> Duration {
    match (busy_active, policy.relaxed_interval) {
        (true, Some(relaxed)) => base.max(relaxed),
        _ => base,
    }
}

pub fn resolve_busy_process_poll_interval(config: &WatchConfig) -> Option<Duration> {
    let legacy_env = env::var("SCREENWATCH_DNF_POLL_INTERVAL_SECONDS").ok();
    let general_env = env::var("SCREENWATCH_BUSY_PROCESS_POLL_INTERVAL_SECONDS").ok();
    resolve_busy_process_poll_interval_from_sources(
        config,
        legacy_env.as_deref(),
        general_env.as_deref(),
        busy_process_throttle_enabled(),
    )
}

fn resolve_busy_process_poll_interval_from_sources(
    config: &WatchConfig,
    legacy_env: Option<&str>,
    general_env: Option<&str>,
    throttle_enabled: bool,
) -> Option<Duration> {
    let explicit_seconds = legacy_env
        .and_then(parse_finite_seconds)
        .or_else(|| general_env.and_then(parse_finite_seconds))
        .or_else(|| config_f64(config, "dnf_poll_interval_seconds"))
        .or_else(|| config_f64(config, "busy_process_poll_interval_seconds"));
    let seconds = explicit_seconds
        .or_else(|| throttle_enabled.then_some(DEFAULT_BUSY_PROCESS_POLL_SECONDS))?;
    if !seconds.is_finite() || seconds <= 0.0 {
        return None;
    }
    Duration::try_from_secs_f64(seconds).ok()
}

pub fn resolve_busy_process_names(config: &WatchConfig) -> Vec<String> {
    let legacy_env = env::var("SCREENWATCH_DNF_PROCESS_NAMES").ok();
    let general_env = env::var("SCREENWATCH_BUSY_PROCESS_NAMES").ok();
    resolve_busy_process_names_from_sources(config, legacy_env.as_deref(), general_env.as_deref())
}

fn resolve_busy_process_names_from_sources(
    config: &WatchConfig,
    legacy_env: Option<&str>,
    general_env: Option<&str>,
) -> Vec<String> {
    if let Some(raw) = legacy_env {
        return split_process_names(raw);
    }
    if let Some(raw) = general_env {
        return split_process_names(raw);
    }
    if let Some(names) = config_process_names(config, "dnf_process_names") {
        return names;
    }
    if let Some(names) = config_process_names(config, "busy_process_names") {
        return names;
    }
    DEFAULT_BUSY_PROCESS_NAMES
        .iter()
        .map(|name| (*name).to_string())
        .collect()
}

pub fn busy_process_active(names: &[String]) -> bool {
    if names.is_empty() {
        return false;
    }
    if busy_process_anywhere_enabled() {
        process_names_running(names)
    } else {
        foreground_process_matches(names)
    }
}

fn busy_process_anywhere_enabled() -> bool {
    env_flag_enabled(BUSY_PROCESS_ANYWHERE_ENV)
}

fn busy_process_throttle_enabled() -> bool {
    env_flag_enabled(BUSY_PROCESS_THROTTLE_ENV) || busy_process_anywhere_enabled()
}

fn env_flag_enabled(name: &str) -> bool {
    env::var(name)
        .ok()
        .map(|value| {
            matches!(
                value.trim().to_ascii_lowercase().as_str(),
                "1" | "true" | "yes" | "on"
            )
        })
        .unwrap_or(false)
}

fn parse_finite_seconds(raw: &str) -> Option<f64> {
    let value = raw.trim().parse::<f64>().ok()?;
    if value.is_finite() {
        Some(value)
    } else {
        None
    }
}

fn config_f64(config: &WatchConfig, key: &str) -> Option<f64> {
    config
        .extra
        .get(key)
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite())
}

fn config_process_names(config: &WatchConfig, key: &str) -> Option<Vec<String>> {
    let value = config.extra.get(key)?;
    match value {
        Value::String(text) => Some(split_process_names(text)),
        Value::Array(items) => {
            let names = items
                .iter()
                .filter_map(Value::as_str)
                .flat_map(split_process_names)
                .collect::<Vec<_>>();
            Some(names)
        }
        _ => None,
    }
}

fn split_process_names(raw: &str) -> Vec<String> {
    raw.split([',', ';', '\n'])
        .map(str::trim)
        .filter(|part| !part.is_empty())
        .map(|part| part.to_string())
        .collect()
}

fn process_name_matches(candidate: &str, expected: &str) -> bool {
    let candidate = candidate.trim().trim_matches('"');
    let expected = expected.trim().trim_matches('"');
    if candidate.eq_ignore_ascii_case(expected) {
        return true;
    }
    let candidate_file = candidate.rsplit(['\\', '/']).next().unwrap_or(candidate);
    let expected_file = expected.rsplit(['\\', '/']).next().unwrap_or(expected);
    candidate_file.eq_ignore_ascii_case(expected_file)
}

#[cfg(windows)]
fn process_names_running(names: &[String]) -> bool {
    windows_impl::any_process_name_running(names)
}

#[cfg(not(windows))]
fn process_names_running(_names: &[String]) -> bool {
    false
}

#[cfg(windows)]
fn foreground_process_matches(names: &[String]) -> bool {
    windows_impl::foreground_process_matches(names)
}

#[cfg(not(windows))]
fn foreground_process_matches(_names: &[String]) -> bool {
    false
}

#[cfg(windows)]
mod windows_impl {
    use super::process_name_matches;
    use std::{ffi::OsString, os::windows::ffi::OsStringExt};
    use windows::Win32::{
        Foundation::{CloseHandle, HANDLE},
        System::{
            Diagnostics::ToolHelp::{
                CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
                TH32CS_SNAPPROCESS,
            },
            Threading::{
                OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32,
                PROCESS_QUERY_LIMITED_INFORMATION,
            },
        },
        UI::WindowsAndMessaging::{GetForegroundWindow, GetWindowThreadProcessId},
    };

    pub fn any_process_name_running(names: &[String]) -> bool {
        unsafe {
            let snapshot = match CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) {
                Ok(handle) => handle,
                Err(_) => return false,
            };
            let _guard = HandleGuard(snapshot);
            let mut entry = PROCESSENTRY32W {
                dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
                ..Default::default()
            };
            if Process32FirstW(snapshot, &mut entry).is_err() {
                return false;
            }
            loop {
                let exe = wchar_to_string(&entry.szExeFile);
                if names.iter().any(|name| process_name_matches(&exe, name)) {
                    return true;
                }
                if Process32NextW(snapshot, &mut entry).is_err() {
                    break;
                }
            }
        }
        false
    }

    pub fn foreground_process_matches(names: &[String]) -> bool {
        unsafe {
            let hwnd = GetForegroundWindow();
            if hwnd.0.is_null() {
                return false;
            }
            let mut pid = 0u32;
            GetWindowThreadProcessId(hwnd, Some(&mut pid));
            if pid == 0 {
                return false;
            }
            if let Some(image) = process_image_name_for_pid(pid) {
                return names.iter().any(|name| process_name_matches(&image, name));
            }
            false
        }
    }

    pub(super) fn process_image_name_for_pid(pid: u32) -> Option<String> {
        unsafe {
            let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
            let _guard = HandleGuard(handle);
            process_image_name(handle)
        }
    }

    unsafe fn process_image_name(handle: HANDLE) -> Option<String> {
        const MAX_PROCESS_PATH: usize = 32_768;
        let mut buffer = vec![0u16; MAX_PROCESS_PATH];
        let mut size = buffer.len() as u32;
        if QueryFullProcessImageNameW(
            handle,
            PROCESS_NAME_WIN32,
            windows::core::PWSTR(buffer.as_mut_ptr()),
            &mut size,
        )
        .is_err()
            || size == 0
        {
            return None;
        }
        Some(String::from_utf16_lossy(&buffer[..size as usize]))
    }

    fn wchar_to_string(buffer: &[u16]) -> String {
        let len = buffer
            .iter()
            .position(|value| *value == 0)
            .unwrap_or(buffer.len());
        OsString::from_wide(&buffer[..len])
            .to_string_lossy()
            .into_owned()
    }

    struct HandleGuard(HANDLE);
    impl Drop for HandleGuard {
        fn drop(&mut self) {
            unsafe {
                let _ = CloseHandle(self.0);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{
        effective_poll_interval, process_name_matches, resolve_busy_process_names_from_sources,
        resolve_busy_process_poll_interval_from_sources, split_process_names,
        BusyProcessPollPolicy, BUSY_PROCESS_ANYWHERE_ENV, BUSY_PROCESS_THROTTLE_ENV,
        DEFAULT_BUSY_PROCESS_POLL_SECONDS,
    };
    use screen_watch_core::config::WatchConfig;
    use std::time::Duration;

    #[test]
    fn process_name_match_is_case_insensitive_and_basename_aware() {
        assert!(process_name_matches("DNF.exe", "dnf.exe"));
        assert!(process_name_matches(r"C:\\Nexon\\DNF\\DNF.exe", "DNF.exe"));
        assert!(!process_name_matches("notepad.exe", "DNF.exe"));
    }

    #[test]
    fn split_process_names_accepts_comma_lists() {
        assert_eq!(
            split_process_names("DNF.exe, Game.exe ;Other.exe"),
            vec![
                "DNF.exe".to_string(),
                "Game.exe".to_string(),
                "Other.exe".to_string()
            ]
        );
    }

    #[test]
    fn effective_poll_interval_only_relaxes_when_busy() {
        let policy = BusyProcessPollPolicy {
            process_names: vec!["DNF.exe".into()],
            relaxed_interval: Some(Duration::from_secs(5)),
            probe_interval: Duration::from_secs(1),
        };
        assert_eq!(
            effective_poll_interval(Duration::from_millis(250), &policy, true),
            Duration::from_secs(5)
        );
        assert_eq!(
            effective_poll_interval(Duration::from_secs(8), &policy, true),
            Duration::from_secs(8)
        );
        assert_eq!(
            effective_poll_interval(Duration::from_millis(250), &policy, false),
            Duration::from_millis(250)
        );
    }

    #[test]
    fn busy_poll_interval_is_opt_in_and_can_disable() {
        let config = WatchConfig::from_json_str(r#"{"targets":[]}"#).unwrap();
        assert_eq!(
            resolve_busy_process_poll_interval_from_sources(&config, None, None, false),
            None
        );
        assert_eq!(
            resolve_busy_process_poll_interval_from_sources(&config, None, None, true),
            Some(Duration::from_secs_f64(DEFAULT_BUSY_PROCESS_POLL_SECONDS))
        );

        let configured =
            WatchConfig::from_json_str(r#"{"targets":[],"dnf_poll_interval_seconds":5}"#).unwrap();
        assert_eq!(
            resolve_busy_process_poll_interval_from_sources(&configured, None, None, false),
            Some(Duration::from_secs_f64(5.0))
        );

        let disabled =
            WatchConfig::from_json_str(r#"{"targets":[],"dnf_poll_interval_seconds":0}"#).unwrap();
        assert_eq!(
            resolve_busy_process_poll_interval_from_sources(&disabled, None, None, true),
            None
        );
        assert_eq!(
            resolve_busy_process_poll_interval_from_sources(
                &configured,
                Some("7"),
                Some("9"),
                false,
            ),
            Some(Duration::from_secs(7))
        );
        assert_eq!(
            resolve_busy_process_poll_interval_from_sources(&config, Some("1e300"), None, false,),
            None
        );
    }

    #[test]
    fn busy_process_names_read_config_extra() {
        let config = WatchConfig::from_json_str(
            r#"{"targets":[],"dnf_process_names":"DNF.exe,Client.exe"}"#,
        )
        .unwrap();
        assert_eq!(
            resolve_busy_process_names_from_sources(&config, None, None),
            vec!["DNF.exe".to_string(), "Client.exe".to_string()]
        );
        assert_eq!(
            resolve_busy_process_names_from_sources(
                &config,
                Some("Legacy.exe"),
                Some("General.exe"),
            ),
            vec!["Legacy.exe".to_string()]
        );

        let array_config = WatchConfig::from_json_str(
            r#"{"targets":[],"busy_process_names":["Alpha.exe, Beta.exe",42,"Gamma.exe"]}"#,
        )
        .unwrap();
        assert_eq!(
            resolve_busy_process_names_from_sources(&array_config, None, None),
            vec![
                "Alpha.exe".to_string(),
                "Beta.exe".to_string(),
                "Gamma.exe".to_string()
            ]
        );
    }

    #[test]
    fn busy_process_poll_default_is_foreground_only() {
        assert_eq!(
            BUSY_PROCESS_ANYWHERE_ENV,
            "SCREENWATCH_BUSY_PROCESS_ANYWHERE"
        );
        assert_eq!(
            BUSY_PROCESS_THROTTLE_ENV,
            "SCREENWATCH_BUSY_PROCESS_THROTTLE"
        );
        assert_eq!(DEFAULT_BUSY_PROCESS_POLL_SECONDS, 3.0);
        assert_eq!(
            super::DEFAULT_BUSY_PROCESS_NAMES,
            &["DNF.exe", "vmware.exe", "vmware-vmx.exe"]
        );
    }

    #[cfg(windows)]
    #[test]
    fn toolhelp_probe_finds_the_current_test_process() {
        let executable = std::env::current_exe().unwrap();
        let name = executable
            .file_name()
            .unwrap()
            .to_string_lossy()
            .into_owned();

        assert!(super::windows_impl::any_process_name_running(&[name]));
    }

    #[cfg(windows)]
    #[test]
    fn limited_information_query_reads_the_current_process_image() {
        let expected = std::env::current_exe()
            .unwrap()
            .file_name()
            .unwrap()
            .to_string_lossy()
            .into_owned();
        let actual = super::windows_impl::process_image_name_for_pid(std::process::id()).unwrap();

        assert!(process_name_matches(&actual, &expected));
    }
}
