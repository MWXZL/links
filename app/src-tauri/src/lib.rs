// 测试编译下 run()（命令注册处）被门控，未被测试直接调用的命令会报 dead_code；
// 正常构建不受影响，仍完整检查死代码。
#![cfg_attr(test, allow(dead_code))]

mod ai;
mod intelligence;
mod migrations;
mod models;
mod runtime;
mod secrets;
mod storage;

use ai::{
    complete_once, complete_once_reporting, fetch_embeddings, stream_completion, test_connection,
    AppState, Completion,
};
use base64::Engine as _;
use intelligence::*;
use models::*;
use runtime::AppHandle;
use std::collections::{HashMap, HashSet};
use std::fs;
use storage::*;
use tauri::State;

const EXAMPLE_CHARACTERS_JSON: &str = include_str!("../../characters/examples.json");
const EXAMPLE_SEED_MARKER: &str = "example_characters_v4.seeded";
const RETIRED_EXAMPLE_IDS: &[&str] = &["example-zhao-tiezui", "example-xiaoman"];
fn path(app: &AppHandle, name: &str) -> Result<std::path::PathBuf, String> {
    data_path(app, name)
}

fn default_providers() -> Vec<AiProvider> {
    vec![
        AiProvider {
            id: "deepseek".into(),
            name: "DeepSeek".into(),
            api_url: DEEPSEEK_BASE_URL.into(),
            default_model: DEEPSEEK_DEFAULT_MODEL.into(),
            api_key: String::new(),
            enabled: true,
        },
        AiProvider {
            id: "openai".into(),
            name: "OpenAI".into(),
            api_url: "https://api.openai.com/v1/chat/completions".into(),
            default_model: "gpt-4o-mini".into(),
            api_key: String::new(),
            enabled: true,
        },
        AiProvider {
            id: "gemini".into(),
            name: "Gemini 兼容接口".into(),
            api_url: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions"
                .into(),
            default_model: "gemini-2.0-flash".into(),
            api_key: String::new(),
            enabled: true,
        },
        AiProvider {
            id: "moonshot".into(),
            name: "Kimi / Moonshot".into(),
            api_url: "https://api.moonshot.cn/v1/chat/completions".into(),
            default_model: "moonshot-v1-8k".into(),
            api_key: String::new(),
            enabled: true,
        },
        AiProvider {
            id: "qwen".into(),
            name: "通义千问 / DashScope".into(),
            api_url: "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions".into(),
            default_model: "qwen-plus".into(),
            api_key: String::new(),
            enabled: true,
        },
        AiProvider {
            id: "siliconflow".into(),
            name: "SiliconFlow".into(),
            api_url: "https://api.siliconflow.cn/v1/chat/completions".into(),
            default_model: "deepseek-ai/DeepSeek-V3".into(),
            api_key: String::new(),
            enabled: true,
        },
        AiProvider {
            id: "custom".into(),
            name: "自定义兼容接口".into(),
            api_url: String::new(),
            default_model: String::new(),
            api_key: String::new(),
            enabled: false,
        },
    ]
}

/// 把 provider 列表写回 JSON——key 一律清空，绝不明文落盘（真正的 key 在 secrets 层）。
fn write_providers_json(app: &AppHandle, list: &[AiProvider]) -> Result<(), String> {
    let sanitized: Vec<AiProvider> = list
        .iter()
        .map(|p| AiProvider {
            api_key: String::new(),
            ..p.clone()
        })
        .collect();
    write_json(&path(app, "ai_providers.json")?, &sanitized, "AI 接口")
}
fn ensure_providers(app: &AppHandle) -> Result<Vec<AiProvider>, String> {
    let p = path(app, "ai_providers.json")?;
    let mut providers: Vec<AiProvider> = read_json_checked(&p)?;
    let mut json_dirty = false;
    if providers.is_empty() {
        providers = default_providers();
        let legacy = path(app, "deepseek_key.txt")?;
        if let Ok(key) = fs::read_to_string(&legacy) {
            let key = key.trim();
            if !key.is_empty() {
                secrets::set_secret(app, "deepseek", key)?;
                let _ = fs::remove_file(&legacy);
            }
        }
        json_dirty = true;
    }
    // 迁移：若 JSON 里仍有历史明文 key，移入 secrets 并清空 JSON 字段。
    for prov in providers.iter_mut() {
        if !prov.api_key.trim().is_empty() {
            secrets::set_secret(app, &prov.id, prov.api_key.trim())?;
            prov.api_key = String::new();
            json_dirty = true;
        }
    }
    if json_dirty {
        write_providers_json(app, &providers)?;
    }
    // 从 secrets 层注水 key（内存中使用，不落 JSON）。
    for prov in providers.iter_mut() {
        if let Some(k) = secrets::get_secret(app, &prov.id) {
            prov.api_key = k;
        }
    }
    Ok(providers)
}
fn provider_views(list: Vec<AiProvider>) -> Vec<AiProviderView> {
    list.into_iter()
        .map(|p| AiProviderView {
            id: p.id,
            name: p.name,
            api_url: p.api_url,
            default_model: p.default_model,
            enabled: p.enabled,
            has_api_key: !p.api_key.trim().is_empty(),
        })
        .collect()
}
fn configured_provider(app: &AppHandle, id: &str) -> Result<AiProvider, String> {
    let p = ensure_providers(app)?
        .into_iter()
        .find(|x| x.id == id)
        .ok_or_else(|| format!("找不到 AI 接口：{id}"))?;
    if !p.enabled {
        return Err(format!("AI 接口「{}」已停用", p.name));
    }
    if p.api_url.trim().is_empty() {
        return Err(format!("AI 接口「{}」没有配置请求地址", p.name));
    }
    if p.api_key.trim().is_empty()
        && !p.api_url.contains("localhost")
        && !p.api_url.contains("127.0.0.1")
    {
        return Err(format!("AI 接口「{}」还没有配置 API Key", p.name));
    }
    Ok(p)
}

fn ensure_example_character(app: &AppHandle) -> Result<(), String> {
    let marker = path(app, EXAMPLE_SEED_MARKER)?;
    if marker.exists() {
        return Ok(());
    }
    let p = path(app, "characters.json")?;
    let mut list: Vec<Character> = read_json(&p);
    let before = list.len();
    list.retain(|c| !RETIRED_EXAMPLE_IDS.contains(&c.id.as_str()));
    let mut changed = list.len() != before;
    let examples: Vec<Character> = serde_json::from_str(EXAMPLE_CHARACTERS_JSON)
        .map_err(|e| format!("读取示例角色失败: {e}"))?;
    for ex in examples {
        if !list.iter().any(|c| c.id == ex.id) {
            list.push(ex);
            changed = true;
        }
    }
    if changed {
        write_json(&p, &list, "角色")?;
    }
    for legacy in [
        "example_characters_v2.seeded",
        "example_characters_v3.seeded",
    ] {
        let legacy_path = path(app, legacy)?;
        if legacy_path.exists() {
            let _ = fs::remove_file(legacy_path);
        }
    }
    fs::write(marker, "seeded once").map_err(|e| format!("写入示例标记失败: {e}"))
}
fn read_characters(app: &AppHandle) -> Result<Vec<Character>, String> {
    ensure_example_character(app)?;
    read_json_checked(&path(app, "characters.json")?)
}
fn write_characters(app: &AppHandle, v: &[Character]) -> Result<(), String> {
    write_json(&path(app, "characters.json")?, v, "角色")
}
fn load_character(app: &AppHandle, id: &str) -> Result<Character, String> {
    read_characters(app)?
        .into_iter()
        .find(|c| c.id == id)
        .ok_or_else(|| format!("找不到角色：{id}"))
}

#[tauri::command]
fn list_characters(app: AppHandle) -> Result<Vec<Character>, String> {
    read_characters(&app)
}
#[tauri::command]
fn save_character(app: AppHandle, mut character: Character) -> Result<Vec<Character>, String> {
    if character.name.trim().is_empty() {
        return Err("角色名称不能为空".into());
    }
    if character.provider_id.trim().is_empty() {
        character.provider_id = default_provider_id();
    }
    if character.model.trim().is_empty() {
        character.model = configured_provider(&app, &character.provider_id)
            .map(|p| p.default_model)
            .unwrap_or_default();
    }
    character.temperature = character.temperature.clamp(0.0, 2.0);
    character.memory_strength = character.memory_strength.clamp(0.0, 1.0);
    character.context_budget = character.context_budget.clamp(1000, 128000);
    let mut list = read_characters(&app)?;
    if let Some(x) = list.iter_mut().find(|x| x.id == character.id) {
        *x = character
    } else {
        list.push(character)
    }
    write_characters(&app, &list)?;
    Ok(list)
}
#[tauri::command]
fn delete_character(app: AppHandle, id: String) -> Result<Vec<Character>, String> {
    let mut list = read_characters(&app)?;
    list.retain(|c| c.id != id);
    write_characters(&app, &list)?;
    let cp = path(&app, "conversations.json")?;
    let mut conv: HashMap<String, Vec<ChatMessage>> = read_json_checked(&cp)?;
    conv.remove(&id);
    write_json(&cp, &conv, "对话")?;

    // 移出群成员；不足两人的群已违反保存不变式，直接清理其全部群数据，
    // 避免侧栏留下永远无法继续聊天或保存修复的幽灵群。
    let gp = path(&app, "groups.json")?;
    let mut groups: Vec<GroupChat> = read_json_checked(&gp)?;
    let affected_groups: HashSet<String> = groups
        .iter()
        .filter(|g| g.member_ids.iter().any(|member| member == &id))
        .map(|g| g.id.clone())
        .collect();
    let mut groups_dirty = false;
    for g in groups.iter_mut() {
        let before = g.member_ids.len();
        g.member_ids.retain(|m| m != &id);
        if g.member_ids.len() != before {
            groups_dirty = true;
        }
    }
    let removed_groups: HashSet<String> = groups
        .iter()
        .filter(|g| g.member_ids.len() < 2)
        .map(|g| g.id.clone())
        .collect();
    if !removed_groups.is_empty() {
        groups.retain(|g| !removed_groups.contains(&g.id));
        groups_dirty = true;
    }
    if groups_dirty {
        write_json(&gp, &groups, "群聊")?;
    }

    if !removed_groups.is_empty() {
        let hp = path(&app, "group_conversations.json")?;
        let mut histories: HashMap<String, Vec<GroupMessage>> = read_json_checked(&hp)?;
        histories.retain(|gid, _| !removed_groups.contains(gid));
        write_json(&hp, &histories, "群聊对话")?;
    }
    // 删除角色后，幸存群仍保留聊天历史，但该角色作为 speaker 的主线/分支摘要
    // 已失效；移除它们，避免下次换角色时把旧摘要误注入上下文。
    if !affected_groups.is_empty() {
        let gsp = path(&app, "group_summaries.json")?;
        let mut group_summaries: HashMap<String, ConversationSummary> = read_json_checked(&gsp)?;
        let before = group_summaries.len();
        group_summaries.retain(|key, _| {
            !affected_groups.iter().any(|gid| {
                if removed_groups.contains(gid) {
                    key.starts_with(&format!("{gid}:"))
                        || key.starts_with(&branch_scope_summary_prefix(&format!("g:{gid}")))
                } else {
                    key == &format!("{gid}:{id}")
                        || (key.starts_with(&branch_scope_summary_prefix(&format!("g:{gid}")))
                            && key.ends_with(&format!(":{id}")))
                }
            })
        });
        if group_summaries.len() != before {
            write_json(&gsp, &group_summaries, "群聊摘要")?;
        }
    }
    let mut mems = read_memories(&app)?;
    let before = mems.len();
    mems.retain(|m| {
        m.character_id.as_deref() != Some(&id)
            && m.group_id
                .as_ref()
                .map(|gid| !removed_groups.contains(gid))
                .unwrap_or(true)
    });
    if mems.len() != before {
        save_memories(&app, &mems)?;
    }
    let mut docs = read_docs(&app)?;
    let dbefore = docs.len();
    docs.retain(|d| d.character_id != id);
    let mut chunks = read_chunks(&app)?;
    let cbefore = chunks.len();
    chunks.retain(|c| c.character_id != id);
    if docs.len() != dbefore || chunks.len() != cbefore {
        write_json(&path(&app, "knowledge_documents.json")?, &docs, "资料文档")?;
        write_chunks(&app, &chunks)?;
    }
    let sp = summary_path(&app)?;
    let mut summaries: HashMap<String, ConversationSummary> = read_json_checked(&sp)?;
    let summary_prefix = branch_scope_summary_prefix(&format!("d:{id}"));
    let before = summaries.len();
    summaries.retain(|k, _| k != &id && !k.starts_with(&summary_prefix));
    if summaries.len() != before {
        write_json(&sp, &summaries, "对话摘要")?;
    }
    let bp = path(&app, "branches.json")?;
    let mut branches: HashMap<String, Vec<Branch>> = read_json_checked(&bp)?;
    let mut branches_dirty = branches.remove(&format!("d:{id}")).is_some();
    for gid in &removed_groups {
        branches_dirty |= branches.remove(&format!("g:{gid}")).is_some();
    }
    if branches_dirty {
        write_json(&bp, &branches, "会话分支")?;
    }
    Ok(list)
}
const CHARACTER_CARD_VERSION: u32 = 1;
fn character_card_version() -> u32 {
    CHARACTER_CARD_VERSION
}

#[derive(serde::Serialize, serde::Deserialize)]
struct CharacterCard {
    #[serde(default = "character_card_version")]
    version: u32,
    character: Character,
    #[serde(default)]
    memories: Vec<Memory>,
}

#[derive(serde::Deserialize)]
#[serde(untagged)]
enum CharacterCardInput {
    Card(CharacterCard),
    Legacy(Character),
}
#[tauri::command]
fn export_character_card(app: AppHandle, character_id: String) -> Result<String, String> {
    let character = load_character(&app, &character_id)?;
    let memories = read_memories(&app)?
        .into_iter()
        .filter(|m| m.character_id.as_deref() == Some(&character_id) && m.group_id.is_none())
        .collect();
    let card = CharacterCard {
        version: CHARACTER_CARD_VERSION,
        character,
        memories,
    };
    let dir = config_dir(&app)?.join("exports");
    fs::create_dir_all(&dir).map_err(|e| format!("创建导出目录失败: {e}"))?;
    let file = dir.join(format!("角色卡_{}.json", safe_name(&card.character.name)));
    let json = serde_json::to_string_pretty(&card).map_err(|e| format!("序列化角色卡失败: {e}"))?;
    fs::write(&file, json).map_err(|e| format!("导出角色卡失败: {e}"))?;
    Ok(file.to_string_lossy().into_owned())
}
#[tauri::command]
fn import_character_card(app: AppHandle, json: String) -> Result<Vec<Character>, String> {
    let (card_version, mut character, memories) =
        match serde_json::from_str::<CharacterCardInput>(&json)
            .map_err(|e| format!("角色卡不是有效的 JSON：{e}"))?
        {
            CharacterCardInput::Card(card) => (card.version, card.character, card.memories),
            CharacterCardInput::Legacy(character) => (0, character, Vec::new()),
        };
    if card_version > CHARACTER_CARD_VERSION {
        return Err(format!("角色卡版本 {card_version} 高于当前支持的版本 {CHARACTER_CARD_VERSION}，请升级应用后再导入"));
    }
    if character.name.trim().is_empty() {
        return Err("角色卡缺少名字".into());
    }
    if character.provider_id.trim().is_empty() {
        character.provider_id = default_provider_id();
    }
    if character.model.trim().is_empty() {
        character.model = configured_provider(&app, &character.provider_id)
            .map(|p| p.default_model)
            .unwrap_or_default();
    }
    character.temperature = character.temperature.clamp(0.0, 2.0);
    character.memory_strength = character.memory_strength.clamp(0.0, 1.0);
    character.context_budget = character.context_budget.clamp(1000, 128000);
    let mut list = read_characters(&app)?;
    let taken: HashSet<String> = list.iter().map(|x| x.name.clone()).collect();
    if taken.contains(&character.name) {
        character.name = format!("{}（导入）", character.name);
    }
    let stamp = now();
    let ids: HashSet<String> = list.iter().map(|x| x.id.clone()).collect();
    let mut serial = 0;
    let mut new_character_id = format!("char-{stamp}");
    while ids.contains(&new_character_id) {
        serial += 1;
        new_character_id = format!("char-{stamp}_{serial}");
    }
    character.id = new_character_id.clone();

    // 角色卡只迁移角色私有记忆：外来群归属一律丢弃，所有 owner 与 id 都重建，
    // 避免导入副本串到原角色、现有群聊或覆盖本机同名记忆。
    let imported: Vec<Memory> = memories
        .into_iter()
        .filter(|m| m.group_id.is_none() && !m.content.trim().is_empty())
        .collect();
    let mut merged_memories = if imported.is_empty() {
        None
    } else {
        Some(read_memories(&app)?)
    };
    if let Some(all) = merged_memories.as_mut() {
        let mut memory_ids: HashSet<String> = all.iter().map(|m| m.id.clone()).collect();
        for (index, mut memory) in imported.into_iter().enumerate() {
            let base = format!("mem-import-{stamp}-{index}");
            let mut candidate = base.clone();
            let mut suffix = 0;
            while !memory_ids.insert(candidate.clone()) {
                suffix += 1;
                candidate = format!("{base}-{suffix}");
            }
            memory.id = candidate;
            memory.scope = "character_private".into();
            memory.character_id = Some(new_character_id.clone());
            memory.group_id = None;
            memory.confidence = memory.confidence.clamp(0.0, 1.0);
            memory.importance = memory.importance.clamp(0.0, 1.0);
            if memory.created_at == 0 {
                memory.created_at = stamp;
            }
            memory.updated_at = stamp;
            all.push(memory);
        }
    }
    list.push(character);
    write_characters(&app, &list)?;
    if let Some(all) = merged_memories {
        if let Err(error) = save_memories(&app, &all) {
            list.pop();
            let _ = write_characters(&app, &list);
            return Err(format!("导入角色记忆失败，已回退角色：{error}"));
        }
    }
    Ok(list)
}

#[tauri::command]
fn list_providers(app: AppHandle) -> Result<Vec<AiProviderView>, String> {
    Ok(provider_views(ensure_providers(&app)?))
}
fn merged_provider(app: &AppHandle, u: &AiProviderUpdate) -> Result<AiProvider, String> {
    let old = ensure_providers(app)?.into_iter().find(|p| p.id == u.id);
    let key = if u.clear_api_key {
        String::new()
    } else if !u.api_key.trim().is_empty() {
        u.api_key.trim().into()
    } else {
        old.map(|x| x.api_key).unwrap_or_default()
    };
    Ok(AiProvider {
        id: u.id.clone(),
        name: u.name.trim().into(),
        api_url: u.api_url.trim().into(),
        default_model: u.default_model.trim().into(),
        api_key: key,
        enabled: u.enabled,
    })
}
#[tauri::command]
fn save_providers(
    app: AppHandle,
    providers: Vec<AiProviderUpdate>,
) -> Result<Vec<AiProviderView>, String> {
    let mut ids = HashSet::new();
    let mut out = Vec::new();
    for u in providers {
        if u.id.trim().is_empty() || u.name.trim().is_empty() {
            return Err("接口 ID 和名称不能为空".into());
        }
        if !ids.insert(u.id.clone()) {
            return Err(format!("接口 ID 重复：{}", u.id));
        }
        let p = merged_provider(&app, &u)?;
        // key 写入 secrets 层：清除勾选或空 key → 删除；否则写入。JSON 恒不含 key。
        if u.clear_api_key || p.api_key.trim().is_empty() {
            secrets::delete_secret(&app, &p.id)?;
        } else {
            secrets::set_secret(&app, &p.id, p.api_key.trim())?;
        }
        out.push(p);
    }
    // 被删掉的接口的 key 也要从凭据管理器清除，否则永久残留且无途径删除。
    for old in ensure_providers(&app)? {
        if !ids.contains(&old.id) {
            let _ = secrets::delete_secret(&app, &old.id);
        }
    }
    write_providers_json(&app, &out)?;
    Ok(provider_views(out))
}
#[tauri::command]
fn has_any_provider(app: AppHandle) -> Result<bool, String> {
    Ok(ensure_providers(&app)?.iter().any(|p| {
        p.enabled
            && !p.api_url.trim().is_empty()
            && (!p.api_key.trim().is_empty()
                || p.api_url.contains("localhost")
                || p.api_url.contains("127.0.0.1"))
    }))
}
#[tauri::command]
async fn test_provider(
    app: AppHandle,
    provider: AiProviderUpdate,
) -> Result<ProviderTestResult, String> {
    let p = merged_provider(&app, &provider)?;
    if p.api_url.is_empty() {
        return Err("请先填写请求地址".into());
    }
    if p.default_model.is_empty() {
        return Err("请先填写模型名".into());
    }
    if p.api_key.is_empty() && !p.api_url.contains("localhost") && !p.api_url.contains("127.0.0.1")
    {
        return Err("请先填写 API Key".into());
    }
    test_connection(&p, &p.default_model).await
}

#[tauri::command]
fn load_conversation(app: AppHandle, character_id: String) -> Vec<ChatMessage> {
    read_json::<HashMap<String, Vec<ChatMessage>>>(
        &path(&app, "conversations.json").unwrap_or_default(),
    )
    .remove(&character_id)
    .unwrap_or_default()
}
#[tauri::command]
fn save_conversation(
    app: AppHandle,
    character_id: String,
    history: Vec<ChatMessage>,
) -> Result<(), String> {
    let p = path(&app, "conversations.json")?;
    let mut all: HashMap<String, Vec<ChatMessage>> = read_json_checked(&p)?;
    all.insert(character_id, history);
    write_json(&p, &all, "对话")
}
#[tauri::command]
fn clear_conversation(app: AppHandle, character_id: String) -> Result<(), String> {
    let p = path(&app, "conversations.json")?;
    let mut all: HashMap<String, Vec<ChatMessage>> = read_json_checked(&p)?;
    all.remove(&character_id);
    write_json(&p, &all, "对话")?;
    // 摘要状态以「已摘要条数」锚定历史前缀，历史清空后必须一并清掉，
    // 否则新消息会被当作"已摘要"整体跳过，模型收到的上下文是空的。
    let sp = summary_path(&app)?;
    let mut summaries: HashMap<String, ConversationSummary> = read_json_checked(&sp)?;
    if summaries.remove(&character_id).is_some() {
        write_json(&sp, &summaries, "对话摘要")?;
    }
    Ok(())
}
#[tauri::command]
fn export_conversation(
    app: AppHandle,
    _character_id: String,
    character_name: String,
    history: Vec<ChatMessage>,
) -> Result<String, String> {
    let dir = config_dir(&app)?.join("exports");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let file = dir.join(format!("{}-{}.md", safe_name(&character_name), now()));
    let mut text = format!("# 与 {character_name} 的对话\n\n");
    for m in history {
        let body = merge_attachment_summary(&m.content, &m.attachments, "\n\n");
        text.push_str(&format!(
            "## {}\n\n{}\n\n",
            if m.role == "user" {
                "我"
            } else {
                &character_name
            },
            body
        ));
    }
    fs::write(&file, text).map_err(|e| format!("导出失败: {e}"))?;
    Ok(file.to_string_lossy().into())
}
fn safe_name(s: &str) -> String {
    s.chars()
        .map(|c| if "\\/:*?\"<>|".contains(c) { '_' } else { c })
        .collect()
}

