use crate::models::{AiProvider, ProviderTestResult, StreamChunk, StreamDone};
use crate::runtime::AppHandle;
use futures_util::StreamExt;
use std::collections::HashMap;
use std::future::Future;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use std::time::{Duration, Instant};
use tauri::Emitter;

#[derive(Default)]
pub struct AppState {
    pub cancellations: Mutex<HashMap<String, Arc<AtomicBool>>>,
}

impl AppState {
    fn begin(&self, id: &str) -> Arc<AtomicBool> {
        let mut cancellations = self.cancellations.lock().unwrap();
        cancellations
            .entry(id.into())
            .or_insert_with(|| Arc::new(AtomicBool::new(false)))
            .clone()
    }
    fn finish(&self, id: &str) {
        self.cancellations.lock().unwrap().remove(id);
    }
    pub fn cancel(&self, id: &str) -> bool {
        let mut cancellations = self.cancellations.lock().unwrap();
        let flag = cancellations
            .entry(id.into())
            .or_insert_with(|| Arc::new(AtomicBool::new(false)));
        flag.store(true, Ordering::SeqCst);
        true
    }
}

fn compact_provider_detail(body: &str) -> Option<String> {
    let trimmed = body.trim();
    if trimmed.is_empty() {
        return None;
    }
    let candidate = match serde_json::from_str::<serde_json::Value>(trimmed) {
        Ok(value) => value
            .pointer("/error/message")
            .or_else(|| value.get("message"))
            .or_else(|| value.get("error"))
            .and_then(|v| v.as_str())
            .map(str::to_owned),
        Err(_) => Some(trimmed.to_owned()),
    }?;
    let compact = candidate.split_whitespace().collect::<Vec<_>>().join(" ");
    if compact.is_empty() {
        return None;
    }
    let mut chars = compact.chars();
    let detail: String = chars.by_ref().take(180).collect();
    Some(if chars.next().is_some() {
        format!("{detail}…")
    } else {
        detail
    })
}

fn friendly_status(status: reqwest::StatusCode, body: &str, provider: &str) -> String {
    if matches!(status.as_u16(), 401 | 403) {
        return format!("{provider} 鉴权失败，请检查 API Key。");
    }
    let detail = compact_provider_detail(body)
        .map(|v| format!("（{v}）"))
        .unwrap_or_default();
    match status.as_u16() {
        404 => format!("{provider} 地址或模型不存在，请检查请求 URL 和模型名。{detail}"),
        402 => format!("{provider} 余额不足或需要付费。{detail}"),
        429 => format!("{provider} 请求过于频繁或额度已用尽，请稍后重试。{detail}"),
        400 => format!("{provider} 拒绝了请求，请检查模型名与接口兼容性。{detail}"),
        500..=599 => format!("{provider} 服务暂时不可用（{status}），请稍后重试。{detail}"),
        _ => format!("{provider} 返回错误 {status}。{detail}"),
    }
}

pub fn chat_completions_url(api_url: &str) -> String {
    let trimmed = api_url.trim().trim_end_matches('/');
    let Ok(mut url) = reqwest::Url::parse(trimmed) else {
        return trimmed.to_string();
    };
    let base_path = url.path().trim_end_matches('/').to_string();
    let is_base =
        base_path.is_empty() || base_path.ends_with("/v1") || base_path.ends_with("/openai");
    if is_base {
        url.set_path(&format!("{base_path}/chat/completions"));
    }
    url.to_string()
}

fn request_builder(
    client: &reqwest::Client,
    provider: &AiProvider,
    body: &serde_json::Value,
) -> reqwest::RequestBuilder {
    let mut request = client
        .post(chat_completions_url(&provider.api_url))
        .header("Content-Type", "application/json")
        .json(body);
    if !provider.api_key.trim().is_empty() {
        request = request.header("Authorization", format!("Bearer {}", provider.api_key));
    }
    request
}

fn is_loopback_url(url: &str) -> bool {
    let lower = url.to_ascii_lowercase();
    lower.contains("://127.0.0.1")
        || lower.contains("://localhost")
        || lower.contains("://[::1]")
        || lower.contains("://0.0.0.0")
}

fn build_http_client(
    connect_secs: u64,
    timeout_secs: u64,
    api_url: &str,
) -> Result<reqwest::Client, String> {
    let mut builder = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(connect_secs))
        .timeout(Duration::from_secs(timeout_secs));
    // System proxies often intercept loopback and break local mock/dev servers.
    if is_loopback_url(api_url) {
        builder = builder.no_proxy();
    }
    builder
        .build()
        .map_err(|e| format!("创建网络客户端失败: {e}"))
}

/// 流式专用客户端：不设总超时（长回复可能超过任何固定值），
/// 由 stream_inner 里的空闲计时负责掐断真正断流的连接。
fn build_stream_client(connect_secs: u64, api_url: &str) -> Result<reqwest::Client, String> {
    let mut builder = reqwest::Client::builder().connect_timeout(Duration::from_secs(connect_secs));
    if is_loopback_url(api_url) {
        builder = builder.no_proxy();
    }
    builder
        .build()
        .map_err(|e| format!("创建网络客户端失败: {e}"))
}

