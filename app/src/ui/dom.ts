/** Small DOM helpers shared by UI modules. */
export const $ = <T extends Element>(s: string): T => {
  const e = document.querySelector<T>(s);
  if (!e) throw new Error(`缺少界面元素 ${s}`);
  return e;
};

// 转义只有一份实现，在 domain.ts（下层）。这里保留同名再导出，是为了让 ui/* 那些
// `import { esc } from "./dom"` 一行都不用改——同时也堵住「在这儿再写一份」的路。
export { esc } from "../domain";

export const id = (p: string) => `${p}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

export const time = (ts?: number) =>
  new Date((ts ?? Math.floor(Date.now() / 1000)) * 1000).toLocaleTimeString("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
  });

export const now = () => Math.floor(Date.now() / 1000);

export function insertAtCursor(el: HTMLTextAreaElement, text: string) {
  const start = el.selectionStart ?? el.value.length;
  const end = el.selectionEnd ?? el.value.length;
  el.value = el.value.slice(0, start) + text + el.value.slice(end);
  const pos = start + text.length;
  el.setSelectionRange(pos, pos);
  el.focus();
  resizeTextarea(el);
}

export function resizeTextarea(el: HTMLTextAreaElement) {
  el.style.height = "auto";
  el.style.height = Math.min(el.scrollHeight, 140) + "px";
}
