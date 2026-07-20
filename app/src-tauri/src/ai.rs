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

async fn stream_inner(app:&AppHandle,provider:&AiProvider,model:&str,temperature:f32,messages:Vec<serde_json::Value>,request_id:&str,flag:&AtomicBool)->Result<String,String>{
    let body=serde_json::json!({"model":model,"messages":messages,"temperature":temperature,"stream":true});
    let client=build_http_client(20,180,&provider.api_url)?;
    let response=request_builder(&client,provider,&body).send().await.map_err(|e|if e.is_timeout(){format!("请求 {} 超时",provider.name)}else{format!("请求 {} 失败: {e}",provider.name)})?;
    let status=response.status(); if !status.is_success(){let text=response.text().await.unwrap_or_default();return Err(friendly_status(status,&text,&provider.name));}
    let content_type=response.headers().get(reqwest::header::CONTENT_TYPE).and_then(|v|v.to_str().ok()).unwrap_or("").to_string();
    if !content_type.contains("text/event-stream"){
        let value:serde_json::Value=response.json().await.map_err(|e|format!("读取 {} 响应失败: {e}",provider.name))?;
        let text=value.pointer("/choices/0/message/content").and_then(|v|v.as_str()).unwrap_or_default().to_string();
        if !text.is_empty(){app.emit("stream-chunk",StreamChunk{request_id:request_id.into(),delta:text.clone()}).map_err(|e|format!("emit 失败: {e}"))?;} return Ok(text)
    }
    let mut stream=response.bytes_stream(); let mut buf=String::new(); let mut output=String::new();
    loop {
        let next = tokio::select! {
            item = stream.next() => item,
            _ = tokio::time::sleep(Duration::from_millis(80)) => {
                if flag.load(Ordering::SeqCst) { return Ok(output); }
                continue;
            }
        };
        let Some(chunk) = next else { break; };
        if flag.load(Ordering::SeqCst){return Ok(output);}
        let chunk=chunk.map_err(|e|format!("读取流失败: {e}"))?; buf.push_str(&String::from_utf8_lossy(&chunk));
        while let Some(pos)=buf.find('\n'){
            let line=buf[..pos].trim().to_string(); buf.drain(..=pos);
            let Some(data)=line.strip_prefix("data:") else{continue}; let data=data.trim(); if data=="[DONE]"{return Ok(output);}
            if let Ok(value)=serde_json::from_str::<serde_json::Value>(data){
                let delta=value.pointer("/choices/0/delta/content").and_then(|v|v.as_str()).or_else(||value.pointer("/choices/0/message/content").and_then(|v|v.as_str())).unwrap_or_default();
                if !delta.is_empty(){output.push_str(delta);app.emit("stream-chunk",StreamChunk{request_id:request_id.into(),delta:delta.into()}).map_err(|e|format!("emit 失败: {e}"))?;}
            }
        }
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

