use serde::{Deserialize, Serialize};
use pab_agent_core::{DataPaths, DataScope};
use tauri::{
    Emitter, LogicalPosition, WebviewWindow, Window, Wry,
    menu::{CheckMenuItem, Menu, MenuEvent, MenuItem, Submenu},
};

#[derive(Deserialize)]
pub(crate) struct Tool {
    label: String,
    enabled: bool,
    checked: Option<bool>,
    action: u32,
}

#[derive(Deserialize)]
#[serde(untagged)]
pub(crate) enum Item {
    Group {
        label: String,
        enabled: bool,
        children: Vec<Tool>,
    },
    Tool(Tool),
}

#[derive(Clone, Serialize)]
struct Selection {
    request: u32,
    action: u32,
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Position {
    x: f64,
    y: f64,
}

#[derive(Deserialize)]
pub(crate) struct RegionBounds {
    left: f64,
    top: f64,
    right: f64,
    bottom: f64,
}

impl RegionBounds {
    pub(super) fn native(self) -> Result<[u16; 4], String> {
        let bounds = [self.left, self.top, self.right, self.bottom];
        if self.left >= self.right || self.top >= self.bottom ||
            bounds.iter().any(|coordinate| !(0.0..=1.0).contains(coordinate))
        {
            return Err("invalid remote desktop tools bounds".into());
        }
        let native = bounds.map(|coordinate| (coordinate * 65535.0).round() as u16);
        if native[0] == native[2] || native[1] == native[3] {
            return Err("empty remote desktop tools bounds".into());
        }
        Ok(native)
    }
}

#[derive(Clone, Copy, Default)]
pub(super) struct Regions {
    pub revision: u64,
    pub bounds: [Option<[u16; 4]>; 3],
}

impl Default for Position {
    fn default() -> Self {
        Self { x: 0.04, y: 0.5 }
    }
}

impl Position {
    fn preferences_path() -> Result<std::path::PathBuf, String> {
        DataPaths::for_scope(DataScope::User)
            .map(|paths| paths.root().join("remote-desktop-tools.toml"))
            .map_err(|error| error.to_string())
    }

    fn validate(self) -> Result<(), String> {
        if [self.x, self.y].into_iter().all(|coordinate| (0.0..=1.0).contains(&coordinate)) {
            Ok(())
        } else {
            Err("invalid floating tools position".into())
        }
    }

    pub(super) fn load() -> Self {
        let result = Self::preferences_path().and_then(|path| {
            pab_service_config::preferences::load(&path, |position: &mut Self| position.validate())
        });
        match result {
            Ok(position) => position.unwrap_or_default(),
            Err(error) => {
                tracing::warn!(%error, "could not load floating tools position");
                Self::default()
            }
        }
    }

    pub(super) async fn save(self) -> Result<(), String> {
        self.validate()?;
        let path = Self::preferences_path()?;
        tokio::task::spawn_blocking(move || pab_service_config::preferences::save(&path, &self))
            .await
            .map_err(|error| error.to_string())?
    }

    pub(super) fn from_native(x: u16, y: u16) -> Self {
        Self { x: f64::from(x) / 65535.0, y: f64::from(y) / 65535.0 }
    }

    #[cfg(not(windows))]
    pub(super) fn native(self) -> (u16, u16) {
        ((self.x * 65535.0).round() as u16, (self.y * 65535.0).round() as u16)
    }
}

pub(super) fn build(
    window: &WebviewWindow,
    request: u32,
    items: Vec<Item>,
) -> tauri::Result<Menu<Wry>> {
    let menu = Menu::new(window)?;
    let id_prefix = format!("{}/tools/{request}/", window.label());
    for item in items {
        match item {
            Item::Tool(tool) => menu.append(&menu_item(window, &id_prefix, tool)?)?,
            Item::Group { label, enabled, children } => {
                let submenu = Submenu::new(window, menu_label(&label), enabled && !children.is_empty())?;
                for tool in children {
                    submenu.append(&menu_item(window, &id_prefix, tool)?)?;
                }
                menu.append(&submenu)?;
            }
        }
    }
    Ok(menu)
}

fn menu_item(
    window: &WebviewWindow,
    id_prefix: &str,
    tool: Tool,
) -> tauri::Result<tauri::menu::MenuItemKind<Wry>> {
    let id = format!("{id_prefix}{}", tool.action);
    let label = menu_label(&tool.label);
    Ok(match tool.checked {
        Some(checked) => tauri::menu::MenuItemKind::Check(CheckMenuItem::with_id(
            window, id, label, tool.enabled, checked, None::<&str>,
        )?),
        None => tauri::menu::MenuItemKind::MenuItem(MenuItem::with_id(
            window, id, label, tool.enabled, None::<&str>,
        )?),
    })
}

// Keep display names literal and on one line in the system menu.
fn menu_label(label: &str) -> String {
    label
        .chars()
        .take(180)
        .map(|ch| if ch.is_control() { ' ' } else { ch })
        .collect::<String>()
        .replace('&', "&&")
}

pub(super) fn position(window: &WebviewWindow, x: f64, y: f64) -> tauri::Result<LogicalPosition<f64>> {
    let size = window.inner_size()?.to_logical::<f64>(window.scale_factor()?);
    Ok(LogicalPosition::new(
        x.clamp(0.0, size.width),
        y.clamp(0.0, size.height),
    ))
}

pub(super) fn on_menu_event(window: &Window, event: MenuEvent) {
    let Some((label, action_id)) = event.id.as_ref().split_once("/tools/") else { return };
    if label != window.label() { return; }
    let Some((request, action)) = action_id.split_once('/') else { return };
    if let (Ok(request), Ok(action)) = (request.parse(), action.parse()) {
        let _ = window.emit_to(label, "desktop-viewer-tool-selected", Selection { request, action });
    }
}
