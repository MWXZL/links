use serde::{Deserialize, Serialize};
use std::collections::HashMap;

pub fn default_provider_id() -> String {
    "deepseek".into()
}
pub fn default_true() -> bool {
    true
}
pub fn default_group_rounds() -> u8 {
    1
}
pub fn default_group_mode() -> String {
    "sequential".into()
}
pub fn default_context_budget() -> usize {
    6000
}
pub fn default_memory_strength() -> f32 {
    0.7
}
pub fn default_importance() -> f32 {
    0.6
}
pub fn default_confidence() -> f32 {
    0.8
}

/// DeepSeek 的默认接入点与默认模型。放在 models 里是因为它们是 `AiProvider`
/// 这条内置预设的字段值，`default_providers()` 与 v3→v4 迁移都要用同一份，
/// 各写一份就会出现「新装用新模型、老数据迁到旧模型」这类分叉。
pub(crate) const DEEPSEEK_BASE_URL: &str = "https://api.deepseek.com";
pub(crate) const DEEPSEEK_LEGACY_CHAT_URL: &str = "https://api.deepseek.com/chat/completions";
pub(crate) const DEEPSEEK_DEFAULT_MODEL: &str = "deepseek-v4-flash";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Character {
    pub id: String,
    pub name: String,
    pub avatar: String,
    pub greeting: String,
    #[serde(default = "default_provider_id")]
    pub provider_id: String,
    pub model: String,
    pub temperature: f32,
    pub system_prompt: String,
    #[serde(default)]
    pub weights: serde_json::Value,
    #[serde(default = "default_true")]
    pub memory_enabled: bool,
    #[serde(default = "default_memory_strength")]
    pub memory_strength: f32,
    #[serde(default = "default_context_budget")]
    pub context_budget: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct MessageAttachment {
    pub id: String,
    pub name: String,
    pub mime: String,
    /// Relative path under data/attachments/
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct ReplyRef {
    pub author: String,
    pub preview: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct ChatMessage {
    pub role: String,
    pub content: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attachments: Vec<MessageAttachment>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ts: Option<i64>,
    /// Opaque UI-only metadata (e.g. v1.3.3 context source hits). The backend
    /// never reads it; it is stored verbatim so it survives a save/load roundtrip.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub meta: Option<serde_json::Value>,
    /// Snapshot of the message this one replies to (v1.4 quote echo).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply_to: Option<ReplyRef>,
    #[serde(default)]
    pub starred: bool,
    #[serde(default = "default_true")]
    pub read: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AiProvider {
    pub id: String,
    pub name: String,
    pub api_url: String,
    pub default_model: String,
    #[serde(default)]
    pub api_key: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct AiProviderView {
    pub id: String,
    pub name: String,
    pub api_url: String,
    pub default_model: String,
    pub enabled: bool,
    pub has_api_key: bool,
}

#[derive(Debug, Clone, Deserialize)]
pub struct AiProviderUpdate {
    pub id: String,
    pub name: String,
    pub api_url: String,
    pub default_model: String,
    #[serde(default)]
    pub api_key: String,
    #[serde(default)]
    pub clear_api_key: bool,
    pub enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GroupChat {
    pub id: String,
    pub name: String,
    pub avatar: String,
    pub member_ids: Vec<String>,
    #[serde(default = "default_group_rounds")]
    pub auto_rounds: u8,
    #[serde(default = "default_group_mode")]
    pub speaking_mode: String,
    #[serde(default)]
    pub next_speaker_id: Option<String>,
    #[serde(default = "default_true")]
    pub shared_memory_enabled: bool,
    /// v1.4.4: when a message @-mentions someone, only the mentioned members
    /// reply — non-mentioned members stay quiet. Off by default (old behavior).
    #[serde(default)]
    pub quieter: bool,
    /// v2.0：智能编排——按话题相关度与角色关系决定谁接话、谁沉默。默认关（旧群行为不变）。
    #[serde(default)]
    pub natural_flow: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct GroupMessage {
    pub id: String,
    pub sender_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sender_id: Option<String>,
    pub sender_name: String,
    pub content: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attachments: Vec<MessageAttachment>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ts: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply_to: Option<ReplyRef>,
    #[serde(default)]
    pub starred: bool,
    #[serde(default = "default_true")]
    pub read: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Memory {
    pub id: String,
    pub scope: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub character_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group_id: Option<String>,
    pub kind: String,
    pub content: String,
    #[serde(default = "default_confidence")]
    pub confidence: f32,
    #[serde(default = "default_importance")]
    pub importance: f32,
    pub created_at: i64,
    pub updated_at: i64,
    /// 归档记忆不再注入上下文，但保留在库里，可随时恢复或删除。
    #[serde(default)]
    pub archived: bool,
    /// 来源：manual（手动）/ rule（关键词规则）/ llm（智能提取）；旧数据为空串。
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub source: String,
}

/// 「整理记忆」的结果汇总，回传给前端做提示。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConsolidationReport {
    pub merged: usize,
    pub archived: usize,
    pub kept: usize,
    /// 是否做过释义级判定（模型判出「这几条说的是同一件事」）。
    /// 纯函数不知道判定跑没跑，一律填 `false`，由命令层在判定成功后改成 `true`；
    /// 前端据此提示用户「本次只合并了逐字重复」，免得把「合并 0 条」读成「没有重复」。
    pub judged: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct KnowledgeDocument {
    pub id: String,
    pub character_id: String,
    pub name: String,
    pub source_type: String,
    pub created_at: i64,
    pub chunk_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct KnowledgeChunk {
    pub id: String,
    pub document_id: String,
    pub character_id: String,
    pub ordinal: usize,
    pub text: String,
    /// 本地 n-gram 稀疏向量：永远保留，作为外部 embedding 不可用时的回退。
    pub vector: HashMap<String, f32>,
    /// 外部 embedding 稠密向量；为空表示尚未用外部接口索引过。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub dense: Vec<f32>,
    /// 稠密向量来源（"provider_id:model"）；与当前配置不一致时检索会回退本地向量。
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub vector_source: String,
}

/// 侧栏会话预览（v2.1）：启动时只回传每个会话的最后一条可预览消息，不再全量载入全文。
#[derive(Debug, Clone, Serialize)]
pub struct SessionPreview {
    pub kind: String,
    pub id: String,
    pub sender_type: String,
    pub sender_name: String,
    pub text: String,
    pub ts: Option<i64>,
}

/// 跨会话搜索命中（v2.1）：后端扫描，前端只拿片段。
#[derive(Debug, Clone, Serialize)]
pub struct SessionSearchHit {
    pub kind: String,
    pub id: String,
    pub snippet: String,
    pub count: usize,
}

/// RAG embedding 配置：provider 为空表示使用内置本地 n-gram 向量。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct RagConfig {
    #[serde(default)]
    pub embedding_provider_id: String,
    #[serde(default)]
    pub embedding_model: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct RetrievalHit {
    pub chunk_id: String,
    pub document_id: String,
    pub document_name: String,
    pub text: String,
    pub score: f32,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct ConversationSummary {
    pub summary: String,
    pub summarized_messages: usize,
    pub updated_at: i64,
    /// v3.0：最近一次 LLM 润色时已摘要的消息数；与 summarized_messages 的差值决定何时再润色。
    #[serde(default)]
    pub polished_messages: usize,
}

#[derive(Serialize, Clone)]
pub struct StreamChunk {
    pub request_id: String,
    pub delta: String,
}
#[derive(Serialize, Clone)]
pub struct StreamDone {
    pub request_id: String,
    pub cancelled: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct ProviderTestResult {
    pub ok: bool,
    pub message: String,
    pub latency_ms: u128,
    pub model: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct DataLocation {
    pub dir: String,
    pub portable: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct ContextPreview {
    pub estimated_tokens: usize,
    pub budget: usize,
    pub summary_used: bool,
    pub kept_messages: usize,
    /// How many long-term memories were injected this turn (v1.3.3).
    pub memory_hits: usize,
    /// How many RAG chunks were retrieved this turn (v1.3.3).
    pub knowledge_hits: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Branch {
    pub id: String,
    pub label: String,
    pub created_at: i64,
    /// 分支消息历史，可能是 ChatMessage 或 GroupMessage。
    pub history: serde_json::Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BranchHead {
    pub id: String,
    pub label: String,
    pub created_at: i64,
    pub message_count: usize,
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn branch_history_roundtrips_chat_and_group() {
        let chat: Vec<ChatMessage> = vec![ChatMessage {
            id: Some("m1".into()),
            role: "user".into(),
            content: "hi".into(),
            ts: Some(1),
            ..Default::default()
        }];
        let g: Vec<GroupMessage> = vec![GroupMessage {
            id: "g1".into(),
            sender_type: "character".into(),
            sender_name: "Peter".into(),
            content: "yo".into(),
            ts: Some(1),
            read: true,
            ..Default::default()
        }];
        let b = Branch {
            id: "br-1".into(),
            label: "分支".into(),
            created_at: 1,
            history: serde_json::to_value(&chat).unwrap(),
        };
        let j = serde_json::to_string(&b).unwrap();
        let back: Branch = serde_json::from_str(&j).unwrap();
        assert_eq!(back.label, "分支");
        assert_eq!(back.history.as_array().unwrap().len(), 1);
        let h: Vec<ChatMessage> = serde_json::from_value(back.history).unwrap();
        assert_eq!(h[0].content, "hi");
        let b2 = Branch {
            id: "br-2".into(),
            label: "g".into(),
            created_at: 2,
            history: serde_json::to_value(&g).unwrap(),
        };
        let j2 = serde_json::to_string(&b2).unwrap();
        let back2: Branch = serde_json::from_str(&j2).unwrap();
        let h2: Vec<GroupMessage> = serde_json::from_value(back2.history).unwrap();
        assert_eq!(h2[0].sender_name, "Peter");
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RelationNode {
    pub id: String,
    pub name: String,
    pub avatar: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RelationEdge {
    pub a: String,
    pub b: String,
    pub kind: String,
    pub label: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RelationGraph {
    pub nodes: Vec<RelationNode>,
    pub edges: Vec<RelationEdge>,
}
