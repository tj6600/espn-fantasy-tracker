'use strict';
// Reads your espn.com sign-in cookies and fills them into the stats site open in
// the current tab. Nothing is sent anywhere by the extension itself; the site sends
// them to its own server only when you load a league.
const msg = (text, cls) => { const m = document.getElementById('msg'); m.textContent = text; m.className = cls || ''; };

async function getCookie(name) {
  for (const url of ['https://www.espn.com/', 'https://fantasy.espn.com/', 'https://espn.com/']) {
    const c = await chrome.cookies.get({ url, name });
    if (c && c.value) return c.value;
  }
  return null;
}

document.getElementById('go').addEventListener('click', async () => {
  const btn = document.getElementById('go');
  btn.disabled = true;
  try {
    const espnS2 = await getCookie('espn_s2');
    const swid = await getCookie('SWID');
    if (!espnS2 || !swid) throw new Error('No ESPN sign-in found. Sign in at espn.com in this browser first.');
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || !/^https?:/.test(tab.url || '')) throw new Error('Open the stats site in this tab first.');
    const [res] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      args: [decodeURIComponent(espnS2), decodeURIComponent(swid)],
      func: (s2, sw) => {
        const a = document.getElementById('espnS2'), b = document.getElementById('swid');
        if (!a || !b) return false;
        a.value = s2; b.value = sw;
        try { localStorage.setItem('espnS2', s2); localStorage.setItem('swid', sw); } catch { /* storage blocked */ }
        window.dispatchEvent(new CustomEvent('espn-connected'));
        return true;
      },
    });
    if (!res || !res.result) throw new Error('This tab isn\'t the Fantasy League Stats site.');
    msg('Connected. Load your league.', 'ok');
  } catch (e) {
    msg(e.message, 'err');
  } finally {
    btn.disabled = false;
  }
});
