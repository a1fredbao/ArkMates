const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Exercise the page and its isolated preload together, including programmatic
// draft changes and stream events that arrive after the window has hidden.
async function chatPage() {
  const ipc = new EventEmitter();
  const released = [];
  const elements = new Map();
  function element() {
    return {
      value: '', classList: { toggle() {} },
      addEventListener(name, handler) { this[name] = handler; },
      append() {}, replaceChildren() {}, hidePopover() {}, setAttribute() {}, focus() {},
    };
  }
  function get(id) {
    if (!elements.has(id)) elements.set(id, element());
    return elements.get(id);
  }
  const snapshot = { conversationId: 'chat', operatorBaseId: 'pet', messages: [], stats: {} };
  let request;
  ipc.invoke = async (channel, payload) => {
    if (channel === 'memory:get') return snapshot;
    if (channel === 'chat:send') request = payload;
    return {};
  };
  ipc.send = (name, token) => {
    assert.equal(name, 'chat:idle');
    released.push(token);
  };
  const window = {};
  const contextBridge = { exposeInMainWorld(name, api) { window[name] = api; } };
  const context = vm.createContext({
    window, crypto, require: () => ({ ipcRenderer: ipc, contextBridge }),
    document: { getElementById: get, createElement: element, addEventListener() {}, querySelector: () => null },
    addEventListener() {}, ResizeObserver: class { observe() {} },
    requestAnimationFrame: callback => callback(),
  });
  for (const file of ['main/preload.js', 'renderer/speechPlayer.js', 'renderer/chat.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../src', file), 'utf8'), context);
  }
  await new Promise(resolve => setImmediate(resolve));
  const emit = (channel, data) => ipc.emit(channel, {}, data);
  return {
    get, emit, released,
    check: () => emit('chat:state', { visible: false, releaseToken: 'hidden' }),
    submit() {
      get('chat-input').value = 'draft';
      get('chat-form').submit({ preventDefault() {} });
      return request;
    },
  };
}

test('an empty chat can be discarded, a draft or a scrolled history stays live', async () => {
  const { get, check, released } = await chatPage();
  get('chat-input').value = 'draft';
  check();
  assert.deepEqual(released, []);
  get('chat-input').value = '';
  const log = get('chat-messages');
  Object.assign(log, { scrollHeight: 800, clientHeight: 300, scrollTop: 125 });
  log.scroll();
  check();
  assert.deepEqual(released, []);
  get('bottom').onclick();
  check();
  assert.deepEqual(released, ['hidden']);
});

test('a hidden chat waits for the committed reply before releasing its renderer', async () => {
  const { submit, emit, check, released } = await chatPage();
  const request = submit();
  check();
  emit('chat:stream-delta', { ...request, delta: 'answer' });
  assert.deepEqual(released, []);
  emit('chat:stream-end', { ...request, committed: true });
  assert.deepEqual(released, ['hidden']);
});

test('an active speech player keeps its renderer until the owner acknowledges stop', async () => {
  const { emit, check, released } = await chatPage();
  emit('tts:state', { id: 'speech', state: 'queued' });
  check();
  assert.deepEqual(released, []);
  emit('tts:state', { id: 'speech', state: 'idle' });
  assert.deepEqual(released, ['hidden']);
});

test('retry, cancelled draft and reopened conversation each retain their page', async () => {
  for (const outcome of ['retry', 'cancelled', 'reopened']) {
    const { submit, emit, check, released, get } = await chatPage();
    const request = submit();
    check();
    if (outcome === 'retry') emit('chat:stream-error', { ...request, error: 'retry' });
    if (outcome === 'cancelled') {
      emit('chat:stream-end', { ...request, finishReason: 'cancelled' });
      assert.equal(get('chat-input').value, 'draft');
    }
    if (outcome === 'reopened') {
      emit('chat:state', { visible: true });
      emit('chat:stream-end', { ...request, committed: true });
    }
    assert.deepEqual(released, [], outcome);
  }
});