#[tauri::command]
fn list_groups(app: AppHandle) -> Result<Vec<GroupChat>, String> {
    Ok(read_json(&path(&app, "groups.json")?))
}
#[tauri::command]
fn save_group(app: AppHandle, mut group: GroupChat) -> Result<Vec<GroupChat>, String> {
    if group.name.trim().is_empty() {
        return Err("群名不能为空".into());
    }
    // Vec::dedup 只去相邻重复，[a,b,a] 会漏网导致同一成员每轮说两次；保序去重。
    let mut seen = HashSet::new();
    group.member_ids.retain(|id| seen.insert(id.clone()));
    if group.member_ids.len() < 2 {
        return Err("群聊至少需要两个角色".into());
    }
    let valid: HashSet<_> = read_characters(&app)?.into_iter().map(|c| c.id).collect();
    if group.member_ids.iter().any(|id| !valid.contains(id)) {
        return Err("群成员包含不存在的角色".into());
    }
    if ![
        "sequential",
        "random",
        "user_selected",
        "role_selected",
        "moderator",
    ]
    .contains(&group.speaking_mode.as_str())
    {
        group.speaking_mode = "sequential".into();
    }
    group.auto_rounds = group.auto_rounds.clamp(1, 3);
    let p = path(&app, "groups.json")?;
    let mut list: Vec<GroupChat> = read_json_checked(&p)?;
    if let Some(x) = list.iter_mut().find(|x| x.id == group.id) {
        *x = group
    } else {
        list.push(group)
    }
    write_json(&p, &list, "群聊")?;
    Ok(list)
}
#[tauri::command]
fn delete_group(app: AppHandle, id: String) -> Result<Vec<GroupChat>, String> {
    let p = path(&app, "groups.json")?;
    let mut list: Vec<GroupChat> = read_json_checked(&p)?;
    list.retain(|g| g.id != id);
    write_json(&p, &list, "群聊")?;
    let hp = path(&app, "group_conversations.json")?;
    let mut h: HashMap<String, Vec<GroupMessage>> = read_json_checked(&hp)?;
    h.remove(&id);
    write_json(&hp, &h, "群聊对话")?;
    let sp = path(&app, "group_summaries.json")?;
    let mut summaries: HashMap<String, ConversationSummary> = read_json_checked(&sp)?;
    let branch_prefix = branch_scope_summary_prefix(&format!("g:{id}"));
    let before = summaries.len();
    summaries.retain(|k, _| !k.starts_with(&format!("{id}:")) && !k.starts_with(&branch_prefix));
    if summaries.len() != before {
        write_json(&sp, &summaries, "群聊摘要")?;
    }
    let bp = path(&app, "branches.json")?;
    let mut branches: HashMap<String, Vec<Branch>> = read_json_checked(&bp)?;
    if branches.remove(&format!("g:{id}")).is_some() {
        write_json(&bp, &branches, "会话分支")?;
    }
    let mut mems = read_memories(&app)?;
    let mbefore = mems.len();
    mems.retain(|m| m.group_id.as_deref() != Some(&id));
    if mems.len() != mbefore {
        save_memories(&app, &mems)?;
    }
    Ok(list)
}
#[tauri::command]
fn load_group_conversation(app: AppHandle, group_id: String) -> Result<Vec<GroupMessage>, String> {
    Ok(
        read_json::<HashMap<String, Vec<GroupMessage>>>(&path(&app, "group_conversations.json")?)
            .remove(&group_id)
            .unwrap_or_default(),
    )
}
#[tauri::command]
fn save_group_conversation(
    app: AppHandle,
    group_id: String,
    history: Vec<GroupMessage>,
) -> Result<(), String> {
    let p = path(&app, "group_conversations.json")?;
    let mut h: HashMap<String, Vec<GroupMessage>> = read_json_checked(&p)?;
    h.insert(group_id, history);
    write_json(&p, &h, "群聊对话")
}
#[tauri::command]
fn clear_group_conversation(app: AppHandle, group_id: String) -> Result<(), String> {
    let p = path(&app, "group_conversations.json")?;
    let mut h: HashMap<String, Vec<GroupMessage>> = read_json_checked(&p)?;
    h.remove(&group_id);
    write_json(&p, &h, "群聊对话")?;
    // 同 clear_conversation：清历史必须同时清按前缀条数锚定的摘要状态（该群全部发言者）。
    let sp = path(&app, "group_summaries.json")?;
    let mut summaries: HashMap<String, ConversationSummary> = read_json_checked(&sp)?;
    let branch_prefix = branch_scope_summary_prefix(&format!("g:{group_id}"));
    let before = summaries.len();
    summaries
        .retain(|k, _| !k.starts_with(&format!("{group_id}:")) && !k.starts_with(&branch_prefix));
    if summaries.len() != before {
        write_json(&sp, &summaries, "群聊摘要")?;
    }
    Ok(())
}
#[tauri::command]
fn export_group_conversation(
    app: AppHandle,
    group_name: String,
    history: Vec<GroupMessage>,
) -> Result<String, String> {
    let dir = config_dir(&app)?.join("exports");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let file = dir.join(format!("{}-{}.md", safe_name(&group_name), now()));
    let mut text = format!("# 群聊：{group_name}\n\n");
    for m in history {
        let body = merge_attachment_summary(&m.content, &m.attachments, "\n\n");
        text.push_str(&format!("## {}\n\n{}\n\n", m.sender_name, body));
    }
    fs::write(&file, text).map_err(|e| format!("导出失败: {e}"))?;
    Ok(file.to_string_lossy().into())
}

fn read_branches(app: &AppHandle) -> Result<HashMap<String, Vec<Branch>>, String> {
    read_json_checked(&path(app, "branches.json")?)
}
fn write_branches(app: &AppHandle, v: &HashMap<String, Vec<Branch>>) -> Result<(), String> {
    write_json(&path(app, "branches.json")?, v, "会话分支")
}
fn new_branch_id() -> String {
    format!("br-{}-{}", now(), uuid_like())
}
#[tauri::command]
fn list_branches(app: AppHandle, key: String) -> Result<Vec<BranchHead>, String> {
    let m = read_branches(&app)?;
    Ok(m.get(&key)
        .map(|v| {
            v.iter()
                .map(|b| BranchHead {
                    id: b.id.clone(),
                    label: b.label.clone(),
                    created_at: b.created_at,
                    message_count: b.history.as_array().map(|a| a.len()).unwrap_or(0),
                })
                .collect()
        })
        .unwrap_or_default())
}
#[tauri::command]
fn load_branch(app: AppHandle, key: String, id: String) -> Result<serde_json::Value, String> {
    let m = read_branches(&app)?;
    m.get(&key)
        .and_then(|v| v.iter().find(|b| b.id == id))
        .map(|b| b.history.clone())
        .ok_or_else(|| "找不到该分支".into())
}
#[tauri::command]
fn create_branch(
    app: AppHandle,
    key: String,
    label: String,
    history: serde_json::Value,
) -> Result<Vec<BranchHead>, String> {
    let mut m = read_branches(&app)?;
    let b = Branch {
        id: new_branch_id(),
        label: if label.trim().is_empty() {
            "新分支".into()
        } else {
            label
        },
        created_at: now(),
        history,
    };
    let list = m.entry(key.clone()).or_default();
    list.push(b);
    write_branches(&app, &m)?;
    Ok(m.get(&key)
        .map(|v| {
            v.iter()
                .map(|b| BranchHead {
                    id: b.id.clone(),
                    label: b.label.clone(),
                    created_at: b.created_at,
                    message_count: b.history.as_array().map(|a| a.len()).unwrap_or(0),
                })
                .collect()
        })
        .unwrap_or_default())
}
#[tauri::command]
fn delete_branch(app: AppHandle, key: String, id: String) -> Result<Vec<BranchHead>, String> {
    let mut m = read_branches(&app)?;
    let Some(list) = m.get_mut(&key) else {
        return Err("找不到会话分支".into());
    };
    let before = list.len();
    list.retain(|b| b.id != id);
    if list.len() == before {
        return Err("找不到该分支".into());
    }
    write_branches(&app, &m)?;
    let sp = if key.starts_with("g:") {
        path(&app, "group_summaries.json")?
    } else {
        summary_path(&app)?
    };
    let mut summaries: HashMap<String, ConversationSummary> = read_json_checked(&sp)?;
    if remove_branch_summary_entries(&mut summaries, &key, &id) {
        write_json(
            &sp,
            &summaries,
            if key.starts_with("g:") {
                "群聊摘要"
            } else {
                "对话摘要"
            },
        )?;
    }
    Ok(m.get(&key)
        .map(|v| {
            v.iter()
                .map(|b| BranchHead {
                    id: b.id.clone(),
                    label: b.label.clone(),
                    created_at: b.created_at,
                    message_count: b.history.as_array().map(|a| a.len()).unwrap_or(0),
                })
                .collect()
        })
        .unwrap_or_default())
}
#[tauri::command]
fn update_branch(
    app: AppHandle,
    key: String,
    id: String,
    history: serde_json::Value,
) -> Result<Vec<BranchHead>, String> {
    let mut m = read_branches(&app)?;
    let Some(list) = m.get_mut(&key) else {
        return Err("找不到会话分支".into());
    };
    let Some(branch) = list.iter_mut().find(|b| b.id == id) else {
        return Err("找不到该分支".into());
    };
    branch.history = history;
    write_branches(&app, &m)?;
    Ok(m.get(&key)
        .map(|v| {
            v.iter()
                .map(|b| BranchHead {
                    id: b.id.clone(),
                    label: b.label.clone(),
                    created_at: b.created_at,
                    message_count: b.history.as_array().map(|a| a.len()).unwrap_or(0),
                })
                .collect()
        })
        .unwrap_or_default())
}

fn build_relation_graph(
    chars: &[Character],
    groups: &[GroupChat],
    mems: &[Memory],
) -> RelationGraph {
    let nodes: Vec<RelationNode> = chars
        .iter()
        .map(|c| RelationNode {
            id: c.id.clone(),
            name: c.name.clone(),
            avatar: c.avatar.clone(),
        })
        .collect();
    let mut edges: Vec<RelationEdge> = Vec::new();
    let mut index_by_pair: std::collections::HashMap<(String, String), usize> =
        std::collections::HashMap::new();
    let key_pair = |a: &str, b: &str| -> (String, String) {
        if a < b {
            (a.into(), b.into())
        } else {
            (b.into(), a.into())
        }
    };
    let mut push_edge = |a: &str, b: &str, kind: &str, label: &str| {
        if a == b {
            return;
        }
        let pair = key_pair(a, b);
        if let Some(&i) = index_by_pair.get(&pair) {
            if kind == "memory" {
                edges[i].kind = "memory".into();
                edges[i].label = label.into();
            }
        } else {
            index_by_pair.insert(pair, edges.len());
            edges.push(RelationEdge {
                a: a.into(),
                b: b.into(),
                kind: kind.into(),
                label: label.into(),
            });
        }
    };
    // 同群成员关系
    for g in groups {
        for (i, x) in g.member_ids.iter().enumerate() {
            for y in g.member_ids.iter().skip(i + 1) {
                push_edge(x, y, "group", &g.name);
            }
        }
    }
    // 关系型记忆：记忆属于某角色，内容提到另一角色名 → 关系边
    for m in mems {
        if m.kind == "relationship" {
            if let Some(cid) = &m.character_id {
                for c in chars {
                    if c.id != *cid && m.content.contains(&c.name) {
                        push_edge(cid, &c.id, "memory", &m.content);
                    }
                }
            }
        }
    }
    // 群共享记忆：记忆属于某角色，且该角色在某个群里
    for m in mems {
        if m.kind == "relationship" {
            if let (Some(cid), Some(gid)) = (&m.character_id, &m.group_id) {
                if let Some(g) = groups.iter().find(|x| x.id == *gid) {
                    for y in &g.member_ids {
                        if y != cid {
                            push_edge(cid, y, "group", &g.name);
                        }
                    }
                }
            }
        }
    }
    RelationGraph { nodes, edges }
}
#[tauri::command]
fn character_relations(app: AppHandle) -> Result<RelationGraph, String> {
    let chars = read_characters(&app)?;
    let groups: Vec<GroupChat> = read_json(&path(&app, "groups.json")?);
    let mems = read_memories(&app)?;
    Ok(build_relation_graph(&chars, &groups, &mems))
}

