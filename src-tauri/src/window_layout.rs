use screen_watch_core::{
    data_dir::user_data_dir,
    profile::{
        read_window_placement_at, save_window_placement_at, WindowGeometry, WindowGeometryMode,
        WindowPlacement,
    },
};
use std::{
    io,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc::{self, Receiver, RecvTimeoutError, Sender, SyncSender},
        Mutex, MutexGuard,
    },
    thread,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager, Monitor, PhysicalPosition, PhysicalSize, Window, WindowEvent};

const MAIN_WINDOW_LABEL: &str = "main";
const TASKBAR_PLACEHOLDER_COORD: i32 = -30_000;
const MIN_VISIBLE_WIDTH: u32 = 200;
const MIN_VISIBLE_HEIGHT: u32 = 120;
const SAVE_DEBOUNCE: Duration = Duration::from_millis(200);
const FLUSH_TIMEOUT: Duration = Duration::from_secs(5);
const RESTORE_QUIET_PERIOD: Duration = Duration::from_millis(500);
const RESTORE_MAX_DELAY: Duration = Duration::from_secs(3);

pub struct WindowLayoutState {
    restoring: AtomicBool,
    restore_generation: AtomicU64,
    cached: Mutex<Option<WindowPlacement>>,
    writer: Sender<WriterCommand>,
}

impl Default for WindowLayoutState {
    fn default() -> Self {
        let (writer, receiver) = mpsc::channel();
        thread::Builder::new()
            .name("window-layout-writer".to_string())
            .spawn(move || run_writer(receiver))
            .expect("failed to start window layout writer");
        Self {
            restoring: AtomicBool::new(false),
            restore_generation: AtomicU64::new(0),
            cached: Mutex::new(None),
            writer,
        }
    }
}

impl WindowLayoutState {
    fn begin_restore(&self) {
        self.restore_generation.store(0, Ordering::SeqCst);
        self.restoring.store(true, Ordering::SeqCst);
    }

    fn finish_restore(&self) {
        self.restoring.store(false, Ordering::SeqCst);
    }

    fn is_restoring(&self) -> bool {
        self.restoring.load(Ordering::SeqCst)
    }

    fn note_restore_event(&self) {
        self.restore_generation.fetch_add(1, Ordering::SeqCst);
    }

    fn restore_generation(&self) -> u64 {
        self.restore_generation.load(Ordering::SeqCst)
    }

    fn cached(&self) -> Option<WindowPlacement> {
        self.cached_guard().clone()
    }

    fn update(&self, placement: WindowPlacement, persist: bool) -> io::Result<bool> {
        let mut cached = self.cached_guard();
        let changed = cached.as_ref() != Some(&placement);
        if changed {
            *cached = Some(placement.clone());
        }
        drop(cached);
        if persist && changed {
            self.writer
                .send(WriterCommand::Save(placement))
                .map_err(|_| {
                    io::Error::new(io::ErrorKind::BrokenPipe, "window layout writer stopped")
                })?;
        }
        Ok(changed)
    }

    fn flush(&self) -> io::Result<()> {
        let (reply, response) = mpsc::sync_channel(1);
        self.writer
            .send(WriterCommand::Flush {
                placement: self.cached(),
                reply,
            })
            .map_err(|_| {
                io::Error::new(io::ErrorKind::BrokenPipe, "window layout writer stopped")
            })?;
        response.recv_timeout(FLUSH_TIMEOUT).map_err(|error| {
            io::Error::new(
                io::ErrorKind::TimedOut,
                format!("window layout flush timed out: {error}"),
            )
        })?
    }

