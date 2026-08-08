import { config } from '../config.js';

function escapeAttribute(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

const sourceHref = escapeAttribute(config.sourceUrl);

/**
 * The page a share link lands on, served at /join. Its only job is to hand the
 * link to the desktop app.
 *
 * Both the share id and the session key ride in the URL *fragment*, which
 * browsers never put on the wire: this page's own server learns neither which
 * share is being opened nor the key that decrypts it. The script below reads
 * them from `location.hash` and hands them to the app through the sshclient://
 * scheme. Nothing is fetched, and nothing is interpolated server-side.
 *
 * Deployments with a web frontend serve their own version of this page; this
 * one exists so a self-hosted server needs no second deploy to make sharing
 * work.
 */
export const JOIN_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<meta name="referrer" content="no-referrer">
<title>Join a terminal — SSH Client</title>
<style>
  :root { color-scheme: dark; }
  body {
    margin: 0; min-height: 100vh; display: grid; place-items: center;
    background: #0b0e14; color: #e8edf5; padding: 24px;
    font: 15px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  }
  main { width: 100%; max-width: 380px; }
  h1 { font-size: 19px; margin: 0 0 6px; }
  p { color: #9aa4b5; margin: 0 0 18px; }
  button {
    font: inherit; padding: 10px 12px; border-radius: 6px; width: 100%;
    background: #d3963f; color: #0b0e14; border: 1px solid #d3963f;
    font-weight: 600; cursor: pointer;
  }
  .msg { margin-top: 14px; min-height: 20px; font-size: 14px; }
  .bad { color: #e5787d; }
  footer { margin-top: 26px; font-size: 13px; color: #6d7789; }
  footer a { color: #9aa4b5; }
</style>
</head>
<body>
<main>
  <h1>Join a shared terminal</h1>
  <p id="intro">Opening SSH Client&hellip; you can close this tab once it does.</p>
  <button id="open" type="button" hidden>Open in SSH Client</button>
  <div class="msg" id="msg"></div>
  <footer>
    sshclient-backend &middot; AGPL-3.0 &middot;
    <a href="${sourceHref}" rel="noopener noreferrer">source code</a>
  </footer>
</main>
<script>
  var params = new URLSearchParams(location.hash.replace(/^#/, ''));
  var share = params.get('s') || '';
  var key = params.get('k') || '';
  var msg = document.getElementById('msg');
  var open = document.getElementById('open');

  // Shapes the desktop app produces: shr_ + 22 base64url chars, and a 32-byte
  // key as 43 base64url chars.
  if (!/^shr_[A-Za-z0-9_-]{22}\$/.test(share) || !/^[A-Za-z0-9_-]{43}\$/.test(key)) {
    document.getElementById('intro').textContent = 'This link is incomplete.';
    msg.className = 'msg bad';
    msg.textContent = 'Ask whoever shared it to send the whole link, including everything after the #.';
  } else {
    var target = 'sshclient://join?s=' + encodeURIComponent(share) + '&k=' + encodeURIComponent(key);
    open.hidden = false;
    open.addEventListener('click', function () { location.href = target; });
    // Browsers vary on whether a custom scheme may fire without a click, so
    // the button stays as the fallback either way.
    location.href = target;
  }

  // The key must not survive in history or in anything the user might copy on.
  if (location.hash) history.replaceState(null, '', location.pathname);
</script>
</body>
</html>
`;
