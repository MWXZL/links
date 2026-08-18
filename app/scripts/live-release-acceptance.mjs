import assert from "node:assert/strict";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

const args = Object.fromEntries(process.argv.slice(2).map((arg) => arg.split("=", 2)));
const port = Number(args.port ?? 9239);
const phase = args.phase ?? "full";
const mockUrl = args.mockUrl ?? "";
const endpoint = `http://127.0.0.1:${port}`;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const peter = "Peter Griffin";
const joe = "Joe Swanson";
const groupName = args.groupName ?? "Peter + Joe \u9a8c\u6536\u7fa4";
const quietGroupName = args.quietGroupName ?? `${groupName}-quiet`;
const draftPeter = "Peter draft acceptance";
const draftJoe = "Joe draft acceptance";
const busyDraft = "draft kept while generating";
const mainlinePrompt = "\u4e3b\u7ebf\u9a8c\u6536\uff1a\u8bf7\u53ea\u56de\u590d\u201c\u4e3b\u7ebf\u6536\u5230\u201d\u3002";
const branchPrompt = "\u5206\u652f\u9a8c\u6536\uff1a\u8bf7\u53ea\u56de\u590d\u201c\u5206\u652f\u6536\u5230\u201d\u3002";
const editedBranchPrompt = "\u7f16\u8f91\u540e\u91cd\u53d1\u9a8c\u6536\uff1a\u8bf7\u53ea\u56de\u590d\u201c\u7f16\u8f91\u6536\u5230\u201d\u3002";
const naturalPrompt = "SLOW \u4f60\u4eec\u81ea\u7136\u63a5\u8bdd\u804a\u4e24\u53e5\uff0c\u4e0d\u8981\u70b9\u540d\u6216\u4f7f\u7528 @\u3002";
const quietPrompt = "@Peter Griffin \u8bf7\u53ea\u56de\u590d\u201c\u5b89\u9759\u6a21\u5f0f\u6536\u5230\u201d\u3002";
const backupFixture = {
  characterId: "acceptance-backup-character",
  characterName: "Backup Fixture",
  groupId: "acceptance-backup-group",
  groupName: "Backup Fixture Group",
  memoryId: "acceptance-backup-memory",
  documentName: "acceptance-backup-knowledge.txt",
  attachmentName: "acceptance-backup-attachment.png",
};

async function findTarget() {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      const targets = await fetch(`${endpoint}/json/list`).then((response) => response.json());
      const target = targets.find((item) => item.type === "page" && item.webSocketDebuggerUrl);
      if (target) return target;
    } catch {}
    await delay(250);
  }
  throw new Error(`WebView2 CDP target not found on port ${port}`);
}

const target = await findTarget();
const socket = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  socket.addEventListener("open", resolve, { once: true });
  socket.addEventListener("error", reject, { once: true });
});

let nextId = 1;
const pending = new Map();
socket.addEventListener("message", (event) => {
  const message = JSON.parse(event.data);
  const waiter = pending.get(message.id);
  if (!waiter) return;
  pending.delete(message.id);
  if (message.error) waiter.reject(new Error(JSON.stringify(message.error)));
  else waiter.resolve(message.result);
});

function send(method, params = {}) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params }));
  });
}

async function evaluate(expression) {
  const result = await send("Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
  }
  return result.result.value;
}

async function waitFor(expression, label, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await evaluate(expression);
    if (value) return value;
    await delay(100);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function reloadRelease() {
  await send("Page.reload", { ignoreCache: true });
  await delay(800);
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    try {
      if (await evaluate("document.querySelectorAll('[data-char]').length >= 2")) return;
    } catch {}
    await delay(100);
  }
  throw new Error("Timed out waiting for release reload");
}

async function clickDom(selector, index = 0) {
  await evaluate(`(() => {
    const node = document.querySelectorAll(${JSON.stringify(selector)})[${index}];
    if (!node) throw new Error(${JSON.stringify(`Missing ${selector}[${index}]`)});
    node.click();
  })()`);
}

async function setValue(selector, value, eventName = "input") {
  await evaluate(`(() => {
    const node = document.querySelector(${JSON.stringify(selector)});
    if (!node) throw new Error(${JSON.stringify(`Missing ${selector}`)});
    node.value = ${JSON.stringify(value)};
    node.dispatchEvent(new Event(${JSON.stringify(eventName)}, { bubbles: true }));
  })()`);
}

async function trustedClick(selector, index = 0) {
  const selectorJson = JSON.stringify(selector);
  const pointExpression = `(() => {
    const node = document.querySelectorAll(${selectorJson})[${index}];
    if (!node) throw new Error(${JSON.stringify(`Missing ${selector}[${index}]`)});
    node.scrollIntoView({ block: "center" });
    const rect = node.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  })()`;
  let point = await evaluate(pointExpression);
  await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: point.x, y: point.y });
  await delay(80);
  point = await evaluate(pointExpression);
  await send("Input.dispatchMouseEvent", { type: "mousePressed", x: point.x, y: point.y, button: "left", clickCount: 1 });
  await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: point.x, y: point.y, button: "left", clickCount: 1 });
}

async function selectCharacter(index, expectedName) {
  await clickDom("[data-char]", index);
  await waitFor(`document.querySelector('#header-name')?.textContent === ${JSON.stringify(expectedName)}`, `select ${expectedName}`);
}

async function selectCharacterByName(expectedName) {
  await evaluate(`(() => {
    const item = [...document.querySelectorAll('.char-item')].find((node) => node.querySelector('.c-name-text')?.textContent === ${JSON.stringify(expectedName)});
    if (!item) throw new Error(${JSON.stringify("Missing character ")} + ${JSON.stringify(expectedName)});
    item.querySelector('[data-char]').click();
  })()`);
  await waitFor(`document.querySelector('#header-name')?.textContent === ${JSON.stringify(expectedName)}`, `select ${expectedName}`);
}

async function sendCurrentMessage(text, kind, minimumReplies = 1) {
  const userSelector = `#messages .message-row.user`;
  const assistantSelector = `#messages .message-row.assistant`;
  const beforeUsers = await evaluate(`document.querySelectorAll(${JSON.stringify(userSelector)}).length`);
  const beforeAssistants = await evaluate(`document.querySelectorAll(${JSON.stringify(assistantSelector)}).length`);
  const beforeAssistantText = await evaluate(`document.querySelectorAll(${JSON.stringify(assistantSelector + " .bubble-text")}).length ? [...document.querySelectorAll(${JSON.stringify(assistantSelector + " .bubble-text")})].at(-1).textContent : ''`);
  const transientGreetingAllowance = kind.includes("direct") && beforeUsers === 0 ? 1 : 0;
  const requiredAssistants = beforeAssistants + minimumReplies - transientGreetingAllowance;
  await setValue("#input", text);
  await clickDom("#send");
  await waitFor(
      `document.querySelectorAll(${JSON.stringify(userSelector)}).length > ${beforeUsers} && ` +
      `document.querySelectorAll(${JSON.stringify(assistantSelector)}).length >= ${requiredAssistants} && ` +
      `(document.querySelectorAll(${JSON.stringify(assistantSelector)}).length > ${beforeAssistants} || [...document.querySelectorAll(${JSON.stringify(assistantSelector + " .bubble-text")})].at(-1)?.textContent !== ${JSON.stringify(beforeAssistantText)}) && ` +
      `!document.querySelector('#send').classList.contains('stop')`,
    `${kind} response`,
  );
  const failure = await evaluate("document.querySelector('#messages .bubble.error')?.textContent || ''");
  assert.equal(failure, "", `${kind} returned an error bubble: ${failure}`);
  return { beforeUsers, beforeAssistants };
}

async function assertRestore() {
  await waitFor("document.querySelectorAll('[data-char]').length >= 2", "release boot");
  assert.equal(await evaluate("document.querySelector('#header-name')?.textContent"), quietGroupName);
  assert.equal(
    await evaluate(`[
      ...document.querySelectorAll('[data-group] .c-name-text')
    ].some((node) => node.textContent === ${JSON.stringify(quietGroupName)})`),
    true,
  );
  return { ok: true, phase: "restore", restoredSession: quietGroupName };
}

async function inspectState() {
  await waitFor("document.querySelectorAll('[data-char]').length >= 2", "release boot");
  return evaluate(`(() => ({
    header: document.querySelector('#header-name')?.textContent || '',
    sendStopping: document.querySelector('#send')?.classList.contains('stop') || false,
    settingsVisible: !document.querySelector('#settings-overlay')?.classList.contains('hidden'),
    confirmVisible: !document.querySelector('#confirm-overlay')?.classList.contains('hidden'),
    input: document.querySelector('#input')?.value || '',
    rows: [...document.querySelectorAll('#messages .message-row')].map((row) => ({
      kind: row.classList.contains('user') ? 'user' : 'assistant',
      text: row.querySelector('.bubble-text')?.textContent || '',
      error: Boolean(row.querySelector('.bubble.error')),
    })),
    toasts: [...document.querySelectorAll('#toast-root .toast')].map((node) => node.textContent || ''),
  }))()`);
}

async function inspectNotificationPermission() {
  await waitFor("Boolean(window.__TAURI_INTERNALS__?.invoke)", "notification IPC");
  const state = await evaluate(`(async () => ({
    pluginGranted: await window.__TAURI_INTERNALS__.invoke('plugin:notification|is_permission_granted'),
    browserPermission: window.Notification?.permission || 'unavailable',
    documentFocused: document.hasFocus(),
  }))()`);
  return { ok: true, phase: "notification-permission", ...state };
}

async function sendNotificationProbe() {
  await waitFor("Boolean(window.__TAURI_INTERNALS__?.invoke)", "notification IPC");
  const state = await evaluate(`(async () => {
    const invoke = window.__TAURI_INTERNALS__.invoke;
    const granted = await invoke('plugin:notification|is_permission_granted');
    let constructorSucceeded = false;
    let errorName = '';
    let errorMessage = '';
    try {
      new window.Notification('\u89d2\u8272\u5267\u573a\u9a8c\u6536', { body: 'NOTIFICATION-7429' });
      constructorSucceeded = true;
    } catch (error) {
      errorName = error?.name || '';
      errorMessage = String(error?.message || error);
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
    let active = null;
    try { active = await invoke('plugin:notification|get_active'); } catch {}
    return {
      granted,
      browserPermission: window.Notification?.permission || 'unavailable',
      constructorSucceeded,
      errorName,
      errorMessage,
      activeCount: Array.isArray(active) ? active.length : null,
    };
  })()`);
  assert.equal(state.granted, true);
  assert.equal(state.constructorSucceeded, true, `${state.errorName}: ${state.errorMessage}`);
  return { ok: true, phase: "notification-send", ...state };
}

async function assertNotificationFlow() {
  await waitFor("document.querySelectorAll('[data-char]').length >= 2", "release boot");
  if (await evaluate("!document.querySelector('#settings-overlay').classList.contains('hidden')")) await clickDom("#key-cancel");
  const characterId = "acceptance-notification-character";
  const characterName = "Notification Fixture";
  await evaluate(`(async () => {
    const invoke = window.__TAURI_INTERNALS__.invoke;
    await invoke('delete_character', { id: ${JSON.stringify(characterId)} });
    await invoke('save_character', { character: {
      id: ${JSON.stringify(characterId)}, name: ${JSON.stringify(characterName)}, avatar: 'N', greeting: '',
      provider_id: 'deepseek', model: 'deepseek-v4-flash', temperature: 0.2,
      system_prompt: 'Reply briefly.', weights: {}, memory_enabled: false,
      memory_strength: 0, context_budget: 4000
    }});
  })()`);
  await reloadRelease();
  await selectCharacterByName(characterName);
  await evaluate(`(() => {
    const OriginalNotification = window.Notification;
    window.__acceptanceNotificationCalls = [];
    window.__acceptanceOriginalNotification = OriginalNotification;
    Object.defineProperty(document, 'hasFocus', { configurable: true, value: () => false });
    function AcceptanceNotification(title, options) {
      window.__acceptanceNotificationCalls.push({ title, body: options?.body || '' });
      return new OriginalNotification(title, options);
    }
    Object.defineProperty(AcceptanceNotification, 'permission', { get: () => OriginalNotification.permission });
    window.Notification = AcceptanceNotification;
  })()`);
  await sendCurrentMessage("\u8bf7\u53ea\u56de\u590d\u201c\u901a\u77e5\u9a8c\u6536\u201d\u3002", "notification direct");
  const calls = await waitFor("window.__acceptanceNotificationCalls?.length && window.__acceptanceNotificationCalls", "notification constructor call");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].title, `${characterName} \u53d1\u6765\u6d88\u606f`);
  assert.ok(calls[0].body.trim());
  await evaluate(`(async () => {
    window.Notification = window.__acceptanceOriginalNotification;
    delete window.__acceptanceOriginalNotification;
    delete window.__acceptanceNotificationCalls;
    delete document.hasFocus;
    await window.__TAURI_INTERNALS__.invoke('delete_character', { id: ${JSON.stringify(characterId)} });
  })()`);
  await reloadRelease();
  return { ok: true, phase: "notification-flow", notification: calls[0], cleaned: true };
}

