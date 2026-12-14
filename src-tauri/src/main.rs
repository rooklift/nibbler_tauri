// Nibbler - native side of the Tauri port.
//
// All the chess / GUI logic lives in the JavaScript (files/src), which is very nearly the same code
// as Electron Nibbler. That code expects a few Node and Electron APIs; files/src/tauri/shim.js
// provides lookalikes, and those lookalikes call the commands in this file to do the things a
// webview cannot do by itself:
//
//		- run the engine and talk to it over stdin / stdout
//		- read and write files
//		- build the native menu
//		- show file dialogs and alerts
//		- clipboard, opening links, window management

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::collections::HashMap;
use std::fs;
use std::io::{ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::ipc::{Channel, Response};
use tauri::menu::{CheckMenuItem, IsMenuItem, Menu, MenuItem, MenuItemKind, PredefinedMenuItem, Submenu};
use tauri::{AppHandle, Emitter, LogicalSize, Manager, RunEvent, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent, Wry};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_dialog::{DialogExt, FileDialogBuilder};
use tauri_plugin_opener::OpenerExt;

// Electron Nibbler keeps config.json, engines.json and the scripts folder in Electron's "userData"
// folder, which is a folder named after the app inside the per-user config folder. We use exactly
// the same place, so the two versions share their settings.

const USER_DATA_FOLDER: &str = "Nibbler";

// ------------------------------------------------------------------------------------------------
// State

struct Engine {
	child: Arc<Mutex<Child>>,
	stdin_tx: mpsc::Sender<String>,
}

#[derive(Default)]
struct AppState {
	engines: Mutex<HashMap<u32, Engine>>,
	next_engine_id: AtomicU32,
	check_items: Mutex<HashMap<String, CheckMenuItem<Wry>>>,
	close_watch: Mutex<CloseWatch>,
}

fn err_string<E: std::fmt::Display>(err: E) -> String {
	err.to_string()
}

// The JS needs to be able to tell "there's no such file" apart from every other sort of failure,
// since treating a file that merely couldn't be read as nonexistent is how config files get
// overwritten with defaults. So that case gets a recognisable message.

fn fs_err_string(err: std::io::Error) -> String {
	if err.kind() == ErrorKind::NotFound {
		"ENOENT: no such file or directory".to_string()
	} else {
		err.to_string()
	}
}

// ------------------------------------------------------------------------------------------------
// Engine processes
//
// Output is sent to the webview in chunks which always end at a line boundary (except possibly the
// very last chunk before exit). The JS side splits them into lines.

#[derive(Clone, Serialize)]
#[serde(tag = "type", rename_all = "lowercase")]
enum EngineEvent {
	Stdout { data: String },
	Stderr { data: String },
	StdinError { message: String },			// Writing to the engine failed; nothing more can be sent to it.
	Exit { code: Option<i32> },
}

fn pump<R: Read>(mut reader: R, mut send: impl FnMut(String) -> bool) {

	let mut pending: Vec<u8> = Vec::new();
	let mut buf = vec![0u8; 65536];

	loop {
		match reader.read(&mut buf) {
			Ok(0) => break,
			Ok(n) => {
				pending.extend_from_slice(&buf[..n]);
				if let Some(i) = pending.iter().rposition(|&b| b == b'\n') {
					let rest = pending.split_off(i + 1);
					if !send(String::from_utf8_lossy(&pending).into_owned()) {
						return;
					}
					pending = rest;
				}
			}
			Err(err) if err.kind() == ErrorKind::Interrupted => continue,
			Err(_) => break,
		}
	}

	if !pending.is_empty() {
		send(String::from_utf8_lossy(&pending).into_owned());
	}
}

#[tauri::command(rename_all = "snake_case")]
fn engine_spawn(
	app: AppHandle,
	state: State<AppState>,
	path: String,
	args: Vec<String>,
	cwd: Option<String>,
	on_event: Channel<EngineEvent>,
) -> Result<u32, String> {

	let mut cmd = Command::new(&path);
	cmd.args(&args).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());

	if let Some(cwd) = cwd.filter(|s| !s.is_empty()) {
		cmd.current_dir(cwd);
	}

	#[cfg(windows)]
	{
		use std::os::windows::process::CommandExt;
		cmd.creation_flags(0x08000000);			// CREATE_NO_WINDOW - don't flash up a console
	}

	let mut child = cmd.spawn().map_err(|err| format!("spawn {path}: {err}"))?;

	let mut stdin = child.stdin.take().ok_or("no stdin")?;
	let stdout = child.stdout.take().ok_or("no stdout")?;
	let stderr = child.stderr.take().ok_or("no stderr")?;

	let id = state.next_engine_id.fetch_add(1, Ordering::SeqCst) + 1;
	let child = Arc::new(Mutex::new(child));

	// Writer thread: so that a slow / stuck engine can never block the GUI.
	// When the Engine struct is dropped, the channel closes, and so does the engine's stdin.

	// If a write fails, the JS has to be told, or it will carry on thinking the engine is working.

	let (stdin_tx, stdin_rx) = mpsc::channel::<String>();
	let stdin_channel = on_event.clone();

	// The engine must be in the registry before the thread which will eventually remove it exists.

	state.engines.lock().unwrap().insert(id, Engine { child: child.clone(), stdin_tx });

	std::thread::spawn(move || {
		for s in stdin_rx {
			if let Err(err) = stdin.write_all(s.as_bytes()).and_then(|_| stdin.flush()) {
				let _ = stdin_channel.send(EngineEvent::StdinError { message: err.to_string() });
				break;
			}
		}
	});

	// Reader threads...

	let err_channel = on_event.clone();

	std::thread::spawn(move || {
		pump(stderr, |data| err_channel.send(EngineEvent::Stderr { data }).is_ok());
	});

	let waiter_child = child.clone();

	std::thread::spawn(move || {

		pump(stdout, |data| on_event.send(EngineEvent::Stdout { data }).is_ok());

		// Stdout has closed, so the process is presumably exiting...

		let code = loop {
			match waiter_child.lock().unwrap().try_wait() {
				Ok(Some(status)) => break status.code(),
				Ok(None) => (),
				Err(_) => break None,
			}
			std::thread::sleep(Duration::from_millis(50));
		};

		app.state::<AppState>().engines.lock().unwrap().remove(&id);
		let _ = on_event.send(EngineEvent::Exit { code });
	});

	Ok(id)
}

