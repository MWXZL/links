mod ai;
mod intelligence;
mod migrations;
mod models;
mod secrets;
mod storage;

use ai::{stream_completion, test_connection, AppState};
use intelligence::*;
use models::*;
use storage::*;
use std::collections::{HashMap, HashSet};
use std::fs;
use tauri::{AppHandle, State};

const EXAMPLE_CHARACTERS_JSON:&str=include_str!("../../characters/examples.json");
const EXAMPLE_SEED_MARKER:&str="example_characters_v4.seeded";
const RETIRED_EXAMPLE_IDS:&[&str]=&["example-zhao-tiezui","example-xiaoman"];
fn path(app:&AppHandle,name:&str)->Result<std::path::PathBuf,String>{data_path(app,name)}

fn default_providers()->Vec<AiProvider>{vec![
 AiProvider{id:"deepseek".into(),name:"DeepSeek".into(),api_url:"https://api.deepseek.com/chat/completions".into(),default_model:"deepseek-chat".into(),api_key:String::new(),enabled:true},
 AiProvider{id:"openai".into(),name:"OpenAI".into(),api_url:"https://api.openai.com/v1/chat/completions".into(),default_model:"gpt-4o-mini".into(),api_key:String::new(),enabled:true},
 AiProvider{id:"gemini".into(),name:"Gemini 兼容接口".into(),api_url:"https://generativelanguage.googleapis.com/v1beta/openai/chat/completions".into(),default_model:"gemini-2.0-flash".into(),api_key:String::new(),enabled:true},
 AiProvider{id:"moonshot".into(),name:"Kimi / Moonshot".into(),api_url:"https://api.moonshot.cn/v1/chat/completions".into(),default_model:"moonshot-v1-8k".into(),api_key:String::new(),enabled:true},
 AiProvider{id:"qwen".into(),name:"通义千问 / DashScope".into(),api_url:"https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions".into(),default_model:"qwen-plus".into(),api_key:String::new(),enabled:true},
 AiProvider{id:"siliconflow".into(),name:"SiliconFlow".into(),api_url:"https://api.siliconflow.cn/v1/chat/completions".into(),default_model:"deepseek-ai/DeepSeek-V3".into(),api_key:String::new(),enabled:true},
 AiProvider{id:"custom".into(),name:"自定义兼容接口".into(),api_url:String::new(),default_model:String::new(),api_key:String::new(),enabled:false},
]}

/// 把 provider 列表写回 JSON——key 一律清空，绝不明文落盘（真正的 key 在 secrets 层）。
fn write_providers_json(app:&AppHandle,list:&[AiProvider])->Result<(),String>{
 let sanitized:Vec<AiProvider>=list.iter().map(|p|AiProvider{api_key:String::new(),..p.clone()}).collect();
 write_json(&path(app,"ai_providers.json")?,&sanitized,"AI 接口")
}
fn ensure_providers(app:&AppHandle)->Result<Vec<AiProvider>,String>{
 let p=path(app,"ai_providers.json")?; let mut providers:Vec<AiProvider>=read_json(&p);
 let mut json_dirty=false;
 if providers.is_empty(){providers=default_providers();let legacy=path(app,"deepseek_key.txt")?;if let Ok(key)=fs::read_to_string(&legacy){let key=key.trim();if !key.is_empty(){secrets::set_secret(app,"deepseek",key)?;let _=fs::remove_file(&legacy);}}json_dirty=true;}
 // 迁移：若 JSON 里仍有历史明文 key，移入 secrets 并清空 JSON 字段。
 for prov in providers.iter_mut(){
  if !prov.api_key.trim().is_empty(){secrets::set_secret(app,&prov.id,prov.api_key.trim())?;prov.api_key=String::new();json_dirty=true;}
 }
 if json_dirty{write_providers_json(app,&providers)?;}
 // 从 secrets 层注水 key（内存中使用，不落 JSON）。
 for prov in providers.iter_mut(){if let Some(k)=secrets::get_secret(app,&prov.id){prov.api_key=k;}}
 Ok(providers)
}
fn provider_views(list:Vec<AiProvider>)->Vec<AiProviderView>{list.into_iter().map(|p|AiProviderView{id:p.id,name:p.name,api_url:p.api_url,default_model:p.default_model,enabled:p.enabled,has_api_key:!p.api_key.trim().is_empty()}).collect()}
fn configured_provider(app:&AppHandle,id:&str)->Result<AiProvider,String>{let p=ensure_providers(app)?.into_iter().find(|x|x.id==id).ok_or_else(||format!("找不到 AI 接口：{id}"))?;if !p.enabled{return Err(format!("AI 接口「{}」已停用",p.name));}if p.api_url.trim().is_empty(){return Err(format!("AI 接口「{}」没有配置请求地址",p.name));}if p.api_key.trim().is_empty()&&!p.api_url.contains("localhost")&&!p.api_url.contains("127.0.0.1"){return Err(format!("AI 接口「{}」还没有配置 API Key",p.name));}Ok(p)}

