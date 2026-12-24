(() => {
  const JWP = window.JellyWatchParty = window.JellyWatchParty || {};
  const ui = JWP.ui = JWP.ui || {};
  const utils = JWP.utils;

  // Shows a dialog on top of everything. `body` and `actions` are HTML;
  // resolves to true when closed with the submit button.
  const openDialog = ({ role, title, body, actions, onOpen }) => new Promise((resolve) => {
    const previousFocus = document.activeElement;
    const overlay = document.createElement('div');
    overlay.className = 'jwp-modal-overlay';
    overlay.innerHTML = `
      <div class="jwp-modal" role="${role}" aria-modal="true" aria-labelledby="jwp-dialog-title">
        <div class="jwp-modal-title" id="jwp-dialog-title">${utils.escapeHtml(title || '')}</div>
        ${body}
        <div class="jwp-modal-actions">${actions}</div>
      </div>
    `;

    const close = (submitted) => {
      overlay.remove();
      document.removeEventListener('keydown', onKeydown, true);
      previousFocus?.focus?.({ preventScroll: true });
      resolve(submitted);
    };
    // Enter is left to the focused button. Treating it as "confirm" wherever
    // the focus is would delete a room from its Cancel button.
    const onKeydown = (event) => {
      event.stopPropagation(); // the player behind has shortcuts of its own
      if (event.key === 'Escape') {
        event.preventDefault();
        close(false);
        return;
      }
      if (event.key !== 'Tab') return;
      const stops = [...overlay.querySelectorAll('button, input')];
      const index = stops.indexOf(document.activeElement);
      event.preventDefault();
      stops[(index + (event.shiftKey ? -1 : 1) + stops.length) % stops.length]?.focus();
    };

    const submit = overlay.querySelector('.jwp-modal-submit');
    if (submit) submit.onclick = () => close(true);
    overlay.querySelector('.jwp-modal-cancel').onclick = () => close(false);
    overlay.onclick = (event) => { if (event.target === overlay) close(false); };
    document.addEventListener('keydown', onKeydown, true);
    document.body.appendChild(overlay);
    if (onOpen) onOpen(overlay);
    else overlay.querySelector('.jwp-modal-cancel').focus();
  });

  const confirmAction = ({
    title,
    message = '',
    submitLabel = 'Confirm',
    cancelLabel = 'Cancel',
    danger = false
  } = {}) => openDialog({
    role: 'alertdialog',
    title,
    body: `<div class="jwp-modal-copy">${utils.escapeHtml(message)}</div>`,
    actions: `<button type="button" class="jwp-btn secondary jwp-modal-cancel">${utils.escapeHtml(cancelLabel)}</button>
      <button type="button" class="jwp-btn${danger ? ' danger' : ''} jwp-modal-submit">${utils.escapeHtml(submitLabel)}</button>`
  });

  // For browsers that won't let a page write to the clipboard.
  const showLink = (link) => openDialog({
    role: 'dialog',
    title: 'Invite link',
    body: `<input type="text" class="jwp-input jwp-modal-link" readonly aria-label="Invite link" value="${utils.escapeHtml(link)}">`,
    actions: '<button type="button" class="jwp-btn secondary jwp-modal-cancel">Close</button>',
    onOpen: (overlay) => {
      const input = overlay.querySelector('.jwp-modal-link');
      input.onfocus = () => input.select?.();
      input.focus();
    }
  });

  Object.assign(ui, { confirmAction, showLink });
})();
