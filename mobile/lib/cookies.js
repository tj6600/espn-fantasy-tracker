// Reading ESPN's sign-in cookies (espn_s2 and SWID) after you sign in inside the app.
//
// Two ways, best first:
// 1. The native cookie store, through @preeternal/react-native-cookie-manager. This
//    sees every cookie, including ones ESPN hides from page scripts. It needs a
//    development build of the app (it isn't included in Expo Go).
// 2. A small script inside the ESPN page that reports document.cookie. Works in Expo
//    Go, but only if ESPN lets page scripts see those cookies.
import { Platform } from 'react-native';

let CookieManager = null;
try {
  // Throws in Expo Go, where the native part isn't installed.
  CookieManager = require('@preeternal/react-native-cookie-manager').default;
} catch {
  CookieManager = null;
}

export const nativeCookiesAvailable = !!CookieManager;

const ESPN_URLS = ['https://www.espn.com', 'https://fantasy.espn.com', 'https://espn.com', 'https://lm-api-reads.fantasy.espn.com'];
const opts = Platform.OS === 'ios' ? { iosCookieStore: 'webKit' } : undefined;

export async function readNativeEspnCookies() {
  if (!CookieManager) return null;
  let espnS2 = null, swid = null;
  for (const url of ESPN_URLS) {
    try {
      const jar = await CookieManager.get(url, opts);
      if (!espnS2 && jar?.espn_s2?.value) espnS2 = jar.espn_s2.value;
      if (!swid && jar?.SWID?.value) swid = jar.SWID.value;
    } catch {
      // keep trying the other ESPN addresses
    }
    if (espnS2 && swid) return { espnS2, swid };
  }
  return null;
}

export async function clearEspnCookies() {
  if (!CookieManager) return;
  try { await CookieManager.clearAll(opts); } catch { /* nothing to clear */ }
}

// Injected into ESPN's pages; posts document.cookie back to the app every second.
export const cookieReaderScript = `(function () {
  if (!/(^|\\.)espn\\.com$/.test(location.hostname)) return;
  function send() { try { window.ReactNativeWebView.postMessage(document.cookie || ''); } catch (e) {} }
  send(); setInterval(send, 1000);
})(); true;`;

export function parseCookieString(str) {
  const out = {};
  for (const part of String(str || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}
