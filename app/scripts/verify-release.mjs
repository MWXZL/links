import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import AdmZip from "adm-zip";

const root = process.cwd();
const read = (name) => fs.readFileSync(path.join(root, name), "utf8");
const pkg = JSON.parse(read("package.json"));
const lock = JSON.parse(read("package-lock.json"));
const tauri = JSON.parse(read("src-tauri/tauri.conf.json"));
const cargo = read("src-tauri/Cargo.toml");
const cargoVersion = cargo.match(/^version\s*=\s*"([^"]+)"/m)?.[1];

assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
assert.equal(lock.version, pkg.version);
assert.equal(lock.packages[""].version, pkg.version);
assert.equal(tauri.version, pkg.version);
assert.equal(cargoVersion, pkg.version);
assert.equal(tauri.productName, "Links");
assert.ok(tauri.identifier && tauri.bundle.publisher && tauri.bundle.copyright);
assert.ok(tauri.app.security.csp && tauri.app.security.csp !== "null");
for (const icon of tauri.bundle.icon) {
  assert.ok(fs.existsSync(path.join(root, "src-tauri", icon)), `缺少图标: ${icon}`);
}
const appReadme = read("README.md");
assert.doesNotMatch(appReadme, /API Key.*明文保存/);
assert.doesNotMatch(appReadme, /正式版将迁移到系统安全凭据存储/);
assert.ok(fs.existsSync(path.join(root, "CHANGELOG.md")));
console.log(`RELEASE_METADATA_OK v${pkg.version} manifests icons csp docs`);

if (process.argv.includes("--artifacts")) {
  const bundleDir = path.join(root, "src-tauri", "target", "release", "bundle");
  const artifacts = [];
  let newestInput = 0;
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(exe|msi|zip)$/i.test(entry.name) && entry.name.includes(pkg.version)) artifacts.push(full);
    }
  };
  const scanInput = (entry) => {
    const full = path.join(root, entry);
    if (!fs.existsSync(full)) return;
    const stat = fs.statSync(full);
    if (stat.isDirectory()) {
      for (const child of fs.readdirSync(full)) scanInput(path.join(entry, child));
    } else {
      newestInput = Math.max(newestInput, stat.mtimeMs);
    }
  };
  for (const input of ["index.html", "package.json", "src", "src-tauri/Cargo.toml", "src-tauri/tauri.conf.json", "src-tauri/src", "src-tauri/icons", "characters/examples.json"]) scanInput(input);
  walk(bundleDir);
  assert.ok(artifacts.some((file) => file.toLowerCase().endsWith(".exe")), "缺少 NSIS EXE");
  assert.ok(artifacts.some((file) => file.toLowerCase().endsWith(".msi")), "缺少 MSI");
  const portable = artifacts.find((file) => file.toLowerCase().endsWith("portable.zip"));
  assert.ok(portable, "缺少 Windows 便携包 portable.zip");
  for (const file of artifacts) {
    const stat = fs.statSync(file);
    assert.ok(stat.size > 500_000 && stat.size < 100_000_000, `安装包体积异常: ${file}`);
    assert.ok(stat.mtimeMs >= newestInput, `安装包早于应用源码: ${file}`);
    const sha256 = crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
    console.log(`ARTIFACT_OK ${path.relative(root, file)} ${stat.size} bytes sha256=${sha256}`);
  }
  const portableEntries = new Set(new AdmZip(portable).getEntries().map((entry) => entry.entryName));
  for (const required of ["character-theater.exe", "portable.txt", "说明.txt"]) {
    assert.ok(portableEntries.has(required), `便携包缺少文件: ${required}`);
  }
  console.log(`PORTABLE_CONTENT_OK ${path.relative(root, portable)} exe marker readme`);
}