/// 一次性非流式补全的结果。分三支的唯一目的是让调用方能回答一个问题：**下一条消息
/// 还要不要再试一次**。`Text` 与另两支的区别是「拿到了能用的东西」，而 `TruncatedEmpty`
/// 与 `Unusable` 跟 `Err` 的区别是「重试有没有意义」——`Err` 只留给重试可能变好的情况。
#[derive(Debug, PartialEq)]
pub enum Completion {
    Text(String),
    /// `finish_reason == "length"` 且正文为空：推理型号把 `max_tokens` 全花在思维链上。
    /// 实测 `deepseek-v4-flash-vision-exp` 在 240 与 500 两档都是这个结果（`reasoning`
    /// 占满额度、正文 0 字）。对同一个型号加同一个额度这是**确定性**的，重试不会变好。
    TruncatedEmpty,
    /// 请求本身走完了，但拿回来的东西没法用，而且**重试不会变好**：HTTP 2xx 却不是合法
    /// JSON（网关塞了一页 HTML、或者接口根本不兼容 OpenAI 形状），或者 4xx 里那些
    /// 「配置错了」的码（401 Key 不对、404 型号名不对、400 参数不对）。带上原始说明，
    /// 因为它最终大多要冒泡成给人看的错误。
    ///
    /// 429 与 408 **不在**这里：那两个正是「等一会儿再试就好」，和 5xx 一样归 `Err`。
    Unusable(String),
}

/// 一次性非流式补全，带截断报告。判据取响应里的 `finish_reason`，**不是型号名字**：
/// 靠名字猜「哪些是推理型号」和视觉白名单那个坑一模一样（见 `supports_vision`），
/// 而这里本来就有现成的证据可用。正文非空时一律照原样返回，哪怕它被截断了——
/// 截断的半句比什么都没有强，那是既有行为。
pub async fn complete_once_reporting(
    provider: &AiProvider,
    model: &str,
    temperature: f32,
    messages: Vec<serde_json::Value>,
    max_tokens: u32,
) -> Result<Completion, String> {
    let body = serde_json::json!({"model":model,"messages":messages,"temperature":temperature,"max_tokens":max_tokens,"stream":false});
    let client = build_http_client(15, 120, &provider.api_url)?;
    let response = request_builder(&client, provider, &body)
        .send()
        .await
        .map_err(|e| {
            if e.is_timeout() {
                format!("请求 {} 超时", provider.name)
            } else {
                format!("请求 {} 失败: {e}", provider.name)
            }
        })?;
    let status = response.status();
    let text = response.text().await.unwrap_or_default();
    if !status.is_success() {
        let message = friendly_status(status, &text, &provider.name);
        // 「等一会儿会好」与「配置错了」必须分开：前者归 Err（调用方重试），后者归
        // Unusable（调用方别再发了）。2026-08-23 量过，不分开时 401 会让摘要润色在
        // **每条消息**上重发一次注定 401 的请求（5 条消息 5 次），和思维链吃光额度
        // 那个洞是同一个形状。
        let transient = status.is_server_error()
            || status == reqwest::StatusCode::TOO_MANY_REQUESTS
            || status == reqwest::StatusCode::REQUEST_TIMEOUT;
        return if transient {
            Err(message)
        } else {
            Ok(Completion::Unusable(message))
        };
    }
    let value: serde_json::Value = match serde_json::from_str(&text) {
        Ok(v) => v,
        // 2xx 却不是 JSON：接口这一头是「成功」的，再发一次还是同一页 HTML。
        Err(_) => {
            return Ok(Completion::Unusable(format!(
                "{} 响应不是有效 JSON",
                provider.name
            )))
        }
    };
    let content = value
        .pointer("/choices/0/message/content")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();
    let truncated = value
        .pointer("/choices/0/finish_reason")
        .and_then(|v| v.as_str())
        == Some("length");
    if content.trim().is_empty() && truncated {
        return Ok(Completion::TruncatedEmpty);
    }
    Ok(Completion::Text(content))
}

/// 一次性非流式补全：给记忆提取、摘要润色等后台小任务用，直接返回完整文本。
/// 被截断且没产出正文时报错而不是回空串——调用方全都把空串当「模型认为没什么可
/// 说」优雅退化，不区分开的话日志里看不出区别。要区别对待的调用方用
/// `complete_once_reporting`。
///
/// 这里把 `Unusable` 也压回 `Err`，**报文一个字不改**：对不区分重试的调用方来说，
/// 「配置错了」和「服务器抽了」都只是一句错误，拆开只对会重试的调用方有意义。
pub async fn complete_once(
    provider: &AiProvider,
    model: &str,
    temperature: f32,
    messages: Vec<serde_json::Value>,
    max_tokens: u32,
) -> Result<String, String> {
    match complete_once_reporting(provider, model, temperature, messages, max_tokens).await? {
        Completion::Text(t) => Ok(t),
        Completion::Unusable(why) => Err(why),
        Completion::TruncatedEmpty => Err(format!(
            "{} 把 {max_tokens} token 额度全花在思维链上，没产出正文（finish_reason=length）",
            provider.name
        )),
    }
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
pub async fn fetch_embeddings(
    provider: &AiProvider,
    model: &str,
    inputs: &[String],
) -> Result<Vec<Vec<f32>>, String> {
    if inputs.is_empty() {
        return Ok(vec![]);
    }
    let url = embeddings_url(&provider.api_url);
    let client = build_http_client(15, 120, &url)?;
    let body = serde_json::json!({"model":model,"input":inputs});
    let mut request = client
        .post(&url)
        .header("Content-Type", "application/json")
        .json(&body);
    if !provider.api_key.trim().is_empty() {
        request = request.header("Authorization", format!("Bearer {}", provider.api_key));
    }
    let response = request.send().await.map_err(|e| {
        if e.is_timeout() {
            format!("请求 {} embeddings 超时", provider.name)
        } else {
            format!("请求 {} embeddings 失败: {e}", provider.name)
        }
    })?;
    let status = response.status();
    let text = response.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(friendly_status(status, &text, &provider.name));
    }
    let value: serde_json::Value = serde_json::from_str(&text)
        .map_err(|_| format!("{} embeddings 响应不是有效 JSON", provider.name))?;
    let data = value
        .get("data")
        .and_then(|v| v.as_array())
        .ok_or_else(|| {
            format!(
                "{} embeddings 响应缺少 data，可能不支持该接口",
                provider.name
            )
        })?;
    let mut out: Vec<(usize, Vec<f32>)> = Vec::with_capacity(data.len());
    for item in data {
        let idx = item
            .get("index")
            .and_then(|v| v.as_u64())
            .unwrap_or(out.len() as u64) as usize;
        let emb: Vec<f32> = item
            .get("embedding")
            .and_then(|v| v.as_array())
            .ok_or_else(|| format!("{} embeddings 响应缺少 embedding 字段", provider.name))?
            .iter()
            .map(|x| x.as_f64().unwrap_or(0.0) as f32)
            .collect();
        out.push((idx, emb));
    }
    if out.len() != inputs.len() {
        return Err(format!(
            "{} embeddings 返回数量不符：期望 {} 条，得到 {} 条",
            provider.name,
            inputs.len(),
            out.len()
        ));
    }
    out.sort_by_key(|(i, _)| *i);
    Ok(out.into_iter().map(|(_, v)| v).collect())
}

