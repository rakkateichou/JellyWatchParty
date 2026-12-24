const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { openPage, settle, USER } = require('./page.js');

describe('session server connection', () => {
  it('takes its seat back with the secret from the last hello', async () => {
    const page = openPage();
    await page.connect({ secret: 'secret-1' });
    page.socket.drop();
    await page.advance(1500);
    assert.equal(page.sockets.length, 2);
    page.socket.open();
    assert.equal(page.socket.ofType('auth')[0].payload.resume_secret, 'secret-1');
  });

  it('never writes the secret or chat messages to the console', async () => {
    const page = openPage();
    await page.connect({ secret: 'very-secret' });
    page.enterRoom();
    page.socket.receive('chat_message', { username: 'Ann', text: 'just between us', message_id: 'm1' }, { room: 'room-1', client: 'host' });
    page.jwp.chat.send('my reply');
    assert.doesNotMatch(page.logged.join('\n'), /very-secret|just between us|my reply/);
  });

  it('replaces a connection that looks open but no longer answers', async () => {
    const page = openPage();
    await page.connect();
    await page.advance(40000);
    assert.ok(page.sockets.length > 1, 'a silent socket has to be given up');
  });

  it('keeps a connection that answers', async () => {
    const page = openPage();
    await page.connect();
    const { socket } = page;
    for (let i = 0; i < 40; i++) {
      await page.advance(1000);
      socket.receive('pong', { client_ts: page.now() - 20 });
    }
    assert.equal(page.sockets.length, 1);
  });

  it('gives up on a socket that never opens', async () => {
    const page = openPage();
    page.jwp.actions.connect();
    await page.advance(13000);
    assert.ok(page.sockets.length > 1);
  });

  it('tries again after WebSocket itself throws', async () => {
    let attempts = 0;
    const page = openPage({ WebSocket: class { static OPEN = 1; constructor() { attempts++; throw new Error('blocked'); } } });
    page.jwp.actions.connect();
    await page.advance(5000);
    assert.ok(attempts > 1);
  });

  it('reconnects at once when the network returns or the tab is opened', async () => {
    const page = openPage();
    await page.connect();
    page.state.initialized = true;
    page.state.reconnectAttempts = 5; // up to half a minute between attempts
    page.socket.drop();
    page.jwp.actions.wake();
    await settle();
    assert.equal(page.sockets.length, 2);
  });

  it('keeps the shared clock while reconnecting', async () => {
    const page = openPage();
    await page.connect();
    page.enterRoom({ playState: 'playing', position: 10 });
    page.state.serverOffsetMs = 4200;
    page.socket.drop();
    assert.equal(page.state.serverOffsetMs, 4200);
  });

  it('waits on the login page and connects when somebody signs in', async () => {
    const page = openPage({ signedIn: false });
    page.jwp.actions.connect();
    await page.advance(15000);
    assert.equal(page.sockets.length, 0, 'nobody to connect for');
    Object.assign(page.session, { token: 'jellyfin-token', userId: USER });
    page.jwp.actions.followLogin();
    await settle();
    assert.equal(page.sockets.length, 1);
  });

  it('leaves the party when the account signs out', async () => {
    const page = openPage();
    await page.connect();
    page.enterRoom();
    const { socket } = page;
    Object.assign(page.session, { token: null, userId: null });
    page.jwp.actions.followLogin();
    page.jwp.actions.followLogin();
    assert.equal(socket.ofType('leave_room').length, 1);
    assert.equal(page.state.inRoom, false);
    assert.equal(page.state.ws, null);
    assert.equal(page.state.resumeSecret, '');
  });

  it('does not go in without a token where one is required', async () => {
    const page = openPage();
    page.state.authEnabled = true;
    page.jwp.actions.connect();
    await settle();
    assert.equal(page.sockets.length, 0);
    assert.ok(page.timers.size > 0, 'but keeps trying');
  });

  it('tells an invited guest when Jellyfin refuses them the party, and gets in once allowed', async () => {
    let status = 403;
    const page = openPage({ fetch: async url => /Token/.test(url)
      ? { ok: status === 200, status, json: async () => ({ auth_enabled: true, token: 'party-token', user_name: 'Guest' }) }
      : { ok: false, status: 404, json: async () => ({}) } });
    page.state.inviteJoinActive = true;
    const panel = page.panel();
    page.jwp.actions.connect();
    await settle();
    assert.equal(page.sockets.length, 0, 'the session server would only turn it away');
    assert.match(panel.querySelector('.jwp-connecting-note').textContent, /Ask the host to allow JellyWatchParty/);
    status = 200;
    await page.advance(5000);
    assert.equal(page.sockets.length, 1);
  });
});
