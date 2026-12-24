(() => {
  const JWP = window.JellyWatchParty = window.JellyWatchParty || {};
  const playback = JWP.playback = JWP.playback || {};
  const utils = JWP.utils;

  const PLAY_BUTTON_SELECTOR = [
    '.mainDetailButtons .btnPlay',
    '.mainDetailButtons button[data-action="resume"]',
    '.mainDetailButtons button[data-action="play"]'
  ].join(',');

  const NATIVE_BUTTON_SETTLE_MS = 750;
  const NATIVE_LAUNCH_COOLDOWN_MS = 8000;
  const JOIN_HOLD_POLL_MS = 50;

  let joinHoldTimer = null;

  // Jellyfin's native Play action always begins at 0:00. Invitations invoke
  // that action before room_state arrives, so keep the newly-created player
  // paused until the host's authoritative position and play state are applied.
  // The index.html bootstrap also catches the very first play event, before
  // this module has loaded; this poll covers player replacement and retries.
  const pauseJoinPlayback = () => {
    if (!JWP.state?.roomJoinActive || JWP.state.isHost) return;
    const video = utils.getVideo?.() || document.querySelector('video');
    if (!video || video.paused !== false) return;
    utils.startSyncing?.(500);
    try { video.pause(); } catch (err) {}
  };

  const holdJoinPlayback = () => {
    pauseJoinPlayback();
    if (!joinHoldTimer) joinHoldTimer = setInterval(pauseJoinPlayback, JOIN_HOLD_POLL_MS);
  };

  const releaseJoinPlayback = () => {
    if (!joinHoldTimer) return;
    clearInterval(joinHoldTimer);
    joinHoldTimer = null;
  };

  const isVideoPage = () => {
    const onVideoRoute = /^#\/(?:video|playback)(?:[/?]|$)/i.test(window.location.hash || '');
    const video = utils.getVideo?.() || document.querySelector('video');
    if (!video) return false;
    if (video.__owpNativeAdapter) return onVideoRoute;
    const container = video.closest?.('.videoPlayerContainer');
    // Before the first `playing` event, Jellyfin prepares a fullscreen player
    // over the details route. A paused-room join must recognize that player
    // without mistaking an old retained video for a newly launched session.
    const openingPlayer = JWP.state.roomJoinActive
      && container?.classList?.contains('videoPlayerContainer-onTop');
    if (!onVideoRoute && !openingPlayer) return false;
    if (!container) return true;
    if (container.hidden) return false;
    if (typeof window.getComputedStyle !== 'function') return true;
    const style = window.getComputedStyle(container);
    // The invite cover hides body content until this very player is ready.
    // Its inherited visibility must not keep readiness waiting for the cover
    // timeout; an actually removed/hidden player still does not qualify.
    const covered = document.documentElement?.classList?.contains('jwp-invite-launching')
      || document.documentElement?.classList?.contains('jwp-party-guest');
    return style.display !== 'none' && (style.visibility !== 'hidden' || covered);
  };

  // After the room moves on, the page can already show the new title while the
  // player still holds the one before it. The same <video> may be used for
  // both, so tell them apart by what it has loaded.
  const isPreviousTitle = (video) => {
    const previous = JWP.state.previousTitle;
    if (!previous || !video) return false;
    const playerRoute = /^#\/(?:video|playback)(?:[/?]|$)/i.test(window.location.hash || '');
    if (video === previous.video && (video.currentSrc || '') === previous.src
        && !(playerRoute && utils.getCurrentItemId() === JWP.state.roomMediaId)) return true;
    JWP.state.previousTitle = null;
    return false;
  };

  const openReadyPlayer = (video) => {
    if (!JWP.state.roomJoinActive || !video || video.readyState < 2) return;
    if (/^#\/(?:video|playback)(?:[/?]|$)/i.test(window.location.hash || '')) return;
    if (!video.closest?.('.videoPlayerContainer')?.classList?.contains('videoPlayerContainer-onTop')) return;
    // Jellyfin normally opens this route on `playing`. We already have a
    // native session, but deliberately held it paused to follow the host.
    const room = JWP.state.roomId || JWP.state.pendingJoinRoomId;
    const media = JWP.state.roomMediaId;
    window.location.hash = `#/video?jwpRoom=${encodeURIComponent(room)}&jwpMedia=${encodeURIComponent(media)}`;
  };

  const clickNativePlayButton = (itemId) => {
    const normalizedItemId = utils.normalizeItemId?.(itemId) || itemId;
    if ((utils.normalizeItemId?.(utils.getCurrentItemId()) || utils.getCurrentItemId()) !== normalizedItemId) return false;
    const state = JWP.state;
    // Jellyfin binds this handler before the item request completes. It keeps
    // the control hidden until its item model exists; clicking earlier throws
    // and wastes a full launch cooldown before retrying. The page of the title
    // before this one can still be in the document too, hidden in the same way.
    const usable = (candidate) => candidate && !candidate.disabled
      && !candidate.classList?.contains('hide') && !candidate.closest?.('.hide')
      && !(candidate.getClientRects && candidate.getClientRects().length === 0);
    const button = document.querySelectorAll
      ? [...document.querySelectorAll(PLAY_BUTTON_SELECTOR)].find(usable)
      : document.querySelector(PLAY_BUTTON_SELECTOR);
    if (!usable(button)) return false;
    const now = Date.now();
    if (state.nativeButtonItemId !== normalizedItemId) {
      state.nativeButtonItemId = normalizedItemId;
      state.nativeButtonReadyAt = now;
      return false;
    }
    // Jellyfin inserts the button before the details-page controller finishes
    // binding its delegated click action. Let the same button remain available
    // briefly so a single synthetic click starts one playback session instead
    // of racing the handler or repeatedly restarting transcodes.
    if (now - state.nativeButtonReadyAt < NATIVE_BUTTON_SETTLE_MS) return false;
    if (state.nativeLaunchItemId === normalizedItemId && now < state.nativeLaunchUntil) return true;
    state.nativeLaunchItemId = normalizedItemId;
    state.nativeLaunchUntil = now + NATIVE_LAUNCH_COOLDOWN_MS;
    button.click();
    console.log('[JellyWatchParty] Playback started via Jellyfin Play button');
    return true;
  };

  const openItemDetails = (itemId) => {
    const normalizedItemId = utils.normalizeItemId?.(itemId) || itemId;
    const alreadyOnDetails = /^#\/details(?:[/?]|$)/i.test(window.location.hash || '');
    const currentItemId = utils.normalizeItemId?.(utils.getCurrentItemId()) || utils.getCurrentItemId();
    if (alreadyOnDetails && currentItemId === normalizedItemId) return false;
    const state = JWP.state;
    const roomId = state.roomId || state.pendingJoinRoomId || '';
    const apiClient = window.ApiClient;
    const serverId = apiClient?.serverId?.() || apiClient?._serverId || '';
    const params = [`id=${encodeURIComponent(normalizedItemId)}`];
    if (roomId) params.push(`jwpRoom=${encodeURIComponent(roomId)}`);
    params.push(`jwpMedia=${encodeURIComponent(normalizedItemId)}`);
    if (serverId) params.push(`serverId=${encodeURIComponent(serverId)}`);
    window.location.hash = `#/details?${params.join('&')}`;
    return true;
  };

  const tryPlayMethods = (pm, item) => {
    const playOptions = { startPositionTicks: 0 };
    const errors = [];
    if (typeof pm.play === 'function') {
      try {
        pm.play({ items: [item], ...playOptions });
        console.log('[JellyWatchParty] Playback started via pm.play({ items })');
        return { success: true, errors };
      } catch (err) {
        errors.push({ method: 'play({ items })', error: err.message });
      }
      try {
        pm.play({ item: item, ...playOptions });
        console.log('[JellyWatchParty] Playback started via pm.play({ item })');
        return { success: true, errors };
      } catch (err) {
        errors.push({ method: 'play({ item })', error: err.message });
      }
      const itemId = item?.Id || item?.id;
      if (itemId) {
        try {
          pm.play({ ids: [itemId], ...playOptions });
          console.log('[JellyWatchParty] Playback started via pm.play({ ids })');
          return { success: true, errors };
        } catch (err) {
          errors.push({ method: 'play({ ids })', error: err.message });
        }
      }
    }
    if (typeof pm.playItems === 'function') {
      try {
        pm.playItems([item], 0);
        console.log('[JellyWatchParty] Playback started via pm.playItems()');
        return { success: true, errors };
      } catch (err) {
        errors.push({ method: 'playItems()', error: err.message });
      }
    }
    return { success: false, errors };
  };

  const playItem = (item) => {
    const pm = utils.getPlaybackManager();
    if (!pm) {
      console.warn('[JellyWatchParty] Playback failed: PlaybackManager not available');
      return false;
    }
    const result = tryPlayMethods(pm, item);
    if (!result.success) {
      console.error('[JellyWatchParty] All playback methods failed:', result.errors);
      if (JWP.ui && JWP.ui.showToast) {
        JWP.ui.showToast('Failed to start playback. Try refreshing the page.');
      }
    }
    return result.success;
  };

  // How long a sent PlayNow command blocks re-sending for the same item. The
  // player normally opens well within this window; the id check in
  // ensurePlayback stops further attempts once it has.
  const PLAY_COMMAND_GUARD_MS = 15000;
  // A session that can't take commands won't learn it within the 250 ms until
  // the next attempt, so don't ask the server about it every time.
  const NO_REMOTE_RETRY_MS = 3000;
  let noRemoteUntil = 0;
  const TICKS_PER_SECOND = 10000000;

  const toStartTicks = (startPos) => {
    const seconds = Number(startPos);
    if (!Number.isFinite(seconds) || seconds <= 0) return 0;
    return Math.floor(seconds * TICKS_PER_SECOND);
  };

  // Jellyfin 12.1+ does not expose playbackManager globally. Instead, ask the
  // server to send a PlayNow command to this browser's own session;
  // jellyfin-web handles that remote-control command itself and opens the
  // player. Resolves to true once the server accepted the command.
  const playViaSessionCommand = async (itemId, startPos = 0) => {
    const state = JWP.state;
    const now = utils.nowMs();
    if (state.playCommandItemId === itemId) {
      if (now < state.playCommandUntil) return true;
      // A successful HTTP response only acknowledges delivery. If no player
      // appeared during the guard window, use the native launch path.
      return false;
    }
    if (!utils.getOwnSession || !utils.apiFetch || now < noRemoteUntil) return false;
    let session = null;
    try {
      session = await utils.getOwnSession();
    } catch (e) {
      session = null;
    }
    if (!session || !session.id || session.supportsRemoteControl === false) {
      noRemoteUntil = now + NO_REMOTE_RETRY_MS;
      console.warn('[JellyWatchParty] This session takes no play command (yet), using the Play button');
      return false;
    }
    if (session.nowPlayingItemId === itemId) {
      // Already playing it (e.g. started by hand before joining); don't
      // restart the player.
      state.serverNowPlayingId = itemId;
      return true;
    }
    const params = new URLSearchParams({
      playCommand: 'PlayNow',
      itemIds: itemId,
      startPositionTicks: String(toStartTicks(startPos)),
      ...playback.takeInitialTracks?.()
    });
    const path = `/Sessions/${encodeURIComponent(session.id)}/Playing?${params.toString()}`;
    try {
      const res = await utils.apiFetch(path, { method: 'POST' });
      if (!res || !res.ok) {
        console.warn('[JellyWatchParty] PlayNow session command rejected:', res && res.status);
        return false;
      }
    } catch (err) {
      console.warn('[JellyWatchParty] PlayNow session command failed:', err && err.message);
      return false;
    }
    state.playCommandItemId = itemId;
    state.playCommandUntil = utils.nowMs() + PLAY_COMMAND_GUARD_MS;
    console.log('[JellyWatchParty] Playback requested via PlayNow session command');
    return true;
  };

  const ensurePlayback = (itemId, startPos = 0, attempt = 0) => {
    if (JWP.state.guestClosedMessage) return;
    const state = JWP.state;
    const normalizedItemId = utils.normalizeItemId?.(itemId) || itemId;
    if (!normalizedItemId) return;
    if (state.waitingForTitle) return;
    if ((state.inRoom || state.inviteJoinActive) && state.roomMediaId
        && state.roomMediaId !== normalizedItemId) return;
    if (state.roomJoinActive) holdJoinPlayback();
    // The same item id can mean either "already playing" or merely "open on
    // its details page". Jellyfin's SPA can retain a hidden <video> element
    // on details pages, so the player route is the authoritative distinction.
    // Guest invitation links need this path to start the episode they landed on.
    const currentItemId = utils.normalizeItemId?.(utils.getCurrentItemId()) || utils.getCurrentItemId();
    if (currentItemId === normalizedItemId && isVideoPage()) return;
    if (state.joiningItemId === normalizedItemId) return;
    const retry = () => {
      if (attempt < 80) setTimeout(() => ensurePlayback(normalizedItemId, startPos, attempt + 1), 250);
      else JWP.ui?.showToast?.('Tap Play to continue the watch party.');
    };

    if (state.guestMode && JWP.guestLockdown?.hasMediaAccess && state.guestReadyMediaId !== normalizedItemId) {
      if (state.guestAccessCheckingId === normalizedItemId) return;
      state.guestAccessCheckingId = normalizedItemId;
      JWP.guestLockdown.hasMediaAccess(normalizedItemId).then(allowed => {
        if (allowed) state.guestReadyMediaId = normalizedItemId;
      }).finally(() => {
        if (state.guestAccessCheckingId === normalizedItemId) state.guestAccessCheckingId = '';
        retry();
      });
      return;
    }

    // Modern Jellyfin exposes playback through this browser's session. Guests
    // retain the native details-page path if their policy rejects remote control.
    if (!utils.getPlaybackManager()) {
      // Legacy clients and the invitation bootstrap can already have a native
      // Play button ready. Keep that synchronous path when session APIs are absent.
      if (!utils.getOwnSession || !window.ApiClient?.deviceId) {
        if (clickNativePlayButton(normalizedItemId)) return;
        openItemDetails(normalizedItemId);
        retry();
        return;
      }
      state.joiningItemId = normalizedItemId;
      playViaSessionCommand(normalizedItemId, startPos).then((ok) => {
        if (ok) { retry(); return; }
        if (!clickNativePlayButton(normalizedItemId)) {
          openItemDetails(normalizedItemId);
          retry();
        }
      }).finally(() => { state.joiningItemId = ''; });
      return;
    }

    if (!window.ApiClient) {
      retry();
      return;
    }
    const userId = ApiClient.getCurrentUserId?.() || ApiClient._currentUserId;
    if (!userId) {
      retry();
      return;
    }
    state.joiningItemId = normalizedItemId;
    ApiClient.getItem(userId, normalizedItemId).then((item) => {
      if (!playItem(item)) retry();
    }).catch(() => {
      retry();
    }).finally(() => {
      state.joiningItemId = '';
    });
  };

  Object.assign(playback, {
    isVideoPage,
    playItem,
    playViaSessionCommand,
    clickNativePlayButton,
    isPreviousTitle,
    ensurePlayback,
    openReadyPlayer,
    holdJoinPlayback,
    releaseJoinPlayback
  });
})();