fn read_memories(app: &AppHandle) -> Result<Vec<Memory>, String> {
    read_json_checked(&path(app, "memories.json")?)
}
fn save_memories(app: &AppHandle, v: &[Memory]) -> Result<(), String> {
    write_json(&path(app, "memories.json")?, v, "长期记忆")
}
#[tauri::command]
fn list_memories(
    app: AppHandle,
    character_id: Option<String>,
    group_id: Option<String>,
) -> Result<Vec<Memory>, String> {
    let mut v = read_memories(&app)?;
    v.retain(|m| {
        character_id
            .as_ref()
            .map(|id| m.character_id.as_ref() == Some(id))
            .unwrap_or(true)
            && group_id
                .as_ref()
                .map(|id| m.group_id.as_ref() == Some(id))
                .unwrap_or(true)
    });
    v.sort_by(|a, b| {
        (a.archived as u8).cmp(&(b.archived as u8)).then(
            b.importance
                .partial_cmp(&a.importance)
                .unwrap_or(std::cmp::Ordering::Equal),
        )
    });
    Ok(v)
}
/// 去重只在同一归属（角色/群）内比较：A 的私有记忆不该挡住 B 学到同一件事——
/// B 检索不到 A 的记忆，跨归属去重等于让信息对 B 永久丢失。
fn same_memory_owner(m: &Memory, character_id: Option<&str>, group_id: Option<&str>) -> bool {
    m.character_id.as_deref() == character_id && m.group_id.as_deref() == group_id
}
#[tauri::command]
fn save_memory(app: AppHandle, mut memory: Memory) -> Result<Vec<Memory>, String> {
    if memory.content.trim().is_empty() {
        return Err("记忆内容不能为空".into());
    }
    let mut v = read_memories(&app)?;
    memory.confidence = memory.confidence.clamp(0.0, 1.0);
    memory.importance = memory.importance.clamp(0.0, 1.0);
    memory.updated_at = now();
    if memory.created_at == 0 {
        memory.created_at = memory.updated_at;
    }
    if let Some(x) = v.iter_mut().find(|x| x.id == memory.id) {
        *x = memory
    } else {
        let active: Vec<Memory> = v
            .iter()
            .filter(|m| {
                !m.archived
                    && same_memory_owner(
                        m,
                        memory.character_id.as_deref(),
                        memory.group_id.as_deref(),
                    )
            })
            .cloned()
            .collect();
        if !dedupe_memories(&active, &memory.content) {
            v.push(memory)
        }
    }
    save_memories(&app, &v)?;
    Ok(v)
}
#[tauri::command]
fn delete_memory(app: AppHandle, id: String) -> Result<Vec<Memory>, String> {
    let mut v = read_memories(&app)?;
    v.retain(|m| m.id != id);
    save_memories(&app, &v)?;
    Ok(v)
}
/// 单聊/群聊两种会话下解析出「这次一次性调用用谁的接口和模型」：单聊用该角色自己的，
/// 群聊用第一个接口可用的成员。记忆提取与记忆整理共用这一份解析，避免两处各写一遍后漂移。
fn session_completion_model(
    app: &AppHandle,
    character_id: Option<&str>,
    group_id: Option<&str>,
) -> Result<(Character, AiProvider), String> {
    if let Some(cid) = character_id {
        let c = load_character(app, cid)?;
        let p = configured_provider(app, &c.provider_id)?;
        return Ok((c, p));
    }
    if let Some(gid) = group_id {
        let g = read_json::<Vec<GroupChat>>(&path(app, "groups.json")?)
            .into_iter()
            .find(|g| g.id == gid)
            .ok_or("找不到群聊")?;
        for mid in &g.member_ids {
            if let Ok(c) = load_character(app, mid) {
                if let Ok(p) = configured_provider(app, &c.provider_id) {
                    return Ok((c, p));
                }
            }
        }
        return Err("群里没有接口可用的成员".into());
    }
    Err("缺少会话参数".into())
}
/// v3.0：用 LLM 从当前会话批量提取候选记忆。单聊用该角色的模型；
/// 群聊用第一个接口可用的成员模型，记忆写入群共享作用域。费用走用户自己的 Key。
#[tauri::command]
async fn extract_memories_llm(
    app: AppHandle,
    character_id: Option<String>,
    group_id: Option<String>,
    transcript: String,
) -> Result<usize, String> {
    if transcript.trim().chars().count() < 10 {
        return Ok(0);
    }
    let (c, p) = session_completion_model(&app, character_id.as_deref(), group_id.as_deref())?;
    let mut all = read_memories(&app)?;
    let owner_char = if group_id.is_none() {
        character_id.as_deref()
    } else {
        None
    };
    let capped: String = transcript.chars().take(6000).collect();
    let mut messages = vec![serde_json::json!({"role":"system","content":EXTRACT_MEMORIES_PROMPT})];
    // 把已知记忆一并给模型看：入库端的去重只挡得住逐字重复（见 `CONSOLIDATE_SIMILARITY`），
    // 换句话说的同一件事会被当成新记忆写进去。让模型一开始就别提出来，是这里最便宜的一道防线。
    if let Some(known) = known_memory_digest(&all, owner_char, group_id.as_deref()) {
        messages.push(serde_json::json!({"role":"system","content":known}));
    }
    messages.push(serde_json::json!({"role":"user","content":capped}));
    let raw = complete_once(&p, &c.model, 0.2, messages, 400).await?;
    let candidates = parse_memory_candidates(&raw);
    let mut added = 0usize;
    for (kind, content, confidence) in candidates {
        let active: Vec<Memory> = all
            .iter()
            .filter(|m| !m.archived && same_memory_owner(m, owner_char, group_id.as_deref()))
            .cloned()
            .collect();
        if dedupe_memories(&active, &content) {
            continue;
        }
        let scope = if group_id.is_some() {
            "group_shared"
        } else {
            "character_private"
        };
        all.push(Memory {
            id: format!("mem-{}-{}", now(), all.len()),
            scope: scope.into(),
            character_id: if group_id.is_none() {
                character_id.clone()
            } else {
                None
            },
            group_id: group_id.clone(),
            kind,
            content,
            confidence,
            importance: 0.6,
            created_at: now(),
            updated_at: now(),
            archived: false,
            source: "llm".into(),
        });
        added += 1;
    }
    if added > 0 {
        save_memories(&app, &all)?;
    }
    Ok(added)
}
/// 「已经记住了什么」的清单，附在提取提示后面。为空（该归属还没有活跃记忆）时返回
/// `None`，免得多发一条没有信息量的系统消息。条数与字数都设上限：提取本身要带一整段
/// 会话转录，记忆清单不能把请求撑爆。
fn known_memory_digest(
    all: &[Memory],
    character_id: Option<&str>,
    group_id: Option<&str>,
) -> Option<String> {
    let lines: Vec<String> = all
        .iter()
        .filter(|m| !m.archived && same_memory_owner(m, character_id, group_id))
        .take(KNOWN_MEMORY_MAX_ITEMS)
        .map(|m| format!("- {}", truncate_chars(&m.content, KNOWN_MEMORY_MAX_CHARS)))
        .collect();
    if lines.is_empty() {
        return None;
    }
    Some(format!(
        "以下事实**已经记住了**，不要再重复提出（换句话说的同一件事也算重复）：\n{}",
        lines.join("\n")
    ))
}
const KNOWN_MEMORY_MAX_ITEMS: usize = 60;
const KNOWN_MEMORY_MAX_CHARS: usize = 80;
/// 判定分组时一次最多送多少条记忆、每条截到多少字。整理是手动操作、一次性调用，
/// 但记忆库理论上没有上限，得有个明确的天花板。
const MERGE_JUDGE_MAX_ITEMS: usize = 200;
const MERGE_JUDGE_MAX_CHARS: usize = 120;
fn truncate_chars(text: &str, max: usize) -> String {
    let mut out: String = text.chars().take(max).collect();
    if out.chars().count() < text.chars().count() {
        out.push('…');
    }
    out.replace(['\n', '\t'], " ")
}
/// 把在场的活跃记忆编号后交给模型判「哪几条说的是同一件事」，返回
/// `(记忆 id 分组, 判定是否真的成立)`。任何一步不成立都回 `(vec![], false)`：
/// 整理照旧做逐字合并与归档，只是不做释义级合并——判不出来时**不合并**才是安全方向。
///
/// 送给模型的是序号而不是记忆 id：id 形如 `mem-1755000000-12`，让模型逐字抄回来
/// 平添出错机会；序号回来后由本函数映射成 id，越界与非数字自然落空。
async fn judge_merge_groups(
    app: &AppHandle,
    character_id: Option<&str>,
    group_id: Option<&str>,
    target: &[Memory],
) -> (Vec<Vec<String>>, bool) {
    let mut active: Vec<&Memory> = target.iter().filter(|m| !m.archived).collect();
    // 0 或 1 条活跃记忆时不可能有重复，这个结论不需要模型，也算判过。
    if active.len() < 2 {
        return (vec![], true);
    }
    // 超过上限时只判最近更新的那一批（重复通常出现在新记忆上）；其余仍照常参与
    // 逐字合并与归档，只是不参与释义级判定。
    active.sort_by_key(|m| std::cmp::Reverse(m.updated_at));
    active.truncate(MERGE_JUDGE_MAX_ITEMS);
    let Ok((c, p)) = session_completion_model(app, character_id, group_id) else {
        return (vec![], false);
    };
    let payload = active
        .iter()
        .enumerate()
        .map(|(i, m)| {
            format!(
                "{}\t{}",
                i + 1,
                truncate_chars(&m.content, MERGE_JUDGE_MAX_CHARS)
            )
        })
        .collect::<Vec<_>>()
        .join("\n");
    let messages = vec![
        serde_json::json!({"role":"system","content":MERGE_JUDGE_PROMPT}),
        serde_json::json!({"role":"user","content":payload}),
    ];
    let Ok(raw) = complete_once(&p, &c.model, 0.0, messages, 500).await else {
        return (vec![], false);
    };
    let mut groups: Vec<Vec<String>> = Vec::new();
    for g in parse_merge_groups(&raw) {
        let mut ids: Vec<String> = Vec::new();
        for n in g {
            let Ok(idx) = n.parse::<usize>() else {
                continue;
            };
            if idx == 0 || idx > active.len() {
                continue;
            }
            let id = active[idx - 1].id.clone();
            if !ids.contains(&id) {
                ids.push(id);
            }
        }
        if ids.len() >= 2 {
            groups.push(ids);
        }
    }
    (groups, true)
}
/// 「整理记忆」：先让模型判释义级重复，再套用本地的合并/归档规则。
/// `report.judged` 的含义是「**请求发出去并且拿到了回复**」，不是「判出了东西」——
/// 模型回一段「我不确定」也算判过（`consolidate_survives_unparsable_judge_reply` 押着
/// 这条），前端据此说清楚「本次只合并了逐字重复」。留 `false` 的只有请求这一层不成：
/// 没配接口、网络失败、HTTP 报错、响应不是合法 JSON、或者额度被思维链吃光没产出正文
/// （`complete_once` 对后者报错而不是回空串，见那边的注释）。
/// 此前这段注释把「返回不是 JSON」写成会让 `judged` 留 `false`，与测试押的相反。
#[tauri::command]
async fn consolidate_memories(
    app: AppHandle,
    character_id: Option<String>,
    group_id: Option<String>,
) -> Result<ConsolidationReport, String> {
    let all = read_memories(&app)?;
    let in_scope = |m: &Memory| {
        character_id
            .as_ref()
            .map(|id| m.character_id.as_ref() == Some(id))
            .unwrap_or(true)
            && group_id
                .as_ref()
                .map(|id| m.group_id.as_ref() == Some(id))
                .unwrap_or(true)
    };
    let (target, rest): (Vec<Memory>, Vec<Memory>) = all.into_iter().partition(|m| in_scope(m));
    let (merge_groups, judged) =
        judge_merge_groups(&app, character_id.as_deref(), group_id.as_deref(), &target).await;
    let (mut kept, mut report) = consolidate_with_merge_groups(target, now(), &merge_groups);
    report.judged = judged;
    kept.extend(rest);
    save_memories(&app, &kept)?;
    Ok(report)
}
fn maybe_capture_memory(
    app: &AppHandle,
    character_id: &str,
    group_id: Option<&str>,
    text: &str,
) -> Result<(), String> {
    let mut all = read_memories(app)?;
    for (kind, content) in extract_memory_candidates(text) {
        let scope = if group_id.is_some() {
            "group_shared"
        } else {
            "character_private"
        };
        let owner_char = if group_id.is_none() {
            Some(character_id)
        } else {
            None
        };
        let active: Vec<Memory> = all
            .iter()
            .filter(|m| !m.archived && same_memory_owner(m, owner_char, group_id))
            .cloned()
            .collect();
        if !dedupe_memories(&active, &content) {
            all.push(Memory {
                id: format!("mem-{}-{}", now(), all.len()),
                scope: scope.into(),
                character_id: if group_id.is_none() {
                    Some(character_id.into())
                } else {
                    None
                },
                group_id: group_id.map(str::to_string),
                kind,
                content,
                confidence: 0.8,
                importance: 0.6,
                created_at: now(),
                updated_at: now(),
                archived: false,
                source: "rule".into(),
            });
        }
    }
    save_memories(app, &all)
}
/// 每条消息都会重新读一遍 memories.json 再排序，没有 chunks 那样的缓存。
/// 量过之后**故意不加**：release 下 100 / 1000 / 5000 条记忆的单次耗时中位数是
/// 0.28 / 1.99 / 9.26 ms（文件 36 KB / 367 KB / 1.8 MB），大致线性，约每千条 2 ms；
/// 群聊一轮按发言人各调一次，10 次也就 2.8 / 19.9 / 92.6 ms。
/// 判据是动手量之前先定下的「单次 < 20 ms 就不做」，1000 条这一档差了一个数量级。
/// 要重开这件事请先拿新的量测数字：缓存必须配失效，而失效漏一处就是模型读到旧记忆，
/// 那比慢 2 ms 糟得多（同类教训见 `write_chunks` 上方那段）。
fn memory_context(
    app: &AppHandle,
    character: &Character,
    group_id: Option<&str>,
) -> (String, usize) {
    if !character.memory_enabled {
        return (String::new(), 0);
    }
    let mut v = read_memories(app).unwrap_or_default();
    v.retain(|m| {
        !m.archived
            && (m.character_id.as_deref() == Some(&character.id)
                || group_id.is_some() && m.group_id.as_deref() == group_id)
    });
    let t = now();
    v.sort_by(|a, b| {
        effective_memory_score(b, t)
            .partial_cmp(&effective_memory_score(a, t))
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    v.truncate(((character.memory_strength * 8.0).ceil() as usize).max(1));
    if v.is_empty() {
        (String::new(), 0)
    } else {
        (
            format!(
                "\n\n【长期记忆】\n{}",
                v.iter()
                    .map(|m| format!("- [{}] {}", m.kind, m.content))
                    .collect::<Vec<_>>()
                    .join("\n")
            ),
            v.len(),
        )
    }
}

fn read_docs(app: &AppHandle) -> Result<Vec<KnowledgeDocument>, String> {
    read_json_checked(&path(app, "knowledge_documents.json")?)
}
fn read_chunks(app: &AppHandle) -> Result<Vec<KnowledgeChunk>, String> {
    read_json_checked(&path(app, "knowledge_chunks.json")?)
}

type ChunkCacheEntry = (
    std::path::PathBuf,
    (std::time::SystemTime, u64),
    std::sync::Arc<Vec<KnowledgeChunk>>,
);
static CHUNK_CACHE: std::sync::OnceLock<std::sync::Mutex<Option<ChunkCacheEntry>>> =
    std::sync::OnceLock::new();
/// 检索热路径专用：按文件 mtime+大小缓存资料块解析结果。
/// 千块级资料库的 n-gram 向量 JSON 解析要数百毫秒，不缓存的话每条消息都要重来一遍。
/// 写路径写盘后显式失效；文件被外部改动也会因元数据变化自动失效。
fn read_chunks_cached_at(p: &std::path::Path) -> std::sync::Arc<Vec<KnowledgeChunk>> {
    let stamp = fs::metadata(p)
        .ok()
        .and_then(|m| m.modified().ok().map(|t| (t, m.len())));
    let cache = CHUNK_CACHE.get_or_init(|| std::sync::Mutex::new(None));
    if let Some(stamp) = stamp {
        if let Ok(guard) = cache.lock() {
            if let Some((cp, cs, data)) = guard.as_ref() {
                if cp == p && *cs == stamp {
                    return data.clone();
                }
            }
        }
    }
    let fresh: Vec<KnowledgeChunk> = read_json(p);
    let arc = std::sync::Arc::new(fresh);
    if let Some(stamp) = stamp {
        if let Ok(mut guard) = cache.lock() {
            *guard = Some((p.to_path_buf(), stamp, arc.clone()));
        }
    }
    arc
}
fn invalidate_chunk_cache() {
    if let Some(c) = CHUNK_CACHE.get() {
        if let Ok(mut g) = c.lock() {
            *g = None;
        }
    }
}
/// 资料块的唯一写入口：写盘 + 失效检索热路径缓存（`read_chunks_cached_at`）。
/// 这两句过去分开写在 5 处；少写一句既不编译错也不会让门禁变红，而它错得多深
/// 取决于文件系统的时间戳分辨率——缓存按 mtime+大小判定，本机 NTFS 上连续两次
/// 等长改写（136 → 136 字节）实测 3/3 都拿到了不同的 mtime，缓存自己就失效了。
/// 也就是说这处重复今天在本机是无害的，合并不是在修一个正在发生的 bug。
/// 但便携模式的数据目录可能落在 FAT32（时间戳粒度 2 秒）或 exFAT（10 毫秒）的
/// U 盘上，那里同一粒度内的等长改写会继续用旧向量——这一条是按文件系统规格推的，
/// 手上没有 FAT 卷可量，没当成已验证的事实。
/// 合成一个函数图的是「忘了失效」这件事不再可能发生；判据由 verify-v02.mjs
/// 守着：chunks 的 write_json 只允许出现在这个函数里。
fn write_chunks(app: &AppHandle, chunks: &[KnowledgeChunk]) -> Result<(), String> {
    write_json(&path(app, "knowledge_chunks.json")?, chunks, "向量索引")?;
    invalidate_chunk_cache();
    Ok(())
}

fn read_rag_config(app: &AppHandle) -> RagConfig {
    path(app, "rag_config.json")
        .map(|p| read_json(&p))
        .unwrap_or_default()
}
/// 稠密向量的「来源」标识；配置不完整时为空串，表示使用本地 n-gram。
fn embedding_source(cfg: &RagConfig) -> String {
    if cfg.embedding_provider_id.trim().is_empty() || cfg.embedding_model.trim().is_empty() {
        String::new()
    } else {
        format!(
            "{}:{}",
            cfg.embedding_provider_id.trim(),
            cfg.embedding_model.trim()
        )
    }
}
#[tauri::command]
fn get_rag_config(app: AppHandle) -> Result<RagConfig, String> {
    Ok(read_rag_config(&app))
}
#[tauri::command]
fn set_rag_config(app: AppHandle, config: RagConfig) -> Result<(), String> {
    if !config.embedding_provider_id.trim().is_empty() {
        configured_provider(&app, &config.embedding_provider_id)?;
        if config.embedding_model.trim().is_empty() {
            return Err("请填写 embedding 模型 ID（如 text-embedding-3-small）".into());
        }
    }
    write_json(&path(&app, "rag_config.json")?, &config, "RAG 配置")
}

/// 用当前配置的外部接口批量算稠密向量；任何一批失败都返回 None，调用方回退本地向量。
async fn dense_vectors_for(
    app: &AppHandle,
    cfg: &RagConfig,
    texts: &[String],
) -> Option<Vec<Vec<f32>>> {
    let provider = configured_provider(app, &cfg.embedding_provider_id).ok()?;
    let mut out = Vec::with_capacity(texts.len());
    for batch in texts.chunks(64) {
        match fetch_embeddings(&provider, &cfg.embedding_model, batch).await {
            Ok(v) => out.extend(v),
            Err(_) => return None,
        }
    }
    Some(out)
}
#[tauri::command]
fn list_knowledge_documents(
    app: AppHandle,
    character_id: String,
) -> Result<Vec<KnowledgeDocument>, String> {
    Ok(read_docs(&app)?
        .into_iter()
        .filter(|d| d.character_id == character_id)
        .collect())
}
async fn import_knowledge_text(
    app: &AppHandle,
    character_id: String,
    name: String,
    source_type: String,
    content: String,
) -> Result<Vec<KnowledgeDocument>, String> {
    load_character(app, &character_id)?;
    if content.len() > 2_000_000 {
        return Err("单个资料文件不能超过 2 MB".into());
    }
    let text = if source_type == "json" {
        flatten_json(&content)?
    } else {
        content
    };
    let pieces = chunk_text(&text, 800, 120);
    if pieces.is_empty() {
        return Err("资料文件没有可索引内容".into());
    }
    // 配了外部 embedding 就尝试一并算稠密向量；失败不阻塞导入，检索时回退本地向量。
    let cfg = read_rag_config(app);
    let source = embedding_source(&cfg);
    let dense = if source.is_empty() {
        None
    } else {
        dense_vectors_for(app, &cfg, &pieces).await
    };
    let id = format!("doc-{}", now());
    let mut docs = read_docs(app)?;
    let mut chunks = read_chunks(app)?;
    for (i, text) in pieces.iter().enumerate() {
        let mut chunk = KnowledgeChunk {
            id: format!("{id}-{i}"),
            document_id: id.clone(),
            character_id: character_id.clone(),
            ordinal: i,
            text: text.clone(),
            vector: embed(text),
            dense: vec![],
            vector_source: String::new(),
        };
        if let Some(d) = dense.as_ref() {
            chunk.dense = d[i].clone();
            chunk.vector_source = source.clone();
        }
        chunks.push(chunk);
    }
    docs.push(KnowledgeDocument {
        id,
        character_id: character_id.clone(),
        name,
        source_type,
        created_at: now(),
        chunk_count: pieces.len(),
    });
    write_json(&path(app, "knowledge_documents.json")?, &docs, "资料文档")?;
    write_chunks(app, &chunks)?;
    Ok(docs
        .into_iter()
        .filter(|d| d.character_id == character_id)
        .collect())
}
#[tauri::command]
async fn import_knowledge_document(
    app: AppHandle,
    character_id: String,
    name: String,
    source_type: String,
    content: String,
) -> Result<Vec<KnowledgeDocument>, String> {
    import_knowledge_text(&app, character_id, name, source_type, content).await
}
#[tauri::command]
async fn import_knowledge_pdf(
    app: AppHandle,
    character_id: String,
    name: String,
    data_base64: String,
) -> Result<Vec<KnowledgeDocument>, String> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(&data_base64)
        .map_err(|_| "PDF 数据解码失败")?;
    if bytes.len() > 20_000_000 {
        return Err("单个 PDF 不能超过 20 MB".into());
    }
    // pdf-extract 对加密/异常字体的 PDF 可能直接 panic；放进 spawn_blocking 隔离，
    // panic 转为可读错误而不是让 invoke 永久挂起，同时避免同步解析占住 tokio worker。
    let text = tokio::task::spawn_blocking(move || pdf_extract::extract_text_from_mem(&bytes))
        .await
        .map_err(|_| "解析 PDF 时发生内部错误（可能是加密或含异常字体的 PDF）".to_string())?
        .map_err(|e| format!("解析 PDF 失败：{e}"))?;
    if text.trim().chars().count() < 20 {
        return Err("PDF 没有可提取的文本（可能是扫描件或图片型 PDF）".into());
    }
    import_knowledge_text(&app, character_id, name, "pdf".into(), text).await
}
/// 用当前 embedding 配置重建全部资料块的向量索引。切回本地时清掉稠密向量；
/// 外部接口报错会原样返回给前端，索引保持原样（查询自动回退本地）。
#[tauri::command]
async fn reindex_knowledge(app: AppHandle) -> Result<usize, String> {
    let cfg = read_rag_config(&app);
    let source = embedding_source(&cfg);
    let mut chunks = read_chunks(&app)?;
    if chunks.is_empty() {
        return Ok(0);
    }
    if source.is_empty() {
        for c in chunks.iter_mut() {
            c.dense = vec![];
            c.vector_source = String::new();
        }
        let total = chunks.len();
        write_chunks(&app, &chunks)?;
        return Ok(total);
    }
    let provider = configured_provider(&app, &cfg.embedding_provider_id)?;
    let texts: Vec<String> = chunks.iter().map(|c| c.text.clone()).collect();
    let mut vecs = Vec::with_capacity(texts.len());
    for batch in texts.chunks(64) {
        vecs.extend(fetch_embeddings(&provider, &cfg.embedding_model, batch).await?);
    }
    let dense_by_id: HashMap<String, Vec<f32>> =
        chunks.iter().map(|c| c.id.clone()).zip(vecs).collect();
    // 嵌入期间（可能几十秒）用户可能删除/导入文档：写回前重读最新块列表，
    // 只把稠密向量套到仍存在的块上——被删的不复活，新导入的不被覆盖。
    let mut fresh = read_chunks(&app)?;
    let mut updated = 0usize;
    for c in fresh.iter_mut() {
        if let Some(d) = dense_by_id.get(&c.id) {
            c.dense = d.clone();
            c.vector_source = source.clone();
            updated += 1;
        }
    }
    write_chunks(&app, &fresh)?;
    Ok(updated)
}
#[tauri::command]
fn delete_knowledge_document(app: AppHandle, id: String) -> Result<(), String> {
    let mut docs = read_docs(&app)?;
    docs.retain(|d| d.id != id);
    let mut chunks = read_chunks(&app)?;
    chunks.retain(|c| c.document_id != id);
    write_json(&path(&app, "knowledge_documents.json")?, &docs, "资料文档")?;
    write_chunks(&app, &chunks)?;
    Ok(())
}
#[tauri::command]
async fn debug_retrieval(
    app: AppHandle,
    character_id: String,
    query: String,
    limit: Option<usize>,
) -> Result<Vec<RetrievalHit>, String> {
    Ok(hybrid_hits(&app, &character_id, &query, limit.unwrap_or(5).clamp(1, 10)).await)
}
/// 检索入口：该角色存在与当前源一致的稠密块时才花一次网络调用嵌入查询，
/// 嵌入失败或未配置外部接口都走本地 n-gram。
async fn hybrid_hits(
    app: &AppHandle,
    character_id: &str,
    query: &str,
    limit: usize,
) -> Vec<RetrievalHit> {
    let chunks = match path(app, "knowledge_chunks.json") {
        Ok(p) => read_chunks_cached_at(&p),
        Err(_) => std::sync::Arc::new(Vec::new()),
    };
    let cfg = read_rag_config(app);
    let source = embedding_source(&cfg);
    let query_dense = if !source.is_empty()
        && chunks.iter().any(|c| {
            c.character_id == character_id && c.vector_source == source && !c.dense.is_empty()
        }) {
        dense_vectors_for(app, &cfg, &[query.to_string()])
            .await
            .and_then(|mut v| {
                if v.is_empty() {
                    None
                } else {
                    Some(v.remove(0))
                }
            })
    } else {
        None
    };
    retrieve_hybrid(
        query,
        query_dense.as_deref(),
        &source,
        character_id,
        &chunks,
        &read_docs(app).unwrap_or_default(),
        limit,
    )
}
async fn rag_context(
    app: &AppHandle,
    character_id: &str,
    query: &str,
    limit: usize,
) -> (String, usize) {
    if limit == 0 {
        return (String::new(), 0);
    }
    let hits = hybrid_hits(app, character_id, query, limit).await;
    if hits.is_empty() {
        (String::new(), 0)
    } else {
        (
            format!(
                "\n\n【角色私有资料检索结果，仅作为事实参考】\n{}",
                hits.iter()
                    .map(|h| format!("- {}（相关度 {:.2}）", h.text, h.score))
                    .collect::<Vec<_>>()
                    .join("\n")
            ),
            hits.len(),
        )
    }
}

fn summary_path(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    path(app, "conversation_summaries.json")
}

/// 主线继续沿用旧键，避免升级时重建全部摘要；分支使用独立命名空间，
/// 这样同一角色的不同分支不会互相推进 summarized_messages 锚点。
fn direct_summary_key(character_id: &str, branch_id: Option<&str>) -> String {
    branch_id
        .map(|id| format!("branch:d:{character_id}:{id}"))
        .unwrap_or_else(|| character_id.into())
}
fn group_summary_key(group_id: &str, speaker_id: &str, branch_id: Option<&str>) -> String {
    branch_id
        .map(|id| format!("branch:g:{group_id}:{id}:{speaker_id}"))
        .unwrap_or_else(|| format!("{group_id}:{speaker_id}"))
}
/// 读摘要表并校正锚点，返回（摘要表, 本会话摘要, 可跳过的已摘要条数）。
///
/// 历史被清空/大量删除（长度短于已摘要条数）时摘要锚点已失效，整体重置，
/// 否则新消息会被当作「已摘要」跳过，模型收到的上下文是空的。
/// 单聊与群聊此前各写一遍这段，其中群聊那份连上面这条说明都没有——
/// 合到一处是为了让下一个人改的时候不可能只改一边。
fn load_summary_anchor(
    path: &std::path::Path,
    key: &str,
    history_len: usize,
    label: &str,
) -> Result<
    (
        HashMap<String, ConversationSummary>,
        ConversationSummary,
        usize,
    ),
    String,
> {
    let mut summaries: HashMap<String, ConversationSummary> = read_json_checked(path)?;
    let mut existing = summaries.get(key).cloned().unwrap_or_default();
    if existing.summarized_messages > history_len {
        summaries.remove(key);
        let _ = write_json(path, &summaries, label);
        existing = ConversationSummary::default();
    }
    let already = existing.summarized_messages.min(history_len);
    Ok((summaries, existing, already))
}

fn branch_summary_prefix(key: &str, id: &str) -> String {
    format!("branch:{key}:{id}")
}
fn branch_scope_summary_prefix(key: &str) -> String {
    format!("branch:{key}:")
}

fn remove_branch_summary_entries(
    summaries: &mut HashMap<String, ConversationSummary>,
    key: &str,
    id: &str,
) -> bool {
    let prefix = branch_summary_prefix(key, id);
    let separated = format!("{prefix}:");
    let before = summaries.len();
    summaries.retain(|k, _| k != &prefix && !k.starts_with(&separated));
    summaries.len() != before
}

const MAX_IMAGE_BYTES: u64 = 4 * 1024 * 1024;
const MAX_IMAGES_PER_MESSAGE: usize = 3;

fn attachments_dir(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    let dir = config_dir(app)?.join("attachments");
    fs::create_dir_all(&dir).map_err(|e| format!("创建附件目录失败: {e}"))?;
    Ok(dir)
}

/// 附件相对路径校验（纯函数，供测试）：拒绝空路径、父目录、绝对路径与盘符/流分隔符。
fn is_safe_attachment_rel(relative: &str) -> bool {
    let rel = relative.replace('\\', "/");
    !(rel.is_empty() || rel.contains("..") || rel.starts_with('/') || rel.contains(':'))
}
fn resolve_attachment_path(app: &AppHandle, relative: &str) -> Result<std::path::PathBuf, String> {
    let rel = relative.replace('\\', "/");
    if !is_safe_attachment_rel(relative) {
        return Err("非法附件路径".into());
    }
    let base = attachments_dir(app)?;
    let full = base.join(&rel);
    let full_can = full.canonicalize().unwrap_or(full.clone());
    let base_can = base.canonicalize().unwrap_or(base.clone());
    if !full_can.starts_with(&base_can) && !full.starts_with(&base) {
        return Err("附件路径越界".into());
    }
    Ok(full)
}

/// data URL 用的 base64 解码器：标准字母表，但对 `=` 填充**宽容**。
///
/// 这里刻意不用 `STANDARD`：被它替换掉的那份手写解码器直接把 `=` 过滤掉了，
/// 也就是不带填充的 data URL 一样能存图。浏览器侧（`FileReader.readAsDataURL`）
/// 永远带填充，但剪贴板里粘进来的 data URL 未必，收紧成严格模式等于悄悄砍掉
/// 一类已经能用的输入。
const DATA_URL_B64: base64::engine::general_purpose::GeneralPurpose =
    base64::engine::general_purpose::GeneralPurpose::new(
        &base64::alphabet::STANDARD,
        base64::engine::general_purpose::PAD
            .with_decode_padding_mode(base64::engine::DecodePaddingMode::Indifferent),
    );

fn decode_data_url(data_url: &str) -> Result<(String, Vec<u8>), String> {
    let s = data_url.trim();
    let (meta, b64) = s.split_once(',').ok_or("无效的图片数据")?;
    if !meta.starts_with("data:") || !meta.contains(";base64") {
        return Err("仅支持 base64 data URL".into());
    }
    let mime = meta
        .trim_start_matches("data:")
        .split(';')
        .next()
        .unwrap_or("application/octet-stream")
        .to_string();
    let clean: String = b64.chars().filter(|c| !c.is_whitespace()).collect();
    let bytes = DATA_URL_B64
        .decode(&clean)
        .map_err(|_| "图片 base64 解码失败")?;
    Ok((mime, bytes))
}

fn uuid_like() -> String {
    format!(
        "{:x}",
        now() as u64
            ^ (std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.subsec_nanos())
                .unwrap_or(0) as u64)
    )
}

