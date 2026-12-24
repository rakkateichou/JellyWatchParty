(() => {
  const JWP = window.JellyWatchParty = window.JellyWatchParty || {};
  const state = JWP.state;

  const cleanupPanel = () => {
    const lc = JWP._lifecycle;
    if (lc && lc.panelStopPropagation) {
      const panel = document.getElementById(JWP.constants.PANEL_ID);
      if (panel) {
        panel.removeEventListener('click', lc.panelStopPropagation);
        panel.removeEventListener('mousedown', lc.panelStopPropagation);
        panel.removeEventListener('keydown', lc.panelStopPropagation);
        panel.removeEventListener('keyup', lc.panelStopPropagation);
        panel.removeEventListener('keypress', lc.panelStopPropagation);
        panel.removeEventListener('wheel', lc.panelStopPropagation);
        panel.removeEventListener('mousewheel', lc.panelStopPropagation);
      }
      lc.panelStopPropagation = null;
    }
  };

  const cleanup = () => {
    JWP.chat?.destroyEmoteAutocomplete?.();
    JWP.ui?.cleanupPlaybackStatus?.();
    const lc = JWP._lifecycle;
    JWP.ui?.unbindLobbyDismiss?.();
    if (lc) {
      lc.clearAllIntervals();
      window.removeEventListener?.('online', lc.wake);
      document.removeEventListener?.('visibilitychange', lc.wake);
    }
    if (JWP.ui && JWP.ui.disconnectToolbarObserver) JWP.ui.disconnectToolbarObserver();
    if (state.pendingActionTimer) {
      clearTimeout(state.pendingActionTimer);
      state.pendingActionTimer = null;
    }
    if (lc) lc.hadVideoElement = false;
    state.roomJoinPending = false;
    state.waitingForTitle = false;
    state.pendingJoinRoomId = '';
    state.inviteJoinActive = false;
    JWP.ui?.updateWaitingRoom?.();
    state.roomJoinActive = false;
    JWP.playback?.releaseJoinPlayback?.();
    JWP.app?.setJoinLaunchScreen?.(false);
    if (JWP.actions?.disconnect) JWP.actions.disconnect();
    else if (state.ws) {
      state.ws.close();
      state.ws = null;
    }
    cleanupPanel();
    JWP.playback?.cleanupVideoListeners?.();
    if (JWP.cursor && JWP.cursor.cleanup) JWP.cursor.cleanup();
    if (JWP.p2p?.reset) JWP.p2p.reset();
    state.bound = false;
    state.initialized = false;
  };

  JWP.app = JWP.app || {};
  Object.assign(JWP.app, { cleanup });
})();
