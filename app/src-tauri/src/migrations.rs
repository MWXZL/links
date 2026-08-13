//! 集中式数据迁移与版本化。
//!
//! 数据目录里维护一个 `data_version.json`（单字段 `version`）。程序启动时调用
//! [`run_migrations`]，按当前版本顺序执行尚未跑过的迁移步骤，跑完把版本推进到最新。
//! 每一步都必须**幂等**：即使因为旧逻辑已经做过一次，再跑一遍也不能损坏数据。
//!
//! 历史上迁移逻辑散落在各处（`ensure_providers` 里迁 `deepseek_key.txt`、明文 key，
//! `ensure_example_character` 里的示例 marker）。这里把“需要一次性、按版本推进”的迁移
//! 收拢；仍然幂等的就地逻辑（示例角色 seed、secrets 注水）保留在原处，二者不冲突。

use crate::storage::{data_path, read_json, write_json};
use crate::AppHandle;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::Path;

/// 当前数据格式版本。新增迁移步骤时 +1，并在 `run_migrations` 里补对应分支。
pub const CURRENT_DATA_VERSION: u32 = 2;
const VERSION_FILE: &str = "data_version.json";

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct DataVersion {
    version: u32,
}

fn read_version(app: &AppHandle) -> u32 {
    data_path(app, VERSION_FILE)
        .map(|p| read_json::<DataVersion>(&p).version)
        .unwrap_or(0)
}

fn write_version(app: &AppHandle, version: u32) -> Result<(), String> {
    write_json(&data_path(app, VERSION_FILE)?, &DataVersion { version }, "数据版本")
}

/// 判断是否为首次启动（全新数据目录，没有任何核心数据文件）。
/// 全新安装直接标记为最新版本，跳过所有历史迁移。
fn is_fresh_install(app: &AppHandle) -> bool {
    for name in ["ai_providers.json", "characters.json", "conversations.json"] {
        if data_path(app, name).map(|p| p.exists()).unwrap_or(false) {
            return false;
        }
    }
    true
}

/// 启动时执行。幂等、可重入：已在最新版本时直接返回。
pub fn run_migrations(app: &AppHandle) -> Result<(), String> {
    // 全新安装：无历史数据，直接落最新版本号。
    if read_version(app) == 0 && is_fresh_install(app) {
        return write_version(app, CURRENT_DATA_VERSION);
    }

    let mut version = read_version(app);
    while version < CURRENT_DATA_VERSION {
        match version {
            // v0 -> v1：把旧的 exe 同级 data 目录里遗留的临时/损坏文件清理干净（历史 bug 残留）。
            0 => migrate_v0_to_v1(app)?,
            // v1 -> v2：迁移遗留 deepseek_key.txt 到 secrets 层（若 ensure_providers 尚未处理）。
            1 => migrate_v1_to_v2(app)?,
            _ => break,
        }
        version += 1;
        write_version(app, version)?;
    }
    Ok(())
}

/// v0 -> v1：清理历史遗留的 `.tmp` 临时文件（早期非原子写盘可能残留）。幂等。
fn migrate_v0_to_v1(app: &AppHandle) -> Result<(), String> {
    let dir = data_path(app, "")?;
    cleanup_tmp_files(&dir);
    Ok(())
}

fn cleanup_tmp_files(dir: &Path) {
    if let Ok(entries) = fs::read_dir(&dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().map(|e| e == "tmp").unwrap_or(false) {
                let _ = fs::remove_file(&path);
            }
        }
    }
}

