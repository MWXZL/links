use crate::models::{AiProvider, ProviderTestResult, StreamChunk, StreamDone};
use futures_util::StreamExt;
use std::collections::HashMap;
use std::sync::{Arc, atomic::{AtomicBool, Ordering}, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

#[derive(Default)]
pub struct AppState { pub cancellations: Mutex<HashMap<String, Arc<AtomicBool>>> }

impl AppState {
    fn begin(&self, id:&str)->Arc<AtomicBool>{
        let mut cancellations=self.cancellations.lock().unwrap();
        cancellations.entry(id.into()).or_insert_with(||Arc::new(AtomicBool::new(false))).clone()
    }
    fn finish(&self,id:&str){self.cancellations.lock().unwrap().remove(id);}
    pub fn cancel(&self,id:&str)->bool{
        let mut cancellations=self.cancellations.lock().unwrap();
        let flag=cancellations.entry(id.into()).or_insert_with(||Arc::new(AtomicBool::new(false)));
        flag.store(true,Ordering::SeqCst);
        true
    }
}

fn friendly_status(status:reqwest::StatusCode, body:&str, provider:&str)->String{
    let detail: String=body.chars().take(400).collect();
    match status.as_u16(){
        401|403=>format!("{provider} 鉴权失败，请检查 API Key。{detail}"),
        404=>format!("{provider} 地址或模型不存在，请检查请求 URL 和模型名。{detail}"),
        402=>format!("{provider} 余额不足或需要付费。{detail}"),
        429=>format!("{provider} 请求过于频繁或额度已用尽，请稍后重试。{detail}"),
        400=>format!("{provider} 拒绝了请求，请检查模型名与接口兼容性。{detail}"),
        500..=599=>format!("{provider} 服务暂时不可用（{status}），请稍后重试。{detail}"),
        _=>format!("{provider} 返回错误 {status}: {detail}")
    }
}

fn request_builder(client:&reqwest::Client, provider:&AiProvider, body:&serde_json::Value)->reqwest::RequestBuilder{
    let mut request=client.post(&provider.api_url).header("Content-Type","application/json").json(body);
    if !provider.api_key.trim().is_empty(){request=request.header("Authorization",format!("Bearer {}",provider.api_key));} request
}

fn is_loopback_url(url: &str) -> bool {
    let lower = url.to_ascii_lowercase();
    lower.contains("://127.0.0.1")
        || lower.contains("://localhost")
        || lower.contains("://[::1]")
        || lower.contains("://0.0.0.0")
}

fn build_http_client(connect_secs: u64, timeout_secs: u64, api_url: &str) -> Result<reqwest::Client, String> {
    let mut builder = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(connect_secs))
        .timeout(Duration::from_secs(timeout_secs));
    // System proxies often intercept loopback and break local mock/dev servers.
    if is_loopback_url(api_url) {
        builder = builder.no_proxy();
    }
    builder.build().map_err(|e| format!("创建网络客户端失败: {e}"))
}

/// 流式专用客户端：不设总超时（长回复可能超过任何固定值），
/// 由 stream_inner 里的空闲计时负责掐断真正断流的连接。
fn build_stream_client(connect_secs: u64, api_url: &str) -> Result<reqwest::Client, String> {
    let mut builder = reqwest::Client::builder().connect_timeout(Duration::from_secs(connect_secs));
    if is_loopback_url(api_url) {
        builder = builder.no_proxy();
    }
    builder.build().map_err(|e| format!("创建网络客户端失败: {e}"))
}

/// 一次性非流式补全：给记忆提取、摘要润色等后台小任务用，直接返回完整文本。
pub async fn complete_once(provider:&AiProvider, model:&str, temperature:f32, messages:Vec<serde_json::Value>, max_tokens:u32)->Result<String,String>{
    let body=serde_json::json!({"model":model,"messages":messages,"temperature":temperature,"max_tokens":max_tokens,"stream":false});
    let client=build_http_client(15,120,&provider.api_url)?;
    let response=request_builder(&client,provider,&body).send().await.map_err(|e|if e.is_timeout(){format!("请求 {} 超时",provider.name)}else{format!("请求 {} 失败: {e}",provider.name)})?;
    let status=response.status(); let text=response.text().await.unwrap_or_default();
    if !status.is_success(){return Err(friendly_status(status,&text,&provider.name));}
    let value:serde_json::Value=serde_json::from_str(&text).map_err(|_|format!("{} 响应不是有效 JSON",provider.name))?;
    Ok(value.pointer("/choices/0/message/content").and_then(|v|v.as_str()).unwrap_or_default().to_string())
}

/// 从 OpenAI 兼容 chat completions 地址推导同接口的 embeddings 地址。
pub fn embeddings_url(chat_url: &str) -> String {
    let trimmed = chat_url.trim().trim_end_matches('/');
    match trimmed.strip_suffix("/chat/completions") {
        Some(base) => format!("{base}/embeddings"),
        None => format!("{trimmed}/embeddings"),
    }
}

