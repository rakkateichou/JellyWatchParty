(() => {
  const JWP = window.JellyWatchParty = window.JellyWatchParty || {};
  const chat = JWP.chat = JWP.chat || { messages: [], unreadCount: 0 };

  const MAX_MESSAGE_LENGTH = 500;

  const send = (text) => {
    const nickname = String(JWP.state.chatNickname || '').trim();
    if (!nickname) {
      JWP.ui.showToast('Choose a nickname before chatting');
      return false;
    }
    if (!text || !text.trim()) return false;
    const trimmed = text.trim();
    if (trimmed.length > MAX_MESSAGE_LENGTH) {
      JWP.ui.showToast(`Message too long (max ${MAX_MESSAGE_LENGTH} characters)`);
      return false;
    }
    if (!JWP.state.ws || JWP.state.ws.readyState !== 1) {
      JWP.ui.showToast('Not connected right now. Your message is still here.');
      return false;
    }
    if (!JWP.state.roomId) {
      JWP.ui.showToast('Not in a room');
      return false;
    }
    const payload = { text: trimmed, username: nickname };
    if (chat.replyTo?.roomId === JWP.state.roomId) payload.reply_to_id = chat.replyTo.id;
    try {
      if (!JWP.actions.send('chat_message', payload)) return false;
    } catch (err) {
      JWP.ui.showToast('Could not send. Your message is still here; try again.');
      return false;
    }
    chat.cancelReply?.();
    chat.draftText = '';
    return true;
  };

  const isChatVisible = () => {
    const chatSection = document.getElementById('jwp-chat-section');
    const panel = document.getElementById(JWP.constants.PANEL_ID);
    return chatSection && panel && !panel.classList.contains('hide');
  };

  const markRead = () => {
    chat.unreadCount = 0;
    updateBadge();
  };

  // A dot on the arrow that brings the chat back.
  const updateBadge = () => {
    const unread = chat.unreadCount > 0;
    document.documentElement?.classList?.toggle('jwp-chat-unread', unread);
    const label = unread ? 'Show chat, new messages' : 'Show chat';
    document.getElementById('jwp-chat-reopen')?.setAttribute?.('aria-label', label);
  };

  Object.assign(chat, { send, isChatVisible, markRead, updateBadge });
})();
