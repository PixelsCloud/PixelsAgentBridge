use super::*;
#[cfg(target_os = "linux")]
use pab_desktop_media::LinuxNativeViewer as NativeViewer;
#[cfg(target_os = "macos")]
use pab_desktop_media::MacNativeViewer as NativeViewer;
#[cfg(not(any(target_os = "macos", target_os = "linux")))]
use pab_desktop_media::NativeViewer;
use pab_protocol::DesktopOpened;
use std::time::{Duration, Instant};
use tauri::{Emitter, Manager, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use tokio::sync::{mpsc, watch};
mod chrome;
mod close;
mod recovery;
mod clipboard;
mod takeover;
mod tools_menu;
use std::sync::atomic::{AtomicBool, Ordering};

#[tauri::command]
pub async fn desktop_viewer_takeover(window:WebviewWindow,state:State<'_,RemoteDesktopState>,english:bool)->Result<bool,String>{
    takeover::confirm(&window,&state,english).await
}

#[tauri::command]
pub async fn desktop_viewer_close(
    window: WebviewWindow,
    state: State<'_, RemoteDesktopState>,
    english: bool,
) -> Result<bool, String> {
    close::request(&window, &state, english).await
}

#[tauri::command]
pub async fn desktop_viewer_fullscreen(
    window: WebviewWindow,
    state: State<'_, RemoteDesktopState>,
    fullscreen: bool,
) -> Result<bool, String> {
    let owner = state.owner(&window).await?;
    chrome::set_fullscreen(&window, &owner, fullscreen)?;
    Ok(fullscreen)
}

#[tauri::command]
pub(crate) async fn desktop_viewer_tools_menu(
    window: WebviewWindow,
    state: State<'_, RemoteDesktopState>,
    request: u32,
    items: Vec<tools_menu::Item>,
    x: Option<f64>,
    y: Option<f64>,
) -> Result<(), String> {
    let owner = state.owner(&window).await?;
    if items.len() > 12 || items.iter().any(|item| {
        matches!(item, tools_menu::Item::Group { children, .. } if children.len() > pab_protocol::DESKTOP_MAX_SCREENS)
    }) {
        return Err("invalid remote desktop tools menu".into());
    }
    let position = match (x, y) {
        (None, None) => None,
        (Some(x), Some(y)) if x.is_finite() && y.is_finite() => {
            Some(tools_menu::position(&window, x, y).map_err(|error| error.to_string())?)
        }
        _ => return Err("invalid remote desktop tools menu position".into()),
    };
    let menu = tools_menu::build(&window, request, items).map_err(|error| error.to_string())?;
    // GTK shows the popup asynchronously. Keep it alive until the next menu or viewer close.
    *owner.tools_menu.lock().await = Some(menu.clone());
    match position {
        Some(position) => window.popup_menu_at(&menu, position),
        None => window.popup_menu(&menu),
    }.map_err(|error| error.to_string())
}

#[tauri::command]
pub(crate) async fn desktop_viewer_tools_position(
    window: WebviewWindow,
    state: State<'_, RemoteDesktopState>,
    position: Option<tools_menu::Position>,
) -> Result<tools_menu::Position, String> {
    let owner = state.owner(&window).await?;
    if let Some(position) = position {
        position.save().await?;
        owner.tools_position.send_replace(position);
    }
    let current = *owner.tools_position.borrow();
    Ok(current)
}

#[tauri::command]
pub(crate) async fn desktop_viewer_tools_regions(
    window: WebviewWindow,
    state: State<'_, RemoteDesktopState>,
    ball: Option<tools_menu::RegionBounds>,
    panel: Option<tools_menu::RegionBounds>,
    submenu: Option<tools_menu::RegionBounds>,
    wait_for_video: bool,
) -> Result<bool, String> {
    let bounds = [
        ball.map(tools_menu::RegionBounds::native).transpose()?,
        panel.map(tools_menu::RegionBounds::native).transpose()?,
        submenu.map(tools_menu::RegionBounds::native).transpose()?,
    ];
    // Changes affect only this viewer's local compositing and hit targets.
    let owner = state.windows.lock().await.get(window.label()).cloned()
        .ok_or("remote desktop window is closed")?;
    let mut revision = 0;
    owner.tools_regions.send_modify(|regions| {
        regions.revision += 1;
        regions.bounds = bounds;
        revision = regions.revision;
    });
    if !wait_for_video { return Ok(false); }
    let mut applied = owner.applied_tools_regions.subscribe();
    Ok(tokio::time::timeout(Duration::from_secs(2), applied.wait_for(|applied| *applied >= revision))
        .await.is_ok_and(|result| result.is_ok()))
}

#[derive(Clone, Default, Serialize)]
pub struct ViewerStatus {
    phase: String,
    takeover_session: Option<RequestId>,
    error: Option<String>,
    opened: Option<DesktopOpened>,
    input_ready: bool,
    frame_ready: bool,
    input_enabled: bool,
    clipboard_enabled: bool,
    clipboard_state: &'static str,
    file_clipboard_state: &'static str,
    decoder: Option<&'static str>,
    quality: Option<pab_protocol::DesktopQualitySnapshot>,
    performance: Option<ViewerPerformance>,
    remote_os: Option<pab_protocol::OsFamily>,
    connection_path: Option<&'static str>,
}
#[derive(Clone, Serialize)]
struct ViewerPerformance {
    session_id: RequestId,
    generation: u64,
    local: pab_remote_desktop::ViewerDiagnosticsSnapshot,
    remote: Option<pab_protocol::DesktopDiagnosticsSnapshot>,
    remote_age_ms: Option<u64>,
    network_rtt_ms: Option<f64>,
    connection_path: Option<&'static str>,
    visible: bool,
}
enum Command {
    Screen(String),
    Fps(u16),
    Retry,
    Input(bool, InputGeneration),
    SecureAttention(InputGeneration),
}
#[derive(Clone, Copy, PartialEq, Eq)]
struct InputGeneration {
    session: RequestId,
    generation: u64,
}
impl From<&DesktopOpened> for InputGeneration {
    fn from(opened: &DesktopOpened) -> Self {
        Self {
            session: opened.config.session_id,
            generation: opened.config.generation,
        }
    }
}
struct StreamFailure {
    occupied: bool,
    message: String,
    recoverable: bool,
    device_not_found: bool,
    renderer: bool,
}
impl StreamFailure {
    fn renderer(error: impl std::fmt::Display) -> Self {
        Self {
            occupied: false,
            message: error.to_string(),
            recoverable: false,
            device_not_found: false,
            renderer: true,
        }
    }
}
impl From<String> for StreamFailure {
    fn from(message: String) -> Self {
        Self {
            occupied: false,
            message,
            recoverable: false,
            device_not_found: false,
            renderer: false,
        }
    }
}
impl From<&str> for StreamFailure {
    fn from(message: &str) -> Self {
        message.to_owned().into()
    }
}
impl From<pab_bridge::RemoteDesktopError> for StreamFailure {
    fn from(error: pab_bridge::RemoteDesktopError) -> Self {
        Self {
            occupied: matches!(&error,pab_bridge::RemoteDesktopError::Rejected{code:pab_protocol::DesktopErrorCode::Busy,..}),
            recoverable: error.is_recoverable_media(),
            device_not_found: false,
            message: error.to_string(),
            renderer: false,
        }
    }
}
impl From<pab_bridge::RuntimeError> for StreamFailure {
    fn from(error: pab_bridge::RuntimeError) -> Self {
        let device_not_found = matches!(
            &error,
            pab_bridge::RuntimeError::Bridge(error) if error.is_device_not_found()
        );
        let recoverable = match &error {
            pab_bridge::RuntimeError::Bridge(error) => {
                error.is_recoverable_connection()
                    || matches!(error, pab_bridge::BridgeError::RemoteDesktop(media)
                        if media.is_recoverable_media())
            }
            _ => false,
        };
        Self {
            occupied: matches!(&error,pab_bridge::RuntimeError::Bridge(pab_bridge::BridgeError::RemoteDesktop(pab_bridge::RemoteDesktopError::Rejected{code:pab_protocol::DesktopErrorCode::Busy,..}))),
            recoverable,
            device_not_found,
            message: error.to_string(),
            renderer: false,
        }
    }
}
struct Owner {
    code: DeviceCode,
    initial_screen: Option<String>,
    account: String,
    runtime: Arc<BridgeRuntime>,
    stop: watch::Sender<bool>,
    commands: mpsc::Sender<Command>,
    requests: Mutex<Option<mpsc::Receiver<Command>>>,
    status: watch::Sender<ViewerStatus>,
    overlay: watch::Sender<String>,
    tools_menu: Mutex<Option<tauri::menu::Menu<tauri::Wry>>>,
    tools_position: watch::Sender<tools_menu::Position>,
    tools_regions: watch::Sender<tools_menu::Regions>,
    applied_tools_regions: watch::Sender<u64>,
    fullscreen: watch::Sender<bool>,
    #[cfg(windows)]
    restore_maximized: AtomicBool,
    input_requested: AtomicBool,
    clipboard_requested: AtomicBool,
    close_request: Mutex<()>,
    task: Mutex<Option<tokio::task::JoinHandle<()>>>,
}
#[derive(Default)]
pub struct RemoteDesktopState {
    windows: Mutex<HashMap<String, Arc<Owner>>>,
}
fn account() -> Result<String, String> {
    let snapshot = pab_agent_core::account::AccountStore::from_env()
        .and_then(|s| s.read())
        .map_err(|e| e.to_string())?;
    snapshot
        .user
        .map(|u| format!("{}:{}", u.id, snapshot.revision))
        .ok_or_else(|| "login required to view a remote computer".into())
}
impl RemoteDesktopState {
    pub(crate) async fn device_removed(&self, app: &tauri::AppHandle, code: DeviceCode) {
        let labels = {
            let owners = self.windows.lock().await;
            owners
                .iter()
                .filter(|(_, owner)| owner.code == code)
                .map(|(label, owner)| {
                    owner.stop.send_replace(true);
                    label.clone()
                })
                .collect::<Vec<_>>()
        };
        for label in labels {
            self.close(&label).await;
            if let Some(window) = app.get_webview_window(&label) {
                if let Err(error) = window.destroy() {
                    tracing::warn!(%error, window = label, "could not close removed device viewer");
                }
            }
        }
    }
    pub(crate) async fn assistance_viewing(&self, label: &str, code: DeviceCode) -> bool {
        let owners = self.windows.lock().await;
        owners.get(label).is_some_and(|owner| {
            owner.code == code
                && account().ok().as_ref() == Some(&owner.account)
                && !*owner.stop.borrow()
                && {
                    let status = owner.status.borrow();
                    status.phase == "viewing" && status.frame_ready
                }
        })
    }
    async fn owner(&self, window: &WebviewWindow) -> Result<Arc<Owner>, String> {
        let owner = self
            .windows
            .lock()
            .await
            .get(window.label())
            .cloned()
            .ok_or("remote desktop window is closed")?;
        if owner.account != account()? {
            return Err("account changed; reopen remote desktop".into());
        }
        Ok(owner)
    }
    async fn close(&self, label: &str) {
        let owner = self.windows.lock().await.remove(label);
        if let Some(owner) = owner {
            owner.stop.send_replace(true);
            if let Some(mut task) = owner.task.lock().await.take() {
                if tokio::time::timeout(Duration::from_secs(5), &mut task)
                    .await
                    .is_err()
                {
                    task.abort();
                }
            }
        }
    }
}
#[tauri::command]
pub async fn desktop_viewer_window(
    app: tauri::AppHandle,
    window: WebviewWindow,
    state: State<'_, OperatorState>,
    viewers: State<'_, RemoteDesktopState>,
    code: String,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("only the main window can open a remote desktop".into());
    }
    let _guard = state.account_changes.lock().await;
    open_window(app, &state, &viewers, code, None, false)
        .await
        .map(|_| ())
}
pub(crate) async fn open_window(
    app: tauri::AppHandle,
    state: &OperatorState,
    viewers: &RemoteDesktopState,
    code: String,
    initial_screen: Option<String>,
    for_assistance: bool,
) -> Result<String, String> {
    if !cfg!(any(windows, target_os = "macos", target_os = "linux")) {
        return Err("native remote desktop viewer is not available on this platform yet".into());
    }
    let account = account()?;
    let code = parse_code(&code)?;
    let runtime = state.runtime().await?;
    let saved = runtime
        .remembered_devices()
        .await
        .map_err(|e| e.to_string())?
        .into_iter()
        .find(|d| d.code == code);
    if saved.is_none() && !for_assistance {
        return Err("device is not in the added device list".into());
    }
    // An authenticated MCP request need not add a permanent catalog entry.
    // The viewer still establishes its own existing authenticated connection.
    let mut owners = viewers.windows.lock().await;
    for (label, owner) in owners.iter() {
        if owner.code == code
            && owner.account == account
            && Arc::ptr_eq(&owner.runtime, &runtime)
            && !*owner.stop.borrow()
        {
            if let Some(window) = app.get_webview_window(label) {
                if for_assistance {
                    owner.input_requested.store(false, Ordering::Relaxed);
                    let status = owner.status.borrow().clone();
                    // Also cover a first-frame enable that is still awaiting
                    // its native ACK and has not published input_enabled yet.
                    if let Some(opened) = status.opened.filter(|opened| opened.input_supported) {
                        owner
                            .commands
                            .try_send(Command::Input(false, InputGeneration::from(&opened)))
                            .map_err(|_| "viewer is busy; retry opening assistance")?;
                    }
                }
                if let Some(screen) = initial_screen {
                    owner
                        .commands
                        .try_send(Command::Screen(screen))
                        .map_err(|_| "viewer is busy; retry opening assistance")?;
                }
                crate::tray::restore_window(&window).map_err(|e| e.to_string())?;
                return Ok(label.clone());
            }
        }
    }
    let label = format!("desktop-viewer-{}", RequestId::new());
    let (stop, _) = watch::channel(false);
    let (commands, requests) = mpsc::channel(2);
    let (status, _) = watch::channel(ViewerStatus {
        phase: "ready".into(),
        clipboard_enabled: true,
        clipboard_state: "waiting",
        ..Default::default()
    });
    let owner = Arc::new(Owner {
        code,
        initial_screen,
        account,
        runtime,
        stop,
        commands,
        requests: Mutex::new(Some(requests)),
        status,
        task: Mutex::new(None),
        overlay: watch::channel(String::new()).0,
        tools_menu: Mutex::new(None),
        tools_position: watch::channel(tools_menu::Position::load()).0,
        tools_regions: watch::channel(tools_menu::Regions::default()).0,
        applied_tools_regions: watch::channel(0).0,
        fullscreen: watch::channel(false).0,
        #[cfg(windows)]
        restore_maximized: AtomicBool::new(false),
        input_requested: AtomicBool::new(!for_assistance),
        clipboard_requested: AtomicBool::new(true),
        close_request: Mutex::new(()),
    });
    owners.insert(label.clone(), owner);
    let title = format!(
        "Pixels · {} · {code}",
        saved
            .as_ref()
            .map(|s| s.alias.as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or("远程桌面")
    );
    let built = {
        let label = label.clone();
        crate::child_windows::build(&app, move |app| {
            let builder = WebviewWindowBuilder::new(
                app,
                &label,
                WebviewUrl::App(format!("index.html?desktopViewer={label}").into()),
            )
            .title(title)
            .inner_size(1100.0, 760.0)
            .min_inner_size(640.0, 400.0)
            .resizable(true)
            .decorations(false);
            // Match the main window's arguments when an acceptance profile is used.
            #[cfg(all(windows, debug_assertions))]
            let builder = if let Some(arguments) = super::desktop_terminal::acceptance_browser_arguments() {
                builder.additional_browser_args(&arguments)
            } else {
                builder
            };
            Ok(builder)
        }).await
    };
    match built {
        Ok(created) => {
            created.on_menu_event(tools_menu::on_menu_event);
            let closed_label = label.clone();
            let closing_window = created.clone();
            created.on_window_event(move |event| {
                if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    if let Err(error) = closing_window.emit_to(
                        closing_window.label(),
                        "desktop-viewer-close-requested",
                        (),
                    ) {
                        tracing::warn!(%error, "could not request remote desktop close confirmation");
                    }
                }
                if matches!(event, tauri::WindowEvent::Destroyed) {
                    let app = app.clone();
                    let label = closed_label.clone();
                    tauri::async_runtime::spawn(async move {
                        app.state::<RemoteDesktopState>().close(&label).await;
                    });
                }
            });
            Ok(label)
        }
        Err(error) => {
            owners.remove(&label);
            Err(error.to_string())
        }
    }
}
#[tauri::command]
pub async fn desktop_viewer_start(
    window: WebviewWindow,
    state: State<'_, RemoteDesktopState>,
) -> Result<ViewerStatus, String> {
    let owner = state.owner(&window).await?;
    let mut task = owner.task.lock().await;
    if task.is_none() {
        #[cfg(windows)]
        let parent = window.hwnd().map_err(|e| e.to_string())?.0 as usize;
        #[cfg(not(windows))]
        let parent = 0usize;
        let requests = owner
            .requests
            .lock()
            .await
            .take()
            .ok_or("viewer already started")?;
        let owner = owner.clone();
        *task = Some(tokio::spawn(async move {
            run(window, owner, requests, parent).await;
        }));
    }
    Ok(owner.status.borrow().clone())
}
#[tauri::command]
pub async fn desktop_viewer_control(
    window: WebviewWindow,
    state: State<'_, RemoteDesktopState>,
    screen: Option<String>,
    fps: Option<u16>,
    retry: Option<bool>,
    input_enabled: Option<bool>,
    secure_attention: Option<bool>,
    clipboard_enabled: Option<bool>,
) -> Result<(), String> {
    let owner = state.owner(&window).await?;
    let status = owner.status.borrow().clone();
    if let Some(enabled) = clipboard_enabled {
        if screen.is_some() || fps.is_some() || retry.is_some() || input_enabled.is_some() || secure_attention.is_some() { return Err("invalid remote desktop command".into()); }
        owner.clipboard_requested.store(enabled, Ordering::Release);
        let mut status = status;
        status.clipboard_enabled = enabled;
        status.clipboard_state = if enabled { "waiting" } else { "disabled" };
        owner.status.send_replace(status.clone());
        let _ = window.emit_to(window.label(), "desktop-viewer-status", status);
        return Ok(());
    }
    let input_generation = || {
        status
            .opened
            .as_ref()
            .filter(|_| status.phase == "viewing" && status.input_ready)
            .map(InputGeneration::from)
            .ok_or_else(|| "remote desktop input is not ready".to_owned())
    };
    let command = match (screen, fps, retry, input_enabled, secure_attention) {
        (Some(screen), None, None, None, None) => {
            pab_protocol::validate_desktop_screen_id(&screen).map_err(str::to_owned)?;
            Command::Screen(screen)
        }
        (None, Some(fps @ (15 | 30 | 60)), None, None, None) => Command::Fps(fps),
        (None, None, Some(true), None, None) => Command::Retry,
        (None, None, None, Some(enabled), None) => Command::Input(enabled, input_generation()?),
        (None, None, None, None, Some(true))
            if status.input_enabled
                && status.remote_os == Some(pab_protocol::OsFamily::Windows) =>
        {
            Command::SecureAttention(input_generation()?)
        }
        _ => return Err("invalid remote desktop command".into()),
    };
    owner
        .commands
        .try_send(command)
        .map_err(|_| "remote desktop is busy or closed; retry shortly".into())
}
/// Local viewer chrome only: never forwards text or clicks to the remote peer.
#[tauri::command]
pub async fn desktop_viewer_overlay(
    window: WebviewWindow,
    state: State<'_, RemoteDesktopState>,
    text: String,
) -> Result<(), String> {
    if text.len() > 2048 || text.contains('\0') {
        return Err("invalid viewer statistics".into());
    }
    state.owner(&window).await?.overlay.send_replace(text);
    Ok(())
}
fn publish(
    window: &WebviewWindow,
    owner: &Owner,
    phase: &str,
    opened: Option<DesktopOpened>,
    error: Option<String>,
) {
    if phase != "viewing" {
        owner.overlay.send_replace(String::new());
    }
    let status = ViewerStatus {
        phase: phase.into(),
        takeover_session: None,
        opened,
        error,
        input_ready: false,
        frame_ready: false,
        input_enabled: false,
        clipboard_enabled: owner.clipboard_requested.load(Ordering::Acquire),
        clipboard_state: if owner.clipboard_requested.load(Ordering::Acquire) { "waiting" } else { "disabled" },
        file_clipboard_state: if owner.clipboard_requested.load(Ordering::Acquire) { "waiting" } else { "disabled" },
        decoder: None,
        quality: None,
        performance: None,
        remote_os: owner.status.borrow().remote_os,
        connection_path: owner.status.borrow().connection_path,
    };
    owner.status.send_replace(status.clone());
    let _ = window.emit_to(window.label(), "desktop-viewer-status", status);
}
fn publish_input(window: &WebviewWindow, owner: &Owner, ready: bool, enabled: bool) {
    let mut status = owner.status.borrow().clone();
    status.input_ready = ready;
    status.input_enabled = enabled;
    owner.status.send_replace(status.clone());
    let _ = window.emit_to(window.label(), "desktop-viewer-status", status);
}
fn viewer_visible(window: &WebviewWindow) -> bool {
    window.is_visible().unwrap_or(false) && !window.is_minimized().unwrap_or(true)
}
async fn run(
    window: WebviewWindow,
    owner: Arc<Owner>,
    mut commands: mpsc::Receiver<Command>,
    parent: usize,
) {
    let mut stopped = owner.stop.subscribe();
    let mut accounts = pab_agent_core::account::account_changes();
    let cancelled = async {
        // Account notifications are process-local hints; another Desktop/CLI
        // can change the protected store without notifying this process.
        let mut poll = tokio::time::interval(Duration::from_secs(3));
        poll.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            if *stopped.borrow() || account().ok().as_ref() != Some(&owner.account) {
                break;
            }
            tokio::select! { _ = stopped.changed() => {}, _ = poll.tick() => {}, result = accounts.changed() => if result.is_err() { break; } }
        }
    };
    let work = async {
        let mut fps = 30;
        let mut screen = owner.initial_screen.clone();
        let mut failures = 0u32;
        let mut first_failure = None;
        let mut software_decoder = false;
        let mut has_presented = false;
        loop {
            // Native presenters intentionally stop acknowledging presentation
            // while minimized. Do not create replacement sessions in that
            // state or spend the network recovery deadline waiting for a user.
            let hidden_at = Instant::now();
            while !viewer_visible(&window) {
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            if let Some(started) = first_failure.as_mut() {
                *started += hidden_at.elapsed();
            }
            // Input and SAS belong to the previous generation. Never replay
            // queued actions into a newly opened login desktop.
            while let Ok(command) = commands.try_recv() {
                match command {
                    Command::Screen(id) => screen = Some(id),
                    Command::Fps(value) => fps = value,
                    _ => {}
                }
            }
            publish(
                &window,
                &owner,
                if failures == 0 {
                    "connecting"
                } else {
                    "reconnecting"
                },
                None,
                None,
            );
            let mut first_presented = None;
            let result = stream(
                &window,
                &owner,
                &mut commands,
                parent,
                &mut fps,
                &mut screen,
                &mut first_presented,
                software_decoder,
            )
            .await;
            has_presented |= first_presented.is_some();
            match result {
                Ok(true) => continue,
                Ok(false) => break,
                Err(error) => {
                    let recoverable = recovery::can_retry(
                        error.recoverable,
                        error.device_not_found,
                        has_presented,
                    );
                    // Automatic recovery clears the UI error. Keep its cause
                    // in the existing diagnostic log before replacing status.
                    tracing::warn!(
                        window = window.label(),
                        renderer = error.renderer,
                        recoverable,
                        error = %error.message,
                        "remote desktop stream failed"
                    );
                    if error.renderer && !software_decoder {
                        // Decode/render failure gets one software attempt in a
                        // fresh session and input lease. Network/auth failures never
                        // change codec selection or replay previous input.
                        software_decoder = true;
                        failures += 1;
                        publish(&window, &owner, "reconnecting", None, None);
                        continue;
                    }
                    // A single frame followed by failure must not create an
                    // endless restart loop. Reset only after a stable interval.
                    if first_presented
                        .is_some_and(|at: Instant| at.elapsed() >= Duration::from_secs(5))
                    {
                        failures = 0;
                        first_failure = None;
                    }
                    if recoverable
                        && let Some(delay) =
                            recovery::retry_delay(&mut first_failure, failures, Instant::now())
                    {
                        failures = failures.saturating_add(1);
                        publish(&window, &owner, "reconnecting", None, None);
                        tokio::time::sleep(delay).await;
                        continue;
                    }
                    if error.occupied {
                        takeover::publish_occupied(&window,&owner).await;
                    } else if error.message == "desktop_taken_over" {
                        publish(&window,&owner,"taken_over",None,None);
                    } else { publish(&window, &owner, "failed", None, Some(error.message)); }
                    loop {
                        match commands.recv().await {
                            Some(Command::Retry) => {
                                screen = None;
                                break;
                            }
                            Some(Command::Fps(value)) => {
                                fps = value;
                                break;
                            }
                            Some(Command::Screen(value)) => {
                                screen = Some(value);
                                break;
                            }
                            Some(Command::Input(..) | Command::SecureAttention(_)) => continue,
                            None => return,
                        }
                    }
                    failures = 0;
                    first_failure = None;
                }
            }
        }
    };
    tokio::select! { _ = work => {}, _ = cancelled => {} }
    owner.stop.send_replace(true);
    publish(&window, &owner, "ended", None, None);
}
async fn stream(
    window: &WebviewWindow,
    owner: &Owner,
    commands: &mut mpsc::Receiver<Command>,
    parent: usize,
    fps: &mut u16,
    screen: &mut Option<String>,
    first_presented: &mut Option<Instant>,
    software_decoder: bool,
) -> Result<bool, StreamFailure> {
    let device = owner
        .runtime
        .resolve_device_code(owner.code)
        .await
        .map_err(StreamFailure::from)?;
    // The verified target environment identifies the remote OS, never the host OS.
    let remote_os = owner
        .runtime
        .current_environment(device)
        .await
        .ok()
        .map(|target| target.execution.os_family);
    let connection_path = owner
        .runtime
        .connection_path(device)
        .await
        .map(|path| match path {
            ConnectionPath::Direct => "p2p",
            ConnectionPath::Relay => "relay",
            ConnectionPath::Unknown => "unknown",
        });
    owner.status.send_modify(|status| {
        status.remote_os = remote_os;
        status.connection_path = connection_path;
    });
    let opened = owner
        .runtime
        .open_remote_desktop(device, screen.clone(), *fps)
        .await;
    let mut session = match opened {
        Err(pab_bridge::RuntimeError::Bridge(pab_bridge::BridgeError::RemoteDesktop(
            pab_bridge::RemoteDesktopError::Rejected {
                code: pab_protocol::DesktopErrorCode::NotFound,
                ..
            },
        ))) if screen.is_some() => {
            // Open's NotFound means the selected output disappeared. A fresh
            // primary-screen session waits for its first frame; never replay old input.
            *screen = None;
            owner
                .runtime
                .open_remote_desktop(device, None, *fps)
                .await
                .map_err(StreamFailure::from)?
        }
        other => other.map_err(StreamFailure::from)?,
    };
    let executable = std::env::current_exe().map_err(|e| e.to_string())?;
    let prefix = vec!["--media-worker".into()];
    loop {
        let started = tokio::time::timeout(
            Duration::from_secs(10),
            open_native_viewer(
                window,
                &executable,
                &prefix,
                &session.opened().config,
                parent,
                software_decoder,
            ),
        )
        .await
        .map_err(|_| StreamFailure::renderer("native viewer startup timed out"))
        .and_then(|result| result.map_err(StreamFailure::renderer));
        let (mut viewer, mut native_input) = match started {
            Ok(viewer) => viewer,
            Err(error) => {
                let _ = tokio::time::timeout(Duration::from_secs(2), session.close()).await;
                return Err(error);
            }
        };
        // The cursor owns a separate remote stream and native submitter. It
        // must stay alive across a pending video read on a static desktop.
        #[cfg(any(windows, target_os = "macos", target_os = "linux"))]
        let cursor_source = if session.supports_cursor() {
            match session.open_cursor().await {
                Ok(source) => Some(source),
                Err(error) => {
                    tracing::warn!(%error, "independent remote cursor unavailable for this generation");
                    None
                }
            }
        } else {
            None
        };
        #[cfg(any(windows, target_os = "macos", target_os = "linux"))]
        let cursor_renderer = viewer.cursor_renderer().map_err(StreamFailure::renderer)?;
        #[cfg(any(windows, target_os = "macos", target_os = "linux"))]
        let cursor_work = async move {
            let mut source = cursor_source;
            let mut renderer = cursor_renderer;
            // The OS owns pointer motion. Only remote shapes affect the local
            // cursor; remote positions must never move or paint our pointer.
            tokio::time::timeout(Duration::from_secs(5), renderer.local_pointer()).await
                .map_err(|_| StreamFailure::renderer("local pointer setup timed out"))?
                .map_err(StreamFailure::renderer)?;
            let mut overlay = owner.overlay.subscribe();
            let mut fullscreen = owner.fullscreen.subscribe();
            let mut tools_position = owner.tools_position.subscribe();
            let mut tools_regions = owner.tools_regions.subscribe();
            overlay.mark_changed();
            fullscreen.mark_changed();
            tools_position.mark_changed();
            tools_regions.mark_changed();
            loop {
                // Keep an in-progress cursor read alive across local HUD updates.
                // Cancelling/restarting it could discard a partial cursor packet.
                let received = {
                    let next = async {
                        match source.as_mut() {
                            Some(source) => source.next_update().await,
                            None => std::future::pending().await,
                        }
                    };
                    tokio::pin!(next);
                    loop {
                        tokio::select! {
                            update = &mut next => break update,
                            changed = fullscreen.changed() => {
                                changed.map_err(|_| StreamFailure::renderer("viewer layout closed"))?;
                                let enabled = *fullscreen.borrow_and_update();
                                tokio::time::timeout(Duration::from_secs(5), renderer.fullscreen(enabled)).await
                                    .map_err(|_| StreamFailure::renderer("viewer layout submission timed out"))?
                                    .map_err(StreamFailure::renderer)?;
                            }
                            changed = overlay.changed() => {
                                changed.map_err(|_| StreamFailure::renderer("viewer overlay closed"))?;
                                let text = overlay.borrow_and_update().clone();
                                tokio::time::timeout(Duration::from_secs(5), renderer.overlay(&text)).await
                                    .map_err(|_| StreamFailure::renderer("viewer overlay submission timed out"))?
                                    .map_err(StreamFailure::renderer)?;
                            }
                            changed = tools_position.changed() => {
                                changed.map_err(|_| StreamFailure::renderer("viewer tools closed"))?;
                                let position = *tools_position.borrow_and_update();
                                #[cfg(not(windows))]
                                {
                                    let (x, y) = position.native();
                                    tokio::time::timeout(Duration::from_secs(5), renderer.tools_position(x, y)).await
                                        .map_err(|_| StreamFailure::renderer("viewer tools position submission timed out"))?
                                        .map_err(StreamFailure::renderer)?;
                                }
                                #[cfg(windows)]
                                let _ = position;
                            }
                            changed = tools_regions.changed() => {
                                changed.map_err(|_| StreamFailure::renderer("viewer tools regions closed"))?;
                                let regions = *tools_regions.borrow_and_update();
                                #[cfg(windows)]
                                {
                                    tokio::time::timeout(Duration::from_secs(5), renderer.tools_regions(regions.bounds)).await
                                        .map_err(|_| StreamFailure::renderer("viewer tools regions submission timed out"))?
                                        .map_err(StreamFailure::renderer)?;
                                }
                                owner.applied_tools_regions.send_replace(regions.revision);
                            }
                        }
                    }
                };
                let update = match received {
                    Ok(update) => update,
                    Err(error) => {
                        tracing::warn!(%error, "independent remote cursor source ended");
                        // Remote cursor failure is independent of video and
                        // input. Erase its last image and leave the viewer.
                        tokio::time::timeout(Duration::from_secs(5), renderer.clear())
                            .await
                            .map_err(|_| StreamFailure::renderer("native cursor clear timed out"))?
                            .map_err(StreamFailure::renderer)?;
                        source = None;
                        continue;
                    }
                };
                // A local partial pipe write cannot be reused. Such an
                // error retires this native generation, like video IO.
                tokio::time::timeout(Duration::from_secs(5), renderer.submit(&update))
                    .await
                    .map_err(|_| StreamFailure::renderer("native cursor submission timed out"))?
                    .map_err(StreamFailure::renderer)?;
            }
            #[allow(unreachable_code)]
            Ok::<(), StreamFailure>(())
        };
        #[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
        let cursor_work = std::future::pending::<Result<(), StreamFailure>>();
        publish(
            window,
            owner,
            "viewing",
            Some(session.opened().clone()),
            None,
        );
        let control = session.input_control();
        let clipboard = clipboard::Bridge::new(window, owner, InputGeneration::from(session.opened()), session.clipboard_control())
            .map_err(StreamFailure::renderer)?;
        let clipboard_work = clipboard.run();
        let supported = session.opened().input_supported;
        let input_generation = InputGeneration::from(session.opened());
        let (ready, mut ready_rx) = watch::channel(false);
        // These are independent futures for the entire generation. Mouse/keys
        // and toolbar commands never cancel a partially-read compressed frame.
        let mut presentations = viewer.presentations();
        let acknowledgements = session.presentation_control();
        let mut quality = session.quality_control();
        let mut diagnostics = quality.clone();
        let network = quality.clone();
        let counters = std::sync::Mutex::new(pab_remote_desktop::ViewerDiagnostics::new(Instant::now()));
        let remote = std::sync::Mutex::new(None::<(pab_protocol::DesktopDiagnosticsSnapshot, Instant)>);
        let diagnostics_work = async {
            let mut timer = tokio::time::interval(Duration::from_secs(2));
            timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                timer.tick().await;
                match diagnostics.diagnostics().await {
                    Ok(snapshot) => *remote.lock().unwrap() = Some((snapshot, Instant::now())),
                    Err(error) => {
                        // Unsupported old peers keep their original video and
                        // quality streams. Do not retry or restart media here.
                        tracing::debug!(%error, "remote desktop pipeline diagnostics unavailable");
                        break;
                    }
                }
            }
            std::future::pending::<()>().await;
        };
        let performance_work = async {
            let mut timer = tokio::time::interval(Duration::from_secs(2));
            timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            let mut last_log = Instant::now();
            let mut was_stalled = false;
            loop {
                timer.tick().await;
                let now = Instant::now();
                let local = counters.lock().unwrap().snapshot(now);
                let (host, age) = remote.lock().unwrap().as_ref().map(|(snapshot, at)|
                    (Some(snapshot.clone()), Some(now.saturating_duration_since(*at).as_millis().min(u64::MAX as u128) as u64)))
                    .unwrap_or((None, None));
                let path = match network.connection_path() {
                    Some(pab_bridge::ConnectionPath::Direct) => Some("p2p"),
                    Some(pab_bridge::ConnectionPath::Relay) => Some("relay"),
                    _ => None,
                };
                let snapshot = ViewerPerformance { session_id: input_generation.session,
                    generation: input_generation.generation, local, remote: host, remote_age_ms: age,
                    network_rtt_ms: network.network_rtt().map(|rtt| rtt.as_secs_f64() * 1000.0),
                    connection_path: path, visible: viewer_visible(window) };
                let stalled = snapshot.visible && (snapshot.local.oldest_pending_ms.is_some_and(|age| age >= 2000)
                    || snapshot.remote.as_ref().is_some_and(|host| host.oldest_unpresented_ms.is_some_and(|age| age >= 2000)));
                if stalled != was_stalled || last_log.elapsed() >= Duration::from_secs(30) {
                    tracing::info!(window = window.label(), stalled,
                        acknowledgements = ?acknowledgements.trace(),
                        pipeline = %serde_json::to_string(&snapshot).unwrap_or_default(),
                        "remote desktop pipeline progress");
                    last_log = now; was_stalled = stalled;
                }
                owner.status.send_modify(|status| {
                    status.connection_path = path;
                    status.performance = Some(snapshot.clone());
                });
                let _ = window.emit_to(window.label(), "desktop-viewer-performance", snapshot);
            }
        };
        let quality_work = async {
            let mut timer = tokio::time::interval(Duration::from_secs(2));
            timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                timer.tick().await;
                let snapshot = match quality.snapshot().await {
                    Ok(snapshot) => snapshot,
                    // Older peers may not provide this optional diagnostic.
                    // Its failure must not affect capture, input or other streams.
                    Err(error) => {
                        tracing::debug!(%error, "remote desktop quality diagnostics unavailable");
                        break;
                    }
                };
                let mut changed = false;
                owner.status.send_modify(|status| {
                    if status.opened.as_ref().is_some_and(|opened| {
                        opened.config.session_id == snapshot.session_id
                            && opened.config.generation == snapshot.generation
                    }) && status.quality.as_ref() != Some(&snapshot)
                    {
                        status.quality = Some(snapshot.clone());
                        changed = true;
                    }
                });
                if changed {
                    let _ = window.emit_to(window.label(), "desktop-viewer-quality", snapshot);
                }
            }
            std::future::pending::<()>().await;
        };
        let video = async {
            let submit = async {
                loop {
                    let frame = session
                        .next_frame_when_changed()
                        .await
                        .map_err(StreamFailure::from)?;
                    let received = Instant::now();
                    counters.lock().unwrap().received(frame.header.frame_id, frame.bytes.len(), received);
                    recovery::submit_with_visible_budget(
                        viewer.submit(&frame),
                        || viewer_visible(window),
                        Duration::from_secs(5),
                    )
                    .await
                    .ok_or_else(|| StreamFailure::renderer("native decoder submission timed out"))?
                    .map_err(StreamFailure::renderer)?;
                    counters.lock().unwrap().submitted(frame.header.frame_id, received.elapsed());
                }
                #[allow(unreachable_code)]
                Ok::<(), StreamFailure>(())
            };
            let output = async {
                loop {
                    let header = presentations
                        .next()
                        .await
                        .map_err(StreamFailure::renderer)?;
                    counters.lock().unwrap().presented(header.frame_id, Instant::now());
                    acknowledgements
                        .report_presented(&header)
                        .map_err(StreamFailure::from)?;
                    if !*ready.borrow() {
                        first_presented.get_or_insert_with(Instant::now);
                        owner.status.send_modify(|status| {
                            status.frame_ready = true;
                            status.decoder = presentations.decoder();
                        });
                        publish_input(window, owner, supported, false);
                        ready.send_replace(true);
                    }
                }
                #[allow(unreachable_code)]
                Ok::<(), StreamFailure>(())
            };
            tokio::try_join!(submit, output)?;
            Ok::<(), StreamFailure>(())
        };
        let interaction = async {
            let mut enabled = false;
            let mut clipboard_shortcuts = clipboard::Shortcuts::default();
            let mut paste_work: Option<std::pin::Pin<Box<dyn std::future::Future<Output=bool> + Send + '_>>> = None;
            let mut paste_chord = None;
            loop {
                tokio::select! {
                    biased;
                    command = commands.recv() => match command {
                        Some(Command::Input(value, target)) if target == input_generation => {
                            clipboard_shortcuts = clipboard::Shortcuts::default();
                            paste_work=None; paste_chord=None;
                            owner.input_requested.store(value, Ordering::Relaxed);
                            if value && (!supported || !*ready_rx.borrow_and_update()) {
                                publish_input(window, owner, supported && *ready_rx.borrow(), false);
                                continue;
                            }
                            // Drain old local events before changing remote ownership.
                            tokio::time::timeout(Duration::from_secs(3), native_input.set_enabled(false)).await
                                .map_err(|_| StreamFailure::renderer("native input mode timed out"))?.map_err(StreamFailure::renderer)?;
                            control.set_enabled(value).await.map_err(StreamFailure::from)?;
                            if value {
                                tokio::time::timeout(Duration::from_secs(3), native_input.set_enabled(true)).await
                                    .map_err(|_| StreamFailure::renderer("native input mode timed out"))?.map_err(StreamFailure::renderer)?;
                            }
                            enabled = value;
                            publish_input(window, owner, supported && *ready_rx.borrow(), enabled);
                        }
                        Some(Command::SecureAttention(target)) if target == input_generation => {
                            clipboard_shortcuts = clipboard::Shortcuts::default();
                            paste_work=None; paste_chord=None;
                            if !enabled { continue; }
                            // Stop local collection and retire held remote keys
                            // before the system changes desktops. SAS is sent
                            // once through the existing authenticated service.
                            tokio::time::timeout(Duration::from_secs(3), native_input.set_enabled(false)).await
                                .map_err(|_| StreamFailure::renderer("native input mode timed out"))?.map_err(StreamFailure::renderer)?;
                            control.set_enabled(false).await.map_err(StreamFailure::from)?;
                            publish_input(window, owner, false, false);
                            // Desktop handover may close the helper before its SAS reply.
                            // Preserve lifecycle errors so the outer loop restores video
                            // without sending SecureAttention a second time.
                            owner.runtime.desktop_input(device, pab_protocol::DesktopInputEvent::SecureAttention)
                                .await.map_err(StreamFailure::from)?;
                            return Ok(Some(Command::Retry));
                        }
                        Some(Command::Input(..) | Command::SecureAttention(_)) => continue,
                        other => return Ok::<_, StreamFailure>(other),
                    },
                    ready = ready_rx.changed() => {
                        if ready.is_err() { return Ok(None); }
                        if *ready_rx.borrow_and_update() && supported && owner.input_requested.load(Ordering::Relaxed) {
                            control.set_enabled(true).await.map_err(StreamFailure::from)?;
                            tokio::time::timeout(Duration::from_secs(3), native_input.set_enabled(true)).await
                                .map_err(|_| StreamFailure::renderer("native input mode timed out"))?
                                .map_err(StreamFailure::renderer)?;
                            enabled = true;
                            publish_input(window, owner, true, true);
                        }
                    }
                    event = native_input.next_event() => {
                        match event.map_err(StreamFailure::renderer)? {
                            pab_desktop_media::NativeViewerEvent::Input(event) => {
                                if enabled {
                                    if !matches!(event, pab_protocol::RemoteDesktopInput::ReleaseAll) { clipboard.activate(); }
                                    let (paste, copied) = clipboard_shortcuts.observe(&event);
                                    if clipboard_shortcuts.swallow(&event) { continue; }
                                    if paste {
                                        paste_chord=Some(clipboard_shortcuts.begin(&event));
                                        paste_work=Some(Box::pin(clipboard.before_paste()));
                                        continue;
                                    }
                                    if clipboard::Shortcuts::cancels_paste(&event) {paste_work=None;paste_chord=None;}
                                    if matches!(event,pab_protocol::RemoteDesktopInput::ReleaseAll){clipboard.deactivate();}
                                    control.send(event).await.map_err(StreamFailure::from)?;
                                    if copied { clipboard.copied(); }
                                }
                            }
                            pab_desktop_media::NativeViewerEvent::ExitFullscreen => {
                                paste_work=None;paste_chord=None;
                                // Native focus must consume Esc locally, including its key-up.
                                chrome::set_fullscreen(window, owner, false).map_err(StreamFailure::renderer)?;
                            }
                            pab_desktop_media::NativeViewerEvent::Tools { position } => {
                                if let Some((x, y)) = position {
                                    let position = tools_menu::Position::from_native(x, y);
                                    owner.tools_position.send_replace(position);
                                    let _ = window.emit_to(window.label(), "desktop-viewer-tools-position", position);
                                    if let Err(error) = position.save().await {
                                        tracing::warn!(%error, "could not save floating tools position");
                                    }
                                } else {
                                    let _ = window.emit_to(window.label(), "desktop-viewer-tools-open", ());
                                }
                            }
                            pab_desktop_media::NativeViewerEvent::DismissTools => {
                                let _ = window.emit_to(window.label(), "desktop-viewer-tools-dismiss", ());
                            }
                            pab_desktop_media::NativeViewerEvent::Focus { enabled: collecting, focused, foreground, requests, failures } => {
                                if !collecting || !focused || !foreground {paste_work=None;paste_chord=None;}
                                // Prepare native file formats before the first
                                // right-click. The viewer can own the clipboard
                                // while its toolbar has focus; keyboard replay
                                // still requires the focused capture surface.
                                if collecting && foreground {clipboard.activate();} else {clipboard.deactivate();}
                                tracing::info!(window = window.label(), session = %input_generation.session,
                                    generation = input_generation.generation, collecting, focused, foreground,
                                    focus_requests = requests, focus_failures = failures,
                                    "remote desktop keyboard collection focus");
                            }
                        }
                    }
                    synced = async { match paste_work.as_mut() {Some(work)=>work.await,None=>std::future::pending().await} } => {
                        paste_work=None;
                        if let Some(chord)=paste_chord.take() {
                            if synced && enabled && clipboard.paste_allowed() {
                                for event in clipboard_shortcuts.replay(chord) {control.send(event).await.map_err(StreamFailure::from)?;}
                            }
                        }
                    }
                }
            }
        };
        let outcome = tokio::select! {
            result = video => result.map(|_| None),
            result = interaction => result,
            result = cursor_work => result.map(|_| None),
            _ = quality_work => unreachable!("quality polling does not complete the viewer"),
            _ = diagnostics_work => unreachable!("diagnostics polling does not complete the viewer"),
            _ = performance_work => unreachable!("performance polling does not complete the viewer"),
            _ = clipboard_work => unreachable!("clipboard polling does not complete the viewer"),
        };
        let _=tokio::time::timeout(Duration::from_secs(2),clipboard.clear_files()).await;
        if let Err(error) = &outcome {
            tracing::warn!(window = window.label(), error = %error.message,
                acknowledgements = ?acknowledgements.trace(),
                session = %input_generation.session, generation = input_generation.generation,
                local = %serde_json::to_string(&counters.lock().unwrap().snapshot(Instant::now())).unwrap_or_default(),
                remote = ?remote.lock().unwrap().as_ref().map(|(snapshot, at)| (snapshot, at.elapsed().as_millis())),
                "remote desktop pipeline ended");
        }
        drop(viewer);
        let command = match outcome {
            Ok(command) => command,
            Err(error) => {
                let taken_over=session.was_taken_over().await;
                // Retire this owner's remote slot before reopening. Dropping
                // alone schedules cleanup asynchronously and can race Busy.
                let _ = tokio::time::timeout(Duration::from_secs(2), session.close()).await;
                return Err(if taken_over { "desktop_taken_over".into() } else { error });
            }
        };
        match command {
            Some(Command::Screen(id)) => {
                publish(
                    window,
                    owner,
                    "switching",
                    Some(session.opened().clone()),
                    None,
                );
                if let Err(error) = session.select_screen(id.clone()).await {
                    let missing = matches!(
                        error,
                        pab_bridge::RemoteDesktopError::Rejected {
                            code: pab_protocol::DesktopErrorCode::NotFound,
                            ..
                        }
                    );
                    let _ = tokio::time::timeout(Duration::from_secs(2), session.close()).await;
                    if missing {
                        *screen = None;
                        return Ok(true);
                    }
                    return Err(error.into());
                }
                *screen = Some(id);
            }
            Some(Command::Fps(value)) => {
                *fps = value;
                session.close().await.map_err(StreamFailure::from)?;
                return Ok(true);
            }
            Some(Command::Retry) => {
                session.close().await.map_err(StreamFailure::from)?;
                return Ok(true);
            }
            Some(Command::Input(..) | Command::SecureAttention(_)) => {
                unreachable!("input commands are handled within the generation")
            }
            None => {
                let _ = session.close().await;
                return Ok(false);
            }
        }
    }
}

