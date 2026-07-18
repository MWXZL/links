import assert from "node:assert/strict";

const args = Object.fromEntries(process.argv.slice(2).map((arg) => arg.split("=", 2)));
const port = Number(args.port ?? 9229);
const expectedMode = args.mode ?? "便携模式";
const endpoint = `http://127.0.0.1:${port}`;

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
    characters: [...document.querySelectorAll('[data-char] b')].map((node) => node.textContent),
  }))()`);
  assert.equal(initial.title, "角色剧场");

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

    await evaluate(`(() => {
    window.__desktopSmokeAlert = '';
    window.alert = (message) => { window.__desktopSmokeAlert = String(message); };
    document.querySelector('#privacy-ok').click();
    document.querySelector('#open-settings').click();
  })()`);
  await waitFor(`document.querySelector('#data-location').textContent.includes(${JSON.stringify(expectedMode)})`, "data location mode");
  const dataLocation = await evaluate("document.querySelector('#data-location').textContent");
  await evaluate("document.querySelector('#modal-close').click()");

  await evaluate(`(() => {
    const input = document.querySelector('#input');
    input.value = '桌面冒烟：未配置接口';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('#send').click();
  })()`);
  await waitFor("Boolean(window.__desktopSmokeAlert)", "missing provider error");
  const providerError = await evaluate("window.__desktopSmokeAlert");
  assert.match(providerError, /API Key|配置/);

  let chatWorkflows = "not-requested";
  if (args.mockUrl) {
    await evaluate(`(() => {
      window.__desktopSmokeAlert = '';
      document.querySelector('#open-settings').click();
      const card = document.querySelector('.provider-card');
      card.querySelector('[data-p-url]').value = ${JSON.stringify(args.mockUrl)};
      card.querySelector('[data-p-model]').value = 'mock-model';
      card.querySelector('[data-test-provider]').click();
    })()`);
    await waitFor("document.querySelector('.provider-card [data-test-result]').textContent.includes('连接成功')", "provider connection test");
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
    await evaluate("window.__desktopSmokeAlert = ''; document.querySelector('#export-chat').click()");
    await waitFor("window.__desktopSmokeAlert.includes('已导出到')", "direct export");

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
  await waitFor("[...document.querySelectorAll('[data-char] b')].some((node) => node.textContent === '发布测试角色')", "character creation");
  await evaluate(`(() => {
    const item = [...document.querySelectorAll('[data-char]')].find((node) => node.querySelector('b').textContent === '发布测试角色');
    item.querySelector('[data-edit-char]').click();
    document.querySelector('#char-delete').click();
    document.querySelector('#confirm-ok').click();
  })()`);
  await waitFor("![...document.querySelectorAll('[data-char] b')].some((node) => node.textContent === '发布测试角色')", "character deletion");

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
  await waitFor("[...document.querySelectorAll('[data-group] b')].some((node) => node.textContent === '发布测试群聊')", "group creation");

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
    await evaluate("window.__desktopSmokeAlert = ''; document.querySelector('#export-chat').click()");
    await waitFor("window.__desktopSmokeAlert.includes('已导出到')", "group export");
    await evaluate("document.querySelector('#clear-chat').click(); document.querySelector('#confirm-ok').click()");
    await waitFor("document.querySelectorAll('#messages .message-row').length === 0", "group clear");
    chatWorkflows = "direct-group-five-modes-complete";
  }

  await evaluate(`(() => {
    const item = [...document.querySelectorAll('[data-group]')].find((node) => node.querySelector('b').textContent === '发布测试群聊');
    item.querySelector('[data-edit-group]').click();
    document.querySelector('#group-delete').click();
    document.querySelector('#confirm-ok').click();
  })()`);
  await waitFor("![...document.querySelectorAll('[data-group] b')].some((node) => node.textContent === '发布测试群聊')", "group deletion");

  if (args.deleteExample === "true") {
    await evaluate(`(() => {
      const item = [...document.querySelectorAll('[data-char]')].find((node) => node.querySelector('b').textContent === 'Brian Griffin');
      item.querySelector('[data-edit-char]').click();
      document.querySelector('#char-delete').click();
      document.querySelector('#confirm-ok').click();
    })()`);
    await waitFor("![...document.querySelectorAll('[data-char] b')].some((node) => node.textContent === 'Brian Griffin')", "example character deletion");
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