#[tauri::command(rename_all = "snake_case")]
fn engine_write(state: State<AppState>, id: u32, data: String) -> Result<(), String> {
	let engines = state.engines.lock().unwrap();
	let engine = engines.get(&id).ok_or("engine is not running")?;
	engine.stdin_tx.send(data).map_err(|_| "engine stdin is closed".to_string())
}

#[tauri::command(rename_all = "snake_case")]
fn engine_kill(state: State<AppState>, id: u32) {
	if let Some(engine) = state.engines.lock().unwrap().remove(&id) {
		let _ = engine.child.lock().unwrap().kill();
	}
}

// At exit. By now the JS will normally have sent "quit" to the engine, so it gets a moment to leave
// of its own accord (having its stdin closed is a further hint) before we insist.

fn kill_all_engines(app: &AppHandle) {

	let state = app.state::<AppState>();
	let engines: Vec<Engine> = state.engines.lock().unwrap().drain().map(|(_, engine)| engine).collect();

	if engines.is_empty() {
		return;
	}

	let children: Vec<Arc<Mutex<Child>>> = engines.into_iter().map(|engine| engine.child).collect();		// Drops the stdin senders.

	for _ in 0..16 {
		if children.iter().all(|child| !matches!(child.lock().unwrap().try_wait(), Ok(None))) {
			return;
		}
		std::thread::sleep(Duration::from_millis(50));
	}

	for child in children {
		let _ = child.lock().unwrap().kill();
	}
}

// ------------------------------------------------------------------------------------------------
// Files

#[tauri::command(async, rename_all = "snake_case")]
fn fs_read(path: String) -> Result<Response, String> {
	fs::read(&path).map(Response::new).map_err(fs_err_string)		// The JS receives an ArrayBuffer.
}

#[tauri::command(async, rename_all = "snake_case")]
fn fs_write_text(path: String, text: String) -> Result<(), String> {
	fs::write(&path, text).map_err(err_string)
}

#[tauri::command(async, rename_all = "snake_case")]
fn fs_write_bytes(path: String, bytes: Vec<u8>) -> Result<(), String> {
	fs::write(&path, bytes).map_err(err_string)
}

#[tauri::command(async, rename_all = "snake_case")]
fn fs_append_text(path: String, text: String) -> Result<(), String> {
	let mut file = fs::OpenOptions::new().append(true).create(true).open(&path).map_err(err_string)?;
	file.write_all(text.as_bytes()).map_err(err_string)
}

#[tauri::command(rename_all = "snake_case")]
fn fs_exists(path: String) -> bool {
	Path::new(&path).exists()
}

