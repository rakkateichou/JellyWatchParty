// The whole client, as the plugin bundles it, in a simulated page: a linkedom
// document, a fake session server socket and a clock the test moves by hand.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { parseHTML } = require('linkedom');

const ROOT = path.join(__dirname, '..');
const MODULES = JSON.parse(fs.readFileSync(path.join(ROOT, 'client-modules.json'), 'utf8'));
const USER = '11111111111111111111111111111111';

exports.settle = async () => { for (let i = 0; i < 12; i++) await new Promise(setImmediate); };

exports.openPage = ({ hash = '#/home', signedIn = true, fetch = async () => ({ ok: false, status: 404, json: async () => ({}) }), WebSocket } = {}) => {
  const { document, window: dom } = parseHTML('<!doctype html><html><head></head><body></body></html>');
  let now = 1_700_000_000_000;
  let nextTimer = 0;
  const timers = new Map();
  const addTimer = (fn, ms, every) => { timers.set(++nextTimer, { fn, at: now + (ms || 0), every }); return nextTimer; };
  const logged = [];
  const sockets = [];
  class FakeSocket {
    static OPEN = 1;
    constructor(url) { this.url = url; this.readyState = 0; this.sent = []; sockets.push(this); }
    send(raw) { this.sent.push(JSON.parse(raw)); }
    close() { this.readyState = 3; }
    open() { this.readyState = 1; this.onopen(); }
    drop(code = 1006) { this.readyState = 3; this.onclose?.({ code, reason: '' }); }
    receive(type, payload = {}, extra = {}) {
      this.onmessage({ data: JSON.stringify({ type, payload, ts: now, server_ts: now, ...extra }) });
    }
    ofType(type) { return this.sent.filter(m => m.type === type); }
  }
  const store = () => {
    const map = new Map();
    return { getItem: k => map.has(k) ? map.get(k) : null, setItem: (k, v) => map.set(k, String(v)), removeItem: k => map.delete(k) };
  };
  class FakeDate extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  }
  const session = { token: signedIn ? 'jellyfin-token' : null, userId: signedIn ? USER : null };
  const log = (...args) => logged.push(args.map(a => typeof a === 'string' ? a : JSON.stringify(a)).join(' '));
  const listeners = {};
  const context = {
    document, console: { log, warn: log, error: log, info: log, debug: log },
    navigator: {}, sessionStorage: store(), localStorage: store(), fetch, URL, URLSearchParams, AbortController,
    Date: FakeDate, WebSocket: WebSocket || FakeSocket,
    location: { protocol: 'https:', hostname: 'party.test', host: 'party.test', origin: 'https://party.test', pathname: '/web/', hash },
    setTimeout: (fn, ms) => addTimer(fn, ms), clearTimeout: id => timers.delete(id),
    setInterval: (fn, ms) => addTimer(fn, ms, ms), clearInterval: id => timers.delete(id),
    addEventListener: (type, fn) => { (listeners[type] ||= []).push(fn); },
    removeEventListener: (type, fn) => { listeners[type] = (listeners[type] || []).filter(f => f !== fn); },
    crypto: globalThis.crypto, performance: { now: () => now },
    ApiClient: {
      accessToken: () => session.token, getCurrentUserId: () => session.userId,
      serverAddress: () => 'https://party.test', deviceId: () => 'device-1',
      getItem: async (_user, id) => ({ Id: id, Name: 'Some Film', ImageTags: { Primary: 'tag' } })
    }
  };
  context.window = context;
  context.globalThis = context;
  vm.createContext(context);
  for (const file of MODULES) vm.runInContext(fs.readFileSync(path.join(ROOT, file), 'utf8'), context, { filename: file });
  const jwp = context.JellyWatchParty;

  const page = {
    jwp, state: jwp.state, document, dom, sockets, logged, session, timers, context,
    get socket() { return sockets[sockets.length - 1]; },
    now: () => now,
    advanceClock: (ms) => { now += ms; },
    fire: (type) => (listeners[type] || []).forEach(fn => fn({ type })),
    // Runs every timer that comes due, letting promises settle in between.
    async advance(ms) {
      const end = now + ms;
      for (;;) {
        await exports.settle();
        const due = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        const [id, timer] = due;
        now = Math.max(now, timer.at);
        if (timer.every) timer.at = now + timer.every; else timers.delete(id);
        timer.fn();
      }
      now = end;
      await exports.settle();
    },
    toasts: () => [...document.querySelectorAll('.jwp-toast-system:not(.jwp-toast-out)')].map(t => t.textContent),
    key(target, key, init = {}) {
      const event = new dom.Event('keydown', { bubbles: true, cancelable: true });
      Object.assign(event, { key, ...init });
      target.dispatchEvent(event);
      return event;
    },
    // Creates the panel without the lifecycle's polling loops.
    panel() {
      let panel = document.getElementById(jwp.constants.PANEL_ID);
      if (!panel) {
        panel = document.createElement('div');
        panel.id = jwp.constants.PANEL_ID;
        document.body.appendChild(panel);
      }
      jwp.ui.render(true);
      return panel;
    },
    async connect({ secret = 'secret-1', clientId = 'me' } = {}) {
      const pending = jwp.actions.connect();
      await exports.settle();
      await pending;
      page.socket.open();
      page.socket.receive('client_hello', { client_id: clientId, ...(secret ? { resume_secret: secret } : {}) });
      await exports.settle();
    },
    enterRoom({ host = 'host', people, media = '', playState = 'paused', position = 0, ...rest } = {}) {
      page.state.chatNickname ||= 'Me';
      page.socket.receive('room_state', {
        name: 'Room', host_id: host, participant_count: people ? people.length : 2,
        ...(people ? { participants: people } : {}), media_id: media || null,
        state: { play_state: playState, position }, ...rest
      }, { room: 'room-1' });
    },
    video(props = {}) {
      const video = document.createElement('video');
      const own = { currentTime: 0, paused: true, playbackRate: 1, readyState: 4, networkState: 1, seeking: false, ended: false, plays: 0,
        play() { own.plays++; if (own.blocked) return Promise.reject(Object.assign(new Error('blocked'), { name: 'NotAllowedError' })); own.paused = false; return Promise.resolve(); },
        pause() { own.paused = true; }, ...props };
      for (const key of Object.keys(own)) Object.defineProperty(video, key, { get: () => own[key], set: v => { own[key] = v; }, configurable: true });
      video.own = own;
      document.body.appendChild(video);
      context.location.hash = '#/video';
      return video;
    }
  };
  return page;
};
exports.USER = USER;
