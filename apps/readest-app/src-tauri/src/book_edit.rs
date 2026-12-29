// Readest Edit: native in-reader EPUB editing commands.
//
// Editing model: the frontend reads entries, edits text, and hands back
// operations that are applied to a rebuilt zip in memory. The rebuilt zip is
// then written straight over the book file with a plain `fs::write` — the
// user explicitly opted out of temp-file/atomic writes and of backups
// ("完全直写不缓冲"), so a save keeps no copies and a crash mid-write can
// damage the file. `mimetype` is always written first and STORED so the
// result stays a valid OCF container.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

use quick_xml::events::attributes::Attributes;
use quick_xml::events::Event;
use quick_xml::Reader;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, Runtime};
use zip::CompressionMethod;
use zip::ZipArchive;
use zip::write::SimpleFileOptions;

use crate::transfer_file::ensure_path_allowed;

/// Far above real books, low enough that a forged or bomb entry fails
/// instead of exhausting memory. Mirrors epub_parser.rs.
const MAX_ZIP_ENTRY_BYTES: u64 = 128 * 1024 * 1024;

const MIMETYPE: &str = "mimetype";
const MIMETYPE_CONTENT: &[u8] = b"application/epub+zip";

#[derive(Serialize, Clone)]
pub struct ManifestItem {
    pub id: String,
    pub href: String,
    pub media_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub properties: Option<String>,
}

#[derive(Serialize)]
pub struct EpubStructure {
    pub opf_entry: String,
    pub opf_dir: String,
    /// OPF manifest items, in document order.
    pub manifest: Vec<ManifestItem>,
    /// Zip entry paths of the spine, in spine order.
    pub spine: Vec<String>,
    /// Every entry name in the zip, for collision-free additions.
    pub all_entries: Vec<String>,
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum EditOp {
    ReplaceEntry { entry: String, content: String },
    AddTextEntry { entry: String, content: String },
    AddBinaryEntry { entry: String, temp_path: String },
    DeleteEntry { entry: String },
}

fn is_text_entry_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower.ends_with(".xhtml") || lower.ends_with(".html") || lower.ends_with(".htm")
}

fn is_css_entry_name(name: &str) -> bool {
    name.to_ascii_lowercase().ends_with(".css")
}

fn strip_xml_bom(bytes: &[u8]) -> &[u8] {
    match bytes {
        [0xEF, 0xBB, 0xBF, rest @ ..] => rest,
        _ => bytes,
    }
}

fn local_name<'a>(name: &'a [u8]) -> &'a [u8] {
    let start = name.iter().rposition(|&b| b == b':').map_or(0, |i| i + 1);
    &name[start..]
}

fn attr_value(key: &[u8], attrs: Attributes<'_>) -> Option<String> {
    attrs.flatten().find_map(|a| {
        if local_name(a.key.as_ref()) == key {
            Some(String::from_utf8_lossy(a.value.as_ref()).into_owned())
        } else {
            None
        }
    })
}

fn read_capped(reader: impl Read, limit: u64) -> Result<Vec<u8>, String> {
    let mut buf = Vec::new();
    reader
        .take(limit + 1)
        .read_to_end(&mut buf)
        .map_err(|e| e.to_string())?;
    if buf.len() as u64 > limit {
        return Err(format!("entry exceeds {limit} bytes"));
    }
    Ok(buf)
}

/// Two-pass lookup like epub_parser::read_zip_entry: manifest hrefs are
/// often percent-encoded while the zip stores raw decoded names, or the
/// reverse. Returns the actual zip name.
fn find_zip_name<R: Read + std::io::Seek>(zip: &ZipArchive<R>, path: &str) -> Option<String> {
    if zip.index_for_name(path).is_some() {
        return Some(path.to_string());
    }
    let decoded = percent_encoding::percent_decode_str(path)
        .decode_utf8_lossy()
        .into_owned();
    if decoded != path && zip.index_for_name(&decoded).is_some() {
        return Some(decoded);
    }
    None
}

fn read_zip_entry<R: Read + std::io::Seek>(
    zip: &mut ZipArchive<R>,
    path: &str,
) -> Result<Vec<u8>, String> {
    let name = find_zip_name(zip, path).ok_or_else(|| format!("entry {path}: not found"))?;
    let mut file = zip.by_name(&name).map_err(|e| format!("entry {name}: {e}"))?;
    read_capped(&mut file, MAX_ZIP_ENTRY_BYTES).map_err(|e| format!("read {name}: {e}"))
}