#[tauri::command(rename_all = "snake_case")]
fn fs_size(path: String) -> Option<u64> {				// None if the file doesn't exist (or can't be examined).
	fs::metadata(&path).ok().map(|m| m.len())
}

fn read_dir_names(path: &Path) -> std::io::Result<Vec<String>> {
	let mut names = Vec::new();
	for entry in fs::read_dir(path)? {
		names.push(entry?.file_name().to_string_lossy().into_owned());
	}
	names.sort();
	Ok(names)
}

#[tauri::command(rename_all = "snake_case")]
fn fs_readdir(path: String) -> Result<Vec<String>, String> {
	read_dir_names(Path::new(&path)).map_err(fs_err_string)
}

#[tauri::command(rename_all = "snake_case")]
fn fs_mkdir(path: String) -> Result<(), String> {
	fs::create_dir_all(&path).map_err(err_string)
}

// ------------------------------------------------------------------------------------------------
// Menu
//
// The menu is described by main.js, as an Electron-style template. The shim sends us a simplified
// version of that, we build the native menu from it. When an item is clicked, we just tell the
// webview its id, since the click handlers are in main.js.

#[derive(Deserialize)]
struct MenuDesc {
	id: String,
	#[serde(default)]
	label: String,
	#[serde(default)]
	kind: String,						// "normal", "checkbox", "separator", "submenu"
	#[serde(default)]
	checked: bool,
	#[serde(default)]
	accelerator: Option<String>,		// Only sent to us if we're supposed to register it natively.
	#[serde(default)]
	role: Option<String>,				// Only for roles which the native side must implement.
	#[serde(default)]
	submenu: Vec<MenuDesc>,
}

fn build_menu_item(
	app: &AppHandle,
	desc: &MenuDesc,
	check_items: &mut HashMap<String, CheckMenuItem<Wry>>,
) -> tauri::Result<MenuItemKind<Wry>> {

	let accel = desc.accelerator.as_deref();

	let item = match desc.kind.as_str() {

		"separator" => MenuItemKind::Predefined(PredefinedMenuItem::separator(app)?),

		"submenu" => {
			let submenu = Submenu::with_id(app, desc.id.as_str(), &desc.label, true)?;
			for child in &desc.submenu {
				submenu.append(&build_menu_item(app, child, check_items)?)?;
			}
			MenuItemKind::Submenu(submenu)
		}

		"checkbox" => {
			// If the accelerator can't be parsed, we still want the item...
			let item = match CheckMenuItem::with_id(app, desc.id.as_str(), &desc.label, true, desc.checked, accel) {
				Ok(item) => item,
				Err(_) => CheckMenuItem::with_id(app, desc.id.as_str(), &desc.label, true, desc.checked, None::<&str>)?,
			};
			check_items.insert(desc.id.clone(), item.clone());
			MenuItemKind::Check(item)
		}

		_ => match desc.role.as_deref() {
			Some("cut") => MenuItemKind::Predefined(PredefinedMenuItem::cut(app, Some(&desc.label))?),
			Some("copy") => MenuItemKind::Predefined(PredefinedMenuItem::copy(app, Some(&desc.label))?),
			Some("paste") => MenuItemKind::Predefined(PredefinedMenuItem::paste(app, Some(&desc.label))?),
			_ => {
				let item = match MenuItem::with_id(app, desc.id.as_str(), &desc.label, true, accel) {
					Ok(item) => item,
					Err(_) => MenuItem::with_id(app, desc.id.as_str(), &desc.label, true, None::<&str>)?,
				};
				MenuItemKind::MenuItem(item)
			}
		},
	};

	Ok(item)
}

#[tauri::command(rename_all = "snake_case")]
fn menu_set(app: AppHandle, state: State<AppState>, template: Vec<MenuDesc>) -> Result<(), String> {

	let mut check_items = HashMap::new();
	let menu = Menu::new(&app).map_err(err_string)?;

	for desc in &template {
		let item = build_menu_item(&app, desc, &mut check_items).map_err(err_string)?;
		menu.append(&item as &dyn IsMenuItem<Wry>).map_err(err_string)?;
	}

	app.set_menu(menu).map_err(err_string)?;
	*state.check_items.lock().unwrap() = check_items;

	Ok(())
}

#[tauri::command(rename_all = "snake_case")]
fn menu_set_checked(state: State<AppState>, id: String, checked: bool) -> Result<(), String> {
	match state.check_items.lock().unwrap().get(&id) {
		Some(item) => item.set_checked(checked).map_err(err_string),
		None => Err(format!("no such check item: {id}")),
	}
}