    fn cached_guard(&self) -> MutexGuard<'_, Option<WindowPlacement>> {
        self.cached
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

enum WriterCommand {
    Save(WindowPlacement),
    Flush {
        placement: Option<WindowPlacement>,
        reply: SyncSender<io::Result<()>>,
    },
}

fn run_writer(receiver: Receiver<WriterCommand>) {
    let mut pending = None;
    let mut last_saved = None;

    'worker: loop {
        let command = match receiver.recv() {
            Ok(command) => command,
            Err(_) => {
                let _ = persist_pending(&mut pending, &mut last_saved);
                break;
            }
        };
        match command {
            WriterCommand::Save(placement) => {
                pending = Some(placement);
                loop {
                    match receiver.recv_timeout(SAVE_DEBOUNCE) {
                        Ok(WriterCommand::Save(placement)) => pending = Some(placement),
                        Ok(WriterCommand::Flush { placement, reply }) => {
                            if placement.is_some() {
                                pending = placement;
                            }
                            let _ = reply.send(persist_pending(&mut pending, &mut last_saved));
                            break;
                        }
                        Err(RecvTimeoutError::Timeout) => {
                            if let Err(error) = persist_pending(&mut pending, &mut last_saved) {
                                eprintln!("window layout was not saved: {error}");
                            }
                            break;
                        }
                        Err(RecvTimeoutError::Disconnected) => {
                            let _ = persist_pending(&mut pending, &mut last_saved);
                            break 'worker;
                        }
                    }
                }
            }
            WriterCommand::Flush { placement, reply } => {
                if placement.is_some() {
                    pending = placement;
                }
                let _ = reply.send(persist_pending(&mut pending, &mut last_saved));
            }
        }
    }
}

fn persist_pending(
    pending: &mut Option<WindowPlacement>,
    last_saved: &mut Option<WindowPlacement>,
) -> io::Result<()> {
    let Some(placement) = pending.take() else {
        return Ok(());
    };
    if last_saved.as_ref() == Some(&placement) {
        return Ok(());
    }
    match save_window_placement_at(user_data_dir(), &placement) {
        Ok(_) => {
            *last_saved = Some(placement);
            Ok(())
        }
        Err(error) => {
            *pending = Some(placement);
            Err(error)
        }
    }
}

pub fn apply_saved_window_geometry(app: &AppHandle) {
    let Some(webview_window) = app.get_webview_window(MAIN_WINDOW_LABEL) else {
        return;
    };
    let window = webview_window.as_ref().window();
    let state = app.state::<WindowLayoutState>();
    state.begin_restore();

    match read_window_placement_at(user_data_dir()) {
        Ok(Some(saved)) => match restore_window_placement(&window, &saved) {
            Ok(normalized) => {
                if let Err(error) = state.update(normalized, false).and_then(|_| state.flush()) {
                    eprintln!("normalized window layout was not saved: {error}");
                }
            }
            Err(error) => {
                eprintln!("saved window layout ignored: {error}");
                seed_current_placement(&state, &window);
            }
        },
        Ok(None) => seed_current_placement(&state, &window),
        Err(error) => {
            eprintln!("saved window layout ignored: {error}");
            seed_current_placement(&state, &window);
        }
    }
    schedule_restore_completion(app.clone());
}

fn schedule_restore_completion(app: AppHandle) {
    thread::spawn(move || {
        let deadline = Instant::now() + RESTORE_MAX_DELAY;
        let mut observed_generation = {
            let Some(state) = app.try_state::<WindowLayoutState>() else {
                return;
            };
            state.restore_generation()
        };
        loop {
            thread::sleep(RESTORE_QUIET_PERIOD);
            let current_generation = {
                let Some(state) = app.try_state::<WindowLayoutState>() else {
                    return;
                };
                state.restore_generation()
            };
            if current_generation == observed_generation || Instant::now() >= deadline {
                break;
            }
            observed_generation = current_generation;
        }
        let app_for_main = app.clone();
        let _ = app.run_on_main_thread(move || {
            let state = app_for_main.state::<WindowLayoutState>();
            if !state.is_restoring() {
                return;
            }
            let result = app_for_main
                .get_webview_window(MAIN_WINDOW_LABEL)
                .map(|webview_window| {
                    update_window_placement_impl(
                        &state,
                        &webview_window.as_ref().window(),
                        None,
                        None,
                        None,
                        true,
                        true,
                    )
                });
            state.finish_restore();
            if let Some(Err(error)) = result {
                eprintln!("settled window layout was not saved: {error}");
            }
        });
    });
}