async function inspectNotificationRuntime() {
  await waitFor("Boolean(window.__TAURI_INTERNALS__?.invoke)", "notification runtime");
  const state = await evaluate(`(async () => {
    const descriptor = Object.getOwnPropertyDescriptor(window, 'Notification');
    const characters = await window.__TAURI_INTERNALS__.invoke('list_characters');
    return {
      notificationName: window.Notification?.name || '',
      notificationDescriptor: descriptor ? {
        writable: descriptor.writable ?? null,
        configurable: descriptor.configurable,
        hasGetter: typeof descriptor.get === 'function',
        hasSetter: typeof descriptor.set === 'function',
      } : null,
      hasOwnFocusOverride: Object.hasOwn(document, 'hasFocus'),
      documentFocused: document.hasFocus(),
      recordedCalls: window.__acceptanceNotificationCalls || [],
      originalMatchesCurrent: window.__acceptanceOriginalNotification === window.Notification,
      fixtureExists: characters.some((character) => character.id === 'acceptance-notification-character'),
    };
  })()`);
  return { ok: true, phase: "notification-debug", ...state };
}

async function inspectInstalledRelease(acknowledgePrivacy = false) {
  await waitFor("Boolean(window.__TAURI_INTERNALS__?.invoke)", "installed release IPC");
  const state = await evaluate(`(async () => {
    const invoke = window.__TAURI_INTERNALS__.invoke;
    const [location, dataVersion, characters] = await Promise.all([
      invoke('data_location'), invoke('data_version'), invoke('list_characters')
    ]);
    return {
      location,
      dataVersion,
      characterNames: characters.map((character) => character.name),
      privacyVisible: !document.querySelector('#privacy-overlay')?.classList.contains('hidden'),
      settingsVisible: !document.querySelector('#settings-overlay')?.classList.contains('hidden'),
    };
  })()`);
  assert.equal(state.location.portable, false);
  assert.ok(state.characterNames.length >= 5);
  if (args.dataRoot) {
    assert.ok(resolve(state.location.dir).startsWith(resolve(args.dataRoot)), `${state.location.dir} is outside ${args.dataRoot}`);
  }
  if (phase === "install-fresh") assert.equal(state.privacyVisible, true);
  if (phase === "install-restart") assert.equal(state.privacyVisible, false);
  if (acknowledgePrivacy && state.privacyVisible) {
    await clickDom("#privacy-ok");
    await waitFor("document.querySelector('#privacy-overlay').classList.contains('hidden')", "installed privacy acknowledgement");
  }
  return { ok: true, phase, ...state, privacyAcknowledged: acknowledgePrivacy };
}

async function seedLegacyUpgradeFixture() {
  await waitFor("Boolean(window.__TAURI_INTERNALS__?.invoke)", "legacy installed release IPC");
  const timestamp = Math.floor(Date.now() / 1000);
  const state = await evaluate(`(async () => {
    const invoke = window.__TAURI_INTERNALS__.invoke;
    const id = 'acceptance-upgrade-character';
    await invoke('delete_character', { id });
    await invoke('save_character', { character: {
      id, name: 'Upgrade Fixture', avatar: 'U', greeting: 'UPGRADE-GREETING-7429',
      provider_id: 'deepseek', model: 'deepseek-chat', temperature: 0.4,
      system_prompt: 'UPGRADE-SYSTEM-7429', weights: { persona: 0.9, memory: 0.8, rag: 0.3 },
      memory_enabled: true, memory_strength: 0.8, context_budget: 5000
    }});
    await invoke('save_conversation', { characterId: id, history: [
      { id: 'upgrade-user', role: 'user', content: 'UPGRADE-CONVERSATION-7429', ts: ${timestamp} },
      { id: 'upgrade-assistant', role: 'assistant', content: 'UPGRADE-REPLY-7429', ts: ${timestamp + 1} }
    ]});
    await invoke('save_memory', { memory: {
      id: 'acceptance-upgrade-memory', scope: 'character_private', character_id: id, group_id: null,
      kind: 'event', content: 'UPGRADE-MEMORY-7429', confidence: 0.9, importance: 0.8,
      created_at: ${timestamp}, updated_at: ${timestamp}, archived: false, source: 'manual'
    }});
    const documents = await invoke('import_knowledge_document', {
      characterId: id, name: 'acceptance-upgrade-knowledge.txt', sourceType: 'txt',
      content: 'UPGRADE-KNOWLEDGE-7429 is retained across installer upgrades.'
    });
    const [location, dataVersion, conversation, memories] = await Promise.all([
      invoke('data_location'), invoke('data_version'), invoke('load_conversation', { characterId: id }),
      invoke('list_memories', { characterId: id, groupId: null })
    ]);
    return {
      location, dataVersion,
      conversationCount: conversation.length,
      memoryPresent: memories.some((memory) => memory.id === 'acceptance-upgrade-memory'),
      documentPresent: documents.some((document) => document.name === 'acceptance-upgrade-knowledge.txt')
    };
  })()`);
  assert.equal(state.location.portable, false);
  assert.equal(state.conversationCount, 2);
  assert.equal(state.memoryPresent, true);
  assert.equal(state.documentPresent, true);
  if (args.dataRoot) assert.ok(resolve(state.location.dir).startsWith(resolve(args.dataRoot)));
  return { ok: true, phase: "upgrade-seed", ...state };
}

async function assertInstalledUpgrade() {
  await waitFor("Boolean(window.__TAURI_INTERNALS__?.invoke)", "upgraded release IPC");
  const state = await evaluate(`(async () => {
    const invoke = window.__TAURI_INTERNALS__.invoke;
    const id = 'acceptance-upgrade-character';
    const [characters, conversation, memories, documents, retrieval, location, dataVersion] = await Promise.all([
      invoke('list_characters'), invoke('load_conversation', { characterId: id }),
      invoke('list_memories', { characterId: id, groupId: null }),
      invoke('list_knowledge_documents', { characterId: id }),
      invoke('debug_retrieval', { characterId: id, query: 'UPGRADE-KNOWLEDGE-7429', limit: 3 }),
      invoke('data_location'), invoke('data_version')
    ]);
    return {
      character: characters.find((character) => character.id === id) || null,
      conversation, memories, documents, retrieval, location, dataVersion
    };
  })()`);
  assert.equal(state.location.portable, false);
  if (args.dataRoot) assert.ok(resolve(state.location.dir).startsWith(resolve(args.dataRoot)));
  assert.equal(state.character?.name, "Upgrade Fixture");
  assert.equal(state.character?.system_prompt, "UPGRADE-SYSTEM-7429");
  assert.equal(state.character?.model, "deepseek-v4-flash");
  assert.deepEqual(state.character?.weights, { persona: 0.9, memory: 0.8, rag: 0.3 });
  assert.equal(state.character?.context_budget, 5000);
  assert.equal(state.conversation[0]?.content, "UPGRADE-CONVERSATION-7429");
  assert.deepEqual(state.conversation[0]?.attachments ?? [], []);
  assert.ok(state.memories.some((memory) => memory.content === "UPGRADE-MEMORY-7429"));
  assert.ok(state.documents.some((document) => document.name === "acceptance-upgrade-knowledge.txt"));
  assert.ok(state.retrieval.some((hit) => hit.text.includes("UPGRADE-KNOWLEDGE-7429")));
  await evaluate("window.__TAURI_INTERNALS__.invoke('delete_character', { id: 'acceptance-upgrade-character' })");
  return {
    ok: true,
    phase: "upgrade-verify",
    dataVersion: state.dataVersion,
    retained: { character: true, weights: true, conversation: true, legacyAttachments: true, memory: true, knowledge: true },
    migratedModel: state.character.model,
    cleaned: true,
  };
}

async function assertProviderConnection() {
  await waitFor("document.querySelectorAll('[data-char]').length >= 2", "release boot");
  if (await evaluate("!document.querySelector('#privacy-overlay').classList.contains('hidden')")) {
    await clickDom("#privacy-ok");
    await waitFor("document.querySelector('#privacy-overlay').classList.contains('hidden')", "privacy acknowledgement");
  }
  await clickDom("#open-settings");
  await waitFor("!document.querySelector('#settings-overlay').classList.contains('hidden')", "provider settings");
  const providerState = await evaluate(`(() => {
    const card = document.querySelector('.provider-card');
    return {
      url: card.querySelector('[data-p-url]').value,
      model: card.querySelector('[data-p-model]').value,
      keyState: card.querySelector('[data-key-state]').textContent,
      keyFieldBlank: card.querySelector('[data-p-key]').value === '',
    };
  })()`);
  assert.equal(providerState.keyState, "Key \u5df2\u4fdd\u5b58");
  assert.equal(providerState.keyFieldBlank, true);
  await clickDom(".provider-card [data-test-provider]");
  await waitFor(
    "document.querySelector('.provider-card [data-test-result]').textContent.length > 0 && !document.querySelector('.provider-card [data-test-result]').textContent.includes('正在测试')",
    "real provider test",
  );
  const testResult = await evaluate("document.querySelector('.provider-card [data-test-result]').textContent");
  assert.match(testResult, /\u6d4b\u8bd5\u901a\u8fc7/);
  return { ok: true, phase: "provider", providerState, testResult };
}

async function assertNoKeySetup() {
  await waitFor("document.querySelectorAll('[data-char]').length >= 2", "release boot");
  if (await evaluate("!document.querySelector('#privacy-overlay').classList.contains('hidden')")) {
    await clickDom("#privacy-ok");
    await waitFor("document.querySelector('#privacy-overlay').classList.contains('hidden')", "privacy acknowledgement");
  }
  if (await evaluate("!document.querySelector('#settings-overlay').classList.contains('hidden')")) {
    await clickDom("#key-cancel");
    await waitFor("document.querySelector('#settings-overlay').classList.contains('hidden')", "initial settings close");
  }
  await waitFor("!document.querySelector('#setup-banner').classList.contains('hidden')", "no-key composer banner");
  const setupState = await evaluate(`(() => ({
    bannerText: document.querySelector('#setup-banner-text').textContent,
    actionText: document.querySelector('#setup-banner-btn').textContent,
    characterCount: document.querySelectorAll('#char-list [data-char]').length,
    setupDotCount: document.querySelectorAll('#char-list .status-dot.setup').length,
  }))()`);
  assert.equal(setupState.bannerText, "\u5148\u8fde\u63a5\u4e00\u4e2a\u6a21\u578b\uff0c\u624d\u80fd\u5f00\u53e3");
  assert.equal(setupState.actionText, "\u53bb\u914d\u7f6e");
  assert.equal(setupState.setupDotCount, setupState.characterCount);
  await clickDom("#setup-banner-btn");
  await waitFor("!document.querySelector('#settings-overlay').classList.contains('hidden')", "setup banner opens settings");
  const providerStates = await evaluate(`[...document.querySelectorAll('.provider-card')].map((card) => ({
    keyState: card.querySelector('[data-key-state]').textContent,
    keyFieldBlank: card.querySelector('[data-p-key]').value === '',
  }))`);
  assert.ok(providerStates.length > 0);
  assert.ok(providerStates.every((state) => state.keyState === "\u5c1a\u672a\u8bbe\u7f6e Key" && state.keyFieldBlank));
  return { ok: true, phase: "no-key", setupState, providerCount: providerStates.length, settingsOpened: true };
}

