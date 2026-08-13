export interface Character { id:string; name:string; avatar:string; greeting:string; provider_id:string; model:string; temperature:number; system_prompt:string; weights:Record<string,number>; memory_enabled:boolean; memory_strength:number; context_budget:number }
export interface AiProvider { id:string; name:string; api_url:string; default_model:string; enabled:boolean; has_api_key:boolean; api_key?:string; clear_api_key?:boolean }
export interface MessageAttachment { id:string; name:string; mime:string; path:string; size?:number }
export interface ReplyRef { author:string; preview:string }
export interface MessageReaction { emoji:string; count:number; mine:boolean }
export interface ReplyMeta { memory_hits?:number; knowledge_hits?:number }
export interface ChatMessage { id?:string; role:"user"|"assistant"; content:string; attachments?:MessageAttachment[]; ts?:number; meta?:ReplyMeta; error?:boolean; reply_to?:ReplyRef|null; reactions?:MessageReaction[]; starred?:boolean; read?:boolean }
export interface GroupChat { id:string; name:string; avatar:string; member_ids:string[]; auto_rounds:number; speaking_mode:"sequential"|"random"|"user_selected"|"role_selected"|"moderator"; next_speaker_id?:string|null; shared_memory_enabled:boolean; quieter?:boolean; natural_flow?:boolean }
export interface GroupMessage { id:string; sender_type:"user"|"character"; sender_id?:string; sender_name:string; content:string; attachments?:MessageAttachment[]; ts?:number; reply_to?:ReplyRef|null; reactions?:MessageReaction[]; starred?:boolean; read?:boolean }
export interface Memory { id:string; scope:string; character_id?:string|null; group_id?:string|null; kind:string; content:string; confidence:number; importance:number; created_at:number; updated_at:number; archived?:boolean; source?:string }
export interface ConsolidationReport { merged:number; archived:number; kept:number }
export interface RagConfig { embedding_provider_id:string; embedding_model:string }
export interface SessionPreview { kind:"direct"|"group"; id:string; sender_type:string; sender_name:string; text:string; ts?:number|null }
export interface SessionSearchHit { kind:"direct"|"group"; id:string; snippet:string; count:number }
export interface KnowledgeDocument { id:string; character_id:string; name:string; source_type:string; created_at:number; chunk_count:number }
export interface RetrievalHit { chunk_id:string; document_id:string; document_name:string; text:string; score:number }
export interface StreamChunk { request_id:string; delta:string }
export interface StreamDone { request_id:string; cancelled:boolean }
export interface ProviderTestResult { ok:boolean; message:string; latency_ms:number; model:string }
export interface ContextPreview { estimated_tokens:number; budget:number; summary_used:boolean; kept_messages:number; memory_hits:number; knowledge_hits:number }
export interface DataLocation { dir:string; portable:boolean }
export type ChatMode="direct"|"group"|null;
export interface BranchHead { id:string; label:string; created_at:number; message_count:number }
export interface RelationNode { id:string; name:string; avatar:string }
export interface RelationEdge { a:string; b:string; kind:string; label:string }
export interface RelationGraph { nodes:RelationNode[]; edges:RelationEdge[] }
