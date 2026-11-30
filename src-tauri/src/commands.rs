//! Tauri 命令层（契约 §3，共 21 个命令）。
//!
//! 只做参数校验、状态调用与错误映射；具体逻辑在 `queue` / `sources` / `library`。
//! 所有参数经 `#[tauri::command(rename_all = "camelCase")]` 与前端 camelCase 对齐。

use std::path::PathBuf;
use std::sync::Arc;

use crate::models::{
    AppSnapshot, DownloadRequest, DownloadTask, LocalFile, RepoDetail, RepoSearchPage,
    RevisionList, SearchQuery, Settings, Source,
};
use crate::queue;
use crate::sources;
use crate::state::AppState;
use crate::util::{self, AppHandleSink, EventSink};

// ---------------------------------------------------------------------------
// 1. get_snapshot
// ---------------------------------------------------------------------------

#[tauri::command(rename_all = "camelCase")]
pub fn get_snapshot(state: tauri::State<'_, Arc<AppState>>) -> Result<AppSnapshot, String> {
    let state = state.inner();
    Ok(AppSnapshot {
        tasks: state.tasks_snapshot(),
        settings: state.current_settings(),
        app_version: crate::models::APP_VERSION.to_string(),
        data_dir: state.data_dir.to_string_lossy().into_owned(),
        default_download_dir: crate::settings::default_download_dir(),
    })
}

// ---------------------------------------------------------------------------
// 2. search_repos
// ---------------------------------------------------------------------------

#[tauri::command(rename_all = "camelCase")]
pub async fn search_repos(
    state: tauri::State<'_, Arc<AppState>>,
    source: Source,
    query: String,
    page: u32,
    limit: u32,
    cursor: Option<String>,
) -> Result<RepoSearchPage, String> {
    let state = state.inner().clone();
    let query = SearchQuery {
        source,
        query: query.trim().to_string(),
        page: page.max(1),
        limit: limit.clamp(1, 50),
        cursor: cursor.filter(|cursor| !cursor.trim().is_empty()),
    };
    let client = state.current_client();
    let settings = state.current_settings();
    sources::search(&client, &settings, &query).await
}

// ---------------------------------------------------------------------------
// 3. get_repo_detail
// ---------------------------------------------------------------------------

#[tauri::command(rename_all = "camelCase")]
pub async fn get_repo_detail(
    state: tauri::State<'_, Arc<AppState>>,
    source: Source,
    repo_id: String,
    revision: Option<String>,
) -> Result<RepoDetail, String> {
    let state = state.inner().clone();
    let client = state.current_client();
    let settings = state.current_settings();
    sources::get_repo_detail(
        &client,
        &settings,
        source,
        &repo_id,
        revision.as_deref(),
    )
    .await
}

// ---------------------------------------------------------------------------
// 3c. inspect_repo_files
// ---------------------------------------------------------------------------

#[tauri::command(rename_all = "camelCase")]
pub async fn inspect_repo_files(
    state: tauri::State<'_, Arc<AppState>>,
    source: Source,
    repo_id: String,
    revision: String,
    save_dir: String,
    files: Vec<crate::models::RepoFile>,
    verify: bool,
) -> Result<Vec<crate::local_files::LocalMatch>, String> {
    let state = state.inner().clone();
    tokio::task::spawn_blocking(move || {
        crate::local_files::inspect(&state, source, &repo_id, &revision, &save_dir, &files, verify)
    })
    .await
    .map_err(|e| format!("检查本地文件失败：{e}"))
}

