import "./styles.css";
import { invoke, streamCommand } from "./api";
import type { AiProvider, BranchHead, Character, ChatMessage, ChatMode, ConsolidationReport, ContextPreview, DataLocation, GroupChat, GroupMessage, KnowledgeDocument, Memory, MessageAttachment, ProviderTestResult, RagConfig, RelationGraph, RetrievalHit, SessionPreview, SessionSearchHit } from "./types";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { isPermissionGranted, requestPermission, sendNotification } from "@tauri-apps/plugin-notification";
import { avatarLabel, characterStatusDots, clampFontScale, commonModelsFor, contextNote, contextSourceSummary, filterMembersByQuery, chooseRoleSelectedSpeaker, SerialTaskQueue, FONT_SCALE_KEY, type FontScale, formatSessionTime, isPinnedToBottom, LAST_SESSION_KEY, mentionQueryAt, normalizeMemberOrder, parseLastSession, previewText, providerSettingsChanged, renderMarkdownLite, shouldShowTimeSep, sourceType, supportsVision, targetDimensions, replySnapshot, CHAT_LANGUAGE_KEY, clampLanguage, detectLanguage, greetingFor, normalizeTimestamps, dropGreetingOnly, type ChatLanguage, languageLabel, CHARACTER_TEMPLATES, templateById } from "./domain";
import { $, esc, id, time, now, resizeTextarea } from "./ui/dom";
import { bubbleDomId, captureScrollAnchor, findBubble, markAwaitingBubble, restoreScrollAnchor, updateBubbleText } from "./ui/chat-dom";
import { SIDEBAR_DRAWER_QUERY, setSidebarDrawerOpen } from "./ui/shell";
import { icon, paintStaticIcons } from "./ui/icons";
import { SessionContext } from "./session";

let providers:AiProvider[]=[];let characters:Character[]=[];let groups:GroupChat[]=[];let character:Character|null=null;let group:GroupChat|null=null;let direct:ChatMessage[]=[];let groupHistory:GroupMessage[]=[];let editingCharacterId:string|null=null;let editingGroupId:string|null=null;let confirmResolve:((v:boolean)=>void)|null=null;let filter="";let editingMemberOrder:string[]=[];let pendingAttachments:MessageAttachment[]=[];const attachmentUrlCache=new Map<string,string>();let typingName:string|null=null;let streamPatchTimer:number|null=null;let providerReady=true;let mentionActive=false;let mentionIndex=0;let mentionCandidates:{id:string;name:string;avatar:string}[]=[];let mentionStart=-1;const directPreviews=new Map<string,{text:string;ts?:number}>();const groupPreviews=new Map<string,{text:string;ts?:number}>();const directContextNotes=new Map<string,string>();const searchHits=new Map<string,{snippet:string;count:number}>();let searchTimer:number|null=null;let searchSeq=0;const drafts=new Map<string,string>();let me:{name:string;avatar:string}={name:"我",avatar:"我"};const ME_KEY="me-profile";const PINNED_KEY="pinned-keys";let pinned:Set<string>=new Set();let loadingEarlier=false;const unread=new Map<string,number>();let chatLanguage:ChatLanguage="zh";const session=new SessionContext();const persistQueue=new SerialTaskQueue();

const charList=$("#char-list"),groupList=$("#group-list"),messages=$("#messages"),input=$<HTMLTextAreaElement>("#input"),sendBtn=$<HTMLButtonElement>("#send"),headerAvatar=$("#header-avatar"),headerName=$("#header-name"),headerStatus=$("#header-status"),continueBtn=$("#continue-group"),knowledgeBtn=$<HTMLButtonElement>("#knowledge-btn"),composerHint=$("#composer-hint"),imageBtn=$<HTMLButtonElement>("#image-btn"),imageInput=$<HTMLInputElement>("#image-input"),pendingBox=$("#pending-attachments"),toastRoot=$("#toast-root"),lightbox=$("#lightbox"),lightboxImg=$<HTMLImageElement>("#lightbox-img"),setupBanner=$("#setup-banner"),setupBannerText=$("#setup-banner-text"),setupBannerBtn=$<HTMLButtonElement>("#setup-banner-btn"),mentionMenu=$("#mention-menu"),headerMoreBtn=$<HTMLButtonElement>("#header-more"),headerMenuPanel=$("#header-menu-panel");const replyChip=$("#reply-chip"),replyChipLabel=$("#reply-chip-label"),replyChipCancel=$("#reply-chip-cancel");const multiBar=$("#multi-bar"),multiCount=$("#multi-count"),multiDelete=$<HTMLButtonElement>("#multi-delete"),multiCancel=$("#multi-cancel");const favoritesOverlay=$("#favorites-overlay"),favoritesList=$("#favorites-list");const favoritesBtn=$("#favorites-btn"),multiBtn=$("#multi-btn");const scrollBottomBtn=$<HTMLButtonElement>("#scroll-bottom-btn");const charExportBtn=$<HTMLButtonElement>("#char-export"),charImportBtn=$<HTMLButtonElement>("#char-import"),charImportInput=$<HTMLInputElement>("#char-import-input");const backupAllBtn=$<HTMLButtonElement>("#backup-all"),backupList=$<HTMLSelectElement>("#backup-list"),backupRestoreBtn=$<HTMLButtonElement>("#backup-restore");
const appShell=$<HTMLElement>("#app"),sidebarToggle=$<HTMLButtonElement>("#sidebar-toggle"),sidebarClose=$<HTMLButtonElement>("#sidebar-close"),sidebarScrim=$<HTMLButtonElement>("#sidebar-scrim");
const charById=(x?:string)=>characters.find(c=>c.id===x);const providerById=(x:string)=>providers.find(p=>p.id===x);
function legacyGreetingCandidates(c:Character){return [c.greeting,greetingFor(c,"zh"),greetingFor(c,"en")].filter((x):x is string=>Boolean(x?.trim()));}
function providerConfigured(p?:AiProvider|null){if(!p||!p.enabled||!p.api_url)return false;if(p.has_api_key)return true;return /localhost|127\.0\.0\.1/.test(p.api_url);}
function characterNeedsSetup(c:Character){return !providerConfigured(providerById(c.provider_id));}
function rememberDirectPreview(characterId:string,history:ChatMessage[]){const last=[...history].reverse().find(m=>(m.content||"").trim()||(m.attachments&&m.attachments.length));if(!last){directPreviews.delete(characterId);return;}const text=last.role==="user"?`${me.name}：${previewText(last.content||"【图片】")}`:previewText(last.content||"【图片】");directPreviews.set(characterId,{text,ts:last.ts});}
function rememberGroupPreview(groupId:string,history:GroupMessage[]){const last=[...history].reverse().find(m=>(m.content||"").trim()&&m.content!=="（保持沉默）"&&m.content!=="（未发言）");if(!last){groupPreviews.delete(groupId);return;}const body=previewText(last.content||"");const text=last.sender_type==="user"?`${me.name}：${body}`:`${last.sender_name}：${body}`;groupPreviews.set(groupId,{text,ts:last.ts});}
// v2.1：启动只拉每个会话的最后一条预览（后端汇总），不再全量载入所有会话全文。
async function warmSidebarPreviews(){try{const previews=await invoke<SessionPreview[]>("list_session_previews");for(const p of previews){const body=previewText(p.text||"【图片】");if(p.kind==="direct"){const text=p.sender_type==="user"?`${me.name}：${body}`:body;directPreviews.set(p.id,{text,ts:p.ts??undefined});}else{const who=p.sender_type==="user"?me.name:p.sender_name;groupPreviews.set(p.id,{text:`${who}：${body}`,ts:p.ts??undefined});}}}catch{/* ignore */}}
// v2.1：跨会话搜索改为后端扫描，输入防抖后取回命中片段。
async function runSearch(){const q=filter.trim();const seq=++searchSeq;if(!q){searchHits.clear();renderSidebar();return;}try{const hits=await invoke<SessionSearchHit[]>("search_sessions",{query:q});if(seq!==searchSeq)return;searchHits.clear();for(const h of hits)searchHits.set(h.kind+":"+h.id,{snippet:h.snippet,count:h.count});}catch{if(seq!==searchSeq)return;searchHits.clear();}renderSidebar();}

const resize = () => resizeTextarea(input);
paintStaticIcons();


// --- feedback / media ---
function toast(msg:string,kind:"ok"|"error"|"info"="info"){const el=document.createElement("div");el.className=("toast "+(kind==="info"?"":kind)).trim();el.textContent=msg;toastRoot.appendChild(el);setTimeout(()=>{el.classList.add("leaving");setTimeout(()=>el.remove(),220);},3200);}
function openLightbox(src:string){if(!src)return;lightboxImg.src=src;lightbox.classList.remove("hidden");}
function closeLightbox(){lightbox.classList.add("hidden");lightboxImg.removeAttribute("src");}

