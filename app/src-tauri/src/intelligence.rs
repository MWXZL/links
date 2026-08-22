use crate::models::{
    ChatMessage, ConsolidationReport, GroupMessage, KnowledgeChunk, KnowledgeDocument, Memory,
    RetrievalHit,
};
use base64::Engine as _;
use std::collections::{HashMap, HashSet};

/// 上下文预算用的 token 估算：CJK/全角字符按 1 token 一个，其余按 4 字符 1 token。
///
/// 这里**故意不装真分词器**。它唯一的用途是决定「历史留几条」，而真正在跑的提供商
/// （DeepSeek / GLM / Qwen）各有各的词表，拿 OpenAI 的 cl100k 去数它们的 token，
/// 精度本来就是假的；代价却是启动时解析 ~1.7MB 词表，还得套一层 OnceLock 才不至于
/// 让一次 send_message 卡上几百毫秒。按字符分档的误差与「换个厂商」本身带来的误差
/// 同量级，而且方向偏保守——中文按 1:1 记会高估 DeepSeek 一侧的真实用量，宁可少留
/// 几条历史，也不要低估到超模型上下文上限。
pub fn estimate_tokens(text: &str) -> usize {
    let mut wide = 0usize;
    let mut narrow = 0usize;
    for ch in text.chars() {
        if is_wide_char(ch) {
            wide += 1;
        } else {
            narrow += 1;
        }
    }
    wide + narrow.div_ceil(4)
}

/// 汉字、日文假名、韩文、以及中日韩标点与全角形式：这些字符在各家词表里
/// 大致都是「一个字一个 token」量级，与拉丁字母的 ~4 字符 1 token 相差一个数量级。
fn is_wide_char(ch: char) -> bool {
    matches!(ch as u32,
        0x1100..=0x11FF      // 韩文字母
        | 0x2E80..=0x303F    // CJK 部首补充 · 康熙部首 · CJK 符号与标点
        | 0x3040..=0x30FF    // 平假名 · 片假名
        | 0x3130..=0x318F    // 韩文兼容字母
        | 0x3400..=0x4DBF    // CJK 扩展 A
        | 0x4E00..=0x9FFF    // CJK 统一汉字
        | 0xAC00..=0xD7AF    // 韩文音节
        | 0xF900..=0xFAFF    // CJK 兼容汉字
        | 0xFF00..=0xFFEF    // 全角形式
        | 0x20000..=0x2FA1F  // CJK 扩展 B 及以上
    )
}

pub fn summarize_chat(messages: &[ChatMessage], max_chars: usize) -> String {
    let mut facts = Vec::new();
    for m in messages {
        let label = if m.role == "user" { "用户" } else { "角色" };
        let expanded = merge_attachment_summary(&m.content, &m.attachments, " ");
        let compact = expanded.split_whitespace().collect::<Vec<_>>().join(" ");
        if !compact.is_empty() {
            facts.push(format!("{label}: {compact}"));
        }
    }
    let joined = facts.join("；");
    if joined.chars().count() <= max_chars {
        joined
    } else {
        joined.chars().take(max_chars).collect::<String>() + "…"
    }
}

pub fn budget_chat(
    history: &[ChatMessage],
    budget: usize,
    prior_summary: &str,
) -> (Vec<ChatMessage>, String, usize) {
    let reserve = budget.min(1200);
    let target = budget.saturating_sub(reserve).max(300);
    let mut used = estimate_tokens(prior_summary);
    let mut kept = Vec::new();
    for message in history.iter().rev() {
        let cost = estimate_tokens(&message.content) + 6;
        if used + cost > target && !kept.is_empty() {
            break;
        }
        used += cost;
        kept.push(message.clone());
    }
    kept.reverse();
    let dropped = history.len().saturating_sub(kept.len());
    let summary = if dropped > 0 {
        let fresh = summarize_chat(&history[..dropped], 1800);
        if prior_summary.trim().is_empty() {
            fresh
        } else {
            format!("{prior_summary}；{fresh}")
        }
    } else {
        prior_summary.to_string()
    };
    (kept, summary, dropped)
}

pub fn group_transcript(history: &[GroupMessage], max_tokens: usize) -> String {
    let mut lines = Vec::new();
    let mut used = 0;
    for m in history.iter().rev() {
        let body = merge_attachment_summary(&m.content, &m.attachments, " ");
        let line = if let Some(reply) = &m.reply_to {
            format!(
                "{}：{}（回复 {}：{}）",
                m.sender_name, body, reply.author, reply.preview
            )
        } else {
            format!("{}：{}", m.sender_name, body)
        };
        let cost = estimate_tokens(&line);
        if used + cost > max_tokens && !lines.is_empty() {
            break;
        }
        used += cost;
        lines.push(line);
    }
    lines.reverse();
    lines.join("\n")
}

pub fn extract_memory_candidates(text: &str) -> Vec<(String, String)> {
    let trimmed = text.trim();
    if trimmed.chars().count() < 3 {
        return vec![];
    }
    let question = trimmed.contains('？') || trimmed.trim_end().ends_with('?');
    let kind = if !question
        && (trimmed.starts_with("我叫")
            || trimmed.starts_with("我的名字是")
            || trimmed.starts_with("我是"))
    {
        Some("user_fact")
    } else if !question
        && (trimmed.starts_with("我喜欢")
            || trimmed.starts_with("我爱")
            || trimmed.starts_with("我不喜欢"))
    {
        Some("preference")
    } else if trimmed.contains("请记住") || trimmed.starts_with("记住") {
        Some("event")
    } else if !question
        && trimmed.contains("我们")
        && [
            "朋友",
            "同事",
            "同学",
            "家人",
            "情侣",
            "夫妻",
            "搭档",
            "认识",
            "在一起",
            "关系",
        ]
        .iter()
        .any(|word| trimmed.contains(word))
    {
        Some("relationship")
    } else if trimmed.contains("老梗") {
        Some("running_joke")
    } else {
        None
    };
    kind.map(|kind| vec![(kind.into(), trimmed.chars().take(240).collect())])
        .unwrap_or_default()
}

/// LLM 记忆提取的系统提示（v3.0）。
pub const EXTRACT_MEMORIES_PROMPT: &str = "你是记忆提取器。从对话中提取值得长期记住的、关于「用户」的信息（事实、偏好、关系、事件、持续笑点）。只提取对未来对话有用的内容；不要提取角色介绍自己的话；不要编造。输出 JSON 数组，每项形如 {\"kind\":\"user_fact|preference|relationship|event|running_joke\",\"content\":\"一句话中文描述\",\"confidence\":0.0到1.0}；没有可提取的就输出 []。只输出 JSON，不要其他文字。";

/// LLM 摘要润色的系统提示（v3.0）。
pub const SUMMARY_POLISH_PROMPT: &str = "你是对话档案员。把用户给出的「历史摘要」压缩润色成不超过 150 字的第三人称中文摘要，保留：用户的事实与偏好、双方的约定、正在进行的话题、情绪基调。只输出摘要正文，不要标题和引号。";

const MEMORY_KINDS: [&str; 5] = [
    "user_fact",
    "preference",
    "relationship",
    "event",
    "running_joke",
];
const MAX_LLM_MEMORY_CANDIDATES: usize = 5;

/// 解析 LLM 记忆提取输出：容忍代码围栏与前后杂文，只认第一个 JSON 数组；
/// 未知 kind 归为 user_fact，置信度截到 0.3–1.0，内容截 240 字，最多 5 条。
pub fn parse_memory_candidates(raw: &str) -> Vec<(String, String, f32)> {
    let start = match raw.find('[') {
        Some(i) => i,
        None => return vec![],
    };
    let end = match raw.rfind(']') {
        Some(i) if i > start => i,
        _ => return vec![],
    };
    let parsed: Vec<serde_json::Value> = match serde_json::from_str(&raw[start..=end]) {
        Ok(v) => v,
        Err(_) => return vec![],
    };
    let mut out = Vec::new();
    for item in parsed {
        let content: String = item
            .get("content")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .chars()
            .take(240)
            .collect();
        if content.is_empty() {
            continue;
        }
        let kind_raw = item
            .get("kind")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_lowercase();
        let kind = if MEMORY_KINDS.contains(&kind_raw.as_str()) {
            kind_raw
        } else {
            "user_fact".into()
        };
        let confidence = (item
            .get("confidence")
            .and_then(|v| v.as_f64())
            .unwrap_or(0.7) as f32)
            .clamp(0.3, 1.0);
        out.push((kind, content, confidence));
        if out.len() >= MAX_LLM_MEMORY_CANDIDATES {
            break;
        }
    }
    out
}

const SUMMARY_POLISH_BATCH: usize = 8;

/// 机械摘要积累到一批（8 条被摘要消息）后才值得花一次 LLM 调用去润色。
pub fn needs_summary_polish(summarized: usize, polished: usize) -> bool {
    summarized > 0 && summarized.saturating_sub(polished) >= SUMMARY_POLISH_BATCH
}

/// 清洗 LLM 摘要输出：去围栏与包裹引号、截断超长；空的或疑似拒答的返回 None
/// （调用方回退机械摘要，拒答文本绝不能被当成摘要存档）。
pub fn clean_summary_output(raw: &str, max_chars: usize) -> Option<String> {
    let mut s = raw.trim();
    if s.starts_with("```") {
        s = s
            .trim_start_matches("```")
            .trim_start_matches("markdown")
            .trim_start_matches("text");
        s = s.trim_end_matches("```");
        s = s.trim();
    }
    let s = s
        .trim_matches(|c| c == '"' || c == '「' || c == '」' || c == '“' || c == '”')
        .trim();
    if s.is_empty() {
        return None;
    }
    let lower = s.to_lowercase();
    const REFUSALS: [&str; 6] = [
        "抱歉",
        "对不起",
        "很遗憾",
        "无法完成",
        "i'm sorry",
        "i cannot",
    ];
    if REFUSALS.iter().any(|r| lower.starts_with(r)) {
        return None;
    }
    Some(s.chars().take(max_chars).collect())
}

/// 插入端去重：只兜住**逐字近似**的重复（同一句话被再说一遍、只差标点或个别虚词）。
///
/// 它抓不住换句话说的同一件事，这是判据本身的性质、不是阈值调得不好——见
/// `CONSOLIDATE_SIMILARITY` 上方那段实测。释义级别的去重是「整理」的职责
/// （`consolidate_with_merge_groups`，用模型判定），插入端故意保持零成本、
/// 不发网络请求：它跑在聊天主路径上（`maybe_capture_memory`）。
pub fn dedupe_memories(existing: &[Memory], content: &str) -> bool {
    let normalized = normalize(content);
    existing
        .iter()
        .any(|m| similarity(&normalize(&m.content), &normalized) > CONSOLIDATE_SIMILARITY)
}

/// 字符二元 Jaccard 的合并门槛。**这个数字不该再被调**，理由是实测出来的：
/// 它衡量的是字面重合，而记忆去重要衡量的是「说的是不是同一件事」，两者在真实
/// 措辞上顺序甚至是反的。2026-08-20 用「智能提取会产出什么」的措辞量了 12 对
/// （`scripts/verify-memory-merge.mjs`，纯离线）：
///
/// - 该合并的（同一件事换句话说）落在 **0.111–0.444**：
///   「用户是程序员」⇄「用户的职业是程序员」0.444（最高）、「用户的生日是三月七号」⇄
///   「用户生日在 3 月 7 日」0.133、「用户在做一个聊天软件」⇄「用户正在开发一款聊天
///   应用」0.111（最低）。
/// - 不该合并的（不同的事恰好措辞像）落在 **0.250–0.636**：
///   「用户的生日是三月七号」⇄「用户的生日是三月八号」**0.636**（最高）、
///   「用户喜欢喝咖啡」⇄「用户喜欢喝茶」0.571、「用户养猫」⇄「用户养狗」0.500。
///
/// 该合并的那组整段落在不该合并那组的区间里，最高分还出自互相排斥的一对——判据的
/// 排序本身是反的，所以**不存在**能分开它们的阈值。往下调只会先把「三月七号/三月
/// 八号」「喜欢咖啡/喜欢茶」合并掉，而合并是破坏性的（丢掉一条记忆的内容）。
/// 保留 0.82 是当作「逐字重复」的兜底判据用，不指望它做释义级判断；
/// 释义级判断走 `MERGE_JUDGE_PROMPT`。`pin_bigram_similarity_cannot_separate_paraphrase_from_contrast`
/// 把上面这组数拿测试钉住了，防止以后有人靠调这个数来「修」合并不生效。
const CONSOLIDATE_SIMILARITY: f32 = 0.82;
const ARCHIVE_MIN_AGE_DAYS: f32 = 30.0;
const ARCHIVE_SCORE_THRESHOLD: f32 = 0.15;
const DAY_SECS: f32 = 86_400.0;

/// 「整理」里判断哪些记忆说的是同一件事。只做判断、不改写内容：合并后保留哪一条
/// 由本地的有效分决定（见 `consolidate_with_merge_groups`），模型只回答分组。
/// 温度取 0、要求纯 JSON，判不出来就回 `[]`——宁可不合并也不能错合并。
pub const MERGE_JUDGE_PROMPT: &str = "你在帮忙整理一份长期记忆清单。下面每行是一条记忆，格式为「编号<TAB>内容」。找出**陈述同一件事实**的记忆，把它们的编号分成一组。\n判定标准很严：只有换句话说的同一件事才算同一组（例：「用户是程序员」与「用户的职业是程序员」）。以下都**不算**同一组：同一话题下的不同事实（「喜欢咖啡」与「喜欢茶」）、有包含关系但信息量不同的（「养猫」与「养了一只叫豆豆的猫」如果后者多出名字，仍按不同处理）、互相矛盾的。拿不准就不要分到一组。\n输出 JSON 数组，每项是一组编号的数组，例如 [[\"3\",\"7\"],[\"1\",\"4\",\"9\"]]；没有任何一组就输出 []。只输出 JSON，不要其他文字。";

/// 解析「整理」判定返回的分组。宽进严出：只认能解析出来的字符串编号，
/// 少于两个成员的组直接丢掉（一个编号成不了合并）。
pub fn parse_merge_groups(raw: &str) -> Vec<Vec<String>> {
    let start = match raw.find('[') {
        Some(i) => i,
        None => return vec![],
    };
    let end = match raw.rfind(']') {
        Some(i) if i > start => i,
        _ => return vec![],
    };
    let parsed: Vec<serde_json::Value> = match serde_json::from_str(&raw[start..=end]) {
        Ok(v) => v,
        Err(_) => return vec![],
    };
    let mut out: Vec<Vec<String>> = Vec::new();
    for group in parsed {
        let Some(items) = group.as_array() else {
            continue;
        };
        let mut ids: Vec<String> = Vec::new();
        for item in items {
            let id = match item {
                serde_json::Value::String(s) => s.trim().to_string(),
                serde_json::Value::Number(n) => n.to_string(),
                _ => continue,
            };
            if !id.is_empty() && !ids.contains(&id) {
                ids.push(id);
            }
        }
        if ids.len() >= 2 {
            out.push(ids);
        }
    }
    out
}

/// 记忆时效衰减：距最近更新越久权重越低。半衰期 90 天；下限 0.2，旧而重要的记忆不会彻底消失。
pub fn memory_decay(age_days: f32) -> f32 {
    0.5_f32.powf(age_days.max(0.0) / 90.0).max(0.2)
}

/// 记忆有效分 = 重要度 × 置信度 × 时效衰减；注入排序与归档判断共用这一个分数。
pub fn effective_memory_score(m: &Memory, now: i64) -> f32 {
    let age_days = (now - m.updated_at).max(0) as f32 / DAY_SECS;
    m.importance * m.confidence * memory_decay(age_days)
}

/// 找出 `id` 落在第几组判定分组里。同一个编号被模型放进多组时取第一组
/// （不做「合并这些组」的推断——那等于替模型加判断）。
fn judged_group_index(groups: &[Vec<String>], id: &str) -> Option<usize> {
    groups.iter().position(|g| g.iter().any(|x| x == id))
}

