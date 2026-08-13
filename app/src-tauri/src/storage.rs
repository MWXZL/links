use serde::{de::DeserializeOwned, Serialize};
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use tauri::AppHandle;
use zip::write::SimpleFileOptions;

/// 便携模式：exe 同级存在 `portable.txt` 标记，或已存在 `data` 目录（兼容旧安装）。
/// 便携模式下数据放在 exe 同级 `data/`，可随程序整体拷贝迁移。
fn portable_data_dir() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let exe_dir = exe.parent()?.to_path_buf();
    let data = exe_dir.join("data");
    if exe_dir.join("portable.txt").exists() || data.exists() {
        Some(data)
    } else {
        None
    }
}

pub fn is_portable() -> bool {
    portable_data_dir().is_some()
}

/// 正式（已安装）模式的数据目录：操作系统标准应用数据目录 / CharacterTheater / data。
fn installed_data_dir() -> Result<PathBuf, String> {
    let base = dirs::data_dir().ok_or("无法定位系统应用数据目录")?;
    Ok(base.join("CharacterTheater").join("data"))
}

pub fn config_dir(_app: &AppHandle) -> Result<PathBuf, String> {
    let dir = match portable_data_dir() {
        Some(d) => d,
        None => installed_data_dir()?,
    };
    fs::create_dir_all(&dir).map_err(|e| format!("创建数据目录失败: {e}"))?;
    Ok(dir)
}

pub fn data_path(app: &AppHandle, name: &str) -> Result<PathBuf, String> {
    Ok(config_dir(app)?.join(name))
}

/// 返回当前数据目录及是否处于便携模式，供前端展示。
pub fn data_location(app: &AppHandle) -> Result<(String, bool), String> {
    let portable = is_portable();
    Ok((config_dir(app)?.to_string_lossy().into(), portable))
}

pub fn atomic_write(path: &Path, text: &str) -> Result<(), String> {
    let tmp = path.with_extension("tmp");
    fs::write(&tmp, text).map_err(|e| format!("写入临时文件失败: {e}"))?;
    if path.exists() {
        let backup = path.with_extension("backup.json");
        fs::copy(path, backup).map_err(|e| format!("创建备份失败: {e}"))?;
    }
    fs::rename(&tmp, path).or_else(|_| {
        fs::copy(&tmp, path)?;
        fs::remove_file(&tmp)
    }).map_err(|e| format!("替换数据文件失败: {e}"))
}

pub fn read_json<T: DeserializeOwned + Default>(path: &Path) -> T {
    if !path.exists() { return T::default(); }
    if let Ok(text) = fs::read_to_string(path) {
        if let Ok(value) = serde_json::from_str(&text) { return value; }
    }
    let backup = path.with_extension("backup.json");
    if let Ok(text) = fs::read_to_string(&backup) {
        if let Ok(value) = serde_json::from_str::<T>(&text) {
            let corrupt = path.with_extension(format!("corrupt-{}.json", now()));
            let _ = fs::rename(path, corrupt);
            let _ = fs::copy(&backup, path);
            return value;
        }
    }
    T::default()
}

pub fn write_json<T: Serialize + ?Sized>(path: &Path, value: &T, label: &str) -> Result<(), String> {
    let text = serde_json::to_string_pretty(value).map_err(|e| format!("序列化{label}失败: {e}"))?;
    atomic_write(path, &text).map_err(|e| format!("保存{label}失败: {e}"))
}

pub fn now() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_secs() as i64
}