async fn open_native_viewer(
    window: &WebviewWindow,
    path: &std::path::PathBuf,
    prefix: &[String],
    config: &pab_protocol::DesktopVideoConfig,
    parent: usize,
    software: bool,
) -> Result<
    (NativeViewer, pab_desktop_media::NativeViewerInput),
    Box<dyn std::error::Error + Send + Sync>,
> {
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        let _ = window;
        NativeViewer::open_interactive_with_software(path, prefix, config, parent, software).await
    }
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    {
        let _ = (path, prefix, parent);
        let app = window.app_handle().clone();
        let dispatch: pab_desktop_media::MainThreadDispatch = Arc::new(move |work| {
            app.run_on_main_thread(work)
                .map_err(|error| error.to_string())
        });
        let host = window.clone();
        let config = config.clone();
        let runtime = tokio::runtime::Handle::current();
        let (sender, receiver) = tokio::sync::oneshot::channel();
        window.app_handle().run_on_main_thread(move || {
            if sender.is_closed() {
                return;
            }
            let _entered = runtime.enter();
            #[cfg(target_os = "macos")]
            let result = host
                .ns_window()
                .map_err(|error| {
                    Box::<dyn std::error::Error + Send + Sync>::from(error.to_string())
                })
                .and_then(|parent| {
                    // SAFETY: get the live NSWindow on its owning main thread;
                    // no raw address comes from a webview or remote message.
                    unsafe { NativeViewer::create(parent, &config, software, dispatch) }
                });
            #[cfg(target_os = "linux")]
            let result = {
                use gtk::glib::object::ObjectType;
                let _ = software; // Linux currently uses the bundled software decoder.
                host.gtk_window()
                    .map_err(|error| {
                        Box::<dyn std::error::Error + Send + Sync>::from(error.to_string())
                    })
                    .and_then(|parent| {
                        // SAFETY: this live host-owned GtkWindow is obtained on
                        // the GTK main thread; its pointer never crosses IPC.
                        unsafe {
                            NativeViewer::create_interactive(
                                parent.as_ptr().cast(),
                                &config,
                                dispatch,
                            )
                        }
                    })
            };
            // If startup was cancelled while queued, dropping this result also
            // retires its native view and input sink on the owning thread.
            let _ = sender.send(result);
        })?;
        receiver
            .await
            .map_err(|_| "native view creation interrupted")?
    }
}
