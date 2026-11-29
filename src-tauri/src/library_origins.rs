use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use crate::models::{DownloadTask, FileKind, Source, TaskStatus, VerifyStatus};
use crate::{integrity, library, state::AppState, util};
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Origin {
    pub path: String,
    pub source: Source,
    pub repo_id: String,
    pub revision: String,
    pub remote_path: String,
    pub baseline_sha: Option<String>,
    pub baseline_size: Option<u64>,
    pub local_sha: Option<String>,
    pub recorded_at: u64,
}

fn key(path: &str) -> String {
    let path = path.trim_start_matches(r"\\?\").replace('\\', "/");
    if cfg!(windows) {
        path.to_lowercase()
    } else {
        path
    }
}

fn is_weight(kind: FileKind) -> bool {
    matches!(
        kind,
        FileKind::Weight | FileKind::Mmproj | FileKind::Imatrix
    )
}

impl Origin {
    fn from_task(task: &DownloadTask) -> Option<Self> {
        if task.status != TaskStatus::Completed
            || !matches!(
                task.verify_status,
                VerifyStatus::Verified | VerifyStatus::Unavailable
            )
            || !is_weight(util::classify_file(&task.remote_path))
        {
            return None;
        }
        let sha = task.sha256.as_deref().and_then(integrity::normalize_sha256);
        Some(Self {
            path: task.save_path.clone(),
            source: task.source,
            repo_id: task.repo_id.clone(),
            revision: task.revision.clone(),
            remote_path: task.remote_path.clone(),
            local_sha: if task.verify_status == VerifyStatus::Verified {
                sha.clone()
            } else {
                None
            },
            baseline_sha: sha,
            baseline_size: (task.total_size > 0).then_some(task.total_size),
            recorded_at: task.completed_at.unwrap_or(task.added_at),
        })
    }
}

type Entries = HashMap<String, Origin>;
pub struct OriginStore {
    file: PathBuf,
    entries: Mutex<Option<Entries>>,
}
impl OriginStore {
    pub fn new(dir: &Path) -> Self {
        Self {
            file: dir.join("library-origins.json"),
            entries: Mutex::new(None),
        }
    }
    fn access<T>(
        &self,
        f: impl FnOnce(&mut Entries) -> Result<(T, bool), String>,
    ) -> Result<T, String> {
        let mut guard = self.entries.lock().unwrap();
        if guard.is_none() {
            let entries = match std::fs::read(&self.file) {
                Ok(bytes) => {
                    serde_json::from_slice(&bytes).map_err(|e| format!("来源记录格式异常：{e}"))?
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Entries::new(),
                Err(e) => return Err(format!("无法读取模型来源记录：{e}")),
            };
            *guard = Some(entries);
        }
        let entries = guard.as_mut().unwrap();
        let (result, changed) = f(entries)?;
        if changed {
            if let Err(e) = util::atomic_write_json(&self.file, entries) {
                *guard = None;
                return Err(e);
            }
        }
        Ok(result)
    }
    pub fn record_tasks(&self, tasks: &[DownloadTask]) -> Result<(), String> {
        self.access(|entries| {
            let mut changed = false;
            for origin in tasks.iter().filter_map(Origin::from_task) {
                let id = key(&origin.path);
                if entries
                    .get(&id)
                    .is_some_and(|old| old == &origin || old.recorded_at > origin.recorded_at)
                {
                    continue;
                }
                entries.insert(id, origin);
                changed = true;
            }
            Ok(((), changed))
        })
    }
    pub fn snapshot(&self) -> Result<Entries, String> {
        self.access(|entries| Ok((entries.clone(), false)))
    }
    pub fn replace(&self, paths: &[String], records: Vec<Origin>) -> Result<(), String> {
        self.access(|entries| {
            for path in paths {
                entries.remove(&key(path));
            }
            for origin in records {
                entries.insert(key(&origin.path), origin);
            }
            Ok(((), true))
        })
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InventoryFile {
    path: String,
    size: u64,
    root_dir: String,
    local_sha: Option<String>,
    read_error: Option<String>,
    origin: Option<Origin>,
    busy: bool,
}

pub fn inventory(state: &AppState, roots: &[PathBuf]) -> Result<Vec<InventoryFile>, String> {
    let tasks = state.tasks_snapshot();
    state.origins.record_tasks(&tasks)?;
    let origins = state.origins.snapshot()?;
    let scanning = library::scan_library(roots, &[]);
    let active: std::collections::HashSet<_> = tasks
        .iter()
        .filter(|t| !t.is_terminal() || t.verify_status == VerifyStatus::Pending)
        .map(|t| key(&t.save_path))
        .collect();
    Ok(scanning
        .into_iter()
        .filter(|f| is_weight(f.kind))
        .map(|f| {
            let origin = origins.get(&key(&f.path)).cloned();
            let path = Path::new(&f.path);
            let busy = active.contains(&key(&f.path)) || state.model_updates.reserves(path);
            let mut local_sha = state.digests.lookup(path);
            let mut read_error = None;
            // A changed mtime warrants one local digest read. Unchanged weights
            // are checked against the stored remote baseline without reading GBs.
            if !busy
                && local_sha.is_none()
                && origin
                    .as_ref()
                    .is_some_and(|o| f.modified_at > o.recorded_at)
            {
                match state.digests.digest(path) {
                    Ok(hash) => local_sha = Some(hash),
                    Err(e) => read_error = Some(e),
                }
            }
            InventoryFile {
                busy,
                local_sha,
                read_error,
                path: f.path,
                size: f.size,
                root_dir: f.root_dir,
                origin,
            }
        })
        .collect())
}

pub fn selected_origins(
    state: &AppState,
    roots: &[PathBuf],
    paths: &[String],
    source: Source,
    repo: &str,
    revision: &str,
) -> Result<Vec<Origin>, String> {
    let entries = state.origins.snapshot()?;
    paths
        .iter()
        .map(|p| {
            let target = library::resolve_scan_path(Path::new(p), roots)?;
            let origin = entries.get(&key(p)).ok_or("文件缺少来源记录，请重新检查")?;
            if origin.source != source || origin.repo_id != repo || origin.revision != revision {
                return Err("文件来源已改变，请重新检查".into());
            }
            let mut origin = origin.clone();
            origin.path = target.to_string_lossy().into_owned();
            Ok(origin)
        })
        .collect()
}

pub fn associate(
    state: &AppState,
    roots: &[PathBuf],
    path: &Path,
    source: Source,
    repo_id: String,
    revision: String,
    remote: &crate::models::RepoFile,
) -> Result<(), String> {
    let path = library::resolve_scan_path(path, roots)?;
    if !path.is_file()
        || !is_weight(util::classify_file(&path.to_string_lossy()))
        || !is_weight(remote.kind)
    {
        return Err("请选择本地和远端的模型权重文件".into());
    }
    // Compute the content hash outside the queue lock. The digest cache checks
    // the file identity both before and after reading the open file.
    let local_sha = state.digests.digest(&path)?;
    let _guard = state.enqueue_lock.lock().unwrap();
    if state.model_updates.reserves(&path)
        || state.tasks_snapshot().iter().any(|t| {
            (!t.is_terminal() || t.verify_status == VerifyStatus::Pending)
                && util::task_paths_conflict(&path, Path::new(&t.save_path))
        })
    {
        return Err("文件正被任务使用".into());
    }
    let size = path.metadata().map_err(|e| e.to_string())?.len();
    let sha = remote
        .sha256
        .as_deref()
        .and_then(integrity::normalize_sha256);
    let matches = sha.as_ref() == Some(&local_sha);
    let origin = Origin {
        path: path.to_string_lossy().into_owned(),
        source,
        repo_id,
        revision,
        remote_path: remote.path.clone(),
        baseline_sha: sha.filter(|_| matches),
        baseline_size: matches.then_some(size),
        local_sha: Some(local_sha),
        recorded_at: util::now_millis(),
    };
    state.origins.replace(&[], vec![origin])
}