/// 整理一批记忆：
/// 1) 同一归属（角色/群）内合并重复——**逐字近似**由本地的 `CONSOLIDATE_SIMILARITY`
///    判定，**换句话说的同一件事**只能靠外部传进来的 `merge_groups`
///    （`MERGE_JUDGE_PROMPT` 的输出，命令层负责调模型；传 `&[]` 就只做逐字合并）；
/// 2) 超过 30 天未更新且有效分过低的记忆归档（不删除，可在面板恢复）。
///
/// 保持纯函数：模型调用留在命令层，这里只应用判定结果，便于测试。
/// 对判定结果**严进**：
/// - 跨归属的编号永不合并（模型分错组也吃不掉别人的记忆），
/// - 已归档的原样保留、不参与合并，
/// - 不存在的编号自然落空（不报错、不影响其他组）。
///
/// 合并动作两条路径一致：保留有效分最高的一条，吸收较高的重要度/置信度、最早的创建
/// 时间与最近的更新时间。被吸收那条的**内容会消失**——所以判定宁严勿松，且写盘走
/// `save_memories` 的原子写入，`memories.backup.json` 留着上一版可回退。
pub fn consolidate_with_merge_groups(
    mut list: Vec<Memory>,
    now: i64,
    merge_groups: &[Vec<String>],
) -> (Vec<Memory>, ConsolidationReport) {
    list.sort_by(|a, b| {
        effective_memory_score(b, now)
            .partial_cmp(&effective_memory_score(a, now))
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    let mut kept: Vec<Memory> = Vec::with_capacity(list.len());
    let mut merged = 0usize;
    for m in list {
        if m.archived {
            kept.push(m);
            continue;
        }
        let normalized = normalize(&m.content);
        let judged = judged_group_index(merge_groups, &m.id);
        if let Some(target) = kept.iter_mut().find(|t| {
            !t.archived
                && t.character_id == m.character_id
                && t.group_id == m.group_id
                && (similarity(&normalize(&t.content), &normalized) > CONSOLIDATE_SIMILARITY
                    || (judged.is_some() && judged_group_index(merge_groups, &t.id) == judged))
        }) {
            target.importance = target.importance.max(m.importance);
            target.confidence = target.confidence.max(m.confidence);
            target.created_at = target.created_at.min(m.created_at);
            target.updated_at = target.updated_at.max(m.updated_at);
            merged += 1;
        } else {
            kept.push(m);
        }
    }
    let mut archived = 0usize;
    for m in kept.iter_mut() {
        if m.archived {
            continue;
        }
        let age_days = (now - m.updated_at).max(0) as f32 / DAY_SECS;
        if age_days > ARCHIVE_MIN_AGE_DAYS
            && effective_memory_score(m, now) < ARCHIVE_SCORE_THRESHOLD
        {
            m.archived = true;
            archived += 1;
        }
    }
    let active = kept.iter().filter(|m| !m.archived).count();
    (
        kept,
        ConsolidationReport {
            merged,
            archived,
            kept: active,
            // 纯函数不知道 merge_groups 是「模型判过、判出 0 组」还是「压根没判」，
            // 一律填 false；命令层判定成功后才改 true。
            judged: false,
        },
    )
}

fn normalize(text: &str) -> String {
    text.to_lowercase()
        .chars()
        .filter(|c| !c.is_whitespace() && !"，。！？,.!?;；：:".contains(*c))
        .collect()
}
fn grams(text: &str) -> HashSet<String> {
    let chars: Vec<char> = text.chars().collect();
    if chars.len() < 2 {
        return [text.to_string()].into_iter().collect();
    }
    chars.windows(2).map(|w| w.iter().collect()).collect()
}
fn similarity(a: &str, b: &str) -> f32 {
    if a == b {
        return 1.0;
    }
    let ga = grams(a);
    let gb = grams(b);
    let intersection = ga.intersection(&gb).count();
    let union = ga.union(&gb).count();
    if union == 0 {
        0.0
    } else {
        intersection as f32 / union as f32
    }
}

/// 防复读护栏的门槛。**和 `CONSOLIDATE_SIMILARITY` 用的是同一个 `similarity`，但这里
/// 它是对的判据**——记忆去重问的是「说的是不是同一件事」（字面重合答不了），这里问的
/// 是「这句话是不是又发了一遍」，那正好就是字面重合本身。别因为那边的结论把这边也「修」了。
///
/// 2026-08-21 用群聊口气的短句量了 23 对（`repetition_guard_threshold_has_a_real_gap`
/// 打印全表，`cargo test repetition_guard -- --nocapture`）：
///
/// - 逐字/近逐字复读（必须拦）**0.600–1.000**：最低的一对是给自己那句续个笑声，
///   「笑死我了」⇄「笑死我了哈哈」0.600。
/// - 换句话说的复读（想拦但拦不到）0.154–0.500。
/// - **对抗组**（同一角色、字面很近、内容不同，绝不能拦）0.333–**0.500**：
///   「笑死我了」⇄「气死我了」0.500、「那你去问问乔」⇄「那你去问问布莱恩」0.500、
///   「我去拿瓶啤酒」⇄「我去拿瓶可乐」0.429。
/// - 正常的不同发言 **0.000**（中文短句之间几乎没有共享二元组）。
///
/// 所以这里**有**一条干净的缝：负例最高 0.500、正例最低 0.600。原先写在行内的 0.76
/// 落在缝的上方，漏掉「续个笑声再发一遍」这种最廉价的循环形态。取 **0.55**——缝的中点，
/// 两侧各留 10% 余量。往上调回 0.76 只是把这一类重新放行；往下调到 0.5 以内就会开始
/// 误拦对抗组，而误拦的后果是该角色本轮被**静默跳过**（用户看不到任何提示）。
/// 换句话说的复读拦不到是**已知取舍**：这条判据跑在群聊主路径上，不能发网络请求。
const SELF_REPEAT_SIMILARITY: f32 = 0.55;

/// 群聊防复读护栏 v2：只防「一个人多次发重复消息」。
/// 跟别人复读永远放行（复读机式玩梗不设限、也不假设有多少成员参与）；
/// 只在发言者与**自己**的近期发言雷同时拦截——失控循环在有限成员下
/// 必然出现某个人重复自己，而正常玩梗每人只需跟一次。
/// 传入的 own_recent 必须只含该发言者本人的最近若干条消息。
pub fn is_self_repetition(candidate: &str, own_recent: &[String]) -> bool {
    let c = normalize(candidate);
    own_recent
        .iter()
        .any(|r| similarity(&c, &normalize(r)) > SELF_REPEAT_SIMILARITY)
}

/// 把长文切成带重叠的滑动窗口。调用点只有一个：`lib.rs` 的 `import_knowledge_text`，
/// 参数一直是 `(800, 120)`。
///
/// **这个粒度 2026-08-22 量过，结论是不动它**（`app/scripts/measure-chunk-granularity.mjs`，
/// 真身 `BAAI/bge-m3`，本仓库三份中文文档 74 800 字，12 个有答案的查询各带一段 ≤40 字
/// 原文锚点定位「答案在哪一块」）：
///
/// ```text
///   粒度        块数   recall@1  @3    @5    @8    命中 5 块时注入字数
///   800/120      85      2/12   5/12  6/12  7/12       4000
///   600/100     116      4/12   7/12  7/12  8/12       3000
///   400/80      181      2/12   6/12  8/12  8/12       2000
///   300/60      241      5/12   6/12  7/12  8/12       1500
///   200/40      361      2/12   5/12  6/12  6/12       1000
/// ```
///
/// 400/80 在 @5 上确实最好，而且注入字数只有一半。没跟着改的三个理由，按分量排：
///
/// 1. **老资料改不了。** `KnowledgeDocument` 不存原文（只存块），`reindex_knowledge_vectors`
///    只能对现有块文本重新求向量，无法重新切块。改了参数只有新导入的资料是新粒度。
/// 2. **混粒度会让门槛失去意义。** 同一个角色下 800 字的老块与 400 字的新块共用一个
///    `dense_min_for` 阈值，而实测表里两族分界随粒度移动（800/120 的缝 0.464–0.525、
///    400/80 是 0.503–0.535）。一份语料里同时存在两种粒度，任何单一阈值都是错的。
/// 3. **优势本身不够硬。** 8/12 对 6/12 是两条查询的差别，n=12；@3 的峰值又落在 600/100。
///    峰在 400–600 之间是可信的，「就该是 400/80」不是。
///
/// 想真正吃到这个收益，前置条件是先让 `KnowledgeDocument` 存下原文、使重建索引能连带
/// 重新切块（那样粒度才是可迁移的），并在切换后按新粒度重测一次门槛。在那之前动这个
/// 数属于净损失：新老资料检索质量不一致，且门槛对谁都不准。
///
/// 顺带一个已量到的备选：命中块 ±1 邻块回扩（small-to-big）在五个粒度下都能把答案原文
/// 完整保住（6/6、7/7、8/8、7/7、6/6），400/80 回扩后单条约 1040 字，仍不到 800/120
/// 直接注入的 4000 字。`KnowledgeChunk` 已有 `ordinal` 与 `document_id`，回扩不需要改
/// 数据结构——这条路比改粒度更值得先走。
pub fn chunk_text(text: &str, chunk_chars: usize, overlap: usize) -> Vec<String> {
    let chars: Vec<char> = text.chars().collect();
    if chars.is_empty() {
        return vec![];
    }
    let mut chunks = Vec::new();
    let mut start = 0;
    while start < chars.len() {
        let end = (start + chunk_chars).min(chars.len());
        let chunk: String = chars[start..end].iter().collect();
        if !chunk.trim().is_empty() {
            chunks.push(chunk.trim().to_string());
        }
        if end == chars.len() {
            break;
        }
        start = end.saturating_sub(overlap.min(chunk_chars / 2));
    }
    chunks
}

pub fn flatten_json(input: &str) -> Result<String, String> {
    fn walk(value: &serde_json::Value, prefix: &str, out: &mut Vec<String>) {
        match value {
            serde_json::Value::Object(map) => {
                for (k, v) in map {
                    walk(v, &format!("{}{k}.", prefix), out);
                }
            }
            serde_json::Value::Array(list) => {
                for (i, v) in list.iter().enumerate() {
                    walk(v, &format!("{}{i}.", prefix), out);
                }
            }
            serde_json::Value::Null => {}
            other => out.push(format!("{} {}", prefix.trim_end_matches('.'), other)),
        }
    }
    let value: serde_json::Value =
        serde_json::from_str(input).map_err(|e| format!("JSON 解析失败: {e}"))?;
    let mut out = Vec::new();
    walk(&value, "", &mut out);
    Ok(out.join("\n"))
}

pub fn embed(text: &str) -> HashMap<String, f32> {
    let mut v = HashMap::new();
    let lower = text.to_lowercase();
    let chars: Vec<char> = lower.chars().filter(|c| !c.is_whitespace()).collect();
    if chars.is_empty() {
        return v;
    }
    for w in chars.windows(2) {
        let g: String = w.iter().collect();
        *v.entry(g).or_insert(0.0) += 1.0;
    }
    for w in chars.windows(3) {
        let g: String = w.iter().collect();
        *v.entry(g).or_insert(0.0) += 0.5;
    }
    let norm = v.values().map(|x| x * x).sum::<f32>().sqrt();
    if norm > 0.0 {
        for x in v.values_mut() {
            *x /= norm;
        }
    }
    v
}

pub fn cosine(a: &HashMap<String, f32>, b: &HashMap<String, f32>) -> f32 {
    if a.len() < b.len() {
        a.iter().map(|(k, v)| v * b.get(k).unwrap_or(&0.0)).sum()
    } else {
        b.iter().map(|(k, v)| v * a.get(k).unwrap_or(&0.0)).sum()
    }
}

pub fn dense_cosine(a: &[f32], b: &[f32]) -> f32 {
    if a.is_empty() || a.len() != b.len() {
        return 0.0;
    }
    let dot: f32 = a.iter().zip(b).map(|(x, y)| x * y).sum();
    let na: f32 = a.iter().map(|x| x * x).sum::<f32>().sqrt();
    let nb: f32 = b.iter().map(|x| x * x).sum::<f32>().sqrt();
    if na == 0.0 || nb == 0.0 {
        0.0
    } else {
        dot / (na * nb)
    }
}

/// 稀疏（本地 n-gram）路径的命中门槛。2026-08-21 用 8 块分属 4 个话题的中文资料
/// × 7 个查询量过（`sparse_retrieval_threshold_blocks_offtopic_queries`）：
/// **资料里压根没有答案的查询，8 块一个都过不了线**（榜首 0.000）——这是这条门槛
/// 最重要的作用，它拦住的是「问了无关的事却往提示词里塞资料」。
/// 相关块最低 0.048、不相关块最高 0.058，**两者在边缘处是交叠的**，所以这个数
/// 往上调（比如 0.05）会先丢掉真正相关的块。0.03 留着不动。
const RETRIEVE_SPARSE_MIN: f32 = 0.03;

/// 稠密（外部 embedding）路径的**保守下限**，所有模型共用。留在 0.15 是量完之后的
/// 决定，不是没量：2026-08-22 用真身 `BAAI/bge-m3` 在本仓库三份中文文档（74 800 字）
/// 上跑了 `app/scripts/measure-chunk-granularity.mjs`，结论分两半。
///
/// 前一半证实了 3.4.0 的猜测：**这个数在 bge-m3 上从不生效**。五个分块粒度下全部
/// 块都过线（85/85、116/116、181/181、241/241、361/361），所以「资料里压根没有答案」
/// 的查询照样被注满 5 块——本地 n-gram 那条路一块都不注入（`RETRIEVE_SPARSE_MIN`
/// 那段已量），同一个功能在两种向量源下行为相反。
///
/// 后一半推翻了当时顺手写下的另一句「两族分数完整重叠，重标阈值也没用」。那句是
/// **语料造成的假象**（第一轮语料是同一段填充文本的滑动窗口，干扰块彼此高度自相似）。
/// 换真语料后，榜首分把两族分得很开（12 个有答案 / 7 个无关 / 3 个邻域无答案）：
///
/// ```text
///   粒度        有答案族      无关族        邻域无答案      缝
///   800/120     0.525–0.635  0.381–0.464  0.512–0.574   0.061
///   600/100     0.514–0.663  0.378–0.465  0.518–0.578   0.049
///   400/80      0.535–0.657  0.382–0.503  0.545–0.596   0.032
///   300/60      0.542–0.658  0.400–0.513  0.549–0.597   0.028
///   200/40      0.557–0.676  0.398–0.508  0.551–0.619   0.049
/// ```
///
/// 所以门槛是能修的，只是**修不到这个常量上**：0.15 → 0.50 这种全局改法会让所有
/// 余弦尺度更低的模型直接失去检索能力（OpenAI 的 text-embedding-3-* 无关对通常
/// 只有 0.0–0.15，相关也就 0.3–0.5，0.50 会把全部块滤掉，功能静默变空）。这与
/// `FLOW_SEMANTIC_FLOOR` 那段是同一个判断，仓库里已经settle过一次：低绝对下限
/// 留着给尺度更低的模型兜底，别因为「在 bge-m3 上用不上」就删掉或调高。
/// 量过的模型走 [`dense_min_for`] 里那张表，没量过的落回这个数。
const RETRIEVE_DENSE_MIN: f32 = 0.15;

/// bge-m3 实测出来的门槛。取值理由是上表的**缝**加上表 C 的直接测量，而不是推断：
///
/// ```text
///   800/120 门槛扫描「答案到位/12｜无关泄漏/7｜邻域泄漏/3」
///   0.15 → 6｜7｜3     0.47 → 6｜0｜3     0.52 → 4｜0｜3
///   0.45 → 6｜2｜3     0.50 → 6｜0｜3     0.55 → 3｜0｜3
/// ```
///
/// 0.50 是扫描里**代价为零的最大值**：答案到位数与 0.15 完全相同（6/12），而无关
/// 泄漏从 7/7 掉到 0/7。再往上到 0.52 就开始付账（6 → 4，有两块答案落在 0.50–0.52
/// 之间）。它同时落在 800/120 那道缝 (0.464, 0.525) 内部，两侧都有余量。
///
/// 诚实的上限写在这里：**邻域无答案那一族分不开**（0.512–0.574，整段落在有答案族
/// 区间里）。问「这软件手机上能用吗」这类资料领域内、但资料里确实没写的问题，仍会
/// 注入 3/3。任何单一绝对阈值都做不到这件事，相对判据也不行——榜首减均值在五个
/// 粒度上全部重叠（重叠量 0.026/0.024/0.020/0.003/0.048），「有答案时会冒出一个
/// 尖峰」这个想法是被这张表否掉的，不是没试。
const DENSE_MIN_BGE_M3: f32 = 0.50;

/// 按 embedding 模型挑稠密门槛。`source` 是块上记的 `vector_source`（形如
/// `provider_id:model`），所以这里按模型名的词根匹配。
///
/// 这张表只有一行，而且刻意只有一行：**量过的模型才配一个数**，没量过的落回
/// [`RETRIEVE_DENSE_MIN`]。写死 0.50 给所有人用会让别的模型静默失去检索；反过来
/// 让 bge-m3 继续用 0.15 则等于放着已量到的泄漏不修。表随量表增长，不靠猜扩张。
fn dense_min_for(source: &str) -> f32 {
    // 只认 bge-m3 本身。`bge-large-zh`、`bge-small` 等是不同模型、不同尺度，
    // 不能共用这个数，所以匹配的是完整型号词根而不是 "bge"。
    if source.to_lowercase().contains("bge-m3") {
        DENSE_MIN_BGE_M3
    } else {
        RETRIEVE_DENSE_MIN
    }
}

/// 混合检索：块的稠密向量与当前 embedding 源一致时用稠密余弦（`RETRIEVE_DENSE_MIN`），
/// 否则回退本地 n-gram 稀疏余弦（`RETRIEVE_SPARSE_MIN`）。重建索引后同一角色的块全部同源，
/// 两种得分混排只出现在「刚切换接口还没重建」的过渡期。
pub fn retrieve_hybrid(
    query: &str,
    query_dense: Option<&[f32]>,
    source: &str,
    character_id: &str,
    chunks: &[KnowledgeChunk],
    docs: &[KnowledgeDocument],
    limit: usize,
) -> Vec<RetrievalHit> {
    let q = embed(query);
    let names: HashMap<_, _> = docs
        .iter()
        .map(|d| (d.id.clone(), d.name.clone()))
        .collect();
    let mut hits: Vec<_> = chunks
        .iter()
        .filter(|c| c.character_id == character_id)
        .filter_map(|c| {
            let (score, min) = match query_dense {
                Some(qd)
                    if !source.is_empty() && c.vector_source == source && !c.dense.is_empty() =>
                {
                    (dense_cosine(qd, &c.dense), dense_min_for(source))
                }
                _ => (cosine(&q, &c.vector), RETRIEVE_SPARSE_MIN),
            };
            if score > min {
                Some(RetrievalHit {
                    chunk_id: c.id.clone(),
                    document_id: c.document_id.clone(),
                    document_name: names.get(&c.document_id).cloned().unwrap_or_default(),
                    text: c.text.clone(),
                    score,
                })
            } else {
                None
            }
        })
        .collect();
    hits.sort_by(|a, b| {
        b.score
            .partial_cmp(&a.score)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    hits.truncate(limit);
    hits
}

/// Persona/knowledge layer weights, each 0.0–1.0. The memory layer is driven by
/// the character's existing `memory_strength`, so it lives outside this struct
/// to avoid two sources of truth. Falls back to sensible defaults so legacy
/// characters (weights == {} or missing) behave exactly as before.
#[derive(Debug, Clone, Copy)]
pub struct LayerWeights {
    pub persona: f32,
    pub knowledge: f32,
}
impl Default for LayerWeights {
    fn default() -> Self {
        LayerWeights {
            persona: 0.6,
            knowledge: 0.6,
        }
    }
}

/// Map a string tier ("high"/"medium"/"low"/"off") to a 0..1 weight.
/// Legacy seed data and some UIs express weights as tiers instead of numbers;
/// returns None for anything unrecognized so the caller can fall back.
fn tier_to_weight(s: &str) -> Option<f32> {
    match s.trim().to_lowercase().as_str() {
        "off" | "none" => Some(0.0),
        "low" => Some(0.3),
        "medium" | "mid" => Some(0.6),
        "high" => Some(0.9),
        "max" | "full" => Some(1.0),
        _ => None,
    }
}

/// Parse a character's `weights` JSON into typed, clamped layer weights.
/// Accepts either numeric values (0..1) or string tiers, and treats the
/// legacy `rag` key as an alias for `knowledge`. Unknown / missing keys keep
/// the default so nothing regresses for old data.
pub fn layer_weights(weights: &serde_json::Value) -> LayerWeights {
    let d = LayerWeights::default();
    let get = |keys: &[&str], fb: f32| {
        for k in keys {
            match weights.get(*k) {
                Some(v) if v.as_f64().is_some() => {
                    return (v.as_f64().unwrap() as f32).clamp(0.0, 1.0)
                }
                Some(v) if v.as_str().is_some() => {
                    if let Some(w) = tier_to_weight(v.as_str().unwrap()) {
                        return w;
                    }
                }
                _ => {}
            }
        }
        fb
    };
    LayerWeights {
        persona: get(&["persona"], d.persona),
        knowledge: get(&["knowledge", "rag"], d.knowledge),
    }
}

/// How many RAG chunks to retrieve given the knowledge-layer weight.
/// 0 disables retrieval; higher weights pull in more supporting material.
pub fn rag_limit_for_weight(knowledge: f32) -> usize {
    if knowledge <= 0.0 {
        0
    } else {
        (1.0 + knowledge * 5.0).round() as usize
    } // 1..=6
}

/// Optional one-line persona-emphasis appended to the system prompt.
/// Empty for mid/low weights so we don't nag; only strong personas get a nudge.
pub fn persona_emphasis(persona: f32) -> &'static str {
    if persona >= 0.8 {
        "\n\n【人设优先】严格保持上面的人设、语气和口头禅，即使资料或记忆与人设冲突，也优先照人设的方式表达。"
    } else {
        ""
    }
}

/// Conversation-language directive appended to the system prompt (v1.5).
/// Characters follow the language chosen in the settings so the chat is no
/// longer mixed Chinese-UI / English-characters. Unknown values default to zh.
pub fn language_directive(lang: &str) -> &'static str {
    match lang {
        "en" => "\n\n【Important】You MUST always reply in English, regardless of any other language in your persona or prompts. This is a hard requirement; never reply in Chinese unless the user asks. Keep your character intact.",
        "follow" => "\n\n【重要】你必须用与用户最近一条消息相同的语言回复；若用户未指定，请用简体中文。这是硬性要求，即使你的角色设定使用其他语言也必须遵守。保持角色人设不变。",
        _ => "\n\n【重要】你必须始终用简体中文回复用户，无论你的角色设定或人设使用什么语言。这是硬性要求，禁止用英文回复。保持角色人设、语气与风格不变。",
    }
}

/// Trailing language reminder pinned to the very end of the system prompt (3.3.1).
/// 开头那条 `language_directive` 会被后面大段英文人设、群聊转录与「最近回复」冲淡：
/// 英文人设角色（如 Peter）在中文群里整段用英文回答就是这么来的。末尾按近因再钉一次。
pub fn language_tail(lang: &str) -> &'static str {
    match lang {
        "en" => "\n\n【Language · final rule】Your entire reply MUST be written in English. This overrides your persona's language and everything above.",
        "follow" => "\n\n【语言 · 最终规则】这次回复要用与用户最近一条消息相同的语言；判断不了就用简体中文。此规则优先于你的人设语言与以上全部内容。",
        _ => "\n\n【语言 · 最终规则】这次回复必须整段使用简体中文，人名与专有名词可保留原文，但不得整句说英文。此规则优先于你的人设语言与以上全部内容。",
    }
}

const DIRECT_NO_VISION_HINT: &str = "\n\n【图片说明】若消息中出现“当前模型没有视觉能力”的提示，表示用户发了图片但你看不到图，请勿编造图片内容。";
const GROUP_NO_VISION_HINT: &str = "\n\n【图片说明】群聊中若出现图片文件名或“没有视觉能力”提示，表示你看不到图，请勿编造图片内容。";

/// 单聊/群聊共用的收尾两步：无视觉兜底 → 语言规则钉尾。
/// 写在一处是因为两条路径过去各写一遍，改一边忘一边就会静默分叉。
fn finish_system_prompt(
    system: &str,
    lang: &str,
    needs_vision_hint: bool,
    vision_hint: &str,
) -> String {
    let mut system = system.to_string();
    if needs_vision_hint && !system.contains("【图片说明】") {
        system.push_str(vision_hint);
    }
    // 语言规则钉在系统提示最末尾：开头那条会被英文人设与长上下文冲淡。
    // 群聊尤其需要——系统提示里塞了英文人设 + 群成员的「最近回复」，开头的语言指令离得太远。
    system.push_str(language_tail(lang));
    system
}

/// 装配单聊系统提示所需的、已经取好的数据。
pub struct DirectPromptParts<'a> {
    pub lang: &'a str,
    pub system_prompt: &'a str,
    pub persona: f32,
    pub mem_text: &'a str,
    pub rag_text: &'a str,
    pub summary: &'a str,
    pub model: &'a str,
    pub has_images: bool,
}

