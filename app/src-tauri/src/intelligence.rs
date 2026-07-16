use crate::models::{ChatMessage, GroupMessage, KnowledgeChunk, KnowledgeDocument, Memory, RetrievalHit};
use std::collections::{HashMap, HashSet};

pub fn estimate_tokens(text: &str) -> usize {
    tiktoken_rs::cl100k_base().map(|bpe| bpe.encode_with_special_tokens(text).len()).unwrap_or_else(|_| text.chars().count())
}

pub fn summarize_chat(messages: &[ChatMessage], max_chars: usize) -> String {
    let mut facts = Vec::new();
    for m in messages {
        let label = if m.role == "user" { "用户" } else { "角色" };
        let compact = m.content.split_whitespace().collect::<Vec<_>>().join(" ");
        if !compact.is_empty() { facts.push(format!("{label}: {compact}")); }
    }
    let joined = facts.join("；");
    if joined.chars().count() <= max_chars { joined } else { joined.chars().take(max_chars).collect::<String>() + "…" }
}

pub fn budget_chat(history: &[ChatMessage], budget: usize, prior_summary: &str) -> (Vec<ChatMessage>, String, usize) {
    let reserve = budget.min(1200);
    let target = budget.saturating_sub(reserve).max(300);
    let mut used = estimate_tokens(prior_summary);
    let mut kept = Vec::new();
    for message in history.iter().rev() {
        let cost = estimate_tokens(&message.content) + 6;
        if used + cost > target && !kept.is_empty() { break; }
        used += cost; kept.push(message.clone());
    }
    kept.reverse();
    let dropped = history.len().saturating_sub(kept.len());
    let summary = if dropped > 0 {
        let fresh = summarize_chat(&history[..dropped], 1800);
        if prior_summary.trim().is_empty() { fresh } else { format!("{prior_summary}；{fresh}") }
    } else { prior_summary.to_string() };
    (kept, summary, dropped)
}

pub fn group_transcript(history: &[GroupMessage], max_tokens: usize) -> String {
    let mut lines = Vec::new(); let mut used = 0;
    for m in history.iter().rev() {
        let line = format!("{}：{}", m.sender_name, m.content);
        let cost = estimate_tokens(&line);
        if used + cost > max_tokens && !lines.is_empty() { break; }
        used += cost; lines.push(line);
    }
    lines.reverse(); lines.join("\n")
}

pub fn extract_memory_candidates(text: &str) -> Vec<(String, String)> {
    let trimmed = text.trim(); if trimmed.len() < 3 { return vec![]; }
    let rules = [
        ("我叫", "user_fact"), ("我的名字是", "user_fact"), ("我是", "user_fact"),
        ("我喜欢", "preference"), ("我爱", "preference"), ("我不喜欢", "preference"),
        ("请记住", "event"), ("记住", "event"), ("我们", "relationship"), ("老梗", "running_joke")
    ];
    let mut out = Vec::new();
    for (needle, kind) in rules { if trimmed.contains(needle) { out.push((kind.into(), trimmed.chars().take(240).collect())); break; } }
    out
}

pub fn dedupe_memories(existing: &[Memory], content: &str) -> bool {
    let normalized = normalize(content);
    existing.iter().any(|m| similarity(&normalize(&m.content), &normalized) > 0.82)
}

fn normalize(text: &str) -> String { text.to_lowercase().chars().filter(|c| !c.is_whitespace() && !"，。！？,.!?;；：:".contains(*c)).collect() }
fn grams(text: &str) -> HashSet<String> {
    let chars: Vec<char> = text.chars().collect();
    if chars.len() < 2 { return [text.to_string()].into_iter().collect(); }
    chars.windows(2).map(|w| w.iter().collect()).collect()
}
fn similarity(a: &str, b: &str) -> f32 {
    if a == b { return 1.0; }
    let ga=grams(a); let gb=grams(b); let intersection=ga.intersection(&gb).count(); let union=ga.union(&gb).count();
    if union==0 {0.0} else {intersection as f32/union as f32}
}

pub fn is_repetitive(candidate: &str, recent: &[String]) -> bool {
    let c=normalize(candidate); recent.iter().any(|r| similarity(&c, &normalize(r)) > 0.76)
}

