import type { SessionKind } from "../session";

/** 委派器读 `data-*` 的唯一两个入口。
 *
 *  **它们解决的是一类查不出来的错**：委派器的每个分支原先都把属性名写两遍——一遍在
 *  `t.matches("[data-star]")` 里做判定、一遍在 `t.getAttribute("data-star")` 里取值。
 *  两处写的名字不一致时 `tsc` 一声不响（两边都是普通字符串）、`getAttribute` 返回 `null`，
 *  于是 `Number(null)` 变 0、`"null".split(":")` 变一个假 kind——**按钮照样能点，动的是别的
 *  东西**。25 个分支里有 19 个是这么写的，而其中 15 个分支**没有任何测试点过**（量过），
 *  所以这一类错原先既不会被编译拦住，也不会有测试红。
 *
 *  名字在这里只写一次：判定与取值用的是同一个 `name`。 */

/** 元素**自己**带 `data-<name>` 时返回它的值（裸属性返回 `""`），否则返回 `null`。
 *  对应原来的 `t.matches("[data-x]") ? t.getAttribute("data-x") : …`。
 *
 *  `?? ""` 是给 `getAttribute` 的 `string | null` 签名用的，运行时到不了：变异过——把它
 *  改成 `?? null`，10 条测试全绿。裸属性的 `""` 是 `getAttribute` 自己给的（规范如此），
 *  不是这个兜底给的。测试里那条「裸属性给空串」照样留着：它押的是**契约**（六个无值分支
 *  靠它），换一种实现方式（比如 `hasAttribute` + `dataset`）时它仍然能红。 */
export function actionOnSelf(el: Element, name: string): string | null {
  return el.matches(`[data-${name}]`) ? el.getAttribute(`data-${name}`) ?? "" : null;
}

/** 从自己往上找最近一个带 `data-<name>` 的元素并取值，找不到返回 `null`。
 *  对应原来的 `t.closest("[data-x]")?.getAttribute("data-x")`——侧边栏那一圈用它：
 *  行上挂 `data-char`，行里的按钮挂 `data-edit-char`，点按钮时要能摸到外层那个 id。 */
export function actionOnOwner(el: Element, name: string): string | null {
  const owner = el.closest(`[data-${name}]`);
  return owner ? owner.getAttribute(`data-${name}`) ?? "" : null;
}

/** `kind:index` 载荷的唯一解析处。
 *
 *  **这是判定，不是强转**。原先五个分支各自写 `p[0] as "direct"|"group"`，而
 *  `historyOf(kind)` 是 `kind==="direct"?direct:groupHistory`——**任何不是 `"direct"` 的
 *  字符串都会落到群聊那条历史上**，包括 `"null"`、`""`、`"3"`。`data-del` 那个分支紧接着
 *  就 `splice` 加落盘，所以「静默落到另一条会话上」的后果是删错数据。
 *
 *  形状不对时返回 `null`：宁可这次点击没反应，也不许把动作派到另一条会话或另一个下标上。 */
export function kindIndex(raw: string | null): { kind: SessionKind; index: number } | null {
  if (raw === null) return null;
  const at = raw.indexOf(":");
  // 这条是冗余的：变异过——去掉之后 10 条测试全绿，因为没有冒号时 `slice(0, -1)` 也过不了
  // 下面那道 kind 判定。留着是想让「载荷必须有冒号」这件事在代码里说出来，不是当守卫使。
  if (at < 0) return null;
  const kind = raw.slice(0, at);
  if (kind !== "direct" && kind !== "group") return null;
  // 下标那半边走 actionIndex，别自己再写一遍 Number()：`"direct:"` 的下标是空串，
  // 而 `Number("")` 是 0 且 `Number.isInteger(0)` 为真——这一条是写测试时才炸出来的，
  // 手写版本会把「冒号后面什么都没有」当成第 0 条。
  const index = actionIndex(raw.slice(at + 1));
  if (index === null) return null;
  return { kind, index };
}

/** 纯下标载荷（`data-regen="3"` 这类）。`Number("")` 是 0、`Number(null)` 也是 0，
 *  两个都会指向第一条消息，所以空值必须和 0 区分开。 */
export function actionIndex(raw: string | null): number | null {
  if (raw === null || raw.trim() === "") return null;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : null;
}