fn ensure_example_character(app:&AppHandle)->Result<(),String>{let marker=path(app,EXAMPLE_SEED_MARKER)?;if marker.exists(){return Ok(());}let p=path(app,"characters.json")?;let mut list:Vec<Character>=read_json(&p);let before=list.len();list.retain(|c|!RETIRED_EXAMPLE_IDS.contains(&c.id.as_str()));let mut changed=list.len()!=before;let examples:Vec<Character>=serde_json::from_str(EXAMPLE_CHARACTERS_JSON).map_err(|e|format!("读取示例角色失败: {e}"))?;for ex in examples{if !list.iter().any(|c|c.id==ex.id){list.push(ex);changed=true;}}if changed{write_json(&p,&list,"角色")?;}for legacy in ["example_characters_v2.seeded","example_characters_v3.seeded"]{let legacy_path=path(app,legacy)?;if legacy_path.exists(){let _=fs::remove_file(legacy_path);}}fs::write(marker,"seeded once").map_err(|e|format!("写入示例标记失败: {e}"))}
fn read_characters(app:&AppHandle)->Result<Vec<Character>,String>{ensure_example_character(app)?;Ok(read_json(&path(app,"characters.json")?))}
fn write_characters(app:&AppHandle,v:&[Character])->Result<(),String>{write_json(&path(app,"characters.json")?,v,"角色")}
fn load_character(app:&AppHandle,id:&str)->Result<Character,String>{read_characters(app)?.into_iter().find(|c|c.id==id).ok_or_else(||format!("找不到角色：{id}"))}

#[tauri::command] fn list_characters(app:AppHandle)->Result<Vec<Character>,String>{read_characters(&app)}
#[tauri::command] fn save_character(app:AppHandle,mut character:Character)->Result<Vec<Character>,String>{
 if character.name.trim().is_empty(){return Err("角色名称不能为空".into());}if character.provider_id.trim().is_empty(){character.provider_id=default_provider_id();}if character.model.trim().is_empty(){character.model=configured_provider(&app,&character.provider_id).map(|p|p.default_model).unwrap_or_default();}character.temperature=character.temperature.clamp(0.0,2.0);character.memory_strength=character.memory_strength.clamp(0.0,1.0);character.context_budget=character.context_budget.clamp(1000,128000);
 let mut list=read_characters(&app)?;if let Some(x)=list.iter_mut().find(|x|x.id==character.id){*x=character}else{list.push(character)}write_characters(&app,&list)?;Ok(list)
}
#[tauri::command] fn delete_character(app:AppHandle,id:String)->Result<Vec<Character>,String>{let mut list=read_characters(&app)?;list.retain(|c|c.id!=id);write_characters(&app,&list)?;let cp=path(&app,"conversations.json")?;let mut conv:HashMap<String,Vec<ChatMessage>>=read_json(&cp);conv.remove(&id);write_json(&cp,&conv,"对话")?;Ok(list)}

