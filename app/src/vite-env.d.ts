/// <reference types="vite/client" />

// TypeScript 7 起，`import "./styles.css"` 这类「只为副作用」的非代码导入必须能找到类型
// 声明，否则报 TS2882；5.6 是静默放行的，所以升级前不需要这个文件。vite/client.d.ts 里
// 有 `declare module '*.css' {}`（连同 *.svg、?raw、?url 等 Vite 专有后缀），引一次就够。
// 别改成 `// @ts-ignore` 或关掉检查——那会把 Vite 其余资源导入的类型一起丢掉。