/// 调用 OpenAI 兼容 /embeddings，批量输入返回等长向量组（按 index 对齐，容忍乱序返回）。
pub async fn fetch_embeddings(provider:&AiProvider, model:&str, inputs:&[String])->Result<Vec<Vec<f32>>,String>{
    if inputs.is_empty(){return Ok(vec![]);}
    let url=embeddings_url(&provider.api_url);
    let client=build_http_client(15,120,&url)?;
    let body=serde_json::json!({"model":model,"input":inputs});
    let mut request=client.post(&url).header("Content-Type","application/json").json(&body);
    if !provider.api_key.trim().is_empty(){request=request.header("Authorization",format!("Bearer {}",provider.api_key));}
    let response=request.send().await.map_err(|e|if e.is_timeout(){format!("请求 {} embeddings 超时",provider.name)}else{format!("请求 {} embeddings 失败: {e}",provider.name)})?;
    let status=response.status(); let text=response.text().await.unwrap_or_default();
    if !status.is_success(){return Err(friendly_status(status,&text,&provider.name));}
    let value:serde_json::Value=serde_json::from_str(&text).map_err(|_|format!("{} embeddings 响应不是有效 JSON",provider.name))?;
    let data=value.get("data").and_then(|v|v.as_array()).ok_or_else(||format!("{} embeddings 响应缺少 data，可能不支持该接口",provider.name))?;
    let mut out:Vec<(usize,Vec<f32>)>=Vec::with_capacity(data.len());
    for item in data{
        let idx=item.get("index").and_then(|v|v.as_u64()).unwrap_or(out.len() as u64) as usize;
        let emb:Vec<f32>=item.get("embedding").and_then(|v|v.as_array()).ok_or_else(||format!("{} embeddings 响应缺少 embedding 字段",provider.name))?
            .iter().map(|x|x.as_f64().unwrap_or(0.0) as f32).collect();
        out.push((idx,emb));
    }
    if out.len()!=inputs.len(){return Err(format!("{} embeddings 返回数量不符：期望 {} 条，得到 {} 条",provider.name,inputs.len(),out.len()));}
    out.sort_by_key(|(i,_)|*i);
    Ok(out.into_iter().map(|(_,v)|v).collect())
}

pub async fn test_connection(provider:&AiProvider, model:&str)->Result<ProviderTestResult,String>{
    let started=Instant::now();
    let client=build_http_client(10,30,&provider.api_url)?;
    let body=serde_json::json!({"model":model,"messages":[{"role":"user","content":"Reply with OK"}],"temperature":0,"max_tokens":8,"stream":false});
    let response=request_builder(&client,provider,&body).send().await.map_err(|e|{
        if e.is_timeout(){format!("连接 {} 超时，请检查网络、代理或请求地址",provider.name)}else if e.is_connect(){format!("无法连接 {}，请检查网络和请求地址: {e}",provider.name)}else{format!("测试 {} 失败: {e}",provider.name)}
    })?;
    let status=response.status(); let text=response.text().await.unwrap_or_default();
    if !status.is_success(){return Err(friendly_status(status,&text,&provider.name));}
    let parsed:serde_json::Value=serde_json::from_str(&text).map_err(|_|format!("{} 已连接，但响应不是兼容的 JSON",provider.name))?;
    if parsed.get("choices").and_then(|v|v.get(0)).is_none(){return Err(format!("{} 已连接，但响应缺少 choices，可能不是 OpenAI 兼容接口",provider.name));}
    Ok(ProviderTestResult{ok:true,message:"连接成功，模型可用".into(),latency_ms:started.elapsed().as_millis(),model:model.into()})
}

pub async fn stream_completion(app:&AppHandle,state:&AppState,provider:&AiProvider,model:&str,temperature:f32,messages:Vec<serde_json::Value>,request_id:&str)->Result<String,String>{
    let flag=state.begin(request_id);
    if flag.load(Ordering::SeqCst){
        state.finish(request_id);
        let _=app.emit("stream-done",StreamDone{request_id:request_id.into(),cancelled:true});
        return Ok(String::new());
    }
    let result=stream_inner(app,provider,model,temperature,messages,request_id,&flag).await;
    let cancelled=flag.load(Ordering::SeqCst); state.finish(request_id);
    let _=app.emit("stream-done",StreamDone{request_id:request_id.into(),cancelled});
    result
}

const STREAM_IDLE_TIMEOUT_SECS: u64 = 120;