fn seed_current_placement(state: &WindowLayoutState, window: &Window) {
    if let Ok(placement) = placement_from_window(window, None, None, None, false) {
        let _ = state.update(placement, false);
    }
}

pub fn handle_window_event(window: &Window, event: &WindowEvent) {
    if window.label() != MAIN_WINDOW_LABEL {
        return;
    }
    let state = window.state::<WindowLayoutState>();
    if state.is_restoring() {
        if matches!(event, WindowEvent::CloseRequested { .. }) {
            state.finish_restore();
        } else {
            if matches!(
                event,
                WindowEvent::Resized(_)
                    | WindowEvent::Moved(_)
                    | WindowEvent::ScaleFactorChanged { .. }
            ) {
                state.note_restore_event();
            }
            return;
        }
    }

    let result = match event {
        WindowEvent::Resized(size) => {
            update_window_placement(&state, window, Some(*size), None, None, true)
        }
        WindowEvent::Moved(position) => {
            update_window_placement(&state, window, None, Some(*position), None, true)
        }
        WindowEvent::ScaleFactorChanged {
            scale_factor,
            new_inner_size,
            ..
        } => update_window_placement(
            &state,
            window,
            Some(*new_inner_size),
            None,
            Some(*scale_factor),
            false,
        ),
        WindowEvent::CloseRequested { .. } => {
            update_window_placement(&state, window, None, None, None, true)
        }
        WindowEvent::Destroyed => state.flush().map(|_| false),
        _ => Ok(false),
    };

    if let Err(error) = result {
        eprintln!("window layout event was not saved: {error}");
    }
}

pub fn flush(app: &AppHandle) {
    let Some(state) = app.try_state::<WindowLayoutState>() else {
        return;
    };
    if let Err(error) = state.flush() {
        eprintln!("window layout flush failed: {error}");
    }
}

pub fn flush_in_background(app: AppHandle) {
    let _ = thread::Builder::new()
        .name("window-layout-flush".to_string())
        .spawn(move || flush(&app));
}

fn update_window_placement(
    state: &WindowLayoutState,
    window: &Window,
    inner_size: Option<PhysicalSize<u32>>,
    outer_position: Option<PhysicalPosition<i32>>,
    scale_factor: Option<f64>,
    persist: bool,
) -> io::Result<bool> {
    update_window_placement_impl(
        state,
        window,
        inner_size,
        outer_position,
        scale_factor,
        persist,
        false,
    )
}

fn update_window_placement_impl(
    state: &WindowLayoutState,
    window: &Window,
    inner_size: Option<PhysicalSize<u32>>,
    outer_position: Option<PhysicalPosition<i32>>,
    scale_factor: Option<f64>,
    persist: bool,
    allow_hidden: bool,
) -> io::Result<bool> {
    let visible = window.is_visible().unwrap_or(false);
    let minimized = window.is_minimized().unwrap_or(true);
    if (!visible && !allow_hidden) || minimized {
        return Ok(false);
    }

    let maximized = window.is_maximized().unwrap_or(false);
    if maximized {
        let Some(mut placement) = state
            .cached()
            .or_else(|| read_window_placement_at(user_data_dir()).ok().flatten())
        else {
            return Ok(false);
        };
        placement.maximized = true;
        placement.monitor = current_monitor_name(window).or(placement.monitor);
        placement.scale_factor = normalized_scale(
            scale_factor
                .or_else(|| window.scale_factor().ok())
                .or(placement.scale_factor)
                .unwrap_or(1.0),
        )
        .ok();
        return state.update(placement, persist);
    }

    let placement = placement_from_window(window, inner_size, outer_position, scale_factor, false)?;
    if !should_store_placement(&placement) {
        return Ok(false);
    }
    state.update(placement, persist)
}

