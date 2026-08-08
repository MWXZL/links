import "./styles.css";
import { invoke, streamCommand } from "./api";
import type { AiProvider, Character, ChatMessage, ChatMode, ContextPreview, DataLocation, GroupChat, GroupMessage, KnowledgeDocument, Memory, MessageAttachment, ProviderTestResult, RetrievalHit } from "./types";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { BUILTIN_EMOJIS, characterStatusDots, clampFontScale, commonModelsFor, contextNote, contextSourceSummary, filterMembersByQuery, FONT_SCALE_KEY, type FontScale, formatSessionTime, isPinnedToBottom, LAST_SESSION_KEY, mentionQueryAt, normalizeMemberOrder, parseLastSession, previewText, renderEmojiTags, renderMarkdownLite, searchConversation, shouldShowTimeSep, sourceType, supportsVision, targetDimensions, toggleReaction, replySnapshot, CHAT_LANGUAGE_KEY, clampLanguage, greetingFor, type ChatLanguage, languageLabel } from "./domain";
import { $, esc, id, time, now, insertAtCursor, resizeTextarea } from "./ui/dom";

let providers:AiProvider[]=[];let characters:Character[]=[];let groups:GroupChat[]=[];let mode:ChatMode=null;let character:Character|null=null;let group:GroupChat|null=null;let direct:ChatMessage[]=[];let groupHistory:GroupMessage[]=[];let busy=false;let activeRequestId:string|null=null;let abortGroup=false;let editingCharacterId:string|null=null;let editingGroupId:string|null=null;let confirmResolve:((v:boolean)=>void)|null=null;let filter="";let editingMemberOrder:string[]=[];let pendingAttachments:MessageAttachment[]=[];const attachmentUrlCache=new Map<string,string>();let typingName:string|null=null;let streamPatchTimer:number|null=null;let stickToBottom=true;let providerReady=true;let mentionActive=false;let mentionIndex=0;let mentionCandidates:{id:string;name:string;avatar:string}[]=[];let mentionStart=-1;const directPreviews=new Map<string,{text:string;ts?:number}>();const groupPreviews=new Map<string,{text:string;ts?:number}>();const directContextNotes=new Map<string,string>();const directFullText=new Map<string,string>();const groupFullText=new Map<string,string>();let pendingReply:{author:string;preview:string}|null=null;let multiSelect=false;const selected=new Set<number>();const unread=new Map<string,number>();let editingIndex:number|null=null;let editingKind:"direct"|"group"|null=null;let reactTarget:{kind:"direct"|"group";index:number}|null=null;let chatLanguage:ChatLanguage="zh";let renderedDirectEnd=0;let renderedGroupEnd=0;

const charList=$("#char-list"),groupList=$("#group-list"),messages=$("#messages"),input=$<HTMLTextAreaElement>("#input"),sendBtn=$<HTMLButtonElement>("#send"),headerAvatar=$("#header-avatar"),headerName=$("#header-name"),headerStatus=$("#header-status"),continueBtn=$("#continue-group"),knowledgeBtn=$<HTMLButtonElement>("#knowledge-btn"),composerHint=$("#composer-hint"),emojiBtn=$<HTMLButtonElement>("#emoji-btn"),emojiPanel=$("#emoji-panel"),imageBtn=$<HTMLButtonElement>("#image-btn"),imageInput=$<HTMLInputElement>("#image-input"),pendingBox=$("#pending-attachments"),toastRoot=$("#toast-root"),lightbox=$("#lightbox"),lightboxImg=$<HTMLImageElement>("#lightbox-img"),setupBanner=$("#setup-banner"),setupBannerText=$("#setup-banner-text"),setupBannerBtn=$<HTMLButtonElement>("#setup-banner-btn"),mentionMenu=$("#mention-menu"),headerMoreBtn=$<HTMLButtonElement>("#header-more"),headerMenuPanel=$("#header-menu-panel");const replyChip=$("#reply-chip"),replyChipLabel=$("#reply-chip-label"),replyChipCancel=$("#reply-chip-cancel");const reactionPanel=$<HTMLElement>("#reaction-panel");const multiBar=$("#multi-bar"),multiCount=$("#multi-count"),multiDelete=$<HTMLButtonElement>("#multi-delete"),multiCancel=$("#multi-cancel");const favoritesOverlay=$("#favorites-overlay"),favoritesList=$("#favorites-list");const favoritesBtn=$("#favorites-btn"),multiBtn=$("#multi-btn");const scrollBottomBtn=$<HTMLButtonElement>("#scroll-bottom-btn");const charExportBtn=$<HTMLButtonElement>("#char-export"),charImportBtn=$<HTMLButtonElement>("#char-import"),charImportInput=$<HTMLInputElement>("#char-import-input");const backupAllBtn=$<HTMLButtonElement>("#backup-all"),backupList=$<HTMLSelectElement>("#backup-list"),backupRestoreBtn=$<HTMLButtonElement>("#backup-restore");
const charById=(x?:string)=>characters.find(c=>c.id===x);const providerById=(x:string)=>providers.find(p=>p.id===x);
function providerConfigured(p?:AiProvider|null){if(!p||!p.enabled||!p.api_url)return false;if(p.has_api_key)return true;return /localhost|127\.0\.0\.1/.test(p.api_url);}
function characterNeedsSetup(c:Character){return !providerConfigured(providerById(c.provider_id));}
function rememberDirectPreview(characterId:string,history:ChatMessage[]){directFullText.set(characterId,history.map(m=>m.content||"").join("\n"));const last=[...history].reverse().find(m=>(m.content||"").trim()||(m.attachments&&m.attachments.length));if(!last){directPreviews.delete(characterId);return;}const text=last.role==="user"?`我：${previewText(last.content||"【图片】")}`:previewText(last.content||"【图片】");directPreviews.set(characterId,{text,ts:last.ts});}
function rememberGroupPreview(groupId:string,history:GroupMessage[]){groupFullText.set(groupId,history.map(m=>m.content||"").join("\n"));const last=[...history].reverse().find(m=>(m.content||"").trim()&&m.content!=="（保持沉默）"&&m.content!=="（未发言）");if(!last){groupPreviews.delete(groupId);return;}const body=previewText(last.content||"");const text=last.sender_type==="user"?`我：${body}`:`${last.sender_name}：${body}`;groupPreviews.set(groupId,{text,ts:last.ts});}
async function warmSidebarPreviews(){await Promise.all([
  ...characters.map(async c=>{try{const h=await invoke<ChatMessage[]>("load_conversation",{characterId:c.id});rememberDirectPreview(c.id,h);}catch{/* ignore */}}),
  ...groups.map(async g=>{try{const h=await invoke<GroupMessage[]>("load_group_conversation",{groupId:g.id});rememberGroupPreview(g.id,h);}catch{/* ignore */}}),
]);}

const resize = () => resizeTextarea(input);
function renderEmojiPanel(){emojiPanel.innerHTML=BUILTIN_EMOJIS.map(e=>`<button type="button" data-emoji="${esc(e.emoji)}" title="${esc(e.name)}">${e.emoji}</button>`).join("");}
function toggleEmojiPanel(force?:boolean){const open=force??emojiPanel.classList.contains("hidden");emojiPanel.classList.toggle("hidden",!open);if(open)emojiBtn.setAttribute("aria-expanded","true");else emojiBtn.setAttribute("aria-expanded","false");}
function closeEmojiPanel(){emojiPanel.classList.add("hidden");emojiBtn.setAttribute("aria-expanded","false");}


// --- feedback / media ---
function toast(msg:string,kind:"ok"|"error"|"info"="info"){const el=document.createElement("div");el.className=("toast "+(kind==="info"?"":kind)).trim();el.textContent=msg;toastRoot.appendChild(el);setTimeout(()=>{el.classList.add("leaving");setTimeout(()=>el.remove(),220);},3200);}
function openLightbox(src:string){if(!src)return;lightboxImg.src=src;lightbox.classList.remove("hidden");}
function closeLightbox(){lightbox.classList.add("hidden");lightboxImg.removeAttribute("src");}