pub fn chunk_text(text: &str, chunk_chars: usize, overlap: usize) -> Vec<String> {
    let chars: Vec<char> = text.chars().collect(); if chars.is_empty() { return vec![]; }
    let mut chunks=Vec::new(); let mut start=0;
    while start < chars.len() {
        let end=(start+chunk_chars).min(chars.len());
        let chunk: String=chars[start..end].iter().collect();
        if !chunk.trim().is_empty() { chunks.push(chunk.trim().to_string()); }
        if end==chars.len(){break;} start=end.saturating_sub(overlap.min(chunk_chars/2));
    }
    chunks
}

pub fn flatten_json(input: &str) -> Result<String, String> {
    fn walk(value:&serde_json::Value, prefix:&str, out:&mut Vec<String>) {
        match value {
            serde_json::Value::Object(map)=>for(k,v) in map { walk(v,&format!("{}{k}.",prefix),out); },
            serde_json::Value::Array(list)=>for (i,v) in list.iter().enumerate(){walk(v,&format!("{}{i}.",prefix),out);},
            serde_json::Value::Null=>{}, other=>out.push(format!("{} {}",prefix.trim_end_matches('.'),other))
        }
    }
    let value:serde_json::Value=serde_json::from_str(input).map_err(|e|format!("JSON 解析失败: {e}"))?;
    let mut out=Vec::new(); walk(&value,"",&mut out); Ok(out.join("\n"))
}

pub fn embed(text: &str) -> HashMap<String,f32> {
    let mut v=HashMap::new(); let normalized=text.to_lowercase(); let chars:Vec<char>=normalized.chars().filter(|c|!c.is_whitespace()).collect();
    for w in chars.windows(2) { let token:String=w.iter().collect(); *v.entry(token).or_insert(0.0)+=1.0; }
    for word in normalized.split(|c:char|!c.is_alphanumeric()).filter(|s|s.len()>1) { *v.entry(format!("w:{word}")).or_insert(0.0)+=1.5; }
    let norm=v.values().map(|x|x*x).sum::<f32>().sqrt(); if norm>0.0 { for x in v.values_mut(){*x/=norm;} } v
}

pub fn cosine(a:&HashMap<String,f32>, b:&HashMap<String,f32>)->f32 { if a.len()<b.len(){a.iter().map(|(k,v)|v*b.get(k).unwrap_or(&0.0)).sum()}else{b.iter().map(|(k,v)|v*a.get(k).unwrap_or(&0.0)).sum()} }

pub fn retrieve(query:&str, character_id:&str, chunks:&[KnowledgeChunk], docs:&[KnowledgeDocument], limit:usize)->Vec<RetrievalHit>{
    let q=embed(query); let names:HashMap<_,_>=docs.iter().map(|d|(d.id.clone(),d.name.clone())).collect();
    let mut hits:Vec<_>=chunks.iter().filter(|c|c.character_id==character_id).map(|c|RetrievalHit{chunk_id:c.id.clone(),document_id:c.document_id.clone(),document_name:names.get(&c.document_id).cloned().unwrap_or_default(),text:c.text.clone(),score:cosine(&q,&c.vector)}).filter(|h|h.score>0.03).collect();
    hits.sort_by(|a,b|b.score.partial_cmp(&a.score).unwrap_or(std::cmp::Ordering::Equal)); hits.truncate(limit); hits
}

pub fn mentioned_member(text:&str, members:&[(String,String)])->Option<String>{ members.iter().find(|(_,name)|text.contains(&format!("@{name}"))||text.contains(&format!("＠{name}"))).map(|(id,_)|id.clone()) }

