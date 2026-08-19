// 便携版打包（v3.0）：release exe + portable.txt + 说明，产出绿色解压即用的 zip。
// 仅在存在 Windows release exe 时执行；其他平台或未构建时安静跳过（CI 三平台兼容）。
import fs from "node:fs";
import path from "node:path";
import AdmZip from "adm-zip";

const root = process.cwd();
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const exe = path.join(root, "src-tauri", "target", "release", "character-theater.exe");

if (!fs.existsSync(exe)) {
  console.log("PORTABLE_SKIP 未找到 release exe（非 Windows 或尚未构建）");
  process.exit(0);
}

const readme = [
  `Links ${pkg.version} 便携版`,
  "",
  "使用方法：把整个文件夹解压到任意位置，双击 character-theater.exe 即可。",
  "所有数据（角色、对话、记忆、资料、附件）保存在同目录的 data/ 文件夹，随文件夹整体拷贝即可迁移。",
  "API Key 保存在 data/secrets.dat（本机混淆），不会写入系统凭据管理器。",
  "",
  "运行要求：Windows 10/11，需要 Microsoft Edge WebView2 运行时（Win11 自带；",
  "缺少时可到 https://developer.microsoft.com/microsoft-edge/webview2/ 安装）。",
].join("\r\n");

const zip = new AdmZip();
zip.addLocalFile(exe);
zip.addFile("portable.txt", Buffer.from("portable", "utf8"));
zip.addFile("说明.txt", Buffer.from(readme, "utf8"));

const outDir = path.join(root, "src-tauri", "target", "release", "bundle", "portable");
fs.mkdirSync(outDir, { recursive: true });
const out = path.join(outDir, `Links_${pkg.version}_portable.zip`);
zip.writeZip(out);
const size = fs.statSync(out).size;
console.log(`PORTABLE_OK ${path.relative(root, out)} ${size} bytes`);