#[tauri::command] fn list_providers(app:AppHandle)->Result<Vec<AiProviderView>,String>{Ok(provider_views(ensure_providers(&app)?))}
fn merged_provider(app:&AppHandle,u:&AiProviderUpdate)->Result<AiProvider,String>{let old=ensure_providers(app)?.into_iter().find(|p|p.id==u.id);let key=if u.clear_api_key{String::new()}else if !u.api_key.trim().is_empty(){u.api_key.trim().into()}else{old.map(|x|x.api_key).unwrap_or_default()};Ok(AiProvider{id:u.id.clone(),name:u.name.trim().into(),api_url:u.api_url.trim().into(),default_model:u.default_model.trim().into(),api_key:key,enabled:u.enabled})}
#[tauri::command] fn save_providers(app:AppHandle,providers:Vec<AiProviderUpdate>)->Result<Vec<AiProviderView>,String>{let mut ids=HashSet::new();let mut out=Vec::new();for u in providers{if u.id.trim().is_empty()||u.name.trim().is_empty(){return Err("接口 ID 和名称不能为空".into());}if !ids.insert(u.id.clone()){return Err(format!("接口 ID 重复：{}",u.id));}let p=merged_provider(&app,&u)?;
 // key 写入 secrets 层：清除勾选或空 key → 删除；否则写入。JSON 恒不含 key。
 if u.clear_api_key||p.api_key.trim().is_empty(){secrets::delete_secret(&app,&p.id)?;}else{secrets::set_secret(&app,&p.id,p.api_key.trim())?;}
 out.push(p);}
 write_providers_json(&app,&out)?;Ok(provider_views(out))}
#[tauri::command] fn has_any_provider(app:AppHandle)->Result<bool,String>{Ok(ensure_providers(&app)?.iter().any(|p|p.enabled&&!p.api_url.trim().is_empty()&&(!p.api_key.trim().is_empty()||p.api_url.contains("localhost")||p.api_url.contains("127.0.0.1"))))}
#[tauri::command] async fn test_provider(app:AppHandle,provider:AiProviderUpdate)->Result<ProviderTestResult,String>{let p=merged_provider(&app,&provider)?;if p.api_url.is_empty(){return Err("请先填写请求地址".into());}if p.default_model.is_empty(){return Err("请先填写模型名".into());}if p.api_key.is_empty()&&!p.api_url.contains("localhost")&&!p.api_url.contains("127.0.0.1"){return Err("请先填写 API Key".into());}test_connection(&p,&p.default_model).await}

#[tauri::command] fn load_conversation(app:AppHandle,character_id:String)->Vec<ChatMessage>{read_json::<HashMap<String,Vec<ChatMessage>>>(&path(&app,"conversations.json").unwrap_or_default()).remove(&character_id).unwrap_or_default()}
#[tauri::command] fn save_conversation(app:AppHandle,character_id:String,history:Vec<ChatMessage>)->Result<(),String>{let p=path(&app,"conversations.json")?;let mut all:HashMap<String,Vec<ChatMessage>>=read_json(&p);all.insert(character_id,history);write_json(&p,&all,"对话")}
#[tauri::command] fn clear_conversation(app:AppHandle,character_id:String)->Result<(),String>{let p=path(&app,"conversations.json")?;let mut all:HashMap<String,Vec<ChatMessage>>=read_json(&p);all.remove(&character_id);write_json(&p,&all,"对话")}
#[tauri::command] fn export_conversation(app:AppHandle,_character_id:String,character_name:String,history:Vec<ChatMessage>)->Result<String,String>{let dir=config_dir(&app)?.join("exports");fs::create_dir_all(&dir).map_err(|e|e.to_string())?;let file=dir.join(format!("{}-{}.md",safe_name(&character_name),now()));let mut text=format!("# 与 {character_name} 的对话\n\n");for m in history{text.push_str(&format!("## {}\n\n{}\n\n",if m.role=="user"{"我"}else{&character_name},m.content));}fs::write(&file,text).map_err(|e|format!("导出失败: {e}"))?;Ok(file.to_string_lossy().into())}
fn safe_name(s:&str)->String{s.chars().map(|c|if "\\/:*?\"<>|".contains(c){'_'}else{c}).collect()}