// --- session / provider readiness ---
function saveLastSession(){if(mode==="direct"&&character)localStorage.setItem(LAST_SESSION_KEY,JSON.stringify({type:"direct",id:character.id}));else if(mode==="group"&&group)localStorage.setItem(LAST_SESSION_KEY,JSON.stringify({type:"group",id:group.id}));}
function applyFontScale(v:FontScale){document.documentElement.setAttribute("data-font",v);localStorage.setItem(FONT_SCALE_KEY,v);[...$("#font-size-picker").querySelectorAll("[data-font]")].forEach(b=>b.classList.toggle("active",b.getAttribute("data-font")===v));}function renderLangPicker(){[...$("#lang-picker").querySelectorAll("[data-lang]")].forEach(b=>b.classList.toggle("active",b.getAttribute("data-lang")===chatLanguage));}function applyChatLanguage(v:ChatLanguage){chatLanguage=v;localStorage.setItem(CHAT_LANGUAGE_KEY,v);renderLangPicker();if(mode)renderHistory();toast("对话语言："+languageLabel(v),"ok");}
function renderScrollBtn(){scrollBottomBtn.classList.toggle("hidden",stickToBottom);}
function noteScrollPin(){stickToBottom=isPinnedToBottom(messages);if(stickToBottom)clearUnread();renderScrollBtn();}
function scrollMessagesIfPinned(force=false){if(force||stickToBottom)messages.scrollTop=messages.scrollHeight;}
async function refreshProviderReady(){try{providerReady=await invoke<boolean>("has_any_provider");}catch{providerReady=providers.some(p=>p.enabled&&p.api_url&&(p.has_api_key||/localhost|127\.0\.0\.1/.test(p.api_url)));}renderSetupBanner();}
function renderSetupBanner(){if(providerReady){setupBanner.classList.add("hidden");return;}setupBanner.classList.remove("hidden");setupBannerText.textContent="先连接一个模型，才能开口";}
function closeHeaderMenu(){headerMenuPanel.classList.add("hidden");headerMoreBtn.setAttribute("aria-expanded","false");}
function toggleHeaderMenu(){const open=headerMenuPanel.classList.contains("hidden");headerMenuPanel.classList.toggle("hidden",!open);headerMoreBtn.setAttribute("aria-expanded",open?"true":"false");}
function openSettings(){renderProviders();void showDataLocation();void refreshBackups();settings.classList.remove("hidden");}
function currentGroupMembers(){if(!group)return [] as {id:string;name:string;avatar:string}[];return group.member_ids.map(id=>{const c=charById(id);return c?{id:c.id,name:c.name,avatar:c.avatar||"🎭"}:null;}).filter((x):x is {id:string;name:string;avatar:string}=>!!x);}
function closeMentionMenu(){mentionActive=false;mentionCandidates=[];mentionIndex=0;mentionStart=-1;mentionMenu.classList.add("hidden");mentionMenu.innerHTML="";}
function renderMentionMenu(){if(!mentionActive||!mentionCandidates.length){mentionMenu.classList.add("hidden");mentionMenu.innerHTML="";return;}mentionMenu.classList.remove("hidden");mentionMenu.innerHTML=mentionCandidates.map((m,i)=>`<button type="button" role="option" class="mention-item${i===mentionIndex?" active":""}" data-mention-i="${i}"><span class="avatar">${esc(m.avatar)}</span><span>${esc(m.name)}</span></button>`).join("");}
function updateMentionFromInput(){if(mode!=="group"||!group){closeMentionMenu();return;}const cursor=input.selectionStart??input.value.length;const hit=mentionQueryAt(input.value,cursor);if(!hit){closeMentionMenu();return;}mentionStart=hit.start;mentionCandidates=filterMembersByQuery(currentGroupMembers(),hit.query);mentionActive=mentionCandidates.length>0;if(!mentionActive){mentionMenu.classList.add("hidden");mentionMenu.innerHTML="";return;}if(mentionIndex>=mentionCandidates.length)mentionIndex=0;renderMentionMenu();}
function applyMention(i=mentionIndex){const m=mentionCandidates[i];if(!m||mentionStart<0)return;const cursor=input.selectionStart??input.value.length;const before=input.value.slice(0,mentionStart);const after=input.value.slice(cursor);const insert="@"+m.name+" ";input.value=before+insert+after;const pos=before.length+insert.length;input.setSelectionRange(pos,pos);closeMentionMenu();resize();input.focus();}

function directStatusHtml(c:Character){if(characterNeedsSetup(c))return '<span class="dot warn"></span>离线 · 需配置';const note=directContextNotes.get(c.id);return '<span class="dot online"></span>在线'+(note?'<span class="ctx-note">'+esc(note)+'</span>':"");}
function setTyping(name:string|null){typingName=name;if(!mode)return;if(name){headerStatus.innerHTML='<span class="dot"></span><span class="typing-label">'+esc(name)+' 正在输入…</span>';}else if(mode==="direct"&&character){headerStatus.innerHTML=directStatusHtml(character);}else if(mode==="group"&&group){headerStatus.innerHTML='<span class="dot online"></span>在线 · '+group.member_ids.length+' 位角色';}}
function formatBubbleHtml(content:string){return content?renderEmojiTags(renderMarkdownLite(content)):"";}
function typingBubbleHtml(name:string,avatar:string){return '<article class="message-row assistant typing-row" data-typing="1"><div class="avatar">'+esc(avatar)+'</div><div class="message-content"><div class="message-author">'+esc(name)+'</div><div class="bubble"><span></span><span></span><span></span></div></div></article>';}
function patchStreamingBubble(kind:"direct"|"group"){const rows=[...messages.querySelectorAll(".message-row")];const filtered=rows.filter(r=>!r.hasAttribute("data-typing"));const last=filtered[filtered.length-1] as HTMLElement|undefined;if(!last||!last.classList.contains("assistant")){renderHistory();return;}const content=kind==="direct"?(direct[direct.length-1]?.content??""):(groupHistory[groupHistory.length-1]?.content??"");let textEl=last.querySelector(".bubble-text") as HTMLElement|null;if(!textEl){const bubble=last.querySelector(".bubble");if(!bubble){renderHistory();return;}textEl=document.createElement("div");textEl.className="bubble-text";bubble.appendChild(textEl);}textEl.innerHTML=formatBubbleHtml(content);scrollMessagesIfPinned();}
function scheduleStreamPatch(kind:"direct"|"group"){if(streamPatchTimer!=null)return;streamPatchTimer=window.setTimeout(()=>{streamPatchTimer=null;patchStreamingBubble(kind);},40);}
async function copyText(text:string){try{await navigator.clipboard.writeText(text);toast("已复制","ok");}catch{toast("复制失败","error");}}

async function attachmentUrl(path:string):Promise<string>{const cached=attachmentUrlCache.get(path);if(cached)return cached;const url=await invoke<string>("load_attachment_data_url",{relativePath:path});attachmentUrlCache.set(path,url);return url;}
function renderPending(){if(!pendingAttachments.length){pendingBox.classList.add("hidden");pendingBox.innerHTML="";updateVisionHint();return;}pendingBox.classList.remove("hidden");pendingBox.innerHTML=pendingAttachments.map((a,i)=>`<div class="pending-att" data-pending="${i}"><img alt="${esc(a.name)}" src="${esc(attachmentUrlCache.get(a.path)??"")}" /><button type="button" data-remove-pending="${i}" title="移除">✕</button></div>`).join("");updateVisionHint();void Promise.all(pendingAttachments.map(async(a,i)=>{if(attachmentUrlCache.has(a.path))return;try{const url=await attachmentUrl(a.path);const img=pendingBox.querySelector(`[data-pending="${i}"] img`) as HTMLImageElement|null;if(img)img.src=url;}catch{/* ignore */}}));}
function updateVisionHint(){let hint=composerHint;const model=mode==="direct"?character?.model:null;const noVision=!!pendingAttachments.length&&mode==="direct"&&model&&!supportsVision(model);const groupPartial=!!pendingAttachments.length&&mode==="group";const base="Enter 发送 · Shift+Enter 换行 · 表情转文字";if(noVision)hint.textContent=`${base} · 当前模型无法看图，将以文字说明代替`;else if(groupPartial)hint.textContent=`${base} · 部分角色可能无法看图`;else if(pendingAttachments.length)hint.textContent=`${base} · 已选 ${pendingAttachments.length} 张图`;else hint.textContent=`${base} · 无视觉模型收图片说明`;}
function fileToDataUrl(file:File):Promise<string>{return new Promise((resolve,reject)=>{const r=new FileReader();r.onload=()=>resolve(String(r.result||""));r.onerror=()=>reject(r.error);r.readAsDataURL(file);});}
async function compressImage(file:File):Promise<string>{const dataUrl=await fileToDataUrl(file);if(file.type==="image/gif")return dataUrl;const img=new Image();await new Promise<void>((res,rej)=>{img.onload=()=>res();img.onerror=()=>rej(new Error("解码图片失败"));img.src=dataUrl;});const dim=targetDimensions(img.naturalWidth,img.naturalHeight);if(dim.w===img.naturalWidth&&dim.h===img.naturalHeight&&file.size<=1024*1024)return dataUrl;const canvas=document.createElement("canvas");canvas.width=dim.w;canvas.height=dim.h;const ctx=canvas.getContext("2d");if(!ctx)return dataUrl;ctx.drawImage(img,0,0,dim.w,dim.h);return canvas.toDataURL("image/jpeg",0.85);}
async function addImageFiles(files:FileList|File[]){const list=[...files].filter(f=>f.type.startsWith("image/")||/\.(jpe?g|png|webp|gif)$/i.test(f.name));if(!list.length)return;if(pendingAttachments.length+list.length>3){toast("一次最多发送 3 张图片","error");return;}for(const file of list){if(file.size>4*1024*1024){toast(`图片过大（${file.name}），单张不超过 4MB`,"error");continue;}let dataUrl:string;try{dataUrl=await compressImage(file);}catch{try{dataUrl=await fileToDataUrl(file);}catch(e){toast(String(e),"error");continue;}}try{const att=await invoke<MessageAttachment>("save_chat_image",{name:file.name,dataUrl});attachmentUrlCache.set(att.path,dataUrl);pendingAttachments.push(att);}catch(e){toast(String(e),"error");}}renderPending();}
function clearPending(){pendingAttachments=[];renderPending();}


