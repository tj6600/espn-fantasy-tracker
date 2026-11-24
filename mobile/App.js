// Fantasy League Stats phone app.
//
// It shows the stats site inside the app, and adds the one thing a website can't do:
// you sign in to ESPN on ESPN's own page inside the app, and the app picks up the
// espn_s2 and SWID sign-in cookies by itself. They're kept in the phone's secure
// storage and handed to the stats site the same way the Connect ESPN extension does,
// so private leagues and exact trades just work. No cookie copying.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Alert, Linking, Pressable, StyleSheet, Text, View, useColorScheme } from 'react-native';
import { StatusBar } from 'expo-status-bar';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { WebView } from 'react-native-webview';
import Constants from 'expo-constants';
import { clearAuth, loadAuth, saveAuth } from './lib/auth';
import { cookieReaderScript, nativeCookiesAvailable, parseCookieString, readNativeEspnCookies, clearEspnCookies } from './lib/cookies';

const SITE_URL = String(Constants.expoConfig?.extra?.siteUrl || 'https://espn-fantasy-tracker.onrender.com').replace(/\/+$/, '');
const SITE_ORIGIN = new URL(SITE_URL).origin;
const ESPN_LOGIN_URL = 'https://www.espn.com/login';
const isSite = (url) => { try { return new URL(url).origin === SITE_ORIGIN; } catch { return false; } };

// Runs in the stats site before its own script, so app.js finds the sign-in in
// localStorage just like after the extension or "Connect my phone". It also hides the
// extension and QR-code instructions, which don't apply inside the app.
function siteScript(auth, wipe) {
  return `(function () {
    if (location.origin !== ${JSON.stringify(SITE_ORIGIN)}) return;
    try {
      ${auth
        ? `localStorage.setItem('espnS2', ${JSON.stringify(auth.espnS2)}); localStorage.setItem('swid', ${JSON.stringify(auth.swid)});`
        : wipe ? `localStorage.removeItem('espnS2'); localStorage.removeItem('swid');` : ''}
    } catch (e) {}
    var css = '.private > p:first-of-type, .phone { display: none !important; }';
    function addStyle() { var s = document.createElement('style'); s.textContent = css; (document.head || document.documentElement).appendChild(s); }
    if (document.documentElement) addStyle(); else document.addEventListener('DOMContentLoaded', addStyle);
    ${auth ? `document.addEventListener('DOMContentLoaded', function () {
      var a = document.getElementById('espnS2'), b = document.getElementById('swid');
      if (a && b) { a.value = ${JSON.stringify(auth.espnS2)}; b.value = ${JSON.stringify(auth.swid)}; }
      window.dispatchEvent(new CustomEvent('espn-connected'));
    });` : ''}
  })(); true;`;
}

function Button({ title, onPress, kind = 'primary', colors }) {
  const primary = kind === 'primary';
  return (
    <Pressable
      onPress={onPress}
      style={({ pressed }) => [styles.btn, primary ? { backgroundColor: colors.accent } : { borderColor: colors.border, borderWidth: 1 }, pressed && { opacity: 0.7 }]}
    >
      <Text style={[styles.btnText, { color: primary ? colors.accentText : colors.text }]}>{title}</Text>
    </Pressable>
  );
}