#[tauri::command] fn list_groups(app:AppHandle)->Result<Vec<GroupChat>,String>{Ok(read_json(&path(&app,"groups.json")?))}
#[tauri::command] fn save_group(app:AppHandle,mut group:GroupChat)->Result<Vec<GroupChat>,String>{if group.name.trim().is_empty(){return Err("群名不能为空".into());}group.member_ids.dedup();if group.member_ids.len()<2{return Err("群聊至少需要两个角色".into());}let valid:HashSet<_>=read_characters(&app)?.into_iter().map(|c|c.id).collect();if group.member_ids.iter().any(|id|!valid.contains(id)){return Err("群成员包含不存在的角色".into());}if !["sequential","random","user_selected","role_selected","moderator"].contains(&group.speaking_mode.as_str()){group.speaking_mode="sequential".into();}group.auto_rounds=group.auto_rounds.clamp(1,3);let p=path(&app,"groups.json")?;let mut list:Vec<GroupChat>=read_json(&p);if let Some(x)=list.iter_mut().find(|x|x.id==group.id){*x=group}else{list.push(group)}write_json(&p,&list,"群聊")?;Ok(list)}
#[tauri::command] fn delete_group(app:AppHandle,id:String)->Result<Vec<GroupChat>,String>{let p=path(&app,"groups.json")?;let mut list:Vec<GroupChat>=read_json(&p);list.retain(|g|g.id!=id);write_json(&p,&list,"群聊")?;let hp=path(&app,"group_conversations.json")?;let mut h:HashMap<String,Vec<GroupMessage>>=read_json(&hp);h.remove(&id);write_json(&hp,&h,"群聊对话")?;Ok(list)}
#[tauri::command] fn load_group_conversation(app:AppHandle,group_id:String)->Result<Vec<GroupMessage>,String>{Ok(read_json::<HashMap<String,Vec<GroupMessage>>>(&path(&app,"group_conversations.json")?).remove(&group_id).unwrap_or_default())}
#[tauri::command] fn save_group_conversation(app:AppHandle,group_id:String,history:Vec<GroupMessage>)->Result<(),String>{let p=path(&app,"group_conversations.json")?;let mut h:HashMap<String,Vec<GroupMessage>>=read_json(&p);h.insert(group_id,history);write_json(&p,&h,"群聊对话")}
#[tauri::command] fn clear_group_conversation(app:AppHandle,group_id:String)->Result<(),String>{let p=path(&app,"group_conversations.json")?;let mut h:HashMap<String,Vec<GroupMessage>>=read_json(&p);h.remove(&group_id);write_json(&p,&h,"群聊对话")}
#[tauri::command] fn export_group_conversation(app:AppHandle,group_name:String,history:Vec<GroupMessage>)->Result<String,String>{let dir=config_dir(&app)?.join("exports");fs::create_dir_all(&dir).map_err(|e|e.to_string())?;let file=dir.join(format!("{}-{}.md",safe_name(&group_name),now()));let mut text=format!("# 群聊：{group_name}\n\n");for m in history{text.push_str(&format!("## {}\n\n{}\n\n",m.sender_name,m.content));}fs::write(&file,text).map_err(|e|format!("导出失败: {e}"))?;Ok(file.to_string_lossy().into())}

fn read_memories(app:&AppHandle)->Result<Vec<Memory>,String>{Ok(read_json(&path(app,"memories.json")?))}
fn save_memories(app:&AppHandle,v:&[Memory])->Result<(),String>{write_json(&path(app,"memories.json")?,v,"长期记忆")}
#[tauri::command] fn list_memories(app:AppHandle,character_id:Option<String>,group_id:Option<String>)->Result<Vec<Memory>,String>{let mut v=read_memories(&app)?;v.retain(|m|character_id.as_ref().map(|id|m.character_id.as_ref()==Some(id)).unwrap_or(true)&&group_id.as_ref().map(|id|m.group_id.as_ref()==Some(id)).unwrap_or(true));v.sort_by(|a,b|b.importance.partial_cmp(&a.importance).unwrap_or(std::cmp::Ordering::Equal));Ok(v)}
#[tauri::command] fn save_memory(app:AppHandle,mut memory:Memory)->Result<Vec<Memory>,String>{if memory.content.trim().is_empty(){return Err("记忆内容不能为空".into());}let mut v=read_memories(&app)?;memory.confidence=memory.confidence.clamp(0.0,1.0);memory.importance=memory.importance.clamp(0.0,1.0);memory.updated_at=now();if memory.created_at==0{memory.created_at=memory.updated_at;}if let Some(x)=v.iter_mut().find(|x|x.id==memory.id){*x=memory}else if !dedupe_memories(&v,&memory.content){v.push(memory)}save_memories(&app,&v)?;Ok(v)}
#[tauri::command] fn delete_memory(app:AppHandle,id:String)->Result<Vec<Memory>,String>{let mut v=read_memories(&app)?;v.retain(|m|m.id!=id);save_memories(&app,&v)?;Ok(v)}
fn maybe_capture_memory(app:&AppHandle,character_id:&str,group_id:Option<&str>,text:&str)->Result<(),String>{let mut all=read_memories(app)?;for(kind,content)in extract_memory_candidates(text){let scope=if group_id.is_some(){"group_shared"}else{"character_private"};if !dedupe_memories(&all,&content){all.push(Memory{id:format!("mem-{}-{}",now(),all.len()),scope:scope.into(),character_id:if group_id.is_none(){Some(character_id.into())}else{None},group_id:group_id.map(str::to_string),kind,content,confidence:0.8,importance:0.6,created_at:now(),updated_at:now()});}}save_memories(app,&all)}
fn memory_context(app:&AppHandle,character:&Character,group_id:Option<&str>)->String{if !character.memory_enabled{return String::new();}let mut v=read_memories(app).unwrap_or_default();v.retain(|m|m.character_id.as_deref()==Some(&character.id)||group_id.is_some()&&m.group_id.as_deref()==group_id);v.sort_by(|a,b|(b.importance*b.confidence).partial_cmp(&(a.importance*a.confidence)).unwrap_or(std::cmp::Ordering::Equal));v.truncate(((character.memory_strength*8.0).ceil()as usize).max(1));if v.is_empty(){String::new()}else{format!("\n\n【长期记忆】\n{}",v.iter().map(|m|format!("- [{}] {}",m.kind,m.content)).collect::<Vec<_>>().join("\n"))}}