// --- chat chrome ---
function setBusy(value:boolean){busy=value;/* keep input/emoji/image usable while generating */if(value)closeEmojiPanel();const canSend=!!mode;sendBtn.disabled=!canSend;sendBtn.classList.toggle("stop",value);sendBtn.innerHTML=value?"■":'<svg viewBox="0 0 24 24" width="20" height="20"><path fill="currentColor" d="M3.4 20.4l17.45-7.48a1 1 0 0 0 0-1.84L3.4 3.6a1 1 0 0 0-1.39 1.02l1.1 6.6a1 1 0 0 0 .85.83l9.14 1.35-9.14 1.35a1 1 0 0 0-.85.83l-1.1 6.6a1 1 0 0 0 1.39 1.02z"/></svg>';sendBtn.title=value?"停止生成":"发送（Enter）";}
async function hydrateBubbleImages(){const imgs=[...messages.querySelectorAll<HTMLImageElement>("img[data-att-path]")];await Promise.all(imgs.map(async(img)=>{const path=img.dataset.attPath;if(!path)return;if((img.getAttribute("src")||"").startsWith("data:"))return;try{img.src=await attachmentUrl(path);}catch{img.alt="(图片加载失败)";}}));}
function empty(title="今晚想和谁聊？",subtitle="在左侧点一个角色或群，舞台就亮了",avatar="🎭"){messages.innerHTML=`<div class="empty-state"><div class="empty-avatar">${esc(avatar)}</div><h2>${esc(title)}</h2><p>${esc(subtitle)}</p></div>`;}
function renderSidebar(){
  const q=filter.trim().toLowerCase();
  const chars=characters.filter(c=>{if(!q)return true;if(c.name.toLowerCase().includes(q))return true;return !!searchConversation(directFullText.get(c.id)||"",q);});
  charList.innerHTML=chars.length?chars.map(c=>{
    const active=mode==="direct"&&character?.id===c.id?" active":"";
    const prev=directPreviews.get(c.id);
    const need=characterNeedsSetup(c);
    const hit=q&&!c.name.toLowerCase().includes(q)?searchConversation(directFullText.get(c.id)||"",q):null;
    const sub=hit?hit.snippet:need?"需要配置接口":(prev?.text||c.greeting&&previewText(c.greeting)||"打个招呼吧");
    const subCls=hit?" c-sub search-hit":need?" c-sub need-setup":" c-sub";
    const dots=characterStatusDots({configured:!need,vision:supportsVision(c.model),memoryEnabled:c.memory_enabled}).map(d=>`<span class="status-dot ${d.kind}" title="${esc(d.label)}"></span>`).join("");
    const un=unread.get("d:"+c.id)||0;
    return `<div class="char-item${active}">`+
      `<button type="button" class="char-pick" data-char="${esc(c.id)}">`+
      `<span class="avatar">${esc(c.avatar||"🎭")}</span>${un?`<span class="unread-badge">${un}</span>`:""}`+
      `<span class="meta"><span class="c-name"><span class="c-name-text">${esc(c.name)}</span>${dots?`<span class="status-dots">${dots}</span>`:""}</span><span class="${subCls.trim()}">${esc(sub)}</span>${c.model?`<span class="c-actor">由 ${esc(c.model)} 出演</span>`:""}</span></span>`+
      `</button>`+
      `<span class="char-acts"><button type="button" class="char-edit" data-edit-char="${esc(c.id)}" title="编辑角色">⋯</button></span>`+
      `</div>`;
  }).join(""):`<div class="char-list-empty">${q?"没有匹配的角色":"还没有角色，点 ＋ 新建"}</div>`;
  const gs=groups.filter(g=>{if(!q)return true;if(g.name.toLowerCase().includes(q))return true;return !!searchConversation(groupFullText.get(g.id)||"",q);});
  groupList.innerHTML=gs.length?gs.map(g=>{
    const active=mode==="group"&&group?.id===g.id?" active":"";
    const prev=groupPreviews.get(g.id);
    const ghit=q&&!g.name.toLowerCase().includes(q)?searchConversation(groupFullText.get(g.id)||"",q):null;
    const sub=ghit?ghit.snippet:prev?.text||`${g.member_ids.length} 位角色`;
    const un=unread.get("g:"+g.id)||0;
    return `<div class="char-item${active}">`+
      `<button type="button" class="char-pick" data-group="${esc(g.id)}">`+
      `<span class="avatar">${esc(g.avatar||"👥")}</span>${un?`<span class="unread-badge">${un}</span>`:""}`+
      `<span class="meta"><span class="c-name">${esc(g.name)}</span><span class="c-sub">${esc(sub)}</span></span>`+
      `</button>`+
      `<span class="char-acts"><button type="button" class="char-edit" data-edit-group="${esc(g.id)}" title="编辑群聊">⋯</button></span>`+
      `</div>`;
  }).join(""):`<div class="char-list-empty">${q?"没有匹配的群聊":"还没有群聊，点 ＋ 新建"}</div>`;
}
function bubble(m:ChatMessage|GroupMessage,who:string,avatar:string,isUser:boolean,index:number,kind:"direct"|"group",opts?:{error?:boolean;ts?:number;showAuthor?:boolean}){const content=m.content||"";const attachments=m.attachments||[];const replyTo=m.reply_to;const reactions=m.reactions||[];const starred=!!m.starred;const read=(m as any).read!==undefined?(m as any).read:true;const replyBlock=replyTo?('<div class="reply-ref"><span class="reply-author">'+esc(replyTo.author)+'</span><span class="reply-text">'+esc(replyTo.preview)+'</span></div>'):"";const actions=multiSelect?"":('<div class="bubble-actions"><button data-reply="'+kind+':'+index+'" title="回复">回复</button><button data-copy="'+kind+':'+index+'" title="复制">复制</button><button data-edit-msg="'+kind+':'+index+'" title="就地编辑">编辑</button><button data-react="'+kind+':'+index+'" title="表情回应">🙂</button><button data-star="'+kind+':'+index+'" title="'+(starred?"取消收藏":"收藏")+'" class="'+(starred?'on':'')+'">★</button>'+(isUser?"":(kind==="direct"?(opts?.error?'<button data-retry="'+index+'" title="重试">重试</button>':'<button data-regen="'+index+'" title="重新生成">↻</button>'):""))+'<button data-del-'+kind+'="'+index+'" title="删除">✕</button></div>');const reactionsHtml=reactions.length?('<div class="reactions">'+reactions.map((r:any)=>{const key=esc(r.emoji);return '<button type="button" class="reaction-chip'+(r.mine?' mine':'')+'" data-react-toggle="'+kind+':'+index+':'+key+'" title="点击'+(r.mine?"取消":"回应")+'">'+key+(r.count>1?'<b>'+r.count+'</b>':"")+'</button>';}).join("")+'</div>'):"";const imgs=attachments.filter(a=>(a.mime||"").startsWith("image/"));const imgHtml=imgs.length?'<div class="bubble-images">'+imgs.map(a=>'<img data-att-path="'+esc(a.path)+'" alt="'+esc(a.name)+'" title="'+esc(a.name)+'" src="'+esc(attachmentUrlCache.get(a.path)??"")+'" />').join("")+'</div>':"";const textHtml=(content||!imgHtml)?'<div class="bubble-text">'+formatBubbleHtml(content)+'</div>':"";const errCls=opts?.error?' error':"";const showAuthor=opts?.showAuthor!==false;const author=showAuthor?('<div class="message-author">'+(isUser?esc(who):('<span class="role-tag">'+esc(who)+'</span>'))+' <span class="msg-time">'+time(opts?.ts)+'</span>'+(starred?'<span class="msg-star" title="已收藏">★</span>':"")+(isUser?'<span class="read-tick" title="'+(read?"已读":"已送达")+'">'+(read?"✓✓":"✓")+'</span>':"")+'</div>'):"";const srcSummary=isUser?"":contextSourceSummary((m as any).meta);const srcHtml=srcSummary?'<details class="ctx-sources"><summary>用了什么</summary><div>'+esc(srcSummary)+'</div></details>':"";const av=isUser?"":('<div class="avatar">'+esc(avatar)+'</div>');const selCls=selected.has(index)?' sel':"";const check=multiSelect?'<label class="msg-check"><input type="checkbox" data-select="'+index+'"'+(selected.has(index)?' checked':'')+' aria-label="选择消息"/></label>':"";return '<article class="message-row '+(isUser?'user':'assistant')+selCls+'" data-index="'+index+'">'+check+av+'<div class="message-content">'+author+replyBlock+'<div class="bubble'+errCls+'">'+imgHtml+textHtml+actions+'</div>'+reactionsHtml+srcHtml+'</div></article>';}
function renderHistory(){
  if(!mode){empty();return}
  if(mode==="direct"&&character){
    headerAvatar.textContent=character.avatar;
    headerName.textContent=character.name;
    headerStatus.innerHTML=directStatusHtml(character);
    continueBtn.classList.add("hidden");
    knowledgeBtn.classList.remove("hidden");
    const rows=direct.length?direct:[{role:"assistant",content:greetingFor(character,chatLanguage),ts:now()} as ChatMessage];
    let html="";
    let prevTs:number|undefined;
    rows.forEach((m,i)=>{
      if(shouldShowTimeSep(prevTs,m.ts)) html+=`<div class="time-sep">${esc(formatSessionTime(m.ts)||time(m.ts))}</div>`;
      const showAuthor=m.role!=="user";
html+=bubble(m,m.role==="user"?"我":character!.name,m.role==="user"?"🙂":character!.avatar,m.role==="user",i,"direct",{error:m.role==="assistant"&&m.content.startsWith("发送失败："),ts:m.ts,showAuthor});
      prevTs=m.ts;
    });
    messages.innerHTML=html;
    renderedDirectEnd=direct.length;
    rememberDirectPreview(character.id,direct);
  }
  if(mode==="group"&&group){
    headerAvatar.textContent=group.avatar;
    headerName.textContent=group.name;
    headerStatus.innerHTML=`<span class="dot"></span>${group.member_ids.length} 位角色`;
    continueBtn.classList.remove("hidden");
    knowledgeBtn.classList.add("hidden");
    if(!groupHistory.length){
      messages.innerHTML="<div class='empty-state'><div class='empty-avatar'>👥</div><h2>群已就绪</h2><p>发一句，让他们自然接话。可用 @ 点名。</p></div>";
      renderedGroupEnd=0;
    }else{
      let html=""; let prevTs:number|undefined; let prevSender=""; let lastRendered=-1;
      groupHistory.forEach((m,i)=>{
        if(m.sender_type==="character"&&(!m.content||m.content==="（保持沉默）"||m.content==="（未发言）"))return;
        if(shouldShowTimeSep(prevTs,m.ts)) html+=`<div class="time-sep">${esc(formatSessionTime(m.ts)||time(m.ts))}</div>`;
        const isUser=m.sender_type==="user";
        const senderKey=isUser?"user":(m.sender_id||m.sender_name);
        const showAuthor=!isUser && senderKey!==prevSender;
html+=bubble(m,m.sender_name,isUser?"🙂":charById(m.sender_id)?.avatar??"🎭",isUser,i,"group",{ts:m.ts,showAuthor:isUser?false:showAuthor});
        lastRendered=i; prevTs=m.ts; prevSender=senderKey;
      });
      renderedGroupEnd=lastRendered+1;
      messages.innerHTML=html;
    }
    rememberGroupPreview(group.id,groupHistory);
  }
  renderChrome();
}
function renderChrome(){
  messages.querySelectorAll(".typing-row").forEach(r=>r.remove());
  if(typingName){
    const av=mode==="direct"?(character?.avatar??"🎭"):(characters.find(x=>x.name===typingName)?.avatar??"🎭");
    messages.insertAdjacentHTML("beforeend",typingBubbleHtml(typingName,av));
  }
  void hydrateBubbleImages();
  scrollMessagesIfPinned(true);
  renderScrollBtn();
  setBusy(busy);
  updateVisionHint();
  renderSetupBanner();
  input.placeholder=mode==="group"?"发消息给群聊，可用 @ 点名…":(character?`和 ${character.name} 说点什么…`:"说点什么…");
  saveLastSession();
  renderSidebar();
}
function appendTail(kind:"direct"|"group"){
  if(kind==="direct"&&character){
    const rows=direct; const start=renderedDirectEnd;
    if(start<=0&&rows.length){renderHistory();return;}
    if(start>rows.length){renderHistory();return;}
    if(start>=rows.length){return;}
    let html=""; let prevTs=start>0?rows[start-1].ts:undefined;
    for(let i=start;i<rows.length;i++){
      const m=rows[i];
      if(shouldShowTimeSep(prevTs,m.ts)) html+=`<div class="time-sep">${esc(formatSessionTime(m.ts)||time(m.ts))}</div>`;
      const showAuthor=m.role!=="user";
      html+=bubble(m,m.role==="user"?"我":character!.name,m.role==="user"?"🙂":character!.avatar,m.role==="user",i,"direct",{error:m.role==="assistant"&&m.content.startsWith("发送失败："),ts:m.ts,showAuthor});
      prevTs=m.ts;
    }
    messages.insertAdjacentHTML("beforeend",html);
    renderedDirectEnd=rows.length;
    rememberDirectPreview(character.id,direct);
  } else if(kind==="group"&&group){
    const rows=groupHistory; const start=renderedGroupEnd;
    if(start<=0&&rows.length){renderHistory();return;}
    if(start>rows.length){renderHistory();return;}
    if(start>=rows.length){return;}
    let prevTs:number|undefined; let prevSender="";
    const li=start-1;
    if(li>=0){prevTs=rows[li].ts;const p=rows[li];prevSender=p.sender_type==="user"?"user":(p.sender_id||p.sender_name);}
    let html=""; let lastRendered=start-1;
    for(let i=start;i<rows.length;i++){
      const m=rows[i];
      if(m.sender_type==="character"&&(!m.content||m.content==="（保持沉默）"||m.content==="（未发言）"))continue;
      if(shouldShowTimeSep(prevTs,m.ts)) html+=`<div class="time-sep">${esc(formatSessionTime(m.ts)||time(m.ts))}</div>`;
      const isUser=m.sender_type==="user";
      const senderKey=isUser?"user":(m.sender_id||m.sender_name);
      const showAuthor=!isUser && senderKey!==prevSender;
      html+=bubble(m,m.sender_name,isUser?"🙂":charById(m.sender_id)?.avatar??"🎭",isUser,i,"group",{ts:m.ts,showAuthor:isUser?false:showAuthor});
      lastRendered=i; prevTs=m.ts; prevSender=senderKey;
    }
    if(html){messages.insertAdjacentHTML("beforeend",html);}
    renderedGroupEnd=lastRendered+1;
    rememberGroupPreview(group.id,groupHistory);
  }
  renderChrome();
}

