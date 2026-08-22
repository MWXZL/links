use crate::runtime::AppHandle;
use serde::{de::DeserializeOwned, Serialize};
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use zip::write::SimpleFileOptions;

/// 测试专用数据目录改道：命令层单测把整个数据目录指到独立临时目录，
/// 同时让进程被视作便携模式（secrets 落文件、绝不写系统凭据管理器）。
/// 通过内部互斥锁把使用改道的测试串行化，Drop 时还原并清理目录。
/// 整个模块仅在测试编译存在，发布构建行为不变。
#[cfg(test)]
pub(crate) mod test_env {
    use std::path::PathBuf;
    use std::sync::{Mutex, MutexGuard};

    static OVERRIDE: Mutex<Option<PathBuf>> = Mutex::new(None);
    static SERIAL: Mutex<()> = Mutex::new(());

    pub(crate) fn current() -> Option<PathBuf> {
        OVERRIDE.lock().unwrap_or_else(|p| p.into_inner()).clone()
    }

    pub(crate) struct DataDirGuard {
        _serial: MutexGuard<'static, ()>,
        pub(crate) dir: PathBuf,
    }

    pub(crate) fn scoped_data_dir(tag: &str) -> DataDirGuard {
        let serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
        let dir = std::env::temp_dir().join(format!("ct-cmd-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("创建测试数据目录失败");
        *OVERRIDE.lock().unwrap_or_else(|p| p.into_inner()) = Some(dir.clone());
        DataDirGuard {
            _serial: serial,
            dir,
        }
    }

    impl Drop for DataDirGuard {
        fn drop(&mut self) {
            *OVERRIDE.lock().unwrap_or_else(|p| p.into_inner()) = None;
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }
}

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
    #[cfg(test)]
    if test_env::current().is_some() {
        return true;
    }
    portable_data_dir().is_some()
}

/// 正式（已安装）模式的数据目录：操作系统标准应用数据目录 / CharacterTheater / data。
fn installed_data_dir() -> Result<PathBuf, String> {
    let base = dirs::data_dir().ok_or("无法定位系统应用数据目录")?;
    Ok(base.join("CharacterTheater").join("data"))
}

pub fn config_dir(_app: &AppHandle) -> Result<PathBuf, String> {
    #[cfg(test)]
    if let Some(dir) = test_env::current() {
        fs::create_dir_all(&dir).map_err(|e| format!("创建数据目录失败: {e}"))?;
        return Ok(dir);
    }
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
    fs::rename(&tmp, path)
        .or_else(|_| {
            fs::copy(&tmp, path)?;
            fs::remove_file(&tmp)
        })
        .map_err(|e| format!("替换数据文件失败: {e}"))
}

pub fn read_json<T: DeserializeOwned + Default>(path: &Path) -> T {
    if !path.exists() {
        return T::default();
    }
    if let Ok(text) = fs::read_to_string(path) {
        if let Ok(value) = serde_json::from_str(&text) {
            return value;
        }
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

/// 读-改-写路径专用：文件存在但**读取**失败（被占用/权限）时必须报错，
/// 防止拿空默认值整体回写、把文件里其他记录一次性抹掉（backup 也会被滚动覆盖）。
/// 文件不存在返回默认值；解析失败沿用 read_json 的备份恢复与 corrupt 轮换逻辑。
pub fn read_json_checked<T: DeserializeOwned + Default>(path: &Path) -> Result<T, String> {
    if !path.exists() {
        return Ok(T::default());
    }
    match fs::read_to_string(path) {
        Ok(text) => match serde_json::from_str(&text) {
            Ok(value) => Ok(value),
            Err(_) => Ok(read_json(path)),
        },
        Err(e) => Err(format!(
            "读取数据文件失败（可能被其他程序占用，请稍后重试）：{e}"
        )),
    }
}

pub fn write_json<T: Serialize + ?Sized>(
    path: &Path,
    value: &T,
    label: &str,
) -> Result<(), String> {
    let text =
        serde_json::to_string_pretty(value).map_err(|e| format!("序列化{label}失败: {e}"))?;
    atomic_write(path, &text).map_err(|e| format!("保存{label}失败: {e}"))
}

pub fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64
}

/// 核心备份：把 root 数据目录打包成 zip 到 root/backups/，返回 zip 路径。
fn backup_all_dir(root: &Path) -> Result<std::path::PathBuf, String> {
    let backups = root.join("backups");
    fs::create_dir_all(&backups).map_err(|e| format!("创建备份目录失败: {e}"))?;
    let stamp = now();
    let zip_path = backups.join(format!("Links_备份_{stamp}.zip"));
    let file = fs::File::create(&zip_path).map_err(|e| format!("创建备份文件失败: {e}"))?;
    let mut zip = zip::ZipWriter::new(file);
    let options = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
    let mut sources: Vec<PathBuf> = Vec::new();
    collect_files(root, &mut sources)?;
    for src in sources {
        let rel = src.strip_prefix(root).map_err(|e| e.to_string())?;
        let rel_str = rel.to_string_lossy().replace('\\', "/");
        // 跳过备份目录与恢复前快照，避免备份体积滚雪球。
        if rel_str.starts_with("backups/") || rel_str.starts_with("pre_restore_") {
            continue;
        }
        // 备份是给用户迁移/分享的工件，绝不把混淆存储的 API Key 打进去。
        if rel_str == "secrets.dat" {
            continue;
        }
        let mut f = fs::File::open(&src).map_err(|e| format!("读取备份源失败: {e}"))?;
        zip.start_file(rel_str, options)
            .map_err(|e| format!("写入 zip 目录项失败: {e}"))?;
        let mut buf = Vec::new();
        f.read_to_end(&mut buf)
            .map_err(|e| format!("读取备份源失败: {e}"))?;
        zip.write_all(&buf)
            .map_err(|e| format!("写入备份内容失败: {e}"))?;
    }
    zip.finish().map_err(|e| format!("完成备份失败: {e}"))?;
    Ok(zip_path)
}

fn collect_files(dir: &Path, out: &mut Vec<PathBuf>) -> Result<(), String> {
    for entry in fs::read_dir(dir).map_err(|e| format!("读取备份目录失败: {e}"))? {
        let entry = entry.map_err(|e| e.to_string())?;
        let p = entry.path();
        if p.is_dir() {
            collect_files(&p, out)?;
        } else {
            out.push(p);
        }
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
    if !backups.exists() {
        return Ok(Vec::new());
    }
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

/// 核心：从指定 zip 备份恢复 root 数据目录。
/// 顺序是「先完整读取并校验 zip → 快照当前数据 → 清空 → 写入」：
/// 任何解析/校验失败都发生在动数据之前，坏 zip 不会清空现有数据；
/// 条目路径必须通过 `enclosed_name` 防 Zip Slip（`../`、绝对路径一律拒绝）。
/// API Key 不属于备份内容；恢复时保留当前 `secrets.dat`，并忽略 zip 中伪造的同名条目。
fn restore_backup_from(root: &Path, backup_path: &Path) -> Result<(), String> {
    if !backup_path.exists() {
        return Err("找不到指定备份文件".into());
    }
    let zf = fs::File::open(backup_path).map_err(|e| format!("打开备份失败: {e}"))?;
    let mut archive =
        zip::ZipArchive::new(zf).map_err(|e| format!("读取备份失败（文件可能已损坏）: {e}"))?;
    let mut entries: Vec<(PathBuf, bool, Vec<u8>)> = Vec::new();
    for i in 0..archive.len() {
        let mut entry = archive
            .by_index(i)
            .map_err(|e| format!("读取备份项失败: {e}"))?;
        let rel = entry
            .enclosed_name()
            .ok_or_else(|| format!("备份包含非法路径条目，已拒绝恢复：{}", entry.name()))?
            .to_path_buf();
        if is_secrets_file(&rel) {
            continue;
        }
        let is_dir = entry.is_dir();
        let mut buf = Vec::new();
        if !is_dir {
            entry
                .read_to_end(&mut buf)
                .map_err(|e| format!("读取备份内容失败（文件可能已损坏）: {e}"))?;
        }
        entries.push((rel, is_dir, buf));
    }
    // zip 校验通过后才动数据：先快照当前数据到 pre_restore_*。
    let pre = root.join(format!("pre_restore_{}", now()));
    fs::create_dir_all(&pre).map_err(|e| format!("创建恢复前备份失败: {e}"))?;
    for entry in fs::read_dir(root).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if name == "backups" || name.starts_with("pre_restore_") {
            continue;
        }
        let dst = pre.join(&name);
        if entry.path().is_dir() {
            copy_dir(&entry.path(), &dst)?;
        } else {
            fs::copy(entry.path(), &dst).map_err(|e| format!("备份当前数据失败: {e}"))?;
        }
    }
    // 清空根目录（保留 backups 与恢复前快照），写入已校验的内容。
    for entry in fs::read_dir(root).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if name == "backups"
            || name.starts_with("pre_restore_")
            || name.eq_ignore_ascii_case("secrets.dat")
        {
            continue;
        }
        let p = entry.path();
        if p.is_dir() {
            fs::remove_dir_all(&p).map_err(|e| format!("清理数据失败: {e}"))?;
        } else {
            fs::remove_file(&p).map_err(|e| format!("清理数据失败: {e}"))?;
        }
    }
    for (rel, is_dir, buf) in entries {
        let out_path = root.join(&rel);
        if is_dir {
            fs::create_dir_all(&out_path).map_err(|e| format!("创建恢复目录失败: {e}"))?;
            continue;
        }
        if let Some(parent) = out_path.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("创建恢复目录失败: {e}"))?;
        }
        fs::write(&out_path, &buf).map_err(|e| format!("写入恢复内容失败: {e}"))?;
    }
    prune_pre_restore(root);
    Ok(())
}

fn is_secrets_file(path: &Path) -> bool {
    path.components().count() == 1
        && path
            .file_name()
            .map(|name| name.to_string_lossy().eq_ignore_ascii_case("secrets.dat"))
            .unwrap_or(false)
}

/// 从指定 zip 备份恢复数据目录。会先备份当前数据，再清空并解压。
pub fn restore_backup(app: &AppHandle, backup_name: &str) -> Result<(), String> {
    let root = config_dir(app)?;
    let backup_path = root.join("backups").join(safe_backup_name(backup_name));
    restore_backup_from(&root, &backup_path)
}

fn safe_backup_name(name: &str) -> String {
    name.chars()
        .filter(|c| !"\\/:*?\"<>|".contains(*c))
        .collect()
}

fn copy_dir(src: &Path, dst: &Path) -> Result<(), String> {
    fs::create_dir_all(dst).map_err(|e| format!("创建目录失败: {e}"))?;
    for entry in fs::read_dir(src).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let p = entry.path();
        let target = dst.join(entry.file_name());
        if p.is_dir() {
            copy_dir(&p, &target)?;
        } else {
            fs::copy(&p, &target).map_err(|e| format!("复制文件失败: {e}"))?;
        }
    }
    Ok(())
}

