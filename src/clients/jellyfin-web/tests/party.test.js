const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { openPage, settle } = require('./page.js');

const FILM = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const NEXT = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const people = (...names) => names.map((name, i) => ({ id: i ? (i === 1 ? 'me' : `p${i}`) : 'host', name, is_host: !i, status: i ? 'buffering' : 'synced' }));
const inRoom = async (options = {}) => {
  const page = openPage(options.page);
  await page.connect(options);
  page.panel();
  page.enterRoom({ people: people('Ann', 'Me'), ...options.room });
  return page;
};

describe('rooms', () => {
  it('lets go of a room that disappeared while reconnecting', async () => {
    const page = await inRoom();
    page.socket.drop();
    await page.advance(1500);
    page.socket.open();
    page.socket.receive('error', { message: 'This room is no longer available.' });
    assert.equal(page.state.inRoom, false);
    assert.equal(page.state.reconnecting, false);
    assert.equal(page.state.roomId, '');
    assert.equal(page.document.getElementById('jwp-chat-input'), null);
    assert.ok(page.document.getElementById('jwp-btn-create'), 'back in the lobby');
  });

  it('says so when a room cannot be created or joined offline', async () => {
    const page = openPage();
    page.panel();
    assert.equal(await page.jwp.actions.createRoom(), false);
    assert.equal(page.toasts().length, 1);
    page.state.rooms = [{ id: 'room-9', name: 'Ann’s room', count: 1 }];
    page.jwp.ui.updateRoomListUI();
    page.document.querySelector('.jwp-room-item').onclick();
    assert.equal(page.state.roomId, '');
  });

  it('names who came and went, and ignores mere reconnects', async () => {
    const page = await inRoom();
    page.socket.receive('participants_update', { participant_count: 3, host_id: 'host', participants: people('Ann', 'Me', 'Bob'), joined: { id: 'p2', name: 'Bob' } }, { room: 'room-1' });
    page.socket.receive('participants_update', { participant_count: 3, host_id: 'host', participants: people('Ann', 'Me', 'Bob') }, { room: 'room-1' });
    page.socket.receive('client_left', { name: 'Bob', participant_count: 2, host_id: 'host', participants: people('Ann', 'Me') }, { room: 'room-1' });
    assert.deepEqual(page.toasts().slice(-2), ['Bob joined', 'Bob left']);
  });

  it('counts arrivals with a session server that lists nobody', async () => {
    const page = await inRoom({ room: { people: undefined } });
    assert.equal(page.document.getElementById('jwp-people').hidden, true);
    page.socket.receive('participants_update', { participant_count: 3, host_id: 'host' }, { room: 'room-1' });
    assert.ok(page.toasts().includes('Someone joined'));
  });

  it('lists everybody with their state, and escapes names', async () => {
    const page = await inRoom({ room: { people: people('<img src=x onerror=alert(1)>', 'Me') } });
    const row = page.document.getElementById('jwp-people');
    assert.equal(row.hidden, false);
    assert.equal(row.querySelectorAll('.jwp-person').length, 2);
    assert.equal(row.querySelector('img'), null);
    assert.ok(row.querySelectorAll('.jwp-person')[1].querySelector('.jwp-sync-dot.pending'));
    assert.doesNotMatch(row.textContent, /buffering|synced/);
  });

  it('only sends the new messages to servers that know them', async () => {
    const modern = await inRoom();
    const old = await inRoom({ secret: null, room: { people: undefined } });
    for (const page of [modern, old]) {
      page.document.getElementById('jwp-btn-settings').onclick();
      page.document.getElementById('jwp-settings-nickname').value = 'Neo';
      page.document.getElementById('jwp-settings-save').onclick();
      await page.advance(3000);
      page.jwp.playback.reportStatus();
    }
    assert.deepEqual(modern.socket.ofType('set_name').map(m => m.payload.user_name), ['Neo']);
    assert.equal(modern.socket.ofType('client_status').length, 1);
    assert.equal(old.socket.ofType('set_name').length + old.socket.ofType('client_status').length, 0);
  });
});