// ------------------------------------------------------------------------------------------------
// Dialogs

#[derive(Deserialize)]
struct DialogFilter {
	name: String,
	extensions: Vec<String>,
}

fn file_dialog(window: &WebviewWindow, default_path: Option<String>, filters: Vec<DialogFilter>) -> FileDialogBuilder<Wry> {

	let mut builder = window.app_handle().dialog().file().set_parent(window);

	// As in Electron, the default path can be a folder, or a file (which may or may not exist yet)...

	if let Some(default_path) = default_path.filter(|s| !s.is_empty()) {
		let default_path = PathBuf::from(default_path);
		if default_path.is_dir() {
			builder = builder.set_directory(default_path);
		} else {
			if let Some(parent) = default_path.parent().filter(|p| p.is_dir()) {
				builder = builder.set_directory(parent);
			}
			if let Some(name) = default_path.file_name() {
				builder = builder.set_file_name(name.to_string_lossy());
			}
		}
	}

	// On the Mac there's no filter chooser in the dialog, so the user can only ever pick files which
	// match some filter. Thus, if one of our filters is "All files", it's best to have no filters...

	let has_wildcard = filters.iter().any(|f| f.extensions.iter().any(|e| e == "*"));

	if !(cfg!(target_os = "macos") && has_wildcard) {
		for filter in &filters {
			let extensions: Vec<&str> = filter.extensions.iter().map(|s| s.as_str()).collect();
			builder = builder.add_filter(&filter.name, &extensions);
		}
	}

	builder
}

#[tauri::command(async, rename_all = "snake_case")]
fn dialog_open(
	window: WebviewWindow,
	default_path: Option<String>,
	directory: bool,
	multiple: bool,
	filters: Vec<DialogFilter>,
) -> Option<Vec<String>> {

	let builder = file_dialog(&window, default_path, filters);

	let picked = match (directory, multiple) {
		(false, false) => builder.blocking_pick_file().map(|p| vec![p]),
		(false, true) => builder.blocking_pick_files(),
		(true, false) => builder.blocking_pick_folder().map(|p| vec![p]),
		(true, true) => builder.blocking_pick_folders(),
	};

	picked.map(|paths| paths.into_iter().map(|p| p.to_string()).collect())
}

#[tauri::command(async, rename_all = "snake_case")]
fn dialog_save(window: WebviewWindow, default_path: Option<String>, filters: Vec<DialogFilter>) -> Option<String> {
	file_dialog(&window, default_path, filters).blocking_save_file().map(|p| p.to_string())
}

#[tauri::command(async, rename_all = "snake_case")]
fn dialog_message(window: WebviewWindow, title: String, message: String) {
	window.app_handle().dialog().message(message).title(title).parent(&window).blocking_show();
}

// ------------------------------------------------------------------------------------------------
// Clipboard and shell

#[tauri::command(rename_all = "snake_case")]
fn clipboard_read_text(app: AppHandle) -> String {
	app.clipboard().read_text().unwrap_or_default()
}

#[tauri::command(rename_all = "snake_case")]
fn clipboard_write_text(app: AppHandle, text: String) -> Result<(), String> {
	app.clipboard().write_text(text).map_err(err_string)
}

#[tauri::command(rename_all = "snake_case")]
fn open_external(app: AppHandle, url: String) -> Result<(), String> {
	if !(url.starts_with("https://") || url.starts_with("http://")) {
		return Err("refusing to open something that isn't a web link".to_string());
	}
	app.opener().open_url(url, None::<&str>).map_err(err_string)
}

#[tauri::command(rename_all = "snake_case")]
fn show_item_in_folder(app: AppHandle, path: String) -> Result<(), String> {
	app.opener().reveal_item_in_dir(path).map_err(err_string)
}

// ------------------------------------------------------------------------------------------------
// Window

// Electron Nibbler is created with "useContentSize", i.e. the size saved in the config is the size
// of the page, not counting the menu bar. On Windows a window's "inner" size doesn't count the menu
// bar either, and on the Mac the menu isn't in the window at all. But on Linux the menu bar is just
// a widget at the top of the window, so we have to allow for it.

#[cfg(target_os = "linux")]
fn menu_bar_height(window: &WebviewWindow) -> f64 {
	use gtk::prelude::*;
	let mut height = 0;
	if let Ok(vbox) = window.default_vbox() {
		for child in vbox.children() {
			if child.is::<gtk::MenuBar>() {
				height += child.preferred_height().1;
			}
		}
	}
	height as f64
}