#[tauri::command]
fn save_chat_image(
    app: AppHandle,
    name: String,
    data_url: String,
) -> Result<MessageAttachment, String> {
    let (mime, bytes) = decode_data_url(&data_url)?;
    let mime = if mime.starts_with("image/") {
        mime
    } else {
        mime_from_name(&name)
    };
    if !is_image_mime(&mime) {
        return Err("仅支持 JPEG / PNG / WebP / GIF".into());
    }
    if bytes.len() as u64 > MAX_IMAGE_BYTES {
        return Err(format!("图片不能超过 {} MB", MAX_IMAGE_BYTES / 1024 / 1024));
    }
    let id = format!("img-{}-{}", now(), uuid_like());
    let ext = extension_for_mime(&mime);
    let file_name = format!("{id}.{ext}");
    let dir = attachments_dir(&app)?;
    fs::write(dir.join(&file_name), &bytes).map_err(|e| format!("保存图片失败: {e}"))?;
    let safe_name = if name.trim().is_empty() {
        file_name.clone()
    } else {
        name.trim().chars().take(120).collect()
    };
    Ok(MessageAttachment {
        id,
        name: safe_name,
        mime,
        path: file_name,
        size: Some(bytes.len() as u64),
    })
}

#[tauri::command]
fn load_attachment_data_url(app: AppHandle, relative_path: String) -> Result<String, String> {
    let path = resolve_attachment_path(&app, &relative_path)?;
    let bytes = fs::read(&path).map_err(|e| format!("读取附件失败: {e}"))?;
    if bytes.len() as u64 > MAX_IMAGE_BYTES * 2 {
        return Err("附件过大".into());
    }
    let mime = mime_from_name(path.file_name().and_then(|s| s.to_str()).unwrap_or("x.jpg"));
    Ok(image_data_url(&mime, &bytes))
}

#[derive(serde::Deserialize)]
struct LooseAtt {
    #[serde(default)]
    attachments: Vec<MessageAttachment>,
}

/// 汇总所有仍被引用的附件文件名（单聊 / 群聊 / 会话分支）。
fn collect_referenced_attachments(app: &AppHandle) -> Result<HashSet<String>, String> {
    let mut refs = HashSet::new();
    let conv: HashMap<String, Vec<ChatMessage>> = read_json(&path(app, "conversations.json")?);
    for msgs in conv.values() {
        for m in msgs {
            for a in &m.attachments {
                if !a.path.is_empty() {
                    refs.insert(a.path.clone());
                }
            }
        }
    }
    let gconv: HashMap<String, Vec<GroupMessage>> =
        read_json(&path(app, "group_conversations.json")?);
    for msgs in gconv.values() {
        for m in msgs {
            for a in &m.attachments {
                if !a.path.is_empty() {
                    refs.insert(a.path.clone());
                }
            }
        }
    }
    let branches: HashMap<String, Vec<Branch>> = read_json(&path(app, "branches.json")?);
    for list in branches.values() {
        for b in list {
            if let serde_json::Value::Array(arr) = &b.history {
                for v in arr {
                    if let Ok(msg) = serde_json::from_value::<LooseAtt>(v.clone()) {
                        for a in msg.attachments {
                            if !a.path.is_empty() {
                                refs.insert(a.path.clone());
                            }
                        }
                    }
                }
            }
        }
    }
    Ok(refs)
}

/// 删除目录中未被引用的附件文件，返回 (删除数, 释放字节, 删除文件名)。
fn delete_orphan_attachments(
    dir: &std::path::Path,
    refs: &HashSet<String>,
) -> Result<(usize, u64, Vec<String>), String> {
    if !dir.exists() {
        return Ok((0, 0, Vec::new()));
    }
    let mut deleted = 0usize;
    let mut freed: u64 = 0;
    let mut names = Vec::new();
    for entry in fs::read_dir(dir).map_err(|e| format!("读取附件目录失败: {e}"))? {
        let entry = entry.map_err(|e| e.to_string())?;
        if !entry.file_type().map_err(|e| e.to_string())?.is_file() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if refs.contains(&name) {
            continue;
        }
        if let Ok(meta) = entry.metadata() {
            freed += meta.len();
        }
        fs::remove_file(entry.path()).map_err(|e| format!("删除附件失败: {e}"))?;
        deleted += 1;
        names.push(name);
    }
    Ok((deleted, freed, names))
}

#[tauri::command]
fn cleanup_attachments(app: AppHandle) -> Result<serde_json::Value, String> {
    let dir = config_dir(&app)?.join("attachments");
    let refs = collect_referenced_attachments(&app)?;
    let (deleted, freed, names) = delete_orphan_attachments(&dir, &refs)?;
    Ok(serde_json::json!({"deleted":deleted,"freed_bytes":freed,"deleted_files":names}))
}

#[tauri::command]
fn model_supports_vision(model: String) -> bool {
    supports_vision(&model)
}

fn chat_content_for_model(
    app: &AppHandle,
    model: &str,
    content: &str,
    attachments: &[MessageAttachment],
) -> Result<serde_json::Value, String> {
    let images: Vec<&MessageAttachment> = attachments
        .iter()
        .filter(|a| a.mime.to_lowercase().starts_with("image/"))
        .collect();
    if images.is_empty() {
        return Ok(serde_json::json!(content));
    }
    if supports_vision(model) {
        let mut parts = Vec::new();
        if !content.trim().is_empty() {
            parts.push(serde_json::json!({"type":"text","text":content}));
        } else {
            parts.push(serde_json::json!({"type":"text","text":"请查看图片并回应。"}));
        }
        for img in images.into_iter().take(MAX_IMAGES_PER_MESSAGE) {
            // 历史图片文件可能已丢失（附件回收/目录迁移）。降级为文字占位而不是让
            // 整个会话从此发不出消息——旧版在这里直接返回 Err，一张丢图即永久卡死会话。
            let bytes = match resolve_attachment_path(app, &img.path)
                .and_then(|p| fs::read(&p).map_err(|e| format!("读取图片失败: {e}")))
            {
                Ok(b) => b,
                Err(_) => {
                    parts.push(serde_json::json!({"type":"text","text":format!("（图片 {} 已丢失，无法展示）",img.name)}));
                    continue;
                }
            };
            if bytes.len() as u64 > MAX_IMAGE_BYTES {
                continue;
            }
            let mime = if img.mime.is_empty() {
                mime_from_name(&img.name)
            } else {
                img.mime.clone()
            };
            let url = image_data_url(&mime, &bytes);
            parts.push(serde_json::json!({"type":"image_url","image_url":{"url":url}}));
        }
        Ok(serde_json::Value::Array(parts))
    } else {
        let hint = no_vision_image_hint(attachments, !content.trim().is_empty());
        let body = if content.trim().is_empty() {
            hint
        } else {
            format!("{hint}\n{content}")
        };
        Ok(serde_json::json!(body))
    }
}

fn add_reply_context(content: serde_json::Value, reply: Option<&ReplyRef>) -> serde_json::Value {
    let Some(reply) = reply else { return content };
    let prefix = format!(
        "【这是对 {} 的回复；被引用内容：{}】\n",
        reply.author, reply.preview
    );
    match content {
        serde_json::Value::String(text) => serde_json::Value::String(format!("{prefix}{text}")),
        serde_json::Value::Array(mut parts) => {
            parts.insert(0, serde_json::json!({"type":"text","text":prefix}));
            serde_json::Value::Array(parts)
        }
        other => serde_json::Value::String(format!("{prefix}{other}")),
    }
}

fn text_query_from_history(history: &[ChatMessage]) -> String {
    if let Some(m) = history.iter().rev().find(|m| m.role == "user") {
        merge_attachment_summary(&m.content, &m.attachments, " ")
    } else {
        String::new()
    }
}

#[tauri::command]
async fn send_message(
    app: AppHandle,
    state: State<'_, AppState>,
    character_id: String,
    history: Vec<ChatMessage>,
    request_id: String,
    language: Option<String>,
    branch_id: Option<String>,
) -> Result<ContextPreview, String> {
    let c = load_character(&app, &character_id)?;
    let p = configured_provider(&app, &c.provider_id)?;
    let query = text_query_from_history(&history);
    maybe_capture_memory(&app, &c.id, None, &query)?;
    let summary_key = direct_summary_key(&c.id, branch_id.as_deref());
    let sp = summary_path(&app)?;
    let (mut summaries, existing, already) =
        load_summary_anchor(&sp, &summary_key, history.len(), "对话摘要")?;
    let (kept, summary, dropped) =
        budget_chat(&history[already..], c.context_budget, &existing.summary);
    let summarized_now = already + dropped;
    if dropped > 0 {
        summaries.insert(
            summary_key.clone(),
            ConversationSummary {
                summary: summary.clone(),
                summarized_messages: summarized_now,
                updated_at: now(),
                polished_messages: existing.polished_messages,
            },
        );
        write_json(&sp, &summaries, "对话摘要")?;
    }
    // v3.0：机械摘要积累到一批后用角色模型润色。放到独立后台任务里做，
    // 不占发送路径的时延；本轮仍用机械摘要（与旧行为一致），下一轮起用润色结果。
    // 写回前重读并比对 summarized_messages（简单 CAS），期间有新摘要写入就放弃本次润色，
    // 等下次跨过阈值再润；同一批被并发润色两次是良性的重复开销。
    if needs_summary_polish(summarized_now, existing.polished_messages) && !summary.is_empty() {
        let app2 = app.clone();
        let provider2 = p.clone();
        let model2 = c.model.clone();
        let summary_key2 = summary_key.clone();
        let mech = summary.clone();
        tauri::async_runtime::spawn(async move {
            let polish_messages = vec![
                serde_json::json!({"role":"system","content":SUMMARY_POLISH_PROMPT}),
                serde_json::json!({"role":"user","content":format!("【历史摘要】\n{}",mech.chars().take(4000).collect::<String>())}),
            ];
            // 结局分三种，区别只在「锚点要不要推进」：
            // - 拿到可用正文 → 存润色结果，锚点推进。
            // - **确定性**失败 → 机械摘要留着不动，但锚点照样推进。不推进的话
            //   `needs_summary_polish` 恒真，**每条消息**都会再发一次注定拿不到正文的
            //   请求。量过三种确定性失败，修之前每一种都是 5 条消息发 5 次（正常型号
            //   只发 1 次）：额度被思维链吃光（2026-08-22，每次按满额思维链计费）、
            //   HTTP 2xx 但正文不是 JSON、401/404 这类配置错了的码（2026-08-23）。
            //   等下一批摘要跨过阈值，`summarized_messages` 变了，自然会再试一次。
            // - **临时**失败（网络、超时、5xx、429、408）→ 什么都不动，下条消息重试。
            let polished =
                match complete_once_reporting(&provider2, &model2, 0.3, polish_messages, 240).await
                {
                    Ok(Completion::Text(text)) => clean_summary_output(&text, 800),
                    Ok(Completion::TruncatedEmpty | Completion::Unusable(_)) => None,
                    Err(_) => return,
                };
            let Ok(sp2) = summary_path(&app2) else { return };
            let mut fresh: HashMap<String, ConversationSummary> = read_json(&sp2);
            let Some(cur) = fresh.get(&summary_key2) else {
                return;
            };
            if cur.summarized_messages != summarized_now {
                return;
            }
            // 润色没成时保留磁盘上那份机械摘要原文（CAS 已确认锚点没变，它就是这一批的）。
            let summary_text = polished.unwrap_or_else(|| cur.summary.clone());
            fresh.insert(
                summary_key2,
                ConversationSummary {
                    summary: summary_text,
                    summarized_messages: summarized_now,
                    updated_at: now(),
                    polished_messages: summarized_now,
                },
            );
            let _ = write_json(&sp2, &fresh, "对话摘要");
        });
    }
    let w = layer_weights(&c.weights);
    let (mem_text, mem_hits) = memory_context(&app, &c, None);
    let (rag_text, rag_hits) =
        rag_context(&app, &c.id, &query, rag_limit_for_weight(w.knowledge)).await;
    let lang = language.as_deref().unwrap_or("zh");
    let system = build_direct_system_prompt(&DirectPromptParts {
        lang,
        system_prompt: &c.system_prompt,
        persona: w.persona,
        mem_text: &mem_text,
        rag_text: &rag_text,
        summary: &summary,
        model: &c.model,
        has_images: kept.iter().any(|m| message_has_images(&m.attachments)),
    });
    let mut messages = vec![serde_json::json!({"role":"system","content":system})];
    for m in &kept {
        let content = add_reply_context(
            chat_content_for_model(&app, &c.model, &m.content, &m.attachments)?,
            m.reply_to.as_ref(),
        );
        messages.push(serde_json::json!({"role":m.role,"content":content}));
    }
    stream_completion(
        &app,
        &state,
        &p,
        &c.model,
        c.temperature,
        messages,
        &request_id,
    )
    .await?;
    Ok(ContextPreview {
        estimated_tokens: kept
            .iter()
            .map(|m| {
                estimate_tokens(&m.content)
                    + if message_has_images(&m.attachments) {
                        800
                    } else {
                        0
                    }
            })
            .sum(),
        budget: c.context_budget,
        summary_used: !summary.is_empty(),
        kept_messages: kept.len(),
        memory_hits: mem_hits,
        knowledge_hits: rag_hits,
    })
}

/// 返回 Ok(true)=发言保留；Ok(false)=触发防复读护栏，前端应静默跳过该发言者
/// （轮次继续，不再报错停轮）。护栏只防「一个人多次发重复消息」：
/// 与自己近期发言雷同才拦；跟别人复读不限次数、不假设有多少成员参与玩梗，
/// 见 is_self_repetition。
#[allow(clippy::too_many_arguments)] // 参数名是稳定的 Tauri IPC 契约，合并会破坏前端 invoke 形状。
#[tauri::command]
async fn send_group_message(
    app: AppHandle,
    state: State<'_, AppState>,
    group_id: String,
    speaker_id: String,
    history: Vec<GroupMessage>,
    request_id: String,
    language: Option<String>,
    branch_id: Option<String>,
) -> Result<bool, String> {
    let g: GroupChat = read_json::<Vec<GroupChat>>(&path(&app, "groups.json")?)
        .into_iter()
        .find(|g| g.id == group_id)
        .ok_or("找不到群聊")?;
    if !g.member_ids.contains(&speaker_id) {
        return Err("该角色不在群聊中".into());
    }
    let c = load_character(&app, &speaker_id)?;
    let p = configured_provider(&app, &c.provider_id)?;
    let query = {
        let last = history.last();
        if let Some(m) = last {
            merge_attachment_summary(&m.content, &m.attachments, " ")
        } else {
            String::new()
        }
    };
    if let Some(u) = history.iter().rev().find(|m| m.sender_type == "user") {
        let mem = merge_attachment_summary(&u.content, &u.attachments, " ");
        maybe_capture_memory(
            &app,
            &c.id,
            if g.shared_memory_enabled {
                Some(&g.id)
            } else {
                None
            },
            &mem,
        )?;
    }
    let chars = read_characters(&app)?;
    let members = g
        .member_ids
        .iter()
        .filter_map(|id| chars.iter().find(|c| &c.id == id))
        .map(|c| c.name.clone())
        .collect::<Vec<_>>()
        .join("、");
    let recent = history
        .iter()
        .rev()
        .filter(|m| m.sender_type == "character")
        .take(4)
        .map(|m| m.content.clone())
        .collect::<Vec<_>>();
    let summaries_path = path(&app, "group_summaries.json")?;
    let summary_key = group_summary_key(&g.id, &c.id, branch_id.as_deref());
    let (mut summaries, existing, already) =
        load_summary_anchor(&summaries_path, &summary_key, history.len(), "群聊摘要")?;
    let (kept, summary, dropped) =
        budget_group(&history[already..], c.context_budget, &existing.summary);
    if dropped > 0 {
        summaries.insert(
            summary_key,
            ConversationSummary {
                summary: summary.clone(),
                summarized_messages: already + dropped,
                updated_at: now(),
                polished_messages: existing.polished_messages,
            },
        );
        write_json(&summaries_path, &summaries, "群聊摘要")?;
    }
    let transcript = group_transcript(&kept, c.context_budget.saturating_sub(1200));
    let w = layer_weights(&c.weights);
    let lang = language.as_deref().unwrap_or("zh");
    let rag_text = rag_context(&app, &c.id, &query, rag_limit_for_weight(w.knowledge))
        .await
        .0;
    let mem_text = memory_context(&app, &c, g.shared_memory_enabled.then_some(g.id.as_str())).0;
    let system = build_group_system_prompt(&GroupPromptParts {
        lang,
        system_prompt: &c.system_prompt,
        persona: w.persona,
        group_name: &g.name,
        speaker_name: &c.name,
        members: &members,
        natural_flow: g.natural_flow,
        mem_text: &mem_text,
        rag_text: &rag_text,
        summary: &summary,
        recent: &recent.join("\n"),
        model: &c.model,
        has_images: history.iter().any(|m| message_has_images(&m.attachments)),
    });
    let user_text = group_turn_prompt(&transcript);
    let user_content = if supports_vision(&c.model) {
        if let Some(u) = history
            .iter()
            .rev()
            .find(|m| m.sender_type == "user" && message_has_images(&m.attachments))
        {
            chat_content_for_model(
                &app,
                &c.model,
                &format!("{user_text}\n\n（以下为最近用户图片）"),
                &u.attachments,
            )?
        } else {
            serde_json::json!(user_text)
        }
    } else if let Some(u) = history
        .iter()
        .rev()
        .find(|m| m.sender_type == "user" && message_has_images(&m.attachments))
    {
        let hint = no_vision_image_hint(&u.attachments, !u.content.trim().is_empty());
        serde_json::json!(format!("{hint}\n{user_text}"))
    } else {
        serde_json::json!(user_text)
    };
    let messages = vec![
        serde_json::json!({"role":"system","content":system}),
        serde_json::json!({"role":"user","content":user_content}),
    ];
    let output = stream_completion(
        &app,
        &state,
        &p,
        &c.model,
        c.temperature,
        messages,
        &request_id,
    )
    .await?;
    // 防复读只看发言者自己：与本人最近 3 条发言雷同才拦（转圈=卡死循环）；
    // 跟别人的话不限次数，复读机式玩梗放行。
    let own_recent: Vec<String> = history
        .iter()
        .rev()
        .filter(|m| m.sender_type == "character" && m.sender_id.as_deref() == Some(c.id.as_str()))
        .take(3)
        .map(|m| m.content.clone())
        .collect();
    if is_self_repetition(&output, &own_recent) {
        return Ok(false);
    }
    Ok(true)
}

fn group_planning_text<'a>(history: &'a [GroupMessage], mode: &str) -> &'a str {
    if mode == "role_selected" {
        history.last().map(|m| m.content.as_str()).unwrap_or("")
    } else {
        history
            .iter()
            .rev()
            .find(|m| m.sender_type == "user")
            .map(|m| m.content.as_str())
            .or_else(|| history.last().map(|m| m.content.as_str()))
            .unwrap_or("")
    }
}

#[tauri::command]
async fn plan_group_speakers(
    app: AppHandle,
    group_id: String,
    history: Vec<GroupMessage>,
    rounds: u8,
) -> Result<Vec<String>, String> {
    let g = read_json::<Vec<GroupChat>>(&path(&app, "groups.json")?)
        .into_iter()
        .find(|g| g.id == group_id)
        .ok_or("找不到群聊")?;
    let chars = read_characters(&app)?;
    let members = g
        .member_ids
        .iter()
        .filter_map(|id| {
            chars
                .iter()
                .find(|c| &c.id == id)
                .map(|c| (id.clone(), c.name.clone()))
        })
        .collect::<Vec<_>>();
    if members.len() < 2 {
        return Err("群聊至少需要两个有效角色".into());
    }
    let last = group_planning_text(&history, &g.speaking_mode);
    let seed = now() as usize + history.len();
    let waves = rounds.clamp(1, 3) as usize;
    if !g.natural_flow {
        return Ok(plan_natural_speaker_ids(
            &g.member_ids,
            &members,
            last,
            waves,
            &g.speaking_mode,
            g.next_speaker_id.as_deref(),
            seed,
            g.quieter,
        ));
    }
    // 智能编排：每成员近 3 条发言拼接作对照文本；配置外部 embedding 时用语义余弦
    // 一批算话题分（实测词面 n-gram 在真实闲聊上无区分度），失败或未配置回退词面分（仅排序不裁剪）。
    let mems = read_memories(&app).unwrap_or_default();
    let last_speaker = history
        .iter()
        .rev()
        .find(|m| m.sender_type == "character")
        .and_then(|m| m.sender_id.clone());
    let name_of = |id: &String| {
        chars
            .iter()
            .find(|c| &c.id == id)
            .map(|c| c.name.clone())
            .unwrap_or_default()
    };
    let member_texts: Vec<String> = g
        .member_ids
        .iter()
        .map(|id| {
            history
                .iter()
                .rev()
                .filter(|m| m.sender_id.as_ref() == Some(id))
                .take(3)
                .map(|m| m.content.clone())
                .collect::<Vec<_>>()
                .join(" ")
        })
        .collect();
    let mut scores = vec![0.0f32; g.member_ids.len()];
    let mut semantic = false;
    let cfg = read_rag_config(&app);
    if !embedding_source(&cfg).is_empty() && !last.trim().is_empty() {
        if let Ok(provider) = configured_provider(&app, &cfg.embedding_provider_id) {
            let mut inputs = vec![last.to_string()];
            // 空近况用占位符对齐批次；其得分保持 0（下面按 has_history 豁免裁剪）。
            inputs.extend(member_texts.iter().map(|t| {
                if t.trim().is_empty() {
                    "。".to_string()
                } else {
                    t.clone()
                }
            }));
            if let Ok(vecs) = fetch_embeddings(&provider, &cfg.embedding_model, &inputs).await {
                if vecs.len() == inputs.len() {
                    for i in 0..g.member_ids.len() {
                        if !member_texts[i].trim().is_empty() {
                            scores[i] = dense_cosine(&vecs[0], &vecs[i + 1]).max(0.0);
                        }
                    }
                    semantic = true;
                }
            }
        }
    }
    if !semantic {
        for i in 0..g.member_ids.len() {
            scores[i] = topic_affinity(last, &[member_texts[i].clone()]);
        }
    }
    let signals: Vec<MemberSignal> = g
        .member_ids
        .iter()
        .enumerate()
        .map(|(i, id)| {
            let related_to_last = last_speaker
                .as_ref()
                .filter(|ls| *ls != id)
                .map(|ls| {
                    let a = name_of(id);
                    let b = name_of(ls);
                    !a.is_empty()
                        && !b.is_empty()
                        && mems.iter().any(|m| {
                            !m.archived
                                && ((m.character_id.as_ref() == Some(id) && m.content.contains(&b))
                                    || (m.character_id.as_ref() == Some(ls)
                                        && m.content.contains(&a)))
                        })
                })
                .unwrap_or(false);
            MemberSignal {
                id: id.clone(),
                topic_score: scores[i],
                related_to_last,
                has_history: !member_texts[i].trim().is_empty(),
            }
        })
        .collect();
    Ok(plan_natural_flow_ids(
        &g.member_ids,
        &members,
        last,
        waves,
        &g.speaking_mode,
        g.next_speaker_id.as_deref(),
        seed,
        g.quieter,
        &signals,
        semantic,
    ))
}
#[tauri::command]
fn list_session_previews(app: AppHandle) -> Result<Vec<SessionPreview>, String> {
    let mut out = Vec::new();
    let conv: HashMap<String, Vec<ChatMessage>> = read_json(&path(&app, "conversations.json")?);
    for (id, history) in conv {
        if let Some((sender_type, text, ts)) = direct_preview(&history) {
            out.push(SessionPreview {
                kind: "direct".into(),
                id,
                sender_type,
                sender_name: String::new(),
                text,
                ts,
            });
        }
    }
    let gconv: HashMap<String, Vec<GroupMessage>> =
        read_json(&path(&app, "group_conversations.json")?);
    for (id, history) in gconv {
        if let Some((sender_type, sender_name, text, ts)) = group_preview(&history) {
            out.push(SessionPreview {
                kind: "group".into(),
                id,
                sender_type,
                sender_name,
                text,
                ts,
            });
        }
    }
    Ok(out)
}
#[tauri::command]
fn search_sessions(app: AppHandle, query: String) -> Result<Vec<SessionSearchHit>, String> {
    let mut out = Vec::new();
    if query.trim().is_empty() {
        return Ok(out);
    }
    let conv: HashMap<String, Vec<ChatMessage>> = read_json(&path(&app, "conversations.json")?);
    for (id, history) in conv {
        let joined = history
            .iter()
            .map(|m| m.content.as_str())
            .collect::<Vec<_>>()
            .join("\n");
        if let Some((snippet, count)) = search_snippet(&joined, &query, 12) {
            out.push(SessionSearchHit {
                kind: "direct".into(),
                id,
                snippet,
                count,
            });
        }
    }
    let gconv: HashMap<String, Vec<GroupMessage>> =
        read_json(&path(&app, "group_conversations.json")?);
    for (id, history) in gconv {
        let joined = history
            .iter()
            .map(|m| m.content.as_str())
            .collect::<Vec<_>>()
            .join("\n");
        if let Some((snippet, count)) = search_snippet(&joined, &query, 12) {
            out.push(SessionSearchHit {
                kind: "group".into(),
                id,
                snippet,
                count,
            });
        }
    }
    Ok(out)
}
#[tauri::command]
fn cancel_request(state: State<'_, AppState>, request_id: String) -> bool {
    state.cancel(&request_id)
}
#[tauri::command]
fn data_location(app: AppHandle) -> Result<DataLocation, String> {
    let (dir, portable) = storage::data_location(&app)?;
    Ok(DataLocation { dir, portable })
}
#[tauri::command]
fn data_version() -> u32 {
    migrations::CURRENT_DATA_VERSION
}
#[tauri::command]
fn backup_all(app: AppHandle) -> Result<String, String> {
    let p = storage::backup_all(&app)?;
    Ok(p.to_string_lossy().into_owned())
}
#[tauri::command]
fn list_backups(app: AppHandle) -> Result<Vec<(String, u64)>, String> {
    storage::list_backups(&app)
}
#[tauri::command]
fn restore_backup(app: AppHandle, backup_name: String) -> Result<(), String> {
    storage::restore_backup(&app, &backup_name)
}

