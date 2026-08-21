//! 集中式数据迁移与版本化。
//!
//! 数据目录里维护一个 `data_version.json`（单字段 `version`）。程序启动时调用
//! [`run_migrations`]，按当前版本顺序执行尚未跑过的迁移步骤，跑完把版本推进到最新。
//! 每一步都必须**幂等**：即使因为旧逻辑已经做过一次，再跑一遍也不能损坏数据。
//!
//! 历史上迁移逻辑散落在各处（`ensure_providers` 里迁 `deepseek_key.txt`、明文 key，
//! `ensure_example_character` 里的示例 marker）。这里把“需要一次性、按版本推进”的迁移
//! 收拢；仍然幂等的就地逻辑（示例角色 seed、secrets 注水）保留在原处，二者不冲突。

use crate::models::{
    AiProvider, Character, DEEPSEEK_BASE_URL, DEEPSEEK_DEFAULT_MODEL, DEEPSEEK_LEGACY_CHAT_URL,
};
use crate::runtime::AppHandle;
use crate::storage::{data_path, read_json, read_json_checked, write_json};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::Path;

/// 当前数据格式版本。新增迁移步骤时 +1，并在 `run_migrations` 里补对应分支。
pub const CURRENT_DATA_VERSION: u32 = 4;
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
    write_json(
        &data_path(app, VERSION_FILE)?,
        &DataVersion { version },
        "数据版本",
    )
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
            // v2 -> v3：只迁移仍使用官方旧默认值的 DeepSeek 配置；代理和自定义模型保持原样。
            2 => migrate_v2_to_v3(app)?,
            // v3 -> v4：示例角色人设里硬编码的英文语言规则改为跟随对话语言（3.3.1 只改了种子）。
            3 => migrate_v3_to_v4(app)?,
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
    if let Ok(entries) = fs::read_dir(dir) {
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

fn official_deepseek_legacy_default(provider: &AiProvider) -> bool {
    let url = provider.api_url.trim().trim_end_matches('/');
    provider.id == "deepseek"
        && matches!(url, DEEPSEEK_BASE_URL | DEEPSEEK_LEGACY_CHAT_URL)
        && matches!(
            provider.default_model.trim(),
            "deepseek-chat" | "deepseek-reasoner"
        )
}

fn migrate_deepseek_defaults(
    providers: &mut [AiProvider],
    characters: &mut [Character],
) -> (bool, bool) {
    // 空 provider 列表代表旧版尚未生成预设；启动后会生成官方默认配置，因此可迁移旧角色。
    // 一旦存在 provider，则必须明确仍是“官方地址 + 旧默认模型”才迁移，绝不猜测代理或自定义配置。
    let migrate_characters =
        providers.is_empty() || providers.iter().any(official_deepseek_legacy_default);
    let mut characters_changed = false;
    if migrate_characters {
        for character in characters {
            if character.provider_id == "deepseek"
                && matches!(
                    character.model.trim(),
                    "deepseek-chat" | "deepseek-reasoner"
                )
            {
                character.model = DEEPSEEK_DEFAULT_MODEL.into();
                characters_changed = true;
            }
        }
    }

    let mut providers_changed = false;
    for provider in providers {
        if official_deepseek_legacy_default(provider) {
            provider.api_url = DEEPSEEK_BASE_URL.into();
            provider.default_model = DEEPSEEK_DEFAULT_MODEL.into();
            providers_changed = true;
        }
    }
    (providers_changed, characters_changed)
}

/// v2 -> v3：DeepSeek 官方预设改为 base URL + 新默认模型。
///
/// 先写角色、再写 provider：若第二次写入失败，数据版本不会推进，重试会幂等补齐；
/// 新角色模型配旧官方地址仍可请求，因此短暂混合状态也是可用的。
fn migrate_v2_to_v3(app: &AppHandle) -> Result<(), String> {
    let providers_path = data_path(app, "ai_providers.json")?;
    let characters_path = data_path(app, "characters.json")?;
    let mut providers: Vec<AiProvider> = read_json_checked(&providers_path)?;
    let mut characters: Vec<Character> = read_json_checked(&characters_path)?;
    let (providers_changed, characters_changed) =
        migrate_deepseek_defaults(&mut providers, &mut characters);

    if characters_changed {
        write_json(&characters_path, &characters, "角色")?;
    }
    if providers_changed {
        // 保留历史 JSON 中可能仍存在的 key；ensure_providers 随后会把它安全迁入 secrets。
        write_json(&providers_path, &providers, "AI 接口")?;
    }
    Ok(())
}

/// v3 之前的示例角色人设里硬编码了「Talk in English…」。3.3.1 只改了种子文件，而种子只在
/// 首启 seed 一次、不回填已有安装，所以已装机器上的示例角色仍带着这一行，只靠系统提示末尾的
/// `language_tail` 压着。这张表列出全部三条历史原文及其对应的新措辞（跟随对话语言）。
const SEEDED_LANGUAGE_RULE_REWRITES: [(&str, &str); 3] = [
    (
        "- Talk in English, since that's how Peter talks — unless the user writes in another language, then just butcher it Peter-style.",
        "- Write in whatever language the chat is already using; keep the same dumb, over-confident Peter voice in it.",
    ),
    (
        "- Talk in English unless the user writes another language, then answer simply in that language without breaking character.",
        "- Write in whatever language the chat is already using; keep the same plain, procedural Joe voice in it.",
    ),
    (
        "- Talk in English unless the user writes another language, then answer simply without breaking character.",
        "- Write in whatever language the chat is already using; keep the same voice and mannerisms in it.",
    ),
];

/// 把人设里硬编码英文的那一行换成跟随对话语言的措辞。
///
/// 只做**整行逐字匹配**：用户自己改过那一行（多一个字、少一个标点）就原样保留，绝不猜测。
/// 返回 `Some` 仅当确实替换了至少一行，调用方据此决定是否落盘；替换后的新措辞不在匹配表里，
/// 因此重复执行是幂等的。
fn relax_seeded_language_rule(prompt: &str) -> Option<String> {
    let mut changed = false;
    let rewritten = prompt
        .split('\n')
        .map(|line| {
            match SEEDED_LANGUAGE_RULE_REWRITES
                .iter()
                .find(|(old, _)| *old == line)
            {
                Some((_, replacement)) => {
                    changed = true;
                    *replacement
                }
                None => line,
            }
        })
        .collect::<Vec<_>>()
        .join("\n");
    changed.then_some(rewritten)
}

/// v3 -> v4：把已有安装里示例角色人设中硬编码的英文语言规则改为跟随对话语言。
///
/// 只改命中匹配表的那一行，人设其余部分逐字节不动；没有任何角色命中时不写盘。
fn migrate_v3_to_v4(app: &AppHandle) -> Result<(), String> {
    let characters_path = data_path(app, "characters.json")?;
    let mut characters: Vec<Character> = read_json_checked(&characters_path)?;
    let mut changed = false;
    for character in &mut characters {
        if let Some(relaxed) = relax_seeded_language_rule(&character.system_prompt) {
            character.system_prompt = relaxed;
            changed = true;
        }
    }
    if changed {
        write_json(&characters_path, &characters, "角色")?;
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
        const {
            assert!(CURRENT_DATA_VERSION >= 4);
        }
    }

    fn provider(url: &str, model: &str) -> AiProvider {
        AiProvider {
            id: "deepseek".into(),
            name: "DeepSeek".into(),
            api_url: url.into(),
            default_model: model.into(),
            api_key: String::new(),
            enabled: true,
        }
    }

    fn character(id: &str, provider_id: &str, model: &str) -> Character {
        Character {
            id: id.into(),
            name: id.into(),
            avatar: "C".into(),
            greeting: String::new(),
            provider_id: provider_id.into(),
            model: model.into(),
            temperature: 1.0,
            system_prompt: String::new(),
            weights: serde_json::json!({}),
            memory_enabled: true,
            memory_strength: 0.7,
            context_budget: 6000,
        }
    }

    #[test]
    fn deepseek_defaults_migrate_only_for_official_legacy_configuration() {
        let mut providers = vec![provider(DEEPSEEK_LEGACY_CHAT_URL, "deepseek-chat")];
        let mut characters = vec![
            character("legacy", "deepseek", "deepseek-reasoner"),
            character("custom", "deepseek", "my-model"),
            character("other", "openai", "deepseek-chat"),
        ];

        assert_eq!(
            migrate_deepseek_defaults(&mut providers, &mut characters),
            (true, true)
        );
        assert_eq!(providers[0].api_url, DEEPSEEK_BASE_URL);
        assert_eq!(providers[0].default_model, DEEPSEEK_DEFAULT_MODEL);
        assert_eq!(characters[0].model, DEEPSEEK_DEFAULT_MODEL);
        assert_eq!(characters[1].model, "my-model");
        assert_eq!(characters[2].model, "deepseek-chat");
        assert_eq!(
            migrate_deepseek_defaults(&mut providers, &mut characters),
            (false, false)
        );

        for (url, default_model) in [
            ("https://proxy.example/v1/chat/completions", "deepseek-chat"),
            (DEEPSEEK_BASE_URL, "my-deepseek-model"),
        ] {
            let mut custom_providers = vec![provider(url, default_model)];
            let mut custom_characters = vec![character("kept", "deepseek", "deepseek-chat")];
            assert_eq!(
                migrate_deepseek_defaults(&mut custom_providers, &mut custom_characters),
                (false, false)
            );
            assert_eq!(custom_providers[0].api_url, url);
            assert_eq!(custom_providers[0].default_model, default_model);
            assert_eq!(custom_characters[0].model, "deepseek-chat");
        }
    }

    #[test]
    fn v2_to_v3_migrates_once_and_allows_manual_model_rollback() {
        let env = crate::storage::test_env::scoped_data_dir("mig-deepseek-v3");
        let app = crate::runtime::test_app();
        let h = app.handle();
        fs::write(env.dir.join("data_version.json"), "{\"version\":2}").unwrap();
        write_json(
            &env.dir.join("ai_providers.json"),
            &[provider(DEEPSEEK_LEGACY_CHAT_URL, "deepseek-chat")],
            "AI 接口",
        )
        .unwrap();
        write_json(
            &env.dir.join("characters.json"),
            &[
                character("legacy", "deepseek", "deepseek-reasoner"),
                character("custom", "deepseek", "my-model"),
            ],
            "角色",
        )
        .unwrap();

        run_migrations(h).unwrap();

        assert_eq!(read_version(h), CURRENT_DATA_VERSION);
        let providers: Vec<AiProvider> =
            read_json_checked(&env.dir.join("ai_providers.json")).unwrap();
        let mut characters: Vec<Character> =
            read_json_checked(&env.dir.join("characters.json")).unwrap();
        assert_eq!(providers[0].api_url, DEEPSEEK_BASE_URL);
        assert_eq!(providers[0].default_model, DEEPSEEK_DEFAULT_MODEL);
        assert_eq!(characters[0].model, DEEPSEEK_DEFAULT_MODEL);
        assert_eq!(characters[1].model, "my-model");

        characters[0].model = "deepseek-chat".into();
        write_json(&env.dir.join("characters.json"), &characters, "角色").unwrap();
        run_migrations(h).unwrap();
        let rolled_back: Vec<Character> =
            read_json_checked(&env.dir.join("characters.json")).unwrap();
        assert_eq!(
            rolled_back[0].model, "deepseek-chat",
            "版本迁移后允许用户改回旧或自定义模型"
        );
    }

    #[test]
    fn v2_to_v3_advances_without_touching_custom_proxy() {
        let env = crate::storage::test_env::scoped_data_dir("mig-deepseek-proxy");
        let app = crate::runtime::test_app();
        let h = app.handle();
        fs::write(env.dir.join("data_version.json"), "{\"version\":2}").unwrap();
        write_json(
            &env.dir.join("ai_providers.json"),
            &[provider(
                "https://proxy.example/v1/chat/completions",
                "deepseek-chat",
            )],
            "AI 接口",
        )
        .unwrap();
        write_json(
            &env.dir.join("characters.json"),
            &[character("kept", "deepseek", "deepseek-chat")],
            "角色",
        )
        .unwrap();

        run_migrations(h).unwrap();

        assert_eq!(read_version(h), CURRENT_DATA_VERSION);
        let providers: Vec<AiProvider> =
            read_json_checked(&env.dir.join("ai_providers.json")).unwrap();
        let characters: Vec<Character> =
            read_json_checked(&env.dir.join("characters.json")).unwrap();
        assert_eq!(
            providers[0].api_url,
            "https://proxy.example/v1/chat/completions"
        );
        assert_eq!(providers[0].default_model, "deepseek-chat");
        assert_eq!(characters[0].model, "deepseek-chat");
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
        let app = crate::runtime::test_app();
        let h = app.handle();
        // 旧版数据目录：有核心数据文件（非全新安装）、残留 tmp、明文 key 文件，无版本文件。
        fs::write(env.dir.join("ai_providers.json"), "[]").unwrap();
        fs::write(env.dir.join("stale.tmp"), "partial").unwrap();
        fs::write(env.dir.join("deepseek_key.txt"), "sk-legacy-123\n").unwrap();

        run_migrations(h).unwrap();

        assert_eq!(read_version(h), CURRENT_DATA_VERSION, "版本推进到最新");
        assert!(!env.dir.join("stale.tmp").exists(), "v0->v1 清理 tmp 残留");
        assert!(
            !env.dir.join("deepseek_key.txt").exists(),
            "v1->v2 删除明文 key 文件"
        );
        assert_eq!(
            crate::secrets::get_secret(h, "deepseek").as_deref(),
            Some("sk-legacy-123"),
            "key 迁入 secrets 层"
        );
        let dat = fs::read_to_string(env.dir.join("secrets.dat")).unwrap();
        assert!(
            !dat.contains("sk-legacy-123"),
            "落盘的 key 必须混淆，不可明文"
        );

        // 重入：再跑一遍不报错、版本不变、数据无副作用。
        run_migrations(h).unwrap();
        assert_eq!(read_version(h), CURRENT_DATA_VERSION);
        assert_eq!(
            crate::secrets::get_secret(h, "deepseek").as_deref(),
            Some("sk-legacy-123")
        );
    }

    #[test]
    fn fresh_install_skips_history_steps_entirely() {
        let env = crate::storage::test_env::scoped_data_dir("mig-fresh");
        let app = crate::runtime::test_app();
        let h = app.handle();
        // 全新目录（无任何核心数据文件）：即使有 tmp 文件也不该跑历史步骤，直接落最新版本。
        fs::write(env.dir.join("stale.tmp"), "x").unwrap();

        run_migrations(h).unwrap();

        assert_eq!(read_version(h), CURRENT_DATA_VERSION);
        assert!(
            env.dir.join("stale.tmp").exists(),
            "全新安装跳过 v0 清理步骤（证明未逐步迁移）"
        );
    }

    #[test]
    fn recorded_version_resumes_from_midway_not_from_zero() {
        let env = crate::storage::test_env::scoped_data_dir("mig-midway");
        let app = crate::runtime::test_app();
        let h = app.handle();
        // 数据已在 v1：v0 的 tmp 清理不应重跑，只补 v1->v2 的 key 迁移。
        fs::write(env.dir.join("ai_providers.json"), "[]").unwrap();
        fs::write(env.dir.join("data_version.json"), "{\"version\":1}").unwrap();
        fs::write(env.dir.join("stale.tmp"), "partial").unwrap();
        fs::write(env.dir.join("deepseek_key.txt"), "sk-midway").unwrap();

        run_migrations(h).unwrap();

        assert_eq!(read_version(h), CURRENT_DATA_VERSION);
        assert!(
            env.dir.join("stale.tmp").exists(),
            "已跑过的 v0 步骤不重复执行"
        );
        assert!(!env.dir.join("deepseek_key.txt").exists());
        assert_eq!(
            crate::secrets::get_secret(h, "deepseek").as_deref(),
            Some("sk-midway")
        );
    }

    // ---- v3 -> v4：示例角色硬编码英文语言规则的整行替换 ----

    fn seeded_english_line() -> &'static str {
        SEEDED_LANGUAGE_RULE_REWRITES[0].0
    }

    #[test]
    fn seeded_language_rule_is_rewritten_line_for_line() {
        for (old, replacement) in SEEDED_LANGUAGE_RULE_REWRITES {
            let prompt = format!("## RULES\n- Keep replies SHORT.\n{old}\n\nYou are someone.");
            let relaxed = relax_seeded_language_rule(&prompt).expect("历史原文应被替换");
            assert_eq!(
                relaxed,
                format!("## RULES\n- Keep replies SHORT.\n{replacement}\n\nYou are someone.")
            );
            assert!(
                relax_seeded_language_rule(&relaxed).is_none(),
                "替换后再跑一遍应无副作用（幂等）"
            );
        }
    }

    #[test]
    fn user_edited_or_unrelated_prompts_are_left_untouched() {
        let edited = format!("{} 顺便说中文。", seeded_english_line());
        for prompt in [
            String::new(),
            "只有中文人设，没有语言规则。".to_string(),
            edited,
            seeded_english_line().replace("Talk", "Speak"),
        ] {
            assert!(
                relax_seeded_language_rule(&prompt).is_none(),
                "非逐字匹配的人设不得改动：{prompt}"
            );
        }
    }

    #[test]
    fn v3_to_v4_relaxes_seeded_personas_without_touching_custom_ones() {
        let env = crate::storage::test_env::scoped_data_dir("mig-language-v4");
        let app = crate::runtime::test_app();
        let h = app.handle();
        fs::write(env.dir.join("data_version.json"), "{\"version\":3}").unwrap();
        let mut seeded = character("peter", "deepseek", "deepseek-v4-flash");
        seeded.system_prompt =
            format!("## RULES\n{}\n- Keep replies SHORT.", seeded_english_line());
        let mut custom = character("mine", "deepseek", "deepseek-v4-flash");
        custom.system_prompt = "我自己写的人设，一个字都不许动。".to_string();
        write_json(
            &env.dir.join("characters.json"),
            &[seeded, custom.clone()],
            "角色",
        )
        .unwrap();

        run_migrations(h).unwrap();

        assert_eq!(read_version(h), CURRENT_DATA_VERSION);
        let after: Vec<Character> = read_json_checked(&env.dir.join("characters.json")).unwrap();
        assert!(
            !after[0].system_prompt.contains("Talk in English"),
            "示例角色的英文硬编码应被清掉"
        );
        assert!(
            after[0]
                .system_prompt
                .contains(SEEDED_LANGUAGE_RULE_REWRITES[0].1),
            "应换成跟随对话语言的措辞"
        );
        assert!(
            after[0].system_prompt.contains("- Keep replies SHORT."),
            "人设其余行保持原样"
        );
        assert_eq!(after[1].system_prompt, custom.system_prompt);

        // 重入：版本已到最新，再跑一遍不改动任何字节。
        let before_bytes = fs::read(env.dir.join("characters.json")).unwrap();
        run_migrations(h).unwrap();
        assert_eq!(
            fs::read(env.dir.join("characters.json")).unwrap(),
            before_bytes
        );
    }
}