fn placement_from_window(
    window: &Window,
    inner_size: Option<PhysicalSize<u32>>,
    outer_position: Option<PhysicalPosition<i32>>,
    scale_factor: Option<f64>,
    maximized: bool,
) -> io::Result<WindowPlacement> {
    let scale = normalized_scale(
        scale_factor
            .or_else(|| window.scale_factor().ok())
            .unwrap_or(1.0),
    )?;
    let size = match inner_size {
        Some(size) => size,
        None => window
            .inner_size()
            .map_err(|error| io::Error::other(error.to_string()))?,
    };
    let position = match outer_position {
        Some(position) => position,
        None => window
            .outer_position()
            .map_err(|error| io::Error::other(error.to_string()))?,
    };
    WindowPlacement::new(
        WindowGeometry::new(
            physical_to_logical(size.width, scale),
            physical_to_logical(size.height, scale),
            position.x,
            position.y,
        )?,
        WindowGeometryMode::LogicalInnerPhysicalPosition,
        maximized,
        current_monitor_name(window),
        Some(scale),
    )
}

fn current_monitor_name(window: &Window) -> Option<String> {
    window
        .current_monitor()
        .ok()
        .flatten()
        .and_then(|monitor| monitor.name().cloned())
}

fn should_store_placement(placement: &WindowPlacement) -> bool {
    placement.geometry.width >= MIN_VISIBLE_WIDTH
        && placement.geometry.height >= MIN_VISIBLE_HEIGHT
        && placement.geometry.x > TASKBAR_PLACEHOLDER_COORD
        && placement.geometry.y > TASKBAR_PLACEHOLDER_COORD
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct FrameSize {
    width: u32,
    height: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct PhysicalRect {
    position: PhysicalPosition<i32>,
    size: PhysicalSize<u32>,
}

#[derive(Debug, Clone, PartialEq)]
struct MonitorSnapshot {
    name: Option<String>,
    bounds: PhysicalRect,
    work_area: PhysicalRect,
    scale_factor: f64,
}

impl MonitorSnapshot {
    fn from_monitor(monitor: &Monitor) -> Self {
        Self {
            name: monitor.name().cloned(),
            bounds: PhysicalRect {
                position: *monitor.position(),
                size: *monitor.size(),
            },
            work_area: PhysicalRect {
                position: monitor.work_area().position,
                size: monitor.work_area().size,
            },
            scale_factor: monitor.scale_factor(),
        }
    }
}

fn restore_window_placement(
    window: &Window,
    saved: &WindowPlacement,
) -> io::Result<WindowPlacement> {
    let monitors = window
        .available_monitors()
        .map_err(|error| io::Error::other(error.to_string()))?
        .iter()
        .map(MonitorSnapshot::from_monitor)
        .collect::<Vec<_>>();
    let primary = window
        .primary_monitor()
        .ok()
        .flatten()
        .map(|monitor| MonitorSnapshot::from_monitor(&monitor));
    let current_scale = normalized_scale(window.scale_factor().unwrap_or(1.0))?;
    let current_frame = window_frame_size(window).unwrap_or(FrameSize {
        width: 0,
        height: 0,
    });
    let target = select_target_monitor(
        &monitors,
        primary.as_ref(),
        saved,
        current_frame,
        current_scale,
    )
    .cloned()
    .or(primary)
    .or_else(|| monitors.first().cloned());
    let target_scale = normalized_scale(
        target
            .as_ref()
            .map(|monitor| monitor.scale_factor)
            .or(saved.scale_factor)
            .unwrap_or(current_scale),
    )?;
    let frame_hint = scale_frame_size(current_frame, current_scale, target_scale);
    let (_, outer_hint) = desired_physical_sizes(saved, target_scale, frame_hint);
    let requested_position = PhysicalPosition::new(saved.geometry.x, saved.geometry.y);
    let initial_position = target
        .as_ref()
        .map(|monitor| clamp_position(requested_position, outer_hint, monitor.work_area))
        .unwrap_or(requested_position);
    window
        .set_position(initial_position)
        .map_err(|error| io::Error::other(error.to_string()))?;

    let frame = window_frame_size(window).unwrap_or(frame_hint);
    let (mut inner_size, _) = desired_physical_sizes(saved, target_scale, frame);
    if let Some(monitor) = target.as_ref() {
        inner_size = fit_inner_size_to_work_area(inner_size, frame, monitor.work_area.size);
    }
    let outer_size = PhysicalSize::new(
        inner_size.width.saturating_add(frame.width),
        inner_size.height.saturating_add(frame.height),
    );
    let final_position = target
        .as_ref()
        .map(|monitor| clamp_position(requested_position, outer_size, monitor.work_area))
        .unwrap_or(requested_position);
    window
        .set_position(final_position)
        .map_err(|error| io::Error::other(error.to_string()))?;
    window
        .set_size(inner_size)
        .map_err(|error| io::Error::other(error.to_string()))?;

    if let (Some(monitor), Ok(actual_outer_size)) = (target.as_ref(), window.outer_size()) {
        let corrected_position =
            clamp_position(requested_position, actual_outer_size, monitor.work_area);
        if corrected_position != final_position {
            window
                .set_position(corrected_position)
                .map_err(|error| io::Error::other(error.to_string()))?;
        }
    }

    let mut normalized = placement_from_window(window, None, None, None, saved.maximized)?;
    normalized.monitor = current_monitor_name(window)
        .or_else(|| target.as_ref().and_then(|monitor| monitor.name.clone()));
    if saved.maximized {
        window
            .maximize()
            .map_err(|error| io::Error::other(error.to_string()))?;
    }
    Ok(normalized)
}

fn window_frame_size(window: &Window) -> io::Result<FrameSize> {
    let outer = window
        .outer_size()
        .map_err(|error| io::Error::other(error.to_string()))?;
    let inner = window
        .inner_size()
        .map_err(|error| io::Error::other(error.to_string()))?;
    Ok(FrameSize {
        width: outer.width.saturating_sub(inner.width),
        height: outer.height.saturating_sub(inner.height),
    })
}

fn select_target_monitor<'a>(
    monitors: &'a [MonitorSnapshot],
    primary: Option<&MonitorSnapshot>,
    placement: &WindowPlacement,
    frame: FrameSize,
    frame_scale: f64,
) -> Option<&'a MonitorSnapshot> {
    if let Some(name) = placement.monitor.as_deref() {
        if let Some(monitor) = monitors
            .iter()
            .find(|monitor| monitor.name.as_deref() == Some(name))
        {
            return Some(monitor);
        }
    }

    let mut best = None;
    let mut best_area = 0;
    for monitor in monitors {
        let target_frame = scale_frame_size(frame, frame_scale, monitor.scale_factor);
        let (_, outer_size) = desired_physical_sizes(placement, monitor.scale_factor, target_frame);
        let area = intersection_area(
            PhysicalRect {
                position: PhysicalPosition::new(placement.geometry.x, placement.geometry.y),
                size: outer_size,
            },
            monitor.bounds,
        );
        if area > best_area {
            best = Some(monitor);
            best_area = area;
        }
    }
    if best_area > 0 {
        return best;
    }

    if let Some(primary) = primary {
        if let Some(monitor) = monitors
            .iter()
            .find(|monitor| same_monitor(monitor, primary))
        {
            return Some(monitor);
        }
    }
    monitors.first()
}