fn read_rootfile_path<R: Read + std::io::Seek>(zip: &mut ZipArchive<R>) -> Result<String, String> {
    let bytes = read_zip_entry(zip, "META-INF/container.xml")?;
    let normalized = strip_xml_bom(&bytes);
    let mut reader = Reader::from_reader(normalized);
    reader.config_mut().trim_text(true);
    let mut buf = Vec::new();
    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Empty(e)) | Ok(Event::Start(e)) => {
                if local_name(e.name().as_ref()) == b"rootfile" {
                    if let Some(v) = attr_value(b"full-path", e.attributes()) {
                        return Ok(v);
                    }
                }
            }
            Ok(Event::Eof) => break,
            Err(e) => return Err(format!("container.xml: {e}")),
            _ => {}
        }
        buf.clear();
    }
    Err("rootfile not found".into())
}

/// Resolves an OPF-internal href against the OPF's directory, normalizing
/// ./ and ../ segments. Percent-encoding is preserved as written.
fn resolve_href(opf_dir: &str, href: &str) -> String {
    let joined = if let Some(stripped) = href.strip_prefix('/') {
        stripped.to_string()
    } else if opf_dir.is_empty() {
        href.to_string()
    } else {
        format!("{opf_dir}/{href}")
    };
    let mut parts: Vec<&str> = Vec::new();
    for part in joined.split('/') {
        match part {
            "." | "" => {}
            ".." => {
                parts.pop();
            }
            _ => parts.push(part),
        }
    }
    parts.join("/")
}

fn dir_of(entry: &str) -> String {
    match entry.rsplit_once('/') {
        Some((dir, _)) => dir.to_string(),
        None => String::new(),
    }
}

struct OpfData {
    manifest: Vec<ManifestItem>,
    spine_idrefs: Vec<String>,
}

fn parse_opf(content: &str) -> Result<OpfData, String> {
    let mut reader = Reader::from_reader(content.as_bytes());
    reader.config_mut().trim_text(true);
    let mut buf = Vec::new();
    let mut manifest: Vec<ManifestItem> = Vec::new();
    let mut in_manifest = false;
    let mut in_spine = false;
    let mut spine_idrefs: Vec<String> = Vec::new();
    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(e)) | Ok(Event::Empty(e)) => match local_name(e.name().as_ref()) {
                b"manifest" => in_manifest = true,
                b"spine" => in_spine = true,
                b"item" if in_manifest => {
                    let id = attr_value(b"id", e.attributes()).unwrap_or_default();
                    let href = attr_value(b"href", e.attributes()).unwrap_or_default();
                    let media_type =
                        attr_value(b"media-type", e.attributes()).unwrap_or_default();
                    let properties = attr_value(b"properties", e.attributes());
                    if !href.is_empty() {
                        manifest.push(ManifestItem { id, href, media_type, properties });
                    }
                }
                b"itemref" if in_spine => {
                    if let Some(idref) = attr_value(b"idref", e.attributes()) {
                        spine_idrefs.push(idref);
                    }
                }
                _ => {}
            },
            Ok(Event::End(e)) => match local_name(e.name().as_ref()) {
                b"manifest" => in_manifest = false,
                b"spine" => in_spine = false,
                _ => {}
            },
            Ok(Event::Eof) => break,
            Err(e) => return Err(format!("opf xml: {e}")),
            _ => {}
        }
        buf.clear();
    }
    Ok(OpfData { manifest, spine_idrefs })
}

fn open_zip(path: &Path) -> Result<ZipArchive<fs::File>, String> {
    let file = fs::File::open(path).map_err(|e| format!("open {path:?}: {e}"))?;
    ZipArchive::new(file).map_err(|e| format!("zip: {e}"))
}

#[tauri::command]
pub async fn read_epub_structure<R: Runtime>(
    app: AppHandle<R>,
    path: String,
) -> Result<EpubStructure, String> {
    let allowed = ensure_path_allowed(&app, &path).map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || read_structure_sync(&allowed))
        .await
        .map_err(|e| e.to_string())?
}

fn read_structure_sync(path: &Path) -> Result<EpubStructure, String> {
    let mut zip = open_zip(path)?;
    let opf_entry = read_rootfile_path(&mut zip)?;
    let opf_bytes = read_zip_entry(&mut zip, &opf_entry)?;
    let opf_content = String::from_utf8_lossy(strip_xml_bom(&opf_bytes)).into_owned();
    let OpfData { manifest, spine_idrefs } = parse_opf(&opf_content)?;
    let opf_dir = dir_of(&opf_entry);
    let spine = spine_idrefs
        .iter()
        .filter_map(|idref| manifest.iter().find(|i| &i.id == idref))
        .map(|item| resolve_href(&opf_dir, &item.href))
        .collect();
    let all_entries = (0..zip.len())
        .filter_map(|i| {
            zip.by_index(i)
                .ok()
                .and_then(|e| e.name().ok().map(|n| n.into_owned()))
        })
        .collect();
    Ok(EpubStructure { opf_entry, opf_dir, manifest, spine, all_entries })
}

