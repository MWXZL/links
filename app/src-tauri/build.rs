fn main() {
    // Windows 清单改由下方链接器参数统一嵌入（内容与 tauri-build 默认清单等价），
    // 这样 lib 单测二进制也带清单——否则 muda 引用的 TaskDialogIndirect（仅存在于
    // comctl32 v6）会让测试 exe 在加载时报 STATUS_ENTRYPOINT_NOT_FOUND，而 cargo
    // 没有只作用于单测目标的链接参数指令（cargo#10937）。图标与版本信息仍由
    // tauri-build 正常嵌入，不受影响。
    let attributes = tauri_build::Attributes::new()
        .windows_attributes(tauri_build::WindowsAttributes::new_without_app_manifest());
    tauri_build::try_build(attributes).expect("failed to run tauri-build");

    if std::env::var_os("CARGO_CFG_WINDOWS").is_some() {
        let manifest = std::path::Path::new(&std::env::var("CARGO_MANIFEST_DIR").unwrap())
            .join("windows-app.manifest");
        println!("cargo::rustc-link-arg=/MANIFEST:EMBED");
        println!(
            "cargo::rustc-link-arg=/MANIFESTINPUT:{}",
            manifest.display()
        );
        println!("cargo::rerun-if-changed=windows-app.manifest");
    }
}