fn read_docs(app:&AppHandle)->Result<Vec<KnowledgeDocument>,String>{Ok(read_json(&path(app,"knowledge_documents.json")?))}
fn read_chunks(app:&AppHandle)->Result<Vec<KnowledgeChunk>,String>{Ok(read_json(&path(app,"knowledge_chunks.json")?))}
#[tauri::command] fn list_knowledge_documents(app:AppHandle,character_id:String)->Result<Vec<KnowledgeDocument>,String>{Ok(read_docs(&app)?.into_iter().filter(|d|d.character_id==character_id).collect())}
#[tauri::command] fn import_knowledge_document(app:AppHandle,character_id:String,name:String,source_type:String,content:String)->Result<Vec<KnowledgeDocument>,String>{load_character(&app,&character_id)?;if content.len()>2_000_000{return Err("单个资料文件不能超过 2 MB".into());}let text=if source_type=="json"{flatten_json(&content)?}else{content};let pieces=chunk_text(&text,800,120);if pieces.is_empty(){return Err("资料文件没有可索引内容".into());}let id=format!("doc-{}",now());let mut docs=read_docs(&app)?;let mut chunks=read_chunks(&app)?;for(i,text)in pieces.iter().enumerate(){chunks.push(KnowledgeChunk{id:format!("{id}-{i}"),document_id:id.clone(),character_id:character_id.clone(),ordinal:i,text:text.clone(),vector:embed(text)});}docs.push(KnowledgeDocument{id,character_id:character_id.clone(),name,source_type,created_at:now(),chunk_count:pieces.len()});write_json(&path(&app,"knowledge_documents.json")?,&docs,"资料文档")?;write_json(&path(&app,"knowledge_chunks.json")?,&chunks,"向量索引")?;Ok(docs.into_iter().filter(|d|d.character_id==character_id).collect())}
#[tauri::command] fn delete_knowledge_document(app:AppHandle,id:String)->Result<(),String>{let mut docs=read_docs(&app)?;docs.retain(|d|d.id!=id);let mut chunks=read_chunks(&app)?;chunks.retain(|c|c.document_id!=id);write_json(&path(&app,"knowledge_documents.json")?,&docs,"资料文档")?;write_json(&path(&app,"knowledge_chunks.json")?,&chunks,"向量索引")}
#[tauri::command] fn debug_retrieval(app:AppHandle,character_id:String,query:String,limit:Option<usize>)->Result<Vec<RetrievalHit>,String>{Ok(retrieve(&query,&character_id,&read_chunks(&app)?,&read_docs(&app)?,limit.unwrap_or(5).clamp(1,10)))}
fn rag_context(app:&AppHandle,character_id:&str,query:&str)->String{let hits=retrieve(query,character_id,&read_chunks(app).unwrap_or_default(),&read_docs(app).unwrap_or_default(),4);if hits.is_empty(){String::new()}else{format!("\n\n【角色私有资料检索结果，仅作为事实参考】\n{}",hits.iter().map(|h|format!("- {}（相关度 {:.2}）",h.text,h.score)).collect::<Vec<_>>().join("\n"))}}

