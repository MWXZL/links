import { avatarLabel, contextSourceSummary, renderMarkdownLite } from "../domain";
import type { ChatMessage, GroupMessage } from "../types";
import { esc, time } from "./dom";
import { bubbleDomId } from "./chat-dom";
import { icon } from "./icons";

/** 气泡正文的唯一格式化入口：首屏渲染与流式增量补丁都走它。
 *  它本来就只有一份（原先长在 main.ts 上），搬到这里不是在修分叉，而是让它跟
 *  用它的标记待在一处——同一段文字「流着的时候」和「刷新之后」必须渲染成一个
 *  样子，这条约束现在有个明显的落点。 */
export function formatBubbleHtml(content: string): string {
  return content ? renderMarkdownLite(content) : "";
}

/** 每条消息气泡的可选装饰，逐条不同。 */
export interface BubbleOpts {
  error?: boolean;
  ts?: number;
  showAuthor?: boolean;
  synthetic?: boolean;
}

/** 气泡需要但不属于消息本身的三样东西。
 *  过去它们是 `session.multiSelect` / `session.selected` / `attachmentUrlCache`
 *  三个模块级引用，于是这段标记生成没法在测试里单独跑。做成参数之后
 *  本模块不 import session、不碰任何全局，纯函数进纯字符串出。 */
export interface BubbleEnv {
  multiSelect: boolean;
  selected: boolean;
  imageSrc: (path: string) => string;
}

/** 生成一条消息的完整 `<article>` 标记。
 *
 *  **这里铸造的每个 `data-*` 都是与事件委派的契约**：属性在这里造、动作类属性的
 *  处理器在 main.ts 的四处监听器里（委派器、回复、复制、图片查看），定位类的
 *  `data-bubble-id` 由 `chat-dom.ts` 消费。少一边不会编译错、不会有测试红，按钮
 *  只是点了没反应。`bubble.test.ts` 里那条「铸造的 data-* 必须都在已登记集合里」
 *  就是为这件事写的。 */
export function bubbleHtml(
  m: ChatMessage | GroupMessage,
  who: string,
  avatar: string,
  isUser: boolean,
  index: number,
  kind: "direct" | "group",
  opts: BubbleOpts | undefined,
  env: BubbleEnv,
): string {
  const content=m.content||"";
  const attachments=m.attachments||[];
  const replyTo=m.reply_to;
  const starred=!!m.starred;
  const read=(m as any).read!==undefined?(m as any).read:true;
  const replyBlock=replyTo?('<div class="reply-ref"><span class="reply-author">'+esc(replyTo.author)+'</span><span class="reply-text">'+esc(replyTo.preview)+'</span></div>'):"";
  const syntheticActions='<div class="bubble-actions"><button data-reply-transient title="回复" aria-label="回复">'+icon("reply")+'</button><button data-copy-transient title="复制" aria-label="复制">'+icon("copy")+'</button></div>';
  const actions=env.multiSelect?"":opts?.synthetic?syntheticActions:('<div class="bubble-actions"><button data-reply="'+kind+':'+index+'" title="回复" aria-label="回复">'+icon("reply")+'</button><button data-copy="'+kind+':'+index+'" title="复制" aria-label="复制">'+icon("copy")+'</button><button data-edit-msg="'+kind+':'+index+'" title="就地编辑" aria-label="就地编辑">'+icon("pen")+'</button><button data-star="'+kind+':'+index+'" title="'+(starred?"取消收藏":"收藏")+'" aria-label="'+(starred?"取消收藏":"收藏")+'" class="'+(starred?'on':'')+'">'+icon("star")+'</button><button data-branch="' + kind + ':' + index + '" title="从此分支" aria-label="从此分支">'+icon("gitBranch")+'</button>'+(isUser?"":(kind==="direct"?(opts?.error?'<button data-retry="'+index+'" title="重试">重试</button>':'<button data-regen="'+index+'" title="重新生成" aria-label="重新生成">'+icon("refresh")+'</button>'):""))+'<button data-del-'+kind+'="'+index+'" title="删除" aria-label="删除">'+icon("trash")+'</button></div>');
  const imgs=attachments.filter(a=>(a.mime||"").startsWith("image/"));
  const imgHtml=imgs.length?'<div class="bubble-images">'+imgs.map(a=>'<img data-att-path="'+esc(a.path)+'" alt="'+esc(a.name)+'" title="'+esc(a.name)+'" src="'+esc(env.imageSrc(a.path))+'" />').join("")+'</div>':"";
  const textHtml=(content||!imgHtml)?'<div class="bubble-text">'+formatBubbleHtml(content)+'</div>':"";
  const errCls=opts?.error?' error':"";
  const showAuthor=opts?.showAuthor!==false;
  const author=showAuthor?('<div class="message-author">'+(isUser?esc(who):('<span class="role-tag">'+esc(who)+'</span>'))+' <span class="msg-time">'+time(opts?.ts)+'</span>'+(starred?'<span class="msg-star" title="已收藏">'+icon("star","ui-icon inline-icon")+'</span>':"")+'</div>'):"";
  const tickHtml=isUser?('<span class="read-tick-float'+(read?'':' delivered')+'" title="'+(read?"已读":"已送达")+'">'+icon("checkCheck")+'</span>'):"";
  const srcSummary=isUser?"":contextSourceSummary((m as any).meta);
  const srcHtml=srcSummary?'<details class="ctx-sources"><summary>用了什么</summary><div>'+esc(srcSummary)+'</div></details>':"";
  const av=isUser?"":('<div class="avatar">'+esc(avatarLabel(who,avatar))+'</div>');
  const selCls=env.selected?' sel':"";
  const check=env.multiSelect&&!opts?.synthetic?'<label class="msg-check"><input type="checkbox" data-select="'+index+'"'+(env.selected?' checked':'')+' aria-label="选择消息"/></label>':"";
  return '<article class="message-row '+(isUser?'user':'assistant')+selCls+'" data-index="'+index+'" data-bubble-id="'+esc(bubbleDomId(kind,index,m.id))+'">'+check+av+'<div class="message-content">'+author+replyBlock+'<div class="bubble'+errCls+'">'+imgHtml+textHtml+actions+'</div>'+tickHtml+srcHtml+'</div></article>';
}