fn same_monitor(left: &MonitorSnapshot, right: &MonitorSnapshot) -> bool {
    left.name == right.name
        && left.bounds.position == right.bounds.position
        && left.bounds.size == right.bounds.size
}

fn desired_physical_sizes(
    placement: &WindowPlacement,
    scale_factor: f64,
    frame: FrameSize,
) -> (PhysicalSize<u32>, PhysicalSize<u32>) {
    match placement.geometry_mode {
        WindowGeometryMode::PhysicalOuter => {
            let outer = PhysicalSize::new(placement.geometry.width, placement.geometry.height);
            let inner = PhysicalSize::new(
                outer.width.saturating_sub(frame.width).max(1),
                outer.height.saturating_sub(frame.height).max(1),
            );
            (inner, outer)
        }
        WindowGeometryMode::Legacy | WindowGeometryMode::LogicalInnerPhysicalPosition => {
            let inner = PhysicalSize::new(
                logical_to_physical(placement.geometry.width, scale_factor),
                logical_to_physical(placement.geometry.height, scale_factor),
            );
            let outer = PhysicalSize::new(
                inner.width.saturating_add(frame.width),
                inner.height.saturating_add(frame.height),
            );
            (inner, outer)
        }
    }
}

fn fit_inner_size_to_work_area(
    inner: PhysicalSize<u32>,
    frame: FrameSize,
    work_area: PhysicalSize<u32>,
) -> PhysicalSize<u32> {
    PhysicalSize::new(
        inner
            .width
            .min(work_area.width.saturating_sub(frame.width).max(1)),
        inner
            .height
            .min(work_area.height.saturating_sub(frame.height).max(1)),
    )
}