// cfg(not(test))：测试编译下 AppHandle 别名为 MockRuntime，与 Wry Builder 不兼容；
// run() 只在正常构建里编译（main.rs 走的就是正常构建的 lib）。
#[cfg(not(test))]
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(AppState::default())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init())
        .setup(|app| {
            let h = app.handle().clone();
            if let Err(e) = migrations::run_migrations(&h) {
                eprintln!("数据迁移失败: {e}");
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            list_characters,
            save_character,
            delete_character,
            list_providers,
            save_providers,
            has_any_provider,
            test_provider,
            load_conversation,
            save_conversation,
            clear_conversation,
            export_conversation,
            list_groups,
            save_group,
            delete_group,
            load_group_conversation,
            save_group_conversation,
            clear_group_conversation,
            export_group_conversation,
            list_memories,
            save_memory,
            delete_memory,
            consolidate_memories,
            extract_memories_llm,
            list_knowledge_documents,
            import_knowledge_document,
            import_knowledge_pdf,
            delete_knowledge_document,
            debug_retrieval,
            get_rag_config,
            set_rag_config,
            reindex_knowledge,
            save_chat_image,
            load_attachment_data_url,
            model_supports_vision,
            send_message,
            send_group_message,
            plan_group_speakers,
            list_session_previews,
            search_sessions,
            cancel_request,
            data_location,
            data_version,
            backup_all,
            list_backups,
            restore_backup,
            export_character_card,
            import_character_card,
            list_branches,
            load_branch,
            create_branch,
            delete_branch,
            update_branch,
            character_relations,
            cleanup_attachments
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    use super::*;
    /// `decode_data_url` 用的解码器换成了 base64 crate。手写那份对 `=` 填充是不管的，
    /// 这里把「带填充 / 不带填充 / 中间有换行」三种都钉住，防止有人顺手改成 `STANDARD`
    /// 把宽容度收掉。
    #[test]
    fn data_url_decode_tolerates_missing_padding() {
        // "hi!" -> "aGkh"（3 字节整除，无填充）；"hi" -> "aGk=" / "aGk"
        let padded = decode_data_url("data:image/png;base64,aGk=").expect("padded");
        let bare = decode_data_url("data:image/png;base64,aGk").expect("unpadded");
        assert_eq!(padded.1, b"hi");
        assert_eq!(bare.1, b"hi");
        assert_eq!(padded.0, "image/png");
        let wrapped = decode_data_url("data:image/png;base64,aG\n kh").expect("whitespace");
        assert_eq!(wrapped.1, b"hi!");
        assert!(decode_data_url("data:image/png;base64,a*k=").is_err());
        assert!(decode_data_url("data:image/png,notbase64").is_err());
    }
    #[test]
    fn relation_graph_group_and_memory() {
        let chars = vec![
            Character {
                id: "a".into(),
                name: "Alice".into(),
                avatar: "A".into(),
                greeting: "".into(),
                provider_id: "deepseek".into(),
                model: "m".into(),
                temperature: 1.0,
                system_prompt: "".into(),
                weights: serde_json::json!({}),
                memory_enabled: true,
                memory_strength: 0.7,
                context_budget: 6000,
            },
            Character {
                id: "b".into(),
                name: "Bob".into(),
                avatar: "B".into(),
                greeting: "".into(),
                provider_id: "deepseek".into(),
                model: "m".into(),
                temperature: 1.0,
                system_prompt: "".into(),
                weights: serde_json::json!({}),
                memory_enabled: true,
                memory_strength: 0.7,
                context_budget: 6000,
            },
            Character {
                id: "c".into(),
                name: "Cara".into(),
                avatar: "C".into(),
                greeting: "".into(),
                provider_id: "deepseek".into(),
                model: "m".into(),
                temperature: 1.0,
                system_prompt: "".into(),
                weights: serde_json::json!({}),
                memory_enabled: true,
                memory_strength: 0.7,
                context_budget: 6000,
            },
        ];
        let groups = vec![GroupChat {
            id: "g".into(),
            name: "群".into(),
            avatar: "".into(),
            member_ids: vec!["a".into(), "b".into(), "c".into()],
            auto_rounds: 1,
            speaking_mode: "sequential".into(),
            next_speaker_id: None,
            shared_memory_enabled: false,
            quieter: false,
            natural_flow: false,
        }];
        let mems = vec![Memory {
            id: "m1".into(),
            scope: "character_private".into(),
            character_id: Some("a".into()),
            group_id: None,
            kind: "relationship".into(),
            content: "Alice 和 Bob 是老朋友".into(),
            confidence: 0.8,
            importance: 0.6,
            created_at: 1,
            updated_at: 1,
            archived: false,
            source: String::new(),
        }];
        let g = build_relation_graph(&chars, &groups, &mems);
        assert_eq!(g.nodes.len(), 3);
        assert_eq!(g.edges.len(), 3, "a-b,a-c,b-c");
        assert!(
            g.edges.iter().any(|e| e.kind == "memory"),
            "a-b memory edge upgraded"
        );
    }
    #[test]
    fn attachment_gc_deletes_only_unreferenced() {
        let dir = std::env::temp_dir().join(format!("ct_gc_{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("keep.png"), "keep").unwrap();
        fs::write(dir.join("orphan.jpg"), "orphan").unwrap();
        let refs: HashSet<String> = ["keep.png".into()].into_iter().collect();
        let (deleted, freed, names) = delete_orphan_attachments(&dir, &refs).unwrap();
        assert_eq!(deleted, 1);
        assert_eq!(names, vec!["orphan.jpg".to_string()]);
        assert!(freed > 0);
        assert!(dir.join("keep.png").exists());
        assert!(!dir.join("orphan.jpg").exists());
        let _ = fs::remove_dir_all(&dir);
    }
    #[test]
    fn chunk_cache_hits_and_invalidates_on_change() {
        let dir = std::env::temp_dir().join(format!("ct_ckcache_{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let p = dir.join("knowledge_chunks.json");
        let mk = |text: &str| {
            vec![KnowledgeChunk {
                id: "c1".into(),
                document_id: "d".into(),
                character_id: "a".into(),
                ordinal: 0,
                text: text.into(),
                vector: HashMap::new(),
                dense: vec![],
                vector_source: String::new(),
            }]
        };
        write_json(&p, &mk("第一版"), "t").unwrap();
        let a = read_chunks_cached_at(&p);
        let b = read_chunks_cached_at(&p);
        assert!(
            std::sync::Arc::ptr_eq(&a, &b),
            "文件未变化时命中缓存（同一份 Arc）"
        );
        write_json(&p, &mk("第二版更长的内容"), "t").unwrap();
        let c = read_chunks_cached_at(&p);
        assert_eq!(c[0].text, "第二版更长的内容", "文件变化后自动取到新数据");
        invalidate_chunk_cache();
        let d = read_chunks_cached_at(&p);
        assert_eq!(d[0].text, "第二版更长的内容");
        let _ = fs::remove_dir_all(dir);
    }
    /// 等长改写是最容易骗过「mtime+大小」这条缓存判据的情形。本机的时间戳精度是
    /// 环境属性、不该被断言（实测结论记在 `write_chunks` 上方），所以这里断言的是
    /// `write_chunks` 自己的保证：写完之后下一次读一定是新数据。观测到的大小与
    /// mtime 变化打印出来，`cargo test write_chunks -- --nocapture` 可见。
    #[test]
    fn write_chunks_next_read_is_fresh_at_identical_size() {
        let env = crate::storage::test_env::scoped_data_dir("write-chunks-fresh");
        let app = runtime::test_app();
        let h = app.handle().clone();
        let p = path(&h, "knowledge_chunks.json").unwrap();
        assert!(p.starts_with(&env.dir), "测试写到了 scoped 数据目录外");
        let mk = |text: &str| {
            vec![KnowledgeChunk {
                id: "c1".into(),
                document_id: "d".into(),
                character_id: "a".into(),
                ordinal: 0,
                text: text.into(),
                vector: HashMap::new(),
                dense: vec![],
                vector_source: String::new(),
            }]
        };
        write_chunks(&h, &mk("第一版")).unwrap();
        assert_eq!(read_chunks_cached_at(&p)[0].text, "第一版");
        let before = fs::metadata(&p).unwrap();
        write_chunks(&h, &mk("第二版")).unwrap();
        let after = fs::metadata(&p).unwrap();
        assert_eq!(before.len(), after.len(), "这条测试的前提是两次写等长");
        println!(
            "CHUNK_WRITE len={} mtime_changed={}",
            after.len(),
            before.modified().unwrap() != after.modified().unwrap()
        );
        assert_eq!(
            read_chunks_cached_at(&p)[0].text,
            "第二版",
            "write_chunks 之后下一次读必须是新数据"
        );
    }
    #[test]
    fn attachment_rel_path_rejects_traversal() {
        assert!(is_safe_attachment_rel("img.png"));
        assert!(is_safe_attachment_rel("sub/img.png"));
        assert!(!is_safe_attachment_rel(""));
        assert!(!is_safe_attachment_rel("../secrets.dat"));
        assert!(!is_safe_attachment_rel("a/../../x"));
        assert!(!is_safe_attachment_rel("/etc/passwd"));
        assert!(!is_safe_attachment_rel("C:\\Windows\\evil.exe"));
        assert!(!is_safe_attachment_rel("..\\up.png"));
        assert!(!is_safe_attachment_rel("img.png:stream"));
    }
    #[test]
    fn legacy_character_defaults() {
        let v = serde_json::json!({"id":"x","name":"x","avatar":"x","greeting":"","model":"m","temperature":1.0,"system_prompt":"x"});
        let c: Character = serde_json::from_value(v).unwrap();
        assert_eq!(c.provider_id, "deepseek");
        assert!(c.memory_enabled);
    }
    #[test]
    fn presets() {
        let providers = default_providers();
        let deepseek = providers.iter().find(|p| p.id == "deepseek").unwrap();
        assert_eq!(deepseek.api_url, DEEPSEEK_BASE_URL);
        assert_eq!(deepseek.default_model, DEEPSEEK_DEFAULT_MODEL);
        let ids: HashSet<_> = providers.into_iter().map(|p| p.id).collect();
        for id in [
            "deepseek",
            "openai",
            "gemini",
            "moonshot",
            "qwen",
            "siliconflow",
            "custom",
        ] {
            assert!(ids.contains(id));
        }
    }
}

/// 命令层集成测试：MockRuntime 句柄 + 临时数据目录 + 本地 mock 模型服务器，
/// 驱动真实命令函数全路径（此前 e2e-mock 只测文件读写，未覆盖 Rust 命令层）。
#[cfg(test)]
mod command_tests {
    use super::*;
    #[test]
    fn branch_ids_are_not_second_granularity() {
        let a = new_branch_id();
        let b = new_branch_id();
        assert_ne!(a, b);
        assert!(a.matches('-').count() >= 2);
        assert!(b.matches('-').count() >= 2);
    }
    use crate::storage::test_env;
    use tauri::Manager;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    fn test_runtime() -> tokio::runtime::Runtime {
        tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .build()
            .unwrap()
    }

    fn fixture_character(id: &str, provider_id: &str, context_budget: usize) -> Character {
        Character {
            id: id.into(),
            name: format!("角色{id}"),
            avatar: "T".into(),
            greeting: String::new(),
            provider_id: provider_id.into(),
            model: "m".into(),
            temperature: 0.7,
            system_prompt: "测试角色".into(),
            weights: serde_json::json!({}),
            memory_enabled: false,
            memory_strength: 0.5,
            context_budget,
        }
    }

    fn chat_msg(role: &str, content: &str) -> ChatMessage {
        ChatMessage {
            role: role.into(),
            content: content.into(),
            ..Default::default()
        }
    }

    /// 全部角色的历史存在同一个 `conversations.json` 里，所以每存一条消息走的都是
    /// 「读整份 → 换掉其中一个键 → 整份写回」。这条路上有三种坏法，一种都不编译错、
    /// 也不动任何被门禁 grep 的字面量，只会安静地丢数据；2026-08-22 拿变异量过，
    /// 此前的 139 项测试三条全绿：
    ///   ① 存盘时不读旧文件 → 别的角色的历史整体消失；
    ///   ② `insert` 换成 `entry().or_insert()` → 同一角色第二次存盘静默失效；
    ///   ③ 取历史时不按 id 取而是「返回某一个」→ 角色少的时候看起来还是对的。
    /// 三个角色各给一句不同的话，是为了让 ③ 必然红：那种坏法下三次读回的是同一份，
    /// 三条断言至少两条对不上，不存在碰巧全过的运气。
    #[test]
    fn conversations_share_one_file_so_saves_must_not_clobber_others() {
        let env = test_env::scoped_data_dir("cmd-conv-isolation");
        let app = runtime::test_app();
        let h = app.handle().clone();

        save_conversation(h.clone(), "a".into(), vec![chat_msg("user", "甲的第一句")]).unwrap();
        save_conversation(h.clone(), "b".into(), vec![chat_msg("user", "乙的第一句")]).unwrap();
        save_conversation(h.clone(), "c".into(), vec![chat_msg("user", "丙的第一句")]).unwrap();
        // 第二次存甲：读整份、换掉 a、写回。乙丙必须原样留着。
        save_conversation(
            h.clone(),
            "a".into(),
            vec![
                chat_msg("user", "甲的第一句"),
                chat_msg("assistant", "甲的第二句"),
            ],
        )
        .unwrap();

        let content = |cid: &str| -> Vec<String> {
            load_conversation(h.clone(), cid.into())
                .into_iter()
                .map(|m| m.content)
                .collect()
        };
        assert_eq!(
            content("a"),
            vec!["甲的第一句".to_string(), "甲的第二句".to_string()],
            "第二次存盘必须真的落盘"
        );
        assert_eq!(content("b"), vec!["乙的第一句".to_string()], "存甲不许动乙");
        assert_eq!(content("c"), vec!["丙的第一句".to_string()], "存甲不许动丙");

        // 直接看磁盘：三个键在同一个文件里，且没有多出第四个。
        let on_disk: HashMap<String, Vec<ChatMessage>> =
            read_json(&env.dir.join("conversations.json"));
        let mut keys: Vec<&str> = on_disk.keys().map(|k| k.as_str()).collect();
        keys.sort();
        assert_eq!(keys, vec!["a", "b", "c"]);
    }

    /// 群聊那半边是同一个形状（`group_conversations.json` 一个文件装全部群），
    /// 于是同样的三种坏法在这边也成立——量过，上面那条用例接不住群这一路（它只碰单聊命令），
    /// 而在补这条之前，「存一个群把别的群整体写没」和「第二次存盘静默失效」两个变异都是全绿。
    #[test]
    fn group_conversations_share_one_file_so_saves_must_not_clobber_others() {
        let env = test_env::scoped_data_dir("cmd-group-conv-isolation");
        let app = runtime::test_app();
        let h = app.handle().clone();
        let said = |gid: &str| GroupMessage {
            id: format!("m-{gid}"),
            sender_type: "user".into(),
            sender_name: "我".into(),
            content: format!("{gid} 群里的第一句"),
            ..Default::default()
        };

        for gid in ["g1", "g2", "g3"] {
            save_group_conversation(h.clone(), gid.into(), vec![said(gid)]).unwrap();
        }
        // 第二次存 g1：读整份、换掉 g1、写回。g2/g3 必须原样留着。
        save_group_conversation(
            h.clone(),
            "g1".into(),
            vec![
                said("g1"),
                GroupMessage {
                    id: "m-g1-2".into(),
                    sender_type: "character".into(),
                    sender_name: "甲".into(),
                    content: "g1 群里的第二句".into(),
                    ..Default::default()
                },
            ],
        )
        .unwrap();

        let content = |gid: &str| -> Vec<String> {
            load_group_conversation(h.clone(), gid.into())
                .unwrap()
                .into_iter()
                .map(|m| m.content)
                .collect()
        };
        assert_eq!(
            content("g1"),
            vec!["g1 群里的第一句".to_string(), "g1 群里的第二句".to_string()],
            "第二次存盘必须真的落盘"
        );
        assert_eq!(
            content("g2"),
            vec!["g2 群里的第一句".to_string()],
            "存 g1 不许动 g2"
        );
        assert_eq!(
            content("g3"),
            vec!["g3 群里的第一句".to_string()],
            "存 g1 不许动 g3"
        );

        let on_disk: HashMap<String, Vec<GroupMessage>> =
            read_json(&env.dir.join("group_conversations.json"));
        let mut keys: Vec<&str> = on_disk.keys().map(|k| k.as_str()).collect();
        keys.sort();
        assert_eq!(keys, vec!["g1", "g2", "g3"]);
    }

    #[test]
    fn role_selected_planning_inherits_latest_role_handoff() {
        let history = vec![
            GroupMessage {
                id: "u".into(),
                sender_type: "user".into(),
                sender_name: "我".into(),
                content: "@Alice 先说".into(),
                ..Default::default()
            },
            GroupMessage {
                id: "a".into(),
                sender_type: "character".into(),
                sender_id: Some("alice".into()),
                sender_name: "Alice".into(),
                content: "@Bob 你接着说".into(),
                ..Default::default()
            },
        ];
        assert_eq!(
            group_planning_text(&history, "role_selected"),
            "@Bob 你接着说"
        );
        assert_eq!(group_planning_text(&history, "sequential"), "@Alice 先说");
    }

    /// 长历史夹具：正文避开记忆规则的触发词，只为撑爆 token 预算。
    fn long_history(n: usize) -> Vec<ChatMessage> {
        (0..n)
            .map(|i| {
                let role = if i % 2 == 0 { "user" } else { "assistant" };
                chat_msg(
                    role,
                    &format!("这是第{i}段聊天正文，用来撑爆上下文预算。").repeat(12),
                )
            })
            .collect()
    }

    /// 本地 mock 模型服务器：对任何请求回一段固定 SSE 增量。
    /// accept 循环容忍同一测试内的多次请求（含后台摘要润色任务——其响应对
    /// complete_once 来说不是合法 JSON，任务会安全地提前返回）。
    async fn spawn_chat_server() -> std::net::SocketAddr {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let mut request = vec![0_u8; 65536];
                    let _ = socket.read(&mut request).await;
                    let body = format!(
                        "data: {}\ndata: [DONE]\n",
                        serde_json::json!({"choices":[{"delta":{"content":"好的"}}]})
                    );
                    let response = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n{body}"
                    );
                    let _ = socket.write_all(response.as_bytes()).await;
                });
            }
        });
        addr
    }

    fn read_summaries(dir: &std::path::Path) -> HashMap<String, ConversationSummary> {
        read_json(&dir.join("conversation_summaries.json"))
    }

    /// 双模 mock：`stream:true` 回固定 SSE（主回复走这条），`stream:false` 回指定的整段
    /// HTTP 响应（摘要润色的 `complete_once_reporting` 走这条）并计数。计数是重点——
    /// 只断言最终落盘内容的话，「每条消息都重发一次注定失败的请求」这种纯浪费全绿。
    async fn spawn_polish_server(
        polish_response: &'static str,
    ) -> (
        std::net::SocketAddr,
        std::sync::Arc<std::sync::atomic::AtomicUsize>,
    ) {
        let calls = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let sink = calls.clone();
        tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let sink = sink.clone();
                tokio::spawn(async move {
                    let mut buf = vec![0_u8; 65536];
                    let n = socket.read(&mut buf).await.unwrap_or(0);
                    let streaming = String::from_utf8_lossy(&buf[..n]).contains("\"stream\":true");
                    let response = if streaming {
                        let body = format!(
                            "data: {}\ndata: [DONE]\n",
                            serde_json::json!({"choices":[{"delta":{"content":"好的"}}]})
                        );
                        format!("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n{body}")
                    } else {
                        sink.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                        polish_response.to_string()
                    };
                    let _ = socket.write_all(response.as_bytes()).await;
                });
            }
        });
        (addr, calls)
    }

    fn json_200(body: &str) -> String {
        format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            body.len(),
            body
        )
    }

    /// 发 `rounds` 条消息（每条都够长、都会触发摘要），返回（非流式请求次数, 落盘的摘要）。
    async fn run_polish_rounds(
        tag: &str,
        polish_response: &'static str,
        rounds: usize,
    ) -> (usize, Option<ConversationSummary>) {
        let env = test_env::scoped_data_dir(tag);
        let app = runtime::test_app();
        let h = app.handle().clone();
        let (addr, calls) = spawn_polish_server(polish_response).await;
        write_providers_json(
            &h,
            &[AiProvider {
                id: "mock".into(),
                name: "Mock".into(),
                api_url: format!("http://{addr}"),
                default_model: "m".into(),
                api_key: String::new(),
                enabled: true,
            }],
        )
        .unwrap();
        fs::write(env.dir.join(EXAMPLE_SEED_MARKER), "seeded once").unwrap();
        write_characters(&h, &[fixture_character("c1", "mock", 1000)]).unwrap();
        for i in 0..rounds {
            send_message(
                h.clone(),
                app.state(),
                "c1".into(),
                long_history(40),
                format!("req-{i}"),
                None,
                None,
            )
            .await
            .unwrap();
            // 润色是后台任务，等它跑完再看下一轮（不等的话计数会偏低，量出来的结论会反
            // 过来）。这一等躲不掉：本函数量的是「后面几轮**没有**再发请求」，缺席只能
            // 靠时间等出来。
            tokio::time::sleep(std::time::Duration::from_millis(400)).await;
        }
        // 收尾必须等到静默：`scoped_data_dir` 的守卫一掉，`OVERRIDE` 就归 None、目录被删，
        // 而 `tokio::spawn` 出去的润色任务不认这个守卫——它要是这时候才落盘，写的是**下一个
        // 测试**的数据目录。2026-08-23 撞到过一次：本函数从 2 例扩到 5 例后，
        // `branch_summary_isolated_...` 在整套跑时红了一次、单跑绿，就是这条尾巴。
        let mut stable = 0;
        let mut last = calls.load(std::sync::atomic::Ordering::SeqCst);
        for _ in 0..40 {
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            let now = calls.load(std::sync::atomic::Ordering::SeqCst);
            if now == last {
                stable += 1;
                if stable >= 6 {
                    break;
                }
            } else {
                stable = 0;
                last = now;
            }
        }
        let n = calls.load(std::sync::atomic::Ordering::SeqCst);
        let saved = read_summaries(&env.dir).get("c1").cloned();
        (n, saved)
    }

    /// 摘要润色**确定性**失败时必须把锚点推进，否则 `needs_summary_polish` 恒真，
    /// 每条消息都会再发一次注定拿不到正文的请求。量过修之前的行为，三种确定性失败
    /// 每一种都是 5 条消息发 5 次（正常型号只发 1 次）：额度被思维链吃光（2026-08-22，
    /// 而且每次都按满额思维链计费——这个洞在最贵的那类型号上最贵）、HTTP 2xx 但正文
    /// 不是 JSON、401 这类配置错了的码（后两种 2026-08-23）。日志里一点痕迹都没有。
    ///
    /// 两族分开押，因为它们要的行为**互相冲突**，只押其中一族会让另一族静默漂移：
    /// 确定性失败（额度吃光 / 2xx 非 JSON / 4xx 配置错）→ 机械摘要留着、锚点照样推进、
    /// **不再重发**；临时失败（5xx、429、408、网络、超时）→ 什么都不动、**下条消息
    /// 继续重试**。把临时失败也一起「推进锚点」是最容易犯的过度修复：那样一次限流或
    /// 网络抖动就会让这一批摘要永远失去润色机会，所以 429 单独有一行。

    #[test]
    fn summary_polish_stops_retrying_deterministic_failures_but_keeps_retrying_transient_ones() {
        test_runtime().block_on(async {
            // ② 三种**确定性**失败：形状完全不同，结论相同——发一次就够，锚点必须推进。
            //    修之前每一种都是「每条消息重发一次」，5 条消息 5 次。
            let deterministic = [
                // 推理型号的真实形状：正文 0 字、finish_reason=length、额度全在思维链上。
                (
                    "额度被思维链吃光",
                    json_200(
                        r#"{"choices":[{"message":{"content":"","reasoning":"想了很久"},"finish_reason":"length"}],"usage":{"completion_tokens":240,"completion_tokens_details":{"reasoning_tokens":240}}}"#,
                    ),
                ),
                // HTTP 说成功、正文却是一页 HTML：网关或不兼容接口的形状，再发还是同一页。
                (
                    "2xx 但正文不是 JSON",
                    "HTTP/1.1 200 OK\r\nContent-Length: 15\r\nConnection: close\r\n\r\n<html>oops</htm"
                        .to_string(),
                ),
                // 配置错了（Key 不对、型号名不对、参数不对）：重试到世界末日也是同一个码。
                (
                    "401 Key 不对",
                    "HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                        .to_string(),
                ),
            ];
            for (i, (label, response)) in deterministic.into_iter().enumerate() {
                let response: &'static str = Box::leak(response.into_boxed_str());
                let (calls, saved) =
                    run_polish_rounds(&format!("polish-det-{i}"), response, 5).await;
                let saved = saved.expect("机械摘要必须在");
                assert_eq!(calls, 1, "{label}：确定性失败只许试一次，不许每条消息重发一次");
                assert!(
                    !saved.summary.is_empty(),
                    "{label}：润色失败不许把机械摘要顶成空的，那等于连降级路径一起弄丢"
                );
                assert_eq!(
                    saved.polished_messages, saved.summarized_messages,
                    "{label}：锚点必须推进到本批，否则下条消息又会重发"
                );
            }

            // ① 正常正文：润色结果落盘，也只发一次。
            let normal = Box::leak(
                json_200(
                    r#"{"choices":[{"message":{"content":"润色后的摘要正文。"},"finish_reason":"stop"}]}"#,
                )
                .into_boxed_str(),
            );
            let (calls, saved) = run_polish_rounds("polish-normal", normal, 5).await;
            let saved = saved.expect("摘要必须在");
            assert_eq!(calls, 1, "润色成功之后同一批不该再润");
            assert_eq!(
                saved.summary, "润色后的摘要正文。",
                "拿到正文时必须存润色结果，而不是继续用机械摘要"
            );

            // ③ 两种**临时**失败：锚点不许推进，每条消息都要重试。429 与 5xx 归在一起是
            //    整条判据的关键——429 就是「等一会儿再试」，把它当配置错误咽下去，等于
            //    一次限流就让这批摘要永久失去润色机会。
            let transient = [
                (
                    "503 服务端临时故障",
                    "HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                ),
                (
                    "429 限流",
                    "HTTP/1.1 429 Too Many Requests\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                ),
            ];
            for (i, (label, response)) in transient.into_iter().enumerate() {
                let (calls, saved) =
                    run_polish_rounds(&format!("polish-transient-{i}"), response, 3).await;
                let saved = saved.expect("机械摘要必须在");
                assert_eq!(
                    calls, 3,
                    "{label}：临时故障必须继续重试，不许被当成确定性失败咽下"
                );
                assert_eq!(
                    saved.polished_messages, 0,
                    "{label}：临时失败不许推进锚点，否则一次抖动就永久失去这批的润色机会"
                );
            }
        });
    }

    /// 本地 mock 一次性补全服务器：把收到的原始请求存起来，按 `reply` 回一段
    /// OpenAI 兼容的**非流式** JSON（`complete_once` 走这条路）。存请求是重点——
    /// 只断言返回值的话，「参数压根没发出去」这类 bug 照样能全绿。
    async fn spawn_complete_server(
        reply: &'static str,
    ) -> (
        std::net::SocketAddr,
        std::sync::Arc<std::sync::Mutex<Vec<String>>>,
    ) {
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let sink = seen.clone();
        tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let sink = sink.clone();
                tokio::spawn(async move {
                    // 请求体可能跨包到达：读到 header 声明的 Content-Length 齐了才算完。
                    let mut buf: Vec<u8> = Vec::new();
                    let mut chunk = [0_u8; 8192];
                    while let Ok(n) = socket.read(&mut chunk).await {
                        if n == 0 {
                            break;
                        }
                        buf.extend_from_slice(&chunk[..n]);
                        let Some(end) = buf.windows(4).position(|w| w == b"\r\n\r\n") else {
                            continue;
                        };
                        let headers = String::from_utf8_lossy(&buf[..end]).to_ascii_lowercase();
                        let len: usize = headers
                            .lines()
                            .find_map(|l| l.strip_prefix("content-length:"))
                            .and_then(|v| v.trim().parse().ok())
                            .unwrap_or(0);
                        if buf.len() - (end + 4) >= len {
                            break;
                        }
                    }
                    sink.lock()
                        .unwrap()
                        .push(String::from_utf8_lossy(&buf).to_string());
                    let body =
                        serde_json::json!({"choices":[{"message":{"content":reply}}]}).to_string();
                    let response = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = socket.write_all(response.as_bytes()).await;
                });
            }
        });
        (addr, seen)
    }

    #[test]
    fn send_message_summary_anchor_lifecycle() {
        let env = test_env::scoped_data_dir("cmd-summary");
        let app = runtime::test_app();
        let h = app.handle().clone();
        test_runtime().block_on(async {
            let addr = spawn_chat_server().await;
            write_providers_json(
                &h,
                &[AiProvider {
                    id: "mock".into(),
                    name: "Mock".into(),
                    api_url: format!("http://{addr}"),
                    default_model: "m".into(),
                    api_key: String::new(),
                    enabled: true,
                }],
            )
            .unwrap();
            // 预写 seed 标记跳过示例导入，让角色列表只含夹具。
            fs::write(env.dir.join(EXAMPLE_SEED_MARKER), "seeded once").unwrap();
            write_characters(&h, &[fixture_character("c1", "mock", 1000)]).unwrap();

            // 1) 长历史触发机械摘要：锚点（已摘要条数）落盘。
            let p1 = send_message(
                h.clone(),
                app.state(),
                "c1".into(),
                long_history(40),
                "req-s1".into(),
                None,
                None,
            )
            .await
            .unwrap();
            assert!(p1.summary_used, "长历史应产生并使用摘要");
            assert!(p1.kept_messages < 40, "超预算的前缀应被摘要掉");
            let n1 = read_summaries(&env.dir)
                .get("c1")
                .expect("摘要状态落盘")
                .summarized_messages;
            assert!(n1 > 0 && n1 < 40, "锚点应指向被摘要的前缀：{n1}");

            // 2) 历史被大量删除（3 条 < 已摘要 {n1}）：锚点必须整体重置，
            //    否则新消息会被当作已摘要跳过、模型收到空上下文（审查修复的回归点）。
            let short = vec![
                chat_msg("user", "嗨"),
                chat_msg("assistant", "在"),
                chat_msg("user", "聊两句"),
            ];
            let p2 = send_message(
                h.clone(),
                app.state(),
                "c1".into(),
                short.clone(),
                "req-s2".into(),
                None,
                None,
            )
            .await
            .unwrap();
            assert_eq!(p2.kept_messages, 3, "锚点重置后 3 条全部保留，而不是被吞");
            assert!(!p2.summary_used, "重置后没有摘要可用");
            assert!(
                !read_summaries(&env.dir).contains_key("c1"),
                "悬空的摘要条目应被清除"
            );

            // 3) 清空会话必须级联清除摘要状态。
            send_message(
                h.clone(),
                app.state(),
                "c1".into(),
                long_history(40),
                "req-s3".into(),
                None,
                None,
            )
            .await
            .unwrap();
            assert!(read_summaries(&env.dir).contains_key("c1"));
            save_conversation(h.clone(), "c1".into(), short).unwrap();
            clear_conversation(h.clone(), "c1".into()).unwrap();
            assert!(
                !read_summaries(&env.dir).contains_key("c1"),
                "清空会话级联清除摘要锚点"
            );
            let convs: HashMap<String, Vec<ChatMessage>> =
                read_json(&env.dir.join("conversations.json"));
            assert!(!convs.contains_key("c1"));
        });
    }

    #[test]
    fn branch_summary_isolated_from_main_and_deleted_without_prefix_collisions() {
        let env = test_env::scoped_data_dir("cmd-branch-summary");
        let app = runtime::test_app();
        let h = app.handle().clone();
        test_runtime().block_on(async {
            let addr = spawn_chat_server().await;
            write_providers_json(
                &h,
                &[AiProvider {
                    id: "mock".into(),
                    name: "Mock".into(),
                    api_url: format!("http://{addr}"),
                    default_model: "m".into(),
                    api_key: String::new(),
                    enabled: true,
                }],
            )
            .unwrap();
            fs::write(env.dir.join(EXAMPLE_SEED_MARKER), "seeded once").unwrap();
            write_characters(&h, &[fixture_character("c1", "mock", 1000)]).unwrap();

            send_message(
                h.clone(),
                app.state(),
                "c1".into(),
                long_history(40),
                "req-main".into(),
                None,
                None,
            )
            .await
            .unwrap();
            let summaries_before = read_summaries(&env.dir);
            let main_anchor = summaries_before
                .get("c1")
                .expect("主线摘要")
                .summarized_messages;

            send_message(
                h.clone(),
                app.state(),
                "c1".into(),
                long_history(40),
                "req-branch".into(),
                None,
                Some("br-1".into()),
            )
            .await
            .unwrap();
            let summaries_after = read_summaries(&env.dir);
            assert_eq!(
                summaries_after.get("c1").unwrap().summarized_messages,
                main_anchor,
                "分支不能推进主线摘要锚点"
            );
            assert!(
                summaries_after.contains_key("branch:d:c1:br-1"),
                "分支使用独立摘要键"
            );

            let branch = |id: &str| Branch {
                id: id.into(),
                label: id.into(),
                created_at: 1,
                history: serde_json::json!([]),
            };
            let mut branches: HashMap<String, Vec<Branch>> = HashMap::new();
            branches.insert(
                "d:c1".into(),
                vec![branch("br-1"), branch("br-10"), branch("other")],
            );
            write_json(&env.dir.join("branches.json"), &branches, "分支").unwrap();
            let mut summaries = read_summaries(&env.dir);
            summaries.insert(
                "branch:d:c1:br-10".into(),
                ConversationSummary {
                    summary: "keep".into(),
                    summarized_messages: 1,
                    updated_at: 1,
                    polished_messages: 0,
                },
            );
            summaries.insert(
                "branch:d:c1:other".into(),
                ConversationSummary {
                    summary: "keep".into(),
                    summarized_messages: 1,
                    updated_at: 1,
                    polished_messages: 0,
                },
            );
            write_json(
                &env.dir.join("conversation_summaries.json"),
                &summaries,
                "摘要",
            )
            .unwrap();

            delete_branch(h.clone(), "d:c1".into(), "br-1".into()).unwrap();
            let after = read_summaries(&env.dir);
            assert!(
                !after.contains_key("branch:d:c1:br-1"),
                "删除分支应清理其摘要"
            );
            assert!(
                after.contains_key("branch:d:c1:br-10"),
                "不能误删相似前缀分支"
            );
            assert!(
                after.contains_key("branch:d:c1:other") && after.contains_key("c1"),
                "其他分支和主线不受影响"
            );
        });
    }

    #[test]
    fn clear_group_conversation_drops_only_that_groups_summaries() {
        let env = test_env::scoped_data_dir("cmd-group-clear");
        let app = runtime::test_app();
        let h = app.handle().clone();
        let mut summaries: HashMap<String, ConversationSummary> = HashMap::new();
        for key in ["g1:a", "g1:b", "branch:g:g1:br:a", "g2:a"] {
            summaries.insert(
                key.into(),
                ConversationSummary {
                    summary: "旧摘要".into(),
                    summarized_messages: 5,
                    updated_at: 1,
                    polished_messages: 0,
                },
            );
        }
        write_json(
            &env.dir.join("group_summaries.json"),
            &summaries,
            "群聊摘要",
        )
        .unwrap();
        let mut convs: HashMap<String, Vec<GroupMessage>> = HashMap::new();
        for gid in ["g1", "g2"] {
            convs.insert(
                gid.into(),
                vec![GroupMessage {
                    id: format!("{gid}-m"),
                    sender_type: "user".into(),
                    sender_name: "我".into(),
                    content: "hi".into(),
                    ..Default::default()
                }],
            );
        }
        write_json(
            &env.dir.join("group_conversations.json"),
            &convs,
            "群聊对话",
        )
        .unwrap();

        clear_group_conversation(h.clone(), "g1".into()).unwrap();

        let after: HashMap<String, ConversationSummary> =
            read_json(&env.dir.join("group_summaries.json"));
        assert_eq!(
            after.len(),
            1,
            "只清 g1 前缀的摘要：{:?}",
            after.keys().collect::<Vec<_>>()
        );
        assert!(after.contains_key("g2:a"), "其他群的摘要不受影响");
        assert!(
            !after.contains_key("branch:g:g1:br:a"),
            "清空群历史也要清分支摘要锚点"
        );
        let convs_after: HashMap<String, Vec<GroupMessage>> =
            read_json(&env.dir.join("group_conversations.json"));
        assert!(!convs_after.contains_key("g1"));
        assert!(convs_after.contains_key("g2"));
    }

    #[test]
    fn delete_group_cascades_history_branches_summaries_and_memories() {
        let env = test_env::scoped_data_dir("cmd-group-delete");
        let app = runtime::test_app();
        let h = app.handle().clone();
        let group = |id: &str| GroupChat {
            id: id.into(),
            name: id.into(),
            avatar: String::new(),
            member_ids: vec!["c1".into(), "c2".into()],
            auto_rounds: 1,
            speaking_mode: "sequential".into(),
            next_speaker_id: None,
            shared_memory_enabled: true,
            quieter: false,
            natural_flow: false,
        };
        write_json(
            &env.dir.join("groups.json"),
            &vec![group("g1"), group("g2")],
            "群聊",
        )
        .unwrap();
        let message = |id: &str| GroupMessage {
            id: id.into(),
            sender_type: "user".into(),
            sender_name: "我".into(),
            content: id.into(),
            ..Default::default()
        };
        let mut histories: HashMap<String, Vec<GroupMessage>> = HashMap::new();
        histories.insert("g1".into(), vec![message("m1")]);
        histories.insert("g2".into(), vec![message("m2")]);
        write_json(
            &env.dir.join("group_conversations.json"),
            &histories,
            "历史",
        )
        .unwrap();
        let summary = ConversationSummary {
            summary: "s".into(),
            summarized_messages: 1,
            updated_at: 1,
            polished_messages: 0,
        };
        let mut summaries = HashMap::new();
        for key in ["g1:c1", "branch:g:g1:br:c1", "g2:c1", "branch:g:g2:br:c1"] {
            summaries.insert(key.to_string(), summary.clone());
        }
        write_json(&env.dir.join("group_summaries.json"), &summaries, "摘要").unwrap();
        let branch = Branch {
            id: "br".into(),
            label: "br".into(),
            created_at: 1,
            history: serde_json::json!([]),
        };
        let mut branches = HashMap::new();
        branches.insert("g:g1".to_string(), vec![branch.clone()]);
        branches.insert("g:g2".to_string(), vec![branch]);
        write_json(&env.dir.join("branches.json"), &branches, "分支").unwrap();
        let memory = |id: &str, gid: &str| Memory {
            id: id.into(),
            scope: "group_shared".into(),
            character_id: None,
            group_id: Some(gid.into()),
            kind: "fact".into(),
            content: id.into(),
            confidence: 0.8,
            importance: 0.6,
            created_at: 1,
            updated_at: 1,
            archived: false,
            source: "manual".into(),
        };
        write_json(
            &env.dir.join("memories.json"),
            &vec![memory("m1", "g1"), memory("m2", "g2")],
            "记忆",
        )
        .unwrap();

        let groups = delete_group(h.clone(), "g1".into()).unwrap();

        assert_eq!(
            groups.iter().map(|g| g.id.as_str()).collect::<Vec<_>>(),
            vec!["g2"]
        );
        let histories: HashMap<String, Vec<GroupMessage>> =
            read_json(&env.dir.join("group_conversations.json"));
        assert!(!histories.contains_key("g1") && histories.contains_key("g2"));
        let summaries: HashMap<String, ConversationSummary> =
            read_json(&env.dir.join("group_summaries.json"));
        assert!(summaries
            .keys()
            .all(|k| !k.starts_with("g1:") && !k.starts_with("branch:g:g1:")));
        assert!(summaries.contains_key("g2:c1") && summaries.contains_key("branch:g:g2:br:c1"));
        let branches: HashMap<String, Vec<Branch>> = read_json(&env.dir.join("branches.json"));
        assert!(!branches.contains_key("g:g1") && branches.contains_key("g:g2"));
        let memories = read_memories(&h).unwrap();
        assert!(
            !memories.iter().any(|m| m.group_id.as_deref() == Some("g1"))
                && memories.iter().any(|m| m.group_id.as_deref() == Some("g2"))
        );
    }

    #[test]
    fn delete_character_cascades_all_owned_data() {
        let env = test_env::scoped_data_dir("cmd-del-char");
        let app = runtime::test_app();
        let h = app.handle().clone();
        fs::write(env.dir.join(EXAMPLE_SEED_MARKER), "seeded once").unwrap();
        write_characters(
            &h,
            &[
                fixture_character("c1", "deepseek", 6000),
                fixture_character("c2", "deepseek", 6000),
                fixture_character("c3", "deepseek", 6000),
            ],
        )
        .unwrap();
        write_json(
            &env.dir.join("groups.json"),
            &vec![GroupChat {
                id: "g1".into(),
                name: "群".into(),
                avatar: String::new(),
                member_ids: vec!["c1".into(), "c2".into(), "c3".into()],
                auto_rounds: 1,
                speaking_mode: "sequential".into(),
                next_speaker_id: None,
                shared_memory_enabled: true,
                quieter: false,
                natural_flow: false,
            }],
            "群聊",
        )
        .unwrap();
        let mut convs: HashMap<String, Vec<ChatMessage>> = HashMap::new();
        convs.insert("c1".into(), vec![chat_msg("user", "hi")]);
        convs.insert("c2".into(), vec![chat_msg("user", "yo")]);
        write_json(&env.dir.join("conversations.json"), &convs, "对话").unwrap();
        let mem = |id: &str, cid: &str| Memory {
            id: id.into(),
            scope: "character_private".into(),
            character_id: Some(cid.into()),
            group_id: None,
            kind: "user_fact".into(),
            content: format!("{cid} 的记忆"),
            confidence: 0.8,
            importance: 0.6,
            created_at: 1,
            updated_at: 1,
            archived: false,
            source: String::new(),
        };
        write_json(
            &env.dir.join("memories.json"),
            &vec![mem("m1", "c1"), mem("m2", "c2")],
            "记忆",
        )
        .unwrap();
        let entry = ConversationSummary {
            summary: "s".into(),
            summarized_messages: 2,
            updated_at: 1,
            polished_messages: 0,
        };
        let mut sums: HashMap<String, ConversationSummary> = HashMap::new();
        sums.insert("c1".into(), entry.clone());
        sums.insert("c2".into(), entry);
        write_json(
            &env.dir.join("conversation_summaries.json"),
            &sums,
            "对话摘要",
        )
        .unwrap();
        let branch = |label: &str| Branch {
            id: format!("br-{label}"),
            label: label.into(),
            created_at: 1,
            history: serde_json::json!([]),
        };
        let mut branches: HashMap<String, Vec<Branch>> = HashMap::new();
        branches.insert("d:c1".into(), vec![branch("一")]);
        branches.insert("d:c2".into(), vec![branch("二")]);
        write_json(&env.dir.join("branches.json"), &branches, "会话分支").unwrap();
        let doc = |id: &str, cid: &str| KnowledgeDocument {
            id: id.into(),
            character_id: cid.into(),
            name: format!("{cid}.txt"),
            source_type: "txt".into(),
            created_at: 1,
            chunk_count: 1,
        };
        write_json(
            &env.dir.join("knowledge_documents.json"),
            &vec![doc("d1", "c1"), doc("d2", "c2")],
            "资料文档",
        )
        .unwrap();
        let chunk = |id: &str, doc_id: &str, cid: &str| KnowledgeChunk {
            id: id.into(),
            document_id: doc_id.into(),
            character_id: cid.into(),
            ordinal: 0,
            text: "文本".into(),
            vector: HashMap::new(),
            dense: vec![],
            vector_source: String::new(),
        };
        write_json(
            &env.dir.join("knowledge_chunks.json"),
            &vec![chunk("k1", "d1", "c1"), chunk("k2", "d2", "c2")],
            "向量索引",
        )
        .unwrap();

        let remaining = delete_character(h.clone(), "c1".into()).unwrap();

        assert_eq!(
            remaining.iter().map(|c| c.id.as_str()).collect::<Vec<_>>(),
            vec!["c2", "c3"]
        );
        let groups: Vec<GroupChat> = read_json(&env.dir.join("groups.json"));
        assert_eq!(
            groups[0].member_ids,
            vec!["c2".to_string(), "c3".to_string()],
            "群成员级联移除"
        );
        let convs: HashMap<String, Vec<ChatMessage>> =
            read_json(&env.dir.join("conversations.json"));
        assert!(!convs.contains_key("c1") && convs.contains_key("c2"));
        let mems: Vec<Memory> = read_json(&env.dir.join("memories.json"));
        assert!(
            mems.iter().all(|m| m.character_id.as_deref() != Some("c1")),
            "私有记忆级联清除"
        );
        assert!(mems.iter().any(|m| m.character_id.as_deref() == Some("c2")));
        let sums: HashMap<String, ConversationSummary> =
            read_json(&env.dir.join("conversation_summaries.json"));
        assert!(
            !sums.contains_key("c1") && sums.contains_key("c2"),
            "摘要级联清除"
        );
        let branches: HashMap<String, Vec<Branch>> = read_json(&env.dir.join("branches.json"));
        assert!(
            !branches.contains_key("d:c1") && branches.contains_key("d:c2"),
            "分支级联清除"
        );
        let docs: Vec<KnowledgeDocument> = read_json(&env.dir.join("knowledge_documents.json"));
        assert!(
            docs.iter().all(|d| d.character_id != "c1")
                && docs.iter().any(|d| d.character_id == "c2")
        );
        let chunks: Vec<KnowledgeChunk> = read_json(&env.dir.join("knowledge_chunks.json"));
        assert!(
            chunks.iter().all(|c| c.character_id != "c1")
                && chunks.iter().any(|c| c.character_id == "c2"),
            "资料块级联清除"
        );
    }

    /// 「级联清理有没有漏掉某个存储」此前只由逐个点名的断言押着：上面那条测试种 8 个存储、
    /// 点名断言 8 次，覆盖面等于作者当时想起来的那份清单。而这个失效模式在本仓库真发生过
    /// 两次——`c7a8faa`（提交说明里自己写着「删除级联清理」）之前 `delete_character` 只清
    /// 2 个存储，记忆、资料、资料块、摘要、分支全成孤儿；那次补了 5 个，`af26225` 又回来
    /// 补幸存群的 speaker 摘要那一路。所以这条测试换一种押法：删完之后**递归扫过数据目录里
    /// 的每一个文件**，被删角色的 id 与被解散群的 id 一处都不许再出现。断言这一侧因此不再
    /// 受清单约束——种进来的存储只要没清干净就会红，不需要有人记得为它补一句断言。
    /// **这个仪器的边界写在这里，免得被当成万能的**：种夹具那一侧仍然受清单约束，
    /// 新存储要是连种都没种，扫描自然也无从发现。
    ///
    /// 唯一放行的是幸存群的聊天历史：删角色后幸存群保留历史是产品决定（见 `delete_character`
    /// 里那段注释），所以那一个文件只对角色 id 放行，且立刻用结构断言把它压住——解散群的
    /// key 必须整条消失、被放行的那条消息必须真的还在，免得这个例外变成一张万能通行证。
    #[test]
    fn delete_character_leaves_no_trace_in_any_store() {
        let env = test_env::scoped_data_dir("cmd-del-char-sweep");
        let app = runtime::test_app();
        let h = app.handle().clone();
        fs::write(env.dir.join(EXAMPLE_SEED_MARKER), "seeded once").unwrap();
        write_characters(
            &h,
            &[
                fixture_character("doomed", "deepseek", 6000),
                fixture_character("keeper", "deepseek", 6000),
                fixture_character("bystander", "deepseek", 6000),
            ],
        )
        .unwrap();
        // next_speaker_id 与本文件其它四处夹具一致取 None。种成 Some("doomed") 会让下面的
        // 扫描变红：级联只 retain 了 member_ids，没清这个指针。那是**留下的陈旧引用而不是
        // 故障**——`intelligence.rs:916` 取用前先按 member_ids 过滤，指不到人就当没设——
        // 所以这条测试不借机改行为，只把这个观察记进 CHANGELOG。
        let group = |id: &str, members: &[&str]| GroupChat {
            id: id.into(),
            name: id.into(),
            avatar: String::new(),
            member_ids: members.iter().map(|m| m.to_string()).collect(),
            auto_rounds: 1,
            speaking_mode: "sequential".into(),
            next_speaker_id: None,
            shared_memory_enabled: true,
            quieter: false,
            natural_flow: false,
        };
        write_json(
            &env.dir.join("groups.json"),
            &vec![
                group("lonely", &["doomed", "keeper"]),
                group("crowd", &["doomed", "keeper", "bystander"]),
            ],
            "群聊",
        )
        .unwrap();
        let mut convs: HashMap<String, Vec<ChatMessage>> = HashMap::new();
        convs.insert("doomed".into(), vec![chat_msg("user", "只对他说过的话")]);
        convs.insert("keeper".into(), vec![chat_msg("user", "留下来的人")]);
        write_json(&env.dir.join("conversations.json"), &convs, "对话").unwrap();
        let said = |gid: &str| GroupMessage {
            id: format!("msg-{gid}"),
            sender_type: "character".into(),
            sender_id: Some("doomed".into()),
            sender_name: "角色doomed".into(),
            content: "我在这个群里说过话".into(),
            ..Default::default()
        };
        let mut histories: HashMap<String, Vec<GroupMessage>> = HashMap::new();
        histories.insert("lonely".into(), vec![said("lonely")]);
        histories.insert("crowd".into(), vec![said("crowd")]);
        write_json(
            &env.dir.join("group_conversations.json"),
            &histories,
            "群聊对话",
        )
        .unwrap();
        let summary = ConversationSummary {
            summary: "摘要".into(),
            summarized_messages: 1,
            updated_at: 1,
            polished_messages: 0,
        };
        let mut group_summaries: HashMap<String, ConversationSummary> = HashMap::new();
        for key in [
            "lonely:doomed",
            "branch:g:lonely:br1:doomed",
            "crowd:doomed",
            "branch:g:crowd:br1:doomed",
            "crowd:keeper",
            "branch:g:crowd:br1:keeper",
        ] {
            group_summaries.insert(key.into(), summary.clone());
        }
        write_json(
            &env.dir.join("group_summaries.json"),
            &group_summaries,
            "群聊摘要",
        )
        .unwrap();
        let mut summaries: HashMap<String, ConversationSummary> = HashMap::new();
        for key in [
            "doomed",
            "branch:d:doomed:br1",
            "keeper",
            "branch:d:keeper:br1",
        ] {
            summaries.insert(key.into(), summary.clone());
        }
        write_json(
            &env.dir.join("conversation_summaries.json"),
            &summaries,
            "对话摘要",
        )
        .unwrap();
        let branch = Branch {
            id: "br1".into(),
            label: "分叉".into(),
            created_at: 1,
            history: serde_json::json!([]),
        };
        let mut branches: HashMap<String, Vec<Branch>> = HashMap::new();
        for key in ["d:doomed", "d:keeper", "g:lonely", "g:crowd"] {
            branches.insert(key.into(), vec![branch.clone()]);
        }
        write_json(&env.dir.join("branches.json"), &branches, "会话分支").unwrap();
        let memory = |id: &str, cid: Option<&str>, gid: Option<&str>| Memory {
            id: id.into(),
            scope: if gid.is_some() {
                "group_shared".into()
            } else {
                "character_private".into()
            },
            character_id: cid.map(str::to_string),
            group_id: gid.map(str::to_string),
            kind: "user_fact".into(),
            content: "一条记忆".into(),
            confidence: 0.8,
            importance: 0.6,
            created_at: 1,
            updated_at: 1,
            archived: false,
            source: "manual".into(),
        };
        write_json(
            &env.dir.join("memories.json"),
            &vec![
                memory("mem-1", Some("doomed"), None),
                memory("mem-2", Some("keeper"), None),
                memory("mem-3", None, Some("lonely")),
                memory("mem-4", None, Some("crowd")),
            ],
            "记忆",
        )
        .unwrap();
        let doc = |id: &str, cid: &str, name: &str| KnowledgeDocument {
            id: id.into(),
            character_id: cid.into(),
            name: name.into(),
            source_type: "txt".into(),
            created_at: 1,
            chunk_count: 1,
        };
        write_json(
            &env.dir.join("knowledge_documents.json"),
            &vec![
                doc("doc-1", "doomed", "资料一.txt"),
                doc("doc-2", "keeper", "资料二.txt"),
            ],
            "资料文档",
        )
        .unwrap();
        let chunk = |id: &str, doc_id: &str, cid: &str| KnowledgeChunk {
            id: id.into(),
            document_id: doc_id.into(),
            character_id: cid.into(),
            ordinal: 0,
            text: "文本".into(),
            vector: HashMap::new(),
            dense: vec![],
            vector_source: String::new(),
        };
        write_json(
            &env.dir.join("knowledge_chunks.json"),
            &vec![
                chunk("chunk-1", "doc-1", "doomed"),
                chunk("chunk-2", "doc-2", "keeper"),
            ],
            "向量索引",
        )
        .unwrap();

        let remaining = delete_character(h.clone(), "doomed".into()).unwrap();
        assert_eq!(
            remaining.iter().map(|c| c.id.as_str()).collect::<Vec<_>>(),
            vec!["keeper", "bystander"]
        );

        fn scan(dir: &std::path::Path, out: &mut Vec<(std::path::PathBuf, String)>) {
            for entry in fs::read_dir(dir).expect("读取测试数据目录失败") {
                let p = entry.expect("读取测试目录项失败").path();
                if p.is_dir() {
                    scan(&p, out);
                } else {
                    let raw = fs::read(&p).expect("读取测试数据文件失败");
                    out.push((p, String::from_utf8_lossy(&raw).into_owned()));
                }
            }
        }
        let mut files: Vec<(std::path::PathBuf, String)> = Vec::new();
        scan(&env.dir, &mut files);
        // 仪器自检：夹具写下的每个文件都必须真被扫到，否则这条测试会静默地什么都没查
        for expected in [
            "characters.json",
            "groups.json",
            "conversations.json",
            "group_conversations.json",
            "group_summaries.json",
            "conversation_summaries.json",
            "branches.json",
            "memories.json",
            "knowledge_documents.json",
            "knowledge_chunks.json",
        ] {
            assert!(
                files.iter().any(|(p, _)| p.ends_with(expected)),
                "仪器自检失败：没扫到 {expected}，扫描器或临时目录已经变了"
            );
        }

        const HISTORY_KEEPS_AUTHOR: &str = "group_conversations.json";
        for (p, body) in &files {
            let name = p
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_default();
            // *.backup.json 是 atomic_write 的崩溃保护：写盘前先把**改动前**的内容拷一份
            // （storage.rs:100-106），主文件解析失败时 read_json 靠它恢复。所以它按定义保留
            // 删除前的数据，不算漏清。但也不给它白名单式的通行证——跳过一个备份时必须确认
            // 它对应的主文件真的被扫过了，免得某个存储只以备份形态藏在这里躲开扫描。
            if let Some(stem) = name.strip_suffix(".backup.json") {
                let main = format!("{stem}.json");
                assert!(
                    files.iter().any(|(q, _)| q.ends_with(&main)),
                    "{name} 只有备份没有主文件，跳过它就等于放过一个存储"
                );
                continue;
            }
            assert!(
                !body.contains("lonely"),
                "{} 里还留着被解散群的 id",
                p.display()
            );
            if name != HISTORY_KEEPS_AUTHOR {
                assert!(
                    !body.contains("doomed"),
                    "{} 里还留着被删角色的 id",
                    p.display()
                );
            }
        }
        let histories: HashMap<String, Vec<GroupMessage>> =
            read_json(&env.dir.join(HISTORY_KEEPS_AUTHOR));
        let mut keys: Vec<&str> = histories.keys().map(String::as_str).collect();
        keys.sort_unstable();
        assert_eq!(keys, vec!["crowd"], "解散群的历史必须整条消失，只剩幸存群");
        assert!(
            histories["crowd"]
                .iter()
                .any(|m| m.sender_id.as_deref() == Some("doomed")),
            "放行这一个文件的前提是那条消息真的还在，否则这个例外就成了万能通行证"
        );
    }

    /// 同一条「正文 + 附件摘要」拼接规则在本文件也手写了 5 遍，同样一处都没测试押着。
    /// 这条测试补上其中 3 处：`text_query_from_history`（RAG 检索用的查询）和两个导出命令。
    /// 剩下 2 处（群聊 preview/send 里的 query 与记忆抓取）埋在大异步命令里，本轮不硬凑
    /// 夹具去够它们——把规则收成一处之后，这里的断言自然也押住那两处。
    ///
    /// 两族连接符必须分开押：对话/查询用**一个空格**，导出的 Markdown 用**空行**。
    /// 每族都配一句反向断言，证明押的是这一族而不是「有附件就行」。
    #[test]
    fn attachment_merge_rule_pinned_in_query_and_exports() {
        let env = test_env::scoped_data_dir("attach-merge");
        let app = runtime::test_app();
        let h = app.handle().clone();
        fn img(name: &str) -> crate::models::MessageAttachment {
            crate::models::MessageAttachment {
                id: "1".into(),
                name: name.into(),
                mime: "image/png".into(),
                path: "x".into(),
                size: None,
            }
        }
        fn other(name: &str) -> crate::models::MessageAttachment {
            crate::models::MessageAttachment {
                mime: "application/pdf".into(),
                ..img(name)
            }
        }
        let atts = vec![img("图一.png")];
        let att = attachment_summary(&atts);
        assert!(!att.is_empty(), "夹具自检：图片附件必须产出非空摘要");

        // ── text_query_from_history：输出就是合并后的正文，可以直接押准 ──
        let q = |content: &str, a: &[crate::models::MessageAttachment]| {
            text_query_from_history(&[ChatMessage {
                role: "user".into(),
                content: content.into(),
                attachments: a.to_vec(),
                ..Default::default()
            }])
        };
        assert_eq!(q("正文", &atts), format!("正文 {att}"), "查询：一个空格");
        assert_eq!(q("   ", &atts), att, "查询：正文空白时整条换成附件摘要");
        assert_eq!(
            q("正文", &[other("表.pdf")]),
            "正文",
            "查询：非图片附件不进正文"
        );

        // ── 两个导出命令：空行连接。同一毫秒内文件名可能撞上，所以每次都立刻读回来 ──
        let export_body = |content: &str, a: &[crate::models::MessageAttachment]| {
            let p = export_conversation(
                h.clone(),
                "cid".into(),
                "角色".into(),
                vec![ChatMessage {
                    role: "user".into(),
                    content: content.into(),
                    attachments: a.to_vec(),
                    ..Default::default()
                }],
            )
            .unwrap();
            fs::read_to_string(&p).expect("读回导出文件失败")
        };
        let body = export_body("正文", &atts);
        assert!(
            body.contains(&format!("正文\n\n{att}")),
            "导出直连对话：用空行接上附件摘要"
        );
        assert!(
            !body.contains(&format!("正文 {att}")),
            "自检：导出用的是空行不是空格，两族连接符不能混"
        );
        // 关系式：正文空白时的导出必须等于「正文就是那段附件摘要、且不带附件」。原先写的
        // `contains("\n\n{att}\n\n")` 押不住——实测把 `trim().is_empty()` 改成
        // `is_empty()`，前导空白留在外面，那句 contains 照样成立。
        assert_eq!(
            export_body("   ", &atts),
            export_body(&att, &[]),
            "导出直连对话：正文空白时整条换成附件摘要，不留前导空白"
        );
        let pdf = export_body("正文", &[other("表.pdf")]);
        assert!(
            pdf.contains("正文") && !pdf.contains("表.pdf"),
            "导出直连对话：非图片附件不进正文"
        );
        // 「附件摘要为空时不许多接一个连接符」只能盯着连接符本身押：关系式在这里没用，
        // 因为把 `if !att.is_empty()` 改成 `if true` 会同时改掉比较的两边。
        assert!(
            !pdf.contains("正文\n\n\n\n"),
            "导出直连对话：没有图片附件时正文后面不许多出一个空行"
        );

        let export_group_body = |content: &str, a: &[crate::models::MessageAttachment]| {
            let p = export_group_conversation(
                h.clone(),
                "群名".into(),
                vec![GroupMessage {
                    sender_name: "谁".into(),
                    content: content.into(),
                    attachments: a.to_vec(),
                    ..Default::default()
                }],
            )
            .unwrap();
            fs::read_to_string(&p).expect("读回导出文件失败")
        };
        let gbody = export_group_body("正文", &atts);
        assert!(
            gbody.contains(&format!("正文\n\n{att}")),
            "导出群聊：用空行接上附件摘要"
        );
        assert!(
            !gbody.contains(&format!("正文 {att}")),
            "自检：导出用的是空行不是空格"
        );
        assert_eq!(
            export_group_body("   ", &atts),
            export_group_body(&att, &[]),
            "导出群聊：正文空白时整条换成附件摘要"
        );
        let gpdf = export_group_body("正文", &[other("表.pdf")]);
        assert!(
            gpdf.contains("正文") && !gpdf.contains("表.pdf"),
            "导出群聊：非图片附件不进正文"
        );
        assert!(
            !gpdf.contains("正文\n\n\n\n"),
            "导出群聊：没有图片附件时正文后面不许多出一个空行"
        );
        drop(env);
    }

    #[test]
    fn delete_character_removes_two_person_group_and_stale_speaker_summaries() {
        let env = test_env::scoped_data_dir("cmd-del-char-group");
        let app = runtime::test_app();
        let h = app.handle().clone();
        fs::write(env.dir.join(EXAMPLE_SEED_MARKER), "seeded once").unwrap();
        write_characters(
            &h,
            &[
                fixture_character("c1", "deepseek", 6000),
                fixture_character("c2", "deepseek", 6000),
                fixture_character("c3", "deepseek", 6000),
            ],
        )
        .unwrap();
        let group = |id: &str, members: Vec<&str>| GroupChat {
            id: id.into(),
            name: id.into(),
            avatar: String::new(),
            member_ids: members.into_iter().map(str::to_string).collect(),
            auto_rounds: 1,
            speaking_mode: "sequential".into(),
            next_speaker_id: None,
            shared_memory_enabled: true,
            quieter: false,
            natural_flow: false,
        };
        write_json(
            &env.dir.join("groups.json"),
            &vec![
                group("g2", vec!["c1", "c2"]),
                group("g3", vec!["c1", "c2", "c3"]),
            ],
            "群聊",
        )
        .unwrap();
        let gm = |id: &str| GroupMessage {
            id: id.into(),
            sender_type: "user".into(),
            sender_name: "我".into(),
            content: id.into(),
            ..Default::default()
        };
        let mut histories: HashMap<String, Vec<GroupMessage>> = HashMap::new();
        histories.insert("g2".into(), vec![gm("h2")]);
        histories.insert("g3".into(), vec![gm("h3")]);
        write_json(
            &env.dir.join("group_conversations.json"),
            &histories,
            "群聊对话",
        )
        .unwrap();
        let summary = |text: &str| ConversationSummary {
            summary: text.into(),
            summarized_messages: 2,
            updated_at: 1,
            polished_messages: 0,
        };
        let mut summaries: HashMap<String, ConversationSummary> = HashMap::new();
        for key in [
            "g2:c1",
            "g2:c2",
            "branch:g:g2:br:c1",
            "g3:c1",
            "g3:c2",
            "branch:g:g3:br:c1",
            "branch:g:g3:br:c2",
            "g4:c1",
        ] {
            summaries.insert(key.into(), summary(key));
        }
        write_json(
            &env.dir.join("group_summaries.json"),
            &summaries,
            "群聊摘要",
        )
        .unwrap();
        let branch = |id: &str| Branch {
            id: id.into(),
            label: id.into(),
            created_at: 1,
            history: serde_json::json!([]),
        };
        let mut branches: HashMap<String, Vec<Branch>> = HashMap::new();
        branches.insert("g:g2".into(), vec![branch("br")]);
        branches.insert("g:g3".into(), vec![branch("br")]);
        branches.insert("g:g4".into(), vec![branch("br")]);
        write_json(&env.dir.join("branches.json"), &branches, "分支").unwrap();
        let mem = |id: &str, gid: &str| Memory {
            id: id.into(),
            scope: "group_shared".into(),
            character_id: None,
            group_id: Some(gid.into()),
            kind: "fact".into(),
            content: id.into(),
            confidence: 0.8,
            importance: 0.6,
            created_at: 1,
            updated_at: 1,
            archived: false,
            source: "manual".into(),
        };
        write_json(
            &env.dir.join("memories.json"),
            &vec![mem("m2", "g2"), mem("m3", "g3")],
            "记忆",
        )
        .unwrap();

        delete_character(h.clone(), "c1".into()).unwrap();

        let groups: Vec<GroupChat> = read_json(&env.dir.join("groups.json"));
        assert_eq!(groups.len(), 1);
        assert_eq!(groups[0].id, "g3");
        assert_eq!(groups[0].member_ids, vec!["c2", "c3"]);
        let histories_after: HashMap<String, Vec<GroupMessage>> =
            read_json(&env.dir.join("group_conversations.json"));
        assert!(
            !histories_after.contains_key("g2") && histories_after.contains_key("g3"),
            "两人群删除后历史级联清理，幸存群历史保留"
        );
        let summaries_after: HashMap<String, ConversationSummary> =
            read_json(&env.dir.join("group_summaries.json"));
        assert!(
            summaries_after
                .keys()
                .all(|k| !k.starts_with("g2:") && !k.starts_with("branch:g:g2:")),
            "已删除群的主线/分支摘要均清理"
        );
        assert!(
            !summaries_after.contains_key("g3:c1")
                && !summaries_after.contains_key("branch:g:g3:br:c1"),
            "幸存群中已删除 speaker 的摘要清理"
        );
        assert!(
            summaries_after.contains_key("g3:c2")
                && summaries_after.contains_key("branch:g:g3:br:c2")
                && summaries_after.contains_key("g4:c1")
        );
        let branches_after: HashMap<String, Vec<Branch>> =
            read_json(&env.dir.join("branches.json"));
        assert!(
            !branches_after.contains_key("g:g2") && branches_after.contains_key("g:g3"),
            "仅删除失效两人群的分支"
        );
        let memories_after = read_memories(&h).unwrap();
        assert!(
            !memories_after
                .iter()
                .any(|m| m.group_id.as_deref() == Some("g2"))
                && memories_after
                    .iter()
                    .any(|m| m.group_id.as_deref() == Some("g3")),
            "群记忆按群级联"
        );
    }

    #[test]
    fn character_card_roundtrips_only_private_memories_with_new_ids() {
        let env = test_env::scoped_data_dir("cmd-card-memory");
        let app = runtime::test_app();
        let h = app.handle().clone();
        fs::write(env.dir.join(EXAMPLE_SEED_MARKER), "seeded once").unwrap();
        write_characters(
            &h,
            &[
                fixture_character("c1", "deepseek", 6000),
                fixture_character("c2", "deepseek", 6000),
            ],
        )
        .unwrap();
        let memory = |id: &str, cid: Option<&str>, gid: Option<&str>, content: &str| Memory {
            id: id.into(),
            scope: if gid.is_some() {
                "group_shared".into()
            } else {
                "character_private".into()
            },
            character_id: cid.map(str::to_string),
            group_id: gid.map(str::to_string),
            kind: "fact".into(),
            content: content.into(),
            confidence: 0.8,
            importance: 0.7,
            created_at: 1,
            updated_at: 1,
            archived: false,
            source: "manual".into(),
        };
        write_json(
            &env.dir.join("memories.json"),
            &vec![
                memory("m-private", Some("c1"), None, "只属于 c1"),
                memory("m-group", Some("c1"), Some("g1"), "不得随卡导出"),
                memory("m-other", Some("c2"), None, "属于 c2"),
            ],
            "记忆",
        )
        .unwrap();

        let exported = export_character_card(h.clone(), "c1".into()).unwrap();
        let raw = fs::read_to_string(exported).unwrap();
        let card: CharacterCard = serde_json::from_str(&raw).unwrap();
        assert_eq!(card.version, CHARACTER_CARD_VERSION);
        assert_eq!(card.character.id, "c1");
        assert_eq!(card.memories.len(), 1, "只导出该角色的私有记忆");
        assert_eq!(card.memories[0].content, "只属于 c1");

        let characters = import_character_card(h.clone(), raw).unwrap();
        let imported = characters
            .iter()
            .find(|c| c.id != "c1" && c.id != "c2")
            .expect("生成导入角色");
        assert_eq!(imported.name, "角色c1（导入）");
        let all = read_memories(&h).unwrap();
        let imported_memories: Vec<&Memory> = all
            .iter()
            .filter(|m| m.character_id.as_deref() == Some(&imported.id))
            .collect();
        assert_eq!(imported_memories.len(), 1);
        assert_eq!(imported_memories[0].content, "只属于 c1");
        assert_ne!(
            imported_memories[0].id, "m-private",
            "导入记忆必须生成新 id"
        );
        assert_eq!(imported_memories[0].scope, "character_private");
        assert!(imported_memories[0].group_id.is_none(), "不得导入群归属");
        assert!(
            all.iter().any(|m| m.id == "m-private")
                && all.iter().any(|m| m.id == "m-group")
                && all.iter().any(|m| m.id == "m-other"),
            "本机原记忆均保留"
        );
    }

    #[test]
    fn character_card_import_accepts_legacy_bare_character() {
        let env = test_env::scoped_data_dir("cmd-card-legacy");
        let app = runtime::test_app();
        let h = app.handle().clone();
        fs::write(env.dir.join(EXAMPLE_SEED_MARKER), "seeded once").unwrap();
        write_characters(&h, &[]).unwrap();
        let legacy =
            serde_json::to_string(&fixture_character("legacy-id", "deepseek", 6000)).unwrap();

        let characters = import_character_card(h.clone(), legacy).unwrap();

        assert_eq!(characters.len(), 1);
        assert_ne!(characters[0].id, "legacy-id", "旧卡也必须生成新角色 id");
        assert!(
            read_memories(&h).unwrap().is_empty(),
            "旧卡没有记忆字段时保持兼容"
        );
    }

    #[test]
    fn ensure_providers_moves_plaintext_keys_into_secrets() {
        let env = test_env::scoped_data_dir("cmd-plainkey");
        let app = runtime::test_app();
        let h = app.handle().clone();
        // 老版本数据：ai_providers.json 里带明文 key。
        fs::write(
            env.dir.join("ai_providers.json"),
            serde_json::json!([{
                "id": "deepseek", "name": "DeepSeek",
                "api_url": "https://api.deepseek.com/chat/completions",
                "default_model": "deepseek-chat", "api_key": "sk-plain-old", "enabled": true
            }])
            .to_string(),
        )
        .unwrap();

        let providers = ensure_providers(&h).unwrap();

        let dp = providers.iter().find(|p| p.id == "deepseek").unwrap();
        assert_eq!(dp.api_key, "sk-plain-old", "内存中的 provider 注水了 key");
        assert_eq!(
            dp.default_model, "deepseek-chat",
            "ensure_providers 只迁移 key，不再承担数据版本迁移"
        );
        let raw = fs::read_to_string(env.dir.join("ai_providers.json")).unwrap();
        assert!(!raw.contains("sk-plain-old"), "JSON 不再含明文 key");
        assert!(raw.contains("deepseek-chat"), "读取路径保持用户原模型");
        assert_eq!(
            secrets::get_secret(&h, "deepseek").as_deref(),
            Some("sk-plain-old"),
            "key 迁入 secrets 层"
        );
    }

    #[test]
    fn provider_save_preserves_blank_key_and_clears_only_when_requested() {
        let _env = test_env::scoped_data_dir("cmd-provider-key-state");
        let app = runtime::test_app();
        let h = app.handle().clone();
        write_providers_json(
            &h,
            &[AiProvider {
                id: "deepseek".into(),
                name: "DeepSeek".into(),
                api_url: DEEPSEEK_BASE_URL.into(),
                default_model: DEEPSEEK_DEFAULT_MODEL.into(),
                api_key: String::new(),
                enabled: true,
            }],
        )
        .unwrap();
        secrets::set_secret(&h, "deepseek", "sk-test-preserved").unwrap();

        let update = |clear_api_key| AiProviderUpdate {
            id: "deepseek".into(),
            name: "DeepSeek".into(),
            api_url: DEEPSEEK_BASE_URL.into(),
            default_model: DEEPSEEK_DEFAULT_MODEL.into(),
            api_key: String::new(),
            clear_api_key,
            enabled: true,
        };

        let preserved = save_providers(h.clone(), vec![update(false)]).unwrap();
        assert!(preserved[0].has_api_key, "Key 输入留空时保留已保存凭据");
        assert_eq!(
            secrets::get_secret(&h, "deepseek").as_deref(),
            Some("sk-test-preserved")
        );
        let raw = fs::read_to_string(_env.dir.join("ai_providers.json")).unwrap();
        assert!(
            !raw.contains("sk-test-preserved"),
            "保留凭据也不得回写明文 JSON"
        );

        let cleared = save_providers(h.clone(), vec![update(true)]).unwrap();
        assert!(!cleared[0].has_api_key, "只有显式勾选清除才删除凭据");
        assert!(secrets::get_secret(&h, "deepseek").is_none());
    }

    #[test]
    fn read_characters_preserves_explicit_model_choices() {
        let env = test_env::scoped_data_dir("cmd-deepseek-model-choice");
        let app = runtime::test_app();
        let h = app.handle().clone();
        fs::write(env.dir.join(EXAMPLE_SEED_MARKER), "seeded once").unwrap();
        let mut legacy = fixture_character("legacy", "deepseek", 6000);
        legacy.model = "deepseek-chat".into();
        let mut custom = fixture_character("custom", "deepseek", 6000);
        custom.model = "my-model".into();
        let mut other = fixture_character("other", "openai", 6000);
        other.model = "deepseek-reasoner".into();
        write_characters(&h, &[legacy, custom, other]).unwrap();

        let characters = read_characters(&h).unwrap();

        assert_eq!(characters[0].model, "deepseek-chat");
        assert_eq!(characters[1].model, "my-model");
        assert_eq!(characters[2].model, "deepseek-reasoner");
        let persisted: Vec<Character> =
            read_json_checked(&env.dir.join("characters.json")).unwrap();
        assert_eq!(
            persisted[0].model, "deepseek-chat",
            "读取路径不得反复覆盖用户选择"
        );
    }

    #[test]
    fn example_characters_seed_once_and_respect_deletion() {
        let env = test_env::scoped_data_dir("cmd-seed");
        let app = runtime::test_app();
        let h = app.handle().clone();
        // 预置一个退役示例，验证升级时被清理。
        write_json(
            &env.dir.join("characters.json"),
            &vec![fixture_character("example-zhao-tiezui", "deepseek", 6000)],
            "角色",
        )
        .unwrap();

        let list = read_characters(&h).unwrap();
        assert!(list.iter().any(|c| c.id == "peter"), "首启 seed 示例角色");
        assert!(
            !list.iter().any(|c| c.id == "example-zhao-tiezui"),
            "退役示例被清理"
        );

        // 删除示例后不得复活（seed 标记幂等）。
        delete_character(h.clone(), "peter".into()).unwrap();
        let after = read_characters(&h).unwrap();
        assert!(
            !after.iter().any(|c| c.id == "peter"),
            "删除的示例角色不再复活"
        );
    }

    #[test]
    fn group_repetition_guard_blocks_only_self_repeats() {
        let env = test_env::scoped_data_dir("cmd-group-echo");
        let app = runtime::test_app();
        let h = app.handle().clone();
        test_runtime().block_on(async {
            let addr = spawn_chat_server().await; // 固定回复「好的」，天然构成复读
            write_providers_json(
                &h,
                &[AiProvider {
                    id: "mock".into(),
                    name: "Mock".into(),
                    api_url: format!("http://{addr}"),
                    default_model: "m".into(),
                    api_key: String::new(),
                    enabled: true,
                }],
            )
            .unwrap();
            fs::write(env.dir.join(EXAMPLE_SEED_MARKER), "seeded once").unwrap();
            write_characters(
                &h,
                &[
                    fixture_character("c1", "mock", 6000),
                    fixture_character("c2", "mock", 6000),
                    fixture_character("c3", "mock", 6000),
                ],
            )
            .unwrap();
            write_json(
                &env.dir.join("groups.json"),
                &vec![GroupChat {
                    id: "g1".into(),
                    name: "回声群".into(),
                    avatar: String::new(),
                    member_ids: vec!["c1".into(), "c2".into(), "c3".into()],
                    auto_rounds: 1,
                    speaking_mode: "sequential".into(),
                    next_speaker_id: None,
                    shared_memory_enabled: true,
                    quieter: false,
                    natural_flow: false,
                }],
                "群聊",
            )
            .unwrap();
            let gmsg = |id: &str, sender: Option<&str>, content: &str| GroupMessage {
                id: id.into(),
                sender_type: if sender.is_some() {
                    "character".into()
                } else {
                    "user".into()
                },
                sender_id: sender.map(str::to_string),
                sender_name: sender.unwrap_or("我").into(),
                content: content.into(),
                ..Default::default()
            };

            // 复读浪潮：前面已有两人说了「好的」，c3 跟拍同一句仍然放行——
            // 跟别人复读不限次数（旧的计数式护栏会在这里误拦）。
            let wave = vec![
                gmsg("m1", None, "开场聊两句"),
                gmsg("m2", Some("c1"), "好的"),
                gmsg("m3", Some("c2"), "好的！"),
            ];
            let kept = send_group_message(
                h.clone(),
                app.state(),
                "g1".into(),
                "c3".into(),
                wave,
                "req-echo-1".into(),
                None,
                None,
            )
            .await
            .unwrap();
            assert!(kept, "跟别人复读（第几拍都一样）应保留");

            // 同一人转圈：c1 自己最近已说过「好的」，再说一遍 → Ok(false) 静默跳过。
            let looped = vec![
                gmsg("m1", None, "开场聊两句"),
                gmsg("m2", Some("c1"), "好的"),
                gmsg("m3", Some("c2"), "好的！"),
            ];
            let kept = send_group_message(
                h.clone(),
                app.state(),
                "g1".into(),
                "c1".into(),
                looped,
                "req-echo-2".into(),
                None,
                None,
            )
            .await
            .unwrap();
            assert!(!kept, "一个人重复自己最近的发言应返回跳过信号");
        });
    }

    /// 「整理」的释义级合并端到端。判据的性质决定了本地字面相似度合并不了
    /// 「用户是程序员 / 用户的职业是程序员」这一对（`intelligence` 里那条 pin 测试
    /// 把实测数字钉住了），所以这条路必须靠模型判定：
    /// 1) 没有可用接口时静默退回本地路径，`judged=false`，一条都不合并；
    /// 2) 接上模型后按判定分组合并，并且请求里真的带着编号后的记忆清单。
    #[test]
    fn consolidate_merges_paraphrase_only_when_model_judges() {
        let env = test_env::scoped_data_dir("cmd-consolidate-judge");
        let app = runtime::test_app();
        let h = app.handle().clone();
        fs::write(env.dir.join(EXAMPLE_SEED_MARKER), "seeded once").unwrap();
        write_characters(&h, &[fixture_character("c1", "mock", 6000)]).unwrap();
        let t = now();
        let mem = |id: &str, content: &str, importance: f32, updated_at: i64| Memory {
            id: id.into(),
            scope: "character_private".into(),
            character_id: Some("c1".into()),
            group_id: None,
            kind: "user_fact".into(),
            content: content.into(),
            confidence: 0.8,
            importance,
            created_at: updated_at,
            updated_at,
            archived: false,
            source: "llm".into(),
        };
        // updated_at 递减，判定清单里的序号因此确定为 1=m1、2=m2、3=m3。
        write_json(
            &env.dir.join("memories.json"),
            &vec![
                mem("m1", "用户是程序员", 0.9, t),
                mem("m2", "用户的职业是程序员", 0.4, t - 10),
                mem("m3", "用户喜欢喝咖啡", 0.7, t - 20),
            ],
            "记忆",
        )
        .unwrap();

        test_runtime().block_on(async {
            // 1) 角色指向不存在的接口：判定跑不起来。
            let report = consolidate_memories(h.clone(), Some("c1".into()), None)
                .await
                .unwrap();
            assert!(!report.judged, "没接上模型时不许声称判过");
            assert_eq!(report.merged, 0, "字面判据合并不了释义对");
            assert_eq!(report.kept, 3);

            // 2) 接上 mock：模型把 1、2 判成同一件事。
            let (addr, seen) = spawn_complete_server("[[\"1\",\"2\"]]").await;
            write_providers_json(
                &h,
                &[AiProvider {
                    id: "mock".into(),
                    name: "Mock".into(),
                    api_url: format!("http://{addr}"),
                    default_model: "m".into(),
                    api_key: String::new(),
                    enabled: true,
                }],
            )
            .unwrap();
            let report = consolidate_memories(h.clone(), Some("c1".into()), None)
                .await
                .unwrap();
            assert!(report.judged);
            assert_eq!(report.merged, 1);
            assert_eq!(report.kept, 2);
            let left = read_memories(&h).unwrap();
            assert_eq!(left.len(), 2);
            assert!(
                left.iter().any(|m| m.id == "m1") && !left.iter().any(|m| m.id == "m2"),
                "保留有效分更高的 m1，吸收 m2"
            );
            assert!(
                left.iter().any(|m| m.content == "用户喜欢喝咖啡"),
                "没被判进组的记忆不受影响"
            );
            let sent = seen.lock().unwrap().join("\n");
            assert!(
                sent.contains("用户的职业是程序员") && sent.contains("用户喜欢喝咖啡"),
                "请求里必须真的带着编号后的记忆清单：{sent}"
            );
            assert!(sent.contains("陈述同一件事实"), "系统提示必须是判定提示");
        });
    }

    /// 模型答不出分组（返回的不是 JSON）时：本地那部分照做，且「判过但判出 0 组」
    /// 要与「压根没判」区分开——前者 `judged=true`，界面才不会把「合并 0 条」
    /// 读成「本次没做释义判定」。
    #[test]
    fn consolidate_survives_unparsable_judge_reply() {
        let env = test_env::scoped_data_dir("cmd-consolidate-garbage");
        let app = runtime::test_app();
        let h = app.handle().clone();
        fs::write(env.dir.join(EXAMPLE_SEED_MARKER), "seeded once").unwrap();
        write_characters(&h, &[fixture_character("c1", "mock", 6000)]).unwrap();
        let t = now();
        let mem = |id: &str, content: &str| Memory {
            id: id.into(),
            scope: "character_private".into(),
            character_id: Some("c1".into()),
            group_id: None,
            kind: "user_fact".into(),
            content: content.into(),
            confidence: 0.8,
            importance: 0.7,
            created_at: t,
            updated_at: t,
            archived: false,
            source: "llm".into(),
        };
        write_json(
            &env.dir.join("memories.json"),
            &vec![
                mem("m1", "用户是程序员"),
                mem("m2", "用户的职业是程序员"),
                mem("m3", "用户是程序员。"),
            ],
            "记忆",
        )
        .unwrap();

        test_runtime().block_on(async {
            let (addr, _seen) = spawn_complete_server("我不确定，没法判断。").await;
            write_providers_json(
                &h,
                &[AiProvider {
                    id: "mock".into(),
                    name: "Mock".into(),
                    api_url: format!("http://{addr}"),
                    default_model: "m".into(),
                    api_key: String::new(),
                    enabled: true,
                }],
            )
            .unwrap();
            let report = consolidate_memories(h.clone(), Some("c1".into()), None)
                .await
                .unwrap();
            assert_eq!(report.merged, 1, "只差句号的那对仍由本地判据合并");
            assert_eq!(report.kept, 2);
            assert!(report.judged, "问过模型就算判过，即使它判出 0 组");
            let left = read_memories(&h).unwrap();
            assert!(
                left.iter().any(|m| m.id == "m2"),
                "判不出来时释义对不许合并"
            );
        });
    }

    /// 摘要锚点失效后必须整体重置：历史被清空/大量删除时若继续沿用 summarized_messages，
    /// 新消息会被当作「已摘要」跳过，模型收到的上下文是空的。单聊与群聊共用这段逻辑。
    #[test]
    fn stale_summary_anchor_is_reset_and_persisted() {
        let env = test_env::scoped_data_dir("summary-anchor");
        let p = env.dir.join("anchors.json");
        let mut summaries: HashMap<String, ConversationSummary> = HashMap::new();
        summaries.insert(
            "k".into(),
            ConversationSummary {
                summary: "旧摘要".into(),
                summarized_messages: 5,
                updated_at: 1,
                polished_messages: 3,
            },
        );
        write_json(&p, &summaries, "测试摘要").unwrap();

        // 历史只剩 2 条 < 已摘要 5 条 → 锚点失效，重置且落盘
        let (map, existing, already) = load_summary_anchor(&p, "k", 2, "测试摘要").unwrap();
        assert_eq!(existing.summarized_messages, 0, "失效锚点必须归零");
        assert!(existing.summary.is_empty(), "摘要正文一并清掉");
        assert_eq!(already, 0, "不得再跳过任何消息");
        assert!(!map.contains_key("k"), "返回的表里也要移除");
        let on_disk: HashMap<String, ConversationSummary> = read_json_checked(&p).unwrap();
        assert!(
            !on_disk.contains_key("k"),
            "重置必须落盘，否则下次又读回旧锚点"
        );

        // 历史仍长于已摘要条数 → 原样沿用，不重置
        write_json(&p, &summaries, "测试摘要").unwrap();
        let (map, existing, already) = load_summary_anchor(&p, "k", 9, "测试摘要").unwrap();
        assert_eq!(existing.summarized_messages, 5);
        assert_eq!(existing.summary, "旧摘要");
        assert_eq!(already, 5);
        assert!(map.contains_key("k"));

        // 边界：恰好相等不算失效（等长历史仍是同一段对话）
        let (_, existing, already) = load_summary_anchor(&p, "k", 5, "测试摘要").unwrap();
        assert_eq!(existing.summarized_messages, 5, "等长不该触发重置");
        assert_eq!(already, 5);

        // 从未摘要过的键：返回默认值而不是报错
        let (_, existing, already) = load_summary_anchor(&p, "missing", 3, "测试摘要").unwrap();
        assert_eq!(existing.summarized_messages, 0);
        assert_eq!(already, 0);
    }

    /// `delete_memory` 此前只有 gate 里「函数名还在」这一条 grep 押着。实测把函数体里
    /// 那句 `v.retain(|m| m.id != id)` 摘掉——命令照样返回 Ok，gate 56 条全绿、136 个
    /// 后端测试也全绿，界面上那颗删除按钮点了跟没点一样。所以这条押行为：删掉的必须
    /// 是**那一条**，而且必须落盘（只看返回值会漏掉「删了没写盘、下次启动又读回来」）。
    #[test]
    fn delete_memory_command_removes_exactly_that_row_and_persists() {
        let _env = test_env::scoped_data_dir("cmd-del-memory");
        let app = runtime::test_app();
        let h = app.handle().clone();
        let mem = |id: &str| Memory {
            id: id.into(),
            scope: "character_private".into(),
            character_id: Some("c1".into()),
            group_id: None,
            kind: "user_fact".into(),
            content: format!("{id} 的内容"),
            confidence: 0.8,
            importance: 0.6,
            created_at: 1,
            updated_at: 1,
            archived: false,
            source: String::new(),
        };
        save_memories(&h, &[mem("m1"), mem("m2"), mem("m3")]).unwrap();

        let left = delete_memory(h.clone(), "m2".into()).unwrap();
        assert_eq!(
            left.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
            ["m1", "m3"],
            "返回值里必须只少了被点掉那一条"
        );
        assert_eq!(
            read_memories(&h)
                .unwrap()
                .iter()
                .map(|m| m.id.as_str())
                .collect::<Vec<_>>(),
            ["m1", "m3"],
            "删除必须落盘"
        );
        let after = delete_memory(h.clone(), "并不存在的 id".into()).unwrap();
        assert_eq!(after.len(), 2, "删不存在的 id 不许连坐");
    }

    /// 取消也一样只有 grep 押着：把 `cancel_request` 的函数体改成「不调 state.cancel，
    /// 直接返回 true」，gate 与 136 个后端测试全绿——ai.rs 那两条取消测试测的是
    /// `AppState::cancel` 自己，没有任何东西押着命令层真的调了它。前端看到的是
    /// 「停止」按钮返回成功、而流照样往下跑。
    #[test]
    fn cancel_request_command_flips_the_flag_the_stream_loop_reads() {
        let app = runtime::test_app();
        assert!(cancel_request(app.state(), "req-1".into()));
        let state = app.state::<AppState>();
        let map = state.cancellations.lock().unwrap();
        let flag = map
            .get("req-1")
            .expect("取消标志必须落进共享表：流式循环每个 delta 读的就是它");
        assert!(
            flag.load(std::sync::atomic::Ordering::SeqCst),
            "标志必须被置起，否则等于没取消"
        );
        assert!(map.get("req-2").is_none(), "不许连坐别的请求");
    }
}
