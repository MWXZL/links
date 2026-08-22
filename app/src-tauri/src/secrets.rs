//! API Key 安全存储。
//!
//! 安装模式首选操作系统凭据管理器（Windows 凭据管理器 / macOS 钥匙串 /
//! Linux Secret Service），不可用时回退到数据目录。便携模式始终使用可随目录迁移的
//! `secrets.dat`，以轻量混淆保存。Key 永远不写入 `ai_providers.json`。

use crate::runtime::AppHandle;
use crate::storage::{config_dir, is_portable, read_json, write_json};
use base64::Engine as _;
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
    base64::engine::general_purpose::STANDARD.encode(&bytes)
}

fn deobfuscate(encoded: &str) -> Option<String> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(encoded)
        .ok()?;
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
    /// `secrets.dat` 是**已经装在用户机器上的**磁盘格式：换掉手写 base64 之后，
    /// 同一个 Key 必须还编码成同一串字节，否则老用户升级后所有 Key 静默失效
    /// （回退路径读不出来 = provider 未配置，界面上只会说「请先填 Key」）。
    /// 这些字面量是拿旧实现算出来的，不是重新生成的期望值。
    ///
    /// 第三个向量不是凑数的：前两个的编码结果里既没有 `+` `/` 也没有 `=`，
    /// 所以它们**分不出** `STANDARD` 和 `URL_SAFE`、也分不出带不带填充——实测把
    /// 引擎换成 `URL_SAFE` 或 `STANDARD_NO_PAD`，只有第三个向量会红。
    #[test]
    fn on_disk_format_is_unchanged() {
        assert_eq!(obfuscate("sk-abc123"), "EANMEwMARVdB");
        assert_eq!(obfuscate("带中文的密钥"), "htDHltnOkvP1yu7sgM7yjOCI");
        assert_eq!(obfuscate("密钥/测试"), "hsfnm/PGW4PHppzH8A==");
        assert_eq!(deobfuscate("EANMEwMARVdB").unwrap(), "sk-abc123");
        assert_eq!(deobfuscate("hsfnm/PGW4PHppzH8A==").unwrap(), "密钥/测试");
    }
}