#[tauri::command]
pub async fn read_epub_entry<R: Runtime>(
    app: AppHandle<R>,
    path: String,
    entry: String,
) -> Result<String, String> {
    let allowed = ensure_path_allowed(&app, &path).map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        let mut zip = open_zip(&allowed)?;
        let bytes = read_zip_entry(&mut zip, &entry)?;
        Ok(String::from_utf8_lossy(strip_xml_bom(&bytes)).into_owned())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Loads a binary entry (e.g. an image) and returns it base64-encoded.
#[tauri::command]
pub async fn read_epub_entry_base64<R: Runtime>(
    app: AppHandle<R>,
    path: String,
    entry: String,
) -> Result<String, String> {
    let allowed = ensure_path_allowed(&app, &path).map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        let mut zip = open_zip(&allowed)?;
        let bytes = read_zip_entry(&mut zip, &entry)?;
        use base64::Engine as _;
        Ok(base64::engine::general_purpose::STANDARD.encode(bytes))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Applies `ops` to the zip and writes the result straight over `path`.
/// No temp file, no backup (explicit user choice): the write is a single
/// `fs::write`, so an interrupted save can damage the file.
#[tauri::command]
pub async fn rewrite_epub<R: Runtime>(
    app: AppHandle<R>,
    path: String,
    ops: Vec<EditOp>,
) -> Result<Vec<String>, String> {
    let allowed = ensure_path_allowed(&app, &path).map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || rewrite_sync(&allowed, ops))
        .await
        .map_err(|e| e.to_string())?
}

fn rewrite_sync(path: &Path, ops: Vec<EditOp>) -> Result<Vec<String>, String> {
    let mut zip = open_zip(path)?;

    // Resolve op entry names to actual zip names up front (immutable borrows),
    // then the write pass only needs the archive open for reading.
    let mut replaced: HashMap<String, Vec<u8>> = HashMap::new();
    let mut added: Vec<(String, Vec<u8>)> = Vec::new();
    let mut deleted: HashSet<String> = HashSet::new();
    let mut summary: Vec<String> = Vec::new();

    for op in ops {
        match op {
            EditOp::ReplaceEntry { entry, content } => {
                let actual = find_zip_name(&zip, &entry)
                    .ok_or_else(|| format!("replace: entry {entry} not found"))?;
                summary.push(format!("replace {entry}"));
                replaced.insert(actual, content.into_bytes());
            }
            EditOp::AddTextEntry { entry, content } => {
                summary.push(format!("add {entry}"));
                added.push((entry, content.into_bytes()));
            }
            EditOp::AddBinaryEntry { entry, temp_path } => {
                let data = fs::read(&temp_path).map_err(|e| format!("temp {temp_path}: {e}"))?;
                summary.push(format!("add {entry} ({} bytes)", data.len()));
                added.push((entry, data));
            }
            EditOp::DeleteEntry { entry } => {
                let actual = find_zip_name(&zip, &entry)
                    .ok_or_else(|| format!("delete: entry {entry} not found"))?;
                summary.push(format!("delete {entry}"));
                deleted.insert(actual);
            }
        }
    }

    let out = rebuild_zip(&mut zip, &replaced, &deleted, &added)?;

    fs::write(path, &out).map_err(|e| format!("write {path:?}: {e}"))?;
    Ok(summary)
}

/// Rebuilds the container in memory: `mimetype` first and STORED, replaced
/// entries swapped in, deleted entries dropped, additions appended.
fn rebuild_zip<R: Read + std::io::Seek>(
    zip: &mut ZipArchive<R>,
    replaced: &HashMap<String, Vec<u8>>,
    deleted: &HashSet<String>,
    added: &[(String, Vec<u8>)],
) -> Result<Vec<u8>, String> {
    let mut out: Vec<u8> = Vec::new();
    {
        let mut writer = zip::ZipWriter::new(std::io::Cursor::new(&mut out));
        // OCF requires mimetype to be the first entry, STORED, with no extra field.
        writer
            .start_file(
                MIMETYPE,
                SimpleFileOptions::default().compression_method(CompressionMethod::Stored),
            )
            .map_err(|e| format!("zip write mimetype: {e}"))?;
        std::io::Write::write_all(&mut writer, MIMETYPE_CONTENT)
            .map_err(|e| format!("zip write mimetype: {e}"))?;

        let names: Vec<String> = (0..zip.len())
            .filter_map(|i| {
            zip.by_index(i)
                .ok()
                .and_then(|e| e.name().ok().map(|n| n.into_owned()))
        })
            .collect();
        for name in &names {
            if name == MIMETYPE {
                continue;
            }
            if deleted.contains(name) {
                continue;
            }
            let content = match replaced.get(name) {
                Some(data) => data.clone(),
                None => read_zip_entry(zip, name)?,
            };
            write_entry(&mut writer, name, &content)?;
        }
        for (name, content) in added {
            write_entry(&mut writer, name, content)?;
        }
        writer.finish().map_err(|e| format!("zip finish: {e}"))?;
    }
    Ok(out)
}

fn write_entry(
    writer: &mut zip::ZipWriter<std::io::Cursor<&mut Vec<u8>>>,
    name: &str,
    content: &[u8],
) -> Result<(), String> {
    let options = SimpleFileOptions::default()
        .compression_method(CompressionMethod::Deflated)
        .large_file(true);
    writer
        .start_file(name, options)
        .map_err(|e| format!("zip write {name}: {e}"))?;
    std::io::Write::write_all(writer, content).map_err(|e| format!("zip write {name}: {e}"))
}

/// Whole-book find & replace across text entries. Returns the number of
/// replacements and the entries that changed.
#[tauri::command]
pub async fn replace_in_epub<R: Runtime>(
    app: AppHandle<R>,
    path: String,
    find: String,
    replacement: String,
    is_regex: bool,
    case_sensitive: bool,
) -> Result<(u32, Vec<String>), String> {
    let allowed = ensure_path_allowed(&app, &path).map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        replace_sync(&allowed, &find, &replacement, is_regex, case_sensitive)
    })
    .await
    .map_err(|e| e.to_string())?
}

