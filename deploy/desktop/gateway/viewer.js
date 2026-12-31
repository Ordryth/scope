import RFB from '/novnc/core/rfb.js';

const [id, ticket, mode] = globalThis.location.hash.slice(1).split('.');
globalThis.history.replaceState(null, '', '/connect');
const message = globalThis.document.getElementById('status');
if (!/^[a-f0-9-]{36}$/.test(id) || !/^[a-zA-Z0-9_-]{43}$/.test(ticket)) {
  message.textContent = 'Open this desktop from its SCOPE session to connect.';
} else if (mode === 'download') {
  message.textContent = 'Downloading your Workspace archive…';
  const form = globalThis.document.createElement('form');
  form.method = 'POST';
  form.action = '/archive/' + id;
  const field = globalThis.document.createElement('input');
  field.type = 'hidden';
  field.name = 'ticket';
  field.value = ticket;
  form.appendChild(field);
  globalThis.document.body.appendChild(form);
  form.submit();
} else {
  const target = new globalThis.URL('/display/' + id, globalThis.location.origin);
  target.protocol = target.protocol === 'https:' ? 'wss:' : 'ws:';
  const rfb = new RFB(globalThis.document.getElementById('screen'), target.href, {
    wsProtocols: ['binary', 'scope.' + ticket],
  });
  rfb.scaleViewport = true;
  const clipboard = globalThis.document.getElementById('clipboard');
  const text = globalThis.document.getElementById('text');
  globalThis.document
    .getElementById('paste')
    .addEventListener('click', () => rfb.clipboardPasteFrom(text.value));
  rfb.addEventListener('clipboard', (event) => {
    text.value = event.detail.text;
  });
  rfb.addEventListener('connect', () => {
    message.textContent = '';
    clipboard.hidden = false;
  });
  rfb.addEventListener('disconnect', () => {
    clipboard.hidden = true;
    message.textContent = 'Disconnected. Open the desktop again from SCOPE to reconnect.';
  });
}