#[cfg(not(target_os = "linux"))]
fn menu_bar_height(_window: &WebviewWindow) -> f64 {
	0.0
}

#[tauri::command(rename_all = "snake_case")]
fn window_set_content_size(window: WebviewWindow, width: f64, height: f64) -> Result<(), String> {
	window.set_size(LogicalSize::new(width, height + menu_bar_height(&window))).map_err(err_string)
}

// Change the window size by some delta. The shim uses this to correct for things like a menu bar
// being counted as part of the window's "inner" size, which varies by platform.

#[tauri::command(rename_all = "snake_case")]
fn window_adjust_size(window: WebviewWindow, dw: f64, dh: f64) -> Result<(), String> {
	let scale = window.scale_factor().map_err(err_string)?;
	let size = window.inner_size().map_err(err_string)?.to_logical::<f64>(scale);
	window.set_size(LogicalSize::new(size.width + dw, size.height + dh)).map_err(err_string)
}

#[tauri::command(rename_all = "snake_case")]
fn window_set_zoom(window: WebviewWindow, zoom: f64) -> Result<(), String> {
	window.set_zoom(zoom).map_err(err_string)
}

#[tauri::command(rename_all = "snake_case")]
fn window_show(window: WebviewWindow) -> Result<(), String> {
	window.show().map_err(err_string)?;
	window.set_focus().map_err(err_string)?;
	let webview: &tauri::Webview = window.as_ref();
	let _ = webview.set_focus();			// So the page gets keypresses straight away, without needing a click.
	Ok(())
}

#[tauri::command(rename_all = "snake_case")]
fn window_set_title(window: WebviewWindow, title: String) -> Result<(), String> {
	window.set_title(&title).map_err(err_string)
}

#[tauri::command(rename_all = "snake_case")]
fn window_toggle_devtools(window: WebviewWindow) {
	if window.is_devtools_open() {
		window.close_devtools();
	} else {
		window.open_devtools();
	}
}

#[tauri::command(rename_all = "snake_case")]
fn app_exit(app: AppHandle, window: WebviewWindow) {
	let _ = window.hide();					// So the user isn't kept waiting if the engine is slow to quit.
	kill_all_engines(&app);
	app.exit(0);
}

// The user wants to close the app. We never just close; instead the JS gets a chance to finish
// writing files, save the config and so on, and then calls app_exit().
//
// But if the JS has hung, we must quit by ourselves. We decide it has hung if a few seconds pass
// without it either finishing or telling us (via app_still_closing) that it's still writing files.
// There's also an overall limit, in case a write is stuck forever, e.g. on a dead network drive.
//
// Closing can begin in 2 ways: the user closes the window, which we see first and tell the JS about
// (request_close), or the user picks Quit from the menu, which the JS handles and tells us about
// (app_closing). The JS may also call the whole thing off (app_close_cancelled), which it does if
// it finds that a game failed to save.

const CLOSE_PATIENCE: Duration = Duration::from_millis(3500);
const CLOSE_LIMIT: Duration = Duration::from_secs(60);

#[derive(Default)]
struct CloseWatch {
	generation: u64,						// Changes each time a close begins or is called off.
	times: Option<(Instant, Instant)>,		// While closing: when that began, and the JS's last sign of life.
}

#[derive(Debug, PartialEq)]
enum Verdict {
	Wait,
	GiveUp,			// The JS has had long enough: quit without it.
	CalledOff,		// The close this watcher was watching is no longer happening.
}

impl CloseWatch {

	// Returns the generation to watch if a new watcher is needed, or None if one is already watching.

	fn begin(&mut self, now: Instant) -> Option<u64> {
		if self.times.is_some() {
			return None;
		}
		self.generation += 1;
		self.times = Some((now, now));
		Some(self.generation)
	}

	fn sign_of_life(&mut self, now: Instant) {
		if let Some((_, last)) = self.times.as_mut() {
			*last = now;
		}
	}

	fn call_off(&mut self) {
		self.generation += 1;
		self.times = None;
	}

	fn verdict(&self, generation: u64, now: Instant) -> Verdict {
		match self.times {
			Some((started, last)) if generation == self.generation => {
				if now.duration_since(last) > CLOSE_PATIENCE || now.duration_since(started) > CLOSE_LIMIT {
					Verdict::GiveUp
				} else {
					Verdict::Wait
				}
			}
			_ => Verdict::CalledOff,
		}
	}
}