fn replace_sync(
    path: &Path,
    find: &str,
    replacement: &str,
    is_regex: bool,
    case_sensitive: bool,
) -> Result<(u32, Vec<String>), String> {
    if find.is_empty() {
        return Err("find must not be empty".into());
    }
    let mut zip = open_zip(path)?;
    let pattern = match (is_regex, case_sensitive) {
        (true, true) => find.to_string(),
        (true, false) => format!("(?i){find}"),
        (false, true) => regex::escape(find),
        (false, false) => format!("(?i){}", regex::escape(find)),
    };
    let re = regex::Regex::new(&pattern).map_err(|e| format!("regex: {e}"))?;
    // regex replacement syntax uses $-refs; escape them so the user's text
    // lands verbatim.
    let literal_replacement = replacement.replace('$', "$$");

    let mut ops: Vec<EditOp> = Vec::new();
    let mut changed: Vec<String> = Vec::new();
    let mut count: u32 = 0;
    let names: Vec<String> = (0..zip.len())
        .filter_map(|i| {
            zip.by_index(i)
                .ok()
                .and_then(|e| e.name().ok().map(|n| n.into_owned()))
        })
        .collect();
    for name in &names {
        if !is_text_entry_name(name) {
            continue;
        }
        let bytes = read_zip_entry(&mut zip, name)?;
        let content = String::from_utf8_lossy(strip_xml_bom(&bytes)).into_owned();
        let hits = re.find_iter(&content).count() as u32;
        if hits > 0 {
            count += hits;
            let new_content = re.replace_all(&content, &literal_replacement).into_owned();
            changed.push(name.clone());
            ops.push(EditOp::ReplaceEntry { entry: name.clone(), content: new_content });
        }
    }
    if !ops.is_empty() {
        rewrite_sync(path, ops)?;
    }
    Ok((count, changed))
}

/// Idempotent CSS injection: strips a previous block starting at `marker`
/// in every stylesheet, appends `css`, and (when the book has no CSS at all)
/// creates one beside the OPF and registers it in the manifest.
#[tauri::command]
pub async fn apply_epub_css<R: Runtime>(
    app: AppHandle<R>,
    path: String,
    css: String,
    marker: String,
) -> Result<Vec<String>, String> {
    let allowed = ensure_path_allowed(&app, &path).map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || apply_css_sync(&allowed, &css, &marker))
        .await
        .map_err(|e| e.to_string())?
}

