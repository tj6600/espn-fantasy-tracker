// Keeps the ESPN sign-in (espn_s2 + SWID) in the phone's secure storage
// (Keychain on iPhone, Keystore on Android). Nothing else is saved.
import * as SecureStore from 'expo-secure-store';

const KEY = 'espnAuth';

export async function loadAuth() {
  try {
    const raw = await SecureStore.getItemAsync(KEY);
    const a = raw ? JSON.parse(raw) : null;
    return a && a.espnS2 && a.swid ? a : null;
  } catch {
    return null;
  }
}

export async function saveAuth(auth) {
  await SecureStore.setItemAsync(KEY, JSON.stringify({ espnS2: auth.espnS2, swid: auth.swid }));
}

export async function clearAuth() {
  try { await SecureStore.deleteItemAsync(KEY); } catch { /* already gone */ }
}
