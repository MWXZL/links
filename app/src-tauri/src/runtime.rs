//! 编译目标运行时与测试用的应用外壳。
//!
//! 这两样东西过去长在 crate 根（`lib.rs`）上，于是 storage / secrets / ai /
//! migrations 四个模块都要 `use crate::AppHandle`——反过来依赖那个 4300 行的
//! 命令层。搬到这里之后共享中枢是这个二十来行的文件，而不是命令层。
//!
//! 说清楚它没做到什么：搬家**没有解开任何耦合**，四个模块照样依赖一个共享
//! 定义，只是那个定义所在的文件从 4300 行变成 20 行。它的实际价值是把
//! 「以后要把 54 个命令拆成子模块」这件事的前提准备好，不是本身就省了什么。
//!
//! 还有一条要说明的边界：`test_app()` 里引了 `ai::AppState`，所以 runtime 与 ai
//! 在**测试构建**下互相引用（Rust 允许模块成环）。生产构建里这个函数被
//! `#[cfg(test)]` 整个去掉，runtime 不依赖 crate 里任何东西。

/// 生产构建即 Wry 句柄（与历史行为完全一致）；测试编译换成 MockRuntime，
/// 让单测能构造真实 AppHandle 驱动命令层。发布二进制不含任何 mock 代码。
#[cfg(not(test))]
pub type AppHandle = tauri::AppHandle<tauri::Wry>;
#[cfg(test)]
pub type AppHandle = tauri::AppHandle<tauri::test::MockRuntime>;

/// 测试专用：构造带 AppState 的 MockRuntime 应用，配合 `storage::test_env`
/// 的数据目录改道即可在临时目录里驱动真实命令函数。
#[cfg(test)]
pub(crate) fn test_app() -> tauri::App<tauri::test::MockRuntime> {
    tauri::test::mock_builder()
        .manage(crate::ai::AppState::default())
        .build(tauri::test::mock_context(tauri::test::noop_assets()))
        .expect("构建 mock 应用失败")
}