fn apply_css_sync(path: &Path, css: &str, marker: &str) -> Result<Vec<String>, String> {
    let mut zip = open_zip(path)?;
    let opf_entry = read_rootfile_path(&mut zip)?;
    let opf_bytes = read_zip_entry(&mut zip, &opf_entry)?;
    let mut opf = String::from_utf8_lossy(strip_xml_bom(&opf_bytes)).into_owned();
    let opf_dir = dir_of(&opf_entry);

    let mut ops: Vec<EditOp> = Vec::new();
    let mut changed: Vec<String> = Vec::new();
    let names: Vec<String> = (0..zip.len())
        .filter_map(|i| {
            zip.by_index(i)
                .ok()
                .and_then(|e| e.name().ok().map(|n| n.into_owned()))
        })
        .collect();
    let css_names: Vec<&String> = names.iter().filter(|n| is_css_entry_name(n)).collect();

    if css_names.is_empty() {
        let (entry, href) = if opf_dir.is_empty() {
            ("style_readest_edit.css".to_string(), "style_readest_edit.css".to_string())
        } else {
            (
                format!("{opf_dir}/style_readest_edit.css"),
                "style_readest_edit.css".to_string(),
            )
        };
        if !opf.contains("readest_edit_css") {
            opf = opf.replacen(
                "</manifest>",
                &format!(
                    "<item id=\"readest_edit_css\" href=\"{href}\" media-type=\"text/css\"/></manifest>"
                ),
                1,
            );
        }
        ops.push(EditOp::ReplaceEntry { entry: opf_entry, content: opf });
        ops.push(EditOp::AddTextEntry { entry, content: css.to_string() });
        changed.push("style_readest_edit.css (new)".to_string());
    } else {
        for name in css_names {
            let bytes = read_zip_entry(&mut zip, name)?;
            let content = String::from_utf8_lossy(strip_xml_bom(&bytes)).into_owned();
            let stripped = match content.find(marker) {
                Some(i) => content[..i].trim_end().to_string(),
                None => content.trim_end().to_string(),
            };
            let new_content = format!("{stripped}\n\n{css}\n");
            if new_content != content {
                ops.push(EditOp::ReplaceEntry { entry: name.clone(), content: new_content });
                changed.push(name.clone());
            }
        }
    }
    if !ops.is_empty() {
        rewrite_sync(path, ops)?;
    }
    Ok(changed)
}

// ---------------------------------------------------------------------------
// Sigil launch + jump to the current reading position
// ---------------------------------------------------------------------------

#[tauri::command]
#[cfg(desktop)]
pub async fn launch_sigil<R: Runtime>(
    app: AppHandle<R>,
    epub_path: String,
    snippet: String,
    chapter_hint: Option<String>,
) -> Result<String, String> {
    let allowed = ensure_path_allowed(&app, &epub_path).map_err(|e| e.to_string())?;
    let snippet = snippet.trim().to_string();

    // Remember the jump target (used by tooling and a future Sigil plugin).
    if let Ok(data_dir) = app.path().app_data_dir() {
        let jump = serde_json::json!({
            "epub": allowed.to_string_lossy(),
            "snippet": snippet,
            "chapter": chapter_hint,
            "at": std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0),
        });
        let _ = fs::write(data_dir.join("jump.json"), jump.to_string());
    }

    #[cfg(target_os = "windows")]
    {
        use std::process::Command;
        let sigil_exe = find_sigil_exe();
        let sigil_running = Command::new("tasklist")
            .args(["/FI", "IMAGENAME eq Sigil.exe", "/NH", "/FO", "CSV"])
            .output()
            .map(|o| String::from_utf8_lossy(&o.stdout).contains("Sigil.exe"))
            .unwrap_or(false);

        // FindReplace.cpp restores find_strings[0] into the find box and
        // look_where (1 = LookWhere_AllHTMLFiles) into the scope dropdown on
        // startup — but only if we edit the ini while Sigil is closed.
        let prefilled = !sigil_running && !snippet.is_empty() && prefill_sigil_search_ini(&snippet).is_ok();

        Command::new(&sigil_exe)
            .arg(&allowed)
            .spawn()
            .map_err(|e| format!("launch Sigil: {e}"))?;

        let notes = if prefilled {
            wait_for_sigil_window();
            put_snippet_on_clipboard(&app, &snippet);
            send_ctrl_f();
            "已聚焦 Sigil 并发送 Ctrl+F，查找框内为当前阅读片段（范围为全部 HTML 文件），按回车即跳转。"
        } else if sigil_running {
            put_snippet_on_clipboard(&app, &snippet);
            "Sigil 已在运行：查找词已复制到剪贴板，请在 Sigil 中 Ctrl+F 后粘贴并查找。"
        } else {
            "未预填查找词，请在 Sigil 中自行定位。"
        };
        return Ok(format!("Sigil 已启动（{sigil_exe}）。{notes}"));
    }

    #[cfg(not(target_os = "windows"))]
    {
        let sigil_exe = std::env::var("SIGIL_PATH").unwrap_or_else(|_| "sigil".to_string());
        std::process::Command::new(&sigil_exe)
            .arg(&allowed)
            .spawn()
            .map_err(|e| format!("launch Sigil: {e}"))?;
        Ok("Sigil 已启动（非 Windows 平台不自动定位）。".to_string())
    }
}