pub async fn test_connection(
    provider: &AiProvider,
    model: &str,
) -> Result<ProviderTestResult, String> {
    let started = Instant::now();
    let client = build_http_client(10, 30, &provider.api_url)?;
    let body = serde_json::json!({"model":model,"messages":[{"role":"user","content":"Reply with OK"}],"temperature":0,"max_tokens":8,"stream":false});
    let response = request_builder(&client, provider, &body)
        .send()
        .await
        .map_err(|e| {
            if e.is_timeout() {
                format!("连接 {} 超时，请检查网络、代理或请求地址", provider.name)
            } else if e.is_connect() {
                format!("无法连接 {}，请检查网络和请求地址: {e}", provider.name)
            } else {
                format!("测试 {} 失败: {e}", provider.name)
            }
        })?;
    let status = response.status();
    let text = response.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(friendly_status(status, &text, &provider.name));
    }
    let parsed: serde_json::Value = serde_json::from_str(&text)
        .map_err(|_| format!("{} 已连接，但响应不是兼容的 JSON", provider.name))?;
    if parsed.get("choices").and_then(|v| v.get(0)).is_none() {
        return Err(format!(
            "{} 已连接，但响应缺少 choices，可能不是 OpenAI 兼容接口",
            provider.name
        ));
    }
    Ok(ProviderTestResult {
        ok: true,
        message: "连接成功，模型可用".into(),
        latency_ms: started.elapsed().as_millis(),
        model: model.into(),
    })
}

pub async fn stream_completion(
    app: &AppHandle,
    state: &AppState,
    provider: &AiProvider,
    model: &str,
    temperature: f32,
    messages: Vec<serde_json::Value>,
    request_id: &str,
) -> Result<String, String> {
    let flag = state.begin(request_id);
    if flag.load(Ordering::SeqCst) {
        state.finish(request_id);
        let _ = app.emit(
            "stream-done",
            StreamDone {
                request_id: request_id.into(),
                cancelled: true,
            },
        );
        return Ok(String::new());
    }
    let result = stream_inner(
        app,
        provider,
        model,
        temperature,
        messages,
        request_id,
        &flag,
        Duration::from_secs(STREAM_IDLE_TIMEOUT_SECS),
    )
    .await;
    let cancelled = flag.load(Ordering::SeqCst);
    state.finish(request_id);
    let _ = app.emit(
        "stream-done",
        StreamDone {
            request_id: request_id.into(),
            cancelled,
        },
    );
    result
}

const STREAM_IDLE_TIMEOUT_SECS: u64 = 120;
const CANCEL_POLL_INTERVAL: Duration = Duration::from_millis(80);

/// 等待网络阶段时也周期检查取消标记。仅靠 bytes_stream 内的检查会让用户在
/// 服务端迟迟不返回响应头，或兼容接口退化为整段 JSON 时一直卡在“停止中”。
async fn await_or_cancel<F>(future: F, flag: &AtomicBool) -> Option<F::Output>
where
    F: Future,
{
    if flag.load(Ordering::SeqCst) {
        return None;
    }
    tokio::pin!(future);
    loop {
        tokio::select! {
            value=&mut future=>return if flag.load(Ordering::SeqCst){None}else{Some(value)},
            _=tokio::time::sleep(CANCEL_POLL_INTERVAL)=>{
                if flag.load(Ordering::SeqCst){return None;}
            }
        }
    }
}

/// 从字节缓冲取出全部完整行并解析 SSE 事件（纯函数，供测试）。
/// 返回 (增量文本列表, 是否读到 [DONE])；不完整的行（含被分片截断的
/// 多字节 UTF-8 字符）留在缓冲里等下一个分片。
fn drain_sse_deltas(buf: &mut Vec<u8>) -> (Vec<String>, bool) {
    let mut deltas = Vec::new();
    while let Some(pos) = buf.iter().position(|&b| b == b'\n') {
        let line_bytes: Vec<u8> = buf.drain(..=pos).collect();
        let line = String::from_utf8_lossy(&line_bytes).trim().to_string();
        let Some(data) = line.strip_prefix("data:") else {
            continue;
        };
        let data = data.trim();
        if data == "[DONE]" {
            return (deltas, true);
        }
        if let Ok(value) = serde_json::from_str::<serde_json::Value>(data) {
            let delta = value
                .pointer("/choices/0/delta/content")
                .and_then(|v| v.as_str())
                .or_else(|| {
                    value
                        .pointer("/choices/0/message/content")
                        .and_then(|v| v.as_str())
                })
                .unwrap_or_default();
            if !delta.is_empty() {
                deltas.push(delta.to_string());
            }
        }
    }
    (deltas, false)
}