describe('playback', () => {
  it('offers a button when the browser blocks playback', async () => {
    const page = await inRoom({ room: { media: FILM, people: people('Ann', 'Me') } });
    const video = page.video({ blocked: true });
    page.jwp.utils.getCurrentItemId = () => FILM;
    page.socket.receive('player_event', { action: 'play', position: 5, play_state: 'playing' }, { room: 'room-1' });
    await page.advance(3000);
    const button = page.document.getElementById('jwp-play-prompt');
    assert.ok(button, 'a silent failure leaves a frozen picture');
    video.own.blocked = false;
    button.onclick();
    await settle();
    assert.equal(video.own.paused, false);
    assert.equal(page.document.getElementById('jwp-play-prompt'), null);
  });

  it('gives a seek time to settle before seeking again', async () => {
    const page = await inRoom({ room: { media: FILM, playState: 'playing', position: 100 } });
    const video = page.video({ paused: false, currentTime: 100 });
    page.jwp.utils.getCurrentItemId = () => FILM;
    await page.advance(1000); // joining has a seek of its own
    let seeks = 0;
    let at = 100;
    Object.defineProperty(video, 'currentTime', { get: () => at, set: () => { seeks++; } }); // a stream too slow to get there
    Object.assign(page.state, { lastSyncServerTs: page.now() - 60000, lastSyncPosition: 100, lastSyncPlayState: 'playing',
      syncCooldownUntil: 0, isInitialSync: false, initialSyncUntil: 0, isSyncing: false, isBuffering: false, hasTimeSync: true });
    for (let i = 0; i < 20; i++) { page.jwp.playback.syncLoop(); await page.advance(500); }
    assert.ok(seeks >= 1 && seeks <= 3, `${seeks} seeks in 10 s`);
  });

  it('reports ready once for every title', async () => {
    const page = await inRoom({ room: { media: FILM } });
    page.video({ readyState: 4 });
    let current = FILM;
    page.jwp.utils.getCurrentItemId = () => current;
    page.jwp.playback.syncLoop(); page.jwp.playback.syncLoop();
    page.state.roomMediaId = NEXT;
    page.jwp.playback.syncLoop(); // still on the old title: nothing to promise
    current = NEXT;
    page.jwp.playback.syncLoop(); page.jwp.playback.syncLoop();
    assert.deepEqual(page.socket.ofType('ready').map(m => m.payload.media_id), [FILM, NEXT]);
  });

  it('takes over the host’s audio and subtitles through the server on Jellyfin 12.1+', async () => {
    const calls = [];
    const page = await inRoom({ page: { fetch: async (url, options) => {
      calls.push([String(url), options]);
      return { ok: true, json: async () => [{ Id: 'sess', DeviceId: 'device-1', UserId: '11111111111111111111111111111111',
        NowPlayingItem: { Id: FILM }, PlayState: { AudioStreamIndex: 1, SubtitleStreamIndex: 3 } }] };
    } }, room: { media: FILM } });
    page.jwp.playback.applyInitialTracks({ audio_stream_index: 2, subtitle_stream_index: -1 }, FILM);
    await page.advance(1000);
    const commands = calls.filter(([url]) => url.endsWith('/Sessions/sess/Command')).map(([, o]) => JSON.parse(o.body));
    assert.deepEqual(commands, [
      { Name: 'SetAudioStreamIndex', Arguments: { Index: '2' } },
      { Name: 'SetSubtitleStreamIndex', Arguments: { Index: '-1' } }
    ]);
  });
});