async function selectCharacter(cid:string){clearPending();closeMentionMenu();if(busy)return;character=characters.find(c=>c.id===cid)??null;group=null;mode=character?"direct":null;direct=character?await invoke("load_conversation",{characterId:cid}):[];clearUnread();renderSidebar();renderHistory();}
async function selectGroup(gid:string){clearPending();closeMentionMenu();if(busy)return;group=groups.find(g=>g.id===gid)??null;character=null;mode=group?"group":null;groupHistory=group?await invoke("load_group_conversation",{groupId:gid}):[];clearUnread();renderSidebar();renderHistory();}
async function persistDirect(){if(character)await invoke("save_conversation",{characterId:character.id,history:direct})}async function persistGroup(){if(group)await invoke("save_group_conversation",{groupId:group.id,history:groupHistory})}
async function stop(){abortGroup=true;if(activeRequestId)await invoke("cancel_request",{requestId:activeRequestId});composerHint.textContent="正在停止…";}

// --- messaging ---
async function sendDirect(text:string,attachments:MessageAttachment[]=[],replyTo?:{author:string;preview:string}|null){if(!character)return;direct.push({id:id("msg"),role:"user",content:text,attachments:attachments.length?attachments:undefined,ts:now(),reply_to:replyTo||null,read:false});const reply:ChatMessage={id:id("msg"),role:"assistant",content:"",ts:now()};direct.push(reply);setTyping(character.name);stickToBottom=true;appendTail("direct");setBusy(true);activeRequestId=id("direct");try{const preview=await streamCommand<ContextPreview>("send_message",{characterId:character.id,history:direct.slice(0,-1),requestId:activeRequestId,language:chatLanguage},d=>{reply.content+=d;scheduleStreamPatch("direct")});const note=contextNote(preview);if(note)directContextNotes.set(character.id,note);else directContextNotes.delete(character.id);if(preview&&(preview.memory_hits||preview.knowledge_hits))reply.meta={memory_hits:preview.memory_hits,knowledge_hits:preview.knowledge_hits};if(!reply.content)reply.content="（已停止）";await persistDirect();}catch(e){if(!reply.content){reply.content="发送失败："+String(e);(reply as ChatMessage & {error?:boolean}).error=true as never;}toast(String(e),"error");await persistDirect();}finally{const um=direct[direct.length-2];if(um&&um.role==="user")um.read=true;if(!stickToBottom)bumpUnread();activeRequestId=null;setTyping(null);setBusy(false);renderHistory();}}
async function runGroup(text?:string,attachments:MessageAttachment[]=[],replyTo?:{author:string;preview:string}|null){if(!group)return;stickToBottom=true;if(text!==undefined||attachments.length){groupHistory.push({id:id("msg"),sender_type:"user",sender_name:"我",content:text||"",attachments:attachments.length?attachments:undefined,ts:now(),reply_to:replyTo||null,read:true});await persistGroup();}abortGroup=false;setBusy(true);let planned=await invoke<string[]>("plan_group_speakers",{groupId:group.id,history:groupHistory,rounds:group.auto_rounds});const max=planned.length;try{for(let turn=0;turn<max&&!abortGroup;turn++){const speaker=charById(planned[turn]);if(!speaker)continue;const reply:GroupMessage={id:id("gmsg"),sender_type:"character",sender_id:speaker.id,sender_name:speaker.name,content:"",ts:now()};groupHistory.push(reply);setTyping(speaker.name);appendTail("group");setBusy(true);activeRequestId=id("group");await streamCommand("send_group_message",{groupId:group.id,speakerId:speaker.id,history:groupHistory.slice(0,-1),requestId:activeRequestId,language:chatLanguage},d=>{reply.content+=d;scheduleStreamPatch("group")},cancelled=>{if(cancelled)abortGroup=true});if(!reply.content){const popIdx=groupHistory.length-1;groupHistory.pop();const prow=messages.querySelector('.message-row[data-index="'+popIdx+'"]');if(prow)prow.remove();renderedGroupEnd=popIdx;await persistGroup();continue;}if(!stickToBottom)bumpUnread();await persistGroup();}}catch(e){const last=groupHistory[groupHistory.length-1];if(last?.sender_type==="character"&&!last.content)groupHistory.pop();toast(String(e),"error");}finally{activeRequestId=null;setTyping(null);setBusy(false);renderHistory();}}
async function send(fromButton=false){if(busy){if(!fromButton&&(input.value.trim()||pendingAttachments.length))return;await stop();return;}if(!providerReady){renderSetupBanner();toast("先连接一个模型，才能发送","error");return;}const text=input.value.trim();const atts=[...pendingAttachments];if((!text&&!atts.length)||!mode)return;const replyTo=pendingReply;pendingReply=null;renderReplyChip();input.value="";resize();clearPending();closeMentionMenu();stickToBottom=true;if(mode==="direct")await sendDirect(text,atts,replyTo);else await runGroup(text,atts,replyTo)}
async function regenerate(i:number){if(busy||!character)return;let user=i-1;while(user>=0&&direct[user].role!=="user")user--;if(user<0)return;direct=direct.slice(0,user+1);const last=direct.pop()!;await sendDirect(last.content,last.attachments||[])}
function convKey(){return mode==="direct"&&character?("d:"+character.id):(mode==="group"&&group?("g:"+group.id):"");}
function clearUnread(){const k=convKey();if(unread.get(k)){unread.set(k,0);renderSidebar();}}
function bumpUnread(){const k=convKey();if(!k)return;unread.set(k,(unread.get(k)||0)+1);renderSidebar();}
function renderReplyChip(){if(pendingReply){replyChip.classList.remove("hidden");replyChipLabel.textContent="回复 "+pendingReply.author+"："+pendingReply.preview;}else replyChip.classList.add("hidden");}
function setReply(kind:"direct"|"group",i:number){const m=kind==="direct"?direct[i]:groupHistory[i];if(!m)return;const who=kind==="direct"?((m as ChatMessage).role==="user"?"我":character?.name||"对方"):((m as GroupMessage).sender_name||"对方");pendingReply=replySnapshot(who,m.content||"");renderReplyChip();if(!multiSelect)input.focus();}
function cancelReply(){pendingReply=null;renderReplyChip();}
function startEdit(kind:"direct"|"group",i:number){if(busy)return;const arr=kind==="direct"?direct:groupHistory;const m=arr[i];if(!m)return;editingKind=kind;editingIndex=i;renderHistory();const row=messages.querySelector('.message-row[data-index="'+i+'"]');const bt=row?.querySelector(".bubble-text");if(row&&bt){const wrap=document.createElement("div");wrap.className="edit-wrap";const ta=document.createElement("textarea");ta.className="edit-textarea";ta.value=m.content||"";const bar=document.createElement("div");bar.className="edit-bar";bar.innerHTML='<button type="button" data-save-edit>保存</button><button type="button" data-cancel-edit>取消</button>';ta.addEventListener("keydown",(e)=>{if(e.key==="Enter"&&(e.ctrlKey||e.metaKey)){e.preventDefault();saveEdit();}else if(e.key==="Escape"){e.preventDefault();cancelEdit();}});wrap.appendChild(ta);wrap.appendChild(bar);bt.replaceWith(wrap);if(m.content)ta.setSelectionRange(ta.value.length,ta.value.length);ta.focus();}}
function saveEdit(){const kind=editingKind;const i=editingIndex;if(kind==null||i==null)return;const arr=kind==="direct"?direct:groupHistory;const m=arr[i];if(!m)return;const ta=messages.querySelector<HTMLTextAreaElement>(".edit-textarea");m.content=ta?ta.value.trim():m.content;editingKind=null;editingIndex=null;if(kind==="direct"){if(character)rememberDirectPreview(character.id,arr as ChatMessage[]);void persistDirect();}else{if(group)rememberGroupPreview(group.id,arr as GroupMessage[]);void persistGroup();}renderHistory();}
function cancelEdit(){editingKind=null;editingIndex=null;renderHistory();}
function toggleReact(kind:"direct"|"group",i:number,emoji:string){const arr=kind==="direct"?direct:groupHistory;const m=arr[i];if(!m)return;(m as any).reactions=toggleReaction((m as any).reactions,emoji);if(kind==="direct")void persistDirect();else void persistGroup();renderHistory();}
function openReactPanel(kind:"direct"|"group",i:number){reactTarget={kind,index:i};reactionPanel.innerHTML=BUILTIN_EMOJIS.slice(0,12).map(e=>`<button type="button" data-react-emoji="${esc(e.emoji)}" title="${esc(e.name)}">${e.emoji}</button>`).join("");reactionPanel.classList.remove("hidden");}
function closeReactPanel(){reactionPanel.classList.add("hidden");reactTarget=null;}
function positionReactPanel(anchor:HTMLElement){const r=anchor.getBoundingClientRect();const p=reactionPanel.getBoundingClientRect();let left=r.left-20;let top=r.top-p.height-8;if(left<8)left=8;if(left+p.width>window.innerWidth-8)left=window.innerWidth-p.width-8;if(top<8)top=r.bottom+8;reactionPanel.style.left=left+"px";reactionPanel.style.top=top+"px";}
function toggleStar(kind:"direct"|"group",i:number){const arr=kind==="direct"?direct:groupHistory;const m=arr[i];if(!m)return;m.starred=!m.starred;if(kind==="direct")void persistDirect();else void persistGroup();renderHistory();}
function enterMultiSelect(){multiSelect=true;selected.clear();renderHistory();renderMultiBar();}
function exitMultiSelect(){multiSelect=false;selected.clear();renderHistory();renderMultiBar();}
function renderMultiBar(){if(multiSelect){multiBar.classList.remove("hidden");multiCount.textContent="已选 "+selected.size+" 条";multiDelete.disabled=selected.size===0;}else multiBar.classList.add("hidden");}
function toggleSelect(i:number){if(selected.has(i))selected.delete(i);else selected.add(i);renderHistory();renderMultiBar();}
function deleteSelected(){const arr=mode==="direct"?direct:groupHistory;const idxs=[...selected].sort((a,b)=>b-a);for(const i of idxs){if(i>=0&&i<arr.length)arr.splice(i,1);}selected.clear();if(mode==="direct")void persistDirect();else void persistGroup();exitMultiSelect();}
function openFavorites(){if(!mode)return;favoritesOverlay.classList.remove("hidden");const arr=mode==="direct"?direct:groupHistory;const star=arr.map((m,i)=>[i,m] as const).filter(([,m])=>(m as any).starred);favoritesList.innerHTML=star.length?star.map(([i,m])=>`<div class="fav-item"><b>${esc(mode==="direct"?((m as ChatMessage).role==="user"?"我":character?.name||""):((m as GroupMessage).sender_name||""))}</b><p>${esc((m.content||"【图片】").slice(0,80))}</p><button type="button" data-fav-jump="${i}">前往</button></div>`).join(""):"<p class='muted'>还没有收藏的消息。在气泡上点 ★ 收藏。</p>";}
function jumpToMessage(i:number){favoritesOverlay.classList.add("hidden");const row=messages.querySelector('.message-row[data-index="'+i+'"]');if(row)row.scrollIntoView({block:"center",behavior:"smooth"});}
async function clearChat(){if(!mode||!(await confirmBox("清空对话","此操作会清空当前全部聊天记录。")))return;if(mode==="direct"&&character){direct=[];await invoke("clear_conversation",{characterId:character.id})}else if(group){groupHistory=[];await invoke("clear_group_conversation",{groupId:group.id})}renderHistory()}
async function exportChat(){try{let p="";if(mode==="direct"&&character)p=await invoke<string>("export_conversation",{characterId:character.id,characterName:character.name,history:direct});else if(group)p=await invoke<string>("export_group_conversation",{groupName:group.name,history:groupHistory});else return;toast("已导出到："+p,"ok");try{await revealItemInDir(p);}catch{/* keep path toast */}}catch(e){toast(String(e),"error");}}
async function exportCharacterCard(){if(!editingCharacterId)return;try{const p=await invoke<string>("export_character_card",{characterId:editingCharacterId});toast("角色卡已导出到："+p,"ok");try{await revealItemInDir(p);}catch{/* keep path toast */}}catch(e){toast(String(e),"error");}}
async function importCharacterCard(){charImportInput.value="";charImportInput.click();}
async function onCharImportFile(){const f=charImportInput.files?.[0];if(!f)return;try{const text=await f.text();const list=await invoke<Character[]>("import_character_card",{json:text});characters=list;renderSidebar();toast("角色卡导入成功","ok");}catch(e){toast(String(e),"error");}}