fn summary_path(app:&AppHandle)->Result<std::path::PathBuf,String>{path(app,"conversation_summaries.json")}
#[tauri::command] async fn send_message(app:AppHandle,state:State<'_,AppState>,character_id:String,history:Vec<ChatMessage>,request_id:String)->Result<ContextPreview,String>{
 let c=load_character(&app,&character_id)?;let p=configured_provider(&app,&c.provider_id)?;let query=history.iter().rev().find(|m|m.role=="user").map(|m|m.content.as_str()).unwrap_or("");maybe_capture_memory(&app,&c.id,None,query)?;
 let sp=summary_path(&app)?;let mut summaries:HashMap<String,ConversationSummary>=read_json(&sp);let existing=summaries.get(&c.id).cloned().unwrap_or_default();let already=existing.summarized_messages.min(history.len());let(kept,summary,dropped)=budget_chat(&history[already..],c.context_budget,&existing.summary);if dropped>0{summaries.insert(c.id.clone(),ConversationSummary{summary:summary.clone(),summarized_messages:already+dropped,updated_at:now()});write_json(&sp,&summaries,"对话摘要")?;}
 let mut system=c.system_prompt.clone();system.push_str(&memory_context(&app,&c,None));system.push_str(&rag_context(&app,&c.id,query));if !summary.is_empty(){system.push_str(&format!("\n\n【较早对话摘要】\n{summary}"));}
 let mut messages=vec![serde_json::json!({"role":"system","content":system})];messages.extend(kept.iter().map(|m|serde_json::json!({"role":m.role,"content":m.content})));stream_completion(&app,&state,&p,&c.model,c.temperature,messages,&request_id).await?;Ok(ContextPreview{estimated_tokens:kept.iter().map(|m|estimate_tokens(&m.content)).sum(),budget:c.context_budget,summary_used:!summary.is_empty(),kept_messages:kept.len()})
}

#[tauri::command] async fn send_group_message(app:AppHandle,state:State<'_,AppState>,group_id:String,speaker_id:String,history:Vec<GroupMessage>,request_id:String)->Result<(),String>{
 let g:GroupChat=read_json::<Vec<GroupChat>>(&path(&app,"groups.json")?).into_iter().find(|g|g.id==group_id).ok_or("找不到群聊")?;if !g.member_ids.contains(&speaker_id){return Err("该角色不在群聊中".into());}let c=load_character(&app,&speaker_id)?;let p=configured_provider(&app,&c.provider_id)?;let query=history.last().map(|m|m.content.as_str()).unwrap_or("");if let Some(u)=history.iter().rev().find(|m|m.sender_type=="user"){maybe_capture_memory(&app,&c.id,if g.shared_memory_enabled{Some(&g.id)}else{None},&u.content)?;}
 let chars=read_characters(&app)?;let members=g.member_ids.iter().filter_map(|id|chars.iter().find(|c|&c.id==id)).map(|c|c.name.clone()).collect::<Vec<_>>().join("、");let recent=history.iter().rev().filter(|m|m.sender_type=="character").take(4).map(|m|m.content.clone()).collect::<Vec<_>>();
 let summaries_path=path(&app,"group_summaries.json")?;let mut summaries:HashMap<String,ConversationSummary>=read_json(&summaries_path);let summary_key=format!("{}:{}",g.id,c.id);let existing=summaries.get(&summary_key).cloned().unwrap_or_default();let already=existing.summarized_messages.min(history.len());let(kept,summary,dropped)=budget_group(&history[already..],c.context_budget,&existing.summary);if dropped>0{summaries.insert(summary_key,ConversationSummary{summary:summary.clone(),summarized_messages:already+dropped,updated_at:now()});write_json(&summaries_path,&summaries,"群聊摘要")?;}let transcript=group_transcript(&kept,c.context_budget.saturating_sub(1200));
 let system=format!("{}\n\n你正在群聊「{}」中扮演 {}。群成员：{}。只以自己的身份自然回应人类或其他角色，不要替其他成员说话。若无需回应，可以简短说‘（保持沉默）’。优先回应 @点名，避免复述最近发言，不要连续使用相同句式。{}{}{}\n\n最近回复（严禁照抄）：\n{}",c.system_prompt,g.name,c.name,members,memory_context(&app,&c,Some(&g.id)),rag_context(&app,&c.id,query),if summary.is_empty(){String::new()}else{format!("\n\n【较早群聊摘要】\n{summary}")},recent.join("\n"));
 let messages=vec![serde_json::json!({"role":"system","content":system}),serde_json::json!({"role":"user","content":format!("群聊记录：\n{transcript}\n\n现在轮到你发言。你可以用 @角色名 建议下一位发言者。")})];let output=stream_completion(&app,&state,&p,&c.model,c.temperature,messages,&request_id).await?;if is_repetitive(&output,&recent){return Err("检测到回复与近期内容高度重复，已停止后续轮次；请点击继续重试".into());}Ok(())
}

