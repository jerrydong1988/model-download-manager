use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use crate::models::RepoFile;
use crate::models::{DownloadTask, FileKind, Source, TaskStatus, VerifyStatus};
use crate::{integrity, library, state::AppState, util};
use serde::{Deserialize, Serialize};

#[derive(Debug, Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum BindResult {
    Bound,
    Preview {
        paths: Vec<String>,
        regrouped: bool,
    },
    Choose {
        message: &'static str,
        paths: Vec<String>,
    },
}

/// An explicit choice must still exist on the current branch. A basename is
/// sufficient only when exactly one bindable file has that name.
pub fn resolve_binding(
    files: Vec<RepoFile>,
    requested: &str,
    exact: bool,
) -> Result<RepoFile, BindResult> {
    let weights: Vec<_> = files.into_iter().filter(|f| is_weight(f.kind)).collect();
    let qualified = requested.contains('/') || exact;
    if qualified {
        if let Some(file) = weights.iter().find(|f| f.path == requested) {
            return Ok(file.clone());
        }
    }
    let name = requested.rsplit('/').next().unwrap_or(requested);
    let mut matches: Vec<_> = weights
        .iter()
        .filter(|f| f.path.rsplit('/').next() == Some(name))
        .collect();
    if !qualified && matches.len() == 1 {
        return Ok((*matches[0]).clone());
    }
    let message = if matches.len() > 1 {
        "该分支有多个同名权重，请选择完整路径。"
    } else if !matches.is_empty() {
        "该路径不存在，已找到其他目录下的同名权重，请核对后选择。"
    } else {
        matches.extend(weights.iter());
        "该分支中找不到输入的文件，请选择对应的远端权重。"
    };
    let mut paths: Vec<_> = matches.into_iter().map(|f| f.path.clone()).collect();
    paths.sort();
    Err(BindResult::Choose { message, paths })
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Origin {
    /// Tracks a model group whose current remote layout differs from the local one.
    #[serde(default)]
    pub group_only: bool,
    pub path: String,
    pub source: Source,
    pub repo_id: String,
    pub revision: String,
    pub remote_path: String,
    pub baseline_sha: Option<String>,
    pub baseline_size: Option<u64>,
    pub local_sha: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_digest_check: Option<DigestCheck>,
    pub recorded_at: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DigestCheck {
    pub status: DigestStatus,
    pub remote_sha: Option<String>,
    pub remote_size: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DigestStatus {
    Matched,
    Different,
    Unavailable,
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
            group_only: false,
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
            last_digest_check: None,
            recorded_at: task.completed_at.unwrap_or(task.added_at),
        })
    }
}

type Entries = HashMap<String, Origin>;

#[derive(Serialize)]
pub struct DigestReport {
    pub path: String,
    #[serde(flatten)]
    pub outcome: DigestOutcome,
}

#[derive(Serialize)]
#[serde(untagged)]
pub enum DigestOutcome {
    Checked { status: DigestStatus },
    Failed { error: String },
}

fn ensure_idle(state: &AppState, path: &Path, tasks: &[DownloadTask]) -> Result<(), String> {
    if state.model_updates.reserves(path)
        || tasks.iter().any(|t| {
            (!t.is_terminal() || t.verify_status == VerifyStatus::Pending)
                && util::task_paths_conflict(path, Path::new(&t.save_path))
        })
    {
        return Err(format!("文件正被任务使用：{}", path.display()));
    }
    Ok(())
}