// --- providers / character / group editors ---
const settings=$("#settings-overlay"),providerList=$("#provider-list"),providerError=$("#key-error");
function providerPayload(card:Element,p:AiProvider){return{id:p.id,name:(card.querySelector("[data-p-name]")as HTMLInputElement).value,api_url:(card.querySelector("[data-p-url]")as HTMLInputElement).value,default_model:(card.querySelector("[data-p-model]")as HTMLInputElement).value,api_key:(card.querySelector("[data-p-key]")as HTMLInputElement).value,clear_api_key:(card.querySelector("[data-p-clear]")as HTMLInputElement).checked,enabled:(card.querySelector("[data-p-enabled]")as HTMLInputElement).checked}}
function renderProviders(){providerList.innerHTML=providers.map((p,i)=>`<section class="provider-card" data-provider-index="${i}"><div class="provider-card-head"><input data-p-name value="${esc(p.name)}"><label class="switch" title="启用"><input data-p-enabled type="checkbox" ${p.enabled?"checked":""}><span class="track"></span><span>启用</span></label></div><label>请求地址<input data-p-url value="${esc(p.api_url)}"></label><div class="provider-row"><label>默认模型<input data-p-model value="${esc(p.default_model)}"></label><label>API Key<input data-p-key type="password" placeholder="${p.has_api_key?"已保存；留空不修改":"输入 API Key"}"></label></div><div class="provider-card-foot"><label class="switch" title="清除已保存 Key"><input data-p-clear type="checkbox"><span class="track"></span><span>清除已保存 Key</span></label><button class="btn ghost small" data-test-provider="${i}">测试连接</button><span class="provider-test" data-test-result></span></div></section>`).join("")}
async function saveProviders(){providerError.textContent="";const updates=[...providerList.querySelectorAll(".provider-card")].map((card,i)=>providerPayload(card,providers[i]));try{providers=await invoke("save_providers",{providers:updates});settings.classList.add("hidden");renderSidebar();await refreshProviderReady();if(providerReady)toast("接口已保存","ok");}catch(e){providerError.textContent=String(e)}}
async function showDataLocation(){const el=document.querySelector("#data-location");if(!el)return;try{const loc=await invoke<DataLocation>("data_location");el.textContent=`数据目录：${loc.dir}（${loc.portable?"便携模式":"已安装模式"}）`}catch{el.textContent=""}}
async function refreshBackups(){try{const list=await invoke<[string,number][]>("list_backups");backupList.innerHTML=list.length?list.map(([n])=>`<option value="${esc(n)}">${esc(n)}</option>`).join(""):'<option value="">暂无备份</option>';backupRestoreBtn.disabled=!list.length;}catch{backupList.innerHTML='<option value="">暂无备份</option>';backupRestoreBtn.disabled=true;}}
async function runBackup(){if(busy)return;backupAllBtn.disabled=true;try{const p=await invoke<string>("backup_all");toast("备份完成：已保存到数据目录 backups/","ok");await refreshBackups();void revealItemInDir(p);}catch(e){toast(String(e),"error");}finally{backupAllBtn.disabled=false;}}
async function runRestore(){const name=backupList.value;if(!name)return;if(!(await confirmBox("恢复备份","将用所选备份覆盖当前全部数据，且会先存档当前数据。确定恢复？")))return;backupRestoreBtn.disabled=true;try{await invoke("restore_backup",{backupName:name});toast("恢复完成，请重启应用以加载新数据","ok");}catch(e){toast(String(e),"error");}finally{backupRestoreBtn.disabled=false;}}
async function testProvider(i:number){const card=providerList.querySelectorAll(".provider-card")[i];const result=card.querySelector("[data-test-result]")!;result.textContent="测试中…";try{const r=await invoke<ProviderTestResult>("test_provider",{provider:providerPayload(card,providers[i])});result.textContent=`✅ ${r.message} · ${r.latency_ms}ms`}catch(e){result.textContent=`❌ ${String(e)}`}}

