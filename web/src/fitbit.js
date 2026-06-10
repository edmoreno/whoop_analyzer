// Optional Fitbit sync — OAuth2 PKCE entirely in the browser.
//
// This is the only part of the app that touches the network, it is opt-in,
// and it talks exclusively to fitbit.com/api.fitbit.com to fetch YOUR data
// into the page. The token never leaves this browser (localStorage).
//
// Setup: dev.fitbit.com -> Register an App -> type "Personal" (unlocks your
// own intraday data) -> redirect URL = this page's exact URL.

const AUTH_URL = 'https://www.fitbit.com/oauth2/authorize';
const TOKEN_URL = 'https://api.fitbit.com/oauth2/token';
const API = 'https://api.fitbit.com';
const SCOPES = 'heartrate activity';
const LS_TOKEN = 'whoops_fitbit_token';
const LS_CLIENT = 'whoops_fitbit_client';
const SS_VERIFIER = 'whoops_fitbit_verifier';

const b64url = (bytes) => btoa(String.fromCharCode(...bytes))
  .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

const pageUrl = () => window.location.origin + window.location.pathname;

export const getClientId = () => localStorage.getItem(LS_CLIENT) || '';
export const getToken = () => JSON.parse(localStorage.getItem(LS_TOKEN) || 'null');
export function disconnect() {
  localStorage.removeItem(LS_TOKEN);
}

export async function beginAuth(clientId) {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(48)));
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  sessionStorage.setItem(SS_VERIFIER, verifier);
  localStorage.setItem(LS_CLIENT, clientId);
  const q = new URLSearchParams({
    response_type: 'code', client_id: clientId, scope: SCOPES,
    redirect_uri: pageUrl(),
    code_challenge: b64url(new Uint8Array(digest)),
    code_challenge_method: 'S256',
  });
  window.location.assign(`${AUTH_URL}?${q}`);
}

async function tokenRequest(fields) {
  const r = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields),
  });
  if (!r.ok) throw new Error(`fitbit token request failed (${r.status})`);
  const tok = await r.json();
  tok.expires_at = Date.now() + (tok.expires_in - 60) * 1000;
  localStorage.setItem(LS_TOKEN, JSON.stringify(tok));
  return tok;
}

/** Call on page load; completes the redirect leg. Returns true if it did. */
export async function handleRedirect() {
  const code = new URLSearchParams(window.location.search).get('code');
  const verifier = sessionStorage.getItem(SS_VERIFIER);
  if (!code || !verifier) return false;
  sessionStorage.removeItem(SS_VERIFIER);
  window.history.replaceState({}, '', pageUrl());
  await tokenRequest({
    client_id: getClientId(), grant_type: 'authorization_code',
    code, code_verifier: verifier, redirect_uri: pageUrl(),
  });
  return true;
}

async function accessToken() {
  let tok = getToken();
  if (!tok) throw new Error('not connected to Fitbit');
  if (Date.now() > tok.expires_at && tok.refresh_token) {
    tok = await tokenRequest({
      client_id: getClientId(), grant_type: 'refresh_token',
      refresh_token: tok.refresh_token,
    });
  }
  return tok.access_token;
}

async function intraday(day, resource) {
  const token = await accessToken();
  const r = await fetch(
    `${API}/1/user/-/activities/${resource}/date/${day}/1d/1min.json`,
    { headers: { Authorization: `Bearer ${token}` } });
  if (!r.ok) throw new Error(`fitbit ${resource} ${day} failed (${r.status})`);
  const data = await r.json();
  return (data[`activities-${resource}-intraday`] || {}).dataset || [];
}

/**
 * Fetch `days` days ending today; returns {hrFile, stepsFile} as in-memory
 * CSV Files that drop straight into the normal pipeline. Timestamps are in
 * the Fitbit profile's local time — set the matching timezone in options.
 */
export async function fetchRange(days, onProgress) {
  const hr = ['timestamp,bpm'];
  const steps = ['timestamp,steps'];
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(Date.now() - i * 86400000);
    const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const [h, s] = await Promise.all([intraday(day, 'heart'), intraday(day, 'steps')]);
    for (const p of h) hr.push(`${day}T${p.time},${p.value}`);
    for (const p of s) if (p.value) steps.push(`${day}T${p.time},${p.value}`);
    if (onProgress) onProgress((days - i) / days);
  }
  if (hr.length === 1) {
    throw new Error('Fitbit returned no intraday HR — is the app type "Personal"?');
  }
  return {
    hrFile: new File([hr.join('\n')], 'fitbit_hr.csv'),
    stepsFile: new File([steps.join('\n')], 'fitbit_steps.csv'),
  };
}