/// v1 -> v2：把遗留明文 key 文件收敛到 secrets 层。幂等：文件不存在或已迁移则无副作用。
fn migrate_v1_to_v2(app: &AppHandle) -> Result<(), String> {
    let legacy = data_path(app, "deepseek_key.txt")?;
    if let Ok(key) = fs::read_to_string(&legacy) {
        let key = key.trim();
        if !key.is_empty() {
            crate::secrets::set_secret(app, "deepseek", key)?;
        }
        let _ = fs::remove_file(&legacy);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn version_struct_defaults_to_zero() {
        assert_eq!(DataVersion::default().version, 0);
    }
    #[test]
    fn current_version_is_monotonic() {
        assert!(CURRENT_DATA_VERSION >= 2);
    }

    #[test]
    fn tmp_cleanup_targets_the_data_directory() {
        let dir = std::env::temp_dir().join(format!("ct-migration-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let stale = dir.join("write.tmp");
        let keep = dir.join("keep.json");
        fs::write(&stale, "partial").unwrap();
        fs::write(&keep, "{}").unwrap();

        cleanup_tmp_files(&dir);

        assert!(!stale.exists());
        assert!(keep.exists());
        let _ = fs::remove_dir_all(dir);
    }

    // ---- 深度迁移测试：真实 AppHandle 驱动 run_migrations 全链路 ----

    #[test]
    fn legacy_data_runs_full_chain_and_lands_on_latest() {
        let env = crate::storage::test_env::scoped_data_dir("mig-legacy");
        let app = crate::test_app();
        let h = app.handle();
        // 旧版数据目录：有核心数据文件（非全新安装）、残留 tmp、明文 key 文件，无版本文件。
        fs::write(env.dir.join("ai_providers.json"), "[]").unwrap();
        fs::write(env.dir.join("stale.tmp"), "partial").unwrap();
        fs::write(env.dir.join("deepseek_key.txt"), "sk-legacy-123\n").unwrap();

        run_migrations(h).unwrap();

        assert_eq!(read_version(h), CURRENT_DATA_VERSION, "版本推进到最新");
        assert!(!env.dir.join("stale.tmp").exists(), "v0->v1 清理 tmp 残留");
        assert!(!env.dir.join("deepseek_key.txt").exists(), "v1->v2 删除明文 key 文件");
        assert_eq!(
            crate::secrets::get_secret(h, "deepseek").as_deref(),
            Some("sk-legacy-123"),
            "key 迁入 secrets 层"
        );
        let dat = fs::read_to_string(env.dir.join("secrets.dat")).unwrap();
        assert!(!dat.contains("sk-legacy-123"), "落盘的 key 必须混淆，不可明文");

        // 重入：再跑一遍不报错、版本不变、数据无副作用。
        run_migrations(h).unwrap();
        assert_eq!(read_version(h), CURRENT_DATA_VERSION);
        assert_eq!(crate::secrets::get_secret(h, "deepseek").as_deref(), Some("sk-legacy-123"));
    }

    #[test]
    fn fresh_install_skips_history_steps_entirely() {
        let env = crate::storage::test_env::scoped_data_dir("mig-fresh");
        let app = crate::test_app();
        let h = app.handle();
        // 全新目录（无任何核心数据文件）：即使有 tmp 文件也不该跑历史步骤，直接落最新版本。
        fs::write(env.dir.join("stale.tmp"), "x").unwrap();

        run_migrations(h).unwrap();

        assert_eq!(read_version(h), CURRENT_DATA_VERSION);
        assert!(env.dir.join("stale.tmp").exists(), "全新安装跳过 v0 清理步骤（证明未逐步迁移）");
    }

    #[test]
    fn recorded_version_resumes_from_midway_not_from_zero() {
        let env = crate::storage::test_env::scoped_data_dir("mig-midway");
        let app = crate::test_app();
        let h = app.handle();
        // 数据已在 v1：v0 的 tmp 清理不应重跑，只补 v1->v2 的 key 迁移。
        fs::write(env.dir.join("ai_providers.json"), "[]").unwrap();
        fs::write(env.dir.join("data_version.json"), "{\"version\":1}").unwrap();
        fs::write(env.dir.join("stale.tmp"), "partial").unwrap();
        fs::write(env.dir.join("deepseek_key.txt"), "sk-midway").unwrap();

        run_migrations(h).unwrap();

        assert_eq!(read_version(h), CURRENT_DATA_VERSION);
        assert!(env.dir.join("stale.tmp").exists(), "已跑过的 v0 步骤不重复执行");
        assert!(!env.dir.join("deepseek_key.txt").exists());
        assert_eq!(crate::secrets::get_secret(h, "deepseek").as_deref(), Some("sk-midway"));
    }
}