describe('dialogs and lobby', () => {
  it('Enter on Cancel cancels', async () => {
    const page = openPage();
    const answer = page.jwp.ui.confirmAction({ title: 'Delete this room?', danger: true });
    page.key(page.document.querySelector('.jwp-modal-cancel'), 'Enter');
    page.document.querySelector('.jwp-modal-cancel')?.onclick(); // what the browser does next
    assert.equal(await answer, false);
  });

  it('shows the invite link when it cannot be copied', async () => {
    const page = await inRoom({ room: { host: 'me' } });
    await settle(); // the automatic attempt, which has no ShareLinks to talk to
    page.dom.HTMLElement.prototype.select ||= () => {};
    Object.assign(page.state, { inviteRoomId: 'room-1', inviteBaseUrl: 'https://party.test/j/abc', inviteMediaId: '' });
    page.document.execCommand = () => false;
    page.document.getElementById('jwp-btn-invite').onclick();
    await settle();
    assert.equal(page.document.querySelector('.jwp-modal-link')?.getAttribute('value'), 'https://party.test/j/abc');
  });

  it('closes on Escape and on a click elsewhere, unlike a room', async () => {
    const page = openPage();
    await page.connect();
    const panel = page.panel();
    page.jwp.ui.bindLobbyDismiss();
    page.key(page.document.body, 'Escape');
    assert.equal(panel.classList.contains('hide'), true);
    panel.classList.remove('hide');
    page.document.body.dispatchEvent(new page.dom.Event('pointerdown', { bubbles: true }));
    assert.equal(panel.classList.contains('hide'), true);
    panel.classList.remove('hide');
    page.enterRoom({ people: people('Ann', 'Me') });
    page.key(page.document.body, 'Escape');
    assert.equal(panel.classList.contains('hide'), false);
  });

  it('shows what a room is watching', async () => {
    const page = openPage();
    await page.connect();
    page.panel();
    page.socket.receive('room_list', [{ id: 'r', name: 'Ann’s room', count: 1, media_id: FILM }]);
    await settle();
    const item = page.document.querySelector('.jwp-room-item');
    assert.match(item.textContent, /Some Film/);
    assert.match(item.textContent, /1 person/);
  });
});

