import { timingSafeEqual } from 'node:crypto';
import { config } from '../config.js';
import { sha256 } from '../lib/tokens.js';

/**
 * Constant-time comparison against SELFHOST_PAIRING_SECRET. Both sides are
 * hashed first so the comparison is over fixed-length buffers and the secret's
 * length never leaks through timing.
 */
export function pairingSecretMatches(given: string): boolean {
  if (!config.pairingEnabled) return false;
  return timingSafeEqual(sha256(given), sha256(config.pairingSecret));
}

function escapeAttribute(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

const sourceHref = escapeAttribute(config.sourceUrl);

/**
 * The Clerk-free sign-in page, served at /connect when a pairing secret is
 * set. Deliberately a single self-contained string: a self-hosted server has
 * no asset pipeline, and nothing from the query string is ever interpolated
 * server-side — the script reads the parameters from location itself. The only
 * interpolated value is the operator's SOURCE_URL, which AGPL section 13 needs
 * this page to offer.
 */
export const PAIRING_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Link this device — SSH Client</title>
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
  form { display: grid; gap: 10px; }
  input, button {
    font: inherit; padding: 10px 12px; border-radius: 6px;
    border: 1px solid #1f2532; background: #11151f; color: #e8edf5;
  }
  button {
    background: #d3963f; color: #0b0e14; border-color: #d3963f;
    font-weight: 600; cursor: pointer;
  }
  button:disabled { opacity: .6; cursor: default; }
  .msg { margin-top: 14px; min-height: 20px; font-size: 14px; }
  .bad { color: #e5787d; }
  .ok { color: #7fc08a; }
  footer { margin-top: 26px; font-size: 13px; color: #6d7789; }
  footer a { color: #9aa4b5; }
</style>
</head>
<body>
<main>
  <h1>Link this device</h1>
  <p id="intro">Enter the pairing secret from this server's environment.</p>
  <form id="form" hidden>
    <input id="secret" type="password" autocomplete="off" autofocus
           placeholder="Pairing secret" aria-label="Pairing secret">
    <button id="submit" type="submit">Link device</button>
  </form>
  <div class="msg" id="msg"></div>
  <footer>
    sshclient-backend &middot; AGPL-3.0 &middot;
    <a href="${sourceHref}" rel="noopener noreferrer">source code</a>
  </footer>
</main>
<script>
  var params = new URLSearchParams(location.search);
  var challenge = params.get('challenge') || '';
  var state = params.get('state') || '';
  var device = (params.get('device') || 'Desktop').slice(0, 100);
  var form = document.getElementById('form');
  var msg = document.getElementById('msg');
  var submit = document.getElementById('submit');

  function fail(text) {
    msg.className = 'msg bad';
    msg.textContent = text;
  }

  // Same shape the desktop app sends: base64url SHA-256 of its PKCE verifier.
  if (!/^[A-Za-z0-9_-]{43}\$/.test(challenge) || !state || state.length > 128) {
    document.getElementById('intro').textContent =
      'Open this page from the desktop app: Settings \\u2192 Account \\u2192 Sign in.';
    fail('Missing or malformed link parameters.');
  } else {
    form.hidden = false;
  }

  form.addEventListener('submit', function (event) {
    event.preventDefault();
    submit.disabled = true;
    msg.className = 'msg';
    msg.textContent = 'Linking\\u2026';

    fetch('/v1/auth/selfhost/pair', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        secret: document.getElementById('secret').value,
        code_challenge: challenge,
        device_name: device,
      }),
    })
      .then(function (res) {
        return res.json().then(function (data) { return { status: res.status, data: data }; });
      })
      .then(function (result) {
        if (result.status === 401) throw new Error('Wrong pairing secret.');
        if (result.status === 501) throw new Error('Pairing is disabled on this server.');
        if (result.status !== 200) throw new Error(result.data.error || 'Pairing failed.');
        msg.className = 'msg ok';
        msg.textContent = 'Linked. Returning to SSH Client\\u2026';
        location.href = 'sshclient://signed-in?code=' + encodeURIComponent(result.data.code) +
          '&state=' + encodeURIComponent(state);
      })
      .catch(function (err) {
        submit.disabled = false;
        fail(err.message);
      });
  });
</script>
</body>
</html>
`;
