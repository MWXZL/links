import assert from "node:assert/strict";

const args = Object.fromEntries(process.argv.slice(2).map((arg) => arg.split("=", 2)));
const port = Number(args.port ?? 9229);
const expectedMode = args.mode ?? "便携模式";
const endpoint = `http://127.0.0.1:${port}`;

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const charNameSelector = "[data-char] .c-name-text";
const groupNameSelector = "[data-group] .c-name";
const toastTextExpression = "[...document.querySelectorAll('#toast-root .toast')].map((node) => node.textContent).join('\\n')";
const clearToastsExpression = "document.querySelectorAll('#toast-root .toast').forEach((node) => node.remove())";

async function findTarget() {
  for (let attempt = 0; attempt < 40; attempt += 1) {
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
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.text);
  return result.result.value;
}

async function waitFor(expression, label, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await evaluate(expression)) return;
    await delay(100);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

try {
  await send("Runtime.enable");
  const defaultExampleCount = 5;
  const expectedBootCount = args.relaunch === "true" ? Number(args.expectedCount ?? defaultExampleCount) : defaultExampleCount;
  await waitFor(`document.querySelectorAll('[data-char]').length >= ${expectedBootCount}`, "example characters");

  const initial = await evaluate(`(() => ({
    title: document.title,
    privacyVisible: !document.querySelector('#privacy-overlay').classList.contains('hidden'),
    characters: [...document.querySelectorAll(${JSON.stringify(charNameSelector)})].map((node) => node.textContent),
  }))()`);
  assert.equal(initial.title, "Links");

  if (args.relaunch === "true") {
    assert.equal(initial.privacyVisible, false);
    assert.equal(initial.characters.length, Number(args.expectedCount ?? defaultExampleCount));
    assert.equal(initial.characters[0], "Peter Griffin");
    console.log(JSON.stringify({
      ok: true,
      relaunch: true,
      privacyVisible: initial.privacyVisible,
      examples: initial.characters,
    }));
  } else {
    assert.equal(initial.privacyVisible, true);
    assert.deepEqual(initial.characters.slice(0, 5), ["Peter Griffin", "Joe Swanson", "Glenn Quagmire", "Cleveland Brown", "Brian Griffin"]);

    await evaluate("document.querySelector('#privacy-ok').click()");
    await waitFor("!document.querySelector('#settings-overlay').classList.contains('hidden')", "settings open after privacy notice");
    const settingsLayout = await evaluate(`(() => {
      const modal = document.querySelector('.settings-modal').getBoundingClientRect();
      const footer = document.querySelector('.settings-footer').getBoundingClientRect();
      const tabs = [...document.querySelectorAll('.settings-tab')];
      return {
        firstTab: tabs[0]?.id,
        providerSelected: document.querySelector('#settings-provider-tab').getAttribute('aria-selected'),
        providerVisible: !document.querySelector('#settings-provider-panel').classList.contains('hidden'),
        generalHidden: document.querySelector('#settings-general-panel').classList.contains('hidden'),
        footerVisible: footer.top >= modal.top && footer.bottom <= modal.bottom + 1,
      };
    })()`);
    assert.deepEqual(settingsLayout, {
      firstTab: "settings-provider-tab",
      providerSelected: "true",
      providerVisible: true,
      generalHidden: true,
      footerVisible: true,
    });
  await waitFor(`document.querySelector('#data-location').textContent.includes(${JSON.stringify(expectedMode)})`, "data location mode");
  const dataLocation = await evaluate("document.querySelector('#data-location').textContent");
  await evaluate("document.querySelector('#modal-close').click()");

  const longMessageLayout = await evaluate(`(() => {
    const messages = document.querySelector('#messages');
    const composer = document.querySelector('.composer');
    const probe = document.createElement('div');
    probe.style.cssText = 'height:4000px;flex:0 0 auto';
    messages.append(probe);
    const composerRect = composer.getBoundingClientRect();
    const result = {
      messagesScroll: messages.scrollHeight > messages.clientHeight,
      composerVisible: composerRect.top >= 0 && composerRect.bottom <= window.innerHeight + 1,
    };
    probe.remove();
    return result;
  })()`);
  assert.deepEqual(longMessageLayout, { messagesScroll: true, composerVisible: true });

  await evaluate(`(() => {
    const input = document.querySelector('#input');
    input.value = '桌面冒烟：未配置接口';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('#send').click();
  })()`);
  await waitFor("Boolean(document.querySelector('#toast-root .toast.error'))", "missing provider error");
  const providerError = await evaluate(toastTextExpression);
  // 未配置状态的 UI 现在优先提示「先连接一个模型，才能发送」；
  // 兼容旧版仍可能出现的 API Key / 配置文案。
  assert.match(providerError, /API Key|配置|模型|接口/);

  let chatWorkflows = "not-requested";
  if (args.mockUrl) {
    await evaluate(`(() => {
      ${clearToastsExpression};
      document.querySelector('#open-settings').click();
      const card = document.querySelector('.provider-card');
      const values = [
        ['[data-p-url]', ${JSON.stringify(args.mockUrl)}],
        ['[data-p-model]', 'mock-model'],
        ['[data-p-key]', 'desktop-smoke-key'],
      ];
      for (const [selector, value] of values) {
        const input = card.querySelector(selector);
        input.value = value;
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }
      document.querySelector('#modal-close').click();
    })()`);
    await waitFor("!document.querySelector('#confirm-overlay').classList.contains('hidden')", "discard provider changes confirmation");
    assert.equal(await evaluate("document.querySelector('#settings-overlay').classList.contains('hidden')"), false);
    assert.match(await evaluate("document.querySelector('#confirm-desc').textContent"), /尚未保存/);
    await evaluate("document.querySelector('#confirm-cancel').click()");
    await waitFor("document.querySelector('#confirm-overlay').classList.contains('hidden')", "cancel provider discard");
    assert.equal(await evaluate("document.querySelector('#settings-overlay').classList.contains('hidden')"), false);
    assert.match(await evaluate("document.querySelector('.provider-card [data-key-state]').textContent"), /尚未保存/);
    await evaluate("document.querySelector('.provider-card [data-test-provider]').click()");
    await waitFor("document.querySelector('.provider-card [data-test-result]').textContent.includes('测试通过')", "provider connection test");
    assert.match(await evaluate("document.querySelector('.provider-card [data-test-result]').textContent"), /仍需保存/);
    await evaluate("document.querySelector('#key-save').click()");
    await waitFor("document.querySelector('#settings-overlay').classList.contains('hidden')", "provider save");

    await evaluate(`(() => {
      const input = document.querySelector('#input');
      input.value = '桌面流式单聊';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('#send').click();
    })()`);
    await waitFor("!document.querySelector('#send').classList.contains('stop') && document.querySelector('#messages').textContent.includes('OK')", "direct streaming response");
    await evaluate("document.querySelector('[data-regen]').click()");
    await waitFor("document.querySelector('#send').classList.contains('stop')", "direct regeneration start");
    await waitFor("!document.querySelector('#send').classList.contains('stop')", "direct regeneration finish");
    await evaluate(`(${clearToastsExpression}, document.querySelector('#export-chat').click())`);
    await waitFor(`${toastTextExpression}.includes('已导出到')`, "direct export");

    await evaluate(`(() => {
      const input = document.querySelector('#input');
      input.value = 'SLOW 桌面停止测试';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('#send').click();
    })()`);
    await waitFor("document.querySelector('#send').classList.contains('stop')", "direct stop start");
    await delay(80);
    await evaluate("document.querySelector('#send').click()");
    await waitFor("!document.querySelector('#send').classList.contains('stop')", "direct stop finish");
    const stoppedReply = await evaluate("[...document.querySelectorAll('#messages .message-row.assistant .bubble-text')].at(-1).textContent");
    assert.ok(stoppedReply.length > 0 && stoppedReply !== "慢速回复", `unexpected stopped reply: ${JSON.stringify(stoppedReply)}`);
    await evaluate("document.querySelector('#clear-chat').click(); document.querySelector('#confirm-ok').click()");
    await waitFor("document.querySelectorAll('#messages .message-row.user').length === 0", "direct clear");
    chatWorkflows = "direct-complete";
  }

  await evaluate(`(() => {
    document.querySelector('#new-char').click();
    document.querySelector('#cf-name').value = '发布测试角色';
    document.querySelector('#cf-system').value = '桌面发布冒烟测试角色';
    document.querySelector('#cf-model').value = 'smoke-model';
    document.querySelector('#char-save').click();
  })()`);
  await waitFor(`[...document.querySelectorAll(${JSON.stringify(charNameSelector)})].some((node) => node.textContent === '发布测试角色')`, "character creation");
  await evaluate(`(() => {
    const item = [...document.querySelectorAll('.char-item')].find((node) => node.querySelector('.c-name-text')?.textContent === '发布测试角色');
    if (!item) throw new Error('created character row not found');
    item.querySelector('[data-edit-char]').click();
    document.querySelector('#char-delete').click();
    document.querySelector('#confirm-ok').click();
  })()`);
  await waitFor(`![...document.querySelectorAll(${JSON.stringify(charNameSelector)})].some((node) => node.textContent === '发布测试角色')`, "character deletion");

  await evaluate(`(() => {
    document.querySelector('[data-char]').click();
    document.querySelector('#memory-btn').click();
  })()`);
  await waitFor("!document.querySelector('#memory-overlay').classList.contains('hidden')", "memory overlay");
  await evaluate(`(() => {
    document.querySelector('#memory-content').value = '发布测试记忆';
    document.querySelector('#memory-add').click();
  })()`);
  await waitFor("document.querySelector('#memory-list').textContent.includes('发布测试记忆')", "memory creation");
  await evaluate("document.querySelector('#memory-list [data-delete-memory]').click()");
  await waitFor("!document.querySelector('#memory-list').textContent.includes('发布测试记忆')", "memory deletion");
  await evaluate("document.querySelector('#memory-close').click(); document.querySelector('#knowledge-btn').click()");
  await waitFor("!document.querySelector('#knowledge-overlay').classList.contains('hidden')", "knowledge overlay");
  await evaluate(`(() => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(['角色剧场桌面冒烟资料'], 'release-smoke.md', { type: 'text/markdown' }));
    document.querySelector('#knowledge-file').files = transfer.files;
    document.querySelector('#knowledge-import').click();
  })()`);
  await waitFor("document.querySelector('#knowledge-docs').textContent.includes('release-smoke.md')", "knowledge import");
  await evaluate(`(() => {
    document.querySelector('#retrieval-query').value = '桌面冒烟';
    document.querySelector('#retrieval-run').click();
  })()`);
  await waitFor("document.querySelector('#retrieval-results').textContent.includes('角色剧场桌面冒烟资料')", "knowledge retrieval");
  await evaluate("document.querySelector('#knowledge-docs [data-delete-doc]').click(); document.querySelector('#knowledge-close').click()");

  await evaluate(`(() => {
    document.querySelector('#new-group').click();
    document.querySelector('#gf-name').value = '发布测试群聊';
    const first = document.querySelector('#group-members input');
    first.click();
  })()`);
  await evaluate("document.querySelector('#group-members input:not(:checked)').click()");
  await evaluate("document.querySelector('#group-save').click()");
  await waitFor(`[...document.querySelectorAll(${JSON.stringify(groupNameSelector)})].some((node) => node.textContent === '发布测试群聊')`, "group creation");

  if (args.mockUrl) {
    const sendGroupMessage = async (text) => {
      const before = await evaluate("document.querySelectorAll('#messages .message-row.assistant').length");
      await evaluate(`(() => {
        const input = document.querySelector('#input');
        input.value = ${JSON.stringify(text)};
        input.dispatchEvent(new Event('input', { bubbles: true }));
        document.querySelector('#send').click();
      })()`);
      await waitFor("document.querySelector('#send').classList.contains('stop')", `${text} start`);
      await waitFor(`!document.querySelector('#send').classList.contains('stop') && document.querySelectorAll('#messages .message-row.assistant').length > ${before}`, `${text} finish`);
    };

    await sendGroupMessage("顺序发言测试");
    const beforeContinue = await evaluate("document.querySelectorAll('#messages .message-row.assistant').length");
    await evaluate("document.querySelector('#continue-group').click()");
    await waitFor(`!document.querySelector('#send').classList.contains('stop') && document.querySelectorAll('#messages .message-row.assistant').length > ${beforeContinue}`, "continue group round");
    for (const mode of ["random", "user_selected", "role_selected", "moderator"]) {
      await evaluate(`(() => {
        document.querySelector('#edit-current').click();
        document.querySelector('#gf-mode').value = ${JSON.stringify(mode)};
        document.querySelector('#group-save').click();
      })()`);
      await waitFor("document.querySelector('#group-overlay').classList.contains('hidden')", `${mode} save`);
      await sendGroupMessage(`${mode} 发言测试`);
    }
    const transcript = await evaluate("document.querySelector('#messages').textContent");
    assert.match(transcript, /读到了前一位角色和人类的群聊记录/);
    await evaluate(`(${clearToastsExpression}, document.querySelector('#export-chat').click())`);
    await waitFor(`${toastTextExpression}.includes('已导出到')`, "group export");
    await evaluate("document.querySelector('#clear-chat').click(); document.querySelector('#confirm-ok').click()");
    await waitFor("document.querySelectorAll('#messages .message-row').length === 0", "group clear");
    chatWorkflows = "direct-group-five-modes-complete";
  }

  await evaluate(`(() => {
    const item = [...document.querySelectorAll('.char-item')].find((node) => node.querySelector('.c-name')?.textContent === '发布测试群聊');
    if (!item) throw new Error('created group row not found');
    item.querySelector('[data-edit-group]').click();
    document.querySelector('#group-delete').click();
    document.querySelector('#confirm-ok').click();
  })()`);
  await waitFor(`![...document.querySelectorAll(${JSON.stringify(groupNameSelector)})].some((node) => node.textContent === '发布测试群聊')`, "group deletion");

  if (args.deleteExample === "true") {
    await evaluate(`(() => {
      const item = [...document.querySelectorAll('.char-item')].find((node) => node.querySelector('.c-name-text')?.textContent === 'Brian Griffin');
      if (!item) throw new Error('example character row not found');
      item.querySelector('[data-edit-char]').click();
      document.querySelector('#char-delete').click();
      document.querySelector('#confirm-ok').click();
    })()`);
    await waitFor(`![...document.querySelectorAll(${JSON.stringify(charNameSelector)})].some((node) => node.textContent === 'Brian Griffin')`, "example character deletion");
  }

  const final = await evaluate(`(() => ({
    privacyAcknowledged: localStorage.getItem('privacy-notice-ack-v1') === '1',
    characterCount: document.querySelectorAll('[data-char]').length,
    groupCount: document.querySelectorAll('[data-group]').length,
  }))()`);
  assert.equal(final.privacyAcknowledged, true);
  assert.equal(final.characterCount, args.deleteExample === "true" ? defaultExampleCount - 1 : defaultExampleCount);
  assert.equal(final.groupCount, 0);

    console.log(JSON.stringify({
      ok: true,
      mode: expectedMode,
      dataLocation,
      settingsLayout,
      examples: initial.characters.slice(0, 5),
      providerError,
      memory: "create-delete",
      rag: "import-retrieve-delete",
      character: "create-delete",
      group: "create-delete",
      chatWorkflows,
    }));
  }
} finally {
  socket.close();
}