describe('chat', () => {
  const chatWith = async () => {
    const page = await inRoom();
    const box = () => page.document.getElementById('jwp-chat-messages');
    const sizes = { scrollHeight: 1000, clientHeight: 200, scrollTop: 800 };
    const size = () => { for (const k of Object.keys(sizes)) Object.defineProperty(box(), k, { get: () => sizes[k], set: v => { sizes[k] = v; }, configurable: true }); };
    size();
    let id = 0;
    const say = (text) => page.socket.receive('chat_message', { username: 'Ann', text, message_id: `m${++id}` }, { room: 'room-1', client: 'host' });
    return { page, sizes, say, size };
  };

  it('stays put while somebody reads back, and offers the way down', async () => {
    const { page, sizes, say } = await chatWith();
    say('one');
    assert.equal(sizes.scrollTop, 1000);
    sizes.scrollTop = 100;
    say('two');
    assert.equal(sizes.scrollTop, 100);
    const newer = page.document.getElementById('jwp-chat-newer');
    assert.equal(newer.hidden, false);
    newer.onclick();
    assert.equal(sizes.scrollTop, 1000);
    assert.equal(newer.hidden, true);
  });

  it('keeps the text and focus of somebody typing when the panel redraws', async () => {
    const { page } = await chatWith();
    const input = page.document.getElementById('jwp-chat-input');
    input.value = 'half a sen';
    page.jwp.chat.draftText = input.value;
    Object.defineProperty(page.document, 'activeElement', { value: input, configurable: true });
    let focused = null;
    page.dom.HTMLElement.prototype.focus = function () { focused = this; };
    page.jwp.ui.render(true);
    const after = page.document.getElementById('jwp-chat-input');
    assert.notEqual(after, input);
    assert.equal(after.value, 'half a sen');
    assert.equal(focused, after);
  });

  it('marks unread messages on the arrow while the chat is hidden', async () => {
    const { page, say } = await chatWith();
    const root = page.document.documentElement;
    page.document.getElementById('jwp-btn-hide').onclick({ stopPropagation() {}, preventDefault() {} });
    say('psst');
    assert.equal(root.classList.contains('jwp-chat-unread'), true);
    page.document.getElementById('jwp-chat-reopen').onclick({ stopPropagation() {}, preventDefault() {} });
    assert.equal(root.classList.contains('jwp-chat-unread'), false);
  });

  it('passes on why an invite link would be useless', async () => {
    const advice = 'Tick JellyWatchParty under "Plugin access for guests".';
    const page = openPage({ fetch: async url => /Admin\/Create/.test(url)
      ? { ok: false, status: 409, text: async () => JSON.stringify({ error: advice }) }
      : { ok: false, status: 404, json: async () => ({}) } });
    await page.connect({ clientId: 'host' });
    page.enterRoom({ host: 'host', people: [{ id: 'host', name: 'Me', is_host: true }] });
    await page.panel().querySelector('#jwp-btn-invite').onclick();
    assert.ok(page.toasts().includes(advice), JSON.stringify(page.toasts()));
  });

  it('calls an invited guest without a nickname a guest', async () => {
    const page = openPage();
    await page.connect();
    const account = 'share-d86bef9c727e40968f1154aab9f4e35d';
    const people = [{ id: 'host', name: 'Ann', is_host: true }, { id: 'me', name: 'Me' }, { id: 'g', name: account }];
    page.enterRoom({ host: 'host', people: people.slice(0, 2) });
    const panel = page.panel();
    page.socket.receive('participants_update', { participant_count: 3, host_id: 'host', participants: people, joined: people[2] }, { room: 'room-1' });
    assert.ok(page.toasts().includes('Guest joined'));
    assert.match(panel.querySelector('#jwp-people').textContent, /Guest/);
    assert.doesNotMatch(page.document.body.textContent, /share-d86/);
  });

  it('stops the old film as soon as the room moves on, and leaves its position alone', async () => {
    const [first, second] = ['a'.repeat(32), 'b'.repeat(32)];
    const page = openPage();
    await page.connect();
    const video = page.video({ paused: false, currentTime: 300 });
    page.context.location.hash = '#/video?id=' + first;
    page.enterRoom({ host: 'host', media: first, playState: 'playing', position: 300 });
    await page.advance(1500);
    page.socket.receive('state_update', { media_id: second, position: 1, play_state: 'playing' }, { room: 'room-1' });
    await page.advance(100);
    assert.equal(video.own.paused, true);
    video.own.paused = false; // Jellyfin itself may start it again
    for (let i = 0; i < 5; i++) { await page.advance(1000); page.jwp.playback.syncLoop(); }
    assert.ok(video.own.currentTime >= 300, 'was moved to ' + video.own.currentTime);
  });

  it('presses the Play button people can see, not the one of the previous title', () => {
    const page = openPage({ hash: '#/details?id=' + 'b'.repeat(32) });
    const clicks = [];
    for (const [name, cls] of [['old', 'page hide'], ['new', 'page']]) {
      const details = page.document.createElement('div');
      details.className = cls;
      details.innerHTML = '<div class="mainDetailButtons"><button class="btnPlay"></button></div>';
      page.document.body.appendChild(details);
      const button = details.querySelector('button');
      button.getClientRects = () => (name === 'old' ? [] : [{}]);
      button.click = () => clicks.push(name);
    }
    page.jwp.playback.clickNativePlayButton('b'.repeat(32));
    page.advanceClock(2000);
    page.jwp.playback.clickNativePlayButton('b'.repeat(32));
    assert.deepEqual(clicks, ['new']);
  });

  it('does not take a library or server id for a title', () => {
    for (const hash of ['#/movies?topParentId=' + 'c'.repeat(32), '#/home?serverId=' + 'c'.repeat(32)]) {
      assert.equal(openPage({ hash }).jwp.utils.getCurrentItemId(), null);
    }
  });

  it('asks once per title for a link this host may not make, and less often after other errors', async () => {
    for (const [status, most] of [[403, 1], [500, 7]]) {
      const asked = [];
      const page = openPage({
        fetch: async (url) => {
          if (!/ShareLinks\/Admin\/Create/.test(url)) return { ok: false, status: 404, json: async () => ({}) };
          asked.push(url);
          return { ok: false, status, text: async () => '' };
        }
      });
      await page.connect();
      page.enterRoom({ host: 'me', media: 'a'.repeat(32) });
      await settle();
      asked.length = 0;
      const watch = async (seconds) => {
        for (let i = 0; i < seconds; i++) { page.advanceClock(1000); page.jwp._lifecycle.refreshInvite(false); await settle(); }
      };
      await watch(180);
      assert.ok(asked.length >= 1 && asked.length <= most, `${status}: asked ${asked.length} times`);
      asked.length = 0;
      page.jwp.state.roomMediaId = 'b'.repeat(32);
      await watch(2);
      assert.equal(asked.length, 1, 'a new title is worth another try');
    }
  });
});
