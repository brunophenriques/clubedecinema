/* Network/lifecycle regressions against the actual shipped functions. No npm dependencies. */
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../../frontend/static/js/pages/app.js'), 'utf8');
function section(start, end) { return source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start))); }
function fixture() {
  const elements = new Map(), listeners = {}, timers = new Map(), calls = [];
  let serial = 0;
  const el = id => {
    if (!elements.has(id)) {
      const classes = new Set();
      elements.set(id, {style: {}, innerHTML: '', classList: {
        add: value => classes.add(value), remove: value => classes.delete(value), contains: value => classes.has(value)
      }, focus() {}});
    }
    return elements.get(id);
  };
  const context = vm.createContext({el, console, queueMicrotask,
    document: {hidden: false, body: {style: {}}, addEventListener: (name, fn) => {listeners[name] = fn;}},
    setTimeout: (fn, delay) => {const id = ++serial; timers.set(id, {fn, delay}); return id;},
    clearTimeout: id => timers.delete(id), getToken: () => 'token', API: '',
    request: async (url, options) => {calls.push({url, options}); return context.response(url);},
    response: async () => ({messages: [], users: {}}),
    renderChatMessages: messages => {context.rendered = messages;}
  });
  vm.runInContext(section('const _apiCache =', 'async function apiPost(') + '\n' +
    section('const _reactionQueue =', 'async function loadReactions(') + '\n' +
    section('let _chatWeekId =', 'function renderChatMessages(') + `
    globalThis.api = {apiGet, reactionData, openChat, closeChat, fetchChat,
      state: () => ({cursor: _chatLastId, delay: _chatDelay, generation: _chatGeneration}),
      insertLocal: msg => {_chatMessages.push(msg);},
      switchWeek: id => {_chatWeekId = id; _chatGeneration++; _chatLastId = 0; _chatMessages = [];}};
  `, context);
  return {context, api: context.api, calls, timers, listeners, el};
}
const tick = () => new Promise(resolve => setImmediate(resolve));

test('nine reaction widgets coalesce into one authenticated batch', async () => {
  const f = fixture();
  f.context.response = async () => Object.fromEntries(Array.from({length: 9}, (_, i) => [i+1, {emoji: '67'}]));
  const result = await Promise.all(Array.from({length: 9}, (_, i) => f.api.reactionData(i+1)));
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].url, '/films/reactions/batch?film_ids=1,2,3,4,5,6,7,8,9');
  assert.equal(f.calls[0].options.auth, true);
  assert.equal(result[8].emoji, '67');
});

test('in-flight GETs share a request and failures do not poison retries', async () => {
  const f = fixture();
  let release;
  f.context.response = () => new Promise(resolve => {release = resolve;});
  const first = f.api.apiGet('/example'), second = f.api.apiGet('/example');
  release({ok: true});
  await Promise.all([first, second]);
  assert.equal(f.calls.length, 1);
  f.context.response = async () => {throw Error('offline');};
  await assert.rejects(f.api.apiGet('/example'));
  f.context.response = async () => ({ok: true});
  await f.api.apiGet('/example');
  assert.equal(f.calls.length, 3);
});

test('chat has one timer, backs off idle polling, pauses hidden/closed tabs', async () => {
  const f = fixture();
  f.api.openChat(1, 'Week');
  f.api.openChat(1, 'Week');
  await tick();
  assert.equal(f.calls.length, 1);
  assert.equal([...f.timers.values()].filter(t => t.delay >= 12000).length, 1);
  assert.equal(f.api.state().delay, 24000);
  f.context.document.hidden = true;
  f.listeners.visibilitychange();
  assert.equal([...f.timers.values()].filter(t => t.delay >= 12000).length, 0);
  await f.api.fetchChat();
  assert.equal(f.calls.length, 1);
  f.context.document.hidden = false;
  f.listeners.visibilitychange();
  await tick();
  assert.equal(f.calls.length, 2);
  f.api.closeChat();
  assert.equal([...f.timers.values()].filter(t => t.delay >= 12000).length, 0);
});

test('compact chat preserves authors and a local send cannot skip unseen messages', async () => {
  const f = fixture();
  f.context.response = async () => ({messages: [{id: 10, content: 'first', user_id: 1}], users: {'1': {id: 1, avatar_url: 'legacy'}}});
  f.api.openChat(1, 'Week');
  await tick();
  assert.equal(f.context.rendered[0].user.avatar_url, 'legacy');
  f.api.insertLocal({id: 100, user: {id: 1}});
  f.context.response = async () => ({messages: [{id: 11, user_id: 1}], users: {'1': {id: 1}}});
  await f.api.fetchChat();
  assert.equal(f.api.state().cursor, 11);
  assert.equal(f.context.rendered.map(m => m.id).join(','), '10,11,100');
  assert.match(f.calls.at(-1).url, /since_id=10/);
  // A deletion refresh uses a snapshot, replacing the cached display.
  f.context.response = async () => ({messages: [], users: {}});
  await f.api.fetchChat(true);
  assert.equal(f.context.rendered.length, 0);
  assert.equal(f.api.state().cursor, 0);
});

test('a late response from a previous week cannot replace current chat', async () => {
  const f = fixture();
  let release;
  f.context.response = () => new Promise(resolve => {release = resolve;});
  f.api.openChat(1, 'old');
  f.api.switchWeek(2);
  release({messages: [{id: 9, user_id: 1}], users: {'1': {id: 1}}});
  await tick();
  assert.equal(f.api.state().cursor, 0);
  assert.equal(f.context.rendered, undefined);
});
