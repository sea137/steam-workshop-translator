'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const { Window } = require('happy-dom');

const root = path.resolve(__dirname, '..');

require.extensions['.ts'] = (mod, filename) => {
  const src = fs.readFileSync(filename, 'utf8');
  const out = ts.transpileModule(src, {
    fileName: filename,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
  });
  mod._compile(out.outputText, filename);
};

const { PAGE_BUNDLE } = require(path.join(root, 'frontend/pageBundle.ts'));
const { startPageBridgeHost, isBridgeTargetUrl } = require(path.join(root, 'frontend/pageBridgeHost.ts'));

function makeWindow(url) {
  const win = new Window({ url });
  win.document.write(`<!DOCTYPE html><html><head><title>Mod</title></head><body>
    <div class="workshopItemTitle">Test Mod Title</div>
    <div id="description"><p>This is a sample mod description for RimWorld.</p></div>
  </body></html>`);
  return win;
}

/** Mock Millennium's official SDK surface (MILLENNIUM_API.ffi + global FFI_Binder instance). */
function attachMockFfi(win, handler) {
  const calls = [];
  const pending = new Map();
  let nextId = 0;
  const binder = {
    call(type, pluginName, methodName, argumentList) {
      const payload = { id: type, call_id: nextId++, caller: '', data: { pluginName, methodName, argumentList } };
      calls.push(payload);
      const id = payload.call_id;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        Promise.resolve()
          .then(() => handler(payload))
          .then(result => {
            const response = result && typeof result === 'object' && 'success' in result
              ? result
              : { success: true, returnJson: result === undefined ? null : result };
            binder.__handleResponse(id, response);
          })
          .catch(err => {
            binder.__handleResponse(id, { success: false, returnJson: String((err && err.message) || err) });
          });
      });
    },
    __handleResponse(requestId, response) {
      const p = pending.get(requestId);
      if (!p) return;
      pending.delete(requestId);
      if (response.success) p.resolve(response.returnJson ?? null);
      else p.reject(new Error('Millennium Error: ' + (response.returnJson || 'Unknown error')));
    },
  };
  const ffi = (plugin, method) => (...args) => binder.call(0, plugin, method, args, undefined, true);
  win.MILLENNIUM_API = { ...(win.MILLENNIUM_API || {}), ffi };
  win.MILLENNIUM_PRIVATE_INTERNAL_FOREIGN_FUNCTION_INTERFACE_DO_NOT_USE = binder;
  return { calls, binder };
}

/** Mock where only raw __private_millennium_ffi_do_not_use__ + FFI_Binder exist (no MILLENNIUM_API.ffi). */
function attachRawBindingMock(win, handler) {
  const rawCalls = [];
  const pending = new Map();
  const binder = {
    call(type, pluginName, methodName, argumentList) {
      return new Promise((resolve, reject) => {
        const id = Math.floor(Math.random() * 1e9) + 10;
        pending.set(id, { resolve, reject });
        if (typeof win.__private_millennium_ffi_do_not_use__ === 'function') {
          win.__private_millennium_ffi_do_not_use__(JSON.stringify({ id: type, call_id: id, caller: '', data: { pluginName, methodName, argumentList } }));
        }
      });
    },
    __handleResponse(requestId, response) {
      const p = pending.get(requestId);
      if (!p) return;
      pending.delete(requestId);
      if (response.success) p.resolve(response.returnJson ?? null);
      else p.reject(new Error('Millennium Error: ' + (response.returnJson || 'Unknown error')));
    },
  };
  const fn = payloadStr => {
    const payload = JSON.parse(payloadStr);
    rawCalls.push(payload);
    Promise.resolve()
      .then(() => handler(payload))
      .then(result => {
        const response = result && typeof result === 'object' && 'success' in result
          ? result
          : { success: true, returnJson: result === undefined ? null : result };
        binder.__handleResponse(payload.call_id, response);
      })
      .catch(err => {
        binder.__handleResponse(payload.call_id, {
          success: false, returnJson: String((err && err.message) || err),
        });
      });
  };
  Object.defineProperty(win, '__private_millennium_ffi_do_not_use__', { configurable: true, value: fn });
  win.MILLENNIUM_PRIVATE_INTERNAL_FOREIGN_FUNCTION_INTERFACE_DO_NOT_USE = binder;
  return rawCalls;
}