const charOverlay=$("#char-overlay"),cfAvatar=$<HTMLInputElement>("#cf-avatar"),cfName=$<HTMLInputElement>("#cf-name"),cfGreeting=$<HTMLTextAreaElement>("#cf-greeting"),cfSystem=$<HTMLTextAreaElement>("#cf-system"),cfProvider=$<HTMLSelectElement>("#cf-provider"),cfModel=$<HTMLInputElement>("#cf-model"),cfTemp=$<HTMLInputElement>("#cf-temp"),cfPersona=$<HTMLInputElement>("#cf-persona-weight"),cfKnowledge=$<HTMLInputElement>("#cf-knowledge-weight"),cfMemoryEnabled=$<HTMLInputElement>("#cf-memory-enabled"),cfMemoryStrength=$<HTMLInputElement>("#cf-memory-strength"),cfContext=$<HTMLInputElement>("#cf-context-budget"),charError=$("#char-error");
function fillProviderSelect(selected?:string){cfProvider.innerHTML=providers.filter(p=>p.enabled).map(p=>`<option value="${esc(p.id)}" ${p.id===selected?"selected":""}>${esc(p.name)}</option>`).join("")}
function renderModelChips(){const chips=commonModelsFor(cfProvider.value,providerById(cfProvider.value)?.default_model);const cur=cfModel.value.trim();$("#cf-model-chips").innerHTML=chips.map(m=>`<button type="button" class="model-chip${m===cur?" active":""}" data-model-chip="${esc(m)}">${esc(m)}</button>`).join("");}
function openCharacterEditor(cid:string|null){editingCharacterId=cid;const c=characters.find(x=>x.id===cid);$("#char-modal-title").textContent=c?"编辑角色":"新建角色";cfAvatar.value=c?.avatar??"🎭";cfName.value=c?.name??"";cfGreeting.value=c?.greeting??"";cfSystem.value=c?.system_prompt??"";fillProviderSelect(c?.provider_id);cfModel.value=c?.model??providerById(cfProvider.value)?.default_model??"";cfTemp.value=String(c?.temperature??1);$("#cf-temp-val").textContent=Number(cfTemp.value).toFixed(1);const w=c?.weights??{};cfPersona.value=String(typeof w.persona==="number"?w.persona:.6);$("#cf-persona-val").textContent=Number(cfPersona.value).toFixed(1);cfKnowledge.value=String(typeof w.knowledge==="number"?w.knowledge:.6);$("#cf-knowledge-val").textContent=Number(cfKnowledge.value).toFixed(1);cfMemoryEnabled.checked=c?.memory_enabled??true;cfMemoryStrength.value=String(c?.memory_strength??.7);$("#cf-memory-val").textContent=Number(cfMemoryStrength.value).toFixed(1);cfContext.value=String(c?.context_budget??6000);$("#char-delete").classList.toggle("hidden",!c);charExportBtn.classList.toggle("hidden",!c);renderModelChips();charError.textContent="";charOverlay.classList.remove("hidden")}
async function saveCharacter(){if(!cfName.value.trim()){charError.textContent="角色名不能为空";return}const payload:Character={id:editingCharacterId??id("char"),name:cfName.value.trim(),avatar:cfAvatar.value.trim()||"🎭",greeting:cfGreeting.value.trim(),provider_id:cfProvider.value,model:cfModel.value.trim(),temperature:Number(cfTemp.value),system_prompt:cfSystem.value.trim(),weights:{persona:Number(cfPersona.value),knowledge:Number(cfKnowledge.value)},memory_enabled:cfMemoryEnabled.checked,memory_strength:Number(cfMemoryStrength.value),context_budget:Number(cfContext.value)};try{characters=await invoke("save_character",{character:payload});charOverlay.classList.add("hidden");renderSidebar();await selectCharacter(payload.id)}catch(e){charError.textContent=String(e)}}
async function deleteCharacter(){if(!editingCharacterId||!(await confirmBox("删除角色","角色及其单聊记录会被删除。")))return;characters=await invoke("delete_character",{id:editingCharacterId});charOverlay.classList.add("hidden");if(character?.id===editingCharacterId){character=null;mode=null;direct=[]}renderSidebar();renderHistory()}

const groupOverlay=$("#group-overlay"),gfAvatar=$<HTMLInputElement>("#gf-avatar"),gfName=$<HTMLInputElement>("#gf-name"),gfRounds=$<HTMLInputElement>("#gf-rounds"),gfMode=$<HTMLSelectElement>("#gf-mode"),gfNext=$<HTMLSelectElement>("#gf-next-speaker"),gfShared=$<HTMLInputElement>("#gf-shared-memory"),gfQuieter=$<HTMLInputElement>("#gf-quieter"),memberPicker=$("#group-members"),groupError=$("#group-error");
function renderMembers(selected:string[]){const previous=gfNext.value;editingMemberOrder=normalizeMemberOrder(editingMemberOrder,selected);const ordered=[...editingMemberOrder.map(x=>charById(x)).filter((x):x is Character=>Boolean(x)),...characters.filter(c=>!selected.includes(c.id))];memberPicker.innerHTML=ordered.map((c,i)=>`<div class="member-row"><label><input type="checkbox" value="${esc(c.id)}" ${selected.includes(c.id)?"checked":""}><span>${esc(c.avatar)} ${esc(c.name)}</span></label>${selected.includes(c.id)?`<span class="member-order"><button type="button" data-member-up="${esc(c.id)}" ${i===0?"disabled":""}>↑</button><button type="button" data-member-down="${esc(c.id)}" ${i===editingMemberOrder.length-1?"disabled":""}>↓</button></span>`:""}</div>`).join("");gfNext.innerHTML='<option value="">自动</option>'+editingMemberOrder.map(x=>charById(x)).filter((x):x is Character=>Boolean(x)).map(c=>`<option value="${esc(c.id)}">${esc(c.name)}</option>`).join("");gfNext.value=editingMemberOrder.includes(previous)?previous:""}
function openGroupEditor(gid:string|null){editingGroupId=gid;const g=groups.find(x=>x.id===gid);$("#group-modal-title").textContent=g?"编辑群聊":"新建群聊";gfAvatar.value=g?.avatar??"👥";gfName.value=g?.name??"";gfRounds.value=String(g?.auto_rounds??1);gfMode.value=g?.speaking_mode??"sequential";gfShared.checked=g?.shared_memory_enabled??true;gfQuieter.checked=g?.quieter??false;editingMemberOrder=[...(g?.member_ids??[])];renderMembers(editingMemberOrder);gfNext.value=g?.next_speaker_id??"";$("#group-delete").classList.toggle("hidden",!g);groupError.textContent="";groupOverlay.classList.remove("hidden")}
async function saveGroup(){const members=[...memberPicker.querySelectorAll<HTMLInputElement>('input:checked')].map(x=>x.value);if(!gfName.value.trim()||members.length<2){groupError.textContent="请输入群名并选择至少两个角色";return}const payload:GroupChat={id:editingGroupId??id("group"),name:gfName.value.trim(),avatar:gfAvatar.value.trim()||"👥",member_ids:members,auto_rounds:Number(gfRounds.value),speaking_mode:gfMode.value as GroupChat["speaking_mode"],next_speaker_id:gfNext.value||null,shared_memory_enabled:gfShared.checked,quieter:gfQuieter.checked};try{groups=await invoke("save_group",{group:payload});groupOverlay.classList.add("hidden");renderSidebar();await selectGroup(payload.id)}catch(e){groupError.textContent=String(e)}}
async function deleteGroup(){if(!editingGroupId||!(await confirmBox("删除群聊","群聊及历史记录会被删除。")))return;groups=await invoke("delete_group",{id:editingGroupId});groupOverlay.classList.add("hidden");if(group?.id===editingGroupId){group=null;mode=null;groupHistory=[]}renderSidebar();renderHistory()}