pub fn verify_digests(
    state: &AppState,
    roots: &[PathBuf],
    repo: &crate::models::RepoDetail,
    paths: &[String],
    progress: impl Fn(usize, &str, u64),
) -> Result<Vec<DigestReport>, String> {
    let origins = state.origins.snapshot()?;
    let manifest: HashMap<_, _> = repo.files.iter().map(|f| (f.path.as_str(), f)).collect();
    let mut reports = Vec::with_capacity(paths.len());
    for (index, path) in paths.iter().enumerate() {
        let checked = (|| -> Result<DigestStatus, String> {
            let id = key(path);
            let origin = origins.get(&id).ok_or("来源记录已移除，请重新检查")?;
            if origin.group_only
                || origin.source != repo.source
                || origin.repo_id != repo.id
                || origin.revision != repo.revision
            {
                return Err("来源或分片对应关系已改变，请重新检查".into());
            }
            let remote = manifest
                .get(origin.remote_path.as_str())
                .ok_or("原仓库已移除此路径")?;
            let local = library::resolve_scan_path(Path::new(path), roots)?;
            ensure_idle(state, &local, &state.tasks_snapshot())?;
            let stamp = integrity::FileStamp::at(&local)?;
            progress(index, path, 0);
            let actual = state
                .digests
                .digest_with_progress(&local, |n| progress(index, path, n))?;
            let size = local.metadata().map_err(|e| e.to_string())?.len();
            let expected = remote
                .sha256
                .as_deref()
                .and_then(integrity::normalize_sha256);
            let status = match &expected {
                Some(sha) if sha == &actual && (remote.size == 0 || size == remote.size) => {
                    DigestStatus::Matched
                }
                Some(_) => DigestStatus::Different,
                None => DigestStatus::Unavailable,
            };
            let _guard = state.enqueue_lock.lock().unwrap();
            ensure_idle(state, &local, &state.tasks_snapshot())?;
            if integrity::FileStamp::at(&local)? != stamp {
                return Err("核对期间文件已变化，请重新检查".into());
            }
            state.origins.access(|entries| {
                let entry = entries
                    .get_mut(&id)
                    .filter(|o| **o == *origin)
                    .ok_or("核对期间来源记录已改变，请重新检查")?;
                if status == DigestStatus::Matched {
                    entry.baseline_sha = expected.clone();
                    entry.baseline_size = Some(size);
                }
                entry.local_sha = Some(actual);
                entry.last_digest_check = Some(DigestCheck {
                    status,
                    remote_sha: expected,
                    remote_size: remote.size,
                });
                entry.recorded_at = util::now_millis().max(entry.recorded_at.saturating_add(1));
                Ok(((), true))
            })?;
            progress(index, path, size);
            Ok(status)
        })();
        let outcome = match checked {
            Ok(status) => DigestOutcome::Checked { status },
            Err(error) => DigestOutcome::Failed { error },
        };
        reports.push(DigestReport {
            path: path.clone(),
            outcome,
        });
    }
    Ok(reports)
}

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

/// Pair only shards of one local model with shards of one remote model. The
/// selected remote anchor determines the directory, filename stem and count.
fn shard_pairs(
    locals: &[PathBuf],
    anchor: &RepoFile,
    manifest: &[RepoFile],
) -> Result<Vec<RepoFile>, String> {
    if locals.len() == 1 {
        return Ok(vec![anchor.clone()]);
    }
    let shard = crate::model_updates::shard;
    let first = locals.first().ok_or("请选择分片")?;
    let (local_group, first_index, count) =
        shard(&first.to_string_lossy()).ok_or("本地文件不是模型分片")?;
    let (remote_group, anchor_index, remote_count) =
        shard(&anchor.path).ok_or("请选择对应的远端分片")?;
    if (first_index, count) != (anchor_index, remote_count) {
        return Err("远端分片序号或总片数与本地不符，请核对所选文件".into());
    }
    let mut remote = HashMap::new();
    for f in manifest.iter().filter(|f| is_weight(f.kind)) {
        if let Some((group, index, total)) = shard(&f.path) {
            if group == remote_group && total == count && remote.insert(index, f).is_some() {
                return Err("远端分片编号重复，无法关联".into());
            }
        }
    }
    let mut seen = std::collections::HashSet::new();
    locals
        .iter()
        .map(|p| {
            let (group, index, total) =
                shard(&p.to_string_lossy()).ok_or("请选择同一组权重分片")?;
            if group != local_group || total != count || !seen.insert(index) {
                return Err("请选择同一目录中、同一模型且编号不同的分片".into());
            }
            remote
                .get(&index)
                .map(|f| (**f).clone())
                .ok_or_else(|| format!("远端缺少对应的第 {index}/{count} 片，整批未关联"))
        })
        .collect()
}

