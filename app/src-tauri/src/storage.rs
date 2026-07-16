use serde::{de::DeserializeOwned, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use tauri::AppHandle;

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
    fn installed_dir_is_under_app_data() {
        let dir = installed_data_dir().unwrap();
        assert!(dir.ends_with("data"));
        assert!(dir.to_string_lossy().contains("CharacterTheater"));
    }
}