/// 单聊系统提示的装配顺序。
///
/// 抽成纯函数的理由：零件（`language_directive` / `persona_emphasis` /
/// `language_tail` …）各有单测，但**顺序**过去只活在 `send_message` 里，而装配结果
/// 只流向 `stream_completion`、从不返回，任何测试都无处下手。顺序上挂着两条回归过
/// 才写下来的不变量，现在由本模块测试守住：
/// - 人设与语言指令之间必须有空行，否则人设第一句会和语言指令挤在同一行；
/// - 语言规则必须钉在最末尾（见 `language_tail`）。
pub fn build_direct_system_prompt(p: &DirectPromptParts) -> String {
    let mut system = String::from(language_directive(p.lang));
    // 分隔符不能省：少了它人设的第一句会和语言指令挤在同一行，模型更容易把整段当人设读过去。
    system.push_str("\n\n");
    system.push_str(p.system_prompt);
    system.push_str(persona_emphasis(p.persona));
    system.push_str(p.mem_text);
    system.push_str(p.rag_text);
    if !p.summary.is_empty() {
        system.push_str(&format!("\n\n【较早对话摘要】\n{}", p.summary));
    }
    finish_system_prompt(
        &system,
        p.lang,
        p.has_images && !supports_vision(p.model),
        DIRECT_NO_VISION_HINT,
    )
}

/// 装配群聊系统提示所需的、已经取好的数据。`recent` 是「最近回复」已拼好的多行文本。
pub struct GroupPromptParts<'a> {
    pub lang: &'a str,
    pub system_prompt: &'a str,
    pub persona: f32,
    pub group_name: &'a str,
    pub speaker_name: &'a str,
    pub members: &'a str,
    pub natural_flow: bool,
    pub mem_text: &'a str,
    pub rag_text: &'a str,
    pub summary: &'a str,
    pub recent: &'a str,
    pub model: &'a str,
    pub has_images: bool,
}

/// 群聊系统提示的装配顺序。与单聊同理，另加群聊专有的身份/成员/最近回复段。
pub fn build_group_system_prompt(p: &GroupPromptParts) -> String {
    let system = format!(
        "{}\n\n{}{}\n\n你正在群聊「{}」中扮演 {}。群成员：{}。只以自己的身份自然聊天，像群里的真人：被 @ 时优先认真回应；没被 @ 也可以简短插话、附和或吐槽，但不要抢戏、不要替别人说话。若无需回应，可以简短说‘（保持沉默）’。避免复述最近发言，不要连续使用相同句式。{}{}{}{}\n\n最近回复（严禁照抄）：\n{}",
        language_directive(p.lang),
        p.system_prompt,
        persona_emphasis(p.persona),
        p.group_name,
        p.speaker_name,
        p.members,
        natural_flow_hint(p.natural_flow),
        p.mem_text,
        p.rag_text,
        if p.summary.is_empty() {
            String::new()
        } else {
            format!("\n\n【较早群聊摘要】\n{}", p.summary)
        },
        p.recent
    );
    finish_system_prompt(
        &system,
        p.lang,
        p.has_images && !supports_vision(p.model),
        GROUP_NO_VISION_HINT,
    )
}

#[allow(dead_code)]
pub fn mentioned_member(text: &str, members: &[(String, String)]) -> Option<String> {
    mentioned_members(text, members).into_iter().next()
}

/// All @mentioned member ids in order of appearance (deduped).
pub fn mentioned_members(text: &str, members: &[(String, String)]) -> Vec<String> {
    let mut ranked = members.to_vec();
    ranked.sort_by_key(|item| std::cmp::Reverse(item.1.chars().count()));
    let mut hits: Vec<(usize, String)> = Vec::new();
    for (id, name) in &ranked {
        for needle in [format!("@{name}"), format!("＠{name}")] {
            if let Some(pos) = text.find(&needle) {
                if !hits.iter().any(|(_, x)| x == id) {
                    hits.push((pos, id.clone()));
                }
            }
        }
    }
    hits.sort_by_key(|(pos, _)| *pos);
    hits.into_iter().map(|(_, id)| id).collect()
}

/// 按发言模式拆出「优先发言者」（@ 点名、用户指定、主持人随机点将）与其余成员。
fn split_priority(
    member_ids: &[String],
    members: &[(String, String)],
    last_text: &str,
    mode: &str,
    next_speaker_id: Option<&str>,
    seed: usize,
) -> (Vec<String>, Vec<String>) {
    let mut priority: Vec<String> = mentioned_members(last_text, members);
    if mode == "user_selected" {
        if let Some(id) = next_speaker_id.filter(|id| member_ids.iter().any(|m| m == *id)) {
            priority.retain(|x| x != id);
            priority.insert(0, id.to_string());
        } else if priority.is_empty() {
            priority.push(member_ids[0].clone());
        }
    } else if mode == "moderator" && priority.is_empty() {
        let idx = seed % member_ids.len();
        priority.push(member_ids[idx].clone());
    }
    let rest: Vec<String> = member_ids
        .iter()
        .filter(|id| !priority.iter().any(|p| p == *id))
        .cloned()
        .collect();
    (priority, rest)
}

/// Natural group chat: @ targets first (emphasis), others may still interject. No exclusive mic.
#[allow(clippy::too_many_arguments)] // 保持编排信号显式，便于纯函数测试每个维度。
pub fn plan_natural_speaker_ids(
    member_ids: &[String],
    members: &[(String, String)],
    last_text: &str,
    waves: usize,
    mode: &str,
    next_speaker_id: Option<&str>,
    seed: usize,
    quieter: bool,
) -> Vec<String> {
    let waves = waves.clamp(1, 3);
    if member_ids.is_empty() {
        return vec![];
    }
    let (priority, mut rest) =
        split_priority(member_ids, members, last_text, mode, next_speaker_id, seed);
    if mode == "random" && !rest.is_empty() {
        let n = rest.len();
        rest.rotate_left(seed % n);
    }
    let mut wave_order = priority;
    // Quieter mode: when someone was @mentioned/picked, only they reply — others don't interject.
    if !quieter || wave_order.is_empty() {
        wave_order.extend(rest);
    }
    if wave_order.is_empty() {
        return member_ids.to_vec();
    }
    let mut out = Vec::new();
    for _ in 0..waves {
        out.extend(wave_order.clone());
    }
    out
}

/// 智能编排用的成员信号，由调用方从群历史、记忆与（可选的）embedding 接口提取。
pub struct MemberSignal {
    pub id: String,
    /// 话题相关度 0..1：配置外部 embedding 时为语义余弦，否则为词面 n-gram（仅排序用）。
    pub topic_score: f32,
    /// 与上一位发言角色存在关系记忆（任一方的记忆里提到对方名字）。
    pub related_to_last: bool,
    /// 该成员近期是否发过言；没有发言历史的新成员不参与沉默裁剪，避免永久沉默。
    pub has_history: bool,
}

/// 2026-08-13 实测校准：真实闲聊语料上词面 n-gram 无区分度（同/跨话题中位相关度都是 0），
/// 因此沉默裁剪只在话题分来自语义 embedding 时启用；词面分只影响排序。
/// 2026-08-19 用真实 embedding（SiliconFlow `BAAI/bge-m3`，1024 维）复验，把当初拍的 0.6
/// 换成从真实分布推导的 0.725，量法与数据见 `scripts/verify-flow-semantics.mjs`：
/// 同话题余弦中位 0.615、跨话题 0.421，有区分度但两条带子重叠——相对榜首看，同话题最低
/// 0.832、跨话题最高 0.964，不存在零错误的阈值。误噤声（该说话的人被闭麦）比漏裁剪（跑题
/// 的人插句话，退化成没开这个功能）更伤，所以取 0.832 往下留 10% 余量。
/// `FLOW_SEMANTIC_FLOOR` 对 bge-m3 从不生效（该模型余弦下限约 0.28），保留它是给分数尺度
/// 更低的模型兜底，别因为「用不上」删掉。
const FLOW_SEMANTIC_FLOOR: f32 = 0.15;
const FLOW_RELATIVE_CUT: f32 = 0.725;
const FLOW_RELATION_BONUS: f32 = 0.15;

/// 词面话题相关度（回退排序用）：成员近期发言与当前话题的最大 n-gram 相似度。
pub fn topic_affinity(query: &str, texts: &[String]) -> f32 {
    let qn = normalize(query);
    if qn.is_empty() {
        return 0.0;
    }
    texts
        .iter()
        .map(|t| similarity(&normalize(t), &qn))
        .fold(0.0, f32::max)
}

/// 智能编排（群高级项，默认关）：点名/指定仍然最优先；其余成员按
/// 「话题相关度 + 关系加成」排序。`semantic` 为真（话题分来自 embedding）时，
/// 明显跟不上话题的成员本轮沉默——判据是分数低于榜首的 72.5% **或**低于绝对下限 0.15
/// （`cut` 取两者较大值，所以两个条件是「或」不是「且」）；有关系记忆或没有发言历史的
/// 成员豁免。非语义模式只排序、不裁剪。
#[allow(clippy::too_many_arguments)] // 高级编排在基础信号上再叠加语义评分，参数均为独立策略输入。
pub fn plan_natural_flow_ids(
    member_ids: &[String],
    members: &[(String, String)],
    last_text: &str,
    waves: usize,
    mode: &str,
    next_speaker_id: Option<&str>,
    seed: usize,
    quieter: bool,
    signals: &[MemberSignal],
    semantic: bool,
) -> Vec<String> {
    let waves = waves.clamp(1, 3);
    if member_ids.is_empty() {
        return vec![];
    }
    let (priority, rest) =
        split_priority(member_ids, members, last_text, mode, next_speaker_id, seed);
    let signal_of = |id: &String| signals.iter().find(|s| &s.id == id);
    let mut scored: Vec<(String, f32)> = rest
        .iter()
        .map(|id| {
            let s = signal_of(id);
            let score = s
                .map(|s| {
                    s.topic_score
                        + if s.related_to_last {
                            FLOW_RELATION_BONUS
                        } else {
                            0.0
                        }
                })
                .unwrap_or(0.0);
            (id.clone(), score)
        })
        .collect();
    scored.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
    let top = scored.first().map(|(_, s)| *s).unwrap_or(0.0);
    let cut = (top * FLOW_RELATIVE_CUT).max(FLOW_SEMANTIC_FLOOR);
    let mut rest_ids: Vec<String> = if semantic && top >= FLOW_SEMANTIC_FLOOR {
        scored
            .iter()
            .filter(|(id, score)| {
                let s = signal_of(id);
                let exempt = s
                    .map(|s| s.related_to_last || !s.has_history)
                    .unwrap_or(true);
                exempt || *score >= cut
            })
            .map(|(id, _)| id.clone())
            .collect()
    } else {
        scored.into_iter().map(|(id, _)| id).collect()
    };
    if quieter && !priority.is_empty() {
        rest_ids.clear();
    }
    let mut wave_order = priority;
    wave_order.extend(rest_ids);
    if wave_order.is_empty() {
        return member_ids.to_vec();
    }
    let mut out = Vec::new();
    for _ in 0..waves {
        out.extend(wave_order.clone());
    }
    out
}

