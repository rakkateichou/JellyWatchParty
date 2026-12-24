(() => {
  const JWP = window.JellyWatchParty = window.JellyWatchParty || {};
  const ui = JWP.ui = JWP.ui || {};
  const state = JWP.state;
  const utils = JWP.utils;

  const joinRoomFromList = (room) => {
    if (JWP.actions?.joinRoom?.(room.id) === false) {
      ui.showToast('Can’t reach the watch party server. Trying again…');
      JWP.actions.wake?.();
    }
  };

  const updateCreateButton = () => {
    const button = document.getElementById('jwp-btn-create');
    if (!button) return;
    button.disabled = !!state.creatingRoom;
    button.textContent = state.creatingRoom ? 'Creating room…' : 'Create room';
  };

  const emptyLobbyText = () => {
    if (state.ws?.readyState === 1) return 'No rooms yet. Create one and send your friends the link.';
    return state.reconnectAttempts > 2
      ? 'Can’t reach the watch party server. Still trying…'
      : 'Connecting…';
  };

  const updateRoomListUI = () => {
    updateCreateButton();
    const roomList = document.getElementById('jwp-room-list');
    if (!roomList) return;
    if (state.rooms.length === 0) {
      roomList.innerHTML = `<div class="jwp-empty-state">${emptyLobbyText()}</div>`;
      return;
    }
    roomList.innerHTML = '';
    state.rooms.forEach(room => {
      const item = document.createElement('div');
      item.className = 'jwp-room-item';
      item.innerHTML = `
        <div class="jwp-room-poster" aria-hidden="true"></div>
        <div class="jwp-room-text">
          <div class="jwp-room-name">${utils.escapeHtml(room.name)}</div>
          <div class="jwp-room-title" hidden></div>
          <div class="jwp-room-meta">${room.count === 1 ? '1 person' : `${room.count} people`}</div>
        </div>
        <button type="button" class="jwp-btn secondary">Join</button>`;
      item.onclick = () => joinRoomFromList(room);
      roomList.appendChild(item);
      if (room.media_id) {
        utils.getItemInfo?.(room.media_id).then((info) => {
          if (!info) return;
          const title = item.querySelector('.jwp-room-title');
          title.textContent = info.title;
          title.hidden = false;
          if (info.image) item.querySelector('.jwp-room-poster').style.backgroundImage = `url("${info.image}")`;
        });
      }
    });
  };

  const buildCardHtml = (room) => {
    return `
      <div class="cardBox cardBox-bottompadded">
        <div class="cardScalable">
          <div class="cardPadder cardPadder-overflowPortrait">
            <span class="cardImageIcon material-icons groups jwp-card-icon" aria-hidden="true"></span>
          </div>
          <div class="cardImageContainer coveredImage cardContent jwp-card-image-container" style="background-color:#1a1a1a;">
            <div class="innerCardFooter">
              <div class="cardText" style="color:#69f0ae;font-weight:600;">
                <span class="material-icons" style="font-size:14px;vertical-align:middle;">groups</span>
                ${room.count} watching
              </div>
            </div>
          </div>
          <div class="cardOverlayContainer itemAction">
            <button class="cardOverlayButton cardOverlayButton-hover cardOverlayFab-primary jwp-join-btn paper-icon-button-light">
              <span class="material-icons cardOverlayButtonIcon cardOverlayButtonIcon-hover play_arrow" aria-hidden="true"></span>
            </button>
          </div>
        </div>
        <div class="cardText cardTextCentered cardText-first jwp-card-name">
          <bdi>${utils.escapeHtml(room.name)}</bdi>
        </div>
        <div class="cardText cardTextCentered cardText-secondary jwp-card-media">
          <bdi class="jwp-media-title">${room.media_id ? 'Loading...' : 'No media'}</bdi>
        </div>
      </div>
    `;
  };

  const attachMediaInfo = (card, mediaId) => {
    if (!mediaId || !window.ApiClient) return;
    const userId = window.ApiClient.getCurrentUserId?.() || window.ApiClient._currentUserId;
    if (!userId) return;
    window.ApiClient.getItem(userId, mediaId).then(item => {
      const titleEl = card.querySelector('.jwp-media-title');
      if (titleEl && item?.Name) {
        titleEl.textContent = item.Name;
      }
      const containerEl = card.querySelector('.jwp-card-image-container');
      const iconEl = card.querySelector('.jwp-card-icon');
      if (containerEl && item?.ImageTags?.Primary) {
        const serverUrl = window.ApiClient._serverAddress || window.ApiClient.serverAddress?.() || '';
        const imageUrl = `${serverUrl}/Items/${mediaId}/Images/Primary?fillHeight=237&fillWidth=158&quality=96&tag=${item.ImageTags.Primary}`;
        containerEl.style.backgroundImage = `url("${imageUrl}")`;
        if (iconEl) iconEl.style.display = 'none';
      }
    }).catch(() => {
      const titleEl = card.querySelector('.jwp-media-title');
      if (titleEl) titleEl.textContent = 'Unknown';
    });
  };

  // Navigates to the item's details page and presses its Play button once the
  // page has rendered. Works without any jellyfin-web internals, so it is also
  // the last-resort playback path for guests (see playback/play.js).
  const openDetailsAndPlay = (mediaId) => {
    if (!mediaId) return;
    const serverId = window.ApiClient?.serverId?.() || window.ApiClient?._serverInfo?.Id || '';
    console.log('[JellyWatchParty] Navigating to details page');
    window.location.hash = `#/details?id=${mediaId}&serverId=${serverId}`;
    let attempts = 0;
    const maxAttempts = 50;
    const checkInterval = setInterval(() => {
      attempts++;
      const itemName = document.querySelector('.itemName bdi');
      const playBtn = document.querySelector('.mainDetailButtons .btnPlay, .mainDetailButtons button[data-action="resume"], .mainDetailButtons button[data-action="play"]');
      if (playBtn && itemName && itemName.textContent.trim()) {
        console.log('[JellyWatchParty] Play button found and page ready, clicking it');
        clearInterval(checkInterval);
        playBtn.click();
      } else if (attempts >= maxAttempts) {
        console.log('[JellyWatchParty] Play button not found or page not ready after 5s, giving up');
        clearInterval(checkInterval);
      }
    }, 100);
  };

  const attachCardHandlers = (card, room) => {
    const joinBtn = card.querySelector('.jwp-join-btn');
    if (joinBtn) {
      joinBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        console.log('[JellyWatchParty] Play button clicked for room:', room.id, 'media:', room.media_id);
        if (!room.media_id) {
          ui.showToast('No media in this room');
          return;
        }
        joinRoomFromList(room);
      });
    }
    card.addEventListener('click', (e) => {
      if (e.target.closest('.jwp-join-btn')) return;
      if (room.media_id && window.Emby && window.Emby.Page) {
        window.Emby.Page.show('/details?id=' + room.media_id);
      }
    });
  };

  const createRoomCard = (room, index) => {
    const card = document.createElement('div');
    card.className = 'card overflowPortraitCard card-hoverable card-withuserdata jwp-room-card';
    card.dataset.index = index;
    card.dataset.roomId = room.id;
    card.dataset.mediaId = room.media_id || '';
    card.dataset.count = room.count;
    card.innerHTML = buildCardHtml(room);
    attachMediaInfo(card, room.media_id);
    attachCardHandlers(card, room);
    return card;
  };

  Object.assign(ui, { updateRoomListUI, createRoomCard });
})();