#[allow(clippy::too_many_arguments)] // 网络测试需单独注入 idle_timeout，其余参数对应一次补全请求。
async fn stream_inner(
    app: &AppHandle,
    provider: &AiProvider,
    model: &str,
    temperature: f32,
    messages: Vec<serde_json::Value>,
    request_id: &str,
    flag: &AtomicBool,
    idle_timeout: Duration,
) -> Result<String, String> {
    let body = serde_json::json!({"model":model,"messages":messages,"temperature":temperature,"stream":true});
    let client = build_stream_client(20, &provider.api_url)?;
    let Some(response) =
        await_or_cancel(request_builder(&client, provider, &body).send(), flag).await
    else {
        return Ok(String::new());
    };
    let response = response.map_err(|e| {
        if e.is_timeout() {
            format!("请求 {} 超时", provider.name)
        } else {
            format!("请求 {} 失败: {e}", provider.name)
        }
    })?;
    let status = response.status();
    if !status.is_success() {
        let Some(text) = await_or_cancel(response.text(), flag).await else {
            return Ok(String::new());
        };
        return Err(friendly_status(
            status,
            &text.unwrap_or_default(),
            &provider.name,
        ));
    }
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    if !content_type.contains("text/event-stream") {
        let Some(value) = await_or_cancel(response.json(), flag).await else {
            return Ok(String::new());
        };
        let value: serde_json::Value =
            value.map_err(|e| format!("读取 {} 响应失败: {e}", provider.name))?;
        let text = value
            .pointer("/choices/0/message/content")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string();
        if !text.is_empty() {
            app.emit(
                "stream-chunk",
                StreamChunk {
                    request_id: request_id.into(),
                    delta: text.clone(),
                },
            )
            .map_err(|e| format!("emit 失败: {e}"))?;
        }
        return Ok(text);
    }
    // 字节缓冲 + 仅按整行转换：网络分片可能把多字节 UTF-8 字符从中间截断，
    // 逐 chunk lossy 转换会产生成对的乱码替换符；完整行必然是完整 UTF-8。
    let mut stream = response.bytes_stream();
    let mut buf: Vec<u8> = Vec::new();
    let mut output = String::new();
    let mut last_data = Instant::now();
    loop {
        let next = tokio::select! {
            item = stream.next() => item,
            _ = tokio::time::sleep(CANCEL_POLL_INTERVAL) => {
                if flag.load(Ordering::SeqCst) { return Ok(output); }
                // 空闲超时：慢推理长回复不受总时长限制，但两段数据之间不该沉默太久。
                if last_data.elapsed() > idle_timeout {
                    return Err(format!("{} 响应中断（{} 秒无数据）", provider.name, idle_timeout.as_secs()));
                }
                continue;
            }
        };
        let Some(chunk) = next else {
            break;
        };
        if flag.load(Ordering::SeqCst) {
            return Ok(output);
        }
        let chunk = chunk.map_err(|e| format!("读取流失败: {e}"))?;
        last_data = Instant::now();
        buf.extend_from_slice(&chunk);
        let (deltas, done) = drain_sse_deltas(&mut buf);
        for delta in deltas {
            output.push_str(&delta);
            app.emit(
                "stream-chunk",
                StreamChunk {
                    request_id: request_id.into(),
                    delta,
                },
            )
            .map_err(|e| format!("emit 失败: {e}"))?;
        }
        if done {
            return Ok(output);
        }
    }
    Ok(output)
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
    fn auth_errors_never_echo_provider_body_or_key_fragments() {
        let body = r#"{"error":{"message":"invalid key FAKE-MASKED-KEY-FRAGMENT"}}"#;
        for status in [
            reqwest::StatusCode::UNAUTHORIZED,
            reqwest::StatusCode::FORBIDDEN,
        ] {
            let message = friendly_status(status, body, "Mock");
            assert_eq!(message, "Mock 鉴权失败，请检查 API Key。");
            assert!(!message.contains("FAKE-MASKED-KEY-FRAGMENT"));
            assert!(!message.contains('{'), "不应回显原始 JSON");
        }
    }

    #[test]
    fn non_auth_json_error_uses_only_compact_message() {
        let body =
            r#"{"error":{"message":"model   is not available"},"debug":{"large":"payload"}}"#;
        let message = friendly_status(reqwest::StatusCode::BAD_REQUEST, body, "Mock");
        assert!(message.contains("model is not available"));
        assert!(!message.contains("debug"));
        assert!(!message.contains('{'));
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
        assert_eq!(
            d2,
            vec!["你好世界".to_string()],
            "跨分片拼回完整字符，无乱码"
        );
    }

    #[test]
    fn sse_handles_prefix_split_done_and_noise() {
        let mut buf: Vec<u8> = b"da".to_vec();
        let (d, _) = drain_sse_deltas(&mut buf);
        assert!(d.is_empty());
        buf.extend_from_slice(b"ta: {\"choices\":[{\"delta\":{\"content\":\"A\"}}]}\nevent: ping\n\ndata: [DONE]\ndata: {\"choices\":[{\"delta\":{\"content\":\"B\"}}]}\n");
        let (d, done) = drain_sse_deltas(&mut buf);
        assert_eq!(
            d,
            vec!["A".to_string()],
            "data: 前缀跨分片可拼回；杂行与空行被忽略；DONE 之后不再产出"
        );
        assert!(done);
    }

    #[test]
    fn sse_falls_back_to_message_content_shape() {
        let mut buf: Vec<u8> =
            b"data: {\"choices\":[{\"message\":{\"content\":\"whole\"}}]}\n".to_vec();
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

        let text = complete_once(
            &provider(format!("http://{address}")),
            "m",
            0.2,
            vec![serde_json::json!({"role":"user","content":"hi"})],
            64,
        )
        .await
        .unwrap();

        assert!(text.contains("preference"));
        server.await.unwrap();
    }

    /// 回一段指定的非流式 JSON 体，只服务一次请求。
    async fn spawn_json_once(body: &'static str) -> std::net::SocketAddr {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let Ok((mut socket, _)) = listener.accept().await else {
                return;
            };
            let mut request = [0_u8; 8192];
            let _ = socket.read(&mut request).await;
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(), body
            );
            let _ = socket.write_all(response.as_bytes()).await;
        });
        address
    }

    async fn report(body: &'static str) -> Completion {
        let addr = spawn_json_once(body).await;
        complete_once_reporting(
            &provider(format!("http://{addr}")),
            "m",
            0.2,
            vec![serde_json::json!({"role":"user","content":"hi"})],
            240,
        )
        .await
        .expect("HTTP 200 + 合法 JSON 不该报错")
    }

    /// 推理型号会把 `max_tokens` 全花在思维链上：正文 0 字 + `finish_reason == "length"`。
    /// 这跟「模型真的没什么可说」都是 `content: ""`，但对调用方后果完全不同——前者是
    /// 额度没给够（重试同样的额度不会变好），后者是正常结果。所以按响应里的
    /// `finish_reason` 把两者分开，**不看型号名字**（靠名字猜推理型号和视觉白名单同一个坑）。
    /// 三条边界一起押，缺任一条都会让「随便回个空串就当截断」或「截断了就丢掉半句正文」溜过去。
    #[tokio::test]
    async fn truncated_empty_is_told_apart_from_a_model_with_nothing_to_say() {
        assert_eq!(
            report(r#"{"choices":[{"message":{"content":"","reasoning":"想了很久"},"finish_reason":"length"}]}"#).await,
            Completion::TruncatedEmpty,
            "正文 0 字 + finish_reason=length：额度被思维链吃光"
        );
        assert_eq!(
            report(r#"{"choices":[{"message":{"content":"   "},"finish_reason":"length"}]}"#).await,
            Completion::TruncatedEmpty,
            "只剩空白也算没产出正文"
        );
        assert_eq!(
            report(r#"{"choices":[{"message":{"content":""},"finish_reason":"stop"}]}"#).await,
            Completion::Text(String::new()),
            "正常收尾的空回答是既有行为，不许改成截断"
        );
        assert_eq!(
            report(
                r#"{"choices":[{"message":{"content":"半句就被切"},"finish_reason":"length"}]}"#
            )
            .await,
            Completion::Text("半句就被切".to_string()),
            "截断但有正文时照原样返回：半句比什么都没有强"
        );
        assert_eq!(
            report(r#"{"choices":[{"message":{"content":"没有 finish_reason 字段"}}]}"#).await,
            Completion::Text("没有 finish_reason 字段".to_string()),
            "字段缺失不许当成截断"
        );
    }

    /// 原样回一段自带状态行的 HTTP 响应——`spawn_json_once` 永远回 200，量不了状态码分类。
    async fn spawn_raw_once(response: &'static str) -> std::net::SocketAddr {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let Ok((mut socket, _)) = listener.accept().await else {
                return;
            };
            let mut request = [0_u8; 8192];
            let _ = socket.read(&mut request).await;
            let _ = socket.write_all(response.as_bytes()).await;
        });
        address
    }

    async fn classify(response: &'static str) -> Result<Completion, String> {
        let addr = spawn_raw_once(response).await;
        complete_once_reporting(
            &provider(format!("http://{addr}")),
            "m",
            0.2,
            vec![serde_json::json!({"role":"user","content":"hi"})],
            240,
        )
        .await
    }

    /// 「重试有没有意义」这条判据全靠状态码，所以逐档押住：5xx / 429 / 408 归 `Err`
    /// （调用方会在下条消息重试），其余非 2xx 以及「2xx 但正文不是 JSON」归
    /// `Completion::Unusable`（调用方别再发了）。
    ///
    /// 2026-08-23 量过不分开的代价：摘要润色在 401 与「2xx 非 JSON」上都是**每条消息**
    /// 重发一次，5 条消息 5 次——和额度被思维链吃光那个洞是同一个形状，只是入口不同。
    /// **429 那一行是这条判据最容易写错的地方**：它长得像「请求有问题」（4xx），实际
    /// 意思是「等一会儿再来」，归错边一次限流就让这批摘要永久失去润色机会。
    #[tokio::test]
    async fn retryable_failures_are_told_apart_from_hopeless_ones() {
        for response in [
            "HTTP/1.1 500 Internal Server Error\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            "HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            "HTTP/1.1 429 Too Many Requests\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            "HTTP/1.1 408 Request Timeout\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        ] {
            let status = response.split_whitespace().nth(1).unwrap();
            assert!(
                classify(response).await.is_err(),
                "{status} 是「等一会儿会好」，必须留在 Err 里让调用方重试"
            );
        }
        for response in [
            "HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            "HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            "HTTP/1.1 200 OK\r\nContent-Length: 15\r\nConnection: close\r\n\r\n<html>oops</htm",
        ] {
            let status = response.split_whitespace().nth(1).unwrap();
            let why = match classify(response).await {
                Ok(Completion::Unusable(why)) => why,
                other => panic!("{status} 重试不会变好，必须报成 Unusable，实际是 {other:?}"),
            };
            assert!(
                why.contains("Mock"),
                "{status}：说明里要带上是哪个接口，否则日志没法查：{why}"
            );
            // 不区分重试的调用方全走 `complete_once`，它必须把同一句说明**原样**报成 `Err`。
            // 咽成空串是最坏的退化：那三个调用点都把空串当「模型认为没什么可提」的正常结果，
            // Key 填错会安静地产出空记忆，日志里一个字都没有。
            let addr = spawn_raw_once(response).await;
            let err = complete_once(
                &provider(format!("http://{addr}")),
                "m",
                0.2,
                vec![serde_json::json!({"role":"user","content":"hi"})],
                240,
            )
            .await
            .expect_err("重试不会变好的失败必须报错，不许咽成空串");
            assert_eq!(err, why, "{status}：包装层要把说明原样带出来");
        }
    }

    /// 包装成 `Result<String,_>` 的那层必须把截断变成 `Err`：三个调用点（记忆抽取、
    /// 合并判定、摘要润色）都把空串当「模型认为没什么可提」优雅退化，不报错的话
    /// 日志里看不出区别。错误文案里要带上额度数字，否则看到日志也不知道该调什么。
    #[tokio::test]
    async fn complete_once_errors_instead_of_returning_an_empty_truncated_reply() {
        let addr =
            spawn_json_once(r#"{"choices":[{"message":{"content":""},"finish_reason":"length"}]}"#)
                .await;
        let err = complete_once(
            &provider(format!("http://{addr}")),
            "m",
            0.2,
            vec![serde_json::json!({"role":"user","content":"hi"})],
            240,
        )
        .await
        .expect_err("被截断且没正文必须报错，不许回空串");
        assert!(err.contains("240"), "错误里要说清是哪个额度用光了：{err}");
        assert!(
            err.contains("finish_reason=length"),
            "要留下可查的原因：{err}"
        );
    }

    #[test]
    fn embeddings_url_from_chat_url() {
        assert_eq!(
            embeddings_url("https://api.openai.com/v1/chat/completions"),
            "https://api.openai.com/v1/embeddings"
        );
        assert_eq!(
            embeddings_url("https://x.example.com/v1/chat/completions/"),
            "https://x.example.com/v1/embeddings"
        );
        assert_eq!(
            embeddings_url("http://127.0.0.1:8080/v1"),
            "http://127.0.0.1:8080/v1/embeddings"
        );
    }

    #[test]
    fn chat_url_accepts_base_url_and_preserves_full_custom_endpoints() {
        assert_eq!(
            chat_completions_url("https://api.deepseek.com"),
            "https://api.deepseek.com/chat/completions"
        );
        assert_eq!(
            chat_completions_url("https://api.openai.com/v1/"),
            "https://api.openai.com/v1/chat/completions"
        );
        assert_eq!(
            chat_completions_url("https://example.com/v1beta/openai"),
            "https://example.com/v1beta/openai/chat/completions"
        );
        assert_eq!(
            chat_completions_url("https://example.com/custom/generate"),
            "https://example.com/custom/generate"
        );
        assert_eq!(
            chat_completions_url("https://example.com/v1/chat/completions"),
            "https://example.com/v1/chat/completions"
        );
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
            let body =
                r#"{"data":[{"index":1,"embedding":[0.0,1.0]},{"index":0,"embedding":[1.0,0.0]}]}"#;
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(), body
            );
            socket.write_all(response.as_bytes()).await.unwrap();
        });

        let vectors = fetch_embeddings(
            &provider(format!("http://{address}")),
            "embed-model",
            &["甲".to_string(), "乙".to_string()],
        )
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
            error.contains("无法连接 Mock")
                || error.contains("连接 Mock 超时")
                || error.contains("测试 Mock 失败"),
            "unexpected error: {error}"
        );
    }

    // ---- 流式集成测试：真实 TCP + MockRuntime 句柄驱动 stream_completion 全路径 ----

    fn sse_line(delta: &str) -> Vec<u8> {
        format!(
            "data: {}\n",
            serde_json::json!({"choices":[{"delta":{"content":delta}}]})
        )
        .into_bytes()
    }

    /// 本地脚本化 HTTP 服务器：按 (延迟ms, 字节) 序列下发响应体，可在结尾保持连接沉默。
    /// accept 循环允许同一测试内的多次请求（如后台润色任务）。
    async fn spawn_script_server(
        status_line: &'static str,
        content_type: &'static str,
        script: Vec<(u64, Vec<u8>)>,
        hold_open_ms: u64,
    ) -> std::net::SocketAddr {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let script = script.clone();
                tokio::spawn(async move {
                    let mut request = [0_u8; 8192];
                    let _ = socket.read(&mut request).await;
                    let head = format!("{status_line}\r\nContent-Type: {content_type}\r\nConnection: close\r\n\r\n");
                    if socket.write_all(head.as_bytes()).await.is_err() {
                        return;
                    }
                    for (delay_ms, bytes) in script {
                        if delay_ms > 0 {
                            tokio::time::sleep(Duration::from_millis(delay_ms)).await;
                        }
                        if socket.write_all(&bytes).await.is_err() {
                            return;
                        }
                        let _ = socket.flush().await;
                    }
                    if hold_open_ms > 0 {
                        tokio::time::sleep(Duration::from_millis(hold_open_ms)).await;
                    }
                });
            }
        });
        addr
    }

    /// 接收完整请求后故意不发响应头，用于覆盖 reqwest::send 等待阶段的取消。
    async fn spawn_delayed_header_server(delay_ms: u64) -> (std::net::SocketAddr, Arc<AtomicBool>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let request_received = Arc::new(AtomicBool::new(false));
        let signal = request_received.clone();
        tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = [0_u8; 8192];
            let _ = socket.read(&mut request).await;
            signal.store(true, Ordering::SeqCst);
            tokio::time::sleep(Duration::from_millis(delay_ms)).await;
            let body = r#"{"choices":[{"message":{"content":"太迟了"}}]}"#;
            let response=format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",body.len(),body);
            let _ = socket.write_all(response.as_bytes()).await;
        });
        (addr, request_received)
    }

    /// 立即发送非 SSE 响应头但延迟 JSON 正文，用于覆盖 response.json 等待阶段。
    async fn spawn_delayed_json_body_server(
        delay_ms: u64,
    ) -> (std::net::SocketAddr, Arc<AtomicBool>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let headers_sent = Arc::new(AtomicBool::new(false));
        let signal = headers_sent.clone();
        tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = [0_u8; 8192];
            let _ = socket.read(&mut request).await;
            let body = r#"{"choices":[{"message":{"content":"太迟了"}}]}"#;
            let head=format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",body.len());
            if socket.write_all(head.as_bytes()).await.is_err() {
                return;
            }
            let _ = socket.flush().await;
            signal.store(true, Ordering::SeqCst);
            tokio::time::sleep(Duration::from_millis(delay_ms)).await;
            let _ = socket.write_all(body.as_bytes()).await;
        });
        (addr, headers_sent)
    }

    struct EventTap {
        deltas: Arc<Mutex<Vec<String>>>,
        dones: Arc<Mutex<Vec<String>>>,
    }

    fn tap_stream_events(handle: &crate::runtime::AppHandle) -> EventTap {
        use tauri::Listener;
        let deltas: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let dones: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        {
            let sink = deltas.clone();
            handle.listen_any("stream-chunk", move |e| {
                sink.lock().unwrap().push(e.payload().to_string())
            });
        }
        {
            let sink = dones.clone();
            handle.listen_any("stream-done", move |e| {
                sink.lock().unwrap().push(e.payload().to_string())
            });
        }
        EventTap { deltas, dones }
    }

    fn joined_deltas(tap: &EventTap, request_id: &str) -> String {
        tap.deltas
            .lock()
            .unwrap()
            .iter()
            .filter_map(|p| serde_json::from_str::<serde_json::Value>(p).ok())
            .filter(|v| v["request_id"] == request_id)
            .map(|v| v["delta"].as_str().unwrap_or_default().to_string())
            .collect()
    }

    fn done_cancelled(tap: &EventTap, request_id: &str) -> bool {
        let dones = tap.dones.lock().unwrap();
        let payload = dones
            .iter()
            .find(|p| p.contains(request_id))
            .expect("应有 stream-done 事件");
        serde_json::from_str::<serde_json::Value>(payload).unwrap()["cancelled"]
            .as_bool()
            .unwrap()
    }

    fn test_runtime() -> tokio::runtime::Runtime {
        tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .build()
            .unwrap()
    }

    #[test]
    fn stream_completion_reassembles_fragmented_sse_over_real_network() {
        let app = crate::runtime::test_app();
        let handle = app.handle().clone();
        let tap = tap_stream_events(&handle);
        let state = AppState::default();
        let out = test_runtime().block_on(async {
            let line = sse_line("你好");
            // 在「好」(E5 A5 BD) 的字节序列中间切开，模拟真实网络分片截断多字节字符。
            let cut = line.iter().position(|&b| b == 0xE5).unwrap() + 1;
            let script = vec![
                (0, line[..cut].to_vec()),
                (30, line[cut..].to_vec()),
                (30, sse_line("世界")),
                (30, b"data: [DONE]\n".to_vec()),
            ];
            let addr = spawn_script_server("HTTP/1.1 200 OK", "text/event-stream", script, 0).await;
            stream_completion(
                &handle,
                &state,
                &provider(format!("http://{addr}")),
                "m",
                0.7,
                vec![],
                "req-frag",
            )
            .await
            .unwrap()
        });
        assert_eq!(out, "你好世界");
        assert_eq!(
            joined_deltas(&tap, "req-frag"),
            "你好世界",
            "事件增量与返回值一致，无乱码"
        );
        assert!(!done_cancelled(&tap, "req-frag"));
    }

    #[test]
    fn cancel_mid_stream_returns_partial_output_promptly() {
        let app = crate::runtime::test_app();
        let handle = app.handle().clone();
        let tap = tap_stream_events(&handle);
        let state = AppState::default();
        let started = Instant::now();
        let out = test_runtime().block_on(async {
            // 只发第一段，之后连接保持沉默 30 秒：若取消失效，用时断言会明确失败。
            let script = vec![(0, sse_line("第一段"))];
            let addr =
                spawn_script_server("HTTP/1.1 200 OK", "text/event-stream", script, 30_000).await;
            let mock = provider(format!("http://{addr}"));
            let stream = stream_completion(&handle, &state, &mock, "m", 0.7, vec![], "req-cancel");
            let first_chunk = tap.deltas.clone();
            let canceller = async {
                let deadline = Instant::now() + Duration::from_secs(5);
                while first_chunk.lock().unwrap().is_empty() {
                    assert!(Instant::now() < deadline, "5 秒内未收到首个增量");
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
                state.cancel("req-cancel");
            };
            let (result, _) = tokio::join!(stream, canceller);
            result.unwrap()
        });
        assert_eq!(out, "第一段", "取消返回已产出的部分文本");
        assert!(
            started.elapsed() < Duration::from_secs(10),
            "取消应立即返回，而不是等服务器挂断"
        );
        assert!(
            done_cancelled(&tap, "req-cancel"),
            "done 事件应标记 cancelled"
        );
    }

    #[test]
    fn cancel_while_waiting_for_response_headers_returns_promptly() {
        let app = crate::runtime::test_app();
        let handle = app.handle().clone();
        let tap = tap_stream_events(&handle);
        let state = AppState::default();
        let started = Instant::now();
        let out = test_runtime().block_on(async {
            let (addr, received) = spawn_delayed_header_server(5_000).await;
            let mock = provider(format!("http://{addr}"));
            let stream = stream_completion(
                &handle,
                &state,
                &mock,
                "m",
                0.7,
                vec![],
                "req-header-cancel",
            );
            let canceller = async {
                let deadline = Instant::now() + Duration::from_secs(2);
                while !received.load(Ordering::SeqCst) {
                    assert!(Instant::now() < deadline, "服务器 2 秒内未收到请求");
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
                state.cancel("req-header-cancel");
            };
            let (result, _) = tokio::join!(stream, canceller);
            result.unwrap()
        });
        assert!(out.is_empty());
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "停止不应等待服务器返回响应头"
        );
        assert!(done_cancelled(&tap, "req-header-cancel"));
    }

    #[test]
    fn cancel_while_waiting_for_non_sse_body_returns_promptly() {
        let app = crate::runtime::test_app();
        let handle = app.handle().clone();
        let tap = tap_stream_events(&handle);
        let state = AppState::default();
        let started = Instant::now();
        let out = test_runtime().block_on(async {
            let (addr, headers_sent) = spawn_delayed_json_body_server(5_000).await;
            let mock = provider(format!("http://{addr}"));
            let stream =
                stream_completion(&handle, &state, &mock, "m", 0.7, vec![], "req-json-cancel");
            let canceller = async {
                let deadline = Instant::now() + Duration::from_secs(2);
                while !headers_sent.load(Ordering::SeqCst) {
                    assert!(Instant::now() < deadline, "服务器 2 秒内未发送 JSON 响应头");
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
                state.cancel("req-json-cancel");
            };
            let (result, _) = tokio::join!(stream, canceller);
            result.unwrap()
        });
        assert!(out.is_empty());
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "停止不应等待非流式 JSON 正文"
        );
        assert!(done_cancelled(&tap, "req-json-cancel"));
    }

    #[test]
    fn silent_stream_hits_idle_timeout() {
        let app = crate::runtime::test_app();
        let handle = app.handle().clone();
        let err = test_runtime().block_on(async {
            let script = vec![(0, sse_line("开头"))];
            let addr =
                spawn_script_server("HTTP/1.1 200 OK", "text/event-stream", script, 20_000).await;
            let flag = AtomicBool::new(false);
            stream_inner(
                &handle,
                &provider(format!("http://{addr}")),
                "m",
                0.7,
                vec![],
                "req-idle",
                &flag,
                Duration::from_millis(400),
            )
            .await
            .unwrap_err()
        });
        assert!(err.contains("响应中断"), "空闲超时应给出断流错误：{err}");
    }

    #[test]
    fn non_sse_response_falls_back_to_single_chunk() {
        let app = crate::runtime::test_app();
        let handle = app.handle().clone();
        let tap = tap_stream_events(&handle);
        let state = AppState::default();
        let out = test_runtime().block_on(async {
            let body = serde_json::json!({"choices":[{"message":{"content":"整段回复"}}]})
                .to_string()
                .into_bytes();
            let addr =
                spawn_script_server("HTTP/1.1 200 OK", "application/json", vec![(0, body)], 0)
                    .await;
            stream_completion(
                &handle,
                &state,
                &provider(format!("http://{addr}")),
                "m",
                0.7,
                vec![],
                "req-json",
            )
            .await
            .unwrap()
        });
        assert_eq!(out, "整段回复");
        assert_eq!(
            joined_deltas(&tap, "req-json"),
            "整段回复",
            "非流式响应作为单个增量发给前端"
        );
    }

    #[test]
    fn http_error_status_maps_to_friendly_message() {
        let app = crate::runtime::test_app();
        let handle = app.handle().clone();
        let state = AppState::default();
        let err = test_runtime().block_on(async {
            let addr = spawn_script_server(
                "HTTP/1.1 401 Unauthorized",
                "application/json",
                vec![(0, b"{}".to_vec())],
                0,
            )
            .await;
            stream_completion(
                &handle,
                &state,
                &provider(format!("http://{addr}")),
                "m",
                0.7,
                vec![],
                "req-401",
            )
            .await
            .unwrap_err()
        });
        assert!(
            err.contains("鉴权失败"),
            "401 应映射为可读的鉴权错误：{err}"
        );
    }
}