/// 恢复成功后只保留最近 3 个 pre_restore_* 快照，防止磁盘占用无限增长。
fn prune_pre_restore(root: &Path) {
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    let mut snaps: Vec<PathBuf> = entries
        .filter_map(|e| e.ok())
        .map(|e| e.path())
        .filter(|p| {
            p.is_dir()
                && p.file_name()
                    .map(|n| n.to_string_lossy().starts_with("pre_restore_"))
                    .unwrap_or(false)
        })
        .collect();
    snaps.sort();
    while snaps.len() > 3 {
        let oldest = snaps.remove(0);
        let _ = fs::remove_dir_all(oldest);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn atomic_write_keeps_backup_and_recovers_corruption() {
        let dir = std::env::temp_dir().join(format!("ct-storage-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("data.json");
        write_json(&path, &vec!["old"], "test").unwrap();
        write_json(&path, &vec!["new"], "test").unwrap();
        fs::write(&path, "{broken").unwrap();
        let recovered: Vec<String> = read_json(&path);
        assert_eq!(recovered, vec!["old"]);
        assert_eq!(
            serde_json::from_str::<Vec<String>>(&fs::read_to_string(&path).unwrap()).unwrap(),
            vec!["old"]
        );
        let _ = fs::remove_dir_all(dir);
    }

    /// `read_json_checked` 存在的唯一理由是：文件**在**、但读不出来（被别的程序占用、
    /// 权限没了）时必须报错，而不是拿默认值继续。读-改-写路径上拿到默认值等于把这个
    /// 文件里其他记录整体写没，而同一次写入还会把 `.backup.json` 一起滚掉——两份同时消失。
    /// 制造「`exists()` 为真、`read_to_string` 失败」的办法是拿一个同名**目录**顶替文件
    /// （Windows 上 `File::open` 开目录直接被拒，类 Unix 上读会 EISDIR），跨平台且不需要文件锁。
    /// 三条路一起押：不存在→默认值（首次运行走这条）、读不出来→报错、内容坏掉→用备份恢复。
    /// 中间那条 2026-08-22 量过：换成「读不出来也退回默认值」，此前 139 项测试全绿。
    #[test]
    fn read_json_checked_refuses_to_fall_back_to_defaults_when_unreadable() {
        let dir = std::env::temp_dir().join(format!("ct-rjc-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        let fresh: Result<Vec<String>, String> = read_json_checked(&dir.join("missing.json"));
        assert_eq!(
            fresh.expect("文件不存在是首次运行的正常情形"),
            Vec::<String>::new()
        );

        let blocked = dir.join("conversations.json");
        fs::create_dir_all(&blocked).unwrap();
        assert!(blocked.exists(), "顶替物必须让 exists() 为真");
        let unreadable: Result<std::collections::HashMap<String, Vec<String>>, String> =
            read_json_checked(&blocked);
        assert!(
            unreadable.is_err(),
            "文件在但读不出来时必须报错，不许拿默认值回写"
        );

        let corrupt = dir.join("data.json");
        write_json(&corrupt, &vec!["旧的".to_string()], "t").unwrap();
        write_json(&corrupt, &vec!["新的".to_string()], "t").unwrap();
        fs::write(&corrupt, "{坏了").unwrap();
        let recovered: Result<Vec<String>, String> = read_json_checked(&corrupt);
        assert_eq!(
            recovered.expect("内容坏掉是另一回事：那一路有 .backup.json 兜底"),
            vec!["旧的".to_string()]
        );

        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn backup_restore_roundtrips() {
        let dir = std::env::temp_dir().join(format!("ct-backup-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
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
        assert_eq!(
            fs::read_to_string(dir.join("characters.json")).unwrap(),
            "{\"a\":1}"
        );
        assert_eq!(
            fs::read_to_string(dir.join("attachments").join("img.png")).unwrap(),
            "hello"
        );
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn backup_excludes_secrets_and_snapshots() {
        let dir = std::env::temp_dir().join(format!("ct-bexcl-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("characters.json"), "{}").unwrap();
        fs::write(dir.join("secrets.dat"), "obfuscated-keys").unwrap();
        fs::create_dir_all(dir.join("pre_restore_1")).unwrap();
        fs::write(dir.join("pre_restore_1").join("old.json"), "{}").unwrap();
        let zip_path = backup_all_dir(&dir).unwrap();
        let mut archive = zip::ZipArchive::new(fs::File::open(&zip_path).unwrap()).unwrap();
        let names: Vec<String> = (0..archive.len())
            .map(|i| archive.by_index(i).unwrap().name().to_string())
            .collect();
        assert!(names.iter().any(|n| n == "characters.json"));
        assert!(
            !names.iter().any(|n| n.contains("secrets.dat")),
            "API Key 不入备份包: {names:?}"
        );
        assert!(
            !names.iter().any(|n| n.contains("pre_restore_")),
            "恢复快照不入备份包: {names:?}"
        );
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn restore_preserves_current_secrets_and_ignores_archive_secrets() {
        let dir = std::env::temp_dir().join(format!("ct-rsecret-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("backups")).unwrap();
        fs::write(dir.join("characters.json"), "{\"current\":true}").unwrap();
        fs::write(dir.join("secrets.dat"), "current-obfuscated-keys").unwrap();
        let zip_path = dir.join("backups").join("restore.zip");
        {
            let f = fs::File::create(&zip_path).unwrap();
            let mut zw = zip::ZipWriter::new(f);
            let opts = SimpleFileOptions::default();
            zw.start_file("characters.json", opts).unwrap();
            zw.write_all(b"{\"restored\":true}").unwrap();
            zw.start_file("SECRETS.DAT", opts).unwrap();
            zw.write_all(b"archive-must-not-replace-current").unwrap();
            zw.finish().unwrap();
        }

        restore_backup_from(&dir, &zip_path).unwrap();
        assert_eq!(
            fs::read_to_string(dir.join("characters.json")).unwrap(),
            "{\"restored\":true}"
        );
        assert_eq!(
            fs::read_to_string(dir.join("secrets.dat")).unwrap(),
            "current-obfuscated-keys"
        );
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn restore_rejects_bad_zip_and_zip_slip_without_touching_data() {
        let dir = std::env::temp_dir().join(format!("ct-rslip-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("characters.json"), "{\"keep\":true}").unwrap();
        // 坏 zip：解析失败必须发生在清空数据之前。
        let bad = dir.join("bad.zip");
        fs::write(&bad, "not a zip at all").unwrap();
        assert!(restore_backup_from(&dir, &bad).is_err());
        assert_eq!(
            fs::read_to_string(dir.join("characters.json")).unwrap(),
            "{\"keep\":true}",
            "坏 zip 不得清空数据"
        );
        // Zip Slip：包含 ../ 条目的 zip 必须被拒绝，且数据原样保留。
        let evil = dir.join("evil.zip");
        {
            let f = fs::File::create(&evil).unwrap();
            let mut zw = zip::ZipWriter::new(f);
            let opts = SimpleFileOptions::default();
            zw.start_file("../escaped.txt", opts).unwrap();
            zw.write_all(b"pwned").unwrap();
            zw.finish().unwrap();
        }
        let err = restore_backup_from(&dir, &evil).unwrap_err();
        assert!(err.contains("非法路径"), "错误应说明原因: {err}");
        assert_eq!(
            fs::read_to_string(dir.join("characters.json")).unwrap(),
            "{\"keep\":true}"
        );
        assert!(
            !dir.parent().unwrap().join("escaped.txt").exists(),
            "禁止越界写文件"
        );
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn installed_dir_is_under_app_data() {
        let dir = installed_data_dir().unwrap();
        assert!(dir.ends_with("data"));
        assert!(dir.to_string_lossy().contains("CharacterTheater"));
    }
}