// --- memory / knowledge ---
const memoryOverlay=$("#memory-overlay"),memoryList=$("#memory-list"),memoryError=$("#memory-error");
async function openMemories(){if(!mode)return;memoryOverlay.classList.remove("hidden");await renderMemories()}
async function currentMemories(){return mode==="direct"&&character?invoke<Memory[]>("list_memories",{characterId:character.id,groupId:null}):group?invoke<Memory[]>("list_memories",{characterId:null,groupId:group.id}):[]}
async function renderMemories(){const list=await currentMemories();memoryList.innerHTML=list.length?list.map(m=>`<div class="manager-item" data-memory="${esc(m.id)}"><select data-m-kind><option value="user_fact" ${m.kind==="user_fact"?"selected":""}>用户事实</option><option value="preference" ${m.kind==="preference"?"selected":""}>偏好</option><option value="relationship" ${m.kind==="relationship"?"selected":""}>关系</option><option value="event" ${m.kind==="event"?"selected":""}>事件</option><option value="running_joke" ${m.kind==="running_joke"?"selected":""}>持续笑点</option></select><textarea data-m-content>${esc(m.content)}</textarea><label>重要度 <input data-m-importance type="range" min="0" max="1" step="0.1" value="${m.importance}"></label><button class="btn ghost small" data-save-memory>保存</button><button class="btn danger small" data-delete-memory>删除</button></div>`).join(""):"<p class='muted'>暂无长期记忆。聊天中出现“我喜欢…”“请记住…”等内容时会自动提取，也可手动添加。</p>"}
async function addMemory(){const content=$<HTMLInputElement>("#memory-content").value.trim();if(!content)return;const m:Memory={id:id("mem"),scope:mode==="group"?"group_shared":"character_private",character_id:mode==="direct"?character?.id:null,group_id:mode==="group"?group?.id:null,kind:$<HTMLSelectElement>("#memory-kind").value,content,confidence:.9,importance:.7,created_at:now(),updated_at:now()};try{await invoke("save_memory",{memory:m});$<HTMLInputElement>("#memory-content").value="";await renderMemories()}catch(e){memoryError.textContent=String(e)}}
async function updateMemory(row:Element){const list=await currentMemories();const m=list.find(x=>x.id===row.getAttribute("data-memory"));if(!m)return;m.kind=(row.querySelector("[data-m-kind]")as HTMLSelectElement).value;m.content=(row.querySelector("[data-m-content]")as HTMLTextAreaElement).value;m.importance=Number((row.querySelector("[data-m-importance]")as HTMLInputElement).value);await invoke("save_memory",{memory:m});await renderMemories()}

const knowledgeOverlay=$("#knowledge-overlay"),knowledgeDocs=$("#knowledge-docs"),knowledgeError=$("#knowledge-error");
async function openKnowledge(){if(!character)return;knowledgeOverlay.classList.remove("hidden");await renderKnowledge()}
async function renderKnowledge(){if(!character)return;const docs=await invoke<KnowledgeDocument[]>("list_knowledge_documents",{characterId:character.id});knowledgeDocs.innerHTML=docs.length?docs.map(d=>`<div class="manager-item doc"><div><b>${esc(d.name)}</b><small>${esc(d.source_type.toUpperCase())} · ${d.chunk_count} 个资料块</small></div><button class="btn danger small" data-delete-doc="${esc(d.id)}">删除</button></div>`).join(""):"<p class='muted'>这个角色还没有资料。</p>"}
async function importKnowledge(){if(!character)return;const file=$<HTMLInputElement>("#knowledge-file").files?.[0];if(!file){knowledgeError.textContent="请选择 TXT、Markdown 或 JSON 文件";return}knowledgeError.textContent="正在建立索引…";try{await invoke("import_knowledge_document",{characterId:character.id,name:file.name,sourceType:sourceType(file.name),content:await file.text()});knowledgeError.textContent="导入成功";await renderKnowledge()}catch(e){knowledgeError.textContent=String(e)}}
async function debugRetrieval(){if(!character)return;const q=$<HTMLInputElement>("#retrieval-query").value.trim();const hits=await invoke<RetrievalHit[]>("debug_retrieval",{characterId:character.id,query:q,limit:5});$("#retrieval-results").innerHTML=hits.length?hits.map(h=>`<div class="retrieval-hit"><b>${esc(h.document_name)} · ${(h.score*100).toFixed(1)}%</b><p>${esc(h.text)}</p></div>`).join(""):"<p class='muted'>没有命中。</p>"}

function confirmBox(title:string,desc:string){$("#confirm-title").textContent=title;$("#confirm-desc").textContent=desc;$("#confirm-overlay").classList.remove("hidden");return new Promise<boolean>(r=>{confirmResolve=r})}function settle(v:boolean){$("#confirm-overlay").classList.add("hidden");confirmResolve?.(v);confirmResolve=null}