/// Freeze the selected upstream manifest before preparing the replacement.
#[tauri::command(rename_all = "camelCase")]
pub async fn prepare_model_update(
    state: tauri::State<'_, Arc<AppState>>,
    source: Source,
    repo_id: String,
    revision: String,
    save_dir: String,
    paths: Vec<String>,
    library_paths: Option<Vec<String>>,
    original_source: Option<Source>,
    original_revision: Option<String>,
) -> Result<crate::model_updates::ModelUpdate, String> {
    let state = state.inner().clone();
    let settings = state.current_settings();
    let repo_id = util::sanitize_repo_id(&repo_id)?;
    let revision = util::sanitize_remote_path(&revision)?;
    let mut download_revision = revision.clone();
    if source == Source::Huggingface {
        let url = format!(
            "{}/api/models/{}/revision/{}",
            sources::endpoint(&settings, source),
            sources::encode_path(&repo_id),
            sources::encode_revision(&revision)
        );
        let response = sources::with_auth(state.current_client().get(url), &settings, source)
            .send()
            .await
            .map_err(|e| e.to_string())?;
        let value: serde_json::Value = response
            .error_for_status()
            .map_err(|e| e.to_string())?
            .json()
            .await
            .map_err(|e| e.to_string())?;
        download_revision = value
            .get("sha")
            .and_then(|s| s.as_str())
            .filter(|s| s.len() == 40 && s.bytes().all(|b| b.is_ascii_hexdigit()))
            .ok_or("无法固定远端提交，请稍后重新检查")?
            .to_string();
    }
    let repo = sources::get_repo_detail(
        &state.current_client(),
        &settings,
        source,
        &repo_id,
        Some(&download_revision),
    )
    .await?;
    let endpoint = sources::endpoint(&settings, source).to_string();
    tokio::task::spawn_blocking(move || {
        if let Some(local) = library_paths {
            if local.is_empty() {
                return Err("未选择本地权重".into());
            }
            let roots = library_scan_roots(&state.current_settings());
            let root = crate::library::resolve_scan_path(std::path::Path::new(&save_dir), &roots)?;
            let mapped = crate::library_origins::selected_origins(
                &state,
                &roots,
                &local,
                original_source.unwrap_or(source),
                &repo_id,
                original_revision.as_deref().unwrap_or(&revision),
            )?;
            crate::model_updates::prepare_for_targets(
                &state,
                repo,
                revision,
                endpoint,
                &root.to_string_lossy(),
                &paths,
                &mapped,
            )
        } else {
            crate::model_updates::prepare(&state, repo, revision, endpoint, &save_dir, &paths)
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn library_update_inventory(
    state: tauri::State<'_, Arc<AppState>>,
) -> Result<Vec<crate::library_origins::InventoryFile>, String> {
    let state = state.inner().clone();
    let roots = library_scan_roots(&state.current_settings());
    tokio::task::spawn_blocking(move || crate::library_origins::inventory(&state, &roots))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command(rename_all = "camelCase")]
pub async fn verify_library_digests(
    state: tauri::State<'_, Arc<AppState>>,
    source: Source,
    repo_id: String,
    revision: String,
    paths: Vec<String>,
    progress: tauri::ipc::Channel<serde_json::Value>,
) -> Result<Vec<crate::library_origins::DigestReport>, String> {
    let state = state.inner().clone();
    let repo = sources::get_repo_detail(
        &state.current_client(),
        &state.current_settings(),
        source,
        &util::sanitize_repo_id(&repo_id)?,
        Some(&revision),
    )
    .await?;
    tokio::task::spawn_blocking(move || {
        let roots = library_scan_roots(&state.current_settings());
        crate::library_origins::verify_digests(
            &state,
            &roots,
            &repo,
            &paths,
            |index, path, bytes| {
                let _ = progress.send(serde_json::json!({"index":index,"path":path,"bytes":bytes}));
            },
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command(rename_all = "camelCase")]
pub async fn bind_reviewed_origins(
    state: tauri::State<'_, Arc<AppState>>,
    source: Source,
    repo_id: String,
    groups: Vec<crate::library_origins::BulkGroup>,
    progress: tauri::ipc::Channel<serde_json::Value>,
) -> Result<Vec<crate::library_origins::BulkResult>, String> {
    let state = state.inner().clone();
    let repo = sources::get_repo_detail(
        &state.current_client(),
        &state.current_settings(),
        source,
        &util::sanitize_repo_id(&repo_id)?,
        Some(source.default_revision()),
    )
    .await?;
    tokio::task::spawn_blocking(move || {
        let roots = library_scan_roots(&state.current_settings());
        crate::library_origins::bind_reviewed(&state, &roots, repo, groups, |path, bytes| {
            let _ = progress.send(serde_json::json!({"path":path,"bytes":bytes}));
        })
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command(rename_all = "camelCase")]
pub async fn bind_library_source(
    state: tauri::State<'_, Arc<AppState>>,
    path: String,
    source: Source,
    repo_id: String,
    revision: String,
    remote_path: String,
    exact_path: Option<bool>,
    shard_paths: Option<Vec<String>>,
    approved_paths: Option<Vec<String>>,
) -> Result<crate::library_origins::BindResult, String> {
    let state = state.inner().clone();
    let repo_id = util::sanitize_repo_id(&repo_id)?;
    let revision = util::sanitize_remote_path(&revision)?;
    let remote_path = util::sanitize_remote_path(&remote_path.replace('\\', "/"))?;
    let detail = sources::get_repo_detail(
        &state.current_client(),
        &state.current_settings(),
        source,
        &repo_id,
        Some(&revision),
    )
    .await?;
    let paths=shard_paths.unwrap_or_else(||vec![path.clone()]);
    if paths.first()!=Some(&path) {return Err("分片列表与所选文件不一致".into());}
    tokio::task::spawn_blocking(move || {
        let roots = library_scan_roots(&state.current_settings());
        crate::library_origins::bind_files(&state,&roots,&paths,source,&repo_id,&revision,detail.files,&remote_path,exact_path,approved_paths.as_deref())
    }).await.map_err(|e|e.to_string())?

}

#[tauri::command(rename_all = "camelCase")]
pub fn list_model_updates(state: tauri::State<'_, Arc<AppState>>) -> Vec<crate::model_updates::ModelUpdate> { state.model_updates.list() }

#[tauri::command(rename_all = "camelCase")]
pub async fn model_update_action(state: tauri::State<'_, Arc<AppState>>, id: String, action: String) -> Result<(),String> {
    let state = state.inner().clone(); let copy=state.clone();
    tokio::task::spawn_blocking(move || crate::model_updates::action(&copy,&id,&action)).await.map_err(|e|e.to_string())??;
    tauri::async_runtime::spawn(crate::model_updates::run_pending(state));
    Ok(())
}

/// 命令 4：批量新建下载任务。
///
/// 注意：自 P2a 起本命令**逐条校验、非法项被跳过**（仅当整批全部非法时返回首个中文
/// 错误，前端 toast 可提示）；返回值仍为契约规定的「实际新建的任务列表」。
#[tauri::command(rename_all = "camelCase")]
pub async fn start_downloads(
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<AppState>>,
    requests: Vec<DownloadRequest>,
) -> Result<Vec<DownloadTask>, String> {
    let state = state.inner().clone();
    tokio::task::spawn_blocking(move || queue::start_downloads(&state, requests, &AppHandleSink::new(app)))
        .await
        .map_err(|e| format!("创建下载任务失败：{e}"))?
}

// ---------------------------------------------------------------------------
// 5-10. 单任务操作
// ---------------------------------------------------------------------------

#[tauri::command(rename_all = "camelCase")]
pub fn pause_download(
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<AppState>>,
    task_id: String,
) -> Result<(), String> {
    let sink = AppHandleSink::new(app);
    queue::pause_task(state.inner(), &sink, &task_id)
}

#[tauri::command(rename_all = "camelCase")]
pub fn resume_download(
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<AppState>>,
    task_id: String,
) -> Result<(), String> {
    let sink = AppHandleSink::new(app);
    queue::resume_task(state.inner(), &sink, &task_id)
}

#[tauri::command(rename_all = "camelCase")]
pub fn pause_all(app: tauri::AppHandle, state: tauri::State<'_, Arc<AppState>>) -> Result<(), String> {
    let sink = AppHandleSink::new(app);
    queue::pause_all(state.inner(), &sink);
    Ok(())
}

#[tauri::command(rename_all = "camelCase")]
pub fn resume_all(app: tauri::AppHandle, state: tauri::State<'_, Arc<AppState>>) -> Result<(), String> {
    let sink = AppHandleSink::new(app);
    queue::resume_all(state.inner(), &sink);
    Ok(())
}

#[tauri::command(rename_all = "camelCase")]
pub fn cancel_download(
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<AppState>>,
    task_id: String,
    delete_partial: bool,
) -> Result<(), String> {
    let sink = AppHandleSink::new(app);
    queue::cancel_task(state.inner(), &sink, &task_id, delete_partial)
}

#[tauri::command(rename_all = "camelCase")]
pub fn retry_download(
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<AppState>>,
    task_id: String,
) -> Result<(), String> {
    let sink = AppHandleSink::new(app);
    queue::retry_task(state.inner(), &sink, &task_id)
}

// ---------------------------------------------------------------------------
// 11-12. 任务记录清理
// ---------------------------------------------------------------------------

#[tauri::command(rename_all = "camelCase")]
pub fn remove_tasks(
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<AppState>>,
    task_ids: Vec<String>,
) -> Result<(), String> {
    let sink = AppHandleSink::new(app);
    queue::remove_tasks(state.inner(), &sink, &task_ids)
}

#[tauri::command(rename_all = "camelCase")]
pub fn clear_finished(app: tauri::AppHandle, state: tauri::State<'_, Arc<AppState>>) -> Result<(), String> {
    let sink = AppHandleSink::new(app);
    queue::clear_finished(state.inner(), &sink)
}

// ---------------------------------------------------------------------------
// 13-14. 设置
// ---------------------------------------------------------------------------

#[tauri::command(rename_all = "camelCase")]
pub fn get_settings(state: tauri::State<'_, Arc<AppState>>) -> Result<Settings, String> {
    Ok(state.inner().current_settings())
}

#[tauri::command(rename_all = "camelCase")]
pub fn save_settings(
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<AppState>>,
    settings: Settings,
) -> Result<Settings, String> {
    let effective = state.inner().save_settings(settings)?;
    let sink = AppHandleSink::new(app);
    util::emit_settings_updated(&sink, &effective);
    Ok(effective)
}

// ---------------------------------------------------------------------------
// 15. scan_library
// ---------------------------------------------------------------------------

/// 扫描根列表（v0.2.0）：downloadDir 始终在首位，其后为已规范化的 libraryRoots。
fn library_scan_roots(settings: &Settings) -> Vec<PathBuf> {
    let mut roots = vec![PathBuf::from(settings.download_dir.trim())];
    for root in &settings.library_roots {
        let path = PathBuf::from(root);
        if !roots.iter().any(|existing| existing == &path) {
            roots.push(path);
        }
    }
    roots
}

#[tauri::command(rename_all = "camelCase")]
pub async fn scan_library(state: tauri::State<'_, Arc<AppState>>) -> Result<Vec<LocalFile>, String> {
    let state = state.inner().clone();
    let settings = state.current_settings();
    let tasks = state.tasks_snapshot();
    let roots = library_scan_roots(&settings);
    // 扫描是同步 IO，放到阻塞线程池，避免卡住异步运行时。
    tokio::task::spawn_blocking(move || crate::library::scan_library(&roots, &tasks))
        .await
        .map_err(|err| format!("扫描本地模型库失败：{err}"))
}

/// 列出扫描根里残留的 `.part` 临时文件。
#[tauri::command(rename_all = "camelCase")]
pub async fn list_partials(state: tauri::State<'_, Arc<AppState>>) -> Result<Vec<LocalFile>, String> {
    let state = state.inner().clone();
    let settings = state.current_settings();
    let tasks = state.tasks_snapshot();
    let roots = library_scan_roots(&settings);
    tokio::task::spawn_blocking(move || crate::library::scan_partials(&roots, &tasks))
        .await
        .map_err(|err| format!("扫描临时文件失败：{err}"))
}

// ---------------------------------------------------------------------------
// 16. open_path
// ---------------------------------------------------------------------------

#[tauri::command(rename_all = "camelCase")]
pub fn open_path(
    state: tauri::State<'_, Arc<AppState>>,
    path: String,
    reveal: bool,
) -> Result<(), String> {
    let target = PathBuf::from(&path);
    let resolved =
        crate::library::resolve_scan_path(&target, &library_scan_roots(&state.current_settings()))?;
    util::open_in_explorer(&resolved, reveal)
}

/// Reveal only the file recorded by the backend for this download.
#[tauri::command(rename_all = "camelCase")]
pub fn reveal_download(
    state: tauri::State<'_, Arc<AppState>>,
    task_id: String,
) -> Result<(), String> {
    let task = state
        .get_task(&task_id)
        .ok_or_else(|| "下载任务不存在".to_string())?;
    let target = crate::library::task_reveal_path(&task)?;
    util::open_in_explorer(&target, true)
}

// ---------------------------------------------------------------------------
// 17. delete_local_file
// ---------------------------------------------------------------------------

#[tauri::command(rename_all = "camelCase")]
pub fn delete_local_file(
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<AppState>>,
    path: String,
    remove_task: bool,
) -> Result<(), String> {
    let sink = AppHandleSink::new(app);
    delete_local_file_impl(state.inner(), &sink, &path, remove_task)
}

fn delete_local_file_impl(
    state: &Arc<AppState>,
    sink: &dyn EventSink,
    path: &str,
    remove_task: bool,
) -> Result<(), String> {
    let target = PathBuf::from(path);
    if state.model_updates.reserves(&target) { return Err("目标正在进行模型更新".into()); }
    if !target.exists() {
        return Err(format!("文件不存在：{path}"));
    }
    if let Ok(metadata) = std::fs::symlink_metadata(&target) {
        if metadata.file_type().is_symlink() {
            return Err("拒绝删除符号链接文件".to_string());
        }
    }

    // 只允许删除已配置扫描根（downloadDir ∪ libraryRoots）内的文件，防止前端误删任意路径。
    let target =
        crate::library::resolve_scan_path(&target, &library_scan_roots(&state.current_settings()))
            .map_err(|_| "只能删除已配置扫描根目录内的文件".to_string())?;

    let removed = state.delete_library_file(&target, remove_task)?;
    if !removed.is_empty() {
        for task_id in &removed {
            state.remove_control(task_id);
        }
        util::emit_tasks_removed(sink, &removed);
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// 18. test_connection
// ---------------------------------------------------------------------------

#[tauri::command(rename_all = "camelCase")]
pub async fn test_connection(
    state: tauri::State<'_, Arc<AppState>>,
    source: Source,
) -> Result<String, String> {
    let state = state.inner().clone();
    let client = state.current_client();
    let settings = state.current_settings();
    sources::test_connection(&client, &settings, source).await
}

// ---------------------------------------------------------------------------
// 21. list_revisions（v0.2.0）
// ---------------------------------------------------------------------------

#[tauri::command(rename_all = "camelCase")]
pub async fn list_revisions(
    state: tauri::State<'_, Arc<AppState>>,
    source: Source,
    repo_id: String,
) -> Result<RevisionList, String> {
    let state = state.inner().clone();
    let client = state.current_client();
    let settings = state.current_settings();
    sources::list_revisions(&client, &settings, source, &repo_id).await
}

// ---------------------------------------------------------------------------
// 19-20. 目录
// ---------------------------------------------------------------------------

#[tauri::command(rename_all = "camelCase")]
pub fn get_default_download_dir() -> Result<String, String> {
    Ok(crate::settings::default_download_dir())
}

#[tauri::command(rename_all = "camelCase")]
pub fn open_data_dir(state: tauri::State<'_, Arc<AppState>>) -> Result<(), String> {
    util::open_in_explorer(&state.inner().data_dir, false)
}

// ---------------------------------------------------------------------------
// 22. disk_space
// ---------------------------------------------------------------------------

#[tauri::command(rename_all = "camelCase")]
pub fn disk_space(path: String) -> Result<crate::models::DiskSpace, String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err("请选择下载目录后再检查磁盘空间".to_string());
    }
    util::disk_space(std::path::Path::new(trimmed))
}