#[tauri::command] fn plan_group_speakers(app:AppHandle,group_id:String,history:Vec<GroupMessage>,rounds:u8)->Result<Vec<String>,String>{let g=read_json::<Vec<GroupChat>>(&path(&app,"groups.json")?).into_iter().find(|g|g.id==group_id).ok_or("找不到群聊")?;let chars=read_characters(&app)?;let members=g.member_ids.iter().filter_map(|id|chars.iter().find(|c|&c.id==id).map(|c|(id.clone(),c.name.clone()))).collect::<Vec<_>>();if members.len()<2{return Err("群聊至少需要两个有效角色".into());}let last=history.last().map(|m|m.content.as_str()).unwrap_or("");let count=rounds.clamp(1,3)as usize;let mut out=Vec::new();match g.speaking_mode.as_str(){
 "user_selected"=>{if let Some(id)=g.next_speaker_id.filter(|id|g.member_ids.contains(id)){out.push(id)}else{out.push(g.member_ids[0].clone())}},
 "role_selected"=>{if let Some(id)=mentioned_member(last,&members){out.push(id)}else{out.extend(g.member_ids.iter().take(count*members.len()).cloned())}},
 "moderator"=>{if let Some(id)=mentioned_member(last,&members){out.push(id)}else{let idx=(now()as usize+history.len())%members.len();out.push(members[idx].0.clone())}},
 "random"=>{for r in 0..count{let mut ids=g.member_ids.clone();let len=ids.len();ids.rotate_left((now()as usize+r+history.len())%len);out.extend(ids)}},
 _=>for _ in 0..count{out.extend(g.member_ids.clone())}
 }Ok(out)}
#[tauri::command] fn cancel_request(state:State<'_,AppState>,request_id:String)->bool{state.cancel(&request_id)}
#[tauri::command] fn data_location(app:AppHandle)->Result<DataLocation,String>{let(dir,portable)=storage::data_location(&app)?;Ok(DataLocation{dir,portable})}
#[tauri::command] fn data_version()->u32{migrations::CURRENT_DATA_VERSION}

#[cfg_attr(mobile,tauri::mobile_entry_point)]
pub fn run(){tauri::Builder::default().manage(AppState::default()).plugin(tauri_plugin_opener::init()).setup(|app|{let h=app.handle().clone();if let Err(e)=migrations::run_migrations(&h){eprintln!("数据迁移失败: {e}");}Ok(())}).invoke_handler(tauri::generate_handler![list_characters,save_character,delete_character,list_providers,save_providers,has_any_provider,test_provider,load_conversation,save_conversation,clear_conversation,export_conversation,list_groups,save_group,delete_group,load_group_conversation,save_group_conversation,clear_group_conversation,export_group_conversation,list_memories,save_memory,delete_memory,list_knowledge_documents,import_knowledge_document,delete_knowledge_document,debug_retrieval,send_message,send_group_message,plan_group_speakers,cancel_request,data_location,data_version]).run(tauri::generate_context!()).expect("error while running tauri application");}

#[cfg(test)]mod tests{use super::*;#[test]fn legacy_character_defaults(){let v=serde_json::json!({"id":"x","name":"x","avatar":"x","greeting":"","model":"m","temperature":1.0,"system_prompt":"x"});let c:Character=serde_json::from_value(v).unwrap();assert_eq!(c.provider_id,"deepseek");assert!(c.memory_enabled);}#[test]fn presets(){let ids:HashSet<_>=default_providers().into_iter().map(|p|p.id).collect();for id in ["deepseek","openai","gemini","moonshot","qwen","siliconflow","custom"]{assert!(ids.contains(id));}}}