/// 智能编排开启时附加到群 system prompt 的话题延续提示。
pub fn natural_flow_hint(enabled: bool) -> &'static str {
    if enabled {
        "\n\n【话题】顺着当前话题接话，不要突然另起新话题；和你有交情的成员发言时可以自然呼应对方。"
    } else {
        ""
    }
}

/// 角色默认直接接话。点名仍可用于真正需要指定对象的内容，但不承担轮次交接。
pub fn group_turn_prompt(transcript: &str) -> String {
    format!("群聊记录：\n{transcript}\n\n现在轮到你发言。像真实群聊一样直接接话。绝大多数回复不要点名别人；只有内容明确需要某位成员回答或提醒对方时，才偶尔使用 @角色名。后续发言由系统自动安排，无需交接。")
}

/// 旧版本把消息时间戳存成毫秒；统一归一化成秒。
pub fn normalize_ts(ts: Option<i64>) -> Option<i64> {
    ts.map(|t| if t > 1_000_000_000_000 { t / 1000 } else { t })
}

/// 单聊侧栏预览（不把全文运给前端）：只有开场白、没有用户发言的会话视为空；
/// 取最后一条有内容或带附件的消息。返回 (sender_type, text, ts)。
pub fn direct_preview(history: &[ChatMessage]) -> Option<(String, String, Option<i64>)> {
    if !history.iter().any(|m| m.role == "user") {
        return None;
    }
    let last = history
        .iter()
        .rev()
        .find(|m| !m.content.trim().is_empty() || !m.attachments.is_empty())?;
    let text = if last.content.trim().is_empty() {
        "【图片】".to_string()
    } else {
        last.content.clone()
    };
    let sender = if last.role == "user" {
        "user"
    } else {
        "character"
    };
    Some((sender.into(), text, normalize_ts(last.ts)))
}

/// 群聊侧栏预览：跳过空消息与「（保持沉默）/（未发言）」占位。
/// 返回 (sender_type, sender_name, text, ts)。
pub fn group_preview(history: &[GroupMessage]) -> Option<(String, String, String, Option<i64>)> {
    let last = history.iter().rev().find(|m| {
        let c = m.content.trim();
        !c.is_empty() && c != "（保持沉默）" && c != "（未发言）"
    })?;
    Some((
        last.sender_type.clone(),
        last.sender_name.clone(),
        last.content.clone(),
        normalize_ts(last.ts),
    ))
}

/// 跨会话搜索：大小写不敏感的包含匹配。命中时返回
/// 命中处前后各 `window` 个字符的片段（裁剪处加省略号）与非重叠命中次数。
pub fn search_snippet(full_text: &str, query: &str, window: usize) -> Option<(String, usize)> {
    let q = query.trim().to_lowercase();
    if q.is_empty() {
        return None;
    }
    let body: String = full_text.split_whitespace().collect::<Vec<_>>().join(" ");
    let lower = body.to_lowercase();
    let at = lower.find(&q)?;
    let mut count = 0usize;
    let mut i = 0usize;
    while let Some(p) = lower[i..].find(&q) {
        count += 1;
        i += p + q.len();
    }
    let chars: Vec<char> = body.chars().collect();
    // to_lowercase 对个别字符（如 İ）会扩展字符数，lower 里的字符下标可能超过原文；
    // 夹紧到原文长度，宁可窗口偏移也不能切片越界。
    let char_at = lower[..at].chars().count().min(chars.len());
    let q_chars = q.chars().count();
    let start = char_at.saturating_sub(window);
    let end = (char_at + q_chars + window).min(chars.len());
    let mut snippet: String = chars[start..end].iter().collect();
    if start > 0 {
        snippet = format!("…{snippet}");
    }
    if end < chars.len() {
        snippet.push('…');
    }
    Some((snippet, count))
}

pub fn summarize_group(messages: &[GroupMessage], max_chars: usize) -> String {
    let joined = messages
        .iter()
        .map(|m| {
            let body = merge_attachment_summary(&m.content, &m.attachments, " ");
            format!(
                "{}: {}",
                m.sender_name,
                body.split_whitespace().collect::<Vec<_>>().join(" ")
            )
        })
        .collect::<Vec<_>>()
        .join("；");
    if joined.chars().count() <= max_chars {
        joined
    } else {
        joined.chars().take(max_chars).collect::<String>() + "…"
    }
}

pub fn budget_group(
    history: &[GroupMessage],
    budget: usize,
    prior_summary: &str,
) -> (Vec<GroupMessage>, String, usize) {
    let target = budget.saturating_sub(budget.min(1200)).max(300);
    let mut used = estimate_tokens(prior_summary);
    let mut kept = Vec::new();
    for message in history.iter().rev() {
        let cost = estimate_tokens(&message.content) + estimate_tokens(&message.sender_name) + 6;
        if used + cost > target && !kept.is_empty() {
            break;
        }
        used += cost;
        kept.push(message.clone());
    }
    kept.reverse();
    let dropped = history.len().saturating_sub(kept.len());
    let summary = if dropped > 0 {
        let fresh = summarize_group(&history[..dropped], 1800);
        if prior_summary.is_empty() {
            fresh
        } else {
            format!("{prior_summary}；{fresh}")
        }
    } else {
        prior_summary.to_string()
    };
    (kept, summary, dropped)
}

/// Conservative vision whitelist. Default is no vision (DeepSeek etc.).
pub fn supports_vision(model: &str) -> bool {
    let m = model.to_lowercase();
    if m.is_empty() {
        return false;
    }
    // Explicit non-vision families first
    // DeepSeek 整族默认无视觉，唯一例外是官方明确标了 vision 的型号（2026-08 起的
    // deepseek-v4-flash-vision-exp）。其余型号送图，厂商会返回 400「This model does not
    // support image」——2026-08-22 真机实测过（`deepseek-v4-flash` + 同一张图，400），
    // 所以这个 early-return 必须留着，它挡得对而不是过度保守。不给那个视觉型号写专门的
    // 词根：让它落到下面通用的 "vision" 上——厂商以后出 -vision-preview / -vision-pro
    // 之类的小版本不必再回来改这里，与 gpt-5 / GLM-*V 用词根覆盖整族是同一个理由。
    //
    // 已知的一个漏判，尚未实测：`deepseek-ai/DeepSeek-OCR`（SiliconFlow 在架）按定义就吃
    // 图，但 id 里有 deepseek、没有 vision，会被这一行判成无视觉、图片静默换成文字说明。
    // 之所以先不补 "ocr" 词根：手上的 SiliconFlow Key 余额为 0（402），送图验不了，而
    // 「按名字猜它能看图」正是这份白名单一直在避免的那种依据。等有余额的账号再定。
    if m.contains("deepseek") && !m.contains("vision") {
        return false;
    }
    let needles = [
        "gpt-4o",
        "gpt-4.1",
        "gpt-4-turbo",
        "gpt-4-vision",
        // GPT-5 系（gpt-5 / gpt-5.4 / gpt-5.5 / gpt-5.6 / mini / nano）官方文档标的输入模态
        // 就是 text + image、支持特性含 image_input，但 id 里既无 "vision" 也无 "-vl"，
        // 与 GLM-*V 是同一类漏判。一个词根覆盖整族，出小版本不必再补。
        "gpt-5",
        "o1",
        "o3",
        "o4",
        "gemini",
        "claude-3",
        "claude-4",
        "claude-sonnet",
        "claude-opus",
        "claude-haiku",
        "qwen-vl",
        "qwen2-vl",
        "qwen2.5-vl",
        "qvq",
        "llava",
        // GLM 视觉版的命名是「glm-<版本>v」，末尾那个 v 是唯一标记（zai-org/GLM-4.5V），
        // 既不含 "vl" 也不含 "vision"，出新版本需要在这里补一行。
        "glm-4v",
        "glm-4.1v",
        "glm-4.5v",
        // Omni 系天生多模态（Qwen/Qwen3-Omni-30B-A3B-*），同样不含 "vl"。
        "-omni",
        "vision",
        "-vl-",
        "-vl",
        "vl-",
    ];
    needles.iter().any(|n| m.contains(n))
}

pub fn is_image_mime(mime: &str) -> bool {
    let m = mime.to_lowercase();
    matches!(
        m.as_str(),
        "image/jpeg" | "image/jpg" | "image/png" | "image/webp" | "image/gif"
    )
}

pub fn mime_from_name(name: &str) -> String {
    let lower = name.to_lowercase();
    if lower.ends_with(".png") {
        "image/png".into()
    } else if lower.ends_with(".webp") {
        "image/webp".into()
    } else if lower.ends_with(".gif") {
        "image/gif".into()
    } else if lower.ends_with(".jpg") || lower.ends_with(".jpeg") {
        "image/jpeg".into()
    } else {
        "application/octet-stream".into()
    }
}

pub fn extension_for_mime(mime: &str) -> &'static str {
    match mime.to_lowercase().as_str() {
        "image/png" => "png",
        "image/webp" => "webp",
        "image/gif" => "gif",
        "image/jpeg" | "image/jpg" => "jpg",
        _ => "bin",
    }
}

pub fn image_data_url(mime: &str, bytes: &[u8]) -> String {
    format!(
        "data:{mime};base64,{}",
        base64::engine::general_purpose::STANDARD.encode(bytes)
    )
}

/// Text-only description for non-vision models when the user attached images.
pub fn no_vision_image_hint(
    attachments: &[crate::models::MessageAttachment],
    has_text: bool,
) -> String {
    let images: Vec<&crate::models::MessageAttachment> = attachments
        .iter()
        .filter(|a| a.mime.to_lowercase().starts_with("image/"))
        .collect();
    if images.is_empty() {
        return String::new();
    }
    let names: Vec<&str> = images.iter().map(|a| a.name.as_str()).collect();
    let list = names.join("、");
    let n = images.len();
    if has_text {
        format!("（用户发送了 {n} 张图片：{list}；当前模型没有视觉能力，无法查看图片内容，请根据文字语境回应，不要假装已经看过图片。）")
    } else {
        format!("（用户发送了 {n} 张图片：{list}，但未附文字说明；当前模型没有视觉能力，无法查看图片。请礼貌说明看不了图，并请用户用文字描述。）")
    }
}

pub fn message_has_images(attachments: &[crate::models::MessageAttachment]) -> bool {
    attachments
        .iter()
        .any(|a| a.mime.to_lowercase().starts_with("image/"))
}

pub fn attachment_summary(attachments: &[crate::models::MessageAttachment]) -> String {
    let images: Vec<&str> = attachments
        .iter()
        .filter(|a| a.mime.to_lowercase().starts_with("image/"))
        .map(|a| a.name.as_str())
        .collect();
    if images.is_empty() {
        String::new()
    } else {
        format!("[图片:{}]", images.join("、"))
    }
}

