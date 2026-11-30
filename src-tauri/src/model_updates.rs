//! Explicit model replacements. Transfers use private staging files; a durable journal
//! keeps ownership and rollback files until the whole batch and its records commit.
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};

use crate::{
    download, integrity,
    models::*,
    sources,
    state::{AppState, TaskControl},
    util,
};
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Phase {
    Planned,
    Queued,
    Downloading,
    Verifying,
    Applying,
    Cleaning,
    Paused,
    Blocked,
    Failed,
    Completed,
    Cancelled,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateFile {
    #[serde(default)]
    pub downloaded: u64,
    #[serde(default)]
    pub transfer_total: u64,
    pub reuse: bool,
    pub path: String,
    pub target: PathBuf,
    pub size: u64,
    pub sha256: Option<String>,
    pub old_sha256: Option<String>,
    pub old_source: Option<Source>,
    pub remove: bool,
    pub staged_sha256: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelUpdate {
    #[serde(default)]
    pub speed: u64,
    #[serde(default)]
    pub commit_started: bool,
    #[serde(default)]
    pub committed: bool,
    pub id: String,
    pub source: Source,
    pub repo_id: String,
    pub revision: String,
    pub download_revision: String,
    pub endpoint: String,
    pub save_dir: PathBuf,
    pub files: Vec<UpdateFile>,
    pub phase: Phase,
    pub downloaded: u64,
    pub total: u64,
    pub current_file: String,
    pub error: Option<String>,
    pub created_at: u64,
}

impl ModelUpdate {
    fn terminal(&self) -> bool {
        matches!(self.phase, Phase::Completed | Phase::Cancelled)
    }
    fn staging(&self) -> PathBuf {
        self.save_dir.join(".mdm-updates").join(&self.id)
    }
    fn ready(&self, index: usize) -> PathBuf {
        self.staging().join(format!("{index}.ready"))
    }
    fn backup(&self, index: usize) -> PathBuf {
        self.staging().join(format!("{index}.rollback"))
    }
}

pub struct UpdateStore {
    path: PathBuf,
    jobs: Mutex<Vec<ModelUpdate>>,
    running: AtomicBool,
    control: Mutex<Option<(String, Arc<TaskControl>)>>,
    worker: tokio::sync::Mutex<()>,
}

struct RunningGuard<'a>(&'a AtomicBool);
impl Drop for RunningGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

impl UpdateStore {
    pub fn is_running(&self) -> bool {
        self.running.load(Ordering::SeqCst)
    }
    pub fn open(data: &Path, auto_resume: bool) -> Self {
        let path = data.join("model-updates.json");
        let mut jobs: Vec<ModelUpdate> = util::read_json_opt(&path).unwrap_or_default();
        for job in &mut jobs {
            job.speed = 0;
            for index in 0..job.files.len() {
                let ready = job.ready(index);
                let part = util::with_suffix(&ready, ".part");
                let meta = util::with_suffix(&ready, ".part.json");
                let file = &mut job.files[index];
                file.downloaded = if file.reuse || job.phase == Phase::Completed {
                    file.transfer_total.max(file.size)
                } else {
                    ready
                        .metadata()
                        .map(|m| m.len())
                        .unwrap_or_else(|_| download::read_part_progress(&part, &meta).downloaded)
                };
            }
            job.downloaded = job
                .files
                .iter()
                .filter(|f| !f.reuse && !f.remove)
                .map(|f| f.downloaded)
                .sum();
            job.phase = match job.phase {
                Phase::Planned => Phase::Cancelled,
                Phase::Downloading | Phase::Verifying if auto_resume => Phase::Queued,
                Phase::Downloading | Phase::Verifying => Phase::Paused,
                Phase::Applying | Phase::Cleaning => Phase::Blocked,
                other => other,
            };
        }
        Self {
            path,
            jobs: Mutex::new(jobs),
            running: AtomicBool::new(false),
            control: Mutex::new(None),
            worker: tokio::sync::Mutex::new(()),
        }
    }
    pub fn list(&self) -> Vec<ModelUpdate> {
        self.jobs.lock().unwrap().clone()
    }
    fn get(&self, id: &str) -> Result<ModelUpdate, String> {
        self.list()
            .into_iter()
            .find(|j| j.id == id)
            .ok_or_else(|| "更新任务不存在".into())
    }
    fn change(
        &self,
        id: &str,
        change: impl FnOnce(&mut ModelUpdate),
    ) -> Result<ModelUpdate, String> {
        let mut jobs = self.jobs.lock().unwrap();
        let job = jobs
            .iter_mut()
            .find(|j| j.id == id)
            .ok_or("更新任务不存在")?;
        change(job);
        if job.phase != Phase::Downloading {
            job.speed = 0;
        }
        let result = job.clone();
        util::atomic_write_json(&self.path, &*jobs)?;
        Ok(result)
    }
    pub fn reserves(&self, path: &Path) -> bool {
        self.jobs.lock().unwrap().iter().any(|j| {
            !j.terminal()
                && j.files
                    .iter()
                    .any(|f| util::task_paths_conflict(&f.target, path))
        })
    }
    fn progress(&self, id: &str, index: usize, downloaded: u64, total: u64, speed: u64) {
        if let Some(job) = self.jobs.lock().unwrap().iter_mut().find(|j| j.id == id) {
            if job.phase != Phase::Downloading {
                return;
            }
            if let Some(file) = job.files.get_mut(index) {
                file.downloaded = downloaded;
                file.transfer_total = total;
            }
            job.speed = speed;
            job.downloaded = job
                .files
                .iter()
                .filter(|f| !f.reuse && !f.remove)
                .map(|f| f.downloaded)
                .sum();
            job.total = job
                .files
                .iter()
                .filter(|f| !f.reuse && !f.remove)
                .map(|f| f.transfer_total.max(f.size))
                .sum();
        }
    }
}

/// The part number and count are deliberately excluded so a new shard layout
/// replaces the previously tracked group as well as same-name files.
pub(crate) fn shard(path: &str) -> Option<(String, usize, usize)> {
    let (stem, ext) = path.rsplit_once('.')?;
    let (prefix, count) = stem.rsplit_once("-of-")?;
    let (name, index) = prefix.rsplit_once('-')?;
    let index: usize = index.parse().ok()?;
    let count: usize = count.parse().ok()?;
    (count > 1 && index > 0 && index <= count).then(|| (format!("{name}.{ext}"), index, count))
}

fn safe_path(root: &Path, target: &Path) -> Result<(), String> {
    let relative = target
        .strip_prefix(root)
        .map_err(|_| "更新路径超出保存目录")?;
    let mut current = root.to_path_buf();
    for component in relative.components() {
        if !matches!(component, std::path::Component::Normal(_)) {
            return Err("更新路径无效".into());
        }
        current.push(component);
        if let Ok(meta) = std::fs::symlink_metadata(&current) {
            #[cfg(windows)]
            {
                use std::os::windows::fs::MetadataExt;
                if meta.file_attributes() & 0x400 != 0 {
                    return Err("更新路径包含目录联接或链接".into());
                }
            }
            if meta.file_type().is_symlink() {
                return Err("更新路径包含链接".into());
            }
        }
    }
    Ok(())
}

fn digest_if_exists(path: &Path) -> Result<Option<String>, String> {
    match std::fs::symlink_metadata(path) {
        Ok(meta) if meta.is_file() => integrity::sha256_file(path).map(Some),
        Ok(_) => Err(format!("目标不是普通文件：{}", path.display())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

pub fn prepare(
    state: &AppState,
    repo: RepoDetail,
    requested_revision: String,
    endpoint: String,
    save_dir: &str,
    selected: &[String],
) -> Result<ModelUpdate, String> {
    prepare_for_targets(
        state,
        repo,
        requested_revision,
        endpoint,
        save_dir,
        selected,
        &[],
    )
}

pub fn prepare_for_targets(
    state: &AppState,
    repo: RepoDetail,
    requested_revision: String,
    endpoint: String,
    save_dir: &str,
    selected: &[String],
    mapped: &[crate::library_origins::Origin],
) -> Result<ModelUpdate, String> {
    if selected.is_empty() {
        return Err("请选择需要更新的文件".into());
    }
    let root = dunce::canonicalize(save_dir).map_err(|e| format!("保存目录无效：{e}"))?;
    let mut paths: HashSet<String> = selected.iter().cloned().collect();
    if mapped
        .iter()
        .map(|o| &o.remote_path)
        .collect::<HashSet<_>>()
        .len()
        != mapped.len()
    {
        return Err("同一批次包含同一远端文件的多个本地副本，请分别更新".into());
    }
    let groups: HashSet<String> = selected
        .iter()
        .filter_map(|p| shard(p).map(|s| s.0))
        .collect();
    for group in &groups {
        let parts: Vec<_> = repo
            .files
            .iter()
            .filter_map(|f| shard(&f.path).filter(|s| &s.0 == group))
            .collect();
        let count = parts.first().ok_or("远端分片组已消失，请刷新")?.2;
        let indices: HashSet<_> = parts.iter().map(|s| s.1).collect();
        if parts.len() != count || indices.len() != count || parts.iter().any(|s| s.2 != count) {
            return Err("远端分片组不完整，暂时无法更新".into());
        }
        paths.extend(
            repo.files
                .iter()
                .filter(|f| shard(&f.path).is_some_and(|s| &s.0 == group))
                .map(|f| f.path.clone()),
        );
    }
    let tasks = state.tasks_snapshot();
    let mut files = Vec::new();
    for path in paths {
        let file = repo
            .files
            .iter()
            .find(|f| f.path == path)
            .ok_or("所选文件已在远端删除，请刷新")?;
        let target = util::build_task_paths_revision(
            save_dir,
            &repo.id,
            &path,
            &requested_revision,
            repo.source.default_revision(),
        )?
        .final_path;
        let mut target = root.join(
            target
                .strip_prefix(Path::new(save_dir))
                .map_err(|_| "保存目录不匹配")?,
        );
        if !mapped.is_empty() {
            target = if let Some(origin) = mapped.iter().find(|o| o.remote_path == path) {
                PathBuf::from(&origin.path)
            } else {
                let group = shard(&path).ok_or("未确认该文件的本地路径")?.0;
                let sibling = mapped
                    .iter()
                    .find(|o| shard(&o.remote_path).is_some_and(|s| s.0 == group))
                    .ok_or("缺少同组文件位置")?;
                let new_path = Path::new(&sibling.path)
                    .with_file_name(Path::new(&path).file_name().ok_or("分片文件名无效")?);
                if new_path.exists() {
                    return Err(format!(
                        "新分片的目标路径已有未关联文件：{}",
                        new_path.display()
                    ));
                }
                new_path
            };
        }
        safe_path(&root, &target)?;
        let owners: Vec<_> = tasks
            .iter()
            .filter(|t| util::task_paths_conflict(Path::new(&t.save_path), &target))
            .collect();
        if owners
            .iter()
            .any(|t| !crate::local_files::reusable_owner(t))
        {
            return Err(format!("{path} 正在下载或等待校验，请先处理原任务"));
        }
        let old_sha256 = digest_if_exists(&target)?;
        let sha256 = file.sha256.as_deref().and_then(integrity::normalize_sha256);
        if sha256.is_some()
            && old_sha256 == sha256
            && !groups
                .iter()
                .any(|g| shard(&path).is_some_and(|s| &s.0 == g))
        {
            continue;
        }
        files.push(UpdateFile {
            downloaded: 0,
            transfer_total: 0,
            reuse: sha256.is_some() && sha256 == old_sha256,
            path,
            target,
            size: file.size,
            sha256,
            old_sha256,
            old_source: owners.first().map(|t| t.source).or_else(|| {
                mapped
                    .iter()
                    .find(|o| o.remote_path == file.path)
                    .map(|o| o.source)
            }),
            remove: false,
            staged_sha256: None,
        });
    }
    for origin in mapped {
        if shard(&origin.remote_path).is_some_and(|s| groups.contains(&s.0))
            && !repo.files.iter().any(|f| f.path == origin.remote_path)
        {
            let target = PathBuf::from(&origin.path);
            safe_path(&root, &target)?;
            files.push(UpdateFile {
                path: origin.remote_path.clone(),
                old_sha256: digest_if_exists(&target)?,
                target,
                old_source: Some(origin.source),
                remove: true,
                reuse: false,
                size: 0,
                sha256: None,
                staged_sha256: None,
                downloaded: 0,
                transfer_total: 0,
            });
        }
    }
    // Obsolete shards are retired only when a recorded file belongs to this exact local group.
    for task in &tasks {
        if !mapped.is_empty() {
            break;
        }
        if task.repo_id != repo.id
            || !groups
                .iter()
                .any(|g| shard(&task.remote_path).is_some_and(|s| &s.0 == g))
            || repo.files.iter().any(|f| f.path == task.remote_path)
        {
            continue;
        }
        let expected = util::build_task_paths_revision(
            save_dir,
            &repo.id,
            &task.remote_path,
            &requested_revision,
            repo.source.default_revision(),
        )?
        .final_path;
        if util::task_path_key(&expected) != util::task_path_key(Path::new(&task.save_path)) {
            continue;
        }
        if !crate::local_files::reusable_owner(task) {
            return Err("旧分片仍有未结束任务".into());
        }
        let target = root.join(
            expected
                .strip_prefix(Path::new(save_dir))
                .map_err(|_| "分片路径无效")?,
        );
        safe_path(&root, &target)?;
        if files.iter().any(|f| f.target == target) {
            continue;
        }
        files.push(UpdateFile {
            downloaded: 0,
            transfer_total: 0,
            reuse: false,
            path: task.remote_path.clone(),
            old_sha256: digest_if_exists(&target)?,
            target,
            size: 0,
            sha256: None,
            old_source: Some(task.source),
            remove: true,
            staged_sha256: None,
        });
    }
    if files.is_empty() || files.iter().all(|f| f.reuse) {
        return Err("所选文件的内容已经一致".into());
    }
    files.sort_by(|a, b| a.path.cmp(&b.path));
    let destinations: HashSet<_> = files
        .iter()
        .map(|f| util::task_path_key(&f.target))
        .collect();
    if destinations.len() != files.len() {
        return Err("多个远端文件映射到同一本地路径，请检查来源关联".into());
    }
    let job = ModelUpdate {
        speed: 0,
        commit_started: false,
        committed: false,
        id: uuid::Uuid::new_v4().to_string(),
        source: repo.source,
        repo_id: repo.id,
        revision: requested_revision,
        download_revision: repo.revision,
        endpoint,
        save_dir: root,
        total: files.iter().filter(|f| !f.reuse).map(|f| f.size).sum(),
        files,
        phase: Phase::Planned,
        downloaded: 0,
        current_file: String::new(),
        error: None,
        created_at: util::now_millis(),
    };
    let _enqueue = state.enqueue_lock.lock().unwrap();
    let mut jobs = state.model_updates.jobs.lock().unwrap();
    if jobs.iter().filter(|j| !j.terminal()).any(|j| {
        j.files.iter().any(|old| {
            job.files
                .iter()
                .any(|new| util::task_paths_conflict(&new.target, &old.target))
        })
    }) {
        return Err("选中的文件已有模型更新任务，请在队列中查看".into());
    }
    // Recheck task ownership after hashing, under the enqueue lock.
    if state.tasks_snapshot().iter().any(|t| {
        !crate::local_files::reusable_owner(t)
            && job
                .files
                .iter()
                .any(|f| util::task_paths_conflict(Path::new(&t.save_path), &f.target))
    }) {
        return Err("文件已被另一项任务占用，请刷新".into());
    }
    jobs.retain(|j| !j.terminal());
    jobs.push(job.clone());
    util::atomic_write_json(&state.model_updates.path, &*jobs)?;
    Ok(job)
}

fn paths_valid(job: &ModelUpdate) -> Result<(), String> {
    if uuid::Uuid::parse_str(&job.id).is_err()
        || dunce::canonicalize(&job.save_dir).map_err(|e| e.to_string())? != job.save_dir
    {
        return Err("更新目录已变化".into());
    }
    safe_path(&job.save_dir, &job.staging())?;
    for file in &job.files {
        safe_path(&job.save_dir, &file.target)?;
    }
    Ok(())
}

fn cleanup(job: &ModelUpdate) -> Result<(), String> {
    paths_valid(job)?;
    // Explicit file allowlist, never recursive deletion. Unknown files are retained.
    for i in 0..job.files.len() {
        let ready = job.ready(i);
        for path in [
            ready.clone(),
            util::with_suffix(&ready, ".part"),
            util::with_suffix(&ready, ".part.json"),
            job.backup(i),
        ] {
            safe_path(&job.save_dir, &path)?;
            util::remove_file_if_exists(&path)?;
        }
    }
    match std::fs::remove_dir(job.staging()) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("临时目录清理失败：{e}")),
    }
}

pub fn action(state: &AppState, id: &str, action: &str) -> Result<(), String> {
    let active = state.model_updates.control.lock().unwrap();
    let job = state.model_updates.get(id)?;
    if action == "dismiss" {
        if !job.terminal() {
            return Err("更新尚未结束，无法清理记录".into());
        }
        let mut jobs = state.model_updates.jobs.lock().unwrap();
        jobs.retain(|j| j.id != id);
        return util::atomic_write_json(&state.model_updates.path, &*jobs);
    }
    if job.terminal() {
        return Ok(());
    }
    let current = active.as_ref().filter(|(active_id, _)| active_id == id);
    if action == "pause" {
        if let Some((_, control)) = current {
            control.set_paused(true);
        } else if job.phase == Phase::Queued {
            state
                .model_updates
                .change(id, |j| j.phase = Phase::Paused)?;
        }
        return Ok(());
    }
    if current.is_some() {
        return Err("请等待当前步骤结束，下载时可先暂停".into());
    }
    paths_valid(&job)?;
    match action {
        "start" | "resume" => {
            state.model_updates.change(id, |j| {
                j.phase = Phase::Queued;
                j.error = None;
            })?;
        }
        "cancel" => {
            if job.committed {
                cleanup(&job)?;
                state
                    .model_updates
                    .change(id, |j| j.phase = Phase::Completed)?;
                return Ok(());
            }
            if job.commit_started {
                rollback(state, &job)?;
            }
            cleanup(&job)?;
            state
                .model_updates
                .change(id, |j| j.phase = Phase::Cancelled)?;
        }
        _ => return Err("未知的更新操作".into()),
    }
    Ok(())
}

fn rollback(state: &AppState, job: &ModelUpdate) -> Result<(), String> {
    for (i, file) in job.files.iter().enumerate().rev() {
        if file.reuse {
            continue;
        }
        let backup = job.backup(i);
        if backup.exists() {
            if digest_if_exists(&backup)? != file.old_sha256 {
                return Err("回滚文件已变化，请保留现场".into());
            }
            if file.target.exists() {
                if digest_if_exists(&file.target)? != file.staged_sha256 {
                    return Err("目标文件已被外部修改，请保留现场".into());
                }
                std::fs::rename(&file.target, job.ready(i)).map_err(|e| e.to_string())?;
            }
            std::fs::rename(backup, &file.target)
                .map_err(|e| format!("等待释放文件以恢复旧版本：{e}"))?;
        } else if file.old_sha256.is_none()
            && !file.remove
            && file.target.exists()
            && !job.ready(i).exists()
        {
            if digest_if_exists(&file.target)? != file.staged_sha256 {
                return Err("新增目标文件已变化".into());
            }
            std::fs::rename(&file.target, job.ready(i)).map_err(|e| e.to_string())?;
        }
    }
    let archive = state
        .data_dir
        .join(format!("model-update-{}-history.json", job.id));
    let old: Vec<DownloadTask> =
        util::read_json_opt(&archive).ok_or("更新历史缺失，无法恢复记录")?;
    replace_records(state, job, old)?;
    let origin_archive = state
        .data_dir
        .join(format!("model-update-{}-origins.json", job.id));
    if origin_archive.exists() {
        let origins = util::read_json_opt(&origin_archive).ok_or("模型来源归档不可读")?;
        state.origins.replace(
            &job.files
                .iter()
                .map(|f| f.target.to_string_lossy().into_owned())
                .collect::<Vec<_>>(),
            origins,
        )?;
    }
    state
        .model_updates
        .change(&job.id, |j| j.commit_started = false)?;
    Ok(())
}

fn replace_records(
    state: &AppState,
    job: &ModelUpdate,
    records: Vec<DownloadTask>,
) -> Result<(), String> {
    let ids: Vec<_> = state
        .tasks_snapshot()
        .iter()
        .filter(|t| {
            job.files.iter().any(|f| {
                util::task_path_key(&f.target) == util::task_path_key(Path::new(&t.save_path))
            })
        })
        .map(|t| t.task_id.clone())
        .collect();
    state.remove_tasks(&ids)?;
    state.origins.record_tasks(&records)?;
    state.insert_tasks(records);
    state.persist_tasks()
}

fn publish(state: &AppState, job: &ModelUpdate) -> Result<(), String> {
    paths_valid(job)?;
    let _enqueue = state.enqueue_lock.lock().unwrap();
    for (i, file) in job.files.iter().enumerate() {
        if digest_if_exists(&file.target)? != file.old_sha256 {
            return Err(format!(
                "{} 在确认后发生变化，请取消更新并重新检查",
                file.path
            ));
        }
        if !file.remove && !file.reuse && digest_if_exists(&job.ready(i))? != file.staged_sha256 {
            return Err("新版暂存文件已变化".into());
        }
    }
    let old: Vec<_> = state
        .tasks_snapshot()
        .into_iter()
        .filter(|t| {
            job.files.iter().any(|f| {
                util::task_path_key(&f.target) == util::task_path_key(Path::new(&t.save_path))
            })
        })
        .collect();
    let origins = state.origins.snapshot()?;
    let targets: HashSet<_> = job
        .files
        .iter()
        .map(|f| util::task_path_key(&f.target))
        .collect();
    let previous: Vec<_> = origins
        .into_values()
        .filter(|o| targets.contains(&util::task_path_key(Path::new(&o.path))))
        .collect();
    util::atomic_write_json(
        &state
            .data_dir
            .join(format!("model-update-{}-origins.json", job.id)),
        &previous,
    )?;
    util::atomic_write_json(
        &state
            .data_dir
            .join(format!("model-update-{}-history.json", job.id)),
        &old,
    )?;
    state.model_updates.change(&job.id, |j| {
        j.phase = Phase::Applying;
        j.commit_started = true;
    })?;
    let result = (|| {
        for (i, file) in job.files.iter().enumerate() {
            if file.reuse {
                continue;
            }
            if digest_if_exists(&file.target)? != file.old_sha256 {
                return Err(format!("{} 在替换前发生变化", file.path));
            }
            if file.old_sha256.is_some() {
                std::fs::rename(&file.target, job.backup(i)).map_err(|e| {
                    format!("{} 被占用或无法替换，请卸载模型后重试：{e}", file.path)
                })?;
            }
            if !file.remove {
                if let Some(parent) = file.target.parent() {
                    std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
                }
                std::fs::rename(job.ready(i), &file.target).map_err(|e| e.to_string())?;
            }
        }
        Ok::<_, String>(())
    })();
    if let Err(error) = result {
        rollback(state, job)?;
        return Err(error);
    }
    let new: Vec<_> = job
        .files
        .iter()
        .filter(|f| !f.remove)
        .map(|f| DownloadTask {
            update_seq: 0,
            task_id: format!("{}:{}", job.id, f.path),
            source: job.source,
            repo_id: job.repo_id.clone(),
            remote_path: f.path.clone(),
            file_name: Path::new(&f.path)
                .file_name()
                .unwrap()
                .to_string_lossy()
                .into_owned(),
            save_path: f.target.to_string_lossy().into_owned(),
            temp_path: util::with_suffix(&f.target, ".part")
                .to_string_lossy()
                .into_owned(),
            total_size: f.target.metadata().map(|m| m.len()).unwrap_or(f.size),
            downloaded: f.target.metadata().map(|m| m.len()).unwrap_or(f.size),
            status: TaskStatus::Completed,
            speed: 0,
            error: None,
            retries: 0,
            revision: job.revision.clone(),
            added_at: job.created_at,
            completed_at: Some(util::now_millis()),
            etag: None,
            last_modified: None,
            sha256: f.sha256.clone(),
            verify_status: if f.sha256.is_some() {
                VerifyStatus::Verified
            } else {
                VerifyStatus::Unavailable
            },
        })
        .collect();
    replace_records(state, job, new)?;
    let obsolete: Vec<_> = job
        .files
        .iter()
        .filter(|f| f.remove)
        .map(|f| f.target.to_string_lossy().into_owned())
        .collect();
    if !obsolete.is_empty() {
        state.origins.replace(&obsolete, vec![])?;
    }
    state.model_updates.change(&job.id, |j| {
        j.phase = Phase::Cleaning;
        j.committed = true;
    })?;
    cleanup(job)?;
    state.model_updates.change(&job.id, |j| {
        j.phase = Phase::Completed;
        j.downloaded = j.total;
    })?;
    Ok(())
}

struct ProgressSink {
    state: Arc<AppState>,
    id: String,
    index: usize,
}
impl util::EventSink for ProgressSink {
    fn emit(&self, event: &str, payload: serde_json::Value) {
        if event == "download-progress" {
            if let Some(n) = payload.get("downloaded").and_then(|n| n.as_u64()) {
                let speed = payload.get("speed").and_then(|v| v.as_u64()).unwrap_or(0);
                let total = payload
                    .get("totalSize")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0);
                self.state
                    .model_updates
                    .progress(&self.id, self.index, n, total, speed);
            }
        }
    }
}

async fn execute(
    state: Arc<AppState>,
    mut job: ModelUpdate,
    control: Arc<TaskControl>,
) -> Result<(), String> {
    // Updates share the transfer limiter. Drain existing ordinary transfers before
    // starting this batch; the scheduler defers new ones while the worker runs.
    while state.running_count() > 0 {
        if control.is_paused() {
            state
                .model_updates
                .change(&job.id, |j| j.phase = Phase::Paused)?;
            return Ok(());
        }
        tokio::time::sleep(std::time::Duration::from_millis(250)).await;
    }
    paths_valid(&job)?;
    if job.committed {
        cleanup(&job)?;
        state
            .model_updates
            .change(&job.id, |j| j.phase = Phase::Completed)?;
        return Ok(());
    }
    // A crash can occur between either rename and its next journal write.
    if job.commit_started {
        let state2 = state.clone();
        let job2 = job.clone();
        tokio::task::spawn_blocking(move || rollback(&state2, &job2))
            .await
            .map_err(|e| e.to_string())??;
    }
    let settings = state.current_settings();
    if sources::endpoint(&settings, job.source) != job.endpoint {
        return Err("下载端点已改变，请恢复原端点或取消后重新检查".into());
    }
    std::fs::create_dir_all(job.staging()).map_err(|e| e.to_string())?;
    let remaining: u64 = job
        .files
        .iter()
        .enumerate()
        .filter(|(_, f)| !f.remove && !f.reuse)
        .map(|(i, f)| {
            f.size.saturating_sub(
                std::fs::metadata(job.ready(i))
                    .map(|m| m.len())
                    .unwrap_or_else(|_| {
                        std::fs::metadata(util::with_suffix(&job.ready(i), ".part"))
                            .map(|m| m.len())
                            .unwrap_or(0)
                    }),
            )
        })
        .sum();
    if util::disk_space(&job.save_dir)?.free_bytes < remaining {
        return Err("磁盘空间不足以暂存新版文件，请释放空间后继续".into());
    }
    for i in 0..job.files.len() {
        if job.files[i].remove || job.files[i].reuse {
            continue;
        }
        if control.is_paused() {
            state
                .model_updates
                .change(&job.id, |j| j.phase = Phase::Paused)?;
            return Ok(());
        }
        let file = job.files[i].clone();
        state.model_updates.change(&job.id, |j| {
            j.phase = Phase::Downloading;
            j.current_file = file.path.clone();
        })?;
        let ready = job.ready(i);
        let part = util::with_suffix(&ready, ".part");
        let meta = util::with_suffix(&ready, ".part.json");
        let sink = ProgressSink {
            state: state.clone(),
            id: job.id.clone(),
            index: i,
        };
        let outcome = download::transfer_auto(
            download::TransferContext {
                task_id: job.id.clone(),
                repo_id: job.repo_id.clone(),
                remote_path: file.path.clone(),
                client: state.current_client(),
                url: sources::download_url(
                    &settings,
                    job.source,
                    &job.repo_id,
                    &job.download_revision,
                    &file.path,
                ),
                source: job.source,
                auth_token: sources::auth_token(&settings, job.source),
                save_path: ready.clone(),
                part_path: part,
                meta_path: meta,
                total_size: file.size,
                etag: None,
                last_modified: None,
                max_retries: settings.max_retries,
                limiter: state.limiter.clone(),
                control: control.clone(),
                on_retry: None,
                connections: settings.connections_per_file,
                chunk_size_override: None,
                sha256_known: file.sha256.is_some(),
            },
            &sink,
        )
        .await
        .map_err(|e| e.message)?;
        if !matches!(outcome, download::TransferOutcome::Completed { .. }) {
            state
                .model_updates
                .change(&job.id, |j| j.phase = Phase::Paused)?;
            return Ok(());
        }
        state
            .model_updates
            .change(&job.id, |j| j.phase = Phase::Verifying)?;
        let ready2 = ready.clone();
        let actual = tokio::task::spawn_blocking(move || integrity::sha256_file(&ready2))
            .await
            .map_err(|e| e.to_string())??;
        if file.sha256.as_ref().is_some_and(|h| h != &actual) {
            util::remove_file_if_exists(&ready)?;
            return Err(format!(
                "{} 新版 SHA-256 不符，原模型已保留。请刷新远端信息后重新创建更新。",
                file.path
            ));
        }
        job.files[i].staged_sha256 = Some(actual.clone());
        state
            .model_updates
            .change(&job.id, |j| j.files[i].staged_sha256 = Some(actual))?;
    }
    if control.is_paused() {
        state
            .model_updates
            .change(&job.id, |j| j.phase = Phase::Paused)?;
        return Ok(());
    }
    // Sources without immutable commits are checked against the captured manifest again.
    let fresh = sources::get_repo_detail(
        &state.current_client(),
        &settings,
        job.source,
        &job.repo_id,
        Some(&job.download_revision),
    )
    .await?;
    validate_manifest(&job, &fresh)?;
    let state2 = state.clone();
    tokio::task::spawn_blocking(move || publish(&state2, &job))
        .await
        .map_err(|e| e.to_string())?
}

fn validate_manifest(job: &ModelUpdate, fresh: &RepoDetail) -> Result<(), String> {
    for file in job.files.iter().filter(|f| !f.remove) {
        let current = fresh
            .files
            .iter()
            .find(|f| f.path == file.path)
            .ok_or("远端文件已消失，请重新检查")?;
        if current.size != file.size
            || current
                .sha256
                .as_deref()
                .and_then(integrity::normalize_sha256)
                != file.sha256
        {
            return Err("远端清单在下载期间发生变化，请取消并重新检查更新".into());
        }
    }
    let groups: HashSet<_> = job
        .files
        .iter()
        .filter_map(|f| shard(&f.path).map(|s| s.0))
        .collect();
    for group in groups {
        let planned: HashSet<_> = job
            .files
            .iter()
            .filter(|f| !f.remove && shard(&f.path).is_some_and(|s| s.0 == group))
            .map(|f| f.path.as_str())
            .collect();
        let current: HashSet<_> = fresh
            .files
            .iter()
            .filter(|f| shard(&f.path).is_some_and(|s| s.0 == group))
            .map(|f| f.path.as_str())
            .collect();
        if planned != current {
            return Err("远端分片清单在下载期间发生变化，请取消并重新检查更新".into());
        }
    }
    Ok(())
}

pub async fn run_pending(state: Arc<AppState>) {
    let _worker = state.model_updates.worker.lock().await;
    state.model_updates.running.store(true, Ordering::SeqCst);
    let _running = RunningGuard(&state.model_updates.running);
    loop {
        let (job, control) = {
            let mut active = state.model_updates.control.lock().unwrap();
            let Some(job) = state
                .model_updates
                .list()
                .into_iter()
                .find(|j| j.phase == Phase::Queued)
            else {
                break;
            };
            let control = TaskControl::new();
            *active = Some((job.id.clone(), control.clone()));
            (job, control)
        };
        if let Err(error) = execute(state.clone(), job.clone(), control).await {
            let _ = state.model_updates.change(&job.id, |j| {
                j.phase = Phase::Blocked;
                j.error = Some(error);
            });
        }
        *state.model_updates.control.lock().unwrap() = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    struct Fixture {
        root: PathBuf,
        state: Arc<AppState>,
    }
    impl Fixture {
        fn new() -> Self {
            let root =
                std::env::temp_dir().join(format!("mdm-update-test-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(root.join("models")).unwrap();
            let mut settings = Settings::default();
            settings.download_dir = root.join("models").to_string_lossy().into_owned();
            let state = Arc::new(AppState::new(settings, root.join("data")));
            Self { root, state }
        }
        fn repo(&self, entries: &[(&str, &[u8])]) -> RepoDetail {
            RepoDetail {
                id: "org/model".into(),
                source: Source::Modelscope,
                revision: "master".into(),
                files: entries
                    .iter()
                    .map(|(name, bytes)| RepoFile {
                        path: name.to_string(),
                        name: name.to_string(),
                        size: bytes.len() as u64,
                        kind: FileKind::Weight,
                        sha256: Some(hash(bytes)),
                    })
                    .collect(),
                total_size: 0,
                downloads: 0,
                likes: 0,
                last_modified: None,
                tags: vec![],
                gated: None,
                license: None,
            }
        }
        fn target(&self, name: &str) -> PathBuf {
            self.root.join("models/org/model").join(name)
        }
        fn put(&self, name: &str, bytes: &[u8]) {
            let p = self.target(name);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, bytes).unwrap();
        }
        fn plan(&self, entries: &[(&str, &[u8])], paths: &[String]) -> ModelUpdate {
            prepare(
                &self.state,
                self.repo(entries),
                "master".into(),
                "https://example.com".into(),
                self.root.join("models").to_str().unwrap(),
                paths,
            )
            .unwrap()
        }
        fn stage(&self, job: &mut ModelUpdate, entries: &[(&str, &[u8])]) {
            std::fs::create_dir_all(job.staging()).unwrap();
            for (i, f) in job.files.iter_mut().enumerate() {
                if f.remove || f.reuse {
                    continue;
                }
                let bytes = entries.iter().find(|(name, _)| *name == f.path).unwrap().1;
                let path = self
                    .root
                    .join("models/.mdm-updates")
                    .join(&job.id)
                    .join(format!("{i}.ready"));
                std::fs::write(path, bytes).unwrap();
                f.staged_sha256 = Some(hash(bytes));
            }
            self.state
                .model_updates
                .change(&job.id, |j| j.files = job.files.clone())
                .unwrap();
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let temp = dunce::canonicalize(std::env::temp_dir()).unwrap();
            if let Ok(root) = dunce::canonicalize(&self.root) {
                assert!(
                    root.starts_with(&temp)
                        && root
                            .file_name()
                            .unwrap()
                            .to_string_lossy()
                            .starts_with("mdm-update-test-")
                );
                std::fs::remove_dir_all(root).unwrap();
            }
        }
    }
    struct Noop;
    impl util::EventSink for Noop {
        fn emit(&self, _event: &str, _payload: serde_json::Value) {}
    }
    fn hash(bytes: &[u8]) -> String {
        use sha2::{Digest, Sha256};
        format!("{:x}", Sha256::digest(bytes))
    }

    #[test]
    fn per_file_progress_and_speed_are_reported_and_reset_on_pause() {
        let f = Fixture::new();
        let job = f.plan(
            &[("a.gguf", b"aaaa"), ("b.gguf", b"bbbb")],
            &["a.gguf".into(), "b.gguf".into()],
        );
        f.state
            .model_updates
            .change(&job.id, |j| {
                j.phase = Phase::Downloading;
                j.current_file = "a.gguf".into();
            })
            .unwrap();
        f.state.model_updates.progress(&job.id, 0, 2, 4, 4096);
        let active = f.state.model_updates.get(&job.id).unwrap();
        assert_eq!(active.files[0].downloaded, 2);
        assert_eq!(active.files[1].downloaded, 0);
        assert_eq!(active.downloaded, 2);
        assert_eq!(active.total, 8);
        assert_eq!(active.speed, 4096);
        f.state
            .model_updates
            .change(&job.id, |j| j.phase = Phase::Paused)
            .unwrap();
        assert_eq!(f.state.model_updates.get(&job.id).unwrap().speed, 0);
    }

    #[test]
    fn legacy_update_journal_restores_per_file_progress_from_disk() {
        let f = Fixture::new();
        let job = f.plan(
            &[("a.gguf", b"aaaa"), ("b.gguf", b"bbbb")],
            &["a.gguf".into(), "b.gguf".into()],
        );
        std::fs::create_dir_all(job.staging()).unwrap();
        std::fs::write(job.ready(0), b"aaaa").unwrap();
        let part = util::with_suffix(&job.ready(1), ".part");
        std::fs::write(&part, b"bb").unwrap();
        util::atomic_write_json(
            &util::with_suffix(&part, ".json"),
            &download::PartMeta {
                etag: Some("\"new\"".into()),
                total: 4,
                repo_id: job.repo_id.clone(),
                remote_path: "b.gguf".into(),
                ..Default::default()
            },
        )
        .unwrap();
        let mut legacy = serde_json::to_value(&job).unwrap();
        legacy.as_object_mut().unwrap().remove("speed");
        legacy["phase"] = serde_json::json!("downloading");
        for file in legacy["files"].as_array_mut().unwrap() {
            file.as_object_mut().unwrap().remove("downloaded");
            file.as_object_mut().unwrap().remove("transferTotal");
        }
        util::atomic_write_json(&f.state.model_updates.path, &vec![legacy]).unwrap();
        let reopened = UpdateStore::open(&f.state.data_dir, true)
            .get(&job.id)
            .unwrap();
        assert_eq!(
            reopened
                .files
                .iter()
                .map(|f| f.downloaded)
                .collect::<Vec<_>>(),
            vec![4, 2]
        );
        assert_eq!(reopened.speed, 0);
        assert_eq!(reopened.phase, Phase::Queued);
    }

    #[test]
    fn persisted_origin_survives_cleared_history_and_restart() {
        let f = Fixture::new();
        f.put("old.gguf", b"original");
        let req = DownloadRequest {
            source: Source::Huggingface,
            repo_id: "org/model".into(),
            remote_path: "old.gguf".into(),
            size: 8,
            save_dir: f.root.join("models").to_string_lossy().into_owned(),
            revision: Some("main".into()),
            sha256: Some(hash(b"original")),
        };
        crate::queue::start_downloads(&f.state, vec![req], &Noop).unwrap();
        f.state.persist_tasks().unwrap();
        crate::queue::clear_finished(&f.state, &Noop).unwrap();
        f.state.persist_tasks().unwrap();
        let reopened = AppState::new(f.state.current_settings(), f.state.data_dir.clone());
        crate::queue::recover(&Arc::new(reopened)).unwrap();
        let store = crate::library_origins::OriginStore::new(&f.state.data_dir);
        let saved = store.snapshot().unwrap();
        let o = saved.values().next().unwrap();
        assert_eq!(saved.len(), 1);
        assert_eq!(o.source, Source::Huggingface);
        assert_eq!(o.baseline_sha, Some(hash(b"original")));
        assert!(f.state.tasks_snapshot().is_empty());
    }

    #[test]
    fn unreadable_origin_index_does_not_block_loading_download_history() {
        let f = Fixture::new();
        std::fs::write(f.state.data_dir.join("library-origins.json"), b"{broken").unwrap();
        f.state.persist_tasks().unwrap();
        let reopened = Arc::new(AppState::new(
            f.state.current_settings(),
            f.state.data_dir.clone(),
        ));
        crate::queue::recover(&reopened).unwrap();
        assert!(reopened.origins.snapshot().is_err());
        assert_eq!(
            std::fs::read(reopened.data_dir.join("library-origins.json")).unwrap(),
            b"{broken"
        );
    }

    #[test]
    fn shard_binding_previews_then_commits_all_origins_or_none() {
        use crate::library_origins::{bind_files, BindResult};
        let f = Fixture::new();
        let roots = [f.root.join("models")];
        let names = [
            "UD-IQ4_XS/m-00001-of-00003.gguf",
            "UD-IQ4_XS/m-00002-of-00003.gguf",
            "UD-IQ4_XS/m-00003-of-00003.gguf",
        ];
        for name in names {
            f.put(name, b"abcd");
        }
        let paths = names.map(|p| f.target(p).to_string_lossy().into_owned());
        let manifest = f.repo(&names.map(|p| (p, b"abcd".as_slice()))).files;
        let bind = |approved: Option<&[String]>, files: Vec<RepoFile>| {
            bind_files(
                &f.state,
                &roots,
                &paths,
                Source::Huggingface,
                "org/model",
                "main",
                files,
                names[0],
                Some(true),
                approved,
            )
        };
        let BindResult::Preview {
            paths: approved, ..
        } = bind(None, manifest.clone()).unwrap()
        else {
            panic!("expected preview")
        };
        assert_eq!(approved, names);
        assert!(f.state.origins.snapshot().unwrap().is_empty());
        assert!(bind(Some(&approved), manifest[..2].to_vec()).is_err());
        let third = f.target(names[2]);
        std::fs::remove_file(&third).unwrap();
        std::fs::create_dir(&third).unwrap();
        assert!(bind(Some(&approved), manifest.clone()).is_err());
        assert!(f.state.origins.snapshot().unwrap().is_empty());
        std::fs::remove_dir(&third).unwrap();
        f.put(names[2], b"abcd");
        assert!(matches!(
            bind(Some(&approved), manifest).unwrap(),
            BindResult::Bound
        ));
        let saved = f.state.origins.snapshot().unwrap();
        assert_eq!(saved.len(), 3);
        for name in names {
            let o = saved.values().find(|o| o.remote_path == name).unwrap();
            assert_eq!(Path::new(&o.path), f.target(name));
            assert_eq!(o.baseline_sha, Some(hash(b"abcd")));
        }
    }

    #[test]
    fn bind_three_local_shards_to_four_remote_shards_then_update() {
        use crate::library_origins::{bind_files, selected_origins, BindResult};
        let f = Fixture::new();
        let roots = [f.root.join("models")];
        let old_names = (1..=3)
            .map(|i| format!("UD-IQ4_XS/m-{i:05}-of-00003.gguf"))
            .collect::<Vec<_>>();
        let new_names = (1..=4)
            .map(|i| format!("UD-IQ4_XS/m-{i:05}-of-00004.gguf"))
            .collect::<Vec<_>>();
        let entries: Vec<_> = new_names
            .iter()
            .map(|p| (p.as_str(), b"new!".as_slice()))
            .collect();
        let paths = old_names
            .iter()
            .map(|p| {
                f.put(p, b"old!");
                f.target(p).to_string_lossy().into_owned()
            })
            .collect::<Vec<_>>();
        let bind = |approved: Option<&[String]>| {
            bind_files(
                &f.state,
                &roots,
                &paths,
                Source::Huggingface,
                "org/model",
                "main",
                f.repo(&entries).files,
                &old_names[0],
                Some(false),
                approved,
            )
        };
        let BindResult::Preview {
            paths: preview,
            regrouped: true,
        } = bind(None).unwrap()
        else {
            panic!("layout difference must be explicit")
        };
        assert_eq!(preview, new_names);
        assert!(f.state.origins.snapshot().unwrap().is_empty());
        assert!(matches!(bind(Some(&preview)).unwrap(), BindResult::Bound));
        let mapped = selected_origins(
            &f.state,
            &roots,
            &paths,
            Source::Huggingface,
            "org/model",
            "main",
        )
        .unwrap();
        assert_eq!(mapped.len(), 3);
        assert!(mapped.iter().all(|o| o.group_only
            && o.baseline_sha.is_none()
            && o.local_sha == Some(hash(b"old!"))));
        for (name, origin) in old_names.iter().zip(&mapped) {
            assert_eq!(&origin.remote_path, name);
            assert_eq!(std::fs::read(f.target(name)).unwrap(), b"old!");
        }
        let mut repo = f.repo(&entries);
        repo.source = Source::Huggingface;
        repo.revision = "main".into();
        let mut job = prepare_for_targets(
            &f.state,
            repo,
            "main".into(),
            "https://example.com".into(),
            roots[0].to_str().unwrap(),
            &new_names,
            &mapped,
        )
        .unwrap();
        assert_eq!(job.files.iter().filter(|f| f.remove).count(), 3);
        assert_eq!(job.files.iter().filter(|f| !f.remove).count(), 4);
        f.stage(&mut job, &entries);
        publish(&f.state, &job).unwrap();
        assert!(old_names.iter().all(|p| !f.target(p).exists()));
        assert!(new_names.iter().all(|p| f.target(p).exists()));
        assert!(f
            .state
            .origins
            .snapshot()
            .unwrap()
            .values()
            .all(|o| !o.group_only));
    }

    #[test]
    fn bulk_review_checks_hash_before_saving_and_isolates_failed_groups() {
        use crate::library_origins::{bind_reviewed, BulkFile, BulkGroup};
        let f = Fixture::new();
        let roots = [f.root.join("models")];
        let names = [
            "m-00001-of-00002.gguf",
            "m-00002-of-00002.gguf",
            "other.gguf",
        ];
        for name in names {
            f.put(name, b"same");
        }
        f.put(names[1], b"diff");
        let entries: Vec<_> = names.iter().map(|n| (*n, b"same".as_slice())).collect();
        let group = |names: &[&str], allow_difference| BulkGroup {
            files: names
                .iter()
                .map(|name| BulkFile {
                    allow_difference: allow_difference && *name == "m-00002-of-00002.gguf",
                    local_sha: None,
                    path: f.target(name).to_string_lossy().into_owned(),
                    remote_path: name.to_string(),
                    remote_size: 4,
                    local_size: 4,
                    remote_sha: Some(hash(b"same")),
                })
                .collect(),
        };
        let result = bind_reviewed(
            &f.state,
            &roots,
            f.repo(&entries),
            vec![group(&names[..2], false), group(&names[2..], false)],
            |_, _| {},
        );
        assert!(result[0].error.is_some());
        assert!(result[1].error.is_none());
        assert_eq!(f.state.origins.snapshot().unwrap().len(), 1);
        let result = bind_reviewed(
            &f.state,
            &roots,
            f.repo(&entries),
            vec![group(&names[..2], true)],
            |_, _| {},
        );
        assert!(result[0].error.is_none());
        let origins = f.state.origins.snapshot().unwrap();
        assert_eq!(origins.len(), 3);
        let difference = origins
            .values()
            .find(|o| o.remote_path == names[1])
            .unwrap();
        assert_eq!(difference.baseline_sha, None);
        assert_eq!(difference.local_sha, Some(hash(b"diff")));
        let replay = bind_reviewed(
            &f.state,
            &roots,
            f.repo(&entries),
            vec![group(&names[..2], true)],
            |_, _| {},
        );
        assert!(replay[0].error.is_some());
        assert_eq!(f.state.origins.snapshot().unwrap(), origins);
        let changed = f.repo(&[("other.gguf", b"move")]);
        let refused = bind_reviewed(
            &f.state,
            &roots,
            changed,
            vec![group(&names[2..], true)],
            |_, _| {},
        );
        assert!(refused[0].error.as_deref().unwrap().contains("清单已改变"));
    }

    #[test]
    fn library_digest_batch_persists_verified_results_and_isolates_stale_files() {
        use crate::library_origins::{
            verify_digests, DigestOutcome, DigestStatus, Origin, OriginStore,
        };
        let f = Fixture::new();
        let roots = [f.root.join("models")];
        let names = [
            "mt.gguf",
            "different.gguf",
            "masked.gguf",
            "other-source.gguf",
            "rebound.gguf",
        ];
        let paths: Vec<_> = names
            .iter()
            .map(|n| f.target(n).to_string_lossy().into_owned())
            .collect();
        let files: Vec<_> = names.iter().map(|n| (*n, b"same".as_slice())).collect();
        let mut repo = f.repo(&files);
        repo.files[2].sha256 = Some("*".repeat(64));
        let mut records = Vec::new();
        for (i, name) in names.iter().enumerate() {
            f.put(name, if i == 1 { b"diff" } else { b"same" });
            records.push(Origin {
                group_only: false,
                path: paths[i].clone(),
                source: if i == 3 {
                    Source::Huggingface
                } else {
                    repo.source
                },
                repo_id: repo.id.clone(),
                revision: repo.revision.clone(),
                remote_path: (*name).into(),
                baseline_sha: (i == 1).then(|| hash(b"previous")),
                baseline_size: Some(4),
                local_sha: None,
                last_digest_check: None,
                recorded_at: 1,
            });
        }
        f.state.origins.replace(&[], records).unwrap();
        let checked = verify_digests(&f.state, &roots, &repo, &paths, |i, _, bytes| {
            if i == 4 && bytes == 0 {
                f.state.origins.replace(&paths[4..], vec![]).unwrap();
            }
        })
        .unwrap();
        let statuses: Vec<_> = checked
            .iter()
            .map(|r| match &r.outcome {
                DigestOutcome::Checked { status } => Some(*status),
                DigestOutcome::Failed { .. } => None,
            })
            .collect();
        assert_eq!(
            statuses,
            [
                Some(DigestStatus::Matched),
                Some(DigestStatus::Different),
                Some(DigestStatus::Unavailable),
                None,
                None
            ]
        );
        let saved = OriginStore::new(&f.state.data_dir).snapshot().unwrap();
        let get = |i: usize| saved.values().find(|o| o.path == paths[i]).unwrap();
        assert_eq!(get(0).baseline_sha, Some(hash(b"same")));
        assert_eq!(get(1).local_sha, Some(hash(b"diff")));
        assert_eq!(get(1).baseline_sha, Some(hash(b"previous")));
        assert_eq!(
            get(1).last_digest_check.as_ref().unwrap().remote_sha,
            Some(hash(b"same"))
        );
        assert_eq!(get(2).local_sha, Some(hash(b"same")));
        assert!(get(2).baseline_sha.is_none());
        assert!(get(3).last_digest_check.is_none());
        assert_eq!(saved.len(), 4);
    }

    #[test]
    fn manually_bound_custom_filename_replaces_the_registered_path() {
        let f = Fixture::new();
        let root = f.root.join("models");
        let local = root.join("custom.gguf");
        std::fs::write(&local, b"old!").unwrap();
        let binding_manifest = f.repo(&[("weights/original.gguf", b"old!")]);
        crate::library_origins::associate(
            &f.state,
            std::slice::from_ref(&root),
            &local,
            Source::Modelscope,
            "org/model".into(),
            "master".into(),
            &binding_manifest.files[0],
        )
        .unwrap();
        let o = crate::library_origins::selected_origins(
            &f.state,
            std::slice::from_ref(&root),
            &[local.to_string_lossy().into_owned()],
            Source::Modelscope,
            "org/model",
            "master",
        )
        .unwrap()
        .remove(0);
        assert_eq!(o.baseline_sha, Some(hash(b"old!")));
        let entries = [("weights/original.gguf", b"new!".as_slice())];
        let mut job = prepare_for_targets(
            &f.state,
            f.repo(&entries),
            "master".into(),
            "https://example.com".into(),
            root.to_str().unwrap(),
            &[o.remote_path.clone()],
            &[o],
        )
        .unwrap();
        assert_eq!(job.files[0].target, local);
        f.stage(&mut job, &entries);
        publish(&f.state, &job).unwrap();
        assert_eq!(std::fs::read(local).unwrap(), b"new!");
        let snapshot = f.state.origins.snapshot().unwrap();
        assert_eq!(
            snapshot.values().next().unwrap().baseline_sha,
            Some(hash(b"new!"))
        );
    }

    #[test]
    fn disjoint_plans_can_queue_but_the_same_target_is_reserved() {
        let f = Fixture::new();
        f.put("a.gguf", b"old!");
        f.put("b.gguf", b"old!");
        let entries = [
            ("a.gguf", b"new!".as_slice()),
            ("b.gguf", b"new!".as_slice()),
        ];
        let a = f.plan(&entries, &["a.gguf".into()]);
        let b = f.plan(&entries, &["b.gguf".into()]);
        assert!(prepare(
            &f.state,
            f.repo(&entries),
            "master".into(),
            "https://example.com".into(),
            f.root.join("models").to_str().unwrap(),
            &["a.gguf".into()]
        )
        .is_err());
        action(&f.state, &a.id, "start").unwrap();
        action(&f.state, &b.id, "start").unwrap();
        action(&f.state, &b.id, "pause").unwrap();
        assert_eq!(
            f.state.model_updates.get(&a.id).unwrap().phase,
            Phase::Queued
        );
        assert_eq!(
            f.state.model_updates.get(&b.id).unwrap().phase,
            Phase::Paused
        );
    }

    #[test]
    fn updates_same_size_and_archives_cross_source_ownership() {
        let f = Fixture::new();
        f.put("model.gguf", b"old!");
        let request = DownloadRequest {
            source: Source::Huggingface,
            repo_id: "org/model".into(),
            remote_path: "model.gguf".into(),
            size: 4,
            save_dir: f.root.join("models").to_string_lossy().into_owned(),
            revision: Some("main".into()),
            sha256: Some(hash(b"old!")),
        };
        crate::queue::start_downloads(&f.state, vec![request], &Noop).unwrap();
        let entries = [("model.gguf", b"new!".as_slice())];
        let mut job = f.plan(&entries, &["model.gguf".into()]);
        assert_eq!(job.files[0].old_source, Some(Source::Huggingface));
        assert_eq!(std::fs::read(f.target("model.gguf")).unwrap(), b"old!");
        f.stage(&mut job, &entries);
        publish(&f.state, &job).unwrap();
        assert_eq!(std::fs::read(f.target("model.gguf")).unwrap(), b"new!");
        assert!(!job.staging().exists());
        assert_eq!(f.state.tasks_snapshot()[0].source, Source::Modelscope);
        assert_eq!(
            f.state.tasks_snapshot()[0].verify_status,
            VerifyStatus::Verified
        );
        assert_eq!(
            f.state.model_updates.get(&job.id).unwrap().phase,
            Phase::Completed
        );
    }

    #[test]
    fn changed_local_file_blocks_publish_and_cancel_keeps_it() {
        let f = Fixture::new();
        f.put("model.gguf", b"old!");
        let entries = [("model.gguf", b"new!".as_slice())];
        let mut job = f.plan(&entries, &["model.gguf".into()]);
        f.stage(&mut job, &entries);
        // A cache entry may have the same coarse Windows timestamp after an
        // equal-length rewrite. Destructive publication must read bytes again.
        f.state.digests.digest(&f.target("model.gguf")).unwrap();
        f.put("model.gguf", b"user");
        assert!(publish(&f.state, &job).is_err());
        action(&f.state, &job.id, "cancel").unwrap();
        assert_eq!(std::fs::read(f.target("model.gguf")).unwrap(), b"user");
        assert!(!job.staging().exists());
    }

    #[test]
    fn staged_corruption_never_replaces_original() {
        let f = Fixture::new();
        f.put("model.gguf", b"old!");
        let entries = [("model.gguf", b"new!".as_slice())];
        let mut job = f.plan(&entries, &["model.gguf".into()]);
        f.stage(&mut job, &entries);
        std::fs::write(job.ready(0), b"bad!").unwrap();
        assert!(publish(&f.state, &job).is_err());
        assert_eq!(std::fs::read(f.target("model.gguf")).unwrap(), b"old!");
    }

    #[test]
    fn crash_between_renames_rolls_back_then_publishes_whole_group() {
        let f = Fixture::new();
        let names = ["m-00001-of-00002.gguf", "m-00002-of-00002.gguf"];
        for name in names {
            f.put(name, b"old!");
        }
        let entries = [
            (names[0], b"new!".as_slice()),
            (names[1], b"next".as_slice()),
        ];
        let mut job = f.plan(&entries, &[names[0].into()]);
        assert_eq!(job.files.len(), 2);
        f.stage(&mut job, &entries);
        util::atomic_write_json(
            &f.state
                .data_dir
                .join(format!("model-update-{}-history.json", job.id)),
            &Vec::<DownloadTask>::new(),
        )
        .unwrap();
        f.state
            .model_updates
            .change(&job.id, |j| {
                j.commit_started = true;
                j.phase = Phase::Applying;
            })
            .unwrap();
        std::fs::rename(&job.files[0].target, job.backup(0)).unwrap();
        std::fs::rename(job.ready(0), &job.files[0].target).unwrap();
        let reopened = UpdateStore::open(&f.state.data_dir, true);
        let interrupted = reopened.get(&job.id).unwrap();
        assert!(interrupted.commit_started);
        rollback(&f.state, &interrupted).unwrap();
        for name in names {
            assert_eq!(std::fs::read(f.target(name)).unwrap(), b"old!");
        }
        publish(&f.state, &job).unwrap();
        assert_eq!(std::fs::read(f.target(names[1])).unwrap(), b"next");
        assert!(!job.staging().exists());
    }

    #[cfg(windows)]
    #[test]
    fn locked_second_shard_restores_first_and_retries_without_download() {
        use std::os::windows::fs::OpenOptionsExt;
        let f = Fixture::new();
        let names = ["m-00001-of-00002.gguf", "m-00002-of-00002.gguf"];
        for name in names {
            f.put(name, b"old!");
        }
        let entries = [
            (names[0], b"new!".as_slice()),
            (names[1], b"next".as_slice()),
        ];
        let mut job = f.plan(&entries, &[names[0].into()]);
        f.stage(&mut job, &entries);
        let lock = std::fs::OpenOptions::new()
            .read(true)
            .share_mode(1)
            .open(f.target(names[1]))
            .unwrap();
        assert!(publish(&f.state, &job).is_err());
        assert_eq!(std::fs::read(f.target(names[0])).unwrap(), b"old!");
        drop(lock);
        publish(&f.state, &job).unwrap();
        assert_eq!(std::fs::read(f.target(names[1])).unwrap(), b"next");
    }

    #[test]
    fn changed_shard_layout_invalidates_the_captured_manifest() {
        let f = Fixture::new();
        let entries = [
            ("m-00001-of-00002.gguf", b"new!".as_slice()),
            ("m-00002-of-00002.gguf", b"next".as_slice()),
        ];
        let job = f.plan(&entries, &[entries[0].0.into()]);
        let mut fresh = f.repo(&entries);
        validate_manifest(&job, &fresh).unwrap();
        fresh.files.push(
            f.repo(&[("m-00001-of-00003.gguf", b"new!")])
                .files
                .remove(0),
        );
        assert!(validate_manifest(&job, &fresh).is_err());
    }

    #[test]
    fn incomplete_shard_manifest_is_rejected() {
        let f = Fixture::new();
        let repo = f.repo(&[("m-00001-of-00002.gguf", b"new!")]);
        assert!(prepare(
            &f.state,
            repo,
            "master".into(),
            "https://example.com".into(),
            f.root.join("models").to_str().unwrap(),
            &["m-00001-of-00002.gguf".into()]
        )
        .is_err());
    }

    struct TestServer {
        stop: Arc<AtomicBool>,
        thread: Option<std::thread::JoinHandle<()>>,
    }
    impl Drop for TestServer {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::SeqCst);
            if let Some(thread) = self.thread.take() {
                let _ = thread.join();
            }
        }
    }

    #[test]
    fn shard_count_change_retires_only_tracked_old_shards() {
        let f = Fixture::new();
        let old = ["m-00001-of-00002.gguf", "m-00002-of-00002.gguf"];
        for name in old {
            f.put(name, b"old!");
        }
        let requests = old
            .iter()
            .map(|name| DownloadRequest {
                source: Source::Huggingface,
                repo_id: "org/model".into(),
                remote_path: name.to_string(),
                size: 4,
                save_dir: f.root.join("models").to_string_lossy().into_owned(),
                revision: Some("main".into()),
                sha256: Some(hash(b"old!")),
            })
            .collect();
        crate::queue::start_downloads(&f.state, requests, &Noop).unwrap();
        let entries = [
            ("m-00001-of-00003.gguf", b"new!".as_slice()),
            ("m-00002-of-00003.gguf", b"two!".as_slice()),
            ("m-00003-of-00003.gguf", b"end!".as_slice()),
        ];
        let mut job = f.plan(&entries, &[entries[0].0.into()]);
        assert_eq!(job.files.iter().filter(|f| f.remove).count(), 2);
        f.stage(&mut job, &entries);
        publish(&f.state, &job).unwrap();
        for name in old {
            assert!(!f.target(name).exists());
        }
        assert_eq!(f.state.tasks_snapshot().len(), 3);
        let old_tasks: Vec<DownloadTask> = util::read_json_opt(
            &f.state
                .data_dir
                .join(format!("model-update-{}-history.json", job.id)),
        )
        .unwrap();
        assert_eq!(old_tasks.len(), 2);
    }

    #[test]
    fn abandoned_plan_does_not_lock_paths_after_restart() {
        let f = Fixture::new();
        f.put("model.gguf", b"old!");
        let job = f.plan(&[("model.gguf", b"new!")], &["model.gguf".into()]);
        let reopened = UpdateStore::open(&f.state.data_dir, true);
        assert_eq!(reopened.get(&job.id).unwrap().phase, Phase::Cancelled);
        assert!(!reopened.reserves(&f.target("model.gguf")));
    }

    #[tokio::test]
    async fn insufficient_space_keeps_old_file_without_starting_transfer() {
        let f = Fixture::new();
        f.put("model.gguf", b"old!");
        let job = f.plan(&[("model.gguf", b"new!")], &["model.gguf".into()]);
        f.state
            .model_updates
            .change(&job.id, |j| {
                j.endpoint = sources::endpoint(&f.state.current_settings(), j.source).to_string();
                j.files[0].size = u64::MAX / 2;
                j.total = u64::MAX / 2;
            })
            .unwrap();
        action(&f.state, &job.id, "start").unwrap();
        run_pending(f.state.clone()).await;
        let result = f.state.model_updates.get(&job.id).unwrap();
        assert_eq!(result.phase, Phase::Blocked);
        assert!(result.error.unwrap().contains("磁盘空间不足"));
        assert_eq!(std::fs::read(f.target("model.gguf")).unwrap(), b"old!");
    }

    // Tiny HTTP fixture supports the real Range downloader, including its 16 MiB
    // segmented threshold. At most 40 MiB of disposable files exist in this test.
    #[tokio::test]
    async fn real_single_and_segmented_transfers_use_new_paths_and_validate_hashes() {
        for size in [128, 17 * 1024 * 1024] {
            let f = Fixture::new();
            f.put("model.gguf", b"old!");
            let bytes = Arc::new(vec![b'n'; size]);
            let sha = hash(&bytes);
            let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            listener.set_nonblocking(true).unwrap();
            let base = format!("http://{}", listener.local_addr().unwrap());
            let stop = Arc::new(AtomicBool::new(false));
            let quit = stop.clone();
            let resumed = Arc::new(AtomicBool::new(false));
            let saw_resume = resumed.clone();
            let data = bytes.clone();
            let server = std::thread::spawn(move || {
                while !quit.load(Ordering::SeqCst) {
                    let Ok((mut stream, _)) = listener.accept() else {
                        std::thread::sleep(std::time::Duration::from_millis(5));
                        continue;
                    };
                    stream.set_nonblocking(false).unwrap();
                    stream
                        .set_read_timeout(Some(std::time::Duration::from_secs(3)))
                        .unwrap();
                    let mut req = vec![];
                    let mut chunk = [0; 4096];
                    while !req.windows(4).any(|w| w == b"\r\n\r\n") {
                        let n = stream.read(&mut chunk).unwrap_or(0);
                        if n == 0 {
                            break;
                        }
                        req.extend_from_slice(&chunk[..n]);
                    }
                    let request = String::from_utf8_lossy(&req);
                    if request.to_ascii_lowercase().contains("range: bytes=64-") {
                        saw_resume.store(true, Ordering::SeqCst);
                    }
                    let body;
                    let mut status = "200 OK";
                    let mut extra = String::new();
                    if request.contains("/api/v1/models/") {
                        body=serde_json::to_vec(&serde_json::json!({"Code":200,"Success":true,"Data":{"Files":[{"Type":"blob","Path":"model.gguf","Size":data.len(),"Sha256":sha}]}})).unwrap();
                    } else if let Some(range) = request.lines().find_map(|l| {
                        l.to_ascii_lowercase()
                            .strip_prefix("range: bytes=")
                            .map(str::to_string)
                    }) {
                        let (a, b) = range.trim().split_once('-').unwrap();
                        let start: usize = a.parse().unwrap();
                        let end = b
                            .parse::<usize>()
                            .unwrap_or(data.len() - 1)
                            .min(data.len() - 1);
                        status = "206 Partial Content";
                        extra = format!("Content-Range: bytes {start}-{end}/{}\r\n", data.len());
                        body = data[start..=end].to_vec();
                    } else {
                        body = data.to_vec();
                    }
                    let header=format!("HTTP/1.1 {status}\r\nContent-Length: {}\r\nETag: \"fixture-new\"\r\n{extra}Connection: close\r\n\r\n",body.len());
                    let _ = stream.write_all(header.as_bytes());
                    let _ = stream.write_all(&body);
                }
            });
            let _server = TestServer {
                stop: stop.clone(),
                thread: Some(server),
            };
            let mut settings = f.state.current_settings();
            settings.ms_endpoint = base.clone();
            settings.connections_per_file = 4;
            // Settings setter is the same one used by the application.
            f.state.save_settings(settings).unwrap();
            let probe = f
                .state
                .current_client()
                .get(format!("{base}/api/v1/models/org/model/repo/files"))
                .send()
                .await
                .expect("fixture metadata endpoint must respond");
            assert!(probe.status().is_success());
            let _: serde_json::Value = probe
                .json()
                .await
                .expect("fixture metadata response must be JSON");
            let repo = f.repo(&[("model.gguf", bytes.as_slice())]);
            let job = prepare(
                &f.state,
                repo,
                "master".into(),
                base,
                f.root.join("models").to_str().unwrap(),
                &["model.gguf".into()],
            )
            .unwrap();
            if size == 128 {
                std::fs::create_dir_all(job.staging()).unwrap();
                std::fs::write(util::with_suffix(&job.ready(0), ".part"), &bytes[..64]).unwrap();
                let meta = download::PartMeta {
                    etag: Some("\"fixture-new\"".into()),
                    total: 128,
                    repo_id: "org/model".into(),
                    remote_path: "model.gguf".into(),
                    ..Default::default()
                };
                util::atomic_write_json(&util::with_suffix(&job.ready(0), ".part.json"), &meta)
                    .unwrap();
            }
            action(&f.state, &job.id, "start").unwrap();
            run_pending(f.state.clone()).await;
            if size == 128 {
                assert!(
                    resumed.load(Ordering::SeqCst),
                    "the new-version partial must resume rather than restart"
                );
            }
            drop(_server);
            let result = f.state.model_updates.get(&job.id).unwrap();
            assert_eq!(result.phase, Phase::Completed, "{:?}", result.error);
            assert_eq!(
                integrity::sha256_file(&f.target("model.gguf")).unwrap(),
                hash(&bytes)
            );
            assert!(!job.staging().exists());
        }
    }
}