fn start_close_watch(app: &AppHandle) {

	let generation = match app.state::<AppState>().close_watch.lock().unwrap().begin(Instant::now()) {
		Some(generation) => generation,
		None => return,
	};

	let app = app.clone();

	std::thread::spawn(move || {
		loop {
			std::thread::sleep(Duration::from_millis(250));
			let verdict = app.state::<AppState>().close_watch.lock().unwrap().verdict(generation, Instant::now());
			match verdict {
				Verdict::Wait => {}
				Verdict::CalledOff => return,
				Verdict::GiveUp => break,
			}
		}
		eprintln!("Webview seems unresponsive, quitting anyway.");
		kill_all_engines(&app);
		app.exit(0);
	});
}

fn request_close(app: &AppHandle) {
	let _ = app.emit("nibbler-close-requested", ());
	start_close_watch(app);
}

#[tauri::command(rename_all = "snake_case")]
fn app_closing(app: AppHandle) {
	start_close_watch(&app);
}

#[tauri::command(rename_all = "snake_case")]
fn app_still_closing(state: State<AppState>) {
	state.close_watch.lock().unwrap().sign_of_life(Instant::now());
}

#[tauri::command(rename_all = "snake_case")]
fn app_close_cancelled(state: State<AppState>) {
	state.close_watch.lock().unwrap().call_off();
}

// ------------------------------------------------------------------------------------------------
// Dev

#[tauri::command(rename_all = "snake_case")]
fn dev_log(msg: String) {
	eprintln!("{msg}");
}

// In debug builds only, a JS file named by this environment variable is run once Nibbler has
// started up. Handy for automated testing.

#[tauri::command(rename_all = "snake_case")]
fn dev_run_test_script(window: WebviewWindow) {
	if cfg!(debug_assertions) {
		if let Ok(path) = std::env::var("NIBBLER_TEST_SCRIPT") {
			match fs::read_to_string(&path) {
				Ok(js) => {
					let _ = window.eval(js);
				}
				Err(err) => eprintln!("{path}: {err}"),
			}
		}
	}
}

// ------------------------------------------------------------------------------------------------
// Startup

fn user_data_path(app: &AppHandle) -> PathBuf {
	match app.path().config_dir() {
		Ok(dir) => dir.join(USER_DATA_FOLDER),
		Err(_) => PathBuf::from(USER_DATA_FOLDER),
	}
}

// The JS wants to load config.json and friends synchronously, as soon as it starts. To make that
// possible we read them now and hand them over inside the script that runs before the page loads.

fn startup_script(app: &AppHandle, user_data: &Path, hw_accel_disabled: bool) -> String {

	let mut files = serde_json::Map::new();

	// For each thing, we say either what it contains, or that it doesn't exist, or that it exists
	// but we couldn't read it. The last 2 must not be confused: see fs_err_string().

	for name in ["config.json", "engines.json"] {
		let state = match fs::read(user_data.join(name)) {
			Ok(bytes) => serde_json::json!({"text": String::from_utf8_lossy(&bytes)}),
			Err(err) if err.kind() == ErrorKind::NotFound => serde_json::json!({"missing": true}),
			Err(err) => serde_json::json!({"error": err.to_string()}),
		};
		files.insert(name.to_string(), state);
	}

	let mut dirs = serde_json::Map::new();

	for name in ["scripts"] {
		let state = match read_dir_names(&user_data.join(name)) {
			Ok(names) => serde_json::json!({"names": names}),
			Err(err) if err.kind() == ErrorKind::NotFound => serde_json::json!({"missing": true}),
			Err(err) => serde_json::json!({"error": err.to_string()}),
		};
		dirs.insert(name.to_string(), state);
	}

	let scale_factor = match app.primary_monitor() {
		Ok(Some(monitor)) => monitor.scale_factor(),
		_ => 1.0,
	};

	let platform = if cfg!(target_os = "windows") {
		"win32"
	} else if cfg!(target_os = "macos") {
		"darwin"
	} else {
		"linux"
	};

	let info = serde_json::json!({
		"platform": platform,
		"argv": std::env::args().collect::<Vec<String>>(),
		"version": app.package_info().version.to_string(),
		"tauri_version": tauri::VERSION,
		"user_data_path": user_data.to_string_lossy(),
		"scale_factor": scale_factor,
		"hw_accel_disabled": hw_accel_disabled,
		"debug": cfg!(debug_assertions),
		"files": files,
		"dirs": dirs,
	});

	format!("window.__NIBBLER_STARTUP__ = {info};")
}

