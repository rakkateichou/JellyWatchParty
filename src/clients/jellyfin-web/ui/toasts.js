(() => {
  const JWP = window.JellyWatchParty = window.JellyWatchParty || {};
  const ui = JWP.ui = JWP.ui || {};
  const utils = JWP.utils;

  const dismiss = (toast) => {
    if (!toast.parentNode) return;
    toast.classList.add('jwp-toast-out');
    setTimeout(() => toast.remove(), 300);
  };

  // Long enough to read: "Ann left" is gone quickly, an explanation stays.
  const readingTime = (text) => Math.min(8000, Math.max(2200, 1200 + text.length * 55));

  const MAX_SYSTEM_TOASTS = 3;
  const showToast = (message) => {
    const text = String(message ?? '');
    if (!text) return;
    let stack = document.getElementById('jwp-system-toasts');
    if (!stack) {
      stack = document.createElement('div');
      stack.id = 'jwp-system-toasts';
      document.body.appendChild(stack);
    }
    const shown = [...stack.children].filter(el => !el.classList.contains('jwp-toast-out'));
    // The same thing twice in a row says nothing new.
    shown.filter(el => el.textContent === text).forEach(el => el.remove());
    if (shown.length >= MAX_SYSTEM_TOASTS) dismiss(shown[0]);
    const toast = document.createElement('div');
    toast.className = 'jwp-toast-system';
    toast.setAttribute('role', 'status');
    toast.textContent = text;
    toast.onclick = () => dismiss(toast);
    stack.appendChild(toast);
    setTimeout(() => dismiss(toast), readingTime(text));
  };

  // The browser refused to start the video without a click on the page.
  const PLAY_PROMPT_ID = 'jwp-play-prompt';
  let promptedVideo = null;
  const dismissPlayPrompt = () => {
    promptedVideo?.removeEventListener?.('playing', dismissPlayPrompt);
    promptedVideo = null;
    document.getElementById(PLAY_PROMPT_ID)?.remove();
  };
  const promptPlay = (video) => {
    if (document.getElementById(PLAY_PROMPT_ID)) return;
    const button = document.createElement('button');
    button.type = 'button';
    button.id = PLAY_PROMPT_ID;
    button.innerHTML = '<svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5.5v13a1 1 0 0 0 1.54.84l10-6.5a1 1 0 0 0 0-1.68l-10-6.5A1 1 0 0 0 8 5.5z"/></svg><span>Join playback</span>';
    ui.stopPlayerCapture?.(button);
    button.onclick = () => {
      dismissPlayPrompt();
      utils.playVideo(utils.getVideo() || video);
    };
    promptedVideo = video;
    video?.addEventListener?.('playing', dismissPlayPrompt);
    document.body.appendChild(button);
    button.focus?.({ preventScroll: true });
  };

  const getToastContainer = () => {
    let container = document.getElementById('jwp-toast-container');
    if (!container) {
      container = document.createElement('div');
      container.id = 'jwp-toast-container';
      container.className = 'jwp-toast-container';
      document.body.appendChild(container);
    }
    return container;
  };

  const showChatToast = (username, text) => {
    const container = getToastContainer();
    const toast = document.createElement('div');
    toast.className = 'jwp-toast';
    toast.innerHTML = `<span class="jwp-toast-username" style="--jwp-user-color:${utils.userColor(username)}">${utils.escapeHtml(username)}</span><span class="jwp-toast-text">${utils.escapeHtml(text)}</span>`;
    toast.onclick = () => {
      toast.classList.add('jwp-toast-out');
      setTimeout(() => toast.remove(), 300);
    };
    container.appendChild(toast);
    setTimeout(() => {
      if (toast.parentNode) {
        toast.classList.add('jwp-toast-out');
        setTimeout(() => toast.remove(), 300);
      }
    }, 5000);
    const toasts = container.querySelectorAll('.jwp-toast:not(.jwp-toast-out)');
    if (toasts.length > 5) {
      const oldest = toasts[0];
      oldest.classList.add('jwp-toast-out');
      setTimeout(() => oldest.remove(), 300);
    }
  };

  Object.assign(ui, { showToast, showChatToast, promptPlay, dismissPlayPrompt });
})();