#[cfg(not(desktop))]
#[tauri::command]
pub async fn launch_sigil<R: Runtime>(
    _app: AppHandle<R>,
    _epub_path: String,
    _snippet: String,
    _chapter_hint: Option<String>,
) -> Result<String, String> {
    Err("Sigil editing is only available on desktop".into())
}

#[cfg(target_os = "windows")]
fn find_sigil_exe() -> String {
    if let Ok(p) = std::env::var("SIGIL_PATH") {
        if !p.is_empty() {
            return p;
        }
    }
    // Registry: HKLM\SOFTWARE\Sigil_is1 → InstallLocation (Inno Setup layout).
    use winreg::enums::{HKEY_LOCAL_MACHINE, KEY_READ};
    use winreg::RegKey;
    if let Ok(key) = RegKey::predef(HKEY_LOCAL_MACHINE)
        .open_subkey_with_flags("SOFTWARE\\Sigil_is1", KEY_READ)
    {
        if let Ok(dir) = key.get_value::<String, _>("InstallLocation") {
            let exe = PathBuf::from(dir.trim_matches('"')).join("Sigil.exe");
            if exe.exists() {
                return exe.to_string_lossy().into_owned();
            }
        }
    }
    "C:\\Program Files\\Sigil\\Sigil.exe".to_string()
}

/// Escapes a string for a QSettings INI list value (backslash and comma are
/// the escape/separator characters QSettings uses there).
#[cfg(target_os = "windows")]
fn qsettings_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            ',' => out.push_str("\\,"),
            '\n' | '\r' | '\t' => out.push(' '),
            _ => out.push(ch),
        }
    }
    out.trim().to_string()
}

/// Rewrites [find_replace] in sigil_v6.ini while Sigil is closed, so it
/// starts with our snippet in the find box and "All HTML Files" as scope.
#[cfg(target_os = "windows")]
fn prefill_sigil_search_ini(snippet: &str) -> Result<(), String> {
    let ini = std::env::var("LOCALAPPDATA")
        .map(|base| PathBuf::from(base).join("sigil-ebook").join("sigil").join("sigil_v6.ini"))
        .map_err(|_| "LOCALAPPDATA not set".to_string())?;
    let content = match fs::read_to_string(&ini) {
        Ok(c) => c,
        Err(_) => return Ok(()), // No Sigil config yet: skip prefill silently.
    };

    let escaped = qsettings_escape(snippet);
    let mut in_find_replace = false;
    let mut saw_find_strings = false;
    let mut saw_look_where = false;
    let mut lines: Vec<String> = content.lines().map(|l| l.to_string()).collect();
    for line in lines.iter_mut() {
        let trimmed = line.trim();
        if trimmed == "[find_replace]" {
            in_find_replace = true;
            continue;
        }
        if trimmed.starts_with('[') && trimmed.ends_with(']') {
            in_find_replace = false;
            continue;
        }
        if !in_find_replace {
            continue;
        }
        if trimmed.starts_with("find_strings") {
            *line = format!("find_strings={escaped}");
            saw_find_strings = true;
        } else if trimmed.starts_with("look_where") {
            *line = "look_where=1".to_string();
            saw_look_where = true;
        } else if trimmed.starts_with("search_direction") {
            *line = "search_direction=0".to_string();
        } else if trimmed.starts_with("search_mode") {
            *line = "search_mode=0".to_string();
        }
    }
    if !saw_find_strings {
        lines.push(format!("find_strings={escaped}"));
    }
    if !saw_look_where {
        lines.push("look_where=1".to_string());
    }
    let mut new_content = lines.join("\n");
    new_content.push('\n');
    fs::write(&ini, new_content).map_err(|e| format!("write sigil ini: {e}"))
}

