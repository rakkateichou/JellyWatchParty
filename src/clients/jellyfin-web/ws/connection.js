(() => {
  const JWP = window.JellyWatchParty = window.JellyWatchParty || {};
  const actions = JWP.actions = JWP.actions || {};
  const state = JWP.state;
  const utils = JWP.utils;
  const ui = JWP.ui;
  const {
    DEFAULT_WS_URL, RECONNECT_BASE_MS, RECONNECT_MAX_MS, RECONNECT_ROOM_MAX_MS,
    CONNECT_TIMEOUT_MS, PONG_TIMEOUT_MS, PING_INIT_MS, PING_STABLE_MS, PING_STABLE_AFTER
  } = JWP.constants;

  const CLIENT_ID_STORAGE_KEY = 'jwp_tab_client_id';
  let reconnectTimer = null;
  let connectTimer = null;
  let pongTimer = null;
  let connectStartedAt = 0;
  let signedOutChecks = 0;
  let connectionGeneration = 0;
  const recentMessageIds = new Map();
  const MESSAGE_ID_TTL_MS = 30000;

  const generateUuid = () => {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') {
      return window.crypto.randomUUID();
    }
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
      const r = (Math.random() * 16) | 0;
      const v = c === 'x' ? r : (r & 0x3) | 0x8;
      return v.toString(16);
    });
  };

  const getPersistentClientId = () => {
    try {
      let id = window.sessionStorage.getItem(CLIENT_ID_STORAGE_KEY);
      if (!id) {
        id = generateUuid();
        window.sessionStorage.setItem(CLIENT_ID_STORAGE_KEY, id);
      }
      return id;
    } catch (err) {
      if (!state.sessionOnlyClientId) state.sessionOnlyClientId = generateUuid();
      return state.sessionOnlyClientId;
    }
  };

  const withClientId = (baseUrl, clientId) => {
    const separator = baseUrl.includes('?') ? '&' : '?';
    return `${baseUrl}${separator}client_id=${encodeURIComponent(clientId)}`;
  };

  const ping = () => actions.send('ping', { client_ts: utils.nowMs() });

  // A socket can look open for minutes after the network under it has gone
  // (Wi-Fi to mobile data, a laptop waking up). Only an answer proves it lives.
  const expectAnswer = (timeoutMs) => {
    if (pongTimer) return;
    const askedAt = utils.nowMs();
    const socket = state.ws;
    pongTimer = setTimeout(() => {
      pongTimer = null;
      if (!socket || state.ws !== socket || state.lastMessageAt >= askedAt) return;
      loseConnection('no answer');
    }, timeoutMs);
  };

  const clearConnectionTimers = () => {
    clearTimeout(pongTimer);
    clearTimeout(connectTimer);
    pongTimer = connectTimer = null;
  };

  const dropSocket = () => {
    clearConnectionTimers();
    if (!state.ws) return;
    state.ws.onclose = state.ws.onopen = state.ws.onmessage = state.ws.onerror = null;
    state.ws.close();
    state.ws = null;
  };

  const loseConnection = (reason) => {
    dropSocket();
    onWsClose({ code: 0, reason });
  };

  const onWsOpen = (token) => {
    console.log('[JellyWatchParty] WebSocket connected');
    clearConnectionTimers();
    state.isConnecting = false;
    state.reconnectAttempts = 0;
    if (utils.flushLogBuffer) utils.flushLogBuffer();
    const authPayload = {};
    if (token) authPayload.token = token;
    if (state.userName) authPayload.user_name = state.userName;
    if (state.userId) authPayload.user_id = state.userId;
    // Takes our seat back at once, even if the server hasn't noticed yet that
    // the previous socket is gone.
    if (state.resumeSecret) authPayload.resume_secret = state.resumeSecret;
    if (Object.keys(authPayload).length > 0) {
      state.ws.send(JSON.stringify({ type: 'auth', payload: authPayload, ts: utils.nowMs() }));
    }
    ping();
    // Invite joins do not depend on the player being mounted. Joining here
    // gets the host's paused/playing position while Jellyfin constructs the
    // native player instead of adding another UI polling interval to startup.
    if (state.pendingJoinRoomId && actions.joinRoom) {
      const roomId = state.pendingJoinRoomId;
      if (actions.joinRoom(roomId)) state.pendingJoinRoomId = '';
    }
    schedulePing();
    ui.render();
  };

  const scheduleReconnect = () => {
    if (!state.autoReconnect) return;
    const delay = Math.min(
      RECONNECT_BASE_MS * Math.pow(2, state.reconnectAttempts),
      state.inRoom ? RECONNECT_ROOM_MAX_MS : RECONNECT_MAX_MS
    );
    state.reconnectAttempts++;
    console.log(`[JellyWatchParty] Reconnecting in ${delay}ms (attempt ${state.reconnectAttempts})`);
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(() => { reconnectTimer = null; connect(); }, delay);
  };

  const onWsClose = (e) => {
    console.log('[JellyWatchParty] WebSocket closed:', e.code, e.reason);
    clearConnectionTimers();
    state.isConnecting = false;
    state.successfulPings = 0;
    // The two clocks don't move apart because a socket closed: keep the offset
    // so playback stays on the host's timeline, and measure afresh later.
    state.timeSyncSamples = [];
    state.hasTimeSync = false;
    state.authToken = null;
    state.readyRoomId = '';
    state.reportedStatus = '';
    if (state.coordinatedPlayPending && !state.pendingPlayUntil) {
      // The shared start will never arrive; don't leave the host on a still.
      JWP.playback?.releaseHeldHost?.();
    }
    if (state.inRoom && state.roomId && !state.guestClosedMessage) {
      // Nobody's film stops for this. Everyone keeps playing on the last known
      // timeline, and the room state after rejoining settles any difference.
      state.reconnecting = true;
      state.pendingJoinRoomId = state.roomId;
    }
    JWP.p2p?.reset?.();
    ui.render();
    scheduleReconnect();
  };

  const isDuplicate = (msg) => {
    const id = msg?.payload?._jwp_message_id;
    if (!id || typeof id !== 'string') return false;
    const now = Date.now();
    for (const [knownId, seenAt] of recentMessageIds) {
      if (now - seenAt > MESSAGE_ID_TTL_MS) recentMessageIds.delete(knownId);
    }
    if (recentMessageIds.has(id)) return true;
    recentMessageIds.set(id, now);
    return false;
  };

  const handleIncomingMessage = (msg, source = 'ws') => {
    // Chat merges the direct copy with server-assigned IDs and reply snapshots.
    if (msg.type === 'chat_message') {
      if (msg.payload) JWP.chat?.receive(msg, source);
      return;
    }
    if (isDuplicate(msg)) return;
    const video = utils.getVideo();
    const h = JWP._wsHandlers;
    switch (msg.type) {
      case 'room_list': h.handleRoomList(msg); break;
      case 'client_hello': h.handleClientHello(msg); break;
      case 'room_state': h.handleRoomState(msg, video); break;
      case 'participants_update': h.handleParticipantsUpdate(msg); break;
      case 'client_left': h.handleClientLeft(msg); break;
      case 'room_closed': h.handleRoomClosed(msg); break;
      case 'host_changed': h.handleHostChanged(msg); break;
      case 'player_event': h.handlePlayerEvent(msg, video); break;
      case 'state_update': h.handleStateUpdate(msg, video); break;
      case 'pong': h.handlePong(msg); break;
      case 'cursor_update': if (JWP.cursor && msg.payload) JWP.cursor.receive(msg); break;
      case 'rtc_signal': if (JWP.p2p?.handleSignal) JWP.p2p.handleSignal(msg); break;
      case 'invite_update': h.handleInviteUpdate(msg); break;
      case 'error': h.handleError(msg); break;
    }
  };

  // The signed-in account: '' on the login page, null while Jellyfin's own
  // client isn't there to ask.
  const signedInUserId = () => {
    const apiClient = window.ApiClient;
    if (typeof apiClient?.accessToken !== 'function') return null;
    return apiClient.accessToken() ? (apiClient.getCurrentUserId?.() || '') : '';
  };

  const connect = async () => {
    if (state.isConnecting) return;
    if (state.ws && state.ws.readyState === WebSocket.OPEN) return;
    state.isConnecting = true;
    connectStartedAt = utils.nowMs();
    const generation = ++connectionGeneration;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = null;
    dropSocket();
    let token = state.authToken;
    if (!token) {
      token = await actions.fetchAuthToken();
    }
    if (generation !== connectionGeneration) return;
    if (!token && signedInUserId() === '') {
      // Nobody is signed in, so there is no party to connect to yet.
      // followLogin() picks this up as soon as somebody is.
      state.isConnecting = false;
      return;
    }
    if (!token && (state.authEnabled || state.partyRefused)) {
      // The server wants a token and Jellyfin couldn't give us one just now,
      // for example while it restarts. Going in without one only gets us
      // turned away, which would look like the room had disappeared.
      state.isConnecting = false;
      if (state.partyRefused) ui.render();
      scheduleReconnect();
      return;
    }
    state.connectedUserId = signedInUserId() || '';
    const wsUrl = state.wsUrl || DEFAULT_WS_URL;
    const fullWsUrl = withClientId(wsUrl, getPersistentClientId());
    // Only validate an explicit admin-configured URL - DEFAULT_WS_URL is derived
    // from the page's own location, so it's reachable by definition.
    const urlWarnings = state.wsUrl ? utils.validateWsUrl(state.wsUrl) : [];
    urlWarnings.forEach((w) => console.warn('[JellyWatchParty] WARNING:', w));
    if (urlWarnings.length > 0 && state.reconnectAttempts === 0 && ui && ui.showToast) {
      ui.showToast(`Session Server URL problem: ${urlWarnings[0]}`);
    }
    try {
      state.ws = new WebSocket(fullWsUrl);
    } catch (err) {
      console.error('[JellyWatchParty] Failed to create WebSocket:', err);
      state.isConnecting = false;
      scheduleReconnect();
      return;
    }
    const socket = state.ws;
    connectTimer = setTimeout(() => {
      connectTimer = null;
      if (state.ws === socket && socket.readyState !== WebSocket.OPEN) loseConnection('timed out');
    }, CONNECT_TIMEOUT_MS);
    state.ws.onopen = () => { if (state.ws === socket) onWsOpen(token); };
    state.ws.onerror = () => console.warn('[JellyWatchParty] WebSocket error');
    state.ws.onclose = e => { if (state.ws === socket) onWsClose(e); };
    state.ws.onmessage = (e) => {
      if (state.ws !== socket) return;
      state.lastMessageAt = utils.nowMs();
      try {
        const msg = JSON.parse(e.data);
        if (!state.inRoom || msg.room === state.roomId || !msg.room || msg.type === 'room_state') {
          handleIncomingMessage(msg, 'ws');
        }
      } catch (err) {
        console.error('[JellyWatchParty] Failed to handle message:', err);
      }
    };
  };

  const schedulePing = () => {
    if (state.intervals.ping) clearInterval(state.intervals.ping);
    const interval = state.successfulPings >= PING_STABLE_AFTER
      ? PING_STABLE_MS
      : PING_INIT_MS;
    state.intervals.ping = setInterval(() => {
      if (state.ws && state.ws.readyState === 1) {
        ping();
        expectAnswer(PONG_TIMEOUT_MS);
      }
    }, interval);
  };

  // The network came back or the tab was opened again: find out now whether
  // the connection survived instead of waiting for the next timer.
  const wake = () => {
    if (!state.initialized || !state.autoReconnect) return;
    if (state.ws?.readyState === 1) {
      clearTimeout(pongTimer);
      pongTimer = null;
      ping();
      expectAnswer(PONG_TIMEOUT_MS / 2);
      return;
    }
    if (state.isConnecting) {
      if (utils.nowMs() - connectStartedAt < 3000) return;
      state.isConnecting = false;
    }
    state.reconnectAttempts = 0;
    connect();
  };

  const disconnect = () => {
    connectionGeneration++;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = null;
    dropSocket();
    state.isConnecting = false;
  };

  // Jellyfin is a single-page app: people sign in, sign out and switch
  // accounts without a page load, and the party connection has to follow.
  const followLogin = () => {
    if (state.guestMode || state.inviteJoinActive || state.isConnecting) return;
    const userId = signedInUserId();
    if (userId === null) return;
    if (userId === '') {
      if (!state.connectedUserId) return;
      // Look twice: the client can be between sessions for a moment.
      if (++signedOutChecks < 2) return;
      signedOutChecks = 0;
      if (state.inRoom) actions.leaveRoom?.();
      disconnect();
      state.connectedUserId = '';
      state.authToken = null;
      state.resumeSecret = '';
      state.rooms = [];
      ui.render(true);
      return;
    }
    signedOutChecks = 0;
    if (userId === state.connectedUserId) return;
    const sameUser = state.ws?.readyState === 1
      && utils.normalizeItemId?.(userId) === utils.normalizeItemId?.(state.userId);
    if (sameUser) {
      state.connectedUserId = userId;
      return;
    }
    if (state.inRoom) actions.leaveRoom?.();
    disconnect();
    state.authToken = null;
    state.resumeSecret = '';
    state.reconnectAttempts = 0;
    connect();
  };

  Object.assign(actions, { connect, disconnect, schedulePing, handleIncomingMessage, wake, followLogin });
})();
