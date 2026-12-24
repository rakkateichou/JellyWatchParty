(() => {
  const JWP = window.JellyWatchParty = window.JellyWatchParty || {};
  const actions = JWP.actions = JWP.actions || {};
  const state = JWP.state;
  const utils = JWP.utils;

  const p2pEligible = (type, payload) => {
    if (type === 'chat_message') return !payload?.reply_to_id;
    if (type === 'cursor_update') return true;
    // Keep cancellation ordered after the scheduled Play on every guest's
    // WebSocket; a faster peer copy could otherwise overtake that Play.
    return type === 'player_event' && payload?.action !== 'play' && !payload?.coordinated_cancel;
  };

  const messageId = () => {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') {
      return window.crypto.randomUUID();
    }
    return `${state.clientId || 'client'}-${utils.nowMs()}-${Math.random().toString(36).slice(2)}`;
  };

  const send = (type, payload = {}, roomOverride = null) => {
    if (!state.ws || state.ws.readyState !== 1) return false;
    const directPayload = type === 'chat_message' || p2pEligible(type, payload)
      ? { ...payload, _jwp_message_id: payload._jwp_message_id || messageId() }
      : payload;
    const message = {
      type,
      room: roomOverride || state.roomId,
      payload: directPayload,
      ts: utils.nowMs()
    };
    if (state.clientId) message.client = state.clientId;
    // WebRTC is only an optimistic low-latency copy. The WebSocket send is
    // always retained so the server can validate, persist and fan out every
    // event when a direct route is unavailable.
    state.ws.send(JSON.stringify(message));
    if (p2pEligible(type, directPayload) && JWP.p2p?.broadcast) {
      JWP.p2p.broadcast(message);
    }
    return true;
  };

  const displayName = () => state.chatNickname
    || state.userName
    || window.ApiClient?._currentUser?.Name
    || 'Anonymous';

  const createRoom = async () => {
    if (state.creatingRoom) return false;
    if (!state.ws || state.ws.readyState !== 1) {
      JWP.ui?.showToast?.('Can’t reach the watch party server. Trying again…');
      actions.wake?.();
      return false;
    }
    state.creatingRoom = true;
    JWP.ui?.updateRoomListUI?.();
    try {
      // Only a running player can have a title the page itself doesn't know:
      // on Jellyfin 12.1+ the id may have to come from the server. Anywhere
      // else that lookup just delays the room by seconds.
      let mediaId = null;
      try {
        mediaId = utils.resolveCurrentItemId && /^#\/(?:video|playback)(?:[/?]|$)/i.test(window.location.hash || '')
          ? await utils.resolveCurrentItemId()
          : utils.getCurrentItemId();
      } catch (e) {
        mediaId = utils.getCurrentItemId();
      }
      // Resolve the item id before reading the position: it can take a moment.
      const v = utils.getVideo();
      const payload = {
        start_pos: v ? v.currentTime : 0,
        media_id: mediaId,
        user_name: displayName()
      };
      JWP.playback?.addTrackSnapshot?.(payload);
      return send('create_room', payload);
    } finally {
      state.creatingRoom = false;
      JWP.ui?.updateRoomListUI?.();
    }
  };

  const joinRoom = (id) => {
    // Rejoining after a dropped connection must not undo the audio and
    // subtitle choices somebody has made since they first came in.
    if (!state.inRoom || state.roomId !== id) JWP.playback?.resetInitialTrackSync?.();
    state.roomId = id;
    // Invite links already launch playback before joining. A normal lobby/card
    // join waits for room_state so we can distinguish the host from a follower
    // and only move followers into the dedicated player layout.
    state.roomJoinPending = !state.inviteJoinActive && !state.pendingJoinRoomId;
    const sent = send('join_room', { user_name: displayName() }, id);
    if (!sent) {
      state.roomJoinPending = false;
      if (!state.inRoom && !state.pendingJoinRoomId) state.roomId = '';
    }
    return sent;
  };

  // Everything this page knows about the room it is in, gone. Shared by
  // leaving, the room being closed, and finding out it no longer exists.
  const forgetRoom = () => {
    if (JWP.ui && JWP.ui.resetPreparedInvite) JWP.ui.resetPreparedInvite();
    state.inRoom = false;
    state.reconnecting = false;
    state.roomId = '';
    state.roomHostId = '';
    state.isHost = false;
    state.isRoomOwner = false;
    state.roomMediaId = '';
    state.previousTitle = null;
    state.roomTracks = null;
    state.waitingForTitle = false;
    state.pendingJoinRoomId = '';
    state.inviteJoinActive = false;
    state.roomJoinPending = false;
    state.roomJoinActive = false;
    JWP.ui?.updateWaitingRoom?.();
    JWP.playback?.releaseJoinPlayback?.();
    JWP.app?.setJoinLaunchScreen?.(false);
    JWP.ui?.dismissPlayPrompt?.();
    state.chatSettingsOpen = false;
    state.panelCollapsed = false;
    state.participants = null;
    state.participantCount = 0;
    state.lastParticipantCount = 0;
    state.reportedStatus = '';
    state.mediaChangeToken += 1;
    state.readyRoomId = '';
    state.isInitialSync = false;
    state.initialSyncUntil = 0;
    state.initialSyncTargetPos = 0;
    state.syncCooldownUntil = 0;
    state.hardSeekUntil = 0;
    state.hardSeekStreak = 0;
    state.syncStatus = 'synced';
    state.pendingPlayUntil = 0;
    state.coordinatedPlayPending = false;
    state.coordinatedPlayRequestId = '';
    state.coordinatedPlayStarting = false;
    state.currentDrift = 0;
    JWP.playback?.resetInitialTrackSync?.();
    if (state.pendingActionTimer) {
      clearTimeout(state.pendingActionTimer);
      state.pendingActionTimer = null;
    }
    JWP.chat?.clear?.();
    JWP.cursor?.reset?.();
    JWP.p2p?.reset?.();
  };

  const leaveRoom = () => {
    JWP.guestLockdown?.endGuestSession?.('You left this room. Open an invitation to join again.');
    send('leave_room');
    forgetRoom();
    const panel = document.getElementById(JWP.constants.PANEL_ID);
    if (panel) panel.classList.add('hide');
    JWP.ui?.render?.(true);
  };

  const deleteRoom = () => {
    if (!state.inRoom || !state.roomId) return false;
    if (!state.isRoomOwner) {
      JWP.ui?.showToast?.('Only the room owner can delete this room');
      return false;
    }
    return send('delete_room');
  };

  Object.assign(actions, { send, createRoom, joinRoom, leaveRoom, forgetRoom, deleteRoom });
})();