function Main() {
  const dark = useColorScheme() === 'dark';
  const colors = dark
    ? { bg: '#0f1216', surface: '#171b21', text: '#e7eaee', muted: '#9aa3ae', border: '#2b313a', accent: '#4c8dff', accentText: '#0b0d10', good: '#4cc26b' }
    : { bg: '#f6f7f9', surface: '#ffffff', text: '#15181d', muted: '#5d6673', border: '#dfe3e8', accent: '#1f6feb', accentText: '#ffffff', good: '#1a7f37' };

  const [auth, setAuth] = useState(undefined); // undefined = still loading, null = not signed in
  const [screen, setScreen] = useState('site'); // 'welcome' | 'login' | 'site'
  const [siteKey, setSiteKey] = useState(0); // bump to reload the stats site with new cookies
  const [loginHint, setLoginHint] = useState('');
  const [wipe, setWipe] = useState(false); // after Disconnect, also clear the site's saved copy
  const found = useRef(false);

  useEffect(() => {
    loadAuth().then((a) => {
      setAuth(a);
      setScreen(a ? 'site' : 'welcome');
    });
  }, []);

  // ESPN sets its cookies in steps while you sign in: the SWID can still be the
  // signed-out visitor's one for a moment after espn_s2 appears. A mismatched pair is
  // rejected by ESPN, so wait until both values stop changing before saving them.
  const candidate = useRef(null);
  const settleTimer = useRef(null);
  const SETTLE_MS = 3000;

  const save = useCallback(async (c) => {
    if (found.current || !c) return;
    found.current = true;
    clearTimeout(settleTimer.current);
    const a = { espnS2: safeDecode(c.espnS2), swid: safeDecode(c.swid) };
    await saveAuth(a);
    setAuth(a);
    setWipe(false);
    setSiteKey((k) => k + 1);
    setScreen('site');
  }, []);

  const readCookies = useCallback(async (pageCookies) => {
    const native = await readNativeEspnCookies();
    if (native) return native;
    return pageCookies && pageCookies.espn_s2 && pageCookies.SWID ? { espnS2: pageCookies.espn_s2, swid: pageCookies.SWID } : null;
  }, []);

  const offer = useCallback(async (pageCookies) => {
    if (found.current) return;
    const c = await readCookies(pageCookies);
    if (!c) return;
    const prev = candidate.current;
    const same = prev && prev.espnS2 === c.espnS2 && prev.swid === c.swid;
    if (same) return; // a check is already scheduled for this pair
    candidate.current = c;
    clearTimeout(settleTimer.current);
    settleTimer.current = setTimeout(async () => {
      const again = await readCookies(null);
      const cur = again || candidate.current;
      if (cur && cur.espnS2 === candidate.current.espnS2 && cur.swid === candidate.current.swid) save(cur);
      else { candidate.current = null; offer(again ? null : pageCookies); }
    }, SETTLE_MS);
  }, [readCookies, save]);

  const checkNative = useCallback(() => offer(null), [offer]);

  useEffect(() => {
    if (screen !== 'login') return undefined;
    found.current = false;
    candidate.current = null;
    const t = setInterval(checkNative, 1500);
    return () => { clearInterval(t); clearTimeout(settleTimer.current); };
  }, [screen, checkNative]);

  // Start from a clean slate so an old or signed-out cookie can't get paired with the new sign-in
  const startLogin = async () => { setLoginHint(''); await clearEspnCookies(); setScreen('login'); };

  const signOut = () => {
    Alert.alert('Disconnect ESPN?', 'The app will forget your ESPN sign-in. Public leagues still work.', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Disconnect', style: 'destructive',
        onPress: async () => { await clearAuth(); await clearEspnCookies(); setAuth(null); setWipe(true); setSiteKey((k) => k + 1); },
      },
    ]);
  };

  const injected = useMemo(() => siteScript(auth || null, wipe), [auth, wipe]);

  if (auth === undefined) {
    return <View style={[styles.center, { backgroundColor: colors.bg }]}><ActivityIndicator /></View>;
  }

  if (screen === 'welcome') {
    return (
      <SafeAreaView style={[styles.fill, { backgroundColor: colors.bg }]}>
        <View style={styles.welcome}>
          <Text style={[styles.h1, { color: colors.text }]}>Fantasy League Stats</Text>
          <Text style={[styles.p, { color: colors.muted }]}>
            Sign in to ESPN once and the app connects your account by itself. You'll see private leagues and every trade, including offers that were turned down.
          </Text>
          <Text style={[styles.p, { color: colors.muted }]}>
            You sign in on ESPN's own page. The app never sees your password. It only keeps ESPN's two sign-in cookies, stored securely on this phone, and sends them to the stats server when you load a league.
          </Text>
          <Button title="Sign in to ESPN" onPress={startLogin} colors={colors} />
          <Button title="Skip for now (public leagues only)" kind="ghost" onPress={() => setScreen('site')} colors={colors} />
        </View>
      </SafeAreaView>
    );
  }

  if (screen === 'login') {
    return (
      <SafeAreaView style={[styles.fill, { backgroundColor: colors.bg }]} edges={['top', 'left', 'right']}>
        <View style={[styles.bar, { borderColor: colors.border, backgroundColor: colors.surface }]}>
          <Pressable onPress={() => setScreen(auth ? 'site' : 'welcome')} hitSlop={10}><Text style={{ color: colors.accent, fontSize: 16 }}>Cancel</Text></Pressable>
          <Text style={[styles.barTitle, { color: colors.text }]}>Sign in to ESPN</Text>
          <Pressable
            hitSlop={10}
            onPress={async () => {
              const c = (await readCookies(null)) || candidate.current;
              if (c) await save(c);
              if (!found.current) setLoginHint(nativeCookiesAvailable
                ? "Not signed in yet. Finish signing in on the ESPN page, then tap Done again."
                : "This copy of the app can't read ESPN's sign-in (Expo Go). Use the development build described in mobile/README.md.");
            }}
          >
            <Text style={{ color: colors.accent, fontSize: 16, fontWeight: '600' }}>Done</Text>
          </Pressable>
        </View>
        {loginHint ? <Text style={[styles.hint, { color: colors.text, backgroundColor: colors.surface, borderColor: colors.border }]}>{loginHint}</Text> : null}
        <WebView
          source={{ uri: ESPN_LOGIN_URL }}
          style={styles.fill}
          sharedCookiesEnabled
          thirdPartyCookiesEnabled
          injectedJavaScript={cookieReaderScript}
          onMessage={(e) => {
            const c = parseCookieString(e.nativeEvent.data);
            if (c.espn_s2 && c.SWID) offer(c);
          }}
          onLoadEnd={checkNative}
          onNavigationStateChange={checkNative}
          startInLoadingState
        />
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={[styles.fill, { backgroundColor: colors.bg }]} edges={['top', 'left', 'right']}>
      <View style={[styles.bar, { borderColor: colors.border, backgroundColor: colors.surface }]}>
        <Text style={[styles.barTitle, { color: colors.text, textAlign: 'left' }]}>League Stats</Text>
        {auth ? (
          <Pressable onPress={signOut} hitSlop={10}><Text style={{ color: colors.good, fontWeight: '600' }}>ESPN connected ✓</Text></Pressable>
        ) : (
          <Pressable onPress={startLogin} hitSlop={10}><Text style={{ color: colors.accent, fontWeight: '600' }}>Sign in to ESPN</Text></Pressable>
        )}
      </View>
      <WebView
        key={siteKey}
        source={{ uri: SITE_URL }}
        style={styles.fill}
        injectedJavaScriptBeforeContentLoaded={injected}
        startInLoadingState
        pullToRefreshEnabled
        // Keep the app on the stats site. Any other link opens in the phone's browser.
        onShouldStartLoadWithRequest={(req) => {
          if (isSite(req.url) || req.url.startsWith('about:') || req.url.startsWith('data:')) return true;
          if (/^https?:/.test(req.url)) Linking.openURL(req.url);
          return false;
        }}
        renderError={() => (
          <View style={[styles.center, { backgroundColor: colors.bg, padding: 24 }]}>
            <Text style={[styles.p, { color: colors.text, textAlign: 'center' }]}>
              Couldn't reach the stats site. The free server can take up to a minute to wake up.
            </Text>
            <Button title="Try again" onPress={() => setSiteKey((k) => k + 1)} colors={colors} />
          </View>
        )}
      />
    </SafeAreaView>
  );
}

function safeDecode(v) { try { return decodeURIComponent(v); } catch { return v; } }

export default function App() {
  return (
    <SafeAreaProvider>
      <StatusBar style="auto" />
      <Main />
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  welcome: { flex: 1, padding: 24, justifyContent: 'center', gap: 14 },
  h1: { fontSize: 28, fontWeight: '700', marginBottom: 4 },
  p: { fontSize: 16, lineHeight: 23 },
  btn: { borderRadius: 10, paddingVertical: 14, alignItems: 'center', marginTop: 4 },
  btnText: { fontSize: 16, fontWeight: '600' },
  bar: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 16, paddingVertical: 12, borderBottomWidth: StyleSheet.hairlineWidth, gap: 12 },
  barTitle: { flex: 1, fontSize: 17, fontWeight: '600', textAlign: 'center' },
  hint: { padding: 12, fontSize: 14, borderBottomWidth: StyleSheet.hairlineWidth },
});