#[cfg(test)]
mod tests { use super::*;
 #[test] fn budget_keeps_recent_and_summarizes_old(){let h=(0..20).map(|i|ChatMessage{role:"user".into(),content:format!("message-{i} {}","x".repeat(50)),ts:None}).collect::<Vec<_>>();let(k,s,d)=budget_chat(&h,120,"");assert!(d>0);assert!(!s.is_empty());assert_eq!(k.last().unwrap().content,h.last().unwrap().content);}
 #[test] fn memory_extract_and_dedupe(){let c=extract_memory_candidates("我喜欢红茶");assert_eq!(c[0].0,"preference");}
 #[test] fn local_embedding_retrieves_relevant_chunk(){let docs=vec![KnowledgeDocument{id:"d".into(),character_id:"c".into(),name:"资料".into(),source_type:"txt".into(),created_at:0,chunk_count:1}];let chunks=vec![KnowledgeChunk{id:"x".into(),document_id:"d".into(),character_id:"c".into(),ordinal:0,text:"红茶产自茶叶".into(),vector:embed("红茶产自茶叶")}];assert_eq!(retrieve("红茶", "c", &chunks,&docs,3).len(),1);}
 #[test] fn json_flattening_works(){assert!(flatten_json(r#"{"name":"Alice"}"#).unwrap().contains("Alice"));}
 #[test] fn mention_detects_at_name(){let m=vec![("a".to_string(),"Lois".to_string()),("b".to_string(),"Brian".to_string())];assert_eq!(mentioned_member("@Brian 你说呢",&m),Some("b".into()));assert_eq!(mentioned_member("＠Lois 同意吗",&m),Some("a".into()));assert_eq!(mentioned_member("大家好",&m),None);}
 #[test] fn repetition_flags_near_duplicate(){let recent=vec!["我今天去钓鱼了很开心".to_string()];assert!(is_repetitive("我今天去钓鱼了，很开心",&recent));assert!(!is_repetitive("完全不同的另一句话题",&recent));}
 #[test] fn dedupe_catches_similar_memory(){let mem=vec![Memory{id:"m".into(),scope:"character_private".into(),character_id:Some("c".into()),group_id:None,kind:"preference".into(),content:"用户喜欢红茶".into(),confidence:0.8,importance:0.6,created_at:0,updated_at:0}];assert!(dedupe_memories(&mem,"用户喜欢红茶"));assert!(!dedupe_memories(&mem,"用户住在北京"));}
 #[test] fn chunk_text_overlaps_and_covers(){let text:String=(0..2000).map(|i|char::from_u32(0x4e00+(i%100) as u32).unwrap()).collect();let chunks=chunk_text(&text,800,120);assert!(chunks.len()>=3);assert!(chunks.iter().all(|c|c.chars().count()<=800));}
 #[test] fn group_transcript_respects_budget(){let h:Vec<GroupMessage>=(0..30).map(|i|GroupMessage{id:format!("g{i}"),sender_type:"character".into(),sender_id:Some("c".into()),sender_name:"角色".into(),content:format!("第{i}句话内容比较长一点用来占用预算"),ts:None}).collect();let t=group_transcript(&h,80);assert!(!t.is_empty());assert!(t.contains(&format!("第{}句",29)));assert!(estimate_tokens(&t)<=200);}
}

pub fn summarize_group(messages: &[GroupMessage], max_chars: usize) -> String {
    let joined = messages.iter().map(|m| format!("{}: {}", m.sender_name, m.content.split_whitespace().collect::<Vec<_>>().join(" "))).collect::<Vec<_>>().join("；");
    if joined.chars().count() <= max_chars { joined } else { joined.chars().take(max_chars).collect::<String>() + "…" }
}

pub fn budget_group(history: &[GroupMessage], budget: usize, prior_summary: &str) -> (Vec<GroupMessage>, String, usize) {
    let target = budget.saturating_sub(budget.min(1200)).max(300);
    let mut used = estimate_tokens(prior_summary); let mut kept = Vec::new();
    for message in history.iter().rev() {
        let cost = estimate_tokens(&message.content) + estimate_tokens(&message.sender_name) + 6;
        if used + cost > target && !kept.is_empty() { break; }
        used += cost; kept.push(message.clone());
    }
    kept.reverse(); let dropped = history.len().saturating_sub(kept.len());
    let summary = if dropped > 0 { let fresh=summarize_group(&history[..dropped],1800); if prior_summary.is_empty(){fresh}else{format!("{prior_summary}；{fresh}")} } else { prior_summary.to_string() };
    (kept,summary,dropped)
}