async function assignFileInput(selector, path, name, type) {
  const base64 = (await readFile(path)).toString("base64");
  await evaluate(`(() => {
    const bytes = Uint8Array.from(atob(${JSON.stringify(base64)}), (char) => char.charCodeAt(0));
    const file = new File([bytes], ${JSON.stringify(name)}, { type: ${JSON.stringify(type)} });
    const transfer = new DataTransfer();
    transfer.items.add(file);
    const input = document.querySelector(${JSON.stringify(selector)});
    input.files = transfer.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
}

async function assertPdfImport() {
  const textPdf = resolve(args.textPdf ?? "tmp/pdfs/text-layer.pdf");
  const scanPdf = resolve(args.scanPdf ?? "tmp/pdfs/scanned-image-only.pdf");
  await waitFor("document.querySelectorAll('[data-char]').length >= 2", "release boot");
  if (await evaluate("!document.querySelector('#settings-overlay').classList.contains('hidden')")) {
    await clickDom("#key-cancel");
    await waitFor("document.querySelector('#settings-overlay').classList.contains('hidden')", "settings close before PDF");
  }
  await selectCharacterByName("Acceptance Template");
  await clickDom("#knowledge-btn");
  await waitFor("!document.querySelector('#knowledge-overlay').classList.contains('hidden')", "knowledge manager");
  const before = await evaluate("document.querySelectorAll('#knowledge-docs .manager-item.doc').length");

  await assignFileInput("#knowledge-file", textPdf, "text-layer.pdf", "application/pdf");
  await clickDom("#knowledge-import");
  await waitFor(`document.querySelector('#knowledge-error').textContent === '\u5bfc\u5165\u6210\u529f' && document.querySelectorAll('#knowledge-docs .manager-item.doc').length === ${before + 1}`, "text PDF import");
  await setValue("#retrieval-query", "ORCHID-7429");
  await clickDom("#retrieval-run");
  await waitFor("document.querySelector('#retrieval-results').textContent.includes('ORCHID-7429')", "text PDF retrieval");
  const textPdfRow = await evaluate(`(() => {
    const row = [...document.querySelectorAll('#knowledge-docs .manager-item.doc')].find((node) => node.textContent.includes('text-layer.pdf'));
    return { found: Boolean(row), chunks: row?.querySelector('small')?.textContent || '' };
  })()`);
  assert.equal(textPdfRow.found, true);
  assert.match(textPdfRow.chunks, /[1-9].*\u8d44\u6599\u5757/);

  await assignFileInput("#knowledge-file", scanPdf, "scanned-image-only.pdf", "application/pdf");
  await clickDom("#knowledge-import");
  await waitFor("document.querySelector('#knowledge-error').textContent.includes('\u6ca1\u6709\u53ef\u63d0\u53d6\u7684\u6587\u672c')", "scanned PDF rejection");
  assert.equal(await evaluate("document.querySelectorAll('#knowledge-docs .manager-item.doc').length"), before + 1);
  const scanError = await evaluate("document.querySelector('#knowledge-error').textContent");

  await evaluate(`(() => {
    const row = [...document.querySelectorAll('#knowledge-docs .manager-item.doc')].find((node) => node.textContent.includes('text-layer.pdf'));
    row.querySelector('[data-delete-doc]').click();
  })()`);
  await waitFor(`document.querySelectorAll('#knowledge-docs .manager-item.doc').length === ${before}`, "PDF fixture cleanup");
  return { ok: true, phase: "pdf", textPdfRow, retrieval: "ORCHID-7429", scanError };
}

async function assertLegacyData() {
  await waitFor("document.querySelectorAll('[data-char]').length >= 2", "release boot");
  for (const [overlay, close] of [["#settings-overlay", "#key-cancel"], ["#knowledge-overlay", "#knowledge-close"], ["#memory-overlay", "#memory-close"]]) {
    if (await evaluate(`!document.querySelector(${JSON.stringify(overlay)}).classList.contains('hidden')`)) {
      await clickDom(close);
      await waitFor(`document.querySelector(${JSON.stringify(overlay)}).classList.contains('hidden')`, `${overlay} close`);
    }
  }
  await selectCharacterByName(peter);
  const fixture = await evaluate(`(async () => {
    const chars = await window.__TAURI_INTERNALS__.invoke('list_characters');
    const peter = chars.find((character) => character.name === ${JSON.stringify(peter)});
    const original = await window.__TAURI_INTERNALS__.invoke('load_conversation', { characterId: peter.id });
    return { id: peter.id, greeting: peter.greeting, original };
  })()`);
  if (fixture.original.length && fixture.original.every((message) => String(message.id || "").startsWith("legacy-"))) {
    const dataDir = await evaluate("window.__TAURI_INTERNALS__.invoke('data_location').then((value) => value.dir)");
    const backup = JSON.parse(await readFile(join(dataDir, "conversations.backup.json"), "utf8"));
    if (Array.isArray(backup[fixture.id])) fixture.original = backup[fixture.id];
  }
  await evaluate(`window.__TAURI_INTERNALS__.invoke('save_conversation', { characterId: ${JSON.stringify(fixture.id)}, history: [
    { id: 'legacy-ms-user', role: 'user', content: 'LEGACY_MS_USER', ts: 1700000000123 },
    { id: 'legacy-ms-assistant', role: 'assistant', content: 'LEGACY_MS_ASSISTANT', ts: 1700000060123 }
  ]})`);
  await selectCharacterByName(joe);
  await selectCharacterByName(peter);
  const millisState = await evaluate(`(() => ({
    texts: [...document.querySelectorAll('#messages .bubble-text')].map((node) => node.textContent),
    messageTimes: [...document.querySelectorAll('#messages .msg-time')].map((node) => node.textContent),
    separator: document.querySelector('#messages .time-sep')?.textContent || '',
    expectedTime: new Date(1700000060 * 1000).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }),
    expectedSeparator: new Date(1700000000 * 1000).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' }),
  }))()`);
  assert.deepEqual(millisState.texts, ["LEGACY_MS_USER", "LEGACY_MS_ASSISTANT"]);
  assert.equal(millisState.messageTimes[0], millisState.expectedTime);
  assert.equal(millisState.separator, millisState.expectedSeparator);

  await evaluate(`window.__TAURI_INTERNALS__.invoke('save_conversation', { characterId: ${JSON.stringify(fixture.id)}, history: [
    { id: 'legacy-greeting-only', role: 'assistant', content: ${JSON.stringify(fixture.greeting)}, ts: 1700000000123 }
  ]})`);
  await clickDom("#open-settings");
  await clickDom("#settings-general-tab");
  await clickDom('[data-lang="zh"]');
  await clickDom("#key-cancel");
  await waitFor("document.querySelector('#settings-overlay').classList.contains('hidden')", "legacy language settings close");
  await selectCharacterByName(joe);
  await selectCharacterByName(peter);
  const greetingState = await evaluate(`(() => ({
    rows: document.querySelectorAll('#messages .message-row').length,
    text: document.querySelector('#messages .bubble-text')?.textContent || '',
    invalidActions: document.querySelectorAll('#messages [data-edit-msg], #messages [data-branch], #messages [data-star], #messages [data-del-direct]').length,
  }))()`);
  assert.equal(greetingState.rows, 1);
  assert.match(greetingState.text, /\u54ce\u54df|\u6d1b\u4f0a/);
  assert.notEqual(greetingState.text, fixture.greeting);
  assert.equal(greetingState.invalidActions, 0);

  await evaluate(`window.__TAURI_INTERNALS__.invoke('save_conversation', { characterId: ${JSON.stringify(fixture.id)}, history: ${JSON.stringify(fixture.original)} })`);
  await selectCharacterByName(joe);
  await selectCharacterByName(peter);
  return { ok: true, phase: "legacy", attachmentsOmitted: true, millisState, greetingState };
}

async function assertRagWeight() {
  await waitFor("document.querySelectorAll('[data-char]').length >= 2", "release boot");
  if (await evaluate("!document.querySelector('#settings-overlay').classList.contains('hidden')")) await clickDom("#key-cancel");
  const name = `RAG Weight Acceptance ${Date.now()}`;
  await clickDom("#new-char");
  await setValue("#cf-name", name);
  await setValue("#cf-greeting", "RAG weight test ready.");
  await setValue("#cf-system", "Answer briefly and use supplied knowledge when available.");
  await setValue("#cf-knowledge-weight", "0");
  await clickDom("#char-save");
  await waitFor(`document.querySelector('#header-name').textContent === ${JSON.stringify(name)}`, "RAG weight character save");
  const characterId = await evaluate(`(() => {
    const item = [...document.querySelectorAll('.char-item')].find((node) => node.querySelector('.c-name-text')?.textContent === ${JSON.stringify(name)});
    return item.querySelector('[data-char]').getAttribute('data-char');
  })()`);
  const documents = await evaluate(`window.__TAURI_INTERNALS__.invoke('import_knowledge_document', {
    characterId: ${JSON.stringify(characterId)},
    name: 'rag-weight-acceptance.txt',
    sourceType: 'txt',
    content: '\u6d77\u6e2f\u901a\u884c\u7801\u662f RAG-WEIGHT-7429\u3002\u8fd9\u662f\u9a8c\u6536\u4e13\u7528\u8d44\u6599\u3002'
  })`);
  const documentId = documents.find((document) => document.name === "rag-weight-acceptance.txt").id;

  await sendCurrentMessage("\u8d44\u6599\u91cc\u7684\u6d77\u6e2f\u901a\u884c\u7801\u662f\u4ec0\u4e48\uff1f", "RAG weight zero direct");
  const lowSources = await evaluate("[...document.querySelectorAll('#messages .message-row.assistant')].at(-1).querySelector('.ctx-sources')?.textContent || ''");
  assert.equal(lowSources, "");

  await evaluate(`(() => {
    const item = [...document.querySelectorAll('.char-item')].find((node) => node.querySelector('.c-name-text')?.textContent === ${JSON.stringify(name)});
    item.querySelector('[data-edit-char]').click();
  })()`);
  await waitFor("!document.querySelector('#char-overlay').classList.contains('hidden')", "RAG weight editor");
  await setValue("#cf-knowledge-weight", "1");
  await clickDom("#char-save");
  await waitFor(`document.querySelector('#header-name').textContent === ${JSON.stringify(name)}`, "RAG high weight save");
  await sendCurrentMessage("\u8bf7\u518d\u67e5\u8d44\u6599\uff1a\u6d77\u6e2f\u901a\u884c\u7801\u662f\u4ec0\u4e48\uff1f", "RAG weight high direct");
  const highSources = await evaluate("[...document.querySelectorAll('#messages .message-row.assistant')].at(-1).querySelector('.ctx-sources')?.textContent || ''");
  assert.match(highSources, /\u8d44\u6599 [1-9]\d* \u6bb5/);

  await evaluate(`window.__TAURI_INTERNALS__.invoke('delete_knowledge_document', { id: ${JSON.stringify(documentId)} })`);
  await evaluate(`(() => {
    const item = [...document.querySelectorAll('.char-item')].find((node) => node.querySelector('.c-name-text')?.textContent === ${JSON.stringify(name)});
    item.querySelector('[data-edit-char]').click();
  })()`);
  await clickDom("#char-delete");
  await waitFor("!document.querySelector('#confirm-overlay').classList.contains('hidden')", "RAG character delete confirmation");
  await clickDom("#confirm-ok");
  await waitFor(`![...document.querySelectorAll('.char-item .c-name-text')].some((node) => node.textContent === ${JSON.stringify(name)})`, "RAG character cleanup");
  return { ok: true, phase: "rag-weight", lowSources, highSources, cleaned: true };
}

async function assertAttachmentCleanup() {
  await waitFor("document.querySelectorAll('[data-char]').length >= 2", "release boot");
  if (await evaluate("!document.querySelector('#settings-overlay').classList.contains('hidden')")) await clickDom("#key-cancel");
  const stamp = Date.now();
  const characterId = `attachment-character-${stamp}`;
  const groupId = `attachment-group-${stamp}`;
  const names = {
    direct: `acceptance-direct-${stamp}.png`,
    group: `acceptance-group-${stamp}.png`,
    branch: `acceptance-branch-${stamp}.png`,
    orphan: `acceptance-orphan-${stamp}.png`,
  };
  const dataDir = await evaluate("window.__TAURI_INTERNALS__.invoke('data_location').then((value) => value.dir)");
  const attachmentsDir = join(dataDir, "attachments");
  await mkdir(attachmentsDir, { recursive: true });
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
  await Promise.all(Object.values(names).map((name) => writeFile(join(attachmentsDir, name), png)));
  const branchId = await evaluate(`(async () => {
    const invoke = window.__TAURI_INTERNALS__.invoke;
    await invoke('save_character', { character: {
      id: ${JSON.stringify(characterId)}, name: 'Attachment Acceptance', avatar: 'A', greeting: '',
      provider_id: 'deepseek', model: 'deepseek-v4-flash', temperature: 1,
      system_prompt: 'attachment acceptance', weights: {}, memory_enabled: false,
      memory_strength: 0, context_budget: 4000
    }});
    await invoke('save_group', { group: {
      id: ${JSON.stringify(groupId)}, name: 'Attachment Acceptance Group', avatar: 'A',
      member_ids: [${JSON.stringify(characterId)}, 'peter'], auto_rounds: 1,
      speaking_mode: 'sequential', next_speaker_id: null, shared_memory_enabled: false,
      quieter: false, natural_flow: false
    }});
    const attachment = (name) => ({ id: 'att-' + name, name, mime: 'image/png', path: name, size: ${png.length} });
    await invoke('save_conversation', { characterId: ${JSON.stringify(characterId)}, history: [
      { id: 'attachment-direct-message', role: 'user', content: '', ts: ${Math.floor(stamp / 1000)}, attachments: [attachment(${JSON.stringify(names.direct)})] }
    ]});
    await invoke('save_group_conversation', { groupId: ${JSON.stringify(groupId)}, history: [
      { id: 'attachment-group-message', sender_type: 'user', sender_name: 'Acceptance User', content: '', ts: ${Math.floor(stamp / 1000)}, attachments: [attachment(${JSON.stringify(names.group)})] }
    ]});
    return invoke('create_branch', { key: 'd:' + ${JSON.stringify(characterId)}, label: 'Attachment branch', history: [
      { id: 'attachment-branch-message', role: 'user', content: '', ts: ${Math.floor(stamp / 1000)}, attachments: [attachment(${JSON.stringify(names.branch)})] }
    ]});
  })()`);
  assert.ok(branchId);

  await evaluate("document.querySelectorAll('#toast-root .toast').forEach((node) => node.remove())");
  await clickDom("#header-more");
  await clickDom("#cleanup-attachments");
  await waitFor("!document.querySelector('#confirm-overlay').classList.contains('hidden')", "attachment cleanup confirmation");
  await clickDom("#confirm-ok");
  await waitFor("[...document.querySelectorAll('#toast-root .toast')].some((node) => node.textContent.includes('已回收 1 个附件'))", "orphan attachment cleanup");
  const exists = async (name) => access(join(attachmentsDir, name)).then(() => true, () => false);
  const afterFirst = Object.fromEntries(await Promise.all(Object.entries(names).map(async ([kind, name]) => [kind, await exists(name)])));
  assert.deepEqual(afterFirst, { direct: true, group: true, branch: true, orphan: false });

  const finalCleanup = await evaluate(`(async () => {
    const invoke = window.__TAURI_INTERNALS__.invoke;
    await invoke('delete_group', { id: ${JSON.stringify(groupId)} });
    await invoke('delete_character', { id: ${JSON.stringify(characterId)} });
    return invoke('cleanup_attachments');
  })()`);
  assert.equal(finalCleanup.deleted, 3);
  const afterFinal = Object.fromEntries(await Promise.all(Object.entries(names).map(async ([kind, name]) => [kind, await exists(name)])));
  assert.deepEqual(afterFinal, { direct: false, group: false, branch: false, orphan: false });
  return { ok: true, phase: "attachments", firstCleanup: 1, afterFirst, finalCleanup, afterFinal };
}

async function assertSessionPreviews() {
  await waitFor("document.querySelectorAll('[data-char]').length >= 2", "release boot");
  if (await evaluate("!document.querySelector('#settings-overlay').classList.contains('hidden')")) await clickDom("#key-cancel");
  const now = Math.floor(Date.now() / 1000);
  const fixtures = [
    { id: "acceptance-preview-old", name: "Preview Older", greeting: "Old greeting" },
    { id: "acceptance-preview-new", name: "Preview Newest", greeting: "New greeting" },
    { id: "acceptance-preview-greeting", name: "Preview Greeting Only", greeting: "Persisted greeting should not be a session preview" },
  ];
  await evaluate(`(async () => {
    const invoke = window.__TAURI_INTERNALS__.invoke;
    for (const fixture of ${JSON.stringify(fixtures)}) {
      await invoke('delete_character', { id: fixture.id });
      await invoke('save_character', { character: {
        id: fixture.id, name: fixture.name, avatar: 'P', greeting: fixture.greeting,
        provider_id: 'deepseek', model: 'deepseek-v4-flash', temperature: 1,
        system_prompt: 'sidebar preview acceptance', weights: {}, memory_enabled: false,
        memory_strength: 0, context_budget: 4000
      }});
    }
    await invoke('save_conversation', { characterId: 'acceptance-preview-old', history: [
      { id: 'preview-old-user', role: 'user', content: 'older prompt', ts: ${now - 3700}, attachments: [] },
      { id: 'preview-old-assistant', role: 'assistant', content: 'SIDEBAR-OLDER', ts: ${now - 3600}, attachments: [] }
    ]});
    await invoke('save_conversation', { characterId: 'acceptance-preview-new', history: [
      { id: 'preview-new-user', role: 'user', content: 'SIDEBAR-NEWEST', ts: ${now}, attachments: [] }
    ]});
    await invoke('save_conversation', { characterId: 'acceptance-preview-greeting', history: [
      { id: 'preview-greeting-only', role: 'assistant', content: 'Persisted greeting should not be a session preview', ts: ${now + 1}, attachments: [] }
    ]});
    const pinned = new Set(JSON.parse(localStorage.getItem('pinned-keys') || '[]'));
    for (const fixture of ${JSON.stringify(fixtures)}) pinned.delete('d:' + fixture.id);
    localStorage.setItem('pinned-keys', JSON.stringify([...pinned]));
  })()`);
  await reloadRelease();

  const state = await evaluate(`(() => {
    const names = ${JSON.stringify(fixtures.map((fixture) => fixture.name))};
    const rows = [...document.querySelectorAll('#char-list .char-item')]
      .map((row, index) => ({
        index,
        name: row.querySelector('.c-name-text')?.textContent || '',
        preview: row.querySelector('.c-sub')?.textContent || '',
        time: row.querySelector('.c-time')?.textContent || '',
      }))
      .filter((row) => names.includes(row.name));
    return rows;
  })()`);
  const older = state.find((row) => row.name === "Preview Older");
  const newest = state.find((row) => row.name === "Preview Newest");
  const greetingOnly = state.find((row) => row.name === "Preview Greeting Only");
  assert.ok(older && newest && greetingOnly);
  assert.ok(newest.index < older.index && older.index < greetingOnly.index, JSON.stringify(state));
  assert.equal(older.preview, "SIDEBAR-OLDER");
  assert.match(newest.preview, /SIDEBAR-NEWEST/);
  assert.ok(older.time);
  assert.ok(newest.time);
  assert.equal(greetingOnly.preview, "\u6253\u4e2a\u62db\u547c\u5427");
  assert.equal(greetingOnly.time, "");

  await evaluate(`(() => {
    document.querySelector('[data-pin-char="acceptance-preview-old"]').click();
  })()`);
  const pinnedOrder = await evaluate(`[
    ...document.querySelectorAll('#char-list .c-name-text')
  ].map((node) => node.textContent).filter((name) => ${JSON.stringify(fixtures.map((fixture) => fixture.name))}.includes(name))`);
  assert.equal(pinnedOrder[0], "Preview Older");

  await evaluate(`(async () => {
    const invoke = window.__TAURI_INTERNALS__.invoke;
    for (const fixture of ${JSON.stringify(fixtures)}) await invoke('delete_character', { id: fixture.id });
    const pinned = new Set(JSON.parse(localStorage.getItem('pinned-keys') || '[]'));
    for (const fixture of ${JSON.stringify(fixtures)}) pinned.delete('d:' + fixture.id);
    localStorage.setItem('pinned-keys', JSON.stringify([...pinned]));
  })()`);
  await reloadRelease();
  return { ok: true, phase: "session-previews", state, pinnedOrder, cleaned: true };
}

async function createAndRestoreFullBackupFixture() {
  await waitFor("document.querySelectorAll('[data-char]').length >= 2", "release boot");
  if (await evaluate("!document.querySelector('#settings-overlay').classList.contains('hidden')")) await clickDom("#key-cancel");
  const timestamp = Math.floor(Date.now() / 1000);
  const dataDir = await evaluate("window.__TAURI_INTERNALS__.invoke('data_location').then((value) => value.dir)");
  const attachmentsDir = join(dataDir, "attachments");
  await mkdir(attachmentsDir, { recursive: true });
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
  await writeFile(join(attachmentsDir, backupFixture.attachmentName), png);

  await evaluate(`(async () => {
    const invoke = window.__TAURI_INTERNALS__.invoke;
    await invoke('delete_group', { id: ${JSON.stringify(backupFixture.groupId)} });
    await invoke('delete_character', { id: ${JSON.stringify(backupFixture.characterId)} });
    const peter = (await invoke('list_characters')).find((character) => character.name === ${JSON.stringify(peter)});
    if (!peter) throw new Error('Missing Peter fixture member');
    await invoke('save_character', { character: {
      id: ${JSON.stringify(backupFixture.characterId)}, name: ${JSON.stringify(backupFixture.characterName)}, avatar: 'B', greeting: 'Backup ready',
      provider_id: 'deepseek', model: 'deepseek-v4-flash', temperature: 1,
      system_prompt: 'full backup acceptance', weights: {}, memory_enabled: true,
      memory_strength: 0.7, context_budget: 4000
    }});
    await invoke('save_group', { group: {
      id: ${JSON.stringify(backupFixture.groupId)}, name: ${JSON.stringify(backupFixture.groupName)}, avatar: 'B',
      member_ids: [${JSON.stringify(backupFixture.characterId)}, peter.id], auto_rounds: 1,
      speaking_mode: 'sequential', next_speaker_id: null, shared_memory_enabled: true,
      quieter: false, natural_flow: false
    }});
    const attachment = { id: 'acceptance-backup-attachment', name: ${JSON.stringify(backupFixture.attachmentName)}, mime: 'image/png', path: ${JSON.stringify(backupFixture.attachmentName)}, size: ${png.length} };
    await invoke('save_conversation', { characterId: ${JSON.stringify(backupFixture.characterId)}, history: [
      { id: 'backup-direct-user', role: 'user', content: 'BACKUP-DIRECT-7429', ts: ${timestamp}, attachments: [attachment] },
      { id: 'backup-direct-assistant', role: 'assistant', content: 'BACKUP-DIRECT-RESTORED', ts: ${timestamp + 1}, attachments: [] }
    ]});
    await invoke('save_group_conversation', { groupId: ${JSON.stringify(backupFixture.groupId)}, history: [
      { id: 'backup-group-user', sender_type: 'user', sender_name: 'Acceptance User', content: 'BACKUP-GROUP-7429', ts: ${timestamp}, attachments: [] }
    ]});
    await invoke('save_memory', { memory: {
      id: ${JSON.stringify(backupFixture.memoryId)}, scope: 'character_private', character_id: ${JSON.stringify(backupFixture.characterId)}, group_id: null,
      kind: 'event', content: 'BACKUP-MEMORY-7429', confidence: 0.9, importance: 0.9,
      created_at: ${timestamp}, updated_at: ${timestamp}, archived: false, source: 'manual'
    }});
    await invoke('import_knowledge_document', {
      characterId: ${JSON.stringify(backupFixture.characterId)}, name: ${JSON.stringify(backupFixture.documentName)},
      sourceType: 'txt', content: 'BACKUP-KNOWLEDGE-7429 is the restored archive code.'
    });
  })()`);

  await clickDom("#open-settings");
  await clickDom("#settings-general-tab");
  await evaluate("document.querySelectorAll('#toast-root .toast').forEach((node) => node.remove())");
  const backupsBefore = await evaluate("document.querySelectorAll('#backup-list option:not([value=\"\"])').length");
  await clickDom("#backup-all");
  await waitFor(`[...document.querySelectorAll('#toast-root .toast')].some((node) => node.textContent.startsWith('\u5907\u4efd\u5b8c\u6210')) && document.querySelectorAll('#backup-list option:not([value=""]').length > ${backupsBefore}`, "full fixture backup creation");
  const backupName = await evaluate("document.querySelector('#backup-list option').value");
  assert.ok(backupName);
  await evaluate(`localStorage.setItem('acceptance-full-backup', ${JSON.stringify(JSON.stringify(backupFixture))})`);
  await clickDom("#key-cancel");

  await evaluate(`(async () => {
    const invoke = window.__TAURI_INTERNALS__.invoke;
    await invoke('delete_character', { id: ${JSON.stringify(backupFixture.characterId)} });
    await invoke('cleanup_attachments');
  })()`);
  assert.equal(await access(join(attachmentsDir, backupFixture.attachmentName)).then(() => true, () => false), false);

  await clickDom("#open-settings");
  await clickDom("#settings-general-tab");
  await waitFor(`Boolean(document.querySelector('#backup-list option[value=${JSON.stringify(backupName)}]'))`, "full fixture backup option");
  await setValue("#backup-list", backupName, "change");
  await clickDom("#backup-restore");
  await waitFor("!document.querySelector('#confirm-overlay').classList.contains('hidden')", "full fixture restore confirmation");
  await clickDom("#confirm-ok");
  await waitFor("[...document.querySelectorAll('#toast-root .toast')].some((node) => node.textContent.includes('\u6062\u590d\u5b8c\u6210'))", "full fixture restore");
  return { ok: true, phase: "backup-fixture", backupName, restoreRequested: true, fixtureRemovedBeforeRestore: true };
}

async function assertFullBackupRestored() {
  await waitFor("document.querySelectorAll('[data-char]').length >= 2", "release boot");
  const marker = JSON.parse(await evaluate("localStorage.getItem('acceptance-full-backup')"));
  assert.deepEqual(marker, backupFixture);
  const state = await evaluate(`(async () => {
    const invoke = window.__TAURI_INTERNALS__.invoke;
    const [characters, groups, direct, groupHistory, memories, documents, retrieval, providers, location] = await Promise.all([
      invoke('list_characters'), invoke('list_groups'),
      invoke('load_conversation', { characterId: ${JSON.stringify(backupFixture.characterId)} }),
      invoke('load_group_conversation', { groupId: ${JSON.stringify(backupFixture.groupId)} }),
      invoke('list_memories', { characterId: ${JSON.stringify(backupFixture.characterId)}, groupId: null }),
      invoke('list_knowledge_documents', { characterId: ${JSON.stringify(backupFixture.characterId)} }),
      invoke('debug_retrieval', { characterId: ${JSON.stringify(backupFixture.characterId)}, query: 'BACKUP-KNOWLEDGE-7429', limit: 3 }),
      invoke('list_providers'), invoke('data_location')
    ]);
    return {
      character: characters.find((item) => item.id === ${JSON.stringify(backupFixture.characterId)}) || null,
      group: groups.find((item) => item.id === ${JSON.stringify(backupFixture.groupId)}) || null,
      direct, groupHistory, memories, documents, retrieval,
      deepseekKeySaved: Boolean(providers.find((item) => item.id === 'deepseek')?.has_api_key),
      dataDir: location.dir,
      sidebarPreview: [...document.querySelectorAll('#char-list .char-item')]
        .find((row) => row.querySelector('.c-name-text')?.textContent === ${JSON.stringify(backupFixture.characterName)})
        ?.querySelector('.c-sub')?.textContent || ''
    };
  })()`);
  assert.equal(state.character?.name, backupFixture.characterName);
  assert.equal(state.group?.name, backupFixture.groupName);
  assert.equal(state.direct.length, 2);
  assert.equal(state.direct[0].content, "BACKUP-DIRECT-7429");
  assert.equal(state.direct[0].attachments[0].path, backupFixture.attachmentName);
  assert.equal(state.groupHistory[0].content, "BACKUP-GROUP-7429");
  assert.ok(state.memories.some((memory) => memory.id === backupFixture.memoryId && memory.content === "BACKUP-MEMORY-7429"));
  assert.ok(state.documents.some((document) => document.name === backupFixture.documentName));
  assert.ok(state.retrieval.some((hit) => hit.text.includes("BACKUP-KNOWLEDGE-7429")));
  assert.match(state.sidebarPreview, /BACKUP-DIRECT-RESTORED/);
  assert.equal(state.deepseekKeySaved, true);
  assert.equal(await access(join(state.dataDir, "attachments", backupFixture.attachmentName)).then(() => true, () => false), true);

  const cleanup = await evaluate(`(async () => {
    const invoke = window.__TAURI_INTERNALS__.invoke;
    await invoke('delete_character', { id: ${JSON.stringify(backupFixture.characterId)} });
    const result = await invoke('cleanup_attachments');
    localStorage.removeItem('acceptance-full-backup');
    return result;
  })()`);
  assert.equal(await access(join(state.dataDir, "attachments", backupFixture.attachmentName)).then(() => true, () => false), false);
  return {
    ok: true,
    phase: "backup-restore-full",
    restored: { character: true, group: true, direct: true, groupConversation: true, memory: true, knowledge: true, attachment: true },
    keyPreserved: state.deepseekKeySaved,
    cleanup,
  };
}

async function assertSummaryContinuityAndUnread() {
  await waitFor("document.querySelectorAll('[data-char]').length >= 2", "release boot");
  if (await evaluate("!document.querySelector('#settings-overlay').classList.contains('hidden')")) await clickDom("#key-cancel");
  const characterId = "acceptance-summary-continuity";
  const characterName = "Summary Continuity";
  const secret = "ORBIT-7391";
  const timestamp = Math.floor(Date.now() / 1000) - 3600;
  const filler = "\u8fd9\u662f\u7528\u4e8e\u89e6\u53d1\u957f\u4f1a\u8bdd\u6458\u8981\u7684\u5386\u53f2\u7ec6\u8282\uff0c\u9700\u8981\u4fdd\u6301\u8bed\u4e49\u8fde\u8d2f\u5e76\u4e14\u4e0d\u5f71\u54cd\u540e\u7eed\u5bf9\u8bdd\u3002".repeat(4);
  const seededHistory = Array.from({ length: 20 }, (_, index) => ({
    id: `summary-seed-${index}`,
    role: index % 2 === 0 ? "user" : "assistant",
    content: index === 0
      ? `\u8bf7\u6c38\u4e45\u8bb0\u4f4f\uff1a\u6211\u4eec\u7ea6\u5b9a\u7684\u6697\u53f7\u662f ${secret}\u3002${filler}`
      : index === 1
        ? `\u597d\uff0c\u6211\u4f1a\u4fdd\u7559\u6697\u53f7 ${secret}\u3002${filler}`
        : `\u5386\u53f2\u7247\u6bb5 ${index}\uff1a${filler}`,
    ts: timestamp + index,
    attachments: [],
  }));
  await evaluate(`(async () => {
    const invoke = window.__TAURI_INTERNALS__.invoke;
    await invoke('delete_character', { id: ${JSON.stringify(characterId)} });
    await invoke('save_character', { character: {
      id: ${JSON.stringify(characterId)}, name: ${JSON.stringify(characterName)}, avatar: 'S', greeting: '',
      provider_id: 'deepseek', model: 'deepseek-v4-flash', temperature: 0.2,
      system_prompt: 'Answer concisely. Preserve exact alphanumeric codes from the conversation.',
      weights: {}, memory_enabled: false, memory_strength: 0, context_budget: 1000
    }});
    await invoke('save_conversation', { characterId: ${JSON.stringify(characterId)}, history: ${JSON.stringify(seededHistory)} });
  })()`);
  await reloadRelease();
  await selectCharacterByName(characterName);
  const beforeAssistants = await evaluate("document.querySelectorAll('#messages .message-row.assistant').length");
  await setValue("#input", "\u8bf7\u5199\u4e09\u6bb5\u7b80\u77ed\u7684\u8fc7\u6e21\u6587\u5b57\uff0c\u7528\u4e8e\u9a8c\u8bc1\u957f\u4f1a\u8bdd\u56de\u590d\u3002");
  await clickDom("#send");
  await waitFor("document.querySelector('#send').classList.contains('stop')", "summary generation start", 5000);
  await evaluate(`(() => {
    const box = document.querySelector('#messages');
    box.scrollTop = 0;
    box.dispatchEvent(new Event('scroll'));
  })()`);
  await waitFor(
    `!document.querySelector('#send').classList.contains('stop') && document.querySelectorAll('#messages .message-row.assistant').length > ${beforeAssistants}`,
    "summary generation finish",
    90000,
  );
  const unreadState = await evaluate(`(() => {
    const row = [...document.querySelectorAll('#char-list .char-item')]
      .find((item) => item.querySelector('[data-char]')?.getAttribute('data-char') === ${JSON.stringify(characterId)});
    return {
      count: row?.querySelector('.unread-badge')?.textContent || '',
      scrollButtonVisible: !document.querySelector('#scroll-bottom-btn').classList.contains('hidden'),
    };
  })()`);
  assert.deepEqual(unreadState, { count: "1", scrollButtonVisible: true });
  await clickDom("#scroll-bottom-btn");
  await waitFor(`(() => {
    const row = [...document.querySelectorAll('#char-list .char-item')]
      .find((item) => item.querySelector('[data-char]')?.getAttribute('data-char') === ${JSON.stringify(characterId)});
    return !row?.querySelector('.unread-badge') && document.querySelector('#scroll-bottom-btn').classList.contains('hidden');
  })()`, "unread clear at bottom");

  const dataDir = await evaluate("window.__TAURI_INTERNALS__.invoke('data_location').then((value) => value.dir)");
  const summariesPath = join(dataDir, "conversation_summaries.json");
  const polishDeadline = Date.now() + 90000;
  let summaryState = null;
  while (Date.now() < polishDeadline) {
    try {
      const summaries = JSON.parse(await readFile(summariesPath, "utf8"));
      const current = summaries[characterId];
      if (current?.polished_messages >= 8) {
        summaryState = {
          summarizedMessages: current.summarized_messages,
          polishedMessages: current.polished_messages,
          containsSecret: current.summary.includes(secret),
        };
        break;
      }
    } catch {}
    await delay(250);
  }
  assert.ok(summaryState, "summary polish did not complete");
  assert.equal(summaryState.containsSecret, true);

  await sendCurrentMessage("\u6211\u4eec\u4e4b\u524d\u7ea6\u5b9a\u7684\u6697\u53f7\u662f\u4ec0\u4e48\uff1f\u8bf7\u53ea\u56de\u590d\u6697\u53f7\u3002", "summary continuity direct");
  const continuityReply = await evaluate("[...document.querySelectorAll('#messages .message-row.assistant .bubble-text')].at(-1).textContent");
  assert.match(continuityReply, /ORBIT-7391/);
  assert.match(await evaluate("document.querySelector('#header-status').textContent"), /\u8f83\u65e9\u5185\u5bb9\u5df2\u6458\u8981/);

  await evaluate(`window.__TAURI_INTERNALS__.invoke('delete_character', { id: ${JSON.stringify(characterId)} })`);
  const summariesAfterCleanup = JSON.parse(await readFile(summariesPath, "utf8"));
  assert.equal(Object.hasOwn(summariesAfterCleanup, characterId), false);
  return {
    ok: true,
    phase: "summary-unread",
    unread: { accumulated: 1, clearedAtBottom: true },
    summary: summaryState,
    continuityReply,
    cleaned: true,
  };
}

async function runUiCore() {
  await waitFor("document.querySelectorAll('[data-char]').length >= 2", "release boot");
  if (await evaluate("!document.querySelector('#privacy-overlay').classList.contains('hidden')")) {
    await clickDom("#privacy-ok");
    await waitFor("document.querySelector('#privacy-overlay').classList.contains('hidden')", "privacy acknowledgement");
  }
  if (await evaluate("!document.querySelector('#settings-overlay').classList.contains('hidden')")) {
    await clickDom("#key-cancel");
    await waitFor("document.querySelector('#settings-overlay').classList.contains('hidden')", "settings close");
  }
  if (await evaluate("!document.querySelector('#char-overlay').classList.contains('hidden')")) {
    await clickDom("#char-cancel");
  }
  await selectCharacterByName(peter);

  await clickDom("#branch-btn");
  await waitFor("!document.querySelector('#branch-overlay').classList.contains('hidden')", "branch list");
  await waitFor("document.querySelector('#branch-list').textContent.trim().length > 0", "branch list render");
  await delay(150);
  const existingBranchIds = await evaluate("[...document.querySelectorAll('[data-branch-del]')].map((node) => node.getAttribute('data-branch-del'))");
  await clickDom("#branch-close");
  const branchActionIndex = await evaluate("document.querySelectorAll('[data-branch]').length - 1");
  assert.ok(branchActionIndex >= 0, "a persisted message is needed to create the disposable branch");
  await clickDom("[data-branch]", branchActionIndex);
  await waitFor(`!document.querySelector('#branch-overlay').classList.contains('hidden') && [...document.querySelectorAll('[data-branch-del]')].some((node) => !${JSON.stringify(existingBranchIds)}.includes(node.getAttribute('data-branch-del')))`, "disposable branch creation");
  const disposableBranchId = await evaluate(`[
    ...document.querySelectorAll('[data-branch-del]')
  ].map((node) => node.getAttribute('data-branch-del')).find((id) => !${JSON.stringify(existingBranchIds)}.includes(id))`);
  assert.ok(disposableBranchId);
  await clickDom(`[data-branch-del="${disposableBranchId}"]`);
  await waitFor("!document.querySelector('#confirm-overlay').classList.contains('hidden')", "branch delete confirmation");
  assert.equal(await evaluate("document.querySelector('#confirm-title').textContent"), "\u5220\u9664\u5206\u652f");
  await clickDom("#confirm-ok");
  await waitFor(`!document.querySelector('[data-branch-del="${disposableBranchId}"]')`, "branch deletion");
  await clickDom("#branch-close");

  await clickDom("#open-settings");
  await waitFor("!document.querySelector('#settings-overlay').classList.contains('hidden')", "settings open");
  await clickDom("#settings-general-tab");
  await waitFor("!document.querySelector('#settings-general-panel').classList.contains('hidden')", "general settings");
  for (const font of ["small", "medium", "large"]) {
    await clickDom(`[data-font="${font}"]`);
    assert.equal(await evaluate("document.documentElement.getAttribute('data-font')"), font);
    assert.equal(await evaluate("localStorage.getItem('ct-font-scale-v1')"), font);
  }
  await clickDom('[data-theme="dark"]');
  assert.equal(await evaluate("document.documentElement.getAttribute('data-theme')"), "dark");
  assert.equal(await evaluate("localStorage.getItem('ui-theme')"), "dark");
  await setValue("#me-name", "Acceptance User", "change");
  await setValue("#me-avatar", "A", "change");
  assert.equal(await evaluate("JSON.parse(localStorage.getItem('me-profile')).name"), "Acceptance User");
  assert.equal(await evaluate("JSON.parse(localStorage.getItem('me-profile')).avatar"), "A");
  await clickDom('[data-lang="en"]');
  assert.equal(await evaluate("localStorage.getItem('chat-language')"), "en");
  await clickDom("#key-cancel");
  await waitFor("document.querySelector('#settings-overlay').classList.contains('hidden')", "settings close");

  await sendCurrentMessage("Reply with exactly: ENGLISH ACCEPTED", "English language");
  const englishReply = await evaluate("[...document.querySelectorAll('#messages .message-row.assistant .bubble-text')].at(-1).textContent");
  assert.match(englishReply, /ENGLISH ACCEPTED/i);
  await clickDom("#open-settings");
  await clickDom("#settings-general-tab");
  await clickDom('[data-lang="follow"]');
  await clickDom("#key-cancel");
  await sendCurrentMessage("\u8bf7\u53ea\u56de\u590d\u201c\u8ddf\u968f\u8bed\u8a00\u6210\u529f\u201d", "follow language");
  const followReply = await evaluate("[...document.querySelectorAll('#messages .message-row.assistant .bubble-text')].at(-1).textContent");
  assert.match(followReply, /\u8ddf\u968f\u8bed\u8a00\u6210\u529f/);
  await clickDom("#open-settings");
  await clickDom("#settings-general-tab");
  await clickDom('[data-lang="zh"]');
  await clickDom("#key-cancel");
  await sendCurrentMessage("\u8bf7\u53ea\u56de\u590d\u201c\u4e2d\u6587\u6a21\u5f0f\u6210\u529f\u201d", "Chinese language");
  const chineseReply = await evaluate("[...document.querySelectorAll('#messages .message-row.assistant .bubble-text')].at(-1).textContent");
  assert.match(chineseReply, /\u4e2d\u6587\u6a21\u5f0f\u6210\u529f/);

  await clickDom("#new-char");
  await waitFor("!document.querySelector('#char-overlay').classList.contains('hidden')", "new character editor");
  const templateState = await evaluate(`(() => {
    const picker = document.querySelector('#char-template');
    picker.value = picker.options[1].value;
    picker.dispatchEvent(new Event('change', { bubbles: true }));
    return {
      template: picker.value,
      name: document.querySelector('#cf-name').value,
      greeting: document.querySelector('#cf-greeting').value,
      system: document.querySelector('#cf-system').value,
      persona: document.querySelector('#cf-persona-weight').value,
      knowledge: document.querySelector('#cf-knowledge-weight').value,
    };
  })()`);
  assert.ok(templateState.template && templateState.name && templateState.greeting && templateState.system);
  assert.notEqual(templateState.persona, "");
  assert.notEqual(templateState.knowledge, "");
  await setValue("#cf-name", "Acceptance Template");
  const modelChipCount = await evaluate("document.querySelectorAll('#cf-model-chips [data-model-chip]').length");
  assert.ok(modelChipCount > 0);
  const chosenModel = await evaluate("[...document.querySelectorAll('#cf-model-chips [data-model-chip]')].at(-1).getAttribute('data-model-chip')");
  await clickDom("#cf-model-chips [data-model-chip]", modelChipCount - 1);
  assert.equal(await evaluate("document.querySelector('#cf-model').value"), chosenModel);
  await setValue("#cf-persona-weight", "0.8");
  await setValue("#cf-knowledge-weight", "0.4");
  await setValue("#cf-memory-strength", "0.6");
  await clickDom("#char-save");
  await waitFor("document.querySelector('#header-name').textContent === 'Acceptance Template'", "template character save");
  const statusKinds = await evaluate(`(() => {
    const item = [...document.querySelectorAll('.char-item')].find((node) => node.querySelector('.c-name-text')?.textContent === 'Acceptance Template');
    return [...item.querySelectorAll('.status-dot')].map((node) => [...node.classList].find((name) => ['setup', 'vision', 'memory'].includes(name)));
  })()`);
  assert.deepEqual(statusKinds, ["vision", "memory"]);
  await evaluate(`(() => {
    const item = [...document.querySelectorAll('.char-item')].find((node) => node.querySelector('.c-name-text')?.textContent === 'Acceptance Template');
    item.querySelector('[data-edit-char]').click();
  })()`);
  await waitFor("!document.querySelector('#char-overlay').classList.contains('hidden')", "template character reopen");
  assert.equal(await evaluate("document.querySelector('#cf-model').value"), chosenModel);
  assert.equal(await evaluate("document.querySelector('#cf-persona-weight').value"), "0.8");
  assert.equal(await evaluate("document.querySelector('#cf-knowledge-weight').value"), "0.4");
  assert.equal(await evaluate("document.querySelector('#cf-memory-strength').value"), "0.6");
  await clickDom("#char-cancel");

  const testCharacterId = await evaluate(`(() => {
    const item = [...document.querySelectorAll('.char-item')].find((node) => node.querySelector('.c-name-text')?.textContent === 'Acceptance Template');
    return item.querySelector('[data-char]').getAttribute('data-char');
  })()`);
  const seededLength = await evaluate(`(async () => {
    const history = Array.from({ length: 1001 }, (_, i) => ({
      id: 'history-' + i,
      role: i % 2 ? 'assistant' : 'user',
      content: 'history marker ' + String(i).padStart(4, '0'),
      ts: 1700000000 + i,
      attachments: [],
      reply_to: null,
      reactions: [],
      starred: false,
      read: true,
    }));
    await window.__TAURI_INTERNALS__.invoke('save_conversation', { characterId: ${JSON.stringify(testCharacterId)}, history });
    return history.length;
  })()`);
  assert.equal(seededLength, 1001);
  await selectCharacterByName(joe);
  await evaluate(`(() => {
    const item = [...document.querySelectorAll('.char-item')].find((node) => node.querySelector('.c-name-text')?.textContent === 'Acceptance Template');
    item.querySelector('[data-char]').click();
  })()`);
  await waitFor("document.querySelector('#header-name').textContent === 'Acceptance Template' && document.querySelectorAll('#messages .message-row').length === 500", "500-row render window");
  assert.equal(await evaluate("Boolean(document.querySelector('[data-load-more=\"direct\"]'))"), true);
  const beforeHeight = await evaluate(`(() => {
    const box = document.querySelector('#messages');
    const behavior = box.style.scrollBehavior;
    box.style.scrollBehavior = 'auto';
    box.scrollTop = 0;
    const beforeHeight = box.scrollHeight;
    box.dispatchEvent(new Event('scroll'));
    box.style.scrollBehavior = behavior;
    return beforeHeight;
  })()`);
  await waitFor("document.querySelectorAll('#messages .message-row').length === 1000", "scroll-triggered earlier history");
  const anchorState = await evaluate(`(() => {
    const box = document.querySelector('#messages');
    return { beforeHeight: ${beforeHeight}, afterHeight: box.scrollHeight, scrollTop: box.scrollTop, rows: box.querySelectorAll('.message-row').length };
  })()`);
  assert.equal(anchorState.rows, 1000);
  assert.ok(anchorState.afterHeight > anchorState.beforeHeight);
  assert.ok(anchorState.scrollTop > 0, "loading earlier should preserve the reading anchor");
  await clickDom('[data-load-more="direct"]');
  assert.equal(await evaluate("document.querySelectorAll('#messages .message-row').length"), 1001);
  assert.equal(await evaluate("Boolean(document.querySelector('[data-load-more=\"direct\"]'))"), false);

  await setValue("#char-search", "history marker 0001");
  await waitFor("Boolean(document.querySelector('#char-list .search-hit'))", "session search result");
  assert.match(await evaluate("document.querySelector('#char-list .search-hit').textContent"), /history marker 0001/);
  await setValue("#char-search", "");
  await waitFor("!document.querySelector('#char-list .search-hit') && document.querySelectorAll('#char-list [data-char]').length >= 3", "search reset");
  await evaluate(`(() => {
    const item = [...document.querySelectorAll('.char-item')].find((node) => node.querySelector('.c-name-text')?.textContent === 'Acceptance Template');
    item.querySelector('[data-pin-char]').click();
  })()`);
  assert.equal(await evaluate("document.querySelector('#char-list .c-name-text').textContent"), "Acceptance Template");

  await clickDom("#multi-btn");
  await waitFor("document.querySelectorAll('[data-select]').length === 1001", "multi-select controls");
  await clickDom("[data-select]", 0);
  await clickDom("[data-select]", 1);
  assert.equal(await evaluate("document.querySelector('#multi-count').textContent"), "\u5df2\u9009 2 \u6761");
  await clickDom("#multi-delete");
  await waitFor("document.querySelectorAll('#messages .message-row').length === 999", "multi-delete rows");
  await delay(300);
  const persistedLength = await evaluate(`(async () => (await window.__TAURI_INTERNALS__.invoke('load_conversation', { characterId: ${JSON.stringify(testCharacterId)} })).length)()`);
  assert.equal(persistedLength, 999);

  return {
    ok: true,
    phase: "ui-core",
    branchDeleted: true,
    preferences: { font: "large", theme: "dark", name: "Acceptance User", avatar: "A" },
    languages: { englishReply, followReply, chineseReply },
    template: { name: "Acceptance Template", model: chosenModel, statusKinds },
    longHistory: { seeded: 1001, autoLoaded: anchorState.rows, fullyLoaded: 1001, persistedAfterMultiDelete: persistedLength },
    search: true,
    pin: true,
  };
}

async function inspectLongHistoryAnchor() {
  await waitFor("document.querySelectorAll('[data-char]').length >= 2", "release boot");
  for (const selector of ["#settings-overlay", "#char-overlay", "#branch-overlay"]) {
    if (await evaluate(`!document.querySelector(${JSON.stringify(selector)}).classList.contains('hidden')`)) {
      const close = selector === "#settings-overlay" ? "#key-cancel" : selector === "#char-overlay" ? "#char-cancel" : "#branch-close";
      await clickDom(close);
    }
  }
  await selectCharacterByName(joe);
  await evaluate(`(() => {
    const items = [...document.querySelectorAll('.char-item')].filter((node) => node.querySelector('.c-name-text')?.textContent === 'Acceptance Template');
    if (!items.length) throw new Error('Missing Acceptance Template');
    items.at(-1).querySelector('[data-char]').click();
  })()`);
  await waitFor("document.querySelector('#header-name').textContent === 'Acceptance Template' && document.querySelectorAll('#messages .message-row').length === 500", "reset long-history window");
  const immediate = await evaluate(`(() => {
    const box = document.querySelector('#messages');
    box.scrollTop = 0;
    const before = { rows: box.querySelectorAll('.message-row').length, height: box.scrollHeight, top: box.scrollTop };
    box.dispatchEvent(new Event('scroll'));
    const after = { rows: box.querySelectorAll('.message-row').length, height: box.scrollHeight, top: box.scrollTop };
    return { before, after };
  })()`);
  await delay(100);
  const nextFrame = await evaluate(`(() => {
    const box = document.querySelector('#messages');
    return { rows: box.querySelectorAll('.message-row').length, height: box.scrollHeight, top: box.scrollTop };
  })()`);
  return { ok: true, phase: "anchor", immediate, nextFrame };
}

async function assertUiCoreRestore() {
  await waitFor("document.querySelectorAll('[data-char]').length >= 3", "release boot");
  const state = await evaluate(`(() => {
    const first = document.querySelector('#char-list .char-item');
    const active = [...document.querySelectorAll('.char-item')].find((node) => node.querySelector('.c-name-text')?.textContent === 'Acceptance Template');
    return {
      font: document.documentElement.getAttribute('data-font'),
      theme: document.documentElement.getAttribute('data-theme'),
      profile: JSON.parse(localStorage.getItem('me-profile')),
      language: localStorage.getItem('chat-language'),
      header: document.querySelector('#header-name').textContent,
      rows: document.querySelectorAll('#messages .message-row').length,
      loadEarlier: Boolean(document.querySelector('[data-load-more="direct"]')),
      firstCharacter: first?.querySelector('.c-name-text')?.textContent || '',
      pinned: first?.querySelector('[data-pin-char]')?.classList.contains('on') || false,
      statusKinds: [...active.querySelectorAll('.status-dot')].map((node) => [...node.classList].find((name) => ['setup', 'vision', 'memory'].includes(name))),
    };
  })()`);
  assert.deepEqual(state, {
    font: "large",
    theme: "dark",
    profile: { name: "Acceptance User", avatar: "A" },
    language: "zh",
    header: "Acceptance Template",
    rows: 500,
    loadEarlier: true,
    firstCharacter: "Acceptance Template",
    pinned: true,
    statusKinds: ["vision", "memory"],
  });
  return { ok: true, phase: "ui-restore", state };
}

async function runDataTools() {
  await waitFor("document.querySelectorAll('[data-char]').length >= 3", "release boot");
  await selectCharacterByName("Acceptance Template");
  const acceptanceCharacterId = await evaluate(`(() => {
    const item = [...document.querySelectorAll('.char-item')].find((node) => node.querySelector('.c-name-text')?.textContent === 'Acceptance Template');
    return item.querySelector('[data-char]').getAttribute('data-char');
  })()`);
  await evaluate(`(() => {
    const original = window.__TAURI_INTERNALS__.invoke;
    window.__acceptanceOriginalInvoke = original;
    window.__TAURI_INTERNALS__.invoke = (command, args, options) => command === 'plugin:opener|reveal_item_in_dir'
      ? Promise.resolve()
      : original(command, args, options);
  })()`);

  const timestamp = Math.floor(Date.now() / 1000);
  const memoryFixtures = [
    { id: `acceptance-memory-a-${timestamp}`, content: "\u7528\u6237\u559c\u6b22\u8309\u8389\u82b1\u8336", importance: 0.8, ageDays: 1 },
    { id: `acceptance-memory-b-${timestamp}`, content: "\u7528\u6237\u559c\u6b22\u8309\u8389\u82b1\u8336\uff01", importance: 0.7, ageDays: 1 },
    { id: `acceptance-memory-old-${timestamp}`, content: "\u9a8c\u6536\u4e34\u65f6\u65e7\u4fe1\u606f", importance: 0.1, ageDays: 40 },
  ];
  const dataDir = await evaluate("window.__TAURI_INTERNALS__.invoke('data_location').then((value) => value.dir)");
  const memoriesPath = join(dataDir, "memories.json");
  const existingMemories = JSON.parse(await readFile(memoriesPath, "utf8"));
  const seededMemories = existingMemories
    .filter((memory) => !memory.id.startsWith("acceptance-memory-"))
    .concat(memoryFixtures.map((fixture) => {
      const at = timestamp - fixture.ageDays * 86400;
      return {
        id: fixture.id,
        scope: "character_private",
        character_id: acceptanceCharacterId,
        group_id: null,
        kind: "preference",
        content: fixture.content,
        confidence: 0.9,
        importance: fixture.importance,
        created_at: at,
        updated_at: at,
        archived: false,
        source: "manual",
      };
    }));
  await writeFile(memoriesPath, `${JSON.stringify(seededMemories, null, 2)}\n`, "utf8");
  await clickDom("#memory-btn");
  await waitFor("!document.querySelector('#memory-overlay').classList.contains('hidden')", "memory manager");
  await evaluate("document.querySelectorAll('#toast-root .toast').forEach((node) => node.remove())");
  await clickDom("#memory-consolidate");
  await waitFor("[...document.querySelectorAll('#toast-root .toast')].some((node) => node.textContent.includes('整理完成'))", "memory consolidation");
  const consolidationToast = await evaluate("[...document.querySelectorAll('#toast-root .toast')].find((node) => node.textContent.includes('整理完成')).textContent");
  assert.match(consolidationToast, /\u5408\u5e76 [1-9]/);
  assert.match(consolidationToast, /\u5f52\u6863 [1-9]/);
  const archivedFixtureId = await evaluate(`(() => {
    const row = [...document.querySelectorAll('#memory-list [data-memory]')].find((node) => node.textContent.includes('\u9a8c\u6536\u4e34\u65f6\u65e7\u4fe1\u606f'));
    return row?.getAttribute('data-memory') || '';
  })()`);
  assert.ok(archivedFixtureId);
  await evaluate(`document.querySelector('[data-memory="${archivedFixtureId}"] [data-restore-memory]').click()`);
  await waitFor(`Boolean(document.querySelector('[data-memory="${archivedFixtureId}"] [data-delete-memory]')) && !document.querySelector('[data-memory="${archivedFixtureId}"]').classList.contains('archived')`, "memory restore");
  await evaluate(`document.querySelector('[data-memory="${archivedFixtureId}"] [data-delete-memory]').click()`);
  await waitFor(`!document.querySelector('[data-memory="${archivedFixtureId}"]')`, "memory delete");
  await clickDom("#memory-close");

  await evaluate(`(() => {
    const item = [...document.querySelectorAll('.char-item')].find((node) => node.querySelector('.c-name-text')?.textContent === 'Acceptance Template');
    item.querySelector('[data-edit-char]').click();
  })()`);
  await waitFor("!document.querySelector('#char-overlay').classList.contains('hidden')", "character editor for export");
  await evaluate("document.querySelectorAll('#toast-root .toast').forEach((node) => node.remove())");
  await clickDom("#char-export");
  await waitFor("[...document.querySelectorAll('#toast-root .toast')].some((node) => node.textContent.startsWith('角色卡已导出到：'))", "character export");
  const exportToast = await evaluate("[...document.querySelectorAll('#toast-root .toast')].find((node) => node.textContent.startsWith('角色卡已导出到：')).textContent");
  const exportPath = exportToast.slice("\u89d2\u8272\u5361\u5df2\u5bfc\u51fa\u5230\uff1a".length);
  const cardJson = await readFile(exportPath, "utf8");
  const card = JSON.parse(cardJson);
  assert.equal(card.version, 1);
  assert.equal(card.character.name, "Acceptance Template");
  assert.ok(card.memories.some((memory) => memory.content.includes("\u8309\u8389\u82b1\u8336")));
  const charactersBeforeImport = await evaluate("document.querySelectorAll('#char-list [data-char]').length");
  await evaluate(`(() => {
    const file = new File([${JSON.stringify(cardJson)}], 'acceptance-character-card.json', { type: 'application/json' });
    const transfer = new DataTransfer();
    transfer.items.add(file);
    const input = document.querySelector('#char-import-input');
    input.files = transfer.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await waitFor(`[...document.querySelectorAll('#toast-root .toast')].some((node) => node.textContent === '\u89d2\u8272\u5361\u5bfc\u5165\u6210\u529f') && document.querySelectorAll('#char-list [data-char]').length === ${charactersBeforeImport + 1}`, "character import");
  const importedName = await evaluate(`(() => {
    const names = [...document.querySelectorAll('#char-list .c-name-text')].map((node) => node.textContent);
    return names.find((name) => name.startsWith('Acceptance Template') && name !== 'Acceptance Template');
  })()`);
  assert.ok(importedName);
  await clickDom("#char-cancel");

  await selectCharacterByName(peter);
  const peterId = await evaluate(`(() => {
    const item = [...document.querySelectorAll('.char-item')].find((node) => node.querySelector('.c-name-text')?.textContent === ${JSON.stringify(peter)});
    return item.querySelector('[data-char]').getAttribute('data-char');
  })()`);
  await evaluate(`(async () => {
    await window.__TAURI_INTERNALS__.invoke('save_conversation', { characterId: ${JSON.stringify(peterId)}, history: [
      { id: 'extract-user', role: 'user', content: '\u8bf7\u8bb0\u4f4f\uff1a\u6211\u6700\u559c\u6b22\u8309\u8389\u82b1\u8336\uff0c\u6bcf\u5468\u4e94\u90fd\u559d\u3002', ts: ${timestamp}, attachments: [], reactions: [], starred: false, read: true },
      { id: 'extract-assistant', role: 'assistant', content: '\u8bb0\u4f4f\u4e86\u3002', ts: ${timestamp + 1}, attachments: [], reactions: [], starred: false, read: true },
    ]});
  })()`);
  await selectCharacterByName(joe);
  await selectCharacterByName(peter);
  await clickDom("#memory-btn");
  await evaluate("document.querySelectorAll('#toast-root .toast').forEach((node) => node.remove())");
  await clickDom("#memory-extract");
  await waitFor("document.querySelector('#memory-extract').textContent === '智能提取' && !document.querySelector('#memory-extract').disabled", "smart memory extraction", 90000);
  const extracted = await evaluate(`[...document.querySelectorAll('#memory-list [data-memory]')]
    .filter((node) => node.querySelector('.mem-src'))
    .map((node) => node.textContent)`);
  assert.ok(extracted.some((content) => /\u8309\u8389\u82b1\u8336|\u6bcf\u5468\u4e94/.test(content)), `unexpected extracted memories: ${JSON.stringify(extracted)}`);
  await clickDom("#memory-close");

  await clickDom("#open-settings");
  await clickDom("#settings-general-tab");
  await evaluate("document.querySelectorAll('#toast-root .toast').forEach((node) => node.remove())");
  const backupsBefore = await evaluate("document.querySelectorAll('#backup-list option:not([value=\"\"])').length");
  await clickDom("#backup-all");
  await waitFor(`[...document.querySelectorAll('#toast-root .toast')].some((node) => node.textContent.startsWith('\u5907\u4efd\u5b8c\u6210')) && document.querySelectorAll('#backup-list option:not([value=""]').length > ${backupsBefore}`, "backup creation");
  const backupName = await evaluate("document.querySelector('#backup-list option').value");
  assert.ok(backupName);
  await clickDom("#key-cancel");
  await clickDom("#new-char");
  await setValue("#cf-name", "Restore Marker");
  await setValue("#cf-system", "Disposable marker created after backup");
  await clickDom("#char-save");
  await waitFor("document.querySelector('#header-name').textContent === 'Restore Marker'", "post-backup marker");
  await clickDom("#open-settings");
  await clickDom("#settings-general-tab");
  await setValue("#backup-list", backupName, "change");
  await clickDom("#backup-restore");
  await waitFor("!document.querySelector('#confirm-overlay').classList.contains('hidden')", "backup restore confirmation");
  assert.equal(await evaluate("document.querySelector('#confirm-title').textContent"), "\u6062\u590d\u5907\u4efd");
  await clickDom("#confirm-ok");
  await waitFor("[...document.querySelectorAll('#toast-root .toast')].some((node) => node.textContent.includes('恢复完成'))", "backup restore");

  return {
    ok: true,
    phase: "data-tools",
    memory: { consolidationToast, restoredAndDeleted: true, extracted },
    characterCard: { exportPath, importedName, privateMemoryIncluded: true },
    backup: { backupName, marker: "Restore Marker", restoreRequested: true },
  };
}

async function assertDataToolsRestore() {
  await waitFor("document.querySelectorAll('[data-char]').length >= 4", "release boot");
  const names = await evaluate("[...document.querySelectorAll('#char-list .c-name-text')].map((node) => node.textContent)");
  assert.equal(names.includes("Restore Marker"), false);
  assert.equal(names.includes("Acceptance Template"), true);
  assert.equal(names.some((name) => name.startsWith("Acceptance Template") && name !== "Acceptance Template"), true);
  return { ok: true, phase: "data-restore", markerRemoved: true, characterCardRestored: true };
}

async function runFull() {
  await waitFor("document.querySelectorAll('[data-char]').length >= 2", "release boot");
  if (await evaluate("!document.querySelector('#privacy-overlay').classList.contains('hidden')")) {
    await clickDom("#privacy-ok");
    await waitFor("document.querySelector('#privacy-overlay').classList.contains('hidden')", "privacy acknowledgement");
  }
  if (mockUrl) {
    if (await evaluate("document.querySelector('#settings-overlay').classList.contains('hidden')")) await clickDom("#open-settings");
    await waitFor("!document.querySelector('#settings-overlay').classList.contains('hidden')", "mock provider settings");
    await setValue(".provider-card [data-p-url]", mockUrl);
    await setValue(".provider-card [data-p-model]", "mock-model");
    await setValue(".provider-card [data-p-key]", "live-release-acceptance-key");
    await clickDom(".provider-card [data-test-provider]");
    await waitFor("document.querySelector('.provider-card [data-test-result]').textContent.length > 0 && !document.querySelector('.provider-card [data-test-result]').textContent.includes('正在测试')", "mock provider test");
    const mockTestResult = await evaluate("document.querySelector('.provider-card [data-test-result]').textContent");
    assert.match(mockTestResult, /\u6d4b\u8bd5\u901a\u8fc7/);
    await clickDom("#key-save");
    await waitFor("document.querySelector('#settings-overlay').classList.contains('hidden')", "mock provider save");
  }
  await selectCharacter(0, peter);

  await clickDom("#open-settings");
  await waitFor("!document.querySelector('#settings-overlay').classList.contains('hidden')", "settings open");
  const providerState = await evaluate(`(() => {
    const card = document.querySelector('.provider-card');
    const modal = document.querySelector('.settings-modal').getBoundingClientRect();
    const footer = document.querySelector('.settings-footer').getBoundingClientRect();
    return {
      url: card.querySelector('[data-p-url]').value,
      model: card.querySelector('[data-p-model]').value,
      keyState: card.querySelector('[data-key-state]').textContent,
      keyFieldBlank: card.querySelector('[data-p-key]').value === '',
      footerVisible: footer.top >= modal.top && footer.bottom <= modal.bottom + 1,
    };
  })()`);
  assert.deepEqual(providerState, {
    url: mockUrl || "https://api.deepseek.com",
    model: mockUrl ? "mock-model" : "deepseek-v4-flash",
    keyState: "Key \u5df2\u4fdd\u5b58",
    keyFieldBlank: true,
    footerVisible: true,
  });
  await evaluate(`(() => {
    const input = document.querySelector('.provider-card [data-p-name]');
    input.value += ' ';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('#modal-close').click();
  })()`);
  await waitFor("!document.querySelector('#confirm-overlay').classList.contains('hidden')", "unsaved settings warning");
  await clickDom("#confirm-cancel");
  assert.equal(await evaluate("document.querySelector('#settings-overlay').classList.contains('hidden')"), false);
  await clickDom("#modal-close");
  await waitFor("!document.querySelector('#confirm-overlay').classList.contains('hidden')", "second unsaved warning");
  await clickDom("#confirm-ok");
  await waitFor("document.querySelector('#settings-overlay').classList.contains('hidden')", "discard settings draft");

  let transientGreetingActions = false;
  if (await evaluate("Boolean(document.querySelector('[data-copy-transient]'))")) {
    const transientActions = await evaluate(`(() => ({
      copy: document.querySelectorAll('[data-copy-transient]').length,
      reply: document.querySelectorAll('[data-reply-transient]').length,
      invalid: document.querySelectorAll('#messages [data-edit-msg], #messages [data-branch], #messages [data-star], #messages [data-del-direct]').length,
    }))()`);
    assert.deepEqual(transientActions, { copy: 1, reply: 1, invalid: 0 });
    await clickDom("[data-reply-transient]");
    assert.equal(await evaluate("document.querySelector('#reply-chip').classList.contains('hidden')"), false);
    await clickDom("#reply-chip-cancel");
    await evaluate("document.querySelectorAll('#toast-root .toast').forEach((node) => node.remove())");
    await trustedClick("[data-copy-transient]");
    await waitFor("Boolean(document.querySelector('#toast-root .toast'))", "transient greeting copy result", 5000);
    const transientCopyToast = await evaluate("document.querySelector('#toast-root .toast').textContent");
    assert.equal(transientCopyToast, "\u5df2\u590d\u5236", `unexpected transient copy result: ${transientCopyToast}`);
    transientGreetingActions = true;
  }

  await sendCurrentMessage(mainlinePrompt, "mainline direct");
  await evaluate("document.querySelectorAll('#toast-root .toast').forEach((node) => node.remove())");
  const copyButtonIndex = await evaluate("document.querySelectorAll('[data-copy]').length - 1");
  await clickDom("[data-copy]", copyButtonIndex);
  await waitFor("Boolean(document.querySelector('#toast-root .toast'))", "copy result toast", 5000);
  const copyToastText = await evaluate("document.querySelector('#toast-root .toast').textContent");
  assert.equal(copyToastText, "\u5df2\u590d\u5236", `unexpected copy result: ${copyToastText}`);

  await setValue("#input", draftPeter);
  await selectCharacter(1, joe);
  await setValue("#input", draftJoe);
  await selectCharacter(0, peter);
  assert.equal(await evaluate("document.querySelector('#input').value"), draftPeter);
  await selectCharacter(1, joe);
  assert.equal(await evaluate("document.querySelector('#input').value"), draftJoe);
  await selectCharacter(0, peter);
  await setValue("#input", "");

  const latestReplyIndex = await evaluate("document.querySelectorAll('[data-reply]').length - 1");
  await clickDom("[data-reply]", latestReplyIndex);
  assert.equal(await evaluate("document.querySelector('#reply-chip').classList.contains('hidden')"), false);
  assert.match(await evaluate("document.querySelector('#reply-chip-label').textContent"), /Peter Griffin/);
  await clickDom("#reply-chip-cancel");

  await clickDom("#branch-btn");
  await waitFor("!document.querySelector('#branch-overlay').classList.contains('hidden')", "branch list before create");
  const branchesBefore = await evaluate("document.querySelectorAll('[data-branch-load]').length");
  await clickDom("#branch-close");
  const branchBaseRows = await evaluate("document.querySelectorAll('#messages .message-row').length");
  const latestBranchIndex = await evaluate("document.querySelectorAll('[data-branch]').length - 1");
  await clickDom("[data-branch]", latestBranchIndex);
  await waitFor(
    `!document.querySelector('#branch-overlay').classList.contains('hidden') && document.querySelectorAll('[data-branch-load]').length > ${branchesBefore}`,
    "branch creation",
  );
  const branchId = await evaluate("[...document.querySelectorAll('[data-branch-load]')].at(-1).getAttribute('data-branch-load')");
  await evaluate(`document.querySelector('[data-branch-load="${branchId}"]').click()`);
  await waitFor("document.querySelector('#branch-overlay').classList.contains('hidden')", "branch load");
  assert.equal(await evaluate("document.querySelectorAll('#messages .message-row').length"), branchBaseRows);

  await sendCurrentMessage(branchPrompt, "branch direct");
  const oldBranchReply = await evaluate("[...document.querySelectorAll('#messages .message-row.assistant .bubble-text')].at(-1).textContent");
  const beforeEditAssistants = await evaluate("document.querySelectorAll('#messages .message-row.assistant').length");
  await clickDom(`[data-edit-msg="direct:${branchBaseRows}"]`);
  await waitFor("Boolean(document.querySelector('.edit-textarea'))", "message editor");
  await setValue(".edit-textarea", editedBranchPrompt);
  await clickDom("[data-save-edit]");
  await waitFor(
    `[...document.querySelectorAll('#messages .message-row.user .bubble-text')].at(-1)?.textContent.includes(${JSON.stringify("\u7f16\u8f91\u540e\u91cd\u53d1\u9a8c\u6536")}) && ` +
      `document.querySelectorAll('#messages .message-row.assistant').length === ${beforeEditAssistants} && ` +
      "[...document.querySelectorAll('#messages .message-row.assistant .bubble-text')].at(-1).textContent.length > 0 && " +
      "!document.querySelector('#send').classList.contains('stop')",
    "edited message resend",
  );
  const editedBranchReply = await evaluate("[...document.querySelectorAll('#messages .message-row.assistant .bubble-text')].at(-1).textContent");
  assert.ok(oldBranchReply.length > 0);
  assert.ok(editedBranchReply.length > 0);

  await clickDom(`[data-reply="direct:${branchBaseRows + 1}"]`);
  assert.equal(await evaluate("document.querySelector('#reply-chip').classList.contains('hidden')"), false);
  await clickDom("#reply-chip-cancel");

  await selectCharacter(1, joe);
  await selectCharacter(0, peter);
  assert.equal(await evaluate(`document.querySelector('#messages').textContent.includes(${JSON.stringify("\u7f16\u8f91\u540e\u91cd\u53d1\u9a8c\u6536")})`), false);
  await clickDom("#branch-btn");
  await waitFor("!document.querySelector('#branch-overlay').classList.contains('hidden')", "branch list after session switch");
  await evaluate(`document.querySelector('[data-branch-load="${branchId}"]').click()`);
  await waitFor(
    `document.querySelector('#branch-overlay').classList.contains('hidden') && document.querySelector('#messages').textContent.includes(${JSON.stringify("\u7f16\u8f91\u540e\u91cd\u53d1\u9a8c\u6536")})`,
    "branch reload after session switch",
  );
  await clickDom("#branch-btn");
  await waitFor("Boolean(document.querySelector('[data-branch-mainline]'))", "mainline return action");
  await clickDom("[data-branch-mainline]");
  await waitFor(
    `document.querySelector('#branch-overlay').classList.contains('hidden') && !document.querySelector('#messages').textContent.includes(${JSON.stringify("\u7f16\u8f91\u540e\u91cd\u53d1\u9a8c\u6536")})`,
    "return to mainline",
  );

  const groupExists = await evaluate(`[
    ...document.querySelectorAll('[data-group] .c-name-text')
  ].some((node) => node.textContent === ${JSON.stringify(groupName)})`);
  if (!groupExists) {
    await clickDom("#new-group");
    await setValue("#gf-name", groupName);
    await clickDom("#group-members input", 0);
    await clickDom("#group-members input", 1);
  } else {
    await evaluate(`(() => {
      const item = [...document.querySelectorAll('.char-item')].find((node) => node.querySelector('.c-name-text')?.textContent === ${JSON.stringify(groupName)});
      item.querySelector('[data-edit-group]').click();
    })()`);
  }
  await setValue("#gf-rounds", "1");
  await setValue("#gf-mode", "sequential", "change");
  await evaluate(`(() => {
    document.querySelector('#gf-natural').checked = true;
    document.querySelector('#gf-quieter').checked = false;
    document.querySelector('#group-save').click();
  })()`);
  await waitFor(`document.querySelector('#header-name')?.textContent === ${JSON.stringify(groupName)}`, "test group selected");

  const beforeNatural = await evaluate("document.querySelectorAll('#messages .message-row.assistant').length");
  await evaluate(`(() => {
    const input = document.querySelector('#input');
    input.value = ${JSON.stringify(naturalPrompt)};
    input.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('#send').click();
    input.value = ${JSON.stringify(busyDraft)};
    input.dispatchEvent(new Event('input', { bubbles: true }));
    const messages = document.querySelector('#messages');
    const spacer = document.createElement('div');
    spacer.id = 'acceptance-scroll-spacer';
    spacer.style.cssText = 'height:3000px;flex:0 0 3000px';
    messages.prepend(spacer);
    messages.scrollTop = 0;
    messages.dispatchEvent(new Event('scroll'));
  })()`);
  await waitFor("document.querySelector('#send').classList.contains('stop')", "group generation start", 5000);
  await delay(250);
  const generationState = await evaluate(`(() => ({
    draft: document.querySelector('#input').value,
    scrollTop: document.querySelector('#messages').scrollTop,
    scrollHeight: document.querySelector('#messages').scrollHeight,
    clientHeight: document.querySelector('#messages').clientHeight,
    busy: document.querySelector('#send').classList.contains('stop'),
    scrollButtonVisible: !document.querySelector('#scroll-bottom-btn').classList.contains('hidden'),
  }))()`);
  assert.equal(generationState.draft, busyDraft);
  assert.equal(generationState.scrollTop, 0);
  assert.ok(generationState.scrollHeight > generationState.clientHeight);
  assert.equal(generationState.busy, true);
  assert.equal(generationState.scrollButtonVisible, true);
  await waitFor(
    `!document.querySelector('#send').classList.contains('stop') && document.querySelectorAll('#messages .message-row.assistant').length >= ${beforeNatural + 2}`,
    "natural group response",
  );
  assert.equal(await evaluate("document.querySelector('#input').value"), busyDraft);
  const naturalReplies = await evaluate(`[
    ...document.querySelectorAll('#messages .message-row.assistant .bubble-text')
  ].slice(${beforeNatural}).map((node) => node.textContent)`);
  assert.ok(naturalReplies.length >= 2);
  assert.equal(naturalReplies.some((reply) => reply.includes("@")), false);
  await setValue("#input", "");

  const quietGroupExists = await evaluate(`[
    ...document.querySelectorAll('[data-group] .c-name-text')
  ].some((node) => node.textContent === ${JSON.stringify(quietGroupName)})`);
  if (!quietGroupExists) {
    await clickDom("#new-group");
    await setValue("#gf-name", quietGroupName);
    await clickDom("#group-members input", 0);
    await clickDom("#group-members input", 1);
  } else {
    await evaluate(`(() => {
      const item = [...document.querySelectorAll('.char-item')].find((node) => node.querySelector('.c-name-text')?.textContent === ${JSON.stringify(quietGroupName)});
      item.querySelector('[data-edit-group]').click();
    })()`);
  }
  await setValue("#gf-rounds", "1");
  await setValue("#gf-mode", "sequential", "change");
  await evaluate(`(() => {
    document.querySelector('#gf-natural').checked = true;
    document.querySelector('#gf-quieter').checked = true;
    document.querySelector('#group-save').click();
  })()`);
  await waitFor(`document.querySelector('#group-overlay').classList.contains('hidden') && document.querySelector('#header-name')?.textContent === ${JSON.stringify(quietGroupName)}`, "quieter group save");
  const beforeQuiet = await evaluate("document.querySelectorAll('#messages .message-row.assistant').length");
  await sendCurrentMessage(quietPrompt, "quieter group", 1);
  const quietReplies = await evaluate(`(() => {
    const rows = [...document.querySelectorAll('#messages .message-row.assistant')].slice(${beforeQuiet});
    return rows.map((row) => ({
      author: row.querySelector('.role-tag')?.textContent || '',
      text: row.querySelector('.bubble-text')?.textContent || '',
    }));
  })()`);
  assert.equal(quietReplies.length, 1);
  assert.equal(quietReplies[0].author, peter);

  return {
    ok: true,
    phase: "full",
    providerState,
    transientGreetingActions,
    copyToast: copyToastText,
    drafts: true,
    quote: true,
    editResend: true,
    branch: { id: branchId, isolated: true, reloaded: true, mainlineRestored: true },
    generation: generationState,
    naturalGroupReplyCount: naturalReplies.length,
    naturalGroupAtCount: naturalReplies.filter((reply) => reply.includes("@")).length,
    quieterGroupReplies: quietReplies,
    restoreExpected: quietGroupName,
  };
}

try {
  await send("Runtime.enable");
  const result = phase === "restore"
    ? await assertRestore()
    : phase === "inspect"
      ? await inspectState()
      : phase === "notification-permission"
        ? await inspectNotificationPermission()
        : phase === "notification-send"
          ? await sendNotificationProbe()
          : phase === "notification-flow"
            ? await assertNotificationFlow()
            : phase === "notification-debug"
              ? await inspectNotificationRuntime()
      : phase === "install-fresh"
        ? await inspectInstalledRelease(true)
        : phase === "install-restart"
          ? await inspectInstalledRelease(false)
          : phase === "upgrade-seed"
            ? await seedLegacyUpgradeFixture()
            : phase === "upgrade-verify"
              ? await assertInstalledUpgrade()
      : phase === "provider"
        ? await assertProviderConnection()
        : phase === "no-key"
          ? await assertNoKeySetup()
          : phase === "pdf"
            ? await assertPdfImport()
            : phase === "legacy"
              ? await assertLegacyData()
              : phase === "rag-weight"
                ? await assertRagWeight()
                : phase === "attachments"
                  ? await assertAttachmentCleanup()
                  : phase === "session-previews"
                    ? await assertSessionPreviews()
                    : phase === "backup-fixture"
                      ? await createAndRestoreFullBackupFixture()
                      : phase === "backup-restore-full"
                        ? await assertFullBackupRestored()
                        : phase === "summary-unread"
                          ? await assertSummaryContinuityAndUnread()
                          : phase === "ui-core"
                            ? await runUiCore()
                            : phase === "anchor"
                              ? await inspectLongHistoryAnchor()
                              : phase === "ui-restore"
                                ? await assertUiCoreRestore()
                                : phase === "data-tools"
                                  ? await runDataTools()
                                  : phase === "data-restore"
                                    ? await assertDataToolsRestore()
                                    : await runFull();
  console.log(JSON.stringify(result));
} finally {
  socket.close();
}