/// Polls for the Sigil main window (title ends with "- Sigil") and brings it
/// to the front. Non-fatal on failure.
#[cfg(target_os = "windows")]
fn wait_for_sigil_window() {
    use std::time::{Duration, Instant};
    let deadline = Instant::now() + Duration::from_secs(30);
    while Instant::now() < deadline {
        let hwnd = find_sigil_hwnd();
        if hwnd != 0 {
            unsafe {
                use windows::Win32::Foundation::HWND;
                use windows::Win32::UI::WindowsAndMessaging::{SetForegroundWindow, ShowWindow, SW_SHOW};
                let _ = ShowWindow(HWND(hwnd as *mut core::ffi::c_void), SW_SHOW);
                let _ = SetForegroundWindow(HWND(hwnd as *mut core::ffi::c_void));
            }
            std::thread::sleep(Duration::from_millis(600));
            return;
        }
        std::thread::sleep(Duration::from_millis(500));
    }
}

#[cfg(target_os = "windows")]
fn find_sigil_hwnd() -> usize {
    use windows::Win32::Foundation::{HWND, LPARAM};
    use windows::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetWindowTextW, IsWindowVisible,
    };
    use windows::core::BOOL;

    struct Ctx {
        found: usize,
    }
    let mut ctx = Ctx { found: 0 };
    unsafe extern "system" fn enum_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let ctx = &mut *(lparam.0 as *mut Ctx);
        if IsWindowVisible(hwnd).as_bool() {
            let mut buf = [0u16; 512];
            let len = GetWindowTextW(hwnd, &mut buf);
            if len > 0 {
                let title = String::from_utf16_lossy(&buf[..len as usize]);
                if title.trim_end().ends_with("- Sigil") {
                    ctx.found = hwnd.0 as usize;
                    return BOOL(0);
                }
            }
        }
        BOOL(1)
    }
    unsafe {
        let _ = EnumWindows(Some(enum_proc), LPARAM(&mut ctx as *mut Ctx as isize));
    }
    ctx.found
}

#[cfg(target_os = "windows")]
fn put_snippet_on_clipboard<R: Runtime>(app: &AppHandle<R>, snippet: &str) {
    use tauri_plugin_clipboard_manager::ClipboardExt;
    let _ = app.clipboard().write_text(snippet.to_string());
}