// Nibbler has a config option to disable hardware acceleration of the GUI. The webview needs to be
// told about such things before it exists, so we peek at the config file ourselves.

fn hw_accel_disable_wanted(user_data: &Path) -> bool {
	fs::read(user_data.join("config.json"))
		.ok()
		.and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok())
		.and_then(|cfg| cfg.get("disable_hw_accel").cloned())
		.map(|val| val == serde_json::Value::Bool(true) || val.as_str().map(|s| s.eq_ignore_ascii_case("true")).unwrap_or(false))
		.unwrap_or(false)
}

fn create_window(app: &AppHandle) -> tauri::Result<()> {

	let user_data = user_data_path(app);
	let _ = fs::create_dir_all(&user_data);

	let mut hw_accel_disabled = false;

	if hw_accel_disable_wanted(&user_data) {
		if cfg!(target_os = "linux") {
			std::env::set_var("WEBKIT_DISABLE_COMPOSITING_MODE", "1");
			hw_accel_disabled = true;
		} else if cfg!(target_os = "windows") {
			hw_accel_disabled = true;				// See below.
		}
	}

	// The window starts hidden with a default size. The JS will size it according to the config,
	// set the menu, and then show it.

	#[allow(unused_mut)]			// It's only mutated on some platforms.
	let mut builder = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("nibbler.html".into()))
		.title("Nibbler")
		.inner_size(1280.0, 835.0)
		.resizable(true)
		.visible(false)
		.zoom_hotkeys_enabled(false)
		.initialization_script(startup_script(app, &user_data, hw_accel_disabled));

	#[cfg(target_os = "windows")]
	{
		// Don't let WebView2 act on F5, Ctrl+R, Ctrl+P and so on; Nibbler has its own uses for those.
		builder = builder.browser_accelerator_keys(false);

		// Setting additional args replaces the defaults that Tauri would otherwise use, so repeat them.
		// The rest are so that Nibbler keeps working at full speed when minimised or covered, which is
		// what Electron Nibbler gets from "backgroundThrottling: false".
		let mut args = String::from("--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection");
		args.push_str(" --disable-background-timer-throttling --disable-renderer-backgrounding --disable-backgrounding-occluded-windows");
		if hw_accel_disabled {
			args.push_str(" --disable-gpu");
		}
		builder = builder.additional_browser_args(&args);
	}

	#[cfg(not(target_os = "macos"))]
	{
		builder = builder.background_color(tauri::webview::Color(0, 0, 0, 255));
	}

	builder.build()?;

	Ok(())
}

fn main() {

	let app = tauri::Builder::default()
		.plugin(tauri_plugin_dialog::init())
		.plugin(tauri_plugin_opener::init())
		.plugin(tauri_plugin_clipboard_manager::init())
		.manage(AppState::default())
		.invoke_handler(tauri::generate_handler![
			engine_spawn,
			engine_write,
			engine_kill,
			fs_read,
			fs_write_text,
			fs_write_bytes,
			fs_append_text,
			fs_exists,
			fs_size,
			fs_readdir,
			fs_mkdir,
			menu_set,
			menu_set_checked,
			dialog_open,
			dialog_save,
			dialog_message,
			clipboard_read_text,
			clipboard_write_text,
			open_external,
			show_item_in_folder,
			window_set_content_size,
			window_adjust_size,
			window_set_zoom,
			window_show,
			window_set_title,
			window_toggle_devtools,
			app_exit,
			app_closing,
			app_still_closing,
			app_close_cancelled,
			dev_log,
			dev_run_test_script,
		])
		.on_menu_event(|app, event| {
			let _ = app.emit("nibbler-menu-click", event.id().0.clone());
		})
		.on_window_event(|window, event| {
			if let WindowEvent::CloseRequested { api, .. } = event {
				api.prevent_close();
				request_close(window.app_handle());
			}
		})
		.setup(|app| {
			create_window(app.handle())?;
			Ok(())
		})
		.build(tauri::generate_context!())
		.expect("error while building Nibbler");

	app.run(|app, event| match event {
		RunEvent::ExitRequested { code: None, api, .. } => {
			// Something other than our own app_exit() wants us to quit (e.g. Mac dock menu).
			api.prevent_exit();
			request_close(app);
		}
		RunEvent::Exit => {
			kill_all_engines(app);
		}
		_ => (),
	});
}

// ------------------------------------------------------------------------------------------------