/// 从字节缓冲取出全部完整行并解析 SSE 事件（纯函数，供测试）。
/// 返回 (增量文本列表, 是否读到 [DONE])；不完整的行（含被分片截断的
/// 多字节 UTF-8 字符）留在缓冲里等下一个分片。
fn drain_sse_deltas(buf: &mut Vec<u8>) -> (Vec<String>, bool) {
    let mut deltas = Vec::new();
    while let Some(pos) = buf.iter().position(|&b| b == b'\n') {
        let line_bytes: Vec<u8> = buf.drain(..=pos).collect();
        let line = String::from_utf8_lossy(&line_bytes).trim().to_string();
        let Some(data) = line.strip_prefix("data:") else { continue };
        let data = data.trim();
        if data == "[DONE]" { return (deltas, true); }
        if let Ok(value) = serde_json::from_str::<serde_json::Value>(data) {
            let delta = value.pointer("/choices/0/delta/content").and_then(|v| v.as_str())
                .or_else(|| value.pointer("/choices/0/message/content").and_then(|v| v.as_str()))
                .unwrap_or_default();
            if !delta.is_empty() { deltas.push(delta.to_string()); }
        }
    }
    (deltas, false)
}

async fn stream_inner(app:&AppHandle,provider:&AiProvider,model:&str,temperature:f32,messages:Vec<serde_json::Value>,request_id:&str,flag:&AtomicBool)->Result<String,String>{
    let body=serde_json::json!({"model":model,"messages":messages,"temperature":temperature,"stream":true});
    let client=build_stream_client(20,&provider.api_url)?;
    let response=request_builder(&client,provider,&body).send().await.map_err(|e|if e.is_timeout(){format!("请求 {} 超时",provider.name)}else{format!("请求 {} 失败: {e}",provider.name)})?;
    let status=response.status(); if !status.is_success(){let text=response.text().await.unwrap_or_default();return Err(friendly_status(status,&text,&provider.name));}
    let content_type=response.headers().get(reqwest::header::CONTENT_TYPE).and_then(|v|v.to_str().ok()).unwrap_or("").to_string();
    if !content_type.contains("text/event-stream"){
        let value:serde_json::Value=response.json().await.map_err(|e|format!("读取 {} 响应失败: {e}",provider.name))?;
        let text=value.pointer("/choices/0/message/content").and_then(|v|v.as_str()).unwrap_or_default().to_string();
        if !text.is_empty(){app.emit("stream-chunk",StreamChunk{request_id:request_id.into(),delta:text.clone()}).map_err(|e|format!("emit 失败: {e}"))?;} return Ok(text)
    }
    // 字节缓冲 + 仅按整行转换：网络分片可能把多字节 UTF-8 字符从中间截断，
    // 逐 chunk lossy 转换会产生成对的乱码替换符；完整行必然是完整 UTF-8。
    let mut stream=response.bytes_stream(); let mut buf:Vec<u8>=Vec::new(); let mut output=String::new();
    let mut last_data=Instant::now();
    loop {
        let next = tokio::select! {
            item = stream.next() => item,
            _ = tokio::time::sleep(Duration::from_millis(80)) => {
                if flag.load(Ordering::SeqCst) { return Ok(output); }
                // 空闲超时：慢推理长回复不受总时长限制，但两段数据之间不该沉默太久。
                if last_data.elapsed() > Duration::from_secs(STREAM_IDLE_TIMEOUT_SECS) {
                    return Err(format!("{} 响应中断（{} 秒无数据）", provider.name, STREAM_IDLE_TIMEOUT_SECS));
                }
                continue;
            }
        };
        let Some(chunk) = next else { break; };
        if flag.load(Ordering::SeqCst){return Ok(output);}
        let chunk=chunk.map_err(|e|format!("读取流失败: {e}"))?;
        last_data=Instant::now();
        buf.extend_from_slice(&chunk);
        let(deltas,done)=drain_sse_deltas(&mut buf);
        for delta in deltas{
            output.push_str(&delta);
            app.emit("stream-chunk",StreamChunk{request_id:request_id.into(),delta}).map_err(|e|format!("emit 失败: {e}"))?;
        }
        if done{return Ok(output);}
    } Ok(output)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    fn provider(url: String) -> AiProvider {
        AiProvider {
            id: "mock".into(),
            name: "Mock".into(),
            api_url: url,
            default_model: "mock-model".into(),
            api_key: String::new(),
            enabled: true,
        }
    }

    #[test]
    fn cancel_before_begin_is_preserved() {
        let state = AppState::default();
        assert!(state.cancel("early"));
        let flag = state.begin("early");
        assert!(flag.load(Ordering::SeqCst));
        state.finish("early");
        assert!(state.cancellations.lock().unwrap().is_empty());
    }

    #[test]
    fn cancel_after_begin_sets_the_same_flag() {
        let state = AppState::default();
        let flag = state.begin("active");
        assert!(!flag.load(Ordering::SeqCst));
        assert!(state.cancel("active"));
        assert!(flag.load(Ordering::SeqCst));
        state.finish("active");
    }

    #[test]
    fn sse_survives_utf8_split_across_chunks() {
        let line = "data: {\"choices\":[{\"delta\":{\"content\":\"你好世界\"}}]}\n".as_bytes();
        // 在「好」的多字节序列中间切开，模拟网络分片。
        let cut = line.iter().position(|&b| b == 0xBD).unwrap_or(14) + 1;
        let mut buf: Vec<u8> = line[..cut].to_vec();
        let (d1, done1) = drain_sse_deltas(&mut buf);
        assert!(d1.is_empty() && !done1, "半行不产出增量");
        buf.extend_from_slice(&line[cut..]);
        let (d2, _) = drain_sse_deltas(&mut buf);
        assert_eq!(d2, vec!["你好世界".to_string()], "跨分片拼回完整字符，无乱码");
    }

    #[test]
    fn sse_handles_prefix_split_done_and_noise() {
        let mut buf: Vec<u8> = b"da".to_vec();
        let (d, _) = drain_sse_deltas(&mut buf);
        assert!(d.is_empty());
        buf.extend_from_slice(b"ta: {\"choices\":[{\"delta\":{\"content\":\"A\"}}]}\nevent: ping\n\ndata: [DONE]\ndata: {\"choices\":[{\"delta\":{\"content\":\"B\"}}]}\n");
        let (d, done) = drain_sse_deltas(&mut buf);
        assert_eq!(d, vec!["A".to_string()], "data: 前缀跨分片可拼回；杂行与空行被忽略；DONE 之后不再产出");
        assert!(done);
    }

    #[test]
    fn sse_falls_back_to_message_content_shape() {
        let mut buf: Vec<u8> = b"data: {\"choices\":[{\"message\":{\"content\":\"whole\"}}]}\n".to_vec();
        let (d, _) = drain_sse_deltas(&mut buf);
        assert_eq!(d, vec!["whole".to_string()]);
    }

    #[tokio::test]
    async fn complete_once_returns_message_content() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = [0_u8; 8192];
            let _ = socket.read(&mut request).await.unwrap();
            let body = r#"{"choices":[{"message":{"content":"[{\"kind\":\"preference\",\"content\":\"x\"}]"}}]}"#;
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(), body
            );
            socket.write_all(response.as_bytes()).await.unwrap();
        });

        let text = complete_once(&provider(format!("http://{address}")), "m", 0.2, vec![serde_json::json!({"role":"user","content":"hi"})], 64)
            .await
            .unwrap();

        assert!(text.contains("preference"));
        server.await.unwrap();
    }

    #[test]
    fn embeddings_url_from_chat_url() {
        assert_eq!(embeddings_url("https://api.openai.com/v1/chat/completions"), "https://api.openai.com/v1/embeddings");
        assert_eq!(embeddings_url("https://x.example.com/v1/chat/completions/"), "https://x.example.com/v1/embeddings");
        assert_eq!(embeddings_url("http://127.0.0.1:8080/v1"), "http://127.0.0.1:8080/v1/embeddings");
    }

    #[tokio::test]
    async fn fetch_embeddings_aligns_by_index() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = [0_u8; 8192];
            let _ = socket.read(&mut request).await.unwrap();
            // 故意乱序返回，验证按 index 重排。
            let body = r#"{"data":[{"index":1,"embedding":[0.0,1.0]},{"index":0,"embedding":[1.0,0.0]}]}"#;
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(), body
            );
            socket.write_all(response.as_bytes()).await.unwrap();
        });

        let vectors = fetch_embeddings(&provider(format!("http://{address}")), "embed-model", &["甲".to_string(), "乙".to_string()])
            .await
            .unwrap();

        assert_eq!(vectors, vec![vec![1.0, 0.0], vec![0.0, 1.0]]);
        server.await.unwrap();
    }

    #[tokio::test]
    async fn connection_test_accepts_openai_compatible_response() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = [0_u8; 4096];
            let _ = socket.read(&mut request).await.unwrap();
            let body = r#"{"choices":[{"message":{"content":"OK"}}]}"#;
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(), body
            );
            socket.write_all(response.as_bytes()).await.unwrap();
        });

        let result = test_connection(&provider(format!("http://{address}")), "mock-model")
            .await
            .unwrap();

        assert!(result.ok);
        assert_eq!(result.model, "mock-model");
        server.await.unwrap();
    }

    #[tokio::test]
    async fn connection_failure_is_actionable() {
        let error = test_connection(&provider("http://127.0.0.1:1".into()), "mock-model")
            .await
            .unwrap_err();
        // Loopback bypasses system proxy; closed port should surface as connect failure.
        assert!(
            error.contains("无法连接 Mock") || error.contains("连接 Mock 超时") || error.contains("测试 Mock 失败"),
            "unexpected error: {error}"
        );
    }
}