/// Layout changes have no per-file equivalence. Store each actual local member
/// under the confirmed group, with no remote hash/size baseline. The update
/// planner can then stage the complete new group and retire the old members.
fn bind_changed_layout(
    state: &AppState,
    locals: &[PathBuf],
    source: Source,
    repo_id: &str,
    revision: &str,
    manifest: &[RepoFile],
    requested: &str,
    exact: bool,
    approved: Option<&[String]>,
) -> Result<Option<BindResult>, String> {
    use crate::model_updates::shard;
    let Some((wanted, _, _)) = shard(requested) else {
        return Ok(None);
    };
    let Some((local_key, _, local_count)) = shard(&locals[0].to_string_lossy()) else {
        return Ok(None);
    };
    let mut groups = std::collections::BTreeMap::<String, Vec<(usize, usize, &RepoFile)>>::new();
    for f in manifest.iter().filter(|f| is_weight(f.kind)) {
        if let Some((group, index, total)) = shard(&f.path) {
            if group == wanted
                || (!exact
                    && !requested.contains('/')
                    && group.rsplit('/').next() == Some(wanted.as_str()))
            {
                groups.entry(group).or_default().push((index, total, f));
            }
        }
    }
    if groups.is_empty()
        || groups
            .values()
            .all(|members| members.iter().all(|(_, n, _)| *n == local_count))
    {
        return Ok(None);
    }
    if groups.len() > 1 {
        return Ok(Some(BindResult::Choose {
            message: "多个目录中有相同模型，请选择远端分片组。",
            paths: groups
                .values()
                .filter_map(|g| g.iter().min_by_key(|f| f.0).map(|f| f.2.path.clone()))
                .collect(),
        }));
    }
    let (group, mut members) = groups.into_iter().next().unwrap();
    members.sort_by_key(|f| f.0);
    let remote_count = members[0].1;
    if remote_count != members.len()
        || members
            .iter()
            .enumerate()
            .any(|(i, (index, n, _))| *index != i + 1 || *n != remote_count)
    {
        return Err("远端分片清单不完整或存在多套片数，请重新核对目录".into());
    }
    let mut indices = std::collections::HashSet::new();
    for p in locals {
        let (g, i, n) = shard(&p.to_string_lossy()).ok_or("本地分片组不完整")?;
        if g != local_key || n != local_count || !indices.insert(i) {
            return Err("本地分片不属于同一套完整模型".into());
        }
    }
    if indices.len() != local_count {
        return Err(format!(
            "远端已重新分片；需要一起关联本地全部 {local_count} 片"
        ));
    }
    let resolved: Vec<_> = members.iter().map(|f| f.2.path.clone()).collect();
    if approved != Some(&resolved[..]) {
        return Ok(Some(BindResult::Preview {
            paths: resolved,
            regrouped: true,
        }));
    }
    let (stem, ext) = group.rsplit_once('.').ok_or("远端分片扩展名无效")?;
    let mut pairs = Vec::with_capacity(locals.len());
    for p in locals {
        let name = p.file_name().and_then(|n| n.to_str()).ok_or("无效文件名")?;
        let suffix = name
            .rsplit_once('.')
            .unwrap()
            .0
            .rsplit_once("-of-")
            .unwrap();
        let index = suffix.0.rsplit_once('-').unwrap().1;
        let logical_path = format!("{stem}-{index}-of-{}.{ext}", suffix.1);
        pairs.push((
            p.clone(),
            RepoFile {
                path: logical_path,
                name: name.to_owned(),
                size: 0,
                kind: members[0].2.kind,
                sha256: None,
            },
        ));
    }
    save_associations(state, source, repo_id, revision, &pairs, true)?;
    Ok(Some(BindResult::Bound))
}

pub fn bind_files(
    state: &AppState,
    roots: &[PathBuf],
    paths: &[String],
    source: Source,
    repo_id: &str,
    revision: &str,
    manifest: Vec<RepoFile>,
    requested: &str,
    exact: Option<bool>,
    approved: Option<&[String]>,
) -> Result<BindResult, String> {
    let locals = paths
        .iter()
        .map(|p| library::resolve_scan_path(Path::new(p), roots))
        .collect::<Result<Vec<_>, _>>()?;
    let first = locals.first().ok_or("请选择本地文件")?;
    let anchor_shard = crate::model_updates::shard(&first.to_string_lossy());
    if locals.len() > 1 {
        if let Some(result) = bind_changed_layout(
            state,
            &locals,
            source,
            repo_id,
            revision,
            &manifest,
            requested,
            exact.unwrap_or(true),
            approved,
        )? {
            return Ok(result);
        }
    }
    let candidates=manifest.iter().filter(|f| locals.len()==1 || matches!((&anchor_shard,crate::model_updates::shard(&f.path)),(Some((_,i,total)),Some((_,j,count))) if *i==j && *total==count)).cloned().collect();
    let anchor = match resolve_binding(candidates, requested, exact.unwrap_or(true)) {
        Ok(file) => file,
        Err(BindResult::Choose { message, .. }) if exact.is_none() => return Err(message.into()),
        Err(choice) => return Ok(choice),
    };
    let remote = shard_pairs(&locals, &anchor, &manifest)?;
    let resolved: Vec<_> = remote.iter().map(|f| f.path.clone()).collect();
    if locals.len() > 1 && approved != Some(&resolved[..]) {
        return Ok(BindResult::Preview {
            paths: resolved,
            regrouped: false,
        });
    }
    let pairs = locals.into_iter().zip(remote).collect::<Vec<_>>();
    save_associations(state, source, repo_id, revision, &pairs, false)?;
    Ok(BindResult::Bound)
}