fn clamp_position(
    position: PhysicalPosition<i32>,
    outer_size: PhysicalSize<u32>,
    work_area: PhysicalRect,
) -> PhysicalPosition<i32> {
    PhysicalPosition::new(
        clamp_axis(
            position.x,
            work_area.position.x,
            work_area.size.width,
            outer_size.width,
        ),
        clamp_axis(
            position.y,
            work_area.position.y,
            work_area.size.height,
            outer_size.height,
        ),
    )
}

fn clamp_axis(value: i32, start: i32, work_extent: u32, window_extent: u32) -> i32 {
    if window_extent >= work_extent {
        return start;
    }
    let minimum = start as i64;
    let maximum = minimum + work_extent as i64 - window_extent as i64;
    (value as i64).clamp(minimum, maximum) as i32
}

fn intersection_area(left: PhysicalRect, right: PhysicalRect) -> u64 {
    let left_x2 = left.position.x as i64 + left.size.width as i64;
    let left_y2 = left.position.y as i64 + left.size.height as i64;
    let right_x2 = right.position.x as i64 + right.size.width as i64;
    let right_y2 = right.position.y as i64 + right.size.height as i64;
    let width = (left_x2.min(right_x2) - (left.position.x as i64).max(right.position.x as i64))
        .max(0) as u64;
    let height = (left_y2.min(right_y2) - (left.position.y as i64).max(right.position.y as i64))
        .max(0) as u64;
    width.saturating_mul(height)
}

fn scale_frame_size(frame: FrameSize, from_scale: f64, to_scale: f64) -> FrameSize {
    let ratio = if from_scale.is_finite() && from_scale > 0.0 {
        to_scale / from_scale
    } else {
        1.0
    };
    FrameSize {
        width: ((frame.width as f64) * ratio).round().max(0.0) as u32,
        height: ((frame.height as f64) * ratio).round().max(0.0) as u32,
    }
}

fn normalized_scale(scale_factor: f64) -> io::Result<f64> {
    if scale_factor.is_finite() && scale_factor > 0.0 {
        Ok(scale_factor)
    } else {
        Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "window scale factor must be finite and positive",
        ))
    }
}

fn logical_to_physical(value: u32, scale_factor: f64) -> u32 {
    ((value as f64) * scale_factor)
        .round()
        .clamp(1.0, u32::MAX as f64) as u32
}

fn physical_to_logical(value: u32, scale_factor: f64) -> u32 {
    ((value as f64) / scale_factor)
        .round()
        .clamp(1.0, u32::MAX as f64) as u32
}

#[cfg(test)]
mod tests {
    use super::{
        clamp_position, desired_physical_sizes, fit_inner_size_to_work_area, physical_to_logical,
        select_target_monitor, should_store_placement, FrameSize, MonitorSnapshot, PhysicalRect,
    };
    use screen_watch_core::profile::{WindowGeometry, WindowGeometryMode, WindowPlacement};
    use tauri::{PhysicalPosition, PhysicalSize};

    fn monitor(
        name: &str,
        x: i32,
        y: i32,
        width: u32,
        height: u32,
        scale_factor: f64,
    ) -> MonitorSnapshot {
        MonitorSnapshot {
            name: Some(name.to_string()),
            bounds: PhysicalRect {
                position: PhysicalPosition::new(x, y),
                size: PhysicalSize::new(width, height),
            },
            work_area: PhysicalRect {
                position: PhysicalPosition::new(x, y),
                size: PhysicalSize::new(width, height - 40),
            },
            scale_factor,
        }
    }