function defaultHandler(payload) {
  const { methodName, argumentList } = payload.data;
  if (methodName === 'appendRuntimeLog') return { ok: true };
  if (methodName === 'prepareOffline') return { state: 'missing' };
  if (methodName === 'translateTexts') {
    const req = JSON.parse(argumentList[0]);
    return { ok: true, items: req.texts.map(t => ({ ok: true, text: '译文:' + t, provider: 'dictionary', kind: 'dictionary', cached: false })) };
  }
  if (methodName === 'clearTranslationCache') return true;
  if (methodName === 'importDictionary') return { ok: true, count: 5 };
  return null;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

const closeWin = win => {
  try { win.__haijingToolsBridge?.stop?.(); } catch { /* ignore */ }
  try { win.close(); } catch { /* ignore */ }
};

test('page bundle mounts panel in main world and talks to Lua over official Millennium ffi()', async () => {
  const win = makeWindow('https://steamcommunity.com/sharedfiles/filedetails/?id=2943217325');
  const { calls, binder } = attachMockFfi(win, defaultHandler);
  const initialBinder = binder;

  vm.runInContext(PAGE_BUNDLE, win);
  vm.runInContext(PAGE_BUNDLE, win); // idempotency: must not mount twice

  await sleep(100);

  assert.equal(win.__haijingToolsBridge.version, '0.4.2');
  assert.equal(win.__haijingToolsBridge.state, 'ready');
  const panels = win.document.querySelectorAll('#swt-panel');
  assert.equal(panels.length, 1, 'exactly one #swt-panel mounted');
  const panel = panels[0];
  assert.ok(panel.shadowRoot, 'panel uses shadow DOM');
  const title = panel.shadowRoot.querySelector('strong')?.textContent || '';
  assert.match(title, /0\.4\.2/);

  const bridgeState = win.__haijingToolsBridge;
  assert.equal(typeof bridgeState.callBackend, 'function');
  const batchRes = await bridgeState.callBackend('translateTexts', [JSON.stringify({ texts: ['Hello'], provider: 'dictionary' })]);
  assert.equal(batchRes.ok, true);
  assert.equal(batchRes.items[0].text, '译文:Hello');

  // Bridge must never clobber Millennium's global binder object.
  assert.equal(win.MILLENNIUM_PRIVATE_INTERNAL_FOREIGN_FUNCTION_INTERFACE_DO_NOT_USE, initialBinder);

  // verify FFI request format (id=0, pluginName, methodName, argumentList)
  const ffiCall = calls.find(c => c.data.methodName === 'translateTexts');
  assert.ok(ffiCall);
  assert.equal(ffiCall.id, 0);
  assert.equal(ffiCall.data.pluginName, 'local.workshop.translator');
  assert.deepEqual(Array.from(ffiCall.data.argumentList), [JSON.stringify({ texts: ['Hello'], provider: 'dictionary' })]);

  closeWin(win);
});

test('bridge works when MILLENNIUM_API.ffi loads later and never clobbers global binder', async () => {
  const win = makeWindow('https://steamcommunity.com/sharedfiles/filedetails/?id=123');
  const mock = attachMockFfi(win, defaultHandler);
  const sdkBinder = mock.binder;
  delete win.MILLENNIUM_API;
  win.MILLENNIUM_PRIVATE_INTERNAL_FOREIGN_FUNCTION_INTERFACE_DO_NOT_USE = sdkBinder;
  vm.runInContext(PAGE_BUNDLE, win);

  setTimeout(() => {
    win.MILLENNIUM_API = { ffi: (plugin, method) => (...args) => sdkBinder.call(0, plugin, method, args, undefined, true) };
  }, 250);

  const state = win.__haijingToolsBridge;
  const result = await state.callBackend('clearTranslationCache', []);
  assert.equal(result, true);
  assert.equal(win.MILLENNIUM_PRIVATE_INTERNAL_FOREIGN_FUNCTION_INTERFACE_DO_NOT_USE, sdkBinder);

  closeWin(win);
});

test('FFI errors reject with Millennium Error and never touch page globals', async () => {
  const win = makeWindow('https://store.steampowered.com/news/app/294100');
  const { binder } = attachMockFfi(win, payload => {
    if (payload.data.methodName === 'prepareOffline') return { state: 'missing' };
    if (payload.data.methodName === 'appendRuntimeLog') return { ok: true };
    return { success: false, returnJson: 'upstream quota exceeded' };
  });
  vm.runInContext(PAGE_BUNDLE, win);
  await sleep(60);
  await assert.rejects(win.__haijingToolsBridge.callBackend('translateTexts', ['{"texts":["hi"]}']), /Millennium Error: upstream quota exceeded/);
  assert.equal(win.MILLENNIUM_PRIVATE_INTERNAL_FOREIGN_FUNCTION_INTERFACE_DO_NOT_USE, binder);
  closeWin(win);
});

test('bridge falls back to binder.call when MILLENNIUM_API.ffi is absent', async () => {
  const win = makeWindow('https://steamcommunity.com/workshop/browse/?appid=294100');
  const rawCalls = attachRawBindingMock(win, defaultHandler);
  delete win.MILLENNIUM_API;
  vm.runInContext(PAGE_BUNDLE, win);
  await sleep(50);
  const res = await win.__haijingToolsBridge.callBackend('clearTranslationCache', []);
  assert.equal(res, true);
  assert.ok(rawCalls.some(c => c.data.methodName === 'clearTranslationCache'));
  closeWin(win);
});

test('bridge never runs on checkout or steamloopback', () => {
  for (const url of ['https://checkout.steampowered.com/checkout/', 'https://steamloopback.host/index.html', 'http://steamcommunity.com/workshop/']) {
    const win = makeWindow(url);
    vm.runInContext(PAGE_BUNDLE, win);
    assert.equal(win.__haijingToolsBridge, undefined, url + ' should not initialize bridge');
    assert.equal(win.document.querySelector('#swt-panel'), null);
    closeWin(win);
  }
});

test('isBridgeTargetUrl accepts only https Steam workshop/news hosts', () => {
  assert.equal(isBridgeTargetUrl('https://steamcommunity.com/sharedfiles/filedetails/?id=1'), true);
  assert.equal(isBridgeTargetUrl('https://store.steampowered.com/news/app/294100'), true);
  assert.equal(isBridgeTargetUrl('https://checkout.steampowered.com/checkout/'), false);
  assert.equal(isBridgeTargetUrl('https://steamloopback.host/index.html'), false);
  assert.equal(isBridgeTargetUrl('http://steamcommunity.com/workshop/'), false);
  assert.equal(isBridgeTargetUrl('https://steamcommunity.com.evil.com/workshop/'), false);
});

test('pageBridgeHost attaches via CDP main world, skips unsupported targets, and never calls Runtime.addBinding/enable', async () => {
  const calls = [];
  const logs = { info: [], warn: [], error: [] };
  const log = { info: (e, d) => logs.info.push([e, d]), warn: (e, d) => logs.warn.push([e, d]), error: (e, d) => logs.error.push([e, d]) };

  const wins = new Map(); // sessionId -> Window
  const sessionTargets = new Map(); // sessionId -> targetId
  const targets = [
    { targetId: 'T_WS', type: 'page', url: 'https://steamcommunity.com/sharedfiles/filedetails/?id=55' },
    { targetId: 'T_STORE', type: 'page', url: 'https://store.steampowered.com/news/app/294100' },
    { targetId: 'T_CHECKOUT', type: 'page', url: 'https://checkout.steampowered.com/checkout/' },
    { targetId: 'T_LOOPBACK', type: 'page', url: 'https://steamloopback.host/index.html' },
    { targetId: 'T_IFRAME', type: 'iframe', url: 'https://steamcommunity.com/iframe.html' },
  ];

  let nextSession = 1;
  const cdp = {
    async send(method, params = {}, sessionId) {
      calls.push({ method, params, sessionId });
      if (method === 'Target.getTargets') return { targetInfos: targets };
      if (method === 'Target.attachToTarget') {
        const sid = 'S' + nextSession++;
        sessionTargets.set(sid, params.targetId);
        const win = makeWindow(targets.find(t => t.targetId === params.targetId).url);
        attachMockFfi(win, defaultHandler);
        wins.set(sid, win);
        return { sessionId: sid };
      }
      if (method === 'Runtime.evaluate') {
        const win = wins.get(sessionId);
        if (!win) throw new Error('Session with given id not found.');
        const result = vm.runInContext(params.expression, win);
        return { result: { type: typeof result, value: params.returnByValue ? result : undefined } };
      }
      return {};
    },
  };

  const host = startPageBridgeHost({ cdp, log, intervalMs: 60000 });
  try {
    await sleep(50);
    await host.scanOnce();

    const attachCalls = calls.filter(c => c.method === 'Target.attachToTarget');
    assert.equal(attachCalls.length, 2, 'attaches only to steamcommunity and store pages');

    const attachedSession = [...sessionTargets.entries()].find(([, t]) => t === 'T_WS')[0];
    assert.ok(attachedSession);
    const sessionCalls = calls.filter(c => c.sessionId === attachedSession);
    const order = sessionCalls.map(c => c.method);
    assert.equal(order.includes('Runtime.addBinding'), false, 'must NEVER call Runtime.addBinding on extra sessions');
    assert.equal(order.includes('Runtime.enable'), false, 'must NOT call Runtime.enable (avoids duplicate binding delivery)');
    assert.ok(order.indexOf('Page.addScriptToEvaluateOnNewDocument') < order.lastIndexOf('Runtime.evaluate'), 'registered before immediate evaluate');

    const addDoc = sessionCalls.find(c => c.method === 'Page.addScriptToEvaluateOnNewDocument');
    assert.ok(addDoc, 'Page.addScriptToEvaluateOnNewDocument called');
    assert.equal(addDoc.params.worldName, undefined, 'must not specify worldName (main world only)');
    assert.equal(addDoc.params.source, PAGE_BUNDLE);

    await sleep(150);
    for (const sid of [attachedSession, [...sessionTargets.entries()].find(([, t]) => t === 'T_STORE')[0]]) {
      const win = wins.get(sid);
      assert.ok(win.document.querySelector('#swt-panel'), 'panel mounted inside simulated CDP target ' + sid);
      assert.equal(win.__haijingToolsBridge.version, '0.4.2');
    }

    const before = calls.filter(c => c.method === 'Target.attachToTarget').length;
    await host.scanOnce();
    const after = calls.filter(c => c.method === 'Target.attachToTarget').length;
    assert.equal(after, before, 'healthy sessions are not re-attached');
  } finally {
    host.stop();
    for (const w of wins.values()) closeWin(w);
  }
});

test('pageBridgeHost re-attaches when target disappears and comes back, and detaches on stop', async () => {
  let targetAlive = true;
  const sessions = new Set();
  let attachCount = 0;

  const cdp = {
    async send(method, params = {}, sessionId) {
      if (method === 'Target.getTargets') {
        return { targetInfos: targetAlive ? [{ targetId: 'T1', type: 'page', url: 'https://steamcommunity.com/workshop/browse/?appid=294100' }] : [] };
      }
      if (method === 'Target.attachToTarget') {
        attachCount++;
        const sid = 'sess-' + attachCount;
        sessions.add(sid);
        return { sessionId: sid };
      }
      if (method === 'Target.detachFromTarget' && (params.sessionId || sessionId)) {
        sessions.delete(params.sessionId || sessionId);
        return {};
      }
      return {};
    },
  };

  const log = { info() {}, warn() {}, error() {} };
  const host = startPageBridgeHost({ cdp, log, intervalMs: 60000 });
  try {
    await sleep(50);
    assert.equal(attachCount, 1);
    assert.equal(sessions.size, 1);
    targetAlive = false;
    await host.scanOnce();
    targetAlive = true;
    await host.scanOnce();
    assert.equal(attachCount, 2, 're-attaches after target disappeared');
    assert.equal(sessions.size, 1, 'old session detached and replaced by new session');
    assert.ok(sessions.has('sess-2'));
  } finally {
    host.stop();
  }
  await sleep(20);
  assert.equal(sessions.size, 0, 'stop() detaches all owned sessions');
});