#[cfg(target_os = "windows")]
fn send_ctrl_f() {
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        KEYBD_EVENT_FLAGS, KEYEVENTF_KEYUP, SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT,
        VIRTUAL_KEY, VK_CONTROL, VK_F,
    };

    let make = |vk: VIRTUAL_KEY, up: bool| INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: vk,
                wScan: 0,
                dwFlags: if up { KEYEVENTF_KEYUP } else { KEYBD_EVENT_FLAGS(0) },
                time: 0,
                dwExtraInfo: 0,
            },
        },
    };
    let inputs = [
        make(VK_CONTROL, false),
        make(VK_F, false),
        make(VK_F, true),
        make(VK_CONTROL, true),
    ];
    unsafe {
        SendInput(&inputs, std::mem::size_of::<INPUT>() as i32);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_href() {
        assert_eq!(resolve_href("OEBPS", "Text/ch1.xhtml"), "OEBPS/Text/ch1.xhtml");
        assert_eq!(resolve_href("OEBPS", "../Images/a.png"), "Images/a.png");
        assert_eq!(resolve_href("", "Text/ch1.xhtml"), "Text/ch1.xhtml");
        assert_eq!(resolve_href("OEBPS/Text", "./x.xhtml"), "OEBPS/Text/x.xhtml");
    }

    #[test]
    fn qsettings_escapes() {
        assert_eq!(qsettings_escape("a,b\\c"), "a\\,b\\\\c");
        assert_eq!(qsettings_escape("x\ny"), "x y");
    }

    /// Builds a minimal valid OCF EPUB in `dir` and returns its path.
    fn make_minimal_epub(dir: &Path) -> PathBuf {
        let path = dir.join("sample.epub");
        let opf = r#"<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Sample</dc:title></metadata>
  <manifest>
    <item id="ch1" href="Text/ch1.xhtml" media-type="application/xhtml+xml"/>
    <item id="css" href="Styles/main.css" media-type="text/css"/>
  </manifest>
  <spine><itemref idref="ch1"/></spine>
</package>"#;
        let xhtml = r#"<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Ch1</title></head>
<body><p>Alpha beta gamma.</p></body></html>"#;
        let mut zip = zip::ZipWriter::new(fs::File::create(&path).unwrap());
        zip.start_file(MIMETYPE, SimpleFileOptions::default().compression_method(CompressionMethod::Stored)).unwrap();
        std::io::Write::write_all(&mut zip, MIMETYPE_CONTENT).unwrap();
        for (name, content) in [
            ("META-INF/container.xml", r#"<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>"#),
            ("OEBPS/content.opf", opf),
            ("OEBPS/Text/ch1.xhtml", xhtml),
            ("OEBPS/Styles/main.css", "body { color: black; }"),
        ] {
            zip.start_file(name, SimpleFileOptions::default().compression_method(CompressionMethod::Deflated)).unwrap();
            std::io::Write::write_all(&mut zip, content.as_bytes()).unwrap();
        }
        zip.finish().unwrap();
        path
    }

    fn assert_ocf_valid(path: &Path) {
        let mut zip = open_zip(path).unwrap();
        assert_eq!(zip.by_index(0).unwrap().name().unwrap(), MIMETYPE);
        assert_eq!(zip.by_index(0).unwrap().compression(), CompressionMethod::Stored);
        assert_eq!(read_zip_entry(&mut zip, MIMETYPE).unwrap(), MIMETYPE_CONTENT);
    }

    #[test]
    fn rewrite_replace_and_css_roundtrip() {
        let dir = std::env::temp_dir().join(format!("readest_edit_test_{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let path = make_minimal_epub(&dir);

        let st = read_structure_sync(&path).unwrap();
        assert_eq!(st.opf_entry, "OEBPS/content.opf");
        assert_eq!(st.spine, vec!["OEBPS/Text/ch1.xhtml".to_string()]);

        // Direct text replace
        rewrite_sync(
            &path,
            vec![EditOp::ReplaceEntry {
                entry: "OEBPS/Text/ch1.xhtml".into(),
                content: "<html xmlns=\"http://www.w3.org/1999/xhtml\"><body><p>One two.</p></body></html>".into(),
            }],
        )
        .unwrap();
        assert_ocf_valid(&path);
        let mut zip = open_zip(&path).unwrap();
        let body = read_zip_entry(&mut zip, "OEBPS/Text/ch1.xhtml").unwrap();
        assert!(String::from_utf8_lossy(&body).contains("One two."));
        drop(zip);

        // Whole-book find & replace
        let (count, changed) = replace_sync(&path, "two", "TWO", false, true).unwrap();
        assert_eq!(count, 1);
        assert_eq!(changed, vec!["OEBPS/Text/ch1.xhtml".to_string()]);
        assert_ocf_valid(&path);

        // CSS injection (idempotent)
        let css = "/* ===== Readest Edit 注入样式 ===== */\nbody { font-family: serif !important; }";
        let c1 = apply_css_sync(&path, css, "/* ===== Readest Edit 注入样式 ===== */").unwrap();
        assert_eq!(c1, vec!["OEBPS/Styles/main.css".to_string()]);
        let c2 = apply_css_sync(&path, css, "/* ===== Readest Edit 注入样式 ===== */").unwrap();
        assert!(c2.is_empty(), "CSS injection must be idempotent");
        assert_ocf_valid(&path);
        let mut zip = open_zip(&path).unwrap();
        let style = String::from_utf8_lossy(&read_zip_entry(&mut zip, "OEBPS/Styles/main.css").unwrap()).into_owned();
        assert_eq!(style.matches("font-family: serif").count(), 1);
        assert!(style.contains("color: black"));
        drop(zip);

        // Add binary entry
        rewrite_sync(
            &path,
            vec![EditOp::AddBinaryEntry {
                entry: "OEBPS/Images/new.png".into(),
                temp_path: {
                    let tmp = dir.join("pixel.png");
                    fs::write(&tmp, [0x89u8, b'P', b'N', b'G']).unwrap();
                    tmp.to_string_lossy().into_owned()
                },
            }],
        )
        .unwrap();
        assert_ocf_valid(&path);
        let mut zip = open_zip(&path).unwrap();
        assert_eq!(read_zip_entry(&mut zip, "OEBPS/Images/new.png").unwrap(), vec![0x89, b'P', b'N', b'G']);
        drop(zip);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn parse_real_epub_if_env_set() {
        let Ok(path) = std::env::var("READEST_REAL_EPUB") else {
            return;
        };
        let st = read_structure_sync(Path::new(&path)).expect("read_structure_sync failed");
        println!(
            "opf={} manifest={} spine={} entries={} first_spine={:?}",
            st.opf_entry,
            st.manifest.len(),
            st.spine.len(),
            st.all_entries.len(),
            st.spine.first()
        );
        assert!(!st.spine.is_empty());
    }
}