    fn placement(
        geometry: WindowGeometry,
        mode: WindowGeometryMode,
        monitor: Option<&str>,
    ) -> WindowPlacement {
        WindowPlacement::new(
            geometry,
            mode,
            false,
            monitor.map(str::to_string),
            Some(1.0),
        )
        .unwrap()
    }

    #[test]
    fn logical_inner_size_round_trips_at_fractional_scale() {
        let placement = placement(
            WindowGeometry::new(1180, 740, 40, 50).unwrap(),
            WindowGeometryMode::LogicalInnerPhysicalPosition,
            None,
        );
        let (inner, outer) = desired_physical_sizes(
            &placement,
            1.5,
            FrameSize {
                width: 16,
                height: 39,
            },
        );
        assert_eq!(inner, PhysicalSize::new(1770, 1110));
        assert_eq!(outer, PhysicalSize::new(1786, 1149));
        assert_eq!(physical_to_logical(inner.width, 1.5), 1180);
        assert_eq!(physical_to_logical(inner.height, 1.5), 740);
    }

    #[test]
    fn physical_outer_migration_removes_the_window_frame() {
        let placement = placement(
            WindowGeometry::new(1496, 1059, 20, 30).unwrap(),
            WindowGeometryMode::PhysicalOuter,
            None,
        );
        let (inner, outer) = desired_physical_sizes(
            &placement,
            1.5,
            FrameSize {
                width: 16,
                height: 39,
            },
        );
        assert_eq!(outer, PhysicalSize::new(1496, 1059));
        assert_eq!(inner, PhysicalSize::new(1480, 1020));
    }

    #[test]
    fn saved_monitor_name_wins_and_missing_monitor_falls_back_to_intersection() {
        let monitors = vec![
            monitor("DISPLAY1", 0, 0, 1920, 1080, 1.0),
            monitor("DISPLAY2", 1920, 0, 2560, 1440, 1.5),
        ];
        let named = placement(
            WindowGeometry::new(900, 700, 50, 50).unwrap(),
            WindowGeometryMode::LogicalInnerPhysicalPosition,
            Some("DISPLAY2"),
        );
        assert_eq!(
            select_target_monitor(
                &monitors,
                Some(&monitors[0]),
                &named,
                FrameSize {
                    width: 16,
                    height: 39
                },
                1.0,
            )
            .unwrap()
            .name
            .as_deref(),
            Some("DISPLAY2")
        );

        let intersecting = placement(
            WindowGeometry::new(900, 700, 2200, 100).unwrap(),
            WindowGeometryMode::LogicalInnerPhysicalPosition,
            Some("DISCONNECTED"),
        );
        assert_eq!(
            select_target_monitor(
                &monitors,
                Some(&monitors[0]),
                &intersecting,
                FrameSize {
                    width: 16,
                    height: 39
                },
                1.0,
            )
            .unwrap()
            .name
            .as_deref(),
            Some("DISPLAY2")
        );
    }

    #[test]
    fn oversized_and_offscreen_window_is_fitted_to_work_area() {
        let work_area = PhysicalRect {
            position: PhysicalPosition::new(-1920, -40),
            size: PhysicalSize::new(1920, 1040),
        };
        let frame = FrameSize {
            width: 16,
            height: 39,
        };
        let inner =
            fit_inner_size_to_work_area(PhysicalSize::new(2600, 1600), frame, work_area.size);
        assert_eq!(inner, PhysicalSize::new(1904, 1001));
        let position = clamp_position(
            PhysicalPosition::new(4000, 2000),
            PhysicalSize::new(1920, 1040),
            work_area,
        );
        assert_eq!(position, PhysicalPosition::new(-1920, -40));
    }

    #[test]
    fn does_not_save_taskbar_placeholder_geometry() {
        let placement = placement(
            WindowGeometry::new(160, 120, -32_000, -32_000).unwrap(),
            WindowGeometryMode::LogicalInnerPhysicalPosition,
            None,
        );
        assert!(!should_store_placement(&placement));
    }
}