// --- session / provider readiness ---
function saveLastSession(){if(session.mode==="direct"&&character)localStorage.setItem(LAST_SESSION_KEY,JSON.stringify({type:"direct",id:character.id}));else if(session.mode==="group"&&group)localStorage.setItem(LAST_SESSION_KEY,JSON.stringify({type:"group",id:group.id}));}
function applyFontScale(v:FontScale){document.documentElement.setAttribute("data-font",v);localStorage.setItem(FONT_SCALE_KEY,v);[...$("#font-size-picker").querySelectorAll("[data-font]")].forEach(b=>b.classList.toggle("active",b.getAttribute("data-font")===v));}function renderLangPicker(){[...$("#lang-picker").querySelectorAll("[data-lang]")].forEach(b=>b.classList.toggle("active",b.getAttribute("data-lang")===chatLanguage));}function applyChatLanguage(v:ChatLanguage){chatLanguage=v;localStorage.setItem(CHAT_LANGUAGE_KEY,v);renderLangPicker();if(session.mode)renderHistory();toast("对话语言："+languageLabel(v),"ok");}let uiTheme:"light"|"dark"|"system"="system";const THEME_KEY="ui-theme";function clampTheme(v:string|null|undefined):"light"|"dark"|"system"{return v==="dark"||v==="light"?v:"system";}function resolveTheme():"light"|"dark"{return uiTheme==="system"?(window.matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light"):uiTheme;}function renderThemePicker(){[...$("#theme-picker").querySelectorAll("[data-theme]")].forEach(b=>b.classList.toggle("active",b.getAttribute("data-theme")===uiTheme));}function applyTheme(v?:"light"|"dark"|"system"){if(v)uiTheme=v;document.documentElement.setAttribute("data-theme",resolveTheme());renderThemePicker();}
function renderScrollBtn(){scrollBottomBtn.classList.toggle("hidden",session.scrollPinned);}
function noteScrollPin(){session.scrollPinned=isPinnedToBottom(messages);if(session.scrollPinned)clearUnread();renderScrollBtn();}
function scrollMessagesIfPinned(force=false){if(force||session.scrollPinned)messages.scrollTop=messages.scrollHeight;}
async function refreshProviderReady(){try{providerReady=await invoke<boolean>("has_any_provider");}catch{providerReady=providers.some(p=>p.enabled&&p.api_url&&(p.has_api_key||/localhost|127\.0\.0\.1/.test(p.api_url)));}renderSetupBanner();}
function renderSetupBanner(){if(providerReady){setupBanner.classList.add("hidden");return;}setupBanner.classList.remove("hidden");setupBannerText.textContent="先连接一个模型，才能开口";}
function closeHeaderMenu(){headerMenuPanel.classList.add("hidden");headerMoreBtn.setAttribute("aria-expanded","false");}
function toggleHeaderMenu(){const open=headerMenuPanel.classList.contains("hidden");headerMenuPanel.classList.toggle("hidden",!open);headerMoreBtn.setAttribute("aria-expanded",open?"true":"false");}
function openSidebar(){setSidebarDrawerOpen(appShell,sidebarToggle,sidebarScrim,true);queueMicrotask(()=>sidebarClose.focus());}
function closeSidebar(focusToggle=false){setSidebarDrawerOpen(appShell,sidebarToggle,sidebarScrim,false);if(focusToggle&&window.matchMedia(SIDEBAR_DRAWER_QUERY).matches)sidebarToggle.focus();}
function openSettings(){$<HTMLInputElement>("#me-name").value=me.name;providerSettingsSnapshot=cloneProviders(providers);providerSettingsDirty=false;providerError.textContent="";setSettingsTab("provider");renderProviders();void showDataLocation();void refreshBackups();void loadRagConfig();settings.classList.remove("hidden");queueMicrotask(()=>{settingsScroll.scrollTop=0;});}
function currentGroupMembers(){if(!group)return [] as {id:string;name:string;avatar:string}[];return group.member_ids.map(id=>{const c=charById(id);return c?{id:c.id,name:c.name,avatar:avatarLabel(c.name,c.avatar)}:null;}).filter((x):x is {id:string;name:string;avatar:string}=>!!x);}
function closeMentionMenu(){mentionActive=false;mentionCandidates=[];mentionIndex=0;mentionStart=-1;mentionMenu.classList.add("hidden");mentionMenu.innerHTML="";}
function renderMentionMenu(){if(!mentionActive||!mentionCandidates.length){mentionMenu.classList.add("hidden");mentionMenu.innerHTML="";return;}mentionMenu.classList.remove("hidden");mentionMenu.innerHTML=mentionCandidates.map((m,i)=>`<button type="button" role="option" class="mention-item${i===mentionIndex?" active":""}" data-mention-i="${i}"><span class="avatar">${esc(avatarLabel(m.name,m.avatar))}</span><span>${esc(m.name)}</span></button>`).join("");}
function updateMentionFromInput(){if(session.mode!=="group"||!group){closeMentionMenu();return;}const cursor=input.selectionStart??input.value.length;const hit=mentionQueryAt(input.value,cursor);if(!hit){closeMentionMenu();return;}mentionStart=hit.start;mentionCandidates=filterMembersByQuery(currentGroupMembers(),hit.query);mentionActive=mentionCandidates.length>0;if(!mentionActive){mentionMenu.classList.add("hidden");mentionMenu.innerHTML="";return;}if(mentionIndex>=mentionCandidates.length)mentionIndex=0;renderMentionMenu();}
function applyMention(i=mentionIndex){const m=mentionCandidates[i];if(!m||mentionStart<0)return;const cursor=input.selectionStart??input.value.length;const before=input.value.slice(0,mentionStart);const after=input.value.slice(cursor);const insert="@"+m.name+" ";input.value=before+insert+after;const pos=before.length+insert.length;input.setSelectionRange(pos,pos);closeMentionMenu();resize();input.focus();}

function directStatusHtml(c:Character){if(characterNeedsSetup(c))return '<span class="dot warn"></span>离线 · 需配置';const note=directContextNotes.get(c.id);return '<span class="dot online"></span>在线'+(note?'<span class="ctx-note">'+esc(note)+'</span>':"");}
function setTyping(name:string|null){typingName=name;if(!session.mode)return;if(name){headerStatus.innerHTML='<span class="dot"></span><span class="typing-label">'+esc(name)+' 正在输入…</span>';}else if(session.mode==="direct"&&character){headerStatus.innerHTML=directStatusHtml(character);}else if(session.mode==="group"&&group){headerStatus.innerHTML='<span class="dot online"></span>在线 · '+group.member_ids.length+' 位角色';}}
function formatBubbleHtml(content:string){return content?renderMarkdownLite(content):"";}
function typingBubbleHtml(name:string,avatar:string){return '<article class="message-row assistant typing-row" data-typing="1"><div class="avatar">'+esc(avatarLabel(name,avatar))+'</div><div class="message-content"><div class="message-author">'+esc(name)+'</div><div class="bubble"><span></span><span></span><span></span></div></div></article>';}
function patchStreamingBubble(kind:"direct"|"group"){
  const target=session.pendingStreamBubble;
  if(!target||target.kind!==kind)return;
  const rows=kind==="direct"?direct:groupHistory;
  const message=rows.find(m=>m.id===target.messageId)??rows[target.index];
  const content=message?.content??"";
  if(!updateBubbleText(messages,target.domId,formatBubbleHtml(content))){
    // A render can race a throttled delta; rebuild once, then address the same id.
    renderHistory();
    updateBubbleText(messages,target.domId,formatBubbleHtml(content));
  }
  scrollMessagesIfPinned();
}
function scheduleStreamPatch(kind:"direct"|"group"){if(streamPatchTimer!=null)return;streamPatchTimer=window.setTimeout(()=>{streamPatchTimer=null;patchStreamingBubble(kind);},40);}
function copyText(text:string){const active=document.activeElement as HTMLElement|null;const scratch=document.createElement("textarea");scratch.value=text;scratch.readOnly=true;scratch.style.position="fixed";scratch.style.opacity="0";document.body.appendChild(scratch);scratch.select();try{if(!document.execCommand("copy"))throw new Error("copy failed");toast("已复制","ok");}catch{toast("复制失败","error");}finally{scratch.remove();active?.focus();}}let notifPerm:boolean|null=null;async function notificationPermissionGranted(){try{if(await invoke<boolean>("plugin:notification|is_permission_granted"))return true;}catch{/* fall back to the public API */}return isPermissionGranted();}async function notifyNewMessage(who:string,text:string){if(document.hasFocus())return;try{if(notifPerm===null){notifPerm=await notificationPermissionGranted();if(!notifPerm){notifPerm=(await requestPermission())==="granted";}}if(!notifPerm)return;sendNotification({title:`${who} 发来消息`,body:previewText(text||"")});}catch{/* ignore */}}

async function attachmentUrl(path:string):Promise<string>{const cached=attachmentUrlCache.get(path);if(cached)return cached;const url=await invoke<string>("load_attachment_data_url",{relativePath:path});
 // base64 data URL 单张可达数百 KB，跨会话浏览会无限累积；上限 60 张按插入序淘汰。
 if(attachmentUrlCache.size>=60){const first=attachmentUrlCache.keys().next().value;if(first!==undefined)attachmentUrlCache.delete(first);}
 attachmentUrlCache.set(path,url);return url;}
function renderPending(){if(!pendingAttachments.length){pendingBox.classList.add("hidden");pendingBox.innerHTML="";updateVisionHint();return;}pendingBox.classList.remove("hidden");pendingBox.innerHTML=pendingAttachments.map((a,i)=>`<div class="pending-att" data-pending="${i}"><img alt="${esc(a.name)}" src="${esc(attachmentUrlCache.get(a.path)??"")}" /><button type="button" data-remove-pending="${i}" title="移除" aria-label="移除">${icon("x")}</button></div>`).join("");updateVisionHint();void Promise.all(pendingAttachments.map(async(a,i)=>{if(attachmentUrlCache.has(a.path))return;try{const url=await attachmentUrl(a.path);const img=pendingBox.querySelector(`[data-pending="${i}"] img`) as HTMLImageElement|null;if(img)img.src=url;}catch{/* ignore */}}));}
function updateVisionHint(){const model=session.mode==="direct"?character?.model:null;const noVision=!!pendingAttachments.length&&session.mode==="direct"&&model&&!supportsVision(model);const groupPartial=!!pendingAttachments.length&&session.mode==="group";let text="";if(noVision)text="当前模型无法看图，将以文字说明代替";else if(groupPartial)text="部分角色可能无法看图";else if(pendingAttachments.length)text=`已选 ${pendingAttachments.length} 张图`;composerHint.textContent=text;composerHint.classList.toggle("hidden",!text);}
function fileToDataUrl(file:File):Promise<string>{return new Promise((resolve,reject)=>{const r=new FileReader();r.onload=()=>resolve(String(r.result||""));r.onerror=()=>reject(r.error);r.readAsDataURL(file);});}
async function compressImage(file:File):Promise<string>{const dataUrl=await fileToDataUrl(file);if(file.type==="image/gif")return dataUrl;const img=new Image();await new Promise<void>((res,rej)=>{img.onload=()=>res();img.onerror=()=>rej(new Error("解码图片失败"));img.src=dataUrl;});const dim=targetDimensions(img.naturalWidth,img.naturalHeight);if(dim.w===img.naturalWidth&&dim.h===img.naturalHeight&&file.size<=1024*1024)return dataUrl;const canvas=document.createElement("canvas");canvas.width=dim.w;canvas.height=dim.h;const ctx=canvas.getContext("2d");if(!ctx)return dataUrl;ctx.drawImage(img,0,0,dim.w,dim.h);return canvas.toDataURL("image/jpeg",0.85);}
async function addImageFiles(files:FileList|File[]){const list=[...files].filter(f=>f.type.startsWith("image/")||/\.(jpe?g|png|webp|gif)$/i.test(f.name));if(!list.length)return;if(pendingAttachments.length+list.length>3){toast("一次最多发送 3 张图片","error");return;}for(const file of list){if(file.size>4*1024*1024){toast(`图片过大（${file.name}），单张不超过 4MB`,"error");continue;}let dataUrl:string;try{dataUrl=await compressImage(file);}catch{try{dataUrl=await fileToDataUrl(file);}catch(e){toast(String(e),"error");continue;}}try{const att=await invoke<MessageAttachment>("save_chat_image",{name:file.name,dataUrl});attachmentUrlCache.set(att.path,dataUrl);pendingAttachments.push(att);}catch(e){toast(String(e),"error");}}renderPending();}
function clearPending(){pendingAttachments=[];renderPending();}


// --- chat chrome ---
function setBusy(value:boolean){session.setBusy(value);if(!value)updateVisionHint();const canSend=!!session.mode;sendBtn.disabled=!canSend;sendBtn.classList.toggle("stop",value);sendBtn.innerHTML=value?icon("square"):icon("send");sendBtn.title=value?"停止生成":"发送";sendBtn.setAttribute("aria-label",value?"停止生成":"发送");}
async function hydrateBubbleImages(){const imgs=[...messages.querySelectorAll<HTMLImageElement>("img[data-att-path]")];await Promise.all(imgs.map(async(img)=>{const path=img.dataset.attPath;if(!path)return;if((img.getAttribute("src")||"").startsWith("data:"))return;try{img.src=await attachmentUrl(path);}catch{img.alt="(图片加载失败)";}}));}
function empty(title="选择一个会话",subtitle="从会话列表选择联系人或群聊",avatar="角"){messages.innerHTML=`<div class="empty-state"><div class="empty-avatar">${esc(avatarLabel(title,avatar))}</div><h2>${esc(title)}</h2><p>${esc(subtitle)}</p></div>`;}
function renderSidebar(){
  const q=filter.trim().toLowerCase();
  const chars=characters.filter(c=>{if(!q)return true;if(c.name.toLowerCase().includes(q))return true;return searchHits.has("direct:"+c.id);}).sort((x,y)=>{const px=pinned.has("d:"+x.id)?1:0;const py=pinned.has("d:"+y.id)?1:0;if(px!==py)return py-px;return (directPreviews.get(y.id)?.ts??0)-(directPreviews.get(x.id)?.ts??0);});
  charList.innerHTML=chars.length?chars.map(c=>{
    const active=session.mode==="direct"&&character?.id===c.id?" active":"";
    const prev=directPreviews.get(c.id);
    const need=characterNeedsSetup(c);
    const hit=q?searchHits.get("direct:"+c.id):null;
    const sub=hit?hit.snippet:need?"需要配置接口":(prev?.text||"打个招呼吧");
    const subCls=hit?" c-sub search-hit":need?" c-sub need-setup":" c-sub";
    const sessionTime=prev?.ts?formatSessionTime(prev.ts):"";
    const dots=characterStatusDots({configured:!need,vision:supportsVision(c.model),memoryEnabled:c.memory_enabled}).map(d=>`<span class="status-dot ${d.kind}" title="${esc(d.label)}"></span>`).join("");
    const un=unread.get("d:"+c.id)||0;
    return `<div class="char-item${active}">`+
      `<button type="button" class="char-pick" data-char="${esc(c.id)}">`+
      `<span class="avatar">${esc(avatarLabel(c.name,c.avatar))}</span>${un?`<span class="unread-badge">${un}</span>`:""}`+
      `<span class="meta"><span class="c-name"><span class="c-name-text">${esc(c.name)}</span>${dots?`<span class="status-dots">${dots}</span>`:""}${sessionTime?`<span class="c-time">${esc(sessionTime)}</span>`:""}</span><span class="${subCls.trim()}">${esc(sub)}</span>${c.model?`<span class="c-actor">由 ${esc(c.model)} 出演</span>`:""}</span></span>`+
      `</button>`+
      `<span class="char-acts"><button type="button" class="pin-btn${pinned.has("d:"+c.id)?" on":""}" data-pin-char="${esc(c.id)}" title="${pinned.has("d:"+c.id)?"取消置顶":"置顶"}" aria-label="${pinned.has("d:"+c.id)?"取消置顶":"置顶"}">${icon("pin")}</button><button type="button" class="char-edit" data-edit-char="${esc(c.id)}" title="编辑角色" aria-label="编辑角色">${icon("ellipsis")}</button></span>`+
      `</div>`;
  }).join(""):`<div class="char-list-empty">${q?"没有匹配的角色":"暂无角色"}</div>`;
  const gs=groups.filter(g=>{if(!q)return true;if(g.name.toLowerCase().includes(q))return true;return searchHits.has("group:"+g.id);}).sort((x,y)=>{const px=pinned.has("g:"+x.id)?1:0;const py=pinned.has("g:"+y.id)?1:0;if(px!==py)return py-px;return (groupPreviews.get(y.id)?.ts??0)-(groupPreviews.get(x.id)?.ts??0);});
  groupList.innerHTML=gs.length?gs.map(g=>{
    const active=session.mode==="group"&&group?.id===g.id?" active":"";
    const prev=groupPreviews.get(g.id);
    const ghit=q?searchHits.get("group:"+g.id):null;
    const sub=ghit?ghit.snippet:prev?.text||`${g.member_ids.length} 位角色`;
    const sessionTime=prev?.ts?formatSessionTime(prev.ts):"";
    const un=unread.get("g:"+g.id)||0;
    return `<div class="char-item${active}">`+
      `<button type="button" class="char-pick" data-group="${esc(g.id)}">`+
      `<span class="avatar group-avatar">${esc(avatarLabel(g.name,g.avatar))}</span>${un?`<span class="unread-badge">${un}</span>`:""}`+
      `<span class="meta"><span class="c-name"><span class="c-name-text">${esc(g.name)}</span>${sessionTime?`<span class="c-time">${esc(sessionTime)}</span>`:""}</span><span class="c-sub">${esc(sub)}</span></span>`+
      `</button>`+
      `<span class="char-acts"><button type="button" class="pin-btn${pinned.has("g:"+g.id)?" on":""}" data-pin-group="${esc(g.id)}" title="${pinned.has("g:"+g.id)?"取消置顶":"置顶"}" aria-label="${pinned.has("g:"+g.id)?"取消置顶":"置顶"}">${icon("pin")}</button><button type="button" class="char-edit" data-edit-group="${esc(g.id)}" title="编辑群聊" aria-label="编辑群聊">${icon("ellipsis")}</button></span>`+
      `</div>`;
  }).join(""):`<div class="char-list-empty">${q?"没有匹配的群聊":"暂无群聊"}</div>`;
}
function bubble(m:ChatMessage|GroupMessage,who:string,avatar:string,isUser:boolean,index:number,kind:"direct"|"group",opts?:{error?:boolean;ts?:number;showAuthor?:boolean;synthetic?:boolean}){const content=m.content||"";const attachments=m.attachments||[];const replyTo=m.reply_to;const starred=!!m.starred;const read=(m as any).read!==undefined?(m as any).read:true;const replyBlock=replyTo?('<div class="reply-ref"><span class="reply-author">'+esc(replyTo.author)+'</span><span class="reply-text">'+esc(replyTo.preview)+'</span></div>'):"";const syntheticActions='<div class="bubble-actions"><button data-reply-transient title="回复" aria-label="回复">'+icon("reply")+'</button><button data-copy-transient title="复制" aria-label="复制">'+icon("copy")+'</button></div>';const actions=session.multiSelect?"":opts?.synthetic?syntheticActions:('<div class="bubble-actions"><button data-reply="'+kind+':'+index+'" title="回复" aria-label="回复">'+icon("reply")+'</button><button data-copy="'+kind+':'+index+'" title="复制" aria-label="复制">'+icon("copy")+'</button><button data-edit-msg="'+kind+':'+index+'" title="就地编辑" aria-label="就地编辑">'+icon("pen")+'</button><button data-star="'+kind+':'+index+'" title="'+(starred?"取消收藏":"收藏")+'" aria-label="'+(starred?"取消收藏":"收藏")+'" class="'+(starred?'on':'')+'">'+icon("star")+'</button><button data-branch="' + kind + ':' + index + '" title="从此分支" aria-label="从此分支">'+icon("gitBranch")+'</button>'+(isUser?"":(kind==="direct"?(opts?.error?'<button data-retry="'+index+'" title="重试">重试</button>':'<button data-regen="'+index+'" title="重新生成" aria-label="重新生成">'+icon("refresh")+'</button>'):""))+'<button data-del-'+kind+'="'+index+'" title="删除" aria-label="删除">'+icon("trash")+'</button></div>');const imgs=attachments.filter(a=>(a.mime||"").startsWith("image/"));const imgHtml=imgs.length?'<div class="bubble-images">'+imgs.map(a=>'<img data-att-path="'+esc(a.path)+'" alt="'+esc(a.name)+'" title="'+esc(a.name)+'" src="'+esc(attachmentUrlCache.get(a.path)??"")+'" />').join("")+'</div>':"";const textHtml=(content||!imgHtml)?'<div class="bubble-text">'+formatBubbleHtml(content)+'</div>':"";const errCls=opts?.error?' error':"";const showAuthor=opts?.showAuthor!==false;const author=showAuthor?('<div class="message-author">'+(isUser?esc(who):('<span class="role-tag">'+esc(who)+'</span>'))+' <span class="msg-time">'+time(opts?.ts)+'</span>'+(starred?'<span class="msg-star" title="已收藏">'+icon("star","ui-icon inline-icon")+'</span>':"")+'</div>'):"";const tickHtml=isUser?('<span class="read-tick-float'+(read?'':' delivered')+'" title="'+(read?"已读":"已送达")+'">'+icon("checkCheck")+'</span>'):"";const srcSummary=isUser?"":contextSourceSummary((m as any).meta);const srcHtml=srcSummary?'<details class="ctx-sources"><summary>用了什么</summary><div>'+esc(srcSummary)+'</div></details>':"";const av=isUser?"":('<div class="avatar">'+esc(avatarLabel(who,avatar))+'</div>');const selCls=session.selected.has(index)?' sel':"";const check=session.multiSelect&&!opts?.synthetic?'<label class="msg-check"><input type="checkbox" data-select="'+index+'"'+(session.selected.has(index)?' checked':'')+' aria-label="选择消息"/></label>':"";return '<article class="message-row '+(isUser?'user':'assistant')+selCls+'" data-index="'+index+'" data-bubble-id="'+esc(bubbleDomId(kind,index,m.id))+'">'+check+av+'<div class="message-content">'+author+replyBlock+'<div class="bubble'+errCls+'">'+imgHtml+textHtml+actions+'</div>'+tickHtml+srcHtml+'</div></article>';}
function renderHistory(){
  if(!session.mode){empty();return}
  if(session.mode==="direct"&&character){
    headerAvatar.textContent=avatarLabel(character.name,character.avatar);
    headerName.textContent=character.name;
    headerStatus.innerHTML=directStatusHtml(character);
    continueBtn.classList.add("hidden");
    knowledgeBtn.classList.remove("hidden");
    const syntheticGreeting=direct.length===0;
    const rows=syntheticGreeting?[{role:"assistant",content:greetingFor(character,chatLanguage),ts:now()} as ChatMessage]:direct;
    const len=rows.length;
    const start=len>session.directWindow?len-session.directWindow:0;
    let html=start>0?`<button type="button" class="load-more" data-load-more="direct">已显示最近 ${len-start} 条 · 上滑或点击加载更早（还有 ${start} 条）</button>`:"";
    let prevTs=start>0?rows[start-1].ts:undefined;
    for(let i=start;i<len;i++){
      const m=rows[i];
      if(shouldShowTimeSep(prevTs,m.ts)) html+=`<div class="time-sep">${esc(formatSessionTime(m.ts)||time(m.ts))}</div>`;
      const showAuthor=m.role!=="user";
      html+=bubble(m,m.role==="user"?me.name:character!.name,m.role==="user"?me.avatar:character!.avatar,m.role==="user",i,"direct",{error:m.role==="assistant"&&m.content.startsWith("发送失败："),ts:m.ts,showAuthor,synthetic:syntheticGreeting});
      prevTs=m.ts;
    }
    messages.innerHTML=html;
    session.setRenderedEnd("direct",len);
    rememberDirectPreview(character.id,direct);
  }
  if(session.mode==="group"&&group){
    headerAvatar.textContent=avatarLabel(group.name,group.avatar);
    headerName.textContent=group.name;
    headerStatus.innerHTML=`<span class="dot"></span>${group.member_ids.length} 位角色`;
    continueBtn.classList.remove("hidden");
    knowledgeBtn.classList.add("hidden");
    if(!groupHistory.length){
      messages.innerHTML="<div class='empty-state'><div class='empty-avatar'>群</div><h2>群已就绪</h2><p>发一句，让他们自然接话；需要时再 @ 点名。</p></div>";
      session.resetRenderedEnd("group");
    }else{
      let html="";
      const glen=groupHistory.length;
      const gstart=glen>session.groupWindow?glen-session.groupWindow:0;
      if(gstart>0) html=`<button type="button" class="load-more" data-load-more="group">已显示最近 ${glen-gstart} 条 · 上滑或点击加载更早（还有 ${gstart} 条）</button>`;
      let prevTs=gstart>0?groupHistory[gstart-1].ts:undefined; let prevSender=gstart>0?(groupHistory[gstart-1].sender_type==="user"?"user":(groupHistory[gstart-1].sender_id||groupHistory[gstart-1].sender_name)):"";
      for(let i=gstart;i<glen;i++){
        const m=groupHistory[i];
        // 跳过占位消息；但最后一条允许空内容——那是正在流式输出的新发言者的气泡，
        // 不渲染它会让增量文本写进上一个角色的气泡。
        if(m.sender_type==="character"&&(m.content==="（保持沉默）"||m.content==="（未发言）"||(!m.content&&i<glen-1)))continue;
        if(shouldShowTimeSep(prevTs,m.ts)) html+=`<div class="time-sep">${esc(formatSessionTime(m.ts)||time(m.ts))}</div>`;
        const isUser=m.sender_type==="user";
        const senderKey=isUser?"user":(m.sender_id||m.sender_name);
        const showAuthor=!isUser && senderKey!==prevSender;
        html+=bubble(m,m.sender_name,isUser?me.avatar:charById(m.sender_id)?.avatar??m.sender_name,isUser,i,"group",{ts:m.ts,showAuthor:isUser?false:showAuthor});
        prevTs=m.ts; prevSender=senderKey;
      }
      session.setRenderedEnd("group",glen);
      messages.innerHTML=html;
    }
    rememberGroupPreview(group.id,groupHistory);
  }
  renderChrome();
}
function renderChrome(){
  messages.querySelectorAll(".typing-row").forEach(r=>r.remove());
  // 打字点优先画进流式占位气泡；只有占位气泡不在渲染窗口里（上滑读历史）才补一条独立的
  // typing-row。两者同时出现就是「回复多了一栏」。
  const pending=typingName?session.pendingStreamBubble:null;
  if(!markAwaitingBubble(messages,pending?.domId??null)&&typingName){
    const av=session.mode==="direct"?(character?.avatar??character?.name??"角"):(characters.find(x=>x.name===typingName)?.avatar??typingName);
    messages.insertAdjacentHTML("beforeend",typingBubbleHtml(typingName,av));
  }
  void hydrateBubbleImages();
  // 尊重 session.scrollPinned：用户上滑阅读时任何重渲染（回复完成/群聊换人/收藏删除）
  // 都不得把视口拽回底部，否则未读角标机制也会失效。
  scrollMessagesIfPinned();
  renderScrollBtn();
  setBusy(session.busy);
  updateVisionHint();
  renderSetupBanner();
  input.placeholder=session.mode==="group"?"发消息给群聊，需要时再 @ 点名…":(character?`和 ${character.name} 说点什么…`:"说点什么…");
  saveLastSession();
  renderSidebar();
}
function appendTail(kind:"direct"|"group"){
  if(kind==="direct"&&character){
    const rows=direct; const start=session.renderedDirectEnd;
    if(start<=0&&rows.length){renderHistory();return;}
    if(start>rows.length){renderHistory();return;}
    if(start>=rows.length){return;}
    let html=""; let prevTs=start>0?rows[start-1].ts:undefined;
    for(let i=start;i<rows.length;i++){
      const m=rows[i];
      if(shouldShowTimeSep(prevTs,m.ts)) html+=`<div class="time-sep">${esc(formatSessionTime(m.ts)||time(m.ts))}</div>`;
      const showAuthor=m.role!=="user";
      html+=bubble(m,m.role==="user"?me.name:character!.name,m.role==="user"?me.avatar:character!.avatar,m.role==="user",i,"direct",{error:m.role==="assistant"&&m.content.startsWith("发送失败："),ts:m.ts,showAuthor});
      prevTs=m.ts;
    }
    messages.insertAdjacentHTML("beforeend",html);
    session.setRenderedEnd("direct",rows.length);
    rememberDirectPreview(character.id,direct);
  } else if(kind==="group"&&group){
    const rows=groupHistory; const start=session.renderedGroupEnd;
    if(start<=0&&rows.length){renderHistory();return;}
    if(start>rows.length){renderHistory();return;}
    if(start>=rows.length){return;}
    let prevTs:number|undefined; let prevSender="";
    const li=start-1;
    if(li>=0){prevTs=rows[li].ts;const p=rows[li];prevSender=p.sender_type==="user"?"user":(p.sender_id||p.sender_name);}
    let html=""; let lastRendered=start-1;
    for(let i=start;i<rows.length;i++){
      const m=rows[i];
      if(m.sender_type==="character"&&(m.content==="（保持沉默）"||m.content==="（未发言）"||(!m.content&&i<rows.length-1)))continue;
      if(shouldShowTimeSep(prevTs,m.ts)) html+=`<div class="time-sep">${esc(formatSessionTime(m.ts)||time(m.ts))}</div>`;
      const isUser=m.sender_type==="user";
      const senderKey=isUser?"user":(m.sender_id||m.sender_name);
      const showAuthor=!isUser && senderKey!==prevSender;
      html+=bubble(m,m.sender_name,isUser?me.avatar:charById(m.sender_id)?.avatar??m.sender_name,isUser,i,"group",{ts:m.ts,showAuthor:isUser?false:showAuthor});
      lastRendered=i; prevTs=m.ts; prevSender=senderKey;
    }
    if(html){messages.insertAdjacentHTML("beforeend",html);}
    session.setRenderedEnd("group",lastRendered+1);
    rememberGroupPreview(group.id,groupHistory);
  }
  renderChrome();
}

// session.busy 守卫必须最先执行：生成期间误点侧栏不应清掉待发图片或重置渲染窗口。
// 切换会话必须退出分支模式：session.activeBranch 残留会把新会话的每次对话写进旧会话的分支。
// 同理，回复引用条与多选栏是 session 里那几个消息游标的界面投影：beginSession/clearSession
// 已把游标清零，这里必须跟着重画，否则栏还挂在上面而点它已经不对应任何东西。
function renderSelectedHistory(){const box=messages as HTMLElement;const behavior=box.style.scrollBehavior;box.style.scrollBehavior="auto";session.scrollPinned=true;renderSessionChrome();renderHistory();box.scrollTop=box.scrollHeight;box.style.scrollBehavior=behavior;}
async function selectCharacter(cid:string){if(session.busy)return;saveDraft();clearPending();closeMentionMenu();character=characters.find(c=>c.id===cid)??null;group=null;const selectionEpoch=character?session.beginSession("direct",cid):(session.clearSession(),session.epoch);const valid=!!character;let h:ChatMessage[]=[];
 if(valid){try{h=dropGreetingOnly(normalizeTimestamps(await invoke<ChatMessage[]>("load_conversation",{characterId:cid})),legacyGreetingCandidates(character!));}catch(e){toast("加载会话失败："+String(e),"error");}}
 // 快速连续切换时丢弃过期结果，避免把 A 的历史渲染进 B 的窗口。
 if(valid&&(!session.isCurrent(selectionEpoch,"direct",cid)||character?.id!==cid))return;
 direct=h;clearUnread();renderSidebar();renderSelectedHistory();loadDraft();}
async function selectGroup(gid:string){if(session.busy)return;saveDraft();clearPending();closeMentionMenu();group=groups.find(g=>g.id===gid)??null;character=null;const selectionEpoch=group?session.beginSession("group",gid):(session.clearSession(),session.epoch);const valid=!!group;let h:GroupMessage[]=[];
 if(valid){try{h=normalizeTimestamps(await invoke<GroupMessage[]>("load_group_conversation",{groupId:gid}));}catch(e){toast("加载会话失败："+String(e),"error");}}
 if(valid&&(!session.isCurrent(selectionEpoch,"group",gid)||group?.id!==gid))return;
 groupHistory=h;clearUnread();renderSidebar();renderSelectedHistory();loadDraft();}
function cloneHistory<T extends ChatMessage|GroupMessage>(history:T[]):T[]{return history.map(m=>({...m,attachments:m.attachments?.map(a=>({...a})),reply_to:m.reply_to?{...m.reply_to}:m.reply_to} as T));}
function enqueuePersist(task:()=>Promise<void>):Promise<void>{return persistQueue.enqueue(task);}
function persistDirect(){const branch=session.activeBranch?{key:session.activeBranch.key,id:session.activeBranch.id}:null;const cid=character?.id;const history=cloneHistory(direct);return enqueuePersist(async()=>{if(branch){await invoke("update_branch",{key:branch.key,id:branch.id,history});}else if(cid){await invoke("save_conversation",{characterId:cid,history});}})}
function persistGroup(){const branch=session.activeBranch?{key:session.activeBranch.key,id:session.activeBranch.id}:null;const gid=group?.id;const history=cloneHistory(groupHistory);return enqueuePersist(async()=>{if(branch){await invoke("update_branch",{key:branch.key,id:branch.id,history});}else if(gid){await invoke("save_group_conversation",{groupId:gid,history});}})}
function followLanguage(text:string,history:(ChatMessage|GroupMessage)[]):"zh"|"en"{if(text.trim())return detectLanguage(text);const last=[...history].reverse().find(m=>((m as ChatMessage).role==="user"||(m as GroupMessage).sender_type==="user")&&m.content.trim());return detectLanguage(last?.content??"");}
async function stop(){session.requestStop();const requestId=session.activeRequestId;if(requestId)await invoke("cancel_request",{requestId});composerHint.textContent="正在停止…";composerHint.classList.remove("hidden");}

// --- messaging ---
async function streamDirectReply(userIndex:number){
  if(!character)return;
  const c=character;
  const user=direct[userIndex];
  if(!user||user.role!=="user")return;
  const reply:ChatMessage={id:id("msg"),role:"assistant",content:"",ts:now()};
  direct.push(reply);
  const replyIndex=direct.length-1;
  const target={kind:"direct" as const,messageId:reply.id!,index:replyIndex,domId:bubbleDomId("direct",replyIndex,reply.id)};
  const requestId=id("direct");
  session.beginRequest(requestId,target);
  setTyping(c.name);
  session.scrollPinned=true;
  appendTail("direct");
  setBusy(true);
  try{
    const lang=chatLanguage==="follow"?followLanguage(user.content,direct.slice(0,userIndex+1)):chatLanguage;
    const preview=await streamCommand<ContextPreview>("send_message",{characterId:c.id,history:direct.slice(0,-1),requestId,language:lang,branchId:session.activeBranch?.id??null},d=>{reply.content+=d;scheduleStreamPatch("direct")});
    const note=contextNote(preview);
    if(note)directContextNotes.set(c.id,note);else directContextNotes.delete(c.id);
    if(preview&&(preview.memory_hits||preview.knowledge_hits))reply.meta={memory_hits:preview.memory_hits,knowledge_hits:preview.knowledge_hits};
    if(!reply.content)reply.content="（已停止）";
  }catch(e){
    if(!reply.content){reply.content="发送失败："+String(e);(reply as ChatMessage & {error?:boolean}).error=true as never;}
    toast(String(e),"error");
  }finally{
    const um=direct[userIndex];
    if(um&&um.role==="user")um.read=true;
    try{await persistDirect();}catch(e){toast("保存失败："+String(e),"error");}
    if(!session.scrollPinned)bumpUnread();
    if(!document.hasFocus()&&reply.content&&!(reply as any).error)void notifyNewMessage(c.name,reply.content);
    session.completeRequest(requestId);
    session.finishGeneration();
    setTyping(null);
    setBusy(false);
    renderHistory();
  }
}
async function sendDirect(text:string,attachments:MessageAttachment[]=[],replyTo?:{author:string;preview:string}|null){if(!character)return;direct.push({id:id("msg"),role:"user",content:text,attachments:attachments.length?attachments:undefined,ts:now(),reply_to:replyTo||null,read:false});renderHistory();await streamDirectReply(direct.length-1);}
async function runGroup(text?:string,attachments:MessageAttachment[]=[],replyTo?:{author:string;preview:string}|null){
  if(!group||session.busy)return;
  session.scrollPinned=true;
  session.abortGroup=false;
  setBusy(true);
  let pendingReplyId:string|null=null;
  try{
 if(text!==undefined||attachments.length){groupHistory.push({id:id("msg"),sender_type:"user",sender_name:me.name,content:text||"",attachments:attachments.length?attachments:undefined,ts:now(),reply_to:replyTo||null,read:true});appendTail("group");await persistGroup();}
 // plan 与 persist 都可能失败（例如群成员被删到只剩一人）；必须在 try 里，
 // 否则异常绕过 finally，session.busy 永久卡死、发送键变停止、全应用锁死。
  const planned=await invoke<string[]>("plan_group_speakers",{groupId:group.id,history:groupHistory,rounds:group.auto_rounds});let roleNext:string|null=null;
  for(let turn=0;turn<planned.length&&!session.abortGroup;turn++){
    const speakerId=roleNext??planned[turn];
    roleNext=null;
    const speaker=charById(speakerId);
    if(!speaker)continue;
    const reply:GroupMessage={id:id("gmsg"),sender_type:"character",sender_id:speaker.id,sender_name:speaker.name,content:"",ts:now()};
    groupHistory.push(reply);
    const replyIndex=groupHistory.length-1;
    const target={kind:"group" as const,messageId:reply.id,index:replyIndex,domId:bubbleDomId("group",replyIndex,reply.id)};
    const requestId=id("group");
    pendingReplyId=reply.id;
    session.replaceRequest(requestId,target);
    setTyping(speaker.name);
    appendTail("group");
    setBusy(true);
    const gl=chatLanguage==="follow"?followLanguage(text??"",groupHistory.slice(0,-1)):chatLanguage;
    const kept=await streamCommand<boolean>("send_group_message",{groupId:group.id,speakerId:speaker.id,history:groupHistory.slice(0,-1),requestId,language:gl,branchId:session.activeBranch?.id??null},d=>{reply.content+=d;scheduleStreamPatch("group")},cancelled=>{if(cancelled)session.requestStop()});
    session.completeRequest(requestId);
    patchStreamingBubble("group");
 // kept===false：发言者在重复自己最近说过的话，被后端护栏拦下（跟别人复读不限，
 // 复读机玩梗放行）。与空回复同路径静默跳过：不入库、不报错、轮次继续——
 // 已流式渲染的气泡一并移除，避免界面残留未入库的内容。
    if(!reply.content||kept===false){
      const popIdx=groupHistory.length-1;
      groupHistory.pop();
      findBubble(messages,target.domId)?.remove();
      session.setRenderedEnd("group",popIdx);
      session.clearPendingStreamBubble();
      await persistGroup();
      pendingReplyId=null;
      continue;
    }
    if(group.speaking_mode==="role_selected"){
      roleNext=chooseRoleSelectedSpeaker(planned[turn+1]??planned[turn]??speaker.id,reply.content,currentGroupMembers(),speaker.id);
      if(roleNext===speaker.id)roleNext=null;
    }
    if(!session.scrollPinned)bumpUnread();
    if(!document.hasFocus()&&reply.content)void notifyNewMessage(speaker.name,reply.content);
    await persistGroup();
    pendingReplyId=null;
    session.clearPendingStreamBubble();
  }
  }catch(e){
    if(pendingReplyId){const pendingIndex=groupHistory.findIndex(m=>m.id===pendingReplyId);if(pendingIndex>=0)groupHistory.splice(pendingIndex,1);pendingReplyId=null;}
    try{await persistGroup();}catch(saveError){toast("保存失败："+String(saveError),"error");}
    toast(String(e),"error");
  }finally{
    session.finishGeneration();
    setTyping(null);
    setBusy(false);
    renderHistory();
  }
}
async function send(fromButton=false){if(session.busy){if(!fromButton&&(input.value.trim()||pendingAttachments.length))return;await stop();return;}if(!providerReady){renderSetupBanner();toast("先连接一个模型，才能发送","error");return;}const text=input.value.trim();const atts=[...pendingAttachments];if((!text&&!atts.length)||!session.mode)return;const replyTo=session.pendingReply;session.pendingReply=null;renderReplyChip();const sk=convKey();if(sk)drafts.delete(sk);input.value="";resize();clearPending();closeMentionMenu();session.scrollPinned=true;if(session.mode==="direct")await sendDirect(text,atts,replyTo);else await runGroup(text,atts,replyTo)}
async function regenerate(i:number){if(session.busy||!character)return;let user=i-1;while(user>=0&&direct[user].role!=="user")user--;if(user<0)return;direct=direct.slice(0,user+1);
 // 截断后立刻重渲染：重置渲染游标并清掉旧的失败气泡，否则新回复会流进带着
 // 错误样式和过期时间戳的旧气泡里。
 renderHistory();
  await streamDirectReply(user)}
function convKey(){return session.currentKey();}function saveDraft(){const k=convKey();if(k)drafts.set(k,input.value);}function loadDraft(){input.value=drafts.get(convKey())||"";resize();}function togglePin(key:string){if(pinned.has(key))pinned.delete(key);else pinned.add(key);localStorage.setItem(PINNED_KEY,JSON.stringify([...pinned]));renderSidebar();}
function clearUnread(){const k=convKey();if(unread.get(k)){unread.set(k,0);renderSidebar();}}
// v2.1：长历史分批加载——扩大渲染窗口后保持滚动锚点，读到顶部自动续载更早消息。
function loadEarlier(kind:"direct"|"group"){const box=messages as HTMLElement;const anchor=captureScrollAnchor(box);if(kind==="direct")session.directWindow+=session.loadBatchSize;else session.groupWindow+=session.loadBatchSize;renderHistory();const behavior=box.style.scrollBehavior;box.style.scrollBehavior="auto";restoreScrollAnchor(box,anchor);box.style.scrollBehavior=behavior;}
function maybeLoadEarlier(){if(loadingEarlier||messages.scrollTop>60)return;if(session.mode==="direct"&&character&&direct.length>session.directWindow){loadingEarlier=true;loadEarlier("direct");loadingEarlier=false;}else if(session.mode==="group"&&group&&groupHistory.length>session.groupWindow){loadingEarlier=true;loadEarlier("group");loadingEarlier=false;}}
function bumpUnread(){const k=convKey();if(!k)return;unread.set(k,(unread.get(k)||0)+1);renderSidebar();}
// 会话游标（回复引用 / 多选）的界面投影。session.beginSession/clearSession 会把游标清零，
// 每个清零点都必须跟一次这个重画，否则栏还挂在界面上而点它已经不对应任何消息。
function renderSessionChrome(){renderReplyChip();renderMultiBar();}
function renderReplyChip(){if(session.pendingReply){replyChip.classList.remove("hidden");replyChipLabel.textContent="回复 "+session.pendingReply.author+"："+session.pendingReply.preview;}else replyChip.classList.add("hidden");}
function setReply(kind:"direct"|"group",i:number){const m=kind==="direct"?direct[i]:groupHistory[i];if(!m)return;const who=kind==="direct"?((m as ChatMessage).role==="user"?me.name:character?.name||"对方"):((m as GroupMessage).sender_name||"对方");session.pendingReply=replySnapshot(who,m.content||"");renderReplyChip();if(!session.multiSelect)input.focus();}
function cancelReply(){session.pendingReply=null;renderReplyChip();}
function startEdit(kind:"direct"|"group",i:number){if(session.busy)return;const arr=kind==="direct"?direct:groupHistory;const m=arr[i];if(!m)return;session.editingKind=kind;session.editingIndex=i;renderHistory();const row=messages.querySelector('.message-row[data-index="'+i+'"]');const bt=row?.querySelector(".bubble-text");if(row&&bt){const wrap=document.createElement("div");wrap.className="edit-wrap";const ta=document.createElement("textarea");ta.className="edit-textarea";ta.value=m.content||"";const bar=document.createElement("div");bar.className="edit-bar";bar.innerHTML='<button type="button" data-save-edit>保存</button><button type="button" data-cancel-edit>取消</button>';ta.addEventListener("keydown",(e)=>{if(e.key==="Enter"&&(e.ctrlKey||e.metaKey)){e.preventDefault();void saveEdit();}else if(e.key==="Escape"){e.preventDefault();cancelEdit();}});wrap.appendChild(ta);wrap.appendChild(bar);bt.replaceWith(wrap);if(m.content)ta.setSelectionRange(ta.value.length,ta.value.length);ta.focus();}}
async function saveEdit(){const kind=session.editingKind;const i=session.editingIndex;if(kind==null||i==null)return;const arr=kind==="direct"?direct:groupHistory;const m=arr[i];if(!m)return;const ta=messages.querySelector<HTMLTextAreaElement>(".edit-textarea");const content=ta?ta.value.trim():m.content;session.editingKind=null;session.editingIndex=null;if(kind==="direct"&&(m as ChatMessage).role==="user"){direct=direct.slice(0,i+1);direct[i]={...(m as ChatMessage),content,read:false};renderHistory();await streamDirectReply(i);return;}m.content=content;if(kind==="direct"){if(character)rememberDirectPreview(character.id,arr as ChatMessage[]);try{await persistDirect();}catch(e){toast("保存失败："+String(e),"error");}}else{if(group)rememberGroupPreview(group.id,arr as GroupMessage[]);try{await persistGroup();}catch(e){toast("保存失败："+String(e),"error");}}renderHistory();}
function cancelEdit(){session.editingKind=null;session.editingIndex=null;renderHistory();}
function toggleStar(kind:"direct"|"group",i:number){const arr=kind==="direct"?direct:groupHistory;const m=arr[i];if(!m)return;m.starred=!m.starred;if(kind==="direct")void persistDirect();else void persistGroup();renderHistory();}
function enterMultiSelect(){session.multiSelect=true;session.selected.clear();renderHistory();renderMultiBar();}
function exitMultiSelect(){session.multiSelect=false;session.selected.clear();renderHistory();renderMultiBar();}
function renderMultiBar(){if(session.multiSelect){multiBar.classList.remove("hidden");multiCount.textContent="已选 "+session.selected.size+" 条";multiDelete.disabled=session.selected.size===0;}else multiBar.classList.add("hidden");}
function toggleSelect(i:number){if(session.selected.has(i))session.selected.delete(i);else session.selected.add(i);renderHistory();renderMultiBar();}
function deleteSelected(){if(session.busy)return;const arr=session.mode==="direct"?direct:groupHistory;const idxs=[...session.selected].sort((a,b)=>b-a);for(const i of idxs){if(i>=0&&i<arr.length)arr.splice(i,1);}session.selected.clear();if(session.mode==="direct")void persistDirect();else void persistGroup();exitMultiSelect();}
function openFavorites(){if(!session.mode)return;favoritesOverlay.classList.remove("hidden");const arr=session.mode==="direct"?direct:groupHistory;const star=arr.map((m,i)=>[i,m] as const).filter(([,m])=>(m as any).starred);favoritesList.innerHTML=star.length?star.map(([i,m])=>`<div class="fav-item"><b>${esc(session.mode==="direct"?((m as ChatMessage).role==="user"?me.name:character?.name||""):((m as GroupMessage).sender_name||""))}</b><p>${esc((m.content||"【图片】").slice(0,80))}</p><button type="button" data-fav-jump="${i}">前往</button></div>`).join(""):"<p class='muted'>还没有收藏的消息。请在消息操作中选择收藏。</p>";}
function jumpToMessage(i:number){favoritesOverlay.classList.add("hidden");
 // 目标在渲染窗口外时先扩大窗口再跳，否则「前往」静默失效。
 const len=session.mode==="direct"?direct.length:groupHistory.length;
 const win=session.mode==="direct"?session.directWindow:session.groupWindow;
 if(len-i>win){if(session.mode==="direct")session.directWindow=len-i+50;else session.groupWindow=len-i+50;renderHistory();}
 const row=messages.querySelector('.message-row[data-index="'+i+'"]');if(row)row.scrollIntoView({block:"center",behavior:"smooth"});}
async function clearChat(){if(!session.mode||session.busy||!(await confirmBox("清空对话","此操作会清空当前全部聊天记录。")))return;const kind=session.mode;const c=character;const g=group;setBusy(true);try{if(kind==="direct"&&c){direct=[];if(session.activeBranch)await persistDirect();else await enqueuePersist(async()=>{await invoke("clear_conversation",{characterId:c.id});});}else if(kind==="group"&&g){groupHistory=[];if(session.activeBranch)await persistGroup();else await enqueuePersist(async()=>{await invoke("clear_group_conversation",{groupId:g.id});});}renderHistory();}catch(e){toast("清空失败："+String(e),"error");}finally{setBusy(false);}}async function cleanupAttachments(){if(!(await confirmBox("附件垃圾回收","将删除不再被任何会话引用的图片附件，释放磁盘空间。已引用的图片不受影响。确定执行？")))return;try{const r=await invoke<{deleted:number;freed_bytes:number}>("cleanup_attachments");toast(r.deleted?`已回收 ${r.deleted} 个附件，释放 ${(r.freed_bytes/1024/1024).toFixed(1)} MB`:"没有需要回收的附件","ok");}catch(e){toast(String(e),"error");}}
async function exportChat(){try{let p="";if(session.mode==="direct"&&character)p=await invoke<string>("export_conversation",{characterId:character.id,characterName:character.name,history:direct});else if(group)p=await invoke<string>("export_group_conversation",{groupName:group.name,history:groupHistory});else return;toast("已导出到："+p,"ok");try{await revealItemInDir(p);}catch{/* keep path toast */}}catch(e){toast(String(e),"error");}}
async function exportCharacterCard(){if(!editingCharacterId)return;try{const p=await invoke<string>("export_character_card",{characterId:editingCharacterId});toast("角色卡已导出到："+p,"ok");try{await revealItemInDir(p);}catch{/* keep path toast */}}catch(e){toast(String(e),"error");}}
async function importCharacterCard(){charImportInput.value="";charImportInput.click();}
async function onCharImportFile(){const f=charImportInput.files?.[0];if(!f)return;try{const text=await f.text();const list=await invoke<Character[]>("import_character_card",{json:text});characters=list;renderSidebar();toast("角色卡导入成功","ok");}catch(e){toast(String(e),"error");}}
const branchOverlay=$("#branch-overlay"),branchList=$("#branch-list"),branchMainline=$("#branch-mainline"),branchBtn=$("#branch-btn");const relationsOverlay=$("#relations-overlay"),relationsCanvas=$("#relations-canvas"),relationsBtn=$("#relations-btn");
function branchKey(){return convKey();}function branchSessionMatches(key:string,kind:ChatMode,characterId:string,groupId:string){return branchKey()===key&&session.mode===kind&&(session.characterId??"")===characterId&&(session.groupId??"")===groupId;}
async function openBranches(){if(!session.mode)return;const key=branchKey();if(!key)return;const epoch=session.epoch;const kind=session.mode;const characterId=session.characterId??"";const groupId=session.groupId??"";branchMainline.innerHTML=session.activeBranch?`<span>当前在分支「${esc(session.activeBranch.label)}」</span><button type="button" class="btn primary small" data-branch-mainline>返回主线</button>`:"<span>当前在主线</span>";branchOverlay.classList.remove("hidden");await renderBranches();if(epoch!==session.epoch||!branchSessionMatches(key,kind,characterId,groupId))branchOverlay.classList.add("hidden");}
async function renderBranches(){const key=branchKey();if(!key)return;const epoch=session.epoch;const renderSeq=session.nextBranchRender();const kind=session.mode;const characterId=session.characterId??"";const groupId=session.groupId??"";const current=()=>renderSeq===session.branchRenderSeq&&epoch===session.epoch&&branchSessionMatches(key,kind,characterId,groupId);try{const list=await invoke<BranchHead[]>("list_branches",{key});if(!current())return;branchList.innerHTML=list.length?list.map(b=>`<div class="fav-item"><b>${esc(b.label)}</b><p>${b.message_count} 条消息</p>${session.activeBranch?.id===b.id?`<button type="button" class="btn primary small" disabled>当前</button>`:`<button type="button" data-branch-load="${esc(b.id)}">加载</button>`}<button type="button" data-branch-del="${esc(b.id)}" class="danger">删除</button></div>`).join(""):"<p class='muted'>还没有分支。在任意消息的气泡上点「分支」即可从此分出。</p>";}catch(e){if(current())branchList.innerHTML="<p class='muted'>加载分支失败</p>";}}
async function loadBranch(id:string){if(session.busy){toast("正在生成中，先停止再切换分支","error");return;}const key=branchKey();if(!key)return;const epoch=session.epoch;const loadSeq=session.nextBranchLoad();const kind=session.mode;const characterId=session.characterId??"";const groupId=session.groupId??"";const current=()=>loadSeq===session.branchLoadSeq&&epoch===session.epoch&&branchSessionMatches(key,kind,characterId,groupId);try{const history=await invoke<ChatMessage[]|GroupMessage[]>("load_branch",{key,id});if(!current())return;const heads=await invoke<BranchHead[]>("list_branches",{key});if(!current())return;const head=heads.find(b=>b.id===id);if(!head)throw new Error("分支不存在或已删除");if(kind==="direct"){direct=dropGreetingOnly(normalizeTimestamps(history as ChatMessage[]),character?legacyGreetingCandidates(character):[]);}else if(kind==="group"){groupHistory=normalizeTimestamps(history as GroupMessage[]);}else{return;}if(!current())return;session.activeBranch={key,id,label:head.label};branchOverlay.classList.add("hidden");renderHistory();toast(`已加载分支「${session.activeBranch.label}」`,"ok");}catch(e){if(current())toast(String(e),"error");}}

function forkFrom(kind:"direct"|"group",index:number){const key=branchKey();if(!key||session.mode!==kind)return;const epoch=session.epoch;const characterId=session.characterId??"";const groupId=session.groupId??"";const arr=kind==="direct"?direct:groupHistory;if(index<0||index>=arr.length)return;if(index===arr.length-1&&!arr[index].content){toast("不能对空回复建立分支","error");return;}const label=`分支 ${arr.length} 条`;const history=kind==="direct"?cloneHistory(direct.slice(0,index+1)):cloneHistory(groupHistory.slice(0,index+1));const current=()=>epoch===session.epoch&&branchSessionMatches(key,kind,characterId,groupId);void (async()=>{try{await invoke("create_branch",{key,label,history});if(!current())return;toast("已从此处创建分支","ok");await openBranches();}catch(e){if(current())toast(String(e),"error");}})();}
async function deleteBranch(id:string){const key=branchKey();if(!key)return;const epoch=session.epoch;if(!(await confirmBox("删除分支","确定删除该分支？此操作不可撤销。")))return;const kind=session.mode;const characterId=session.characterId??"";const groupId=session.groupId??"";const current=()=>epoch===session.epoch&&branchSessionMatches(key,kind,characterId,groupId);const deletingActive=session.activeBranch?.key===key&&session.activeBranch.id===id;let mainline:ChatMessage[]|GroupMessage[]|null=null;try{if(!current())return;if(deletingActive){if(kind==="direct"&&character){mainline=dropGreetingOnly(normalizeTimestamps(await invoke<ChatMessage[]>("load_conversation",{characterId:character.id})),legacyGreetingCandidates(character));}else if(kind==="group"&&group){mainline=normalizeTimestamps(await invoke<GroupMessage[]>("load_group_conversation",{groupId:group.id}));}else{return;}if(!current()||session.activeBranch?.id!==id)return;}await invoke("delete_branch",{key,id});if(!current())return;if(deletingActive&&session.activeBranch?.id===id&&mainline){session.activeBranch=null;if(kind==="direct")direct=mainline as ChatMessage[];else if(kind==="group")groupHistory=mainline as GroupMessage[];renderHistory();}await renderBranches();}catch(e){if(current())toast(String(e),"error");}}
function backToMainlineAndLoad(){void (async()=>{if(!session.activeBranch)return;if(session.busy){toast("正在生成中，先停止再返回主线","error");return;}const key=session.activeBranch.key;const branchId=session.activeBranch.id;const epoch=session.epoch;const kind=session.mode;const characterId=session.characterId??"";const groupId=session.groupId??"";const current=()=>epoch===session.epoch&&branchSessionMatches(key,kind,characterId,groupId)&&session.activeBranch?.id===branchId;try{let mainline:ChatMessage[]|GroupMessage[];if(kind==="direct"&&character){mainline=dropGreetingOnly(normalizeTimestamps(await invoke<ChatMessage[]>("load_conversation",{characterId:character.id})),legacyGreetingCandidates(character));}else if(kind==="group"&&group){mainline=normalizeTimestamps(await invoke<GroupMessage[]>("load_group_conversation",{groupId:group.id}));}else{return;}if(!current())return;session.activeBranch=null;if(kind==="direct")direct=mainline as ChatMessage[];else groupHistory=mainline as GroupMessage[];renderHistory();branchOverlay.classList.add("hidden");toast("已返回主线","ok");}catch(e){if(current())toast("返回主线失败："+String(e),"error");}})();}
function openRelations(){relationsOverlay.classList.remove("hidden");void renderRelations();}
async function renderRelations(){try{const g=await invoke<RelationGraph>("character_relations");renderRelationGraph(g);}catch(e){relationsCanvas.innerHTML="<p class='muted'>加载关系图失败："+esc(String(e))+"</p>";}}
function renderRelationGraph(g:RelationGraph){const n=g.nodes.length;if(!n){relationsCanvas.innerHTML="<p class='muted'>还没有角色，先新建角色再来看关系图。</p>";return;}const pad=70;const r=Math.max(120,n*30+pad);const size=(r+pad)*2;const cx=size/2,cy=size/2;const pos=new Map<string,{x:number;y:number}>();g.nodes.forEach((node,i)=>{const a=(i/n)*Math.PI*2-Math.PI/2;pos.set(node.id,{x:cx+r*Math.cos(a),y:cy+r*Math.sin(a)});});const edgesSvg=g.edges.map(e=>{const p1=pos.get(e.a),p2=pos.get(e.b);if(!p1||!p2)return"";const mx=(p1.x+p2.x)/2,my=(p1.y+p2.y)/2;const cls=e.kind==="memory"?" rel-edge memory":" rel-edge";const lbl=e.kind==="memory"&&e.label?`<text class="rel-edge-label" x="${mx.toFixed(1)}" y="${my.toFixed(1)}" text-anchor="middle">${esc(e.label)}</text>`:"";return `<line class="${cls}" x1="${p1.x.toFixed(1)}" y1="${p1.y.toFixed(1)}" x2="${p2.x.toFixed(1)}" y2="${p2.y.toFixed(1)}"/>`+lbl;}).join("");const nodesSvg=g.nodes.map(node=>{const p=pos.get(node.id);if(!p)return"";return `<g class="rel-node" data-rel-id="${esc(node.id)}" role="button" tabindex="0" aria-label="${esc(node.name)}"><circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="26"/><text class="avatar" x="${p.x.toFixed(1)}" y="${(p.y+7).toFixed(1)}" text-anchor="middle">${esc(avatarLabel(node.name,node.avatar))}</text><text class="name" x="${p.x.toFixed(1)}" y="${(p.y+48).toFixed(1)}" text-anchor="middle">${esc(node.name)}</text></g>`;}).join("");relationsCanvas.innerHTML=`<svg viewBox="0 0 ${size} ${size}">${edgesSvg}${nodesSvg}</svg>`;}


// --- providers / character / group editors ---
const settings=$("#settings-overlay"),providerList=$("#provider-list"),providerError=$("#key-error"),settingsScroll=$<HTMLElement>(".settings-scroll"),settingsProviderTab=$<HTMLButtonElement>("#settings-provider-tab"),settingsGeneralTab=$<HTMLButtonElement>("#settings-general-tab"),settingsProviderPanel=$<HTMLElement>("#settings-provider-panel"),settingsGeneralPanel=$<HTMLElement>("#settings-general-panel"),providerSaveBtn=$<HTMLButtonElement>("#key-save");
let providerSettingsDirty=false,providerSaveInFlight=false,providerSettingsSnapshot:AiProvider[]=[];
const cloneProviders=(list:AiProvider[])=>list.map(p=>({...p}));
function setSettingsTab(tab:"provider"|"general"){const provider=tab==="provider";settingsProviderTab.classList.toggle("active",provider);settingsGeneralTab.classList.toggle("active",!provider);settingsProviderTab.setAttribute("aria-selected",String(provider));settingsGeneralTab.setAttribute("aria-selected",String(!provider));settingsProviderPanel.classList.toggle("hidden",!provider);settingsGeneralPanel.classList.toggle("hidden",provider);settingsScroll.scrollTop=0;}
function providerPayload(card:Element,p:AiProvider){return{id:p.id,name:(card.querySelector("[data-p-name]")as HTMLInputElement).value,api_url:(card.querySelector("[data-p-url]")as HTMLInputElement).value,default_model:(card.querySelector("[data-p-model]")as HTMLInputElement).value,api_key:(card.querySelector("[data-p-key]")as HTMLInputElement).value,clear_api_key:(card.querySelector("[data-p-clear]")as HTMLInputElement).checked,enabled:(card.querySelector("[data-p-enabled]")as HTMLInputElement).checked}}
function renderProviders(openIndex?:number){let expanded=openIndex??providers.findIndex(p=>p.enabled&&p.has_api_key);if(expanded<0)expanded=providers.findIndex(p=>p.enabled);if(expanded<0)expanded=0;providerList.innerHTML=providers.map((p,i)=>`<details class="provider-card" data-provider-index="${i}" ${i===expanded?"open":""}><summary class="provider-summary"><span class="provider-summary-copy"><strong data-provider-title>${esc(p.name||"未命名接口")}</strong><span data-provider-model>${esc(p.default_model||"未设置模型")}</span></span><span class="provider-badges"><span class="provider-enabled-state ${p.enabled?"enabled":"disabled"}" data-enabled-state>${p.enabled?"已启用":"已停用"}</span><span class="provider-state ${p.has_api_key?"saved":"missing"}" data-key-state>${p.has_api_key?"Key 已保存":"尚未设置 Key"}</span></span></summary><div class="provider-card-body"><div class="provider-card-head"><label>接口名称<input data-p-name value="${esc(p.name)}" autocomplete="off" spellcheck="false"></label><label class="switch" title="启用此接口"><input data-p-enabled type="checkbox" ${p.enabled?"checked":""}><span class="track"></span><span>启用</span></label></div><label>接口地址（base_url 或完整地址）<input data-p-url value="${esc(p.api_url)}" autocomplete="url" spellcheck="false"></label><div class="provider-row"><label>默认模型<input data-p-model value="${esc(p.default_model)}" autocomplete="off" spellcheck="false"></label><label>API Key<input data-p-key type="password" autocomplete="new-password" placeholder="${p.has_api_key?"已保存；留空表示不修改":"输入 API Key"}"></label></div><div class="provider-card-foot"><label class="switch" title="下次保存时清除凭据管理器中的 Key"><input data-p-clear type="checkbox" ${p.has_api_key?"":"disabled"}><span class="track"></span><span>清除已保存 Key</span></label><button class="btn ghost small" type="button" data-test-provider="${i}">测试连接</button><span class="provider-test" data-test-result aria-live="polite"></span></div></div></details>`).join("")}
function syncProviderCardState(card:HTMLElement){const i=Number(card.dataset.providerIndex);const p=providers[i];if(!p)return;const name=(card.querySelector("[data-p-name]")as HTMLInputElement).value.trim()||"未命名接口";const model=(card.querySelector("[data-p-model]")as HTMLInputElement).value.trim()||"未设置模型";const enabled=(card.querySelector("[data-p-enabled]")as HTMLInputElement).checked;const key=(card.querySelector("[data-p-key]")as HTMLInputElement).value.trim();const clear=(card.querySelector("[data-p-clear]")as HTMLInputElement).checked;(card.querySelector("[data-provider-title]")as HTMLElement).textContent=name;(card.querySelector("[data-provider-model]")as HTMLElement).textContent=model;const enabledState=card.querySelector("[data-enabled-state]") as HTMLElement;enabledState.textContent=enabled?"已启用":"已停用";enabledState.className=`provider-enabled-state ${enabled?"enabled":"disabled"}`;const keyState=card.querySelector("[data-key-state]") as HTMLElement;if(clear){keyState.textContent="保存后清除 Key";keyState.className="provider-state pending";}else if(key){keyState.textContent="有新 Key，尚未保存";keyState.className="provider-state pending";}else if(p.has_api_key){keyState.textContent="Key 已保存";keyState.className="provider-state saved";}else{keyState.textContent="尚未设置 Key";keyState.className="provider-state missing";}}
function markProviderDirty(target:HTMLElement){const card=target.closest<HTMLElement>(".provider-card");if(!card)return;const drafts=[...providerList.querySelectorAll<HTMLElement>(".provider-card")].map((item,i)=>providerPayload(item,providers[i]));providerSettingsDirty=providerSettingsChanged(providerSettingsSnapshot,drafts);const result=card.querySelector("[data-test-result]") as HTMLElement;result.textContent="";result.className="provider-test";syncProviderCardState(card);}
async function requestCloseSettings(){if(providerSettingsDirty&&!(await confirmBox("放弃接口修改？","尚未保存的接口修改将丢失。确定关闭设置？")))return;if(providerSettingsDirty){providers=cloneProviders(providerSettingsSnapshot);providerSettingsDirty=false;}providerError.textContent="";settings.classList.add("hidden");}
async function saveProviders(){if(providerSaveInFlight)return;providerError.textContent="";const updates=[...providerList.querySelectorAll(".provider-card")].map((card,i)=>providerPayload(card,providers[i]));providerSaveInFlight=true;providerSaveBtn.disabled=true;providerSaveBtn.textContent="保存中…";try{providers=await invoke("save_providers",{providers:updates});providerSettingsSnapshot=cloneProviders(providers);providerSettingsDirty=false;settings.classList.add("hidden");renderSidebar();await refreshProviderReady();toast(providerReady?"接口已保存":"接口设置已保存","ok");}catch(e){providerError.textContent=String(e)}finally{providerSaveInFlight=false;providerSaveBtn.disabled=false;providerSaveBtn.textContent="保存并关闭";}}
async function showDataLocation(){const el=document.querySelector("#data-location");if(!el)return;try{const loc=await invoke<DataLocation>("data_location");el.textContent=`数据目录：${loc.dir}（${loc.portable?"便携模式":"已安装模式"}）`}catch{el.textContent=""}}
async function refreshBackups(){try{const list=await invoke<[string,number][]>("list_backups");backupList.innerHTML=list.length?list.map(([n])=>`<option value="${esc(n)}">${esc(n)}</option>`).join(""):'<option value="">暂无备份</option>';backupRestoreBtn.disabled=!list.length;}catch{backupList.innerHTML='<option value="">暂无备份</option>';backupRestoreBtn.disabled=true;}}
async function runBackup(){if(session.busy)return;backupAllBtn.disabled=true;try{const p=await invoke<string>("backup_all");toast("备份完成：已保存到数据目录 backups/","ok");await refreshBackups();void revealItemInDir(p);}catch(e){toast(String(e),"error");}finally{backupAllBtn.disabled=false;}}
async function runRestore(){const name=backupList.value;if(!name)return;if(!(await confirmBox("恢复备份","将用所选备份覆盖当前全部数据，且会先存档当前数据。确定恢复？")))return;backupRestoreBtn.disabled=true;try{await invoke("restore_backup",{backupName:name});toast("恢复完成，请重启应用以加载新数据","ok");}catch(e){toast(String(e),"error");}finally{backupRestoreBtn.disabled=false;}}
async function testProvider(i:number){const card=providerList.querySelectorAll<HTMLElement>(".provider-card")[i];if(!card)return;const result=card.querySelector("[data-test-result]") as HTMLElement;const button=card.querySelector("[data-test-provider]") as HTMLButtonElement;button.disabled=true;result.className="provider-test testing";result.textContent="正在测试当前输入…";try{const r=await invoke<ProviderTestResult>("test_provider",{provider:providerPayload(card,providers[i])});result.className="provider-test ok";result.textContent=providerSettingsDirty?`测试通过（仍需保存） · ${r.latency_ms}ms`:`测试通过（已保存配置） · ${r.latency_ms}ms`;}catch(e){result.className="provider-test error";result.textContent=`连接失败：${String(e)}`;}finally{button.disabled=false;}}

const charOverlay=$("#char-overlay"),cfName=$<HTMLInputElement>("#cf-name"),cfGreeting=$<HTMLTextAreaElement>("#cf-greeting"),cfSystem=$<HTMLTextAreaElement>("#cf-system"),cfProvider=$<HTMLSelectElement>("#cf-provider"),cfModel=$<HTMLInputElement>("#cf-model"),cfTemp=$<HTMLInputElement>("#cf-temp"),cfPersona=$<HTMLInputElement>("#cf-persona-weight"),cfKnowledge=$<HTMLInputElement>("#cf-knowledge-weight"),cfMemoryEnabled=$<HTMLInputElement>("#cf-memory-enabled"),cfMemoryStrength=$<HTMLInputElement>("#cf-memory-strength"),cfContext=$<HTMLInputElement>("#cf-context-budget"),charError=$("#char-error"),charTemplate=$<HTMLSelectElement>("#char-template"),charTemplateRow=$("#char-template-row");
function fillProviderSelect(selected?:string){const visible=providers.filter(p=>p.enabled||p.id===selected);cfProvider.innerHTML=visible.map(p=>`<option value="${esc(p.id)}" ${p.id===selected?"selected":""}>${esc(p.name)}${p.enabled?"":"（已停用）"}</option>`).join("");if(!cfProvider.value&&visible.length)cfProvider.value=visible[0].id;}
function renderModelChips(){const chips=commonModelsFor(cfProvider.value,providerById(cfProvider.value)?.default_model);const cur=cfModel.value.trim();$("#cf-model-chips").innerHTML=chips.map(m=>`<button type="button" class="model-chip${m===cur?" active":""}" data-model-chip="${esc(m)}">${esc(m)}</button>`).join("");}
function renderCharTemplates(){charTemplate.innerHTML='<option value="">不使用模板</option>'+CHARACTER_TEMPLATES.map(t=>`<option value="${esc(t.id)}">${esc(t.name)}</option>`).join("");}function applyCharacterTemplate(id:string){const t=templateById(id);if(!t)return;cfName.value=t.name;cfGreeting.value=t.greeting;cfSystem.value=t.system_prompt;cfPersona.value=String(t.persona);$("#cf-persona-val").textContent=Number(t.persona).toFixed(1);cfKnowledge.value=String(t.knowledge);$("#cf-knowledge-val").textContent=Number(t.knowledge).toFixed(1);cfMemoryStrength.value=String(t.memory_strength);$("#cf-memory-val").textContent=Number(t.memory_strength).toFixed(1);cfContext.value=String(t.context_budget);}function openCharacterEditor(cid:string|null){editingCharacterId=cid;const c=characters.find(x=>x.id===cid);renderCharTemplates();charTemplate.value="";charTemplateRow.classList.toggle("hidden",!!c);$("#char-modal-title").textContent=c?"编辑角色":"新建角色";cfName.value=c?.name??"";cfGreeting.value=c?.greeting??"";cfSystem.value=c?.system_prompt??"";fillProviderSelect(c?.provider_id);cfModel.value=c?.model??providerById(cfProvider.value)?.default_model??"";cfTemp.value=String(c?.temperature??1);$("#cf-temp-val").textContent=Number(cfTemp.value).toFixed(1);const w=c?.weights??{};cfPersona.value=String(typeof w.persona==="number"?w.persona:.6);$("#cf-persona-val").textContent=Number(cfPersona.value).toFixed(1);cfKnowledge.value=String(typeof w.knowledge==="number"?w.knowledge:.6);$("#cf-knowledge-val").textContent=Number(cfKnowledge.value).toFixed(1);cfMemoryEnabled.checked=c?.memory_enabled??true;cfMemoryStrength.value=String(c?.memory_strength??.7);$("#cf-memory-val").textContent=Number(cfMemoryStrength.value).toFixed(1);cfContext.value=String(c?.context_budget??6000);$("#char-delete").classList.toggle("hidden",!c);charExportBtn.classList.toggle("hidden",!c);renderModelChips();charError.textContent="";charOverlay.classList.remove("hidden")}
async function saveCharacter(){if(!cfName.value.trim()){charError.textContent="角色名不能为空";return}const name=cfName.value.trim();const previous=characters.find(c=>c.id===editingCharacterId);const payload:Character={id:editingCharacterId??id("char"),name,avatar:avatarLabel(name,previous?.avatar),greeting:cfGreeting.value.trim(),provider_id:cfProvider.value,model:cfModel.value.trim(),temperature:Number(cfTemp.value),system_prompt:cfSystem.value.trim(),weights:{persona:Number(cfPersona.value),knowledge:Number(cfKnowledge.value)},memory_enabled:cfMemoryEnabled.checked,memory_strength:Number(cfMemoryStrength.value),context_budget:Number(cfContext.value)};try{characters=await invoke("save_character",{character:payload});charOverlay.classList.add("hidden");renderSidebar();await selectCharacter(payload.id)}catch(e){charError.textContent=String(e)}}
async function deleteCharacter(){if(!editingCharacterId||!(await confirmBox("删除角色","角色及其单聊记录会被删除；若有群聊因此不足两名成员，相关群聊也会一并清理。")))return;const deleted=editingCharacterId;characters=await invoke("delete_character",{id:deleted});groups=await invoke<GroupChat[]>("list_groups");charOverlay.classList.add("hidden");if(character?.id===deleted){character=null;session.clearSession();direct=[];}else if(group&&!groups.some(g=>g.id===group?.id)){group=null;session.clearSession();groupHistory=[];}renderSessionChrome();renderSidebar();renderHistory()}

const groupOverlay=$("#group-overlay"),gfName=$<HTMLInputElement>("#gf-name"),gfRounds=$<HTMLInputElement>("#gf-rounds"),gfMode=$<HTMLSelectElement>("#gf-mode"),gfNext=$<HTMLSelectElement>("#gf-next-speaker"),gfShared=$<HTMLInputElement>("#gf-shared-memory"),gfQuieter=$<HTMLInputElement>("#gf-quieter"),gfNatural=$<HTMLInputElement>("#gf-natural"),memberPicker=$("#group-members"),groupError=$("#group-error");
function renderMembers(selected:string[]){const previous=gfNext.value;editingMemberOrder=normalizeMemberOrder(editingMemberOrder,selected);const ordered=[...editingMemberOrder.map(x=>charById(x)).filter((x):x is Character=>Boolean(x)),...characters.filter(c=>!selected.includes(c.id))];memberPicker.innerHTML=ordered.map((c,i)=>`<div class="member-row"><label><input type="checkbox" value="${esc(c.id)}" ${selected.includes(c.id)?"checked":""}><span class="avatar member-avatar">${esc(avatarLabel(c.name,c.avatar))}</span><span>${esc(c.name)}</span></label>${selected.includes(c.id)?`<span class="member-order"><button type="button" data-member-up="${esc(c.id)}" title="上移" aria-label="上移" ${i===0?"disabled":""}>${icon("arrowUp")}</button><button type="button" data-member-down="${esc(c.id)}" title="下移" aria-label="下移" ${i===editingMemberOrder.length-1?"disabled":""}>${icon("arrowDown")}</button></span>`:""}</div>`).join("");gfNext.innerHTML='<option value="">自动</option>'+editingMemberOrder.map(x=>charById(x)).filter((x):x is Character=>Boolean(x)).map(c=>`<option value="${esc(c.id)}">${esc(c.name)}</option>`).join("");gfNext.value=editingMemberOrder.includes(previous)?previous:""}
function openGroupEditor(gid:string|null){editingGroupId=gid;const g=groups.find(x=>x.id===gid);$("#group-modal-title").textContent=g?"编辑群聊":"新建群聊";gfName.value=g?.name??"";gfRounds.value=String(g?.auto_rounds??1);gfMode.value=g?.speaking_mode??"sequential";gfShared.checked=g?.shared_memory_enabled??true;gfQuieter.checked=g?.quieter??false;gfNatural.checked=g?.natural_flow??false;editingMemberOrder=[...(g?.member_ids??[])];renderMembers(editingMemberOrder);gfNext.value=g?.next_speaker_id??"";$("#group-delete").classList.toggle("hidden",!g);groupError.textContent="";groupOverlay.classList.remove("hidden")}
async function saveGroup(){const members=[...memberPicker.querySelectorAll<HTMLInputElement>('input:checked')].map(x=>x.value);if(!gfName.value.trim()||members.length<2){groupError.textContent="请输入群名并选择至少两个角色";return}const name=gfName.value.trim();const previous=groups.find(g=>g.id===editingGroupId);const payload:GroupChat={id:editingGroupId??id("group"),name,avatar:avatarLabel(name,previous?.avatar),member_ids:members,auto_rounds:Number(gfRounds.value),speaking_mode:gfMode.value as GroupChat["speaking_mode"],next_speaker_id:gfNext.value||null,shared_memory_enabled:gfShared.checked,quieter:gfQuieter.checked,natural_flow:gfNatural.checked};try{groups=await invoke("save_group",{group:payload});groupOverlay.classList.add("hidden");renderSidebar();await selectGroup(payload.id)}catch(e){groupError.textContent=String(e)}}
async function deleteGroup(){if(!editingGroupId||!(await confirmBox("删除群聊","群聊及历史记录会被删除。")))return;groups=await invoke("delete_group",{id:editingGroupId});groupOverlay.classList.add("hidden");if(group?.id===editingGroupId){group=null;session.clearSession();groupHistory=[];}renderSessionChrome();renderSidebar();renderHistory()}


// --- memory / knowledge ---
const memoryOverlay=$("#memory-overlay"),memoryList=$("#memory-list"),memoryError=$("#memory-error");
async function openMemories(){if(!session.mode)return;memoryOverlay.classList.remove("hidden");await renderMemories()}
async function currentMemories(){return session.mode==="direct"&&character?invoke<Memory[]>("list_memories",{characterId:character.id,groupId:null}):group?invoke<Memory[]>("list_memories",{characterId:null,groupId:group.id}):[]}
async function renderMemories(){const list=await currentMemories();memoryList.innerHTML=list.length?list.map(m=>m.archived?`<div class="manager-item archived" data-memory="${esc(m.id)}"><div class="field-grow"><b>已归档</b><small>${esc(m.content)}</small></div><button class="btn ghost small" data-restore-memory>恢复</button><button class="btn danger small" data-delete-memory>删除</button></div>`:`<div class="manager-item" data-memory="${esc(m.id)}"><select data-m-kind aria-label="记忆类型"><option value="user_fact" ${m.kind==="user_fact"?"selected":""}>用户事实</option><option value="preference" ${m.kind==="preference"?"selected":""}>偏好</option><option value="relationship" ${m.kind==="relationship"?"selected":""}>关系</option><option value="event" ${m.kind==="event"?"selected":""}>事件</option><option value="running_joke" ${m.kind==="running_joke"?"selected":""}>持续笑点</option></select><textarea data-m-content aria-label="记忆内容">${esc(m.content)}</textarea>${m.source==="llm"?'<span class="mem-src" title="由模型从对话中自动提取">智能提取</span>':""}<label>重要度 <input data-m-importance type="range" min="0" max="1" step="0.1" value="${m.importance}"></label><button class="btn ghost small" data-save-memory>保存</button><button class="btn danger small" data-delete-memory>删除</button></div>`).join(""):"<p class='muted'>暂无长期记忆。聊天中出现“我喜欢…”“请记住…”等内容时会自动提取，也可手动添加。</p>"}
async function addMemory(){const content=$<HTMLInputElement>("#memory-content").value.trim();if(!content)return;const m:Memory={id:id("mem"),scope:session.mode==="group"?"group_shared":"character_private",character_id:session.mode==="direct"?character?.id:null,group_id:session.mode==="group"?group?.id:null,kind:$<HTMLSelectElement>("#memory-kind").value,content,confidence:.9,importance:.7,created_at:now(),updated_at:now(),source:"manual"};try{await invoke("save_memory",{memory:m});$<HTMLInputElement>("#memory-content").value="";await renderMemories()}catch(e){memoryError.textContent=String(e)}}
async function updateMemory(row:Element){const list=await currentMemories();const m=list.find(x=>x.id===row.getAttribute("data-memory"));if(!m)return;m.kind=(row.querySelector("[data-m-kind]")as HTMLSelectElement).value;m.content=(row.querySelector("[data-m-content]")as HTMLTextAreaElement).value;m.importance=Number((row.querySelector("[data-m-importance]")as HTMLInputElement).value);await invoke("save_memory",{memory:m});await renderMemories()}
async function restoreMemory(row:Element){const list=await currentMemories();const m=list.find(x=>x.id===row.getAttribute("data-memory"));if(!m)return;m.archived=false;await invoke("save_memory",{memory:m});toast("已恢复该记忆","ok");await renderMemories()}
async function consolidateMemories(){const btn=$<HTMLButtonElement>("#memory-consolidate");btn.disabled=true;btn.textContent="正在整理…";memoryError.textContent="";try{const r=await invoke<ConsolidationReport>("consolidate_memories",{characterId:session.mode==="direct"?character?.id:null,groupId:session.mode==="group"?group?.id:null});
  // judged=false 表示这次没能问到模型（没配可用接口/请求失败），只做了逐字重复的合并。
  // 不说清楚的话，「合并 0 条」会被读成「没有重复」——而换句话说的重复本来就要模型才判得出。
  toast(`整理完成：合并 ${r.merged} 条，归档 ${r.archived} 条，保留 ${r.kept} 条${r.judged?"":"（本次只合并了逐字重复：没能调用模型判定同义记忆）"}`,r.judged?"ok":"info");await renderMemories()}catch(e){memoryError.textContent=String(e)}finally{btn.disabled=false;btn.textContent="整理"}}
async function extractMemoriesSmart(){if(!session.mode)return;const src:(ChatMessage|GroupMessage)[]=session.mode==="direct"?direct:groupHistory;if(!src.length){memoryError.textContent="当前会话还没有内容";return}const transcript=src.slice(-20).map(m=>{const who=session.mode==="direct"?(((m as ChatMessage).role==="user")?me.name:character?.name??"角色"):(((m as GroupMessage).sender_type==="user")?me.name:(m as GroupMessage).sender_name);return `${who}：${(m.content||"").slice(0,400)}`}).join("\n").slice(0,4000);const btn=$<HTMLButtonElement>("#memory-extract");btn.disabled=true;btn.textContent="正在提取…";memoryError.textContent="";try{const n=await invoke<number>("extract_memories_llm",{characterId:session.mode==="direct"?character?.id:null,groupId:session.mode==="group"?group?.id:null,transcript});toast(n>0?`已提取 ${n} 条新记忆`:"没有发现值得记住的新信息","ok");await renderMemories()}catch(e){memoryError.textContent=String(e)}finally{btn.disabled=false;btn.textContent="智能提取"}}

const knowledgeOverlay=$("#knowledge-overlay"),knowledgeDocs=$("#knowledge-docs"),knowledgeError=$("#knowledge-error");
async function openKnowledge(){if(!character)return;knowledgeOverlay.classList.remove("hidden");await renderKnowledge()}
async function renderKnowledge(){if(!character)return;const docs=await invoke<KnowledgeDocument[]>("list_knowledge_documents",{characterId:character.id});knowledgeDocs.innerHTML=docs.length?docs.map(d=>`<div class="manager-item doc"><div><b>${esc(d.name)}</b><small>${esc(d.source_type.toUpperCase())} · ${d.chunk_count} 个资料块</small></div><button class="btn danger small" data-delete-doc="${esc(d.id)}">删除</button></div>`).join(""):"<p class='muted'>这个角色还没有资料。</p>"}
async function importKnowledge(){if(!character)return;const file=$<HTMLInputElement>("#knowledge-file").files?.[0];if(!file){knowledgeError.textContent="请选择 TXT、Markdown、JSON 或 PDF 文件";return}knowledgeError.textContent="正在建立索引…";try{if(/\.pdf$/i.test(file.name)){const buf=new Uint8Array(await file.arrayBuffer());let bin="";const step=0x8000;for(let i=0;i<buf.length;i+=step){bin+=String.fromCharCode(...buf.subarray(i,i+step));}await invoke("import_knowledge_pdf",{characterId:character.id,name:file.name,dataBase64:btoa(bin)});}else{await invoke("import_knowledge_document",{characterId:character.id,name:file.name,sourceType:sourceType(file.name),content:await file.text()});}knowledgeError.textContent="导入成功";await renderKnowledge()}catch(e){knowledgeError.textContent=String(e)}}
async function loadRagConfig(){try{const cfg=await invoke<RagConfig>("get_rag_config");const sel=$<HTMLSelectElement>("#rag-provider");sel.innerHTML=`<option value="">内置本地（默认）</option>`+providers.map(p=>`<option value="${esc(p.id)}" ${p.id===cfg.embedding_provider_id?"selected":""}>${esc(p.name)}</option>`).join("");$<HTMLInputElement>("#rag-model").value=cfg.embedding_model||""}catch{/* ignore */}}
async function applyRagConfig(){const providerId=$<HTMLSelectElement>("#rag-provider").value;const model=$<HTMLInputElement>("#rag-model").value.trim();const btn=$<HTMLButtonElement>("#rag-apply");btn.disabled=true;btn.textContent="正在重建索引…";try{await invoke("set_rag_config",{config:{embedding_provider_id:providerId,embedding_model:model}});const n=await invoke<number>("reindex_knowledge");toast(providerId?`已启用外部 embedding，重建 ${n} 个资料块的索引`:`已切回本地向量（${n} 个资料块）`,"ok")}catch(e){toast(String(e),"error")}finally{btn.disabled=false;btn.textContent="应用并重建索引"}}
async function debugRetrieval(){if(!character)return;const q=$<HTMLInputElement>("#retrieval-query").value.trim();const hits=await invoke<RetrievalHit[]>("debug_retrieval",{characterId:character.id,query:q,limit:5});$("#retrieval-results").innerHTML=hits.length?hits.map(h=>`<div class="retrieval-hit"><b>${esc(h.document_name)} · ${(h.score*100).toFixed(1)}%</b><p>${esc(h.text)}</p></div>`).join(""):"<p class='muted'>没有命中。</p>"}

function confirmBox(title:string,desc:string){$("#confirm-title").textContent=title;$("#confirm-desc").textContent=desc;$("#confirm-overlay").classList.remove("hidden");return new Promise<boolean>(r=>{confirmResolve=r})}function settle(v:boolean){$("#confirm-overlay").classList.add("hidden");confirmResolve?.(v);confirmResolve=null}


// --- event wiring ---
document.addEventListener("click",e=>{const raw=e.target as HTMLElement;
 // 委托点击必须先归位到最近的 button：图标是 <svg>，直接拿 e.target 会让下面所有
 // t.matches("[data-…]") 判定失效，按钮只剩图标外的一圈可点（置顶/编辑曾因此几乎点不动）。
 const t=raw.closest<HTMLElement>("button")??raw;const c=t.closest<HTMLElement>("[data-char]");const g=t.closest<HTMLElement>("[data-group]");if(t.matches("[data-edit-char]")){e.stopPropagation();openCharacterEditor(t.getAttribute("data-edit-char"));return}if(t.matches("[data-edit-group]")){e.stopPropagation();openGroupEditor(t.getAttribute("data-edit-group"));return}if(t.matches("[data-pin-char]")){e.stopPropagation();togglePin("d:"+t.getAttribute("data-pin-char")||"");return}if(t.matches("[data-pin-group]")){e.stopPropagation();togglePin("g:"+t.getAttribute("data-pin-group")||"");return}if(session.multiSelect){const row=t.closest<HTMLElement>(".message-row");if(row&&!t.closest("button,label,input,textarea")){e.stopPropagation();toggleSelect(Number(row.getAttribute("data-index")));return}}if(t.matches("[data-select]")){e.stopPropagation();toggleSelect(Number(t.getAttribute("data-select")));return}if(t.matches("[data-reply]")){const p=((t.getAttribute("data-reply")||"")+"").split(":");setReply(p[0] as "direct"|"group",Number(p[1]));return}if(t.matches("[data-edit-msg]")){const p=((t.getAttribute("data-edit-msg")||"")+"").split(":");startEdit(p[0] as "direct"|"group",Number(p[1]));return}if(t.matches("[data-star]")){const p=((t.getAttribute("data-star")||"")+"").split(":");toggleStar(p[0] as "direct"|"group",Number(p[1]));return}if(t.matches("[data-branch]")){const p=((t.getAttribute("data-branch")||"")+"").split(":");forkFrom(p[0] as "direct"|"group",Number(p[1]));return}if(t.matches("[data-save-edit]")){void saveEdit();return}if(t.matches("[data-cancel-edit]")){cancelEdit();return}if(t.matches("[data-fav-jump]")){jumpToMessage(Number(t.getAttribute("data-fav-jump")));return}if(c)void selectCharacter(c.dataset.char!);if(g)void selectGroup(g.dataset.group!);if(t.matches("[data-test-provider]"))void testProvider(Number(t.getAttribute("data-test-provider")));if(t.matches("[data-regen]"))void regenerate(Number(t.getAttribute("data-regen")));if(t.matches("[data-retry]"))void regenerate(Number(t.getAttribute("data-retry")));if(t.matches("[data-del-direct]")){if(session.busy)return;direct.splice(Number(t.getAttribute("data-del-direct")),1);void persistDirect();renderHistory()}if(t.matches("[data-del-group]")){if(session.busy)return;groupHistory.splice(Number(t.getAttribute("data-del-group")),1);void persistGroup();renderHistory()}if(t.matches("[data-save-memory]"))void updateMemory(t.closest("[data-memory]")!);if(t.matches("[data-restore-memory]"))void restoreMemory(t.closest("[data-memory]")!);if(t.matches("[data-delete-memory]")){void invoke("delete_memory",{id:t.closest("[data-memory]")!.getAttribute("data-memory")}).then(renderMemories)}if(t.matches("[data-delete-doc]")){void invoke("delete_knowledge_document",{id:t.getAttribute("data-delete-doc")}).then(renderKnowledge)}if(t.matches("[data-member-up],[data-member-down]")){const mid=t.getAttribute("data-member-up")??t.getAttribute("data-member-down")!;const i=editingMemberOrder.indexOf(mid);const j=t.hasAttribute("data-member-up")?i-1:i+1;if(i>=0&&j>=0&&j<editingMemberOrder.length){[editingMemberOrder[i],editingMemberOrder[j]]=[editingMemberOrder[j],editingMemberOrder[i]];renderMembers(editingMemberOrder)}}});
$("#font-size-picker").addEventListener("click",e=>{const b=(e.target as HTMLElement).closest<HTMLElement>("[data-font]");if(!b)return;applyFontScale(clampFontScale(b.getAttribute("data-font")));});$("#lang-picker").addEventListener("click",e=>{const b=(e.target as HTMLElement).closest<HTMLElement>("[data-lang]");if(!b)return;const v=clampLanguage(b.getAttribute("data-lang"));if(v!==chatLanguage)applyChatLanguage(v);});$("#theme-picker").addEventListener("click",e=>{const b=(e.target as HTMLElement).closest<HTMLElement>("[data-theme]");if(!b)return;applyTheme(clampTheme(b.getAttribute("data-theme")));localStorage.setItem(THEME_KEY,uiTheme);});window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change",()=>{if(uiTheme==="system")applyTheme();});function applyMe(){localStorage.setItem(ME_KEY,JSON.stringify(me));renderSidebar();if(session.mode)renderHistory();}$("#me-name").addEventListener("change",e=>{me.name=((e.target as HTMLInputElement).value.trim()||"我");applyMe();});$("#me-avatar").addEventListener("change",e=>{me.avatar=((e.target as HTMLInputElement).value.trim()||"我");applyMe();});$("#new-char").addEventListener("click",()=>openCharacterEditor(null));$("#new-group").addEventListener("click",()=>openGroupEditor(null));$("#open-settings").addEventListener("click",()=>openSettings());setupBannerBtn.addEventListener("click",()=>openSettings());$("#modal-close").addEventListener("click",()=>void requestCloseSettings());settingsProviderTab.addEventListener("click",()=>setSettingsTab("provider"));settingsGeneralTab.addEventListener("click",()=>setSettingsTab("general"));providerList.addEventListener("input",e=>markProviderDirty(e.target as HTMLElement));providerList.addEventListener("change",e=>{const target=e.target as HTMLInputElement;if(target.matches("[data-p-clear]")){const card=target.closest<HTMLElement>(".provider-card");const key=card?.querySelector("[data-p-key]") as HTMLInputElement|undefined;if(key){if(target.checked)key.value="";key.disabled=target.checked;}}markProviderDirty(target);});charExportBtn.addEventListener("click",()=>void exportCharacterCard());charImportBtn.addEventListener("click",()=>void importCharacterCard());charImportInput.addEventListener("change",()=>void onCharImportFile());charTemplate.addEventListener("change",()=>applyCharacterTemplate(charTemplate.value));backupAllBtn.addEventListener("click",()=>void runBackup());backupRestoreBtn.addEventListener("click",()=>void runRestore());$("#key-cancel").addEventListener("click",()=>void requestCloseSettings());providerSaveBtn.addEventListener("click",()=>void saveProviders());$("#add-provider").addEventListener("click",()=>{providers.push({id:id("custom"),name:"自定义接口",api_url:"",default_model:"",enabled:true,has_api_key:false});providerSettingsDirty=true;renderProviders(providers.length-1);queueMicrotask(()=>providerList.querySelector(".provider-card:last-child")?.scrollIntoView({block:"nearest"}));});
$("#char-close").addEventListener("click",()=>charOverlay.classList.add("hidden"));$("#char-cancel").addEventListener("click",()=>charOverlay.classList.add("hidden"));$("#char-save").addEventListener("click",()=>void saveCharacter());$("#char-delete").addEventListener("click",()=>void deleteCharacter());cfTemp.addEventListener("input",()=>$("#cf-temp-val").textContent=Number(cfTemp.value).toFixed(1));cfMemoryStrength.addEventListener("input",()=>$("#cf-memory-val").textContent=Number(cfMemoryStrength.value).toFixed(1));cfPersona.addEventListener("input",()=>$("#cf-persona-val").textContent=Number(cfPersona.value).toFixed(1));cfKnowledge.addEventListener("input",()=>$("#cf-knowledge-val").textContent=Number(cfKnowledge.value).toFixed(1));cfProvider.addEventListener("change",()=>{cfModel.value=providerById(cfProvider.value)?.default_model??cfModel.value;renderModelChips()});cfModel.addEventListener("input",renderModelChips);$("#cf-model-chips").addEventListener("click",e=>{const b=(e.target as HTMLElement).closest<HTMLElement>("[data-model-chip]");if(!b)return;cfModel.value=b.getAttribute("data-model-chip")!;renderModelChips()});
$("#group-close").addEventListener("click",()=>groupOverlay.classList.add("hidden"));$("#group-cancel").addEventListener("click",()=>groupOverlay.classList.add("hidden"));$("#group-save").addEventListener("click",()=>void saveGroup());$("#group-delete").addEventListener("click",()=>void deleteGroup());memberPicker.addEventListener("change",()=>{const checked=[...memberPicker.querySelectorAll<HTMLInputElement>('input:checked')].map(x=>x.value);editingMemberOrder=normalizeMemberOrder(editingMemberOrder,checked);renderMembers(editingMemberOrder)});
$("#memory-btn").addEventListener("click",()=>void openMemories());$("#memory-close").addEventListener("click",()=>memoryOverlay.classList.add("hidden"));$("#memory-add").addEventListener("click",()=>void addMemory());$("#memory-consolidate").addEventListener("click",()=>void consolidateMemories());$("#memory-extract").addEventListener("click",()=>void extractMemoriesSmart());knowledgeBtn.addEventListener("click",()=>void openKnowledge());$("#knowledge-close").addEventListener("click",()=>knowledgeOverlay.classList.add("hidden"));$("#knowledge-import").addEventListener("click",()=>void importKnowledge());$("#rag-apply").addEventListener("click",()=>void applyRagConfig());$("#retrieval-run").addEventListener("click",()=>void debugRetrieval());
$("#confirm-ok").addEventListener("click",()=>settle(true));$("#confirm-cancel").addEventListener("click",()=>settle(false));
const PRIVACY_KEY="privacy-notice-ack-v1";function maybeShowPrivacy(){if(!localStorage.getItem(PRIVACY_KEY))$("#privacy-overlay").classList.remove("hidden")}$("#privacy-ok").addEventListener("click",()=>{localStorage.setItem(PRIVACY_KEY,"1");$("#privacy-overlay").classList.add("hidden");if(!providerReady)openSettings();});$("#clear-chat").addEventListener("click",()=>{closeHeaderMenu();void clearChat();});$("#cleanup-attachments").addEventListener("click",()=>{closeHeaderMenu();void cleanupAttachments();});$("#export-chat").addEventListener("click",()=>{closeHeaderMenu();void exportChat();});continueBtn.addEventListener("click",()=>void runGroup());$("#edit-current").addEventListener("click",()=>{closeHeaderMenu();session.mode==="direct"&&character?openCharacterEditor(character.id):group&&openGroupEditor(group.id);});
headerMoreBtn.addEventListener("click",(e)=>{e.stopPropagation();toggleHeaderMenu();});
sidebarToggle.addEventListener("click",openSidebar);sidebarClose.addEventListener("click",()=>closeSidebar(true));sidebarScrim.addEventListener("click",()=>closeSidebar(true));$("#open-settings").addEventListener("click",()=>closeSidebar());window.matchMedia(SIDEBAR_DRAWER_QUERY).addEventListener("change",e=>{if(!e.matches)closeSidebar();});document.addEventListener("click",e=>{if((e.target as HTMLElement).closest("[data-char],[data-group]"))closeSidebar();});
document.addEventListener("click",(e)=>{if(!(e.target as HTMLElement).closest(".header-menu"))closeHeaderMenu();});
$("#memory-btn").addEventListener("click",()=>closeHeaderMenu());
knowledgeBtn.addEventListener("click",()=>closeHeaderMenu());
$<HTMLInputElement>("#char-search").addEventListener("input",e=>{filter=(e.target as HTMLInputElement).value;renderSidebar();if(searchTimer)clearTimeout(searchTimer);searchTimer=window.setTimeout(()=>void runSearch(),150);});input.addEventListener("keydown",e=>{if(mentionActive){if(e.key==="ArrowDown"){e.preventDefault();mentionIndex=(mentionIndex+1)%mentionCandidates.length;renderMentionMenu();return;}if(e.key==="ArrowUp"){e.preventDefault();mentionIndex=(mentionIndex-1+mentionCandidates.length)%mentionCandidates.length;renderMentionMenu();return;}if(e.key==="Tab"||(e.key==="Enter"&&!e.shiftKey)){e.preventDefault();applyMention();return;}if(e.key==="Escape"){e.preventDefault();closeMentionMenu();return;}}if(e.key==="Enter"&&!e.shiftKey){e.preventDefault();void send()}});input.addEventListener("input",()=>{resize();if(session.mode==="group")updateMentionFromInput();});input.addEventListener("click",()=>{if(session.mode==="group")updateMentionFromInput();});messages.addEventListener("scroll",()=>{noteScrollPin();maybeLoadEarlier();},{passive:true});mentionMenu.addEventListener("mousedown",e=>{e.preventDefault();const btn=(e.target as HTMLElement).closest("[data-mention-i]") as HTMLElement|null;if(!btn)return;applyMention(Number(btn.getAttribute("data-mention-i")));});sendBtn.addEventListener("click",()=>void send(true));scrollBottomBtn.addEventListener("click",()=>{session.scrollPinned=true;messages.scrollTop=messages.scrollHeight;clearUnread();renderScrollBtn();});
replyChipCancel.addEventListener("click",()=>cancelReply());
multiDelete.addEventListener("click",()=>deleteSelected());
multiCancel.addEventListener("click",()=>exitMultiSelect());
favoritesBtn.addEventListener("click",()=>{closeHeaderMenu();openFavorites();});
multiBtn.addEventListener("click",()=>{closeHeaderMenu();if(session.multiSelect)exitMultiSelect();else enterMultiSelect();});
$("#fav-close").addEventListener("click",()=>favoritesOverlay.classList.add("hidden"));$("#branch-close").addEventListener("click",()=>branchOverlay.classList.add("hidden"));branchBtn.addEventListener("click",()=>{closeHeaderMenu();void openBranches();});branchList.addEventListener("click",(e)=>{const t=e.target as HTMLElement;const load=t.closest<HTMLElement>("[data-branch-load]");if(load){void loadBranch(load.getAttribute("data-branch-load")||"");return;}const del=t.closest<HTMLElement>("[data-branch-del]");if(del){void deleteBranch(del.getAttribute("data-branch-del")||"");return;}});branchMainline.addEventListener("click",(e)=>{if((e.target as HTMLElement).closest("[data-branch-mainline]")){backToMainlineAndLoad();}});relationsBtn.addEventListener("click",()=>{closeHeaderMenu();openRelations();});$("#relations-close").addEventListener("click",()=>relationsOverlay.classList.add("hidden"));relationsCanvas.addEventListener("click",(e)=>{const g=(e.target as Element).closest<HTMLElement>("[data-rel-id]");if(!g)return;const rid=g.getAttribute("data-rel-id")||"";relationsOverlay.classList.add("hidden");if(rid&&characters.some(c=>c.id===rid))void selectCharacter(rid);});
imageBtn.addEventListener("click",()=>{if(!session.mode||session.busy)return;imageInput.click();});
imageInput.addEventListener("change",()=>{if(imageInput.files?.length)void addImageFiles(imageInput.files);imageInput.value="";});
pendingBox.addEventListener("click",(e)=>{const btn=(e.target as HTMLElement).closest("[data-remove-pending]") as HTMLElement|null;if(!btn)return;const i=Number(btn.getAttribute("data-remove-pending"));pendingAttachments.splice(i,1);renderPending();});
input.addEventListener("input",saveDraft);input.addEventListener("paste",(e)=>{const items=[...(e.clipboardData?.items||[])].filter(x=>x.type.startsWith("image/"));if(!items.length)return;e.preventDefault();const files=items.map(i=>i.getAsFile()).filter((f):f is File=>!!f);if(files.length)void addImageFiles(files);});


messages.addEventListener("click",(e)=>{
  const t=e.target as HTMLElement;
  const la=t.closest("[data-load-more]") as HTMLElement|null;
  if(la){loadEarlier(la.getAttribute("data-load-more")==="direct"?"direct":"group");return;}
  const transientReply=t.closest("[data-reply-transient]") as HTMLElement|null;
  if(transientReply){const text=transientReply.closest(".message-row")?.querySelector(".bubble-text")?.textContent||"";if(text){session.pendingReply=replySnapshot(character?.name||"对方",text);renderReplyChip();if(!session.multiSelect)input.focus();}return;}
  const transientCopy=t.closest("[data-copy-transient]") as HTMLElement|null;
  if(transientCopy){const text=transientCopy.closest(".message-row")?.querySelector(".bubble-text")?.textContent||"";if(text)copyText(text);return;}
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
async function boot(){try{const pv=localStorage.getItem(PINNED_KEY);if(pv)pinned=new Set(JSON.parse(pv));}catch{}try{const raw=localStorage.getItem(ME_KEY);if(raw){const m=JSON.parse(raw);me={name:m.name||"我",avatar:m.avatar||"我"};}}catch{/* ignore */}applyFontScale(clampFontScale(localStorage.getItem(FONT_SCALE_KEY)));uiTheme=clampTheme(localStorage.getItem(THEME_KEY));applyTheme();chatLanguage=clampLanguage(localStorage.getItem(CHAT_LANGUAGE_KEY));renderLangPicker();[providers,characters,groups]=await Promise.all([invoke<AiProvider[]>("list_providers"),invoke<Character[]>("list_characters"),invoke<GroupChat[]>("list_groups")]);await refreshProviderReady();await warmSidebarPreviews();renderSidebar();const last=parseLastSession(localStorage.getItem(LAST_SESSION_KEY));let restored=false;if(last?.type==="group"&&groups.some(g=>g.id===last.id)){await selectGroup(last.id);restored=true;}else if(last?.type==="direct"&&characters.some(c=>c.id===last.id)){await selectCharacter(last.id);restored=true;}else if(characters.length){await selectCharacter(characters[0].id);restored=true;}if(!restored){empty();setBusy(false);}maybeShowPrivacy();if(!providerReady&&localStorage.getItem(PRIVACY_KEY))openSettings();input.focus();}void boot().catch(e=>empty("启动失败",String(e),"角"));