#[cfg(test)]
mod tests {

	use super::*;

	// A reader which hands over its data in predetermined pieces, as a pipe might.

	struct Pieces(Vec<Vec<u8>>);

	impl Read for Pieces {
		fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
			if self.0.is_empty() {
				return Ok(0);
			}
			let piece = self.0.remove(0);
			buf[..piece.len()].copy_from_slice(&piece);
			Ok(piece.len())
		}
	}

	fn pumped(pieces: &[&str]) -> Vec<String> {
		let mut sent = Vec::new();
		pump(Pieces(pieces.iter().map(|s| s.as_bytes().to_vec()).collect()), |s| {
			sent.push(s);
			true
		});
		sent
	}

	#[test]
	fn pump_only_sends_whole_lines() {
		assert_eq!(pumped(&["uciok\n"]), ["uciok\n"]);
		assert_eq!(pumped(&["info de", "pth 1\nbest", "move e2e4\n"]), ["info depth 1\n", "bestmove e2e4\n"]);
		assert_eq!(pumped(&["a\nb\nc", "\n"]), ["a\nb\n", "c\n"]);
	}

	#[test]
	fn pump_sends_an_unfinished_last_line_at_the_end() {
		assert_eq!(pumped(&["readyok\nbye"]), ["readyok\n", "bye"]);
		assert_eq!(pumped(&[]), Vec::<String>::new());
	}

	#[test]
	fn pump_does_not_split_multibyte_characters() {
		let text = "info string \u{00e9}\u{4e2d}\n";
		let bytes = text.as_bytes();
		let sent = {
			let mut sent = Vec::new();
			pump(Pieces(vec![bytes[..13].to_vec(), bytes[13..].to_vec()]), |s| {
				sent.push(s);
				true
			});
			sent
		};
		assert_eq!(sent, [text]);
	}

	#[test]
	fn pump_stops_when_nobody_is_listening() {
		let mut count = 0;
		pump(Pieces(vec![b"a\n".to_vec(), b"b\n".to_vec(), b"c\n".to_vec()]), |_| {
			count += 1;
			false
		});
		assert_eq!(count, 1);
	}

	#[test]
	fn missing_files_are_distinguishable_from_other_failures() {
		assert!(fs_err_string(std::io::Error::from(ErrorKind::NotFound)).starts_with("ENOENT"));
		assert!(!fs_err_string(std::io::Error::from(ErrorKind::PermissionDenied)).starts_with("ENOENT"));
	}

	#[test]
	fn close_watch_gives_up_on_silence_but_not_while_there_are_signs_of_life() {
		let t0 = Instant::now();
		let secs = Duration::from_secs;
		let mut watch = CloseWatch::default();
		let generation = watch.begin(t0).unwrap();
		assert_eq!(watch.verdict(generation, t0 + secs(3)), Verdict::Wait);
		assert_eq!(watch.verdict(generation, t0 + secs(4)), Verdict::GiveUp);
		watch.sign_of_life(t0 + secs(3));
		assert_eq!(watch.verdict(generation, t0 + secs(4)), Verdict::Wait);
		watch.sign_of_life(t0 + secs(58));
		assert_eq!(watch.verdict(generation, t0 + secs(59)), Verdict::Wait);
		watch.sign_of_life(t0 + secs(60));
		assert_eq!(watch.verdict(generation, t0 + secs(61)), Verdict::GiveUp);		// The overall limit.
	}

	#[test]
	fn close_watch_needs_only_one_watcher_per_close() {
		let t0 = Instant::now();
		let mut watch = CloseWatch::default();
		assert!(watch.begin(t0).is_some());
		assert!(watch.begin(t0).is_none());
	}

	#[test]
	fn close_watch_can_be_called_off_and_begun_again() {
		let t0 = Instant::now();
		let secs = Duration::from_secs;
		let mut watch = CloseWatch::default();
		let first = watch.begin(t0).unwrap();
		watch.call_off();
		assert_eq!(watch.verdict(first, t0 + secs(100)), Verdict::CalledOff);
		watch.sign_of_life(t0 + secs(100));											// Means nothing when not closing.
		let second = watch.begin(t0 + secs(200)).unwrap();
		assert_eq!(watch.verdict(first, t0 + secs(201)), Verdict::CalledOff);		// The old watcher must not act on the new close.
		assert_eq!(watch.verdict(second, t0 + secs(201)), Verdict::Wait);
		assert_eq!(watch.verdict(second, t0 + secs(204)), Verdict::GiveUp);
	}
}