/// 核心备份：把 root 数据目录打包成 zip 到 root/backups/，返回 zip 路径。
fn backup_all_dir(root: &Path) -> Result<std::path::PathBuf, String> {
    let backups = root.join("backups");
    fs::create_dir_all(&backups).map_err(|e| format!("创建备份目录失败: {e}"))?;
    let stamp = now();
    let zip_path = backups.join(format!("角色剧场_备份_{stamp}.zip"));
    let file = fs::File::create(&zip_path).map_err(|e| format!("创建备份文件失败: {e}"))?;
    let mut zip = zip::ZipWriter::new(file);
    let options = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
    let mut sources: Vec<PathBuf> = Vec::new();
    collect_files(root, root, &mut sources)?;
    for src in sources {
        let rel = src.strip_prefix(root).map_err(|e| e.to_string())?;
        let rel_str = rel.to_string_lossy().replace('\\', "/");
        // 跳过备份目录自身，避免递归膨胀。
        if rel_str.starts_with("backups/") { continue; }
        let mut f = fs::File::open(&src).map_err(|e| format!("读取备份源失败: {e}"))?;
        zip.start_file(rel_str, options).map_err(|e| format!("写入 zip 目录项失败: {e}"))?;
        let mut buf = Vec::new();
        f.read_to_end(&mut buf).map_err(|e| format!("读取备份源失败: {e}"))?;
        zip.write_all(&buf).map_err(|e| format!("写入备份内容失败: {e}"))?;
    }
    zip.finish().map_err(|e| format!("完成备份失败: {e}"))?;
    Ok(zip_path)
}

fn collect_files(root: &Path, dir: &Path, out: &mut Vec<PathBuf>) -> Result<(), String> {
    for entry in fs::read_dir(dir).map_err(|e| format!("读取备份目录失败: {e}"))? {
        let entry = entry.map_err(|e| e.to_string())?;
        let p = entry.path();
        if p.is_dir() { collect_files(root, &p, out)?; } else { out.push(p); }
    }
    Ok(())
}

/// 把数据目录整体打包成一个 zip 备份文件，返回 zip 路径。
pub fn backup_all(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    backup_all_dir(&config_dir(app)?)
}

/// 核心：列出 root/backups 下的 zip（按文件名倒序）。
fn list_backups_in(root: &Path) -> Result<Vec<(String, u64)>, String> {
    let backups = root.join("backups");
    if !backups.exists() { return Ok(Vec::new()); }
    let mut out: Vec<(String, u64)> = Vec::new();
    for entry in fs::read_dir(&backups).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let p = entry.path();
        if p.extension().map(|x| x == "zip").unwrap_or(false) {
            let size = fs::metadata(&p).map(|m| m.len()).unwrap_or(0);
            out.push((entry.file_name().to_string_lossy().into_owned(), size));
        }
    }
    out.sort_by(|a, b| b.0.cmp(&a.0));
    Ok(out)
}

/// 列出数据目录下已有的备份 zip 文件（按时间倒序），返回 (文件名, 大小字节)。
pub fn list_backups(app: &AppHandle) -> Result<Vec<(String, u64)>, String> {
    list_backups_in(&config_dir(app)?)
}

/// 核心：从指定 zip 备份恢复 root 数据目录。先备份当前数据，再清空并解压。
fn restore_backup_from(root: &Path, backup_path: &Path) -> Result<(), String> {
    if !backup_path.exists() { return Err("找不到指定备份文件".into()); }
    // 先临时备份当前数据，避免恢复失败造成丢失。
    let pre = root.join(format!("pre_restore_{}", now()));
    fs::create_dir_all(&pre).map_err(|e| format!("创建恢复前备份失败: {e}"))?;
    for entry in fs::read_dir(root).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if name == "backups" || name.starts_with("pre_restore_") { continue; }
        let dst = pre.join(&name);
        if entry.path().is_dir() {
            copy_dir(&entry.path(), &dst)?;
        } else {
            fs::copy(entry.path(), &dst).map_err(|e| format!("备份当前数据失败: {e}"))?;
        }
    }
    // 清空根目录（保留 backups 与恢复前备份），解压 zip。
    for entry in fs::read_dir(root).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if name == "backups" || name.starts_with("pre_restore_") { continue; }
        let p = entry.path();
        if p.is_dir() { fs::remove_dir_all(&p).map_err(|e| format!("清理数据失败: {e}"))?; }
        else { fs::remove_file(&p).map_err(|e| format!("清理数据失败: {e}"))?; }
    }
    let zf = fs::File::open(backup_path).map_err(|e| format!("打开备份失败: {e}"))?;
    let mut archive = zip::ZipArchive::new(zf).map_err(|e| format!("读取备份失败: {e}"))?;
    for i in 0..archive.len() {
        let mut entry = archive.by_index(i).map_err(|e| format!("读取备份项失败: {e}"))?;
        let name = entry.name().to_string();
        let out_path = root.join(name);
        if entry.is_dir() {
            fs::create_dir_all(&out_path).map_err(|e| format!("创建恢复目录失败: {e}"))?;
            continue;
        }
        if let Some(parent) = out_path.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("创建恢复目录失败: {e}"))?;
        }
        let mut f = fs::File::create(&out_path).map_err(|e| format!("创建恢复文件失败: {e}"))?;
        let mut buf = Vec::new();
        entry.read_to_end(&mut buf).map_err(|e| format!("读取备份内容失败: {e}"))?;
        f.write_all(&buf).map_err(|e| format!("写入恢复内容失败: {e}"))?;
    }
    Ok(())
}

