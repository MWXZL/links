//! API Key 安全存储。
//!
//! 安装模式首选操作系统凭据管理器（Windows 凭据管理器 / macOS 钥匙串 /
//! Linux Secret Service），不可用时回退到数据目录。便携模式始终使用可随目录迁移的
//! `secrets.dat`，以轻量混淆保存。Key 永远不写入 `ai_providers.json`。

use crate::runtime::AppHandle;
use crate::storage::{config_dir, is_portable, read_json, write_json};
use std::collections::HashMap;

const SERVICE: &str = "CharacterTheater";
const FALLBACK_FILE: &str = "secrets.dat";
// 混淆密钥：仅用于让回退文件不以明文可读，不是强加密。真正的保护来自系统凭据管理器。
const OBFUSCATION_KEY: &[u8] = b"character-theater-secret-v1";

fn obfuscate(plain: &str) -> String {
    let bytes: Vec<u8> = plain
        .as_bytes()
        .iter()
        .enumerate()
        .map(|(i, b)| b ^ OBFUSCATION_KEY[i % OBFUSCATION_KEY.len()])
        .collect();
    base64_encode(&bytes)
}

fn deobfuscate(encoded: &str) -> Option<String> {
    let bytes = base64_decode(encoded)?;
    let plain: Vec<u8> = bytes
        .iter()
        .enumerate()
        .map(|(i, b)| b ^ OBFUSCATION_KEY[i % OBFUSCATION_KEY.len()])
        .collect();
    String::from_utf8(plain).ok()
}

fn fallback_path(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    Ok(config_dir(app)?.join(FALLBACK_FILE))
}
fn read_fallback(app: &AppHandle) -> HashMap<String, String> {
    fallback_path(app)
        .map(|p| read_json(&p))
        .unwrap_or_default()
}
fn write_fallback(app: &AppHandle, map: &HashMap<String, String>) -> Result<(), String> {
    write_json(&fallback_path(app)?, map, "凭据")
}

/// 写入 key。空字符串等价于删除。成功写入系统凭据后会清掉回退文件里的同名项。
pub fn set_secret(app: &AppHandle, id: &str, key: &str) -> Result<(), String> {
    if key.trim().is_empty() {
        return delete_secret(app, id);
    }
    if !is_portable() {
        if let Ok(entry) = keyring::Entry::new(SERVICE, id) {
            if entry.set_password(key).is_ok() {
                let mut map = read_fallback(app);
                if map.remove(id).is_some() {
                    let _ = write_fallback(app, &map);
                }
                return Ok(());
            }
        }
    }
    // 回退：混淆保存到 secrets.dat
    let mut map = read_fallback(app);
    map.insert(id.into(), obfuscate(key));
    write_fallback(app, &map)
}

/// 读取 key，先查系统凭据再查回退文件。
pub fn get_secret(app: &AppHandle, id: &str) -> Option<String> {
    if !is_portable() {
        if let Ok(entry) = keyring::Entry::new(SERVICE, id) {
            if let Ok(pw) = entry.get_password() {
                if !pw.is_empty() {
                    return Some(pw);
                }
            }
        }
    }
    read_fallback(app).get(id).and_then(|v| deobfuscate(v))
}

/// 删除 key（系统凭据 + 回退文件都清）。幂等。
pub fn delete_secret(app: &AppHandle, id: &str) -> Result<(), String> {
    if !is_portable() {
        if let Ok(entry) = keyring::Entry::new(SERVICE, id) {
            let _ = entry.delete_credential();
        }
    }
    let mut map = read_fallback(app);
    if map.remove(id).is_some() {
        write_fallback(app, &map)?;
    }
    Ok(())
}

// ---- 极简 base64（避免为回退路径引入额外依赖）----
const B64: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

fn base64_encode(data: &[u8]) -> String {
    let mut out = String::new();
    for chunk in data.chunks(3) {
        let b = [
            chunk[0],
            *chunk.get(1).unwrap_or(&0),
            *chunk.get(2).unwrap_or(&0),
        ];
        let n = ((b[0] as u32) << 16) | ((b[1] as u32) << 8) | (b[2] as u32);
        out.push(B64[((n >> 18) & 63) as usize] as char);
        out.push(B64[((n >> 12) & 63) as usize] as char);
        out.push(if chunk.len() > 1 {
            B64[((n >> 6) & 63) as usize] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            B64[(n & 63) as usize] as char
        } else {
            '='
        });
    }
    out
}

pub(crate) fn base64_decode(s: &str) -> Option<Vec<u8>> {
    let val = |c: u8| -> Option<u32> { B64.iter().position(|&x| x == c).map(|p| p as u32) };
    let clean: Vec<u8> = s
        .bytes()
        .filter(|&b| b != b'=' && !b.is_ascii_whitespace())
        .collect();
    let mut out = Vec::new();
    for chunk in clean.chunks(4) {
        let mut n = 0u32;
        let mut bits = 0;
        for &c in chunk {
            n = (n << 6) | val(c)?;
            bits += 6;
        }
        n <<= 24 - bits;
        let bytes = bits / 8;
        for i in 0..bytes {
            out.push((n >> (16 - i * 8)) as u8);
        }
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn obfuscation_roundtrips() {
        for s in ["sk-abc123", "", "带中文的密钥", "a"] {
            assert_eq!(deobfuscate(&obfuscate(s)).unwrap(), s);
        }
    }
    #[test]
    fn obfuscated_output_is_not_plaintext() {
        let key = "sk-super-secret-key";
        assert!(!obfuscate(key).contains("secret"));
    }
    #[test]
    fn base64_matches_known_vector() {
        assert_eq!(base64_encode(b"Man"), "TWFu");
        assert_eq!(base64_encode(b"Ma"), "TWE=");
        assert_eq!(base64_encode(b"M"), "TQ==");
        assert_eq!(base64_decode("TWFu").unwrap(), b"Man");
    }
}