/// 把附件摘要并进正文，全项目唯一一处。规则三条：没有图片附件时正文原样返回；
/// 正文只剩空白时整条换成摘要（不留一个孤零零的分隔符）；否则 `正文 + sep + 摘要`。
///
/// `sep` 是显式参数而不是写死的空格，因为两类调用点的约定本来就不同，而这个差别是
/// 有意的：进模型上下文的 6 处（两个摘要器、群聊转录、查询、群聊记忆抽取）用单空格，
/// 导出 Markdown 的 2 处用空行——导出的正文是给人读的段落，用空格会把摘要黏在句尾。
/// 让每个调用点自己说要哪一个，比默认单空格再让那两处去覆盖更难写错。
///
/// 收拢之前这三条判断在 8 个地方各手写一遍，而且一处都没有测试押着（改任意一处的
/// 连接符，129 个后端测试全绿）。等价性靠先落地的两条测试证：`intelligence.rs` 的
/// `attachment_merge_rule_pinned_in_summarizers_and_transcript` 与 `lib.rs` 的
/// `attachment_merge_rule_pinned_in_query_and_exports` 是上一个提交加的，本次收拢
/// 一个字都没动它们，仍全绿。
pub fn merge_attachment_summary(
    body: &str,
    attachments: &[crate::models::MessageAttachment],
    sep: &str,
) -> String {
    let att = attachment_summary(attachments);
    if att.is_empty() {
        body.to_string()
    } else if body.trim().is_empty() {
        att
    } else {
        format!("{body}{sep}{att}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn performance_messages(count: usize) -> Vec<ChatMessage> {
        (0..count)
            .map(|i| ChatMessage {
                role: if i + 1 == count {
                    "user".into()
                } else {
                    "assistant".into()
                },
                content: if i + 1 == count {
                    format!("第 {i} 条消息包含 PERF-NEEDLE")
                } else {
                    format!("第 {i} 条普通历史消息 {}", "内容".repeat(20))
                },
                id: Some(format!("message-{i}")),
                ts: Some(1_700_000_000 + i as i64),
                ..Default::default()
            })
            .collect()
    }

    fn median_duration(mut task: impl FnMut()) -> std::time::Duration {
        task();
        let mut samples = Vec::with_capacity(3);
        for _ in 0..3 {
            let started = std::time::Instant::now();
            task();
            samples.push(started.elapsed());
        }
        samples.sort_unstable();
        samples[1]
    }

    fn assert_performance_budget(
        operation: &str,
        count: usize,
        elapsed: std::time::Duration,
        budget_ms: u64,
    ) {
        assert!(
            elapsed <= std::time::Duration::from_millis(budget_ms),
            "{operation} at {count} items took {:.2}ms (budget {budget_ms}ms)",
            elapsed.as_secs_f64() * 1000.0
        );
    }

    #[test]
    fn budget_keeps_recent_and_summarizes_old() {
        let h = (0..20)
            .map(|i| ChatMessage {
                role: "user".into(),
                content: format!("message-{i} {}", "x".repeat(50)),
                attachments: vec![],
                ts: None,
                meta: None,
                ..Default::default()
            })
            .collect::<Vec<_>>();
        let (k, s, d) = budget_chat(&h, 120, "");
        assert!(d > 0);
        assert!(!s.is_empty());
        assert_eq!(k.last().unwrap().content, h.last().unwrap().content);
    }
    #[test]
    fn memory_extract_and_dedupe() {
        let c = extract_memory_candidates("我喜欢红茶");
        assert_eq!(c[0].0, "preference");
    }
    #[test]
    fn memory_rules_reject_question_substrings() {
        assert!(extract_memory_candidates("我是不是做错了？").is_empty());
        assert!(extract_memory_candidates("我们晚上吃什么？").is_empty());
    }
    #[test]
    fn memory_relationship_requires_explicit_relation() {
        assert!(extract_memory_candidates("我们晚上吃火锅").is_empty());
        assert_eq!(
            extract_memory_candidates("我们是大学同学")[0].0,
            "relationship"
        );
    }
    #[test]
    fn local_embedding_retrieves_relevant_chunk() {
        let docs = vec![KnowledgeDocument {
            id: "d".into(),
            character_id: "c".into(),
            name: "资料".into(),
            source_type: "txt".into(),
            created_at: 0,
            chunk_count: 1,
        }];
        let chunks = vec![KnowledgeChunk {
            id: "x".into(),
            document_id: "d".into(),
            character_id: "c".into(),
            ordinal: 0,
            text: "红茶产自茶叶".into(),
            vector: embed("红茶产自茶叶"),
            dense: vec![],
            vector_source: String::new(),
        }];
        assert_eq!(
            retrieve_hybrid("红茶", None, "", "c", &chunks, &docs, 3).len(),
            1
        );
    }
    /// 角色隔离此前只有 gate 里一句 grep 押着（`c.character_id == character_id`）。
    /// 实测：在那个条件上开一个 `|| character_id.is_empty()` 的口子——被 grep 的那句
    /// 字面量原样还在，gate 56 条全绿、136 个后端测试也全绿。所以这条押的是行为：
    /// 别人的块一条都不许出现；空 id 必须什么都不匹配，而不是匹配全部（空 id 会从
    /// 「群聊里成员解析失败」这类路径传下来，一旦当成通配就等于把别人的资料读出来）。
    #[test]
    fn retrieval_never_crosses_character_boundaries() {
        let doc = |id: &str, cid: &str| KnowledgeDocument {
            id: id.into(),
            character_id: cid.into(),
            name: format!("{cid} 的资料"),
            source_type: "txt".into(),
            created_at: 0,
            chunk_count: 1,
        };
        // 两个角色的块**内容完全一样**：这样分数一致，谁被返回就只取决于隔离条件。
        let chunk = |id: &str, cid: &str| KnowledgeChunk {
            id: id.into(),
            document_id: format!("d-{cid}"),
            character_id: cid.into(),
            ordinal: 0,
            text: "红茶产自茶叶".into(),
            vector: embed("红茶产自茶叶"),
            dense: vec![],
            vector_source: String::new(),
        };
        let docs = vec![doc("d-c1", "c1"), doc("d-c2", "c2")];
        let chunks = vec![chunk("x1", "c1"), chunk("x2", "c2")];

        let mine = retrieve_hybrid("红茶", None, "", "c1", &chunks, &docs, 10);
        assert_eq!(
            mine.iter().map(|h| h.chunk_id.as_str()).collect::<Vec<_>>(),
            ["x1"],
            "只许返回自己的块"
        );
        assert!(
            retrieve_hybrid("红茶", None, "", "c2", &chunks, &docs, 10)
                .iter()
                .all(|h| h.chunk_id == "x2"),
            "反过来也必须成立"
        );
        assert!(
            retrieve_hybrid("红茶", None, "", "", &chunks, &docs, 10).is_empty(),
            "空 character_id 必须什么都不匹配，不能当通配"
        );
        assert!(
            retrieve_hybrid("红茶", None, "", "不存在的角色", &chunks, &docs, 10).is_empty(),
            "陌生 id 同理"
        );
    }
    /// 防复读门槛的实测表。`cargo test repetition_guard -- --nocapture` 看全表。
    /// 判据不是「某个具体分数是多少」，而是**四组之间的相对关系**：真复读整组高于
    /// 门槛、字面近但内容不同的整组低于门槛，且两者之间留得下余量。
    #[test]
    fn repetition_guard_threshold_has_a_real_gap() {
        // 逐字/近逐字又发一遍——必须拦。最低那对是「给自己续个笑声」。
        let verbatim = [
            ("哈哈哈这也太离谱了", "哈哈哈这也太离谱了！"),
            ("那必须的啊兄弟", "那必须的啊，兄弟"),
            ("我也是这么想的", "我也是这么想的呀"),
            ("笑死我了", "笑死我了哈哈"),
        ];
        // 同一角色、字面很近、内容不同——绝不能拦（误拦=该角色本轮被静默跳过）。
        let adversarial = [
            ("我去拿瓶啤酒", "我去拿瓶可乐"),
            ("周三我有空", "周四我有空"),
            ("我觉得可以", "我觉得不行"),
            ("那你去问问乔", "那你去问问布莱恩"),
            ("我猜是三十块", "我猜是五十块"),
            ("笑死我了", "气死我了"),
            ("这个我同意", "这个我反对"),
            ("等我五分钟", "等我十分钟"),
        ];
        // 换句话说的复读：想拦但拦不到，已知取舍（主路径不发网络请求）。
        let paraphrase = [
            ("哈哈哈这也太离谱了", "哈哈哈这真是太离谱了"),
            ("我觉得这主意不错", "我感觉这主意挺好的"),
            ("那我先去拿瓶啤酒", "我去拿瓶啤酒先"),
            ("你说得对我完全同意", "你说的没错我完全赞同"),
            ("这事儿听着就不靠谱", "这事听起来一点都不靠谱"),
            ("我早就跟你说过了吧", "我不是早就跟你说过了嘛"),
        ];
        // 正常的不同发言：中文短句之间几乎没有共享二元组，实测全 0。
        let normal = [
            ("那我先去拿瓶啤酒", "我去看会儿电视"),
            ("笑死我了", "别闹了正经点"),
            ("我觉得这主意不错", "这事儿听着就不靠谱"),
            ("哈哈哈这也太离谱了", "所以你到底打算怎么办"),
            ("我也是这么想的", "我完全不同意你"),
        ];
        let measure = |pairs: &[(&str, &str)]| -> Vec<f32> {
            pairs
                .iter()
                .map(|(a, b)| similarity(&normalize(a), &normalize(b)))
                .collect()
        };
        let report = |label: &str, pairs: &[(&str, &str)], scores: &[f32]| {
            for ((a, b), s) in pairs.iter().zip(scores) {
                println!("REPEAT_GUARD {label} {s:.3} {a} | {b}");
            }
        };
        let (v, adv, para, norm) = (
            measure(&verbatim),
            measure(&adversarial),
            measure(&paraphrase),
            measure(&normal),
        );
        report("verbatim", &verbatim, &v);
        report("adversarial", &adversarial, &adv);
        report("paraphrase", &paraphrase, &para);
        report("normal", &normal, &norm);
        let lo = |s: &[f32]| s.iter().copied().fold(f32::INFINITY, f32::min);
        let hi = |s: &[f32]| s.iter().copied().fold(0.0f32, f32::max);
        println!(
            "REPEAT_GUARD ranges verbatim {:.3}-{:.3} adversarial {:.3}-{:.3} paraphrase {:.3}-{:.3} normal {:.3}-{:.3} threshold {SELF_REPEAT_SIMILARITY}",
            lo(&v),
            hi(&v),
            lo(&adv),
            hi(&adv),
            lo(&para),
            hi(&para),
            lo(&norm),
            hi(&norm)
        );

        // 真复读整组必须过线——包括最低的那对（0.600），这正是原来的 0.76 漏掉的一类。
        for ((a, b), s) in verbatim.iter().zip(&v) {
            assert!(
                *s > SELF_REPEAT_SIMILARITY,
                "逐字复读没被拦：{a} ⇄ {b} = {s}"
            );
        }
        // 字面近但内容不同的整组必须不过线；这一组比上一组更重要（误拦是静默的）。
        for ((a, b), s) in adversarial
            .iter()
            .chain(normal.iter())
            .zip(adv.iter().chain(&norm))
        {
            assert!(
                *s <= SELF_REPEAT_SIMILARITY,
                "内容不同的一对被误判成复读：{a} ⇄ {b} = {s}"
            );
        }
        // 缝真的存在，且门槛落在缝里而不是缝的某一边。
        let (neg_max, pos_min) = (hi(&adv).max(hi(&norm)), lo(&v));
        assert!(
            neg_max < pos_min,
            "两组已经交叠（负例最高 {neg_max} ≥ 正例最低 {pos_min}），这条判据不再可用，别调数——改判据"
        );
        assert!(
            neg_max < SELF_REPEAT_SIMILARITY && SELF_REPEAT_SIMILARITY < pos_min,
            "门槛 {SELF_REPEAT_SIMILARITY} 掉出缝外（缝是 {neg_max}–{pos_min}）"
        );
        // 释义级复读拦不到：写成断言而不是注释，免得哪天默默变了没人知道。
        assert!(
            hi(&para) <= SELF_REPEAT_SIMILARITY,
            "释义级复读现在能拦住了（最高 {}）——如果是有意改的，请更新上方文档",
            hi(&para)
        );
    }
    /// 稀疏检索门槛的实测：**资料里没有答案的查询，一块都不该过线**。
    /// `cargo test sparse_retrieval -- --nocapture` 看每个查询的过线数与榜首分。
    #[test]
    fn sparse_retrieval_threshold_blocks_offtopic_queries() {
        let texts = [
            "咖啡豆的烘焙程度分为浅烘、中烘和深烘，浅烘保留更多果酸，深烘则带出焦糖与巧克力的风味。",
            "手冲咖啡的水温一般控制在九十二到九十六摄氏度之间，粉水比常用一比十五。",
            "报销流程：员工在系统提交发票后，由直属主管在三个工作日内审批，财务次月十号统一打款。",
            "年假规定：入职满一年可享五天带薪年假，满三年起每年增加一天，上限十五天。",
            "服务器部署在华东二区，数据库每天凌晨三点做一次全量备份，保留三十天。",
            "接口限流策略为每个令牌每分钟六十次请求，超出后返回四百二十九状态码。",
            "猫需要定期驱虫，室内猫每三个月一次体内驱虫，疫苗第一年打三针之后每年一针。",
            "换毛季每天梳毛可以显著减少猫的毛球呕吐，长毛猫建议用针梳配合排梳。",
        ];
        let docs = vec![KnowledgeDocument {
            id: "d".into(),
            character_id: "c".into(),
            name: "资料".into(),
            source_type: "txt".into(),
            created_at: 0,
            chunk_count: texts.len(),
        }];
        let chunks: Vec<KnowledgeChunk> = texts
            .iter()
            .enumerate()
            .map(|(i, t)| KnowledgeChunk {
                id: format!("x{i}"),
                document_id: "d".into(),
                character_id: "c".into(),
                ordinal: i,
                text: (*t).to_string(),
                vector: embed(t),
                dense: vec![],
                vector_source: String::new(),
            })
            .collect();
        // (查询, 正确答案所在块；None 表示资料里压根没有答案)
        let cases = [
            ("手冲咖啡水温多少度合适", Some(1usize)),
            ("报销要多久能到账", Some(2)),
            ("年假有几天", Some(3)),
            ("数据库多久备份一次", Some(4)),
            ("猫多久驱虫一次", Some(6)),
            ("公司周末加班怎么算钱", None),
            ("火星上有生命吗", None),
        ];
        for (query, want) in cases {
            // limit 给足，量的是「有多少块过得了线」而不是「取前几条」。
            let hits = retrieve_hybrid(query, None, "", "c", &chunks, &docs, texts.len());
            println!(
                "SPARSE_RETRIEVAL {query} passed {}/{} top {:.3}",
                hits.len(),
                texts.len(),
                hits.first().map(|h| h.score).unwrap_or(0.0)
            );
            match want {
                Some(idx) => {
                    assert_eq!(
                        hits.first().map(|h| h.chunk_id.as_str()),
                        Some(format!("x{idx}").as_str()),
                        "「{query}」的榜首不是那块真正回答它的资料"
                    );
                    assert!(
                        hits.len() < texts.len(),
                        "「{query}」把全部 {} 块都放过线了，门槛等于没设",
                        texts.len()
                    );
                }
                None => assert!(
                    hits.is_empty(),
                    "「{query}」在资料里没有答案，却仍注入了 {} 块：{:?}",
                    hits.len(),
                    hits.iter().map(|h| h.score).collect::<Vec<_>>()
                ),
            }
        }
    }
    #[test]
    fn dense_cosine_basics() {
        assert!((dense_cosine(&[1.0, 0.0], &[2.0, 0.0]) - 1.0).abs() < 1e-6);
        assert_eq!(dense_cosine(&[1.0, 0.0], &[0.0, 1.0]), 0.0);
        assert_eq!(dense_cosine(&[], &[1.0]), 0.0);
        assert_eq!(dense_cosine(&[1.0], &[1.0, 0.0]), 0.0);
    }
    #[test]
    fn hybrid_prefers_matching_dense_and_falls_back_local() {
        let docs = vec![KnowledgeDocument {
            id: "d".into(),
            character_id: "c".into(),
            name: "资料".into(),
            source_type: "txt".into(),
            created_at: 0,
            chunk_count: 2,
        }];
        let chunks = vec![
            KnowledgeChunk {
                id: "x1".into(),
                document_id: "d".into(),
                character_id: "c".into(),
                ordinal: 0,
                text: "红茶产自茶叶".into(),
                vector: embed("红茶产自茶叶"),
                dense: vec![1.0, 0.0],
                vector_source: "openai:embed-m".into(),
            },
            KnowledgeChunk {
                id: "x2".into(),
                document_id: "d".into(),
                character_id: "c".into(),
                ordinal: 1,
                text: "数据库索引原理".into(),
                vector: embed("数据库索引原理"),
                dense: vec![0.0, 1.0],
                vector_source: "openai:embed-m".into(),
            },
        ];
        // 源一致：走稠密向量，与查询向量同向的 x1 命中且得分高，正交的 x2 被阈值挡掉。
        let hits = retrieve_hybrid(
            "任意查询",
            Some(&[1.0, 0.0]),
            "openai:embed-m",
            "c",
            &chunks,
            &docs,
            3,
        );
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].chunk_id, "x1");
        assert!(hits[0].score > 0.99);
        // 源不一致（刚切换接口还没重建）：回退本地 n-gram，仍能按文本找到红茶块。
        let fallback = retrieve_hybrid(
            "红茶",
            Some(&[1.0, 0.0]),
            "qwen:other-m",
            "c",
            &chunks,
            &docs,
            3,
        );
        assert_eq!(fallback[0].chunk_id, "x1");
    }
    /// 2026-08-22 实测表（`app/scripts/measure-chunk-granularity.mjs`，真身 `BAAI/bge-m3`，
    /// 本仓库三份中文文档 74 800 字，800/120 粒度，12 有答案 / 7 无关 / 3 邻域无答案）里
    /// 与门槛取值直接相关的四个数。押住它们是为了让「以后想动这个门槛」的人必须先面对
    /// 这张表：0.50 不是拍的，它卡在无关族天花板与有答案族地板之间。
    const M_OFFTOPIC_CEILING: f32 = 0.464; // 无关族榜首分最高
    const M_ANSWER_FLOOR: f32 = 0.525; // 有答案族榜首分最低
    const M_NEAR_DOMAIN_LOW: f32 = 0.512; // 邻域无答案族榜首分最低——落在有答案族区间内
    const M_ANSWER_KEPT_AT_050: usize = 6; // 门槛 0.50 时答案到位数，与 0.15 时相同
    const M_ANSWER_KEPT_AT_052: usize = 4; // 0.52 就开始付账，所以 0.50 是代价为零的最大值

    #[test]
    fn dense_min_table_only_covers_measured_models() {
        // 量过的模型：拿实测值。词根匹配，前缀与大小写都不影响。
        for source in [
            "sf:BAAI/bge-m3",
            "relay:bge-m3",
            "X:BGE-M3",
            "verify-embed-sf:bge-m3",
        ] {
            assert_eq!(dense_min_for(source), DENSE_MIN_BGE_M3, "{source}");
        }
        // 没量过的：一律落回保守下限。`bge-large-zh` 是同厂不同模型、不同余弦尺度，
        // 所以匹配的是完整型号词根 "bge-m3" 而不是 "bge"——这一条就是那个区分的锚。
        for source in [
            "",
            "openai:text-embedding-3-large",
            "sf:BAAI/bge-large-zh-v1.5",
            "sf:BAAI/bge-small-zh",
            "qwen:qwen3-embedding-0.6b",
        ] {
            assert_eq!(dense_min_for(source), RETRIEVE_DENSE_MIN, "{source}");
        }
        // 取值的全部理由，写成关系而不是重复一遍字面量。整组塞进 `const` 块：这些数全是
        // 编译期常量，与其等测试跑到这一行才红，不如让改坏的人在 `cargo build` 就撞墙。
        // 代价是 panic 消息不能带格式化参数，所以理由写在注释里，数值就在上面几行。
        const {
            // 实测值必须严格落在那道缝里，两侧都有余量。
            assert!(M_OFFTOPIC_CEILING < DENSE_MIN_BGE_M3);
            assert!(DENSE_MIN_BGE_M3 < M_ANSWER_FLOOR);
            // 而保守下限**落在缝的下方**——它在 bge-m3 上不可能分开两族，这正是需要那张
            // 表的原因；同时也说明它对尺度更低的模型只是个兜底，不是判据。
            assert!(RETRIEVE_DENSE_MIN < M_OFFTOPIC_CEILING);
            // 抬到 0.50 在这批语料上代价为零，再抬一档才开始丢答案。
            assert!(M_ANSWER_KEPT_AT_050 > M_ANSWER_KEPT_AT_052);
            // 诚实的上限：邻域无答案族的地板低于有答案族的地板，两族区间交叠，
            // 所以任何绝对门槛都拦不住「问领域内但资料没写的事」。别指望调高能解决它。
            assert!(M_NEAR_DOMAIN_LOW < M_ANSWER_FLOOR);
            // 而且这一族**整段都在门槛之上**（0.512 起，门槛 0.50），所以表 C 里邻域泄漏
            // 是 3/3——不是漏了一两条，是一条都没拦住。要压住它得把门槛抬到 0.574 以上，
            // 那时有答案族早已被砍掉大半（0.55 就只剩 3/12）。这是绝对阈值的天花板。
            assert!(DENSE_MIN_BGE_M3 < M_NEAR_DOMAIN_LOW);
        }
    }
    /// `retrieve_hybrid` 必须走 [`dense_min_for`]，不能直接用 [`RETRIEVE_DENSE_MIN`]。
    /// 这条测的是行为而不是常量：把那一行改回全局常量，这里会红。
    #[test]
    fn hybrid_applies_the_measured_bge_m3_floor_not_the_conservative_one() {
        // 构造：查询向量取 [1,0]，块的稠密向量取 [c, √(1-c²)]，则余弦恰好是 c。
        let unit = |c: f32| vec![c, (1.0 - c * c).sqrt()];
        let build = |source: &str| {
            (
                vec![KnowledgeDocument {
                    id: "d".into(),
                    character_id: "c".into(),
                    name: "资料".into(),
                    source_type: "txt".into(),
                    created_at: 0,
                    chunk_count: 2,
                }],
                vec![
                    // 0.42 落在实测「无关族」区间 0.381–0.464 里：资料里没答案的查询
                    // 长这样，bge-m3 上必须被挡住。
                    KnowledgeChunk {
                        id: "noise".into(),
                        document_id: "d".into(),
                        character_id: "c".into(),
                        ordinal: 0,
                        text: "无关内容".into(),
                        vector: embed("无关内容"),
                        dense: unit(0.42),
                        vector_source: source.into(),
                    },
                    // 0.60 落在实测「有答案族」区间 0.525–0.635 里：两种门槛下都该命中。
                    KnowledgeChunk {
                        id: "answer".into(),
                        document_id: "d".into(),
                        character_id: "c".into(),
                        ordinal: 1,
                        text: "答案原文".into(),
                        vector: embed("答案原文"),
                        dense: unit(0.60),
                        vector_source: source.into(),
                    },
                ],
            )
        };
        // 量过的模型：0.42 那块被实测门槛挡掉，只剩答案块。
        let src = "sf:BAAI/bge-m3";
        let (docs, chunks) = build(src);
        let hits = retrieve_hybrid("任意查询", Some(&[1.0, 0.0]), src, "c", &chunks, &docs, 5);
        assert_eq!(
            hits.iter().map(|h| h.chunk_id.as_str()).collect::<Vec<_>>(),
            vec!["answer"],
            "bge-m3 下 0.42 的无关块必须被 {DENSE_MIN_BGE_M3} 挡住"
        );
        // 没量过的模型：两块都过线。这不是缺陷而是刻意的保守——余弦尺度更低的模型
        // 若套用 0.50 会一块都留不下，功能静默变空。
        let other = "openai:text-embedding-3-large";
        let (docs2, chunks2) = build(other);
        let loose = retrieve_hybrid(
            "任意查询",
            Some(&[1.0, 0.0]),
            other,
            "c",
            &chunks2,
            &docs2,
            5,
        );
        assert_eq!(loose.len(), 2, "未量过的模型仍按 {RETRIEVE_DENSE_MIN} 兜底");
        assert_eq!(loose[0].chunk_id, "answer", "排序仍按分数从高到低");
    }
    #[test]
    fn json_flattening_works() {
        assert!(flatten_json(r#"{"name":"Alice"}"#)
            .unwrap()
            .contains("Alice"));
    }
    #[test]
    fn mention_detects_at_name() {
        let m = vec![
            ("a".to_string(), "Lois".to_string()),
            ("b".to_string(), "Brian".to_string()),
        ];
        assert_eq!(mentioned_member("@Brian 你说呢", &m), Some("b".into()));
        assert_eq!(mentioned_member("＠Lois 同意吗", &m), Some("a".into()));
        assert_eq!(mentioned_member("大家好", &m), None);
    }
    #[test]
    fn echo_wave_is_never_blocked_for_first_timers() {
        // 复读浪潮：别人说过多少遍都不管，只要这位发言者自己没说过就放行——
        // own_recent 只含本人消息，全群逐个跟拍时每个新加入者的 own_recent 都无雷同。
        assert!(
            !is_self_repetition("这就是传说中的复读机吗", &[]),
            "没说过话的成员随便跟拍"
        );
        let own = vec!["我先说点别的".to_string()];
        assert!(
            !is_self_repetition("这就是传说中的复读机吗！", &own),
            "说过别的话也不影响跟拍"
        );
    }
    #[test]
    fn speaker_repeating_own_line_is_blocked() {
        let own = vec!["这就是传说中的复读机吗".to_string()];
        assert!(
            is_self_repetition("这就是传说中的复读机吗！", &own),
            "同一人第二次说同一句=转圈，拦"
        );
        assert!(
            is_self_repetition("这就是传说中的复读机吗", &own),
            "原样重复必拦"
        );
        assert!(
            !is_self_repetition("换个话题聊聊今晚吃什么", &own),
            "自己说新内容不受影响"
        );
    }
    #[test]
    fn punctuation_variants_still_count_as_repeat() {
        let own = vec!["哈哈哈哈".to_string()];
        assert!(
            is_self_repetition("哈哈哈哈哈！", &own),
            "标点与长度微调不改变雷同判定"
        );
    }
    #[test]
    fn dedupe_catches_similar_memory() {
        let mem = vec![Memory {
            id: "m".into(),
            scope: "character_private".into(),
            character_id: Some("c".into()),
            group_id: None,
            kind: "preference".into(),
            content: "用户喜欢红茶".into(),
            confidence: 0.8,
            importance: 0.6,
            created_at: 0,
            updated_at: 0,
            archived: false,
            source: String::new(),
        }];
        assert!(dedupe_memories(&mem, "用户喜欢红茶"));
        assert!(!dedupe_memories(&mem, "用户住在北京"));
    }
    fn mem(
        id: &str,
        owner: &str,
        content: &str,
        importance: f32,
        confidence: f32,
        updated_at: i64,
    ) -> Memory {
        Memory {
            id: id.into(),
            scope: "character_private".into(),
            character_id: Some(owner.into()),
            group_id: None,
            kind: "preference".into(),
            content: content.into(),
            confidence,
            importance,
            created_at: updated_at,
            updated_at,
            archived: false,
            source: String::new(),
        }
    }
    /// 只走本地判据的整理（不传任何模型判定分组）。
    fn consolidate(list: Vec<Memory>, now: i64) -> (Vec<Memory>, ConsolidationReport) {
        consolidate_with_merge_groups(list, now, &[])
    }
    /// 把 2026-08-20 实测的那组数钉住：字符二元 Jaccard 给「换句话说的同一件事」
    /// 打的分**低于**给「同话题不同事实」打的分，所以不存在能分开两者的阈值。
    /// 谁想通过下调 `CONSOLIDATE_SIMILARITY` 来「修」合并不生效，会先在这里失败。
    #[test]
    fn pin_bigram_similarity_cannot_separate_paraphrase_from_contrast() {
        let paraphrase = similarity(&normalize("用户是程序员"), &normalize("用户的职业是程序员"));
        let contrast = similarity(&normalize("用户喜欢喝咖啡"), &normalize("用户喜欢喝茶"));
        assert!(
            contrast > paraphrase,
            "该合并的反而分更低：释义 {paraphrase} vs 语义相反 {contrast}"
        );
        assert!(
            paraphrase < CONSOLIDATE_SIMILARITY,
            "释义对达不到门槛（{paraphrase}），本地判据合并不了它"
        );
        assert!(
            contrast < CONSOLIDATE_SIMILARITY,
            "语义相反的一对必须也达不到门槛（{contrast}），否则会错合并"
        );
    }
    /// 插入端去重放释义过去——这是**已知且故意**的：聊天主路径上不发网络请求。
    /// 拦这一类是「整理」的活（判定分组），不是这里的活。
    #[test]
    fn dedupe_lets_paraphrase_through() {
        let existing = vec![mem("m", "c", "用户是程序员", 0.6, 0.8, 0)];
        assert!(!dedupe_memories(&existing, "用户的职业是程序员"));
        assert!(
            dedupe_memories(&existing, "用户是程序员。"),
            "只差标点仍要拦住"
        );
    }
    #[test]
    fn judged_groups_merge_paraphrase_local_judge_cannot() {
        let now = 200 * 86_400;
        let a = mem("a", "c", "用户是程序员", 0.9, 0.9, now - 86_400);
        let mut b = mem("b", "c", "用户的职业是程序员", 0.3, 0.95, now - 5 * 86_400);
        b.created_at = 1;
        let (kept, report) = consolidate(vec![a.clone(), b.clone()], now);
        assert_eq!(report.merged, 0, "没有判定分组时释义对不合并");
        assert_eq!(kept.len(), 2);
        assert!(!report.judged, "纯函数一律报 judged=false");

        let groups = vec![vec!["a".to_string(), "b".to_string()]];
        let (kept, report) = consolidate_with_merge_groups(vec![a, b], now, &groups);
        assert_eq!(report.merged, 1);
        assert_eq!(kept.len(), 1);
        assert_eq!(kept[0].id, "a", "保留有效分更高的一条");
        assert_eq!(kept[0].confidence, 0.95, "吸收更高的置信度");
        assert_eq!(kept[0].created_at, 1, "吸收最早创建时间");
    }
    #[test]
    fn judged_group_never_merges_across_owners() {
        let now = 200 * 86_400;
        let a = mem("a", "c", "用户是程序员", 0.9, 0.9, now - 86_400);
        let b = mem("b", "d", "用户的职业是程序员", 0.5, 0.9, now - 86_400);
        let groups = vec![vec!["a".to_string(), "b".to_string()]];
        let (kept, report) = consolidate_with_merge_groups(vec![a, b], now, &groups);
        assert_eq!(report.merged, 0, "模型分错组也不能跨归属吃掉别人的记忆");
        assert_eq!(kept.len(), 2);
    }
    #[test]
    fn judged_group_skips_archived_and_unknown_ids() {
        let now = 200 * 86_400;
        let a = mem("a", "c", "用户是程序员", 0.9, 0.9, now - 86_400);
        let mut archived = mem("b", "c", "用户的职业是程序员", 0.5, 0.9, now - 86_400);
        archived.archived = true;
        let groups = vec![
            vec!["a".to_string(), "b".to_string()],
            vec!["不存在".to_string(), "也不存在".to_string()],
        ];
        let (kept, report) = consolidate_with_merge_groups(vec![a, archived], now, &groups);
        assert_eq!(report.merged, 0, "归档记忆不参与合并，不存在的编号落空");
        assert_eq!(kept.len(), 2);
        assert_eq!(report.kept, 1, "kept 只数活跃的");
    }
    #[test]
    fn judged_group_merges_three_at_once() {
        let now = 200 * 86_400;
        let a = mem("a", "c", "用户住在北京", 0.9, 0.9, now - 86_400);
        let b = mem("b", "c", "用户的常住地是北京", 0.5, 0.9, now - 86_400);
        let d = mem("d", "c", "用户在北京生活", 0.4, 0.9, now - 86_400);
        let unrelated = mem("e", "c", "用户对花生严重过敏", 0.9, 0.9, now - 86_400);
        let groups = vec![vec!["a".to_string(), "b".to_string(), "d".to_string()]];
        let (kept, report) = consolidate_with_merge_groups(vec![a, b, d, unrelated], now, &groups);
        assert_eq!(report.merged, 2);
        assert_eq!(kept.len(), 2, "一组三条并成一条，组外那条不动");
        assert!(kept.iter().any(|m| m.id == "e"));
    }
    #[test]
    fn parse_merge_groups_tolerates_prose_numbers_and_singletons() {
        assert_eq!(
            parse_merge_groups("好的，结果是：[[\"3\",\"7\"],[1,4,9]] 以上。"),
            vec![
                vec!["3".to_string(), "7".to_string()],
                vec!["1".to_string(), "4".to_string(), "9".to_string()]
            ]
        );
        assert!(
            parse_merge_groups("[[\"3\"]]").is_empty(),
            "只有一个编号成不了合并"
        );
        assert!(parse_merge_groups("[]").is_empty());
        assert!(
            parse_merge_groups("没有重复").is_empty(),
            "不是 JSON 就当没判出"
        );
        assert_eq!(
            parse_merge_groups("[[\"3\",\"3\",\"7\"]]"),
            vec![vec!["3".to_string(), "7".to_string()]],
            "组内重复编号去掉"
        );
    }
    #[test]
    fn memory_decay_half_life_and_floor() {
        assert!((memory_decay(0.0) - 1.0).abs() < 1e-6);
        assert!((memory_decay(90.0) - 0.5).abs() < 0.01);
        assert_eq!(memory_decay(100_000.0), 0.2);
    }
    #[test]
    fn consolidate_merges_similar_within_same_owner() {
        let now = 200 * 86_400;
        let a = mem("a", "c", "用户喜欢红茶", 0.9, 0.9, now - 86_400);
        let mut b = mem("b", "c", "用户喜欢红茶！", 0.3, 0.95, now - 5 * 86_400);
        b.created_at = 1;
        let other_owner = mem("x", "d", "用户喜欢红茶", 0.9, 0.9, now - 86_400);
        let (kept, report) = consolidate(vec![a, b, other_owner], now);
        assert_eq!(report.merged, 1);
        assert_eq!(kept.len(), 2, "不同归属不合并");
        let survivor = kept
            .iter()
            .find(|m| m.character_id.as_deref() == Some("c"))
            .unwrap();
        assert_eq!(survivor.id, "a", "保留有效分更高的一条");
        assert_eq!(survivor.importance, 0.9);
        assert_eq!(survivor.confidence, 0.95);
        assert_eq!(survivor.created_at, 1, "吸收最早创建时间");
    }
    #[test]
    fn consolidate_archives_stale_low_value_only() {
        let now = 200 * 86_400;
        let stale_low = mem("s", "c", "旧的不重要小事", 0.2, 0.5, now - 40 * 86_400);
        let stale_high = mem("h", "c", "用户对花生严重过敏", 0.9, 0.9, now - 40 * 86_400);
        let fresh_low = mem("f", "c", "刚记下的一件小事", 0.2, 0.5, now - 86_400);
        let (kept, report) = consolidate(vec![stale_low, stale_high, fresh_low], now);
        assert_eq!(report.archived, 1);
        assert_eq!(report.kept, 2);
        assert!(
            kept.iter().find(|m| m.id == "s").unwrap().archived,
            "超 30 天且低分才归档"
        );
        assert!(
            !kept.iter().find(|m| m.id == "h").unwrap().archived,
            "重要记忆不归档"
        );
        assert!(
            !kept.iter().find(|m| m.id == "f").unwrap().archived,
            "新记忆不归档"
        );
    }
    #[test]
    fn effective_score_prefers_recent() {
        let now = 200 * 86_400;
        let fresh = mem("f", "c", "甲", 0.6, 0.8, now);
        let old = mem("o", "c", "乙", 0.6, 0.8, now - 180 * 86_400);
        assert!(effective_memory_score(&fresh, now) > effective_memory_score(&old, now));
    }
    #[test]
    fn chunk_text_overlaps_and_covers() {
        let text: String = (0..2000)
            .map(|i| char::from_u32(0x4e00 + (i % 100) as u32).unwrap())
            .collect();
        let chunks = chunk_text(&text, 800, 120);
        assert!(chunks.len() >= 3);
        assert!(chunks.iter().all(|c| c.chars().count() <= 800));
    }
    #[test]
    fn group_transcript_respects_budget() {
        let h: Vec<GroupMessage> = (0..30)
            .map(|i| GroupMessage {
                id: format!("g{i}"),
                sender_type: "character".into(),
                sender_id: Some("c".into()),
                sender_name: "角色".into(),
                content: format!("第{i}句话内容比较长一点用来占用预算"),
                attachments: vec![],
                ts: None,
                ..Default::default()
            })
            .collect();
        let t = group_transcript(&h, 80);
        assert!(!t.is_empty());
        assert!(t.contains(&format!("第{}句", 29)));
        assert!(estimate_tokens(&t) <= 200);
    }
    /// 换掉 tiktoken 之后，这个估算器唯一需要成立的性质是「两档相差一个数量级」：
    /// 中文按整字计价、拉丁按 4 字符计价。具体数字不追求准，方向必须偏保守
    /// （宁可高估、少留几条历史）。
    #[test]
    fn token_estimate_separates_wide_from_narrow_scripts() {
        assert_eq!(estimate_tokens(""), 0);
        assert_eq!(estimate_tokens("你好世界"), 4);
        assert_eq!(estimate_tokens("abcd"), 1);
        // 非空文本永远不算 0——算成 0 会让预算循环把整段历史当免费的塞进去。
        assert_eq!(estimate_tokens("a"), 1);
        // 混排各自计价，互不污染。
        assert_eq!(estimate_tokens("你好abcd"), 3);
        // 全角标点与汉字同价：它们在各家词表里也是整字一枚。
        assert_eq!(estimate_tokens("你好，世界！"), 6);
        assert_eq!(estimate_tokens(&"中文".repeat(500)), 1000);
        assert!(estimate_tokens(&"x".repeat(400)) <= 400);
    }
    #[test]
    fn layer_weights_parse_and_fallback() {
        let w = layer_weights(&serde_json::json!({"persona":0.9,"knowledge":0.0}));
        assert_eq!(w.persona, 0.9);
        assert_eq!(w.knowledge, 0.0);
        let d = layer_weights(&serde_json::json!({}));
        assert_eq!(d.persona, 0.6);
        assert_eq!(d.knowledge, 0.6);
        let clamp = layer_weights(&serde_json::json!({"persona":5.0,"knowledge":-1.0}));
        assert_eq!(clamp.persona, 1.0);
        assert_eq!(clamp.knowledge, 0.0);
    }
    #[test]
    fn layer_weights_accepts_string_tiers_and_rag_alias() {
        // Seed data ships tiers as strings and uses the legacy `rag` key. Both must resolve,
        // otherwise persona_emphasis (>=0.8) and RAG count silently run at the 0.6 default.
        let seed = layer_weights(&serde_json::json!({"persona":"high","rag":"low","memory":"off"}));
        assert_eq!(seed.persona, 0.9);
        assert_eq!(seed.knowledge, 0.3);
        assert!(persona_emphasis(seed.persona).contains("人设优先"));
        let off = layer_weights(&serde_json::json!({"persona":"medium","rag":"off"}));
        assert_eq!(off.persona, 0.6);
        assert_eq!(off.knowledge, 0.0);
        assert_eq!(rag_limit_for_weight(off.knowledge), 0);
        // Numeric `knowledge` wins over any legacy `rag` when both present.
        let both = layer_weights(&serde_json::json!({"knowledge":1.0,"rag":"off"}));
        assert_eq!(both.knowledge, 1.0);
        // Unrecognized string falls back to default, not zero.
        let junk = layer_weights(&serde_json::json!({"persona":"bogus"}));
        assert_eq!(junk.persona, 0.6);
    }
    #[test]
    fn rag_limit_scales_with_weight() {
        assert_eq!(rag_limit_for_weight(0.0), 0);
        assert_eq!(rag_limit_for_weight(0.6), 4);
        assert_eq!(rag_limit_for_weight(1.0), 6);
    }
    #[test]
    fn persona_emphasis_only_when_strong() {
        assert!(persona_emphasis(0.9).contains("人设优先"));
        assert_eq!(persona_emphasis(0.6), "");
        assert_eq!(persona_emphasis(0.0), "");
    }
    #[test]
    fn language_directive_maps_all_modes() {
        assert!(language_directive("zh").contains("简体中文"));
        assert!(language_directive("en").contains("English"));
        assert!(language_directive("follow").contains("相同的语言"));
        assert!(language_directive("xx").contains("简体中文"));
    }
    #[test]
    fn language_tail_repeats_the_rule_for_every_mode() {
        assert!(language_tail("zh").contains("简体中文"));
        assert!(language_tail("en").contains("English"));
        assert!(language_tail("follow").contains("相同的语言"));
        assert!(language_tail("xx").contains("简体中文"));
        // 必须与开头那条不同：末尾复述的意义在于近因，而不是重复同一段字。
        for lang in ["zh", "en", "follow"] {
            assert_ne!(language_tail(lang), language_directive(lang));
            assert!(language_tail(lang).starts_with("\n\n"));
        }
    }
    #[test]
    fn natural_plan_puts_mention_first_and_keeps_others() {
        let members = vec![
            ("a".into(), "Alice".into()),
            ("b".into(), "Bob".into()),
            ("c".into(), "Carol".into()),
        ];
        let ids = vec!["a".into(), "b".into(), "c".into()];
        let plan = plan_natural_speaker_ids(
            &ids,
            &members,
            "@Bob 你怎么看",
            1,
            "sequential",
            None,
            0,
            false,
        );
        assert_eq!(plan[0], "b");
        assert!(plan.contains(&"a".into()) && plan.contains(&"c".into()));
        assert_eq!(plan.len(), 3);
    }
    #[test]
    fn natural_plan_multi_mention_order() {
        let members = vec![("a".into(), "Alice".into()), ("b".into(), "Bob".into())];
        let ids = vec!["a".into(), "b".into()];
        let plan = plan_natural_speaker_ids(
            &ids,
            &members,
            "先问 @Alice 再问 @Bob",
            1,
            "sequential",
            None,
            0,
            false,
        );
        assert_eq!(plan[0], "a");
        assert_eq!(plan[1], "b");
    }
    #[test]
    fn quieter_mode_only_mentioned_reply() {
        let members = vec![
            ("a".into(), "Alice".into()),
            ("b".into(), "Bob".into()),
            ("c".into(), "Carol".into()),
        ];
        let ids = vec!["a".into(), "b".into(), "c".into()];
        // Quieter + a mention: only the mentioned member replies, no interjections.
        let quiet = plan_natural_speaker_ids(
            &ids,
            &members,
            "@Bob 你怎么看",
            1,
            "sequential",
            None,
            0,
            true,
        );
        assert_eq!(quiet, vec!["b".to_string()]);
        // Quieter but nobody mentioned: falls back to everyone (behavior unchanged).
        let none =
            plan_natural_speaker_ids(&ids, &members, "大家好", 1, "sequential", None, 0, true);
        assert_eq!(none.len(), 3);
        // Not quieter + a mention: others still interject (mentioned leads).
        let loud = plan_natural_speaker_ids(
            &ids,
            &members,
            "@Bob 你怎么看",
            1,
            "sequential",
            None,
            0,
            false,
        );
        assert_eq!(loud[0], "b");
        assert_eq!(loud.len(), 3);
    }
    fn signal(id: &str, topic: f32, related: bool, has_history: bool) -> MemberSignal {
        MemberSignal {
            id: id.into(),
            topic_score: topic,
            related_to_last: related,
            has_history,
        }
    }
    #[test]
    fn natural_flow_semantic_ranks_and_silences_offtopic() {
        let members = vec![
            ("a".into(), "Alice".into()),
            ("b".into(), "Bob".into()),
            ("c".into(), "Carol".into()),
        ];
        let ids: Vec<String> = vec!["a".into(), "b".into(), "c".into()];
        let signals = vec![
            signal("a", 0.10, true, true), // 话题分低但与上一位发言者有关系记忆 → 豁免裁剪
            signal("b", 0.50, false, true), // 语义贴合话题 → 榜首
            signal("c", 0.10, false, true), // 明显跑题（低于榜首 72.5%，也低于下限）→ 沉默
        ];
        let plan = plan_natural_flow_ids(
            &ids,
            &members,
            "晚饭吃什么",
            1,
            "sequential",
            None,
            0,
            false,
            &signals,
            true,
        );
        assert_eq!(
            plan,
            vec!["b".to_string(), "a".to_string()],
            "话题最贴的最先、关系成员保留、跑题者沉默"
        );
    }
    #[test]
    fn natural_flow_semantic_floor_and_newcomer_exemption() {
        let members = vec![
            ("a".into(), "Alice".into()),
            ("b".into(), "Bob".into()),
            ("c".into(), "Carol".into()),
        ];
        let ids: Vec<String> = vec!["a".into(), "b".into(), "c".into()];
        // 榜首都没过绝对下限（大家都在闲聊）→ 不裁剪
        let low = vec![
            signal("a", 0.10, false, true),
            signal("b", 0.08, false, true),
            signal("c", 0.0, false, true),
        ];
        assert_eq!(
            plan_natural_flow_ids(
                &ids,
                &members,
                "随便聊聊",
                1,
                "sequential",
                None,
                0,
                false,
                &low,
                true
            )
            .len(),
            3
        );
        // 新成员没有发言历史 → 豁免裁剪，不会永久沉默
        let newcomer = vec![
            signal("a", 0.60, false, true),
            signal("b", 0.0, false, false),
            signal("c", 0.05, false, true),
        ];
        let plan = plan_natural_flow_ids(
            &ids,
            &members,
            "聊聊健身",
            1,
            "sequential",
            None,
            0,
            false,
            &newcomer,
            true,
        );
        assert!(plan.contains(&"b".to_string()), "新成员保留");
        assert!(!plan.contains(&"c".to_string()), "有历史且跑题的成员沉默");
    }
    #[test]
    fn natural_flow_semantic_cut_matches_measured_bge_m3_cosines() {
        // 下面三组分数是 2026-08-19 用 SiliconFlow `BAAI/bge-m3`（1024 维）真实量到的，
        // 不是构造值；量法与全部 16 个场景见 `scripts/verify-flow-semantics.mjs`。
        // 全员 has_history=true 且无关系记忆，即关掉所有豁免、纯考验阈值本身。
        let members = vec![
            ("m1".into(), "M1".into()),
            ("m2".into(), "M2".into()),
            ("m3".into(), "M3".into()),
            ("m4".into(), "M4".into()),
        ];
        let ids: Vec<String> = vec!["m1".into(), "m2".into(), "m3".into(), "m4".into()];
        let plan = |scores: [f32; 4]| {
            let signals: Vec<MemberSignal> = ids
                .iter()
                .zip(scores)
                .map(|(id, s)| signal(id.as_str(), s, false, true))
                .collect();
            plan_natural_flow_ids(
                &ids,
                &members,
                "冰箱里最后一罐啤酒谁拿的",
                1,
                "sequential",
                None,
                0,
                false,
                &signals,
                true,
            )
        };
        // 话题鲜明：触发消息与本人近况余弦 0.732，与其余三人 0.281–0.379。cut=0.531，三人全沉默。
        assert_eq!(
            plan([0.732, 0.379, 0.281, 0.328]),
            vec!["m1".to_string()],
            "话题鲜明时跑题成员应当全部沉默"
        );
        // 0.725 这个数字的来源：同一话题换一种措辞后，较弱那条只有榜首的 0.832 倍
        // （0.562 / 0.676）。这是 16 个场景里最紧的一处——比例再往上（实测 0.85）
        // 就会把明明在聊同一件事的成员闭麦，那是比放跑题者插话更伤的错。
        let two_on_topic = plan([0.676, 0.562, 0.430, 0.534]);
        assert!(
            two_on_topic.contains(&"m2".to_string()),
            "同话题的另一种措辞必须保留（0.562 ≥ cut 0.490）"
        );
        assert!(
            !two_on_topic.contains(&"m3".to_string()),
            "0.430 低于 cut 0.490 → 沉默"
        );
        // 触发消息跟本人话题也只有 0.488、跟别人 0.435–0.455：排名本身就是噪声。
        // 这时连最低分都够不上 cut（0.354），自然退化成全员发言——想要的兜底，不是漏洞。
        assert_eq!(
            plan([0.488, 0.435, 0.455, 0.450]).len(),
            4,
            "本轮没有区分度时不该噤声任何人"
        );
    }
    #[test]
    fn natural_flow_lexical_mode_sorts_but_never_silences() {
        let members = vec![("a".into(), "Alice".into()), ("b".into(), "Bob".into())];
        let ids: Vec<String> = vec!["a".into(), "b".into()];
        // 词面模式（未配置 embedding）：实测词面相似度无区分度，只排序、绝不裁剪
        let signals = vec![signal("a", 0.0, false, true), signal("b", 0.9, false, true)];
        let plan = plan_natural_flow_ids(
            &ids,
            &members,
            "新话题开张",
            2,
            "sequential",
            None,
            0,
            false,
            &signals,
            false,
        );
        assert_eq!(plan.len(), 4, "非语义模式不裁剪，按轮数重复全员");
        assert_eq!(plan[0], "b", "但仍按话题分排序");
    }
    #[test]
    fn natural_flow_mention_still_first_and_quieter_wins() {
        let members = vec![
            ("a".into(), "Alice".into()),
            ("b".into(), "Bob".into()),
            ("c".into(), "Carol".into()),
        ];
        let ids: Vec<String> = vec!["a".into(), "b".into(), "c".into()];
        let signals = vec![
            signal("a", 0.5, true, true),
            signal("b", 0.0, false, true),
            signal("c", 0.0, false, true),
        ];
        let plan = plan_natural_flow_ids(
            &ids,
            &members,
            "@Carol 红茶哪种好",
            1,
            "sequential",
            None,
            0,
            false,
            &signals,
            false,
        );
        assert_eq!(plan[0], "c", "点名成员永远最先");
        assert!(plan.contains(&"a".to_string()));
        let quiet = plan_natural_flow_ids(
            &ids,
            &members,
            "@Carol 红茶哪种好",
            1,
            "sequential",
            None,
            0,
            true,
            &signals,
            false,
        );
        assert_eq!(
            quiet,
            vec!["c".to_string()],
            "更安静叠加时只有被点名的人回应"
        );
    }
    #[test]
    fn topic_affinity_matches_shared_words_only() {
        // 记录实测结论：词面相似度只在复读同词时有效（"红茶"对"红茶"），
        // 语义级同话题（"烧烤店"对"火锅"）词面为 0——这就是裁剪只信语义分的原因。
        assert!(topic_affinity("红茶哪种好", &["我们聊红茶吧".into()]) > 0.06);
        assert_eq!(
            topic_affinity("有没有好吃的烧烤店", &["今晚吃了火锅毛肚绝了".into()]),
            0.0
        );
    }
    #[test]
    fn natural_flow_hint_only_when_enabled() {
        assert!(natural_flow_hint(true).contains("话题"));
        assert_eq!(natural_flow_hint(false), "");
    }
    #[test]
    fn group_turn_prompt_defaults_to_natural_reply() {
        let prompt = group_turn_prompt("Peter：今晚吃什么？");
        assert!(prompt.contains("绝大多数回复不要点名别人"));
        assert!(prompt.contains("才偶尔使用 @角色名"));
        assert!(prompt.contains("后续发言由系统自动安排，无需交接"));
        assert_eq!(
            prompt.matches('@').count(),
            1,
            "不要反复强化 @，以免模型机械点名"
        );
    }
    #[test]
    fn parse_memory_candidates_tolerates_fences_and_junk() {
        let raw="好的，以下是提取结果：\n```json\n[{\"kind\":\"preference\",\"content\":\"用户喜欢红茶\",\"confidence\":0.9},{\"kind\":\"奇怪类型\",\"content\":\"用户下月搬去上海\"},{\"kind\":\"event\",\"content\":\"\"}]\n```";
        let out = parse_memory_candidates(raw);
        assert_eq!(out.len(), 2, "空内容被丢弃");
        assert_eq!(out[0], ("preference".into(), "用户喜欢红茶".into(), 0.9));
        assert_eq!(out[1].0, "user_fact", "未知 kind 归为 user_fact");
        assert_eq!(out[1].2, 0.7, "缺省置信度 0.7");
    }
    #[test]
    fn parse_memory_candidates_caps_and_rejects_garbage() {
        assert!(parse_memory_candidates("模型拒绝了，没有 JSON").is_empty());
        assert!(parse_memory_candidates("[]").is_empty());
        let many: String = format!(
            "[{}]",
            (0..9)
                .map(|i| format!(
                    "{{\"kind\":\"event\",\"content\":\"事件{i}\",\"confidence\":2.0}}"
                ))
                .collect::<Vec<_>>()
                .join(",")
        );
        let out = parse_memory_candidates(&many);
        assert_eq!(out.len(), 5, "最多 5 条");
        assert_eq!(out[0].2, 1.0, "置信度被截到 1.0");
    }
    #[test]
    fn summary_polish_threshold_and_cleaning() {
        assert!(!needs_summary_polish(0, 0));
        assert!(!needs_summary_polish(7, 0));
        assert!(needs_summary_polish(8, 0));
        assert!(!needs_summary_polish(15, 8));
        assert!(needs_summary_polish(16, 8));
        assert_eq!(
            clean_summary_output("```\n「用户在学做菜」\n```", 800),
            Some("用户在学做菜".to_string())
        );
        assert!(clean_summary_output("  \n", 800).is_none());
        assert_eq!(
            clean_summary_output("很长的摘要", 3),
            Some("很长的".to_string())
        );
        assert!(
            clean_summary_output("抱歉，我无法总结这段内容。", 800).is_none(),
            "拒答不能存成摘要"
        );
        assert!(clean_summary_output("I'm sorry, but I can't do that.", 800).is_none());
    }
    #[test]
    fn direct_preview_rules() {
        let greeting_only = vec![ChatMessage {
            role: "assistant".into(),
            content: "你好".into(),
            ts: Some(1),
            ..Default::default()
        }];
        assert!(
            direct_preview(&greeting_only).is_none(),
            "仅开场白视为空会话"
        );
        let mixed = vec![
            ChatMessage {
                role: "user".into(),
                content: "在吗".into(),
                ts: Some(1_784_175_370_630),
                ..Default::default()
            },
            ChatMessage {
                role: "assistant".into(),
                content: "".into(),
                attachments: vec![crate::models::MessageAttachment {
                    id: "a".into(),
                    name: "p.png".into(),
                    mime: "image/png".into(),
                    path: "x".into(),
                    size: None,
                }],
                ts: Some(2),
                ..Default::default()
            },
        ];
        let (sender, text, ts) = direct_preview(&mixed).unwrap();
        assert_eq!(sender, "character");
        assert_eq!(text, "【图片】");
        assert_eq!(ts, Some(2));
        let user_last = vec![ChatMessage {
            role: "user".into(),
            content: "哈喽".into(),
            ts: Some(1_784_175_370_630),
            ..Default::default()
        }];
        let (s2, _, ts2) = direct_preview(&user_last).unwrap();
        assert_eq!(s2, "user");
        assert_eq!(ts2, Some(1_784_175_370), "毫秒时间戳归一化为秒");
    }
    #[test]
    fn group_preview_skips_placeholders() {
        let h = vec![
            GroupMessage {
                id: "1".into(),
                sender_type: "user".into(),
                sender_id: None,
                sender_name: "我".into(),
                content: "大家好".into(),
                ts: Some(1),
                ..Default::default()
            },
            GroupMessage {
                id: "2".into(),
                sender_type: "character".into(),
                sender_id: Some("a".into()),
                sender_name: "Alice".into(),
                content: "（保持沉默）".into(),
                ts: Some(2),
                ..Default::default()
            },
        ];
        let (sender_type, name, text, _) = group_preview(&h).unwrap();
        assert_eq!(sender_type, "user");
        assert_eq!(name, "我");
        assert_eq!(text, "大家好");
    }
    #[test]
    fn search_snippet_windows_counts_and_cases() {
        assert!(search_snippet("完全无关的内容", "红茶", 12).is_none());
        let long = format!(
            "{}红茶很好喝{}红茶再来一杯",
            "前面一大段无关文字这里继续铺垫足够长度", "中间隔开一些文字然后"
        );
        let (snippet, count) = search_snippet(&long, "红茶", 6).unwrap();
        assert_eq!(count, 2);
        assert!(
            snippet.starts_with('…') && snippet.ends_with('…'),
            "两端裁剪加省略号: {snippet}"
        );
        assert!(snippet.contains("红茶"));
        let (en, _) = search_snippet("Hello TEA time", "tea", 4).unwrap();
        assert!(en.contains("TEA"), "保留原文大小写: {en}");
    }

    #[test]
    fn performance_baseline_1k_and_10k() {
        for count in [1_000usize, 10_000] {
            let history = performance_messages(count);
            let store = HashMap::from([("bench".to_string(), history.clone())]);
            let json = serde_json::to_string(&store).unwrap();
            let history_path = std::env::temp_dir().join(format!(
                "character-theater-performance-{}-{count}.json",
                std::process::id()
            ));
            std::fs::write(&history_path, &json).unwrap();

            let load = median_duration(|| {
                let parsed: HashMap<String, Vec<ChatMessage>> =
                    crate::storage::read_json(std::hint::black_box(&history_path));
                std::hint::black_box(parsed.get("bench").cloned());
            });
            let preview = median_duration(|| {
                std::hint::black_box(direct_preview(std::hint::black_box(&history)));
            });
            let search = median_duration(|| {
                let joined = history
                    .iter()
                    .map(|message| message.content.as_str())
                    .collect::<Vec<_>>()
                    .join("\n");
                std::hint::black_box(search_snippet(&joined, "PERF-NEEDLE", 12));
            });

            let docs = vec![KnowledgeDocument {
                id: "bench-doc".into(),
                character_id: "bench-character".into(),
                name: "性能基线资料".into(),
                source_type: "txt".into(),
                created_at: 0,
                chunk_count: count,
            }];
            let chunks = (0..count)
                .map(|i| {
                    let text = if i + 1 == count {
                        "PERF-NEEDLE 性能关键资料".to_string()
                    } else {
                        format!("第 {i} 个普通资料块")
                    };
                    KnowledgeChunk {
                        id: format!("chunk-{i}"),
                        document_id: "bench-doc".into(),
                        character_id: "bench-character".into(),
                        ordinal: i,
                        vector: embed(&text),
                        text,
                        dense: vec![],
                        vector_source: String::new(),
                    }
                })
                .collect::<Vec<_>>();
            let retrieval = median_duration(|| {
                std::hint::black_box(retrieve_hybrid(
                    "PERF-NEEDLE",
                    None,
                    "",
                    "bench-character",
                    std::hint::black_box(&chunks),
                    &docs,
                    5,
                ));
            });
            std::fs::remove_file(&history_path).unwrap();

            assert_eq!(
                direct_preview(&history).map(|(_, text, _)| text),
                Some(format!("第 {} 条消息包含 PERF-NEEDLE", count - 1))
            );
            assert_eq!(
                search_snippet(
                    &history
                        .iter()
                        .map(|message| message.content.as_str())
                        .collect::<Vec<_>>()
                        .join("\n"),
                    "PERF-NEEDLE",
                    12,
                )
                .map(|(_, matches)| matches),
                Some(1)
            );
            assert_eq!(
                retrieve_hybrid(
                    "PERF-NEEDLE",
                    None,
                    "",
                    "bench-character",
                    &chunks,
                    &docs,
                    5,
                )
                .first()
                .map(|hit| hit.chunk_id.as_str()),
                Some(format!("chunk-{}", count - 1).as_str())
            );

            println!(
                "PERF_BASELINE items={count} history_load_ms={:.2} sidebar_preview_ms={:.2} search_ms={:.2} rag_retrieval_ms={:.2}",
                load.as_secs_f64() * 1000.0,
                preview.as_secs_f64() * 1000.0,
                search.as_secs_f64() * 1000.0,
                retrieval.as_secs_f64() * 1000.0,
            );

            let scale = if count == 1_000 { 1 } else { 5 };
            assert_performance_budget("history load", count, load, 500 * scale);
            assert_performance_budget("sidebar preview", count, preview, 100 * scale);
            assert_performance_budget("cross-session search", count, search, 500 * scale);
            assert_performance_budget("RAG retrieval", count, retrieval, 500 * scale);
        }
    }
    #[test]
    fn vision_whitelist_and_deepseek_default() {
        assert!(!supports_vision("deepseek-chat"));
        assert!(!supports_vision("deepseek-reasoner"));
        assert!(!supports_vision("deepseek-v4-flash"));
        assert!(!supports_vision("deepseek-v4-pro"));
        assert!(supports_vision("gpt-4o-mini"));
        assert!(supports_vision("gemini-2.0-flash"));
        assert!(supports_vision("qwen-vl-max"));
        assert!(!supports_vision("qwen-plus"));
    }
    /// DeepSeek 2026-08 起有了带视觉的型号（`deepseek-v4-flash-vision-exp`），而整族
    /// early-return 会把它一起挡掉。这条测试押的是**开口的宽度恰好是一个词根**：
    /// 带 "vision" 的放行、不带的照旧全挡。刻意不写死那个具体型号 id——押住的是
    /// 「有 vision 就放行」这条规则，厂商出 -vision-preview / -vision-pro 时不用回来改测试。
    ///
    /// 2026-08-22 补记：厂商侧那一半已经真机验完，不再是悬着的了。用有余额的官方 Key 送
    /// 一张点阵造的四位数图（`4816`），请求体逐字照抄 `stream_completion`（含 `stream:true`、
    /// 不带 `max_tokens`）——`text/event-stream`，238 帧 delta 拼起来正好是 `4816`；同一张图
    /// 送 `deepseek-v4-flash` 被 400「This model does not support image」挡回。也就是说
    /// **放行的那个词根确实能用，挡住的那些也确实该挡**，这条测试的两侧都对应真实行为。
    #[test]
    fn vision_whitelist_opens_exactly_one_word_root_for_deepseek() {
        // 官方标了 vision 的型号，以及厂商以后可能出的同族小版本
        for model in [
            "deepseek-v4-flash-vision-exp",
            "DeepSeek-V4-Flash-Vision-Exp", // 大小写不敏感
            "deepseek-vision",
            "deepseek-v5-vision-preview",
        ] {
            assert!(supports_vision(model), "{model} 标了 vision，应当放行");
        }
        // 开口只有这一个词根：同族其余型号送图会被厂商 400 掉，必须继续挡住
        for model in [
            "deepseek-chat",
            "deepseek-reasoner",
            "deepseek-v4-flash",
            "deepseek-v4-pro",
            "deepseek-v3.2-exp",
            "deepseek-coder",
        ] {
            assert!(!supports_vision(model), "{model} 没标 vision，应当继续挡住");
        }
        // 自检：要是哪天 early-return 被整段删掉，上面那组「应当挡住」会全红；
        // 而要是 "vision" 词根从 needles 里掉了，上面那组「应当放行」会全红。
        // 这一句钉住两者不是同一个原因失效——非 DeepSeek 的默认拒绝仍然成立。
        assert!(!supports_vision("some-unknown-text-model"));
    }
    /// 2026-08-19 用真实接口列出的 11 个视觉模型逐个对过：`GLM-4.5V` 与 `Qwen3-Omni` 曾漏在
    /// 白名单外——它们既不含 "vl" 也不含 "vision"，选中后图片会被静默换成文字说明。
    #[test]
    fn vision_whitelist_covers_glm_v_and_omni_families() {
        for model in [
            "Qwen/Qwen3-VL-8B-Instruct",
            "Qwen/Qwen3-VL-30B-A3B-Thinking",
            "PaddlePaddle/PaddleOCR-VL-1.5",
            "zai-org/GLM-4.5V",
            "THUDM/glm-4v-9b",
            "Qwen/Qwen3-Omni-30B-A3B-Instruct",
            "Qwen/Qwen3-Omni-30B-A3B-Captioner",
        ] {
            assert!(supports_vision(model), "{model} 应判为有视觉能力");
        }
        // 同厂商的纯文本模型不能被上面几个词根误伤
        for model in [
            "zai-org/GLM-4.5-Air",
            "zai-org/GLM-5.2",
            "THUDM/GLM-4-32B-0414",
            "THUDM/GLM-Z1-9B-0414",
            "Qwen/Qwen3-30B-A3B-Instruct-2507",
        ] {
            assert!(!supports_vision(model), "{model} 不应判为有视觉能力");
        }
    }
    #[test]
    fn vision_whitelist_covers_gpt5_family() {
        // OpenAI 文档对 gpt-5 / gpt-5.6 / gpt-5-mini 三页都写着「Input modalities: text, image」
        // 且支持特性列出 image_input，所以整族必须判为有视觉。
        for model in [
            "gpt-5",
            "gpt-5-2025-08-07",
            "gpt-5-mini",
            "gpt-5-nano",
            "gpt-5.4",
            "gpt-5.6",
            "gpt-5.6-sol",
        ] {
            assert!(supports_vision(model), "{model} 应判为有视觉能力");
        }
        // 不能把同前缀的非对话/旧模型一起捞进来
        for model in [
            "gpt-4",
            "gpt-3.5-turbo",
            "gpt-image-2",
            "text-embedding-3-large",
        ] {
            assert!(!supports_vision(model), "{model} 不应判为有视觉能力");
        }
    }
    #[test]
    fn no_vision_hint_mentions_files() {
        let atts = vec![crate::models::MessageAttachment {
            id: "1".into(),
            name: "a.png".into(),
            mime: "image/png".into(),
            path: "x".into(),
            size: Some(1),
        }];
        let h = no_vision_image_hint(&atts, true);
        assert!(h.contains("a.png"));
        assert!(h.contains("没有视觉能力"));
    }

    /// 「正文 + 附件摘要」这条拼接规则全项目手写了 **8 遍**（本文件 3 处、`lib.rs` 5 处），
    /// 而实测**一处都没有测试押着**：把任意一处的连接符换成 `@@`，129 个后端测试全绿、
    /// 8 处逐个试过都是绿。这条测试补上本文件那 3 处。
    ///
    /// 断言写成**关系式**而不是抄一遍预期字符串——「正文带附件」必须等于「把合并后的那段
    /// 文字当作正文、且不带附件」。这样连接符被押住了，又不必把产品里的标签和分隔符 literal
    /// 抄进测试（抄进来就成了第二份要同步的副本）。每组都配一句 `assert_ne!` 自检，证明这
    /// 组比较真能区分连接符，而不是恒等式。
    ///
    /// **仪器分辨率**：`summarize_chat` / `summarize_group` 会把正文过一遍
    /// `split_whitespace().join(" ")`，所以在它们那里只押得住「连接符是某种空白」；
    /// `group_transcript` 不做归一化，那里押得住「恰好一个空格」。
    #[test]
    fn attachment_merge_rule_pinned_in_summarizers_and_transcript() {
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
        assert!(
            !att.is_empty(),
            "夹具自检：图片附件必须产出非空摘要，否则下面三组比较全是空对空"
        );
        assert!(
            attachment_summary(&[other("表.pdf")]).is_empty(),
            "夹具自检：非图片附件应当不产出摘要"
        );

        let chat = |content: &str, a: &[crate::models::MessageAttachment]| {
            summarize_chat(
                &[ChatMessage {
                    role: "user".into(),
                    content: content.into(),
                    attachments: a.to_vec(),
                    ..Default::default()
                }],
                9999,
            )
        };
        assert_eq!(
            chat("正文", &atts),
            chat(&format!("正文 {att}"), &[]),
            "summarize_chat：正文非空时用空白接上附件摘要"
        );
        assert_ne!(
            chat("正文", &atts),
            chat(&format!("正文@@{att}"), &[]),
            "自检：这组比较必须能区分连接符，否则它押不住任何东西"
        );
        assert_eq!(
            chat("   ", &atts),
            chat(&att, &[]),
            "summarize_chat：正文只有空白时整条换成附件摘要"
        );
        assert_eq!(
            chat("正文", &[other("表.pdf")]),
            chat("正文", &[]),
            "summarize_chat：非图片附件不进正文"
        );

        let tr = |content: &str, a: &[crate::models::MessageAttachment]| {
            group_transcript(
                &[GroupMessage {
                    sender_name: "谁".into(),
                    content: content.into(),
                    attachments: a.to_vec(),
                    ..Default::default()
                }],
                9999,
            )
        };
        assert_eq!(
            tr("正文", &atts),
            tr(&format!("正文 {att}"), &[]),
            "group_transcript：正文非空时恰好用一个空格接上附件摘要"
        );
        assert_ne!(
            tr("正文", &atts),
            tr(&format!("正文\n{att}"), &[]),
            "自检：这里不做空白归一化，连空格和换行都必须能分开"
        );
        assert_eq!(
            tr("   ", &atts),
            tr(&att, &[]),
            "group_transcript：正文只有空白时整条换成附件摘要"
        );
        assert_eq!(
            tr("正文", &[other("表.pdf")]),
            tr("正文", &[]),
            "group_transcript：非图片附件不进正文"
        );

        let grp = |content: &str, a: &[crate::models::MessageAttachment]| {
            summarize_group(
                &[GroupMessage {
                    sender_name: "谁".into(),
                    content: content.into(),
                    attachments: a.to_vec(),
                    ..Default::default()
                }],
                9999,
            )
        };
        assert_eq!(
            grp("正文", &atts),
            grp(&format!("正文 {att}"), &[]),
            "summarize_group：正文非空时用空白接上附件摘要"
        );
        assert_ne!(
            grp("正文", &atts),
            grp(&format!("正文@@{att}"), &[]),
            "自检：这组比较必须能区分连接符"
        );
        assert_eq!(
            grp("   ", &atts),
            grp(&att, &[]),
            "summarize_group：正文只有空白时整条换成附件摘要"
        );
        assert_eq!(
            grp("正文", &[other("表.pdf")]),
            grp("正文", &[]),
            "summarize_group：非图片附件不进正文"
        );
    }

    fn direct_parts<'a>(
        summary: &'a str,
        model: &'a str,
        has_images: bool,
    ) -> DirectPromptParts<'a> {
        DirectPromptParts {
            lang: "en",
            system_prompt: "You are Ada, a terse engineer.",
            persona: 0.9,
            mem_text: "\n\n【记忆】MEM-NEEDLE",
            rag_text: "\n\n【资料】RAG-NEEDLE",
            summary,
            model,
            has_images,
        }
    }

    /// 装配顺序的四条不变量。零件各自有单测，顺序过去没有——两条注释里的教训
    /// （人设前必须空行、语言规则必须钉尾）此前只靠人不改错来维持。
    #[test]
    fn direct_prompt_keeps_assembly_order() {
        let s = build_direct_system_prompt(&direct_parts("EARLIER-NEEDLE", "deepseek-chat", false));
        assert!(
            s.starts_with(language_directive("en")),
            "语言指令必须在最前：{s}"
        );
        assert!(
            s.ends_with(language_tail("en")),
            "语言规则必须钉在最末尾：{s}"
        );
        assert!(
            s.contains(&format!("{}\n\nYou are Ada", language_directive("en"))),
            "人设与语言指令之间必须有空行，否则人设第一句会被挤到语言指令那一行：{s}"
        );
        let mem = s.find("MEM-NEEDLE").expect("记忆段应在提示里");
        let rag = s.find("RAG-NEEDLE").expect("资料段应在提示里");
        let earlier = s.find("EARLIER-NEEDLE").expect("摘要段应在提示里");
        let persona = s.find("You are Ada").expect("人设应在提示里");
        assert!(
            persona < mem && mem < rag && rag < earlier,
            "顺序应为 人设 → 记忆 → 资料 → 摘要：{s}"
        );
    }

    #[test]
    fn direct_prompt_omits_empty_summary_and_vision_hint() {
        let s = build_direct_system_prompt(&direct_parts("", "deepseek-chat", false));
        assert!(!s.contains("【较早对话摘要】"), "空摘要不该留下空标题：{s}");
        assert!(!s.contains("【图片说明】"), "无图片时不该加视觉兜底：{s}");
    }

    /// 视觉兜底只在「有图 且 模型没视觉」时出现，且必须排在语言规则之前。
    #[test]
    fn direct_prompt_vision_hint_only_when_model_is_blind() {
        let blind = build_direct_system_prompt(&direct_parts("", "deepseek-chat", true));
        assert!(
            blind.contains("【图片说明】"),
            "瞎模型 + 有图应加兜底：{blind}"
        );
        assert!(
            blind.find("【图片说明】").unwrap() < blind.find(language_tail("en")).unwrap(),
            "视觉兜底必须在语言规则之前：{blind}"
        );
        let seeing = build_direct_system_prompt(&direct_parts("", "gpt-5.6", true));
        assert!(
            !seeing.contains("【图片说明】"),
            "有视觉能力的模型不该被告知看不到图：{seeing}"
        );
    }

    fn group_parts<'a>(summary: &'a str, model: &'a str, has_images: bool) -> GroupPromptParts<'a> {
        GroupPromptParts {
            lang: "en",
            system_prompt: "You are Ada, a terse engineer.",
            persona: 0.9,
            group_name: "GROUP-NEEDLE",
            speaker_name: "SPEAKER-NEEDLE",
            members: "MEMBERS-NEEDLE",
            natural_flow: true,
            mem_text: "\n\n【记忆】MEM-NEEDLE",
            rag_text: "\n\n【资料】RAG-NEEDLE",
            summary,
            recent: "RECENT-NEEDLE",
            model,
            has_images,
        }
    }

    #[test]
    fn group_prompt_keeps_assembly_order() {
        let s = build_group_system_prompt(&group_parts("EARLIER-NEEDLE", "deepseek-chat", false));
        assert!(
            s.starts_with(language_directive("en")),
            "语言指令必须在最前：{s}"
        );
        assert!(
            s.ends_with(language_tail("en")),
            "语言规则必须钉在最末尾：{s}"
        );
        assert!(
            s.contains(&format!("{}\n\nYou are Ada", language_directive("en"))),
            "人设与语言指令之间必须有空行：{s}"
        );
        let idx = |needle: &str| {
            s.find(needle)
                .unwrap_or_else(|| panic!("{needle} 应在提示里：{s}"))
        };
        // 身份段（群名/扮演者/成员）在人设之后，记忆/资料在其后，「最近回复」压在最末段
        assert!(idx("You are Ada") < idx("GROUP-NEEDLE"));
        assert!(idx("GROUP-NEEDLE") < idx("SPEAKER-NEEDLE"));
        assert!(idx("SPEAKER-NEEDLE") < idx("MEMBERS-NEEDLE"));
        assert!(idx("MEMBERS-NEEDLE") < idx("MEM-NEEDLE"));
        assert!(idx("MEM-NEEDLE") < idx("RAG-NEEDLE"));
        assert!(idx("RAG-NEEDLE") < idx("EARLIER-NEEDLE"));
        assert!(idx("EARLIER-NEEDLE") < idx("RECENT-NEEDLE"));
        assert!(idx("最近回复（严禁照抄）") < idx("RECENT-NEEDLE"));
    }

    #[test]
    fn group_prompt_omits_empty_summary_and_uses_group_vision_hint() {
        let s = build_group_system_prompt(&group_parts("", "deepseek-chat", false));
        assert!(!s.contains("【较早群聊摘要】"), "空摘要不该留下空标题：{s}");
        assert!(!s.contains("【图片说明】"), "无图片时不该加视觉兜底：{s}");
        let blind = build_group_system_prompt(&group_parts("", "deepseek-chat", true));
        assert!(
            blind.contains("群聊中若出现图片文件名"),
            "群聊应用群聊那版视觉兜底，而非单聊那版：{blind}"
        );
    }
}