#[cfg(test)]
pub fn associate(
    state: &AppState,
    roots: &[PathBuf],
    path: &Path,
    source: Source,
    repo_id: String,
    revision: String,
    remote: &RepoFile,
) -> Result<(), String> {
    let local = library::resolve_scan_path(path, roots)?;
    save_associations(
        state,
        source,
        &repo_id,
        &revision,
        &[(local, remote.clone())],
        false,
    )
}

fn save_associations(
    state: &AppState,
    source: Source,
    repo_id: &str,
    revision: &str,
    pairs: &[(PathBuf, RepoFile)],
    group_only: bool,
) -> Result<(), String> {
    save_checked(
        state,
        source,
        repo_id,
        revision,
        pairs,
        group_only,
        None,
        &|_, _| {},
    )
}

// Bulk review is limited to unknown files. Permission to track divergent content
// must be explicit, including when a same-size file first fails hash verification.
fn save_checked(
    state: &AppState,
    source: Source,
    repo_id: &str,
    revision: &str,
    pairs: &[(PathBuf, RepoFile)],
    group_only: bool,
    review: Option<&[BulkFile]>,
    progress: &dyn Fn(&Path, u64),
) -> Result<(), String> {
    let mut origins = Vec::with_capacity(pairs.len());
    let mut stamps = Vec::with_capacity(pairs.len());
    for (index, (path, remote)) in pairs.iter().enumerate() {
        if !path.is_file()
            || !is_weight(util::classify_file(&path.to_string_lossy()))
            || !is_weight(remote.kind)
        {
            return Err(format!("请选择模型权重文件：{}", path.display()));
        }
        stamps.push(integrity::FileStamp::at(path)?);
        progress(path, 0);
        let local_sha = state
            .digests
            .digest_with_progress(path, |n| progress(path, n))?;
        let size = path.metadata().map_err(|e| e.to_string())?.len();
        let sha = remote
            .sha256
            .as_deref()
            .and_then(integrity::normalize_sha256);
        let matches = sha.as_ref() == Some(&local_sha) && (remote.size == 0 || remote.size == size);
        progress(path, size);
        if let Some(selections) = review {
            let selected = &selections[index];
            if selected.local_size != size
                || selected.local_sha.as_ref().is_some_and(|h| h != &local_sha)
            {
                return Err(format!("{} 在预览后发生变化，请重新核对", path.display()));
            }
            if !selected.allow_difference && (!matches || remote.size != size) {
                return Err(format!(
                    "{}：内容与远端不同或缺少可靠摘要。请重新预览并手动选择。",
                    path.display()
                ));
            }
        }
        origins.push(Origin {
            group_only,
            path: path.to_string_lossy().into_owned(),
            source,
            repo_id: repo_id.to_owned(),
            revision: revision.to_owned(),
            remote_path: remote.path.clone(),
            baseline_sha: sha.filter(|_| matches),
            baseline_size: matches.then_some(size),
            local_sha: Some(local_sha),
            last_digest_check: None,
            recorded_at: util::now_millis(),
        });
    }
    let _guard = state.enqueue_lock.lock().unwrap();
    let tasks = state.tasks_snapshot();
    for ((path, _), stamp) in pairs.iter().zip(stamps) {
        if integrity::FileStamp::at(path)? != stamp {
            return Err(format!("核对期间文件已变化：{}，请重试", path.display()));
        }
        ensure_idle(state, path, &tasks)?;
    }
    if review.is_some() {
        state.origins.record_tasks(&tasks)?;
        state.origins.access(|entries| {
            if origins.iter().any(|o| entries.contains_key(&key(&o.path))) {
                return Err("文件已有关联，请重新预览".into());
            }
            for o in origins {
                entries.insert(key(&o.path), o);
            }
            Ok(((), true))
        })
    } else {
        state.origins.replace(&[], origins)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BulkFile {
    pub allow_difference: bool,
    pub local_sha: Option<String>,
    pub path: String,
    pub remote_path: String,
    pub remote_size: u64,
    pub remote_sha: Option<String>,
    pub local_size: u64,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BulkGroup {
    pub files: Vec<BulkFile>,
}
#[derive(Serialize)]
pub struct BulkResult {
    pub paths: Vec<String>,
    pub error: Option<String>,
}

pub fn bind_reviewed(
    state: &AppState,
    roots: &[PathBuf],
    repo: crate::models::RepoDetail,
    groups: Vec<BulkGroup>,
    progress: impl Fn(&Path, u64),
) -> Vec<BulkResult> {
    let manifest: HashMap<_, _> = repo.files.iter().map(|f| (f.path.as_str(), f)).collect();
    groups
        .into_iter()
        .map(|g| {
            let paths = g.files.iter().map(|f| f.path.clone()).collect();
            let checked = (|| {
                if g.files.is_empty() {
                    return Err("请选择权重".into());
                }
                let mut pairs = Vec::new();
                for f in &g.files {
                    let path = library::resolve_scan_path(Path::new(&f.path), roots)?;
                    if path.metadata().map_err(|e| e.to_string())?.len() != f.local_size {
                        return Err("本地文件大小已改变，请重新预览".into());
                    }
                    let remote = *manifest
                        .get(f.remote_path.as_str())
                        .ok_or("远端文件已移走，请重新预览")?;
                    if remote.size != f.remote_size || remote.sha256 != f.remote_sha {
                        return Err("远端清单已改变，请重新预览".into());
                    }
                    pairs.push((path, remote.clone()));
                }
                if pairs.len() > 1 {
                    let locals: Vec<_> = pairs.iter().map(|(p, _)| p.clone()).collect();
                    let resolved = shard_pairs(&locals, &pairs[0].1, &repo.files)?;
                    if !resolved
                        .iter()
                        .zip(&pairs)
                        .all(|(r, (_, f))| r.path == f.path)
                    {
                        return Err("分片对应关系不一致".into());
                    }
                }
                save_checked(
                    state,
                    repo.source,
                    &repo.id,
                    &repo.revision,
                    &pairs,
                    false,
                    Some(&g.files),
                    &progress,
                )
            })();
            BulkResult {
                paths,
                error: checked.err(),
            }
        })
        .collect()
}

#[cfg(test)]
mod binding_tests {
    use super::*;
    fn files(paths: &[&str]) -> Vec<RepoFile> {
        paths
            .iter()
            .map(|p| RepoFile {
                path: p.to_string(),
                name: p.rsplit('/').next().unwrap().into(),
                size: 1,
                kind: util::classify_file(p),
                sha256: None,
            })
            .collect()
    }
    fn candidates(result: Result<RepoFile, BindResult>) -> Vec<String> {
        match result {
            Err(BindResult::Choose { paths, .. }) => paths,
            _ => panic!("expected a selection prompt"),
        }
    }
    #[test]
    fn unique_mtp_basename_resolves_to_full_remote_path() {
        let path = "MTP/mtp-Qwen3.8-Flash-Next-shared-Q4_K_M.gguf";
        let f = resolve_binding(
            files(&[path, "MTP/README.md"]),
            path.split('/').last().unwrap(),
            false,
        )
        .unwrap();
        assert_eq!(f.path, path);
    }
    #[test]
    fn ambiguous_root_and_nested_weights_require_explicit_choice() {
        let paths = ["a.gguf", "MTP/a.gguf", "unrelated.gguf"];
        assert_eq!(
            candidates(resolve_binding(files(&paths), "a.gguf", false)),
            ["MTP/a.gguf", "a.gguf"]
        );
        assert_eq!(
            resolve_binding(files(&paths), "a.gguf", true).unwrap().path,
            "a.gguf"
        );
        assert_eq!(
            resolve_binding(files(&paths), "MTP/a.gguf", false)
                .unwrap()
                .path,
            "MTP/a.gguf"
        );
    }
    #[test]
    fn stale_explicit_paths_return_candidates_without_binding_something_else() {
        let paths = ["new/a.gguf", "other.gguf", "README.md"];
        for wrong in ["old/a.gguf", "a.gguf"] {
            assert_eq!(
                candidates(resolve_binding(files(&paths), wrong, true)),
                ["new/a.gguf"]
            );
        }
        assert_eq!(
            candidates(resolve_binding(files(&paths), "renamed.gguf", false)),
            ["new/a.gguf", "other.gguf"]
        );
    }
}