/// 从指定 zip 备份恢复数据目录。会先备份当前数据，再清空并解压。
pub fn restore_backup(app: &AppHandle, backup_name: &str) -> Result<(), String> {
    let root = config_dir(app)?;
    let backup_path = root.join("backups").join(safe_backup_name(backup_name));
    restore_backup_from(&root, &backup_path)
}

fn safe_backup_name(name: &str) -> String {
    name.chars().filter(|c| !"\\/:*?\"<>|".contains(*c)).collect()
}

fn copy_dir(src: &Path, dst: &Path) -> Result<(), String> {
    fs::create_dir_all(dst).map_err(|e| format!("创建目录失败: {e}"))?;
    for entry in fs::read_dir(src).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let p = entry.path();
        let target = dst.join(entry.file_name());
        if p.is_dir() { copy_dir(&p, &target)?; }
        else { fs::copy(&p, &target).map_err(|e| format!("复制文件失败: {e}"))?; }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn atomic_write_keeps_backup_and_recovers_corruption() {
        let dir = std::env::temp_dir().join(format!("ct-storage-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir); fs::create_dir_all(&dir).unwrap();
        let path = dir.join("data.json");
        write_json(&path, &vec!["old"], "test").unwrap();
        write_json(&path, &vec!["new"], "test").unwrap();
        fs::write(&path, "{broken").unwrap();
        let recovered: Vec<String> = read_json(&path);
        assert_eq!(recovered, vec!["old"]);
        assert_eq!(serde_json::from_str::<Vec<String>>(&fs::read_to_string(&path).unwrap()).unwrap(), vec!["old"]);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn backup_restore_roundtrips() {
        let dir = std::env::temp_dir().join(format!("ct-backup-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir); fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("characters.json"), "{\"a\":1}").unwrap();
        fs::create_dir_all(dir.join("attachments")).unwrap();
        fs::write(dir.join("attachments").join("img.png"), "hello").unwrap();
        let zip_path = backup_all_dir(&dir).unwrap();
        assert!(zip_path.exists());
        let listed = list_backups_in(&dir).unwrap();
        assert_eq!(listed.len(), 1);
        // 改坏当前数据，再从备份恢复。
        fs::write(dir.join("characters.json"), "{broken").unwrap();
        restore_backup_from(&dir, &zip_path).unwrap();
        assert_eq!(fs::read_to_string(dir.join("characters.json")).unwrap(), "{\"a\":1}");
        assert_eq!(fs::read_to_string(dir.join("attachments").join("img.png")).unwrap(), "hello");
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn installed_dir_is_under_app_data() {
        let dir = installed_data_dir().unwrap();
        assert!(dir.ends_with("data"));
        assert!(dir.to_string_lossy().contains("CharacterTheater"));
    }
}
