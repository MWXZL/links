// 安装状态探针：给覆盖升级验证做 before/after 快照。
// 只读，不改任何东西。输出 JSON 便于比对。
const { execFileSync } = require("child_process");
const fs = require("fs");
const path = require("path");

function ps(cmd) {
  try {
    return execFileSync(
      "powershell",
      ["-NoProfile", "-NonInteractive", "-Command", "[Console]::OutputEncoding=[Text.Encoding]::UTF8; " + cmd],
      { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 },
    ).trim();
  } catch (e) {
    return "";
  }
}

const UNINST = "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall";

// 1. 卸载条目（应用列表里看到的就是这些）
const uninstallEntries = ps(
  `Get-ChildItem '${UNINST}' -ErrorAction SilentlyContinue | ForEach-Object {
     $p=$_; $n=Split-Path $p.Name -Leaf;
     $dn=$p.GetValue('DisplayName'); $dv=$p.GetValue('DisplayVersion');
     $pub=$p.GetValue('Publisher'); $loc=$p.GetValue('InstallLocation');
     if ($dn -match 'Links|角色剧场' -or $n -match 'Links|角色剧场|character') {
       "$n|$dn|$dv|$pub|$loc"
     }
   }`,
)
  .split(/\r?\n/)
  .filter(Boolean);

// 2. 安装目录
const localAppData = process.env.LOCALAPPDATA || "";
const installDirs = ["Links", "角色剧场"]
  .map((n) => path.join(localAppData, n))
  .filter((d) => fs.existsSync(d))
  .map((d) => ({
    dir: d,
    files: fs.readdirSync(d).sort(),
  }));

// 3. 厂商键（NSIS 用它找上次安装位置）
const manuKeys = ["Links", "Character Theater"]
  .map((m) => {
    const out = ps(
      `$k=Get-Item 'HKCU:\\Software\\${m}' -ErrorAction SilentlyContinue;
       if ($k) { $k.GetSubKeyNames() | ForEach-Object { $s=$k.OpenSubKey($_); "$_ => $($s.GetValue(''))" } }`,
    );
    return { manufacturer: m, exists: out !== "" || ps(`Test-Path 'HKCU:\\Software\\${m}'`) === "True", sub: out.split(/\r?\n/).filter(Boolean) };
  })
  .filter((x) => x.exists);

// 4. 快捷方式
const shortcuts = [];
for (const base of [
  path.join(process.env.APPDATA || "", "Microsoft", "Windows", "Start Menu", "Programs"),
  path.join(process.env.USERPROFILE || "", "Desktop"),
  path.join(process.env.PUBLIC || "", "Desktop"),
]) {
  if (!fs.existsSync(base)) continue;
  for (const e of fs.readdirSync(base)) {
    if (/^(Links|角色剧场)\.lnk$/i.test(e)) {
      const full = path.join(base, e);
      const target = ps(
        `$sh=New-Object -ComObject WScript.Shell; $sh.CreateShortcut('${full.replace(/'/g, "''")}').TargetPath`,
      );
      shortcuts.push({ link: full, target });
    }
  }
}

// 5. 数据目录（改名后必须沿用同一个）
const dataDir = path.join(process.env.APPDATA || "", "CharacterTheater", "data");
let data = { path: dataDir, exists: false };
if (fs.existsSync(dataDir)) {
  const list = fs.readdirSync(dataDir).sort();
  let charCount = null;
  const cf = path.join(dataDir, "characters.json");
  if (fs.existsSync(cf)) {
    try {
      const j = JSON.parse(fs.readFileSync(cf, "utf8"));
      charCount = Array.isArray(j) ? j.length : Array.isArray(j.characters) ? j.characters.length : null;
    } catch {}
  }
  const vf = path.join(dataDir, "data_version.json");
  data = {
    path: dataDir,
    exists: true,
    entries: list,
    characters: charCount,
    version: fs.existsSync(vf) ? fs.readFileSync(vf, "utf8").trim() : null,
    hasSecrets: fs.existsSync(path.join(dataDir, "secrets.dat")),
  };
}

console.log(JSON.stringify({ uninstallEntries, installDirs, manuKeys, shortcuts, data }, null, 2));