// --- event wiring ---
document.addEventListener("click",e=>{const t=e.target as HTMLElement;if(!t.closest("#reaction-panel"))closeReactPanel();const c=t.closest<HTMLElement>("[data-char]");const g=t.closest<HTMLElement>("[data-group]");if(t.matches("[data-edit-char]")){e.stopPropagation();openCharacterEditor(t.getAttribute("data-edit-char"));return}if(t.matches("[data-edit-group]")){e.stopPropagation();openGroupEditor(t.getAttribute("data-edit-group"));return}if(multiSelect){const row=t.closest<HTMLElement>(".message-row");if(row&&!t.closest("button,label,input,textarea")){e.stopPropagation();toggleSelect(Number(row.getAttribute("data-index")));return}}if(t.matches("[data-select]")){e.stopPropagation();toggleSelect(Number(t.getAttribute("data-select")));return}if(t.matches("[data-reply]")){const p=((t.getAttribute("data-reply")||"")+"").split(":");setReply(p[0] as "direct"|"group",Number(p[1]));return}if(t.matches("[data-edit-msg]")){const p=((t.getAttribute("data-edit-msg")||"")+"").split(":");startEdit(p[0] as "direct"|"group",Number(p[1]));return}if(t.matches("[data-react]")){const p=((t.getAttribute("data-react")||"")+"").split(":");openReactPanel(p[0] as "direct"|"group",Number(p[1]));positionReactPanel(t);return}if(t.matches("[data-react-emoji]")){if(reactTarget){const e2=t.getAttribute("data-react-emoji")||"";toggleReact(reactTarget.kind,reactTarget.index,e2);}closeReactPanel();return}if(t.matches("[data-react-toggle]")){const p=((t.getAttribute("data-react-toggle")||"")+"").split(":");toggleReact(p[0] as "direct"|"group",Number(p[1]),p.slice(2).join(":"));return}if(t.matches("[data-star]")){const p=((t.getAttribute("data-star")||"")+"").split(":");toggleStar(p[0] as "direct"|"group",Number(p[1]));return}if(t.matches("[data-save-edit]")){saveEdit();return}if(t.matches("[data-cancel-edit]")){cancelEdit();return}if(t.matches("[data-fav-jump]")){jumpToMessage(Number(t.getAttribute("data-fav-jump")));return}if(c)void selectCharacter(c.dataset.char!);if(g)void selectGroup(g.dataset.group!);if(t.matches("[data-test-provider]"))void testProvider(Number(t.getAttribute("data-test-provider")));if(t.matches("[data-regen]"))void regenerate(Number(t.getAttribute("data-regen")));if(t.matches("[data-retry]"))void regenerate(Number(t.getAttribute("data-retry")));if(t.matches("[data-del-direct]")){direct.splice(Number(t.getAttribute("data-del-direct")),1);void persistDirect();renderHistory()}if(t.matches("[data-del-group]")){groupHistory.splice(Number(t.getAttribute("data-del-group")),1);void persistGroup();renderHistory()}if(t.matches("[data-save-memory]"))void updateMemory(t.closest("[data-memory]")!);if(t.matches("[data-delete-memory]")){void invoke("delete_memory",{id:t.closest("[data-memory]")!.getAttribute("data-memory")}).then(renderMemories)}if(t.matches("[data-delete-doc]")){void invoke("delete_knowledge_document",{id:t.getAttribute("data-delete-doc")}).then(renderKnowledge)}if(t.matches("[data-member-up],[data-member-down]")){const mid=t.getAttribute("data-member-up")??t.getAttribute("data-member-down")!;const i=editingMemberOrder.indexOf(mid);const j=t.hasAttribute("data-member-up")?i-1:i+1;if(i>=0&&j>=0&&j<editingMemberOrder.length){[editingMemberOrder[i],editingMemberOrder[j]]=[editingMemberOrder[j],editingMemberOrder[i]];renderMembers(editingMemberOrder)}}});
$("#font-size-picker").addEventListener("click",e=>{const b=(e.target as HTMLElement).closest<HTMLElement>("[data-font]");if(!b)return;applyFontScale(clampFontScale(b.getAttribute("data-font")));});$("#lang-picker").addEventListener("click",e=>{const b=(e.target as HTMLElement).closest<HTMLElement>("[data-lang]");if(!b)return;const v=clampLanguage(b.getAttribute("data-lang"));if(v!==chatLanguage)applyChatLanguage(v);});$("#new-char").addEventListener("click",()=>openCharacterEditor(null));$("#new-group").addEventListener("click",()=>openGroupEditor(null));$("#open-settings").addEventListener("click",()=>openSettings());setupBannerBtn.addEventListener("click",()=>openSettings());$("#modal-close").addEventListener("click",()=>settings.classList.add("hidden"));charExportBtn.addEventListener("click",()=>void exportCharacterCard());charImportBtn.addEventListener("click",()=>void importCharacterCard());charImportInput.addEventListener("change",()=>void onCharImportFile());backupAllBtn.addEventListener("click",()=>void runBackup());backupRestoreBtn.addEventListener("click",()=>void runRestore());$("#key-cancel").addEventListener("click",()=>settings.classList.add("hidden"));$("#key-save").addEventListener("click",()=>void saveProviders());$("#add-provider").addEventListener("click",()=>{providers.push({id:id("custom"),name:"自定义接口",api_url:"",default_model:"",enabled:true,has_api_key:false});renderProviders()});
$("#char-close").addEventListener("click",()=>charOverlay.classList.add("hidden"));$("#char-cancel").addEventListener("click",()=>charOverlay.classList.add("hidden"));$("#char-save").addEventListener("click",()=>void saveCharacter());$("#char-delete").addEventListener("click",()=>void deleteCharacter());cfTemp.addEventListener("input",()=>$("#cf-temp-val").textContent=Number(cfTemp.value).toFixed(1));cfMemoryStrength.addEventListener("input",()=>$("#cf-memory-val").textContent=Number(cfMemoryStrength.value).toFixed(1));cfPersona.addEventListener("input",()=>$("#cf-persona-val").textContent=Number(cfPersona.value).toFixed(1));cfKnowledge.addEventListener("input",()=>$("#cf-knowledge-val").textContent=Number(cfKnowledge.value).toFixed(1));cfProvider.addEventListener("change",()=>{cfModel.value=providerById(cfProvider.value)?.default_model??cfModel.value;renderModelChips()});cfModel.addEventListener("input",renderModelChips);$("#cf-model-chips").addEventListener("click",e=>{const b=(e.target as HTMLElement).closest<HTMLElement>("[data-model-chip]");if(!b)return;cfModel.value=b.getAttribute("data-model-chip")!;renderModelChips()});
$("#group-close").addEventListener("click",()=>groupOverlay.classList.add("hidden"));$("#group-cancel").addEventListener("click",()=>groupOverlay.classList.add("hidden"));$("#group-save").addEventListener("click",()=>void saveGroup());$("#group-delete").addEventListener("click",()=>void deleteGroup());memberPicker.addEventListener("change",()=>{const checked=[...memberPicker.querySelectorAll<HTMLInputElement>('input:checked')].map(x=>x.value);editingMemberOrder=normalizeMemberOrder(editingMemberOrder,checked);renderMembers(editingMemberOrder)});
$("#memory-btn").addEventListener("click",()=>void openMemories());$("#memory-close").addEventListener("click",()=>memoryOverlay.classList.add("hidden"));$("#memory-add").addEventListener("click",()=>void addMemory());knowledgeBtn.addEventListener("click",()=>void openKnowledge());$("#knowledge-close").addEventListener("click",()=>knowledgeOverlay.classList.add("hidden"));$("#knowledge-import").addEventListener("click",()=>void importKnowledge());$("#retrieval-run").addEventListener("click",()=>void debugRetrieval());
$("#confirm-ok").addEventListener("click",()=>settle(true));$("#confirm-cancel").addEventListener("click",()=>settle(false));
const PRIVACY_KEY="privacy-notice-ack-v1";function maybeShowPrivacy(){if(!localStorage.getItem(PRIVACY_KEY))$("#privacy-overlay").classList.remove("hidden")}$("#privacy-ok").addEventListener("click",()=>{localStorage.setItem(PRIVACY_KEY,"1");$("#privacy-overlay").classList.add("hidden");if(!providerReady)openSettings();});$("#clear-chat").addEventListener("click",()=>{closeHeaderMenu();void clearChat();});$("#export-chat").addEventListener("click",()=>{closeHeaderMenu();void exportChat();});continueBtn.addEventListener("click",()=>void runGroup());$("#edit-current").addEventListener("click",()=>{closeHeaderMenu();mode==="direct"&&character?openCharacterEditor(character.id):group&&openGroupEditor(group.id);});
headerMoreBtn.addEventListener("click",(e)=>{e.stopPropagation();toggleHeaderMenu();});
document.addEventListener("click",(e)=>{if(!(e.target as HTMLElement).closest(".header-menu"))closeHeaderMenu();});
$("#memory-btn").addEventListener("click",()=>closeHeaderMenu());
knowledgeBtn.addEventListener("click",()=>closeHeaderMenu());
$<HTMLInputElement>("#char-search").addEventListener("input",e=>{filter=(e.target as HTMLInputElement).value;renderSidebar()});input.addEventListener("keydown",e=>{if(mentionActive){if(e.key==="ArrowDown"){e.preventDefault();mentionIndex=(mentionIndex+1)%mentionCandidates.length;renderMentionMenu();return;}if(e.key==="ArrowUp"){e.preventDefault();mentionIndex=(mentionIndex-1+mentionCandidates.length)%mentionCandidates.length;renderMentionMenu();return;}if(e.key==="Tab"||(e.key==="Enter"&&!e.shiftKey)){e.preventDefault();applyMention();return;}if(e.key==="Escape"){e.preventDefault();closeMentionMenu();return;}}if(e.key==="Enter"&&!e.shiftKey){e.preventDefault();void send()}});input.addEventListener("input",()=>{resize();if(mode==="group")updateMentionFromInput();});input.addEventListener("click",()=>{if(mode==="group")updateMentionFromInput();});messages.addEventListener("scroll",()=>noteScrollPin(),{passive:true});mentionMenu.addEventListener("mousedown",e=>{e.preventDefault();const btn=(e.target as HTMLElement).closest("[data-mention-i]") as HTMLElement|null;if(!btn)return;applyMention(Number(btn.getAttribute("data-mention-i")));});sendBtn.addEventListener("click",()=>void send(true));scrollBottomBtn.addEventListener("click",()=>{stickToBottom=true;messages.scrollTop=messages.scrollHeight;clearUnread();renderScrollBtn();});
renderEmojiPanel();emojiBtn.addEventListener("click",(e)=>{e.stopPropagation();toggleEmojiPanel();});emojiPanel.addEventListener("click",(e)=>{const btn=(e.target as HTMLElement).closest("button[data-emoji]") as HTMLButtonElement|null;if(!btn)return;insertAtCursor(input,btn.dataset.emoji??"");closeEmojiPanel();});document.addEventListener("click",(e)=>{if(!(e.target as HTMLElement).closest(".emoji-wrap"))closeEmojiPanel();});document.addEventListener("keydown",(e)=>{if(e.key==="Escape"){closeEmojiPanel();closeLightbox();closeMentionMenu();closeHeaderMenu();closeReactPanel();}});
replyChipCancel.addEventListener("click",()=>cancelReply());
multiDelete.addEventListener("click",()=>deleteSelected());
multiCancel.addEventListener("click",()=>exitMultiSelect());
favoritesBtn.addEventListener("click",()=>{closeHeaderMenu();openFavorites();});
multiBtn.addEventListener("click",()=>{closeHeaderMenu();if(multiSelect)exitMultiSelect();else enterMultiSelect();});
$("#fav-close").addEventListener("click",()=>favoritesOverlay.classList.add("hidden"));
imageBtn.addEventListener("click",()=>{if(!mode||busy)return;imageInput.click();});
imageInput.addEventListener("change",()=>{if(imageInput.files?.length)void addImageFiles(imageInput.files);imageInput.value="";});
pendingBox.addEventListener("click",(e)=>{const btn=(e.target as HTMLElement).closest("[data-remove-pending]") as HTMLElement|null;if(!btn)return;const i=Number(btn.getAttribute("data-remove-pending"));pendingAttachments.splice(i,1);renderPending();});
input.addEventListener("paste",(e)=>{const items=[...(e.clipboardData?.items||[])].filter(x=>x.type.startsWith("image/"));if(!items.length)return;e.preventDefault();const files=items.map(i=>i.getAsFile()).filter((f):f is File=>!!f);if(files.length)void addImageFiles(files);});


messages.addEventListener("click",(e)=>{
  const t=e.target as HTMLElement;
  const copy=t.closest("[data-copy]") as HTMLElement|null;
  if(copy){const [kind,idxS]=(copy.getAttribute("data-copy")||"").split(":");const i=Number(idxS);const text=kind==="direct"?direct[i]?.content:groupHistory[i]?.content;if(text)void copyText(text);return;}
  const img=t.closest(".bubble-images img") as HTMLImageElement|null;
  if(img?.src) openLightbox(img.src);
});
lightbox.addEventListener("click",(e)=>{if(e.target===lightbox||(e.target as HTMLElement).id==="lightbox-close")closeLightbox();});

const composerEl=document.querySelector(".composer") as HTMLElement|null;
if(composerEl){
  ["dragenter","dragover"].forEach(ev=>composerEl.addEventListener(ev,(e)=>{e.preventDefault();composerEl.classList.add("drag-over");}));
  composerEl.addEventListener("dragleave",(e)=>{e.preventDefault();composerEl.classList.remove("drag-over");});
  composerEl.addEventListener("drop",(e)=>{e.preventDefault();composerEl.classList.remove("drag-over");const dt=(e as DragEvent).dataTransfer;if(!dt?.files?.length)return;void addImageFiles(dt.files);});
}


// --- boot ---
async function boot(){applyFontScale(clampFontScale(localStorage.getItem(FONT_SCALE_KEY)));chatLanguage=clampLanguage(localStorage.getItem(CHAT_LANGUAGE_KEY));renderLangPicker();[providers,characters,groups]=await Promise.all([invoke<AiProvider[]>("list_providers"),invoke<Character[]>("list_characters"),invoke<GroupChat[]>("list_groups")]);await refreshProviderReady();await warmSidebarPreviews();renderSidebar();const last=parseLastSession(localStorage.getItem(LAST_SESSION_KEY));let restored=false;if(last?.type==="group"&&groups.some(g=>g.id===last.id)){await selectGroup(last.id);restored=true;}else if(last?.type==="direct"&&characters.some(c=>c.id===last.id)){await selectCharacter(last.id);restored=true;}else if(characters.length){await selectCharacter(characters[0].id);restored=true;}if(!restored){empty();setBusy(false);}maybeShowPrivacy();if(!providerReady&&localStorage.getItem(PRIVACY_KEY))openSettings();input.focus();}void boot().catch(e=>empty("启动失败",String(e),"😵"));



