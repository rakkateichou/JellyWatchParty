(() => {
  const JWP = window.JellyWatchParty = window.JellyWatchParty || {};
  const h = JWP._wsHandlers = JWP._wsHandlers || {};
  const state = JWP.state;
  const ui = JWP.ui;

  h.handleRoomList = (msg) => {
    state.rooms = msg.payload || [];
    if (!state.inRoom) ui.updateRoomListUI();
    ui.renderHomeWatchParties();
  };

  h.handleClientHello = (msg) => {
    if (msg.payload && msg.payload.client_id) {
      state.clientId = msg.payload.client_id;
      state.resumeSecret = msg.payload.resume_secret || '';
      try { window.sessionStorage?.setItem('jwp_tab_client_id', state.clientId); } catch (_) {}
      ui.render();
    }
  };

  const applyParticipants = (payload) => {
    if (payload.host_id) state.roomHostId = payload.host_id;
    state.isHost = state.roomHostId === state.clientId;
    if (payload.participant_count !== undefined) state.participantCount = payload.participant_count;
    if (Array.isArray(payload.participants)) state.participants = payload.participants;
    state.lastParticipantCount = state.participantCount;
    if (JWP.p2p?.syncPeers) JWP.p2p.syncPeers(payload.peer_ids || []);
    if (state.inRoom) ui.updateParticipants?.();
  };

  h.handleParticipantsUpdate = (msg) => {
    const payload = msg.payload || {};
    const wasHost = state.isHost;
    const previousCount = state.lastParticipantCount;
    applyParticipants(payload);
    // Newer servers name whoever just arrived and stay quiet about people who
    // merely reconnected; with older ones a higher count is all there is.
    if (payload.joined) ui.showToast(`${JWP.utils.personName(payload.joined.name)} joined`);
    else if (!payload.participants && previousCount && state.participantCount > previousCount) {
      ui.showToast('Someone joined');
    }
    // A newcomer inherits the host's audio and subtitles; make sure the room
    // knows the current ones and not those from when the title started.
    if (state.isHost && payload.joined) JWP.utils?.refreshServerNowPlaying?.();
    if (wasHost !== state.isHost) ui.render(true);
  };

  h.handleInviteUpdate = (msg) => {
    const inviteUrl = msg.payload?.invite_url;
    if (!inviteUrl || msg.room !== state.roomId) return;
    state.inviteRoomId = state.roomId;
    state.inviteBaseUrl = inviteUrl;
    state.invitePromise = null;
  };

  h.handleClientLeft = (msg) => {
    applyParticipants(msg.payload || {});
    if (state.inRoom) ui.showToast(`${JWP.utils.personName(msg.payload?.name)} left`);
  };

  h.handleRoomClosed = (msg) => {
    JWP.guestLockdown?.endGuestSession?.(msg.payload?.reason || 'This room is closed. Ask the owner for a new invitation.');
    JWP.actions.forgetRoom();
    ui.showToast(msg.payload?.reason || 'The room was closed');
    ui.render();
  };

  h.handleHostChanged = (msg) => {
    if (!msg.payload) return;
    const wasHost = state.isHost;
    applyParticipants(msg.payload);
    if (state.isHost && !wasHost) {
      ui.showToast('You are now the host');
      if (!state.guestMode && ui.prepareInviteLink) {
        ui.prepareInviteLink().catch(err => {
          console.warn('[JellyWatchParty] Invite pre-generation failed after host change:', err);
        });
      }
    } else if (!state.isHost) {
      ui.showToast(`${JWP.utils.personName(msg.payload.host_name)} is now the host`);
    }
    // Force a full re-render: the fast-render path only checks
    // state.inRoom, not state.isHost, so host-only UI such as Copy link
    // won't otherwise flip.
    ui.render(true);
  };

  h.handleError = (msg) => {
    const message = msg.payload?.message || 'Unknown error';
    console.error('[JellyWatchParty] Server error:', message);
    if (state.inRoom && !state.reconnecting && !state.roomJoinPending && !state.pendingJoinRoomId && !state.inviteJoinActive) {
      ui.showToast(message);
      return;
    }
    // The room we were in or on our way to won't have us: it closed while we
    // were away, or the invitation is old. Don't leave its shell on screen.
    JWP.guestLockdown?.endGuestSession?.(message);
    JWP.actions.forgetRoom();
    ui.showToast(message);
    ui.render(true);
  };
})();
