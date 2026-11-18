# League Stats phone app

A phone app (iPhone and Android) for the stats site. Its main trick: you sign in to
ESPN on ESPN's own page inside the app, and the app picks up the `espn_s2` and `SWID`
sign-in cookies by itself. No developer tools, no extension, no QR code.

## How it works

- **First launch:** tap **Sign in to ESPN**. ESPN's login page opens inside the app.
  Sign in normally. As soon as ESPN sets its sign-in cookies, the app grabs them and
  jumps to the stats.
- **Stats:** the app shows the live site (`https://espn-fantasy-tracker.onrender.com`)
  and hands it your sign-in the same way the Connect ESPN extension does, so private
  leagues and exact trades load. The site's phone layout is used as is.
- **Storage:** the two cookies live in the phone's secure storage (Keychain / Keystore).
  They're sent only to the stats server, only when you load a league. The app never sees
  your password: you type it into ESPN's page.
- **Disconnect:** tap **ESPN connected ✓** at the top.

To point the app at a different server, change `extra.siteUrl` in `app.json`.

## Why it needs a "development build" (not Expo Go)

ESPN can hide its sign-in cookies from web page code, so the app reads them from the phone's
native cookie store. That needs a small native module
(`@preeternal/react-native-cookie-manager`) that the generic **Expo Go** app doesn't
include. Expo Go can still open the app for a quick look, but signing in may not connect.

So you build your own copy of the app once (about 15 minutes), install it, and after that
code changes show up instantly from your computer, like Expo Go.

## Run it on your phone

You need Node 18+ (you already have it) and a free Expo account (https://expo.dev/signup).

```bash
cd mobile
npm install
npm install -g eas-cli
eas login
eas init            # first time only: links the project to your Expo account
```

### Android (easiest, free)

```bash
npm run build:android
```

EAS builds the app in the cloud (around 10 to 15 minutes; it may ask to create a signing
key, say yes). When it finishes it prints a link and a QR code. Open it on your phone,
download the `.apk`, and install it (allow "install unknown apps" if Android asks).

Then on your computer:

```bash
npx expo start
```

Open the League Stats app on your phone and scan the QR code (phone and computer on the
same Wi-Fi). Rebuild only when you add a new native package.

### iPhone

Installing your own build on an iPhone needs an Apple Developer account ($99/year).
With one:

```bash
npm run build:ios
```

EAS walks you through registering your phone (it gives you a link to open on the phone),
then builds. Install from the link it prints, then run `npx expo start` and scan the QR
code like on Android.

Without a paid account: on a Mac with Xcode, plug in the iPhone and run `npm run ios -- --device`.
Xcode's free personal team works, but the app stops opening after 7 days until you run it again.

## Sharing it with your league

- **Android:** run `eas build --profile preview --platform android` and send people the
  `.apk` link. This build has no developer menu and doesn't need your computer.
- **App Store / Google Play:** possible later (`eas build --profile production` then
  `eas submit`). Google Play costs $25 once; the App Store needs the $99/year account and
  Apple's review. ESPN's terms don't cover third-party apps that use its sign-in, so a
  store reviewer or ESPN could object; private sharing is lower risk.

## Troubleshooting

- **"Can't read ESPN's sign-in (Expo Go)":** you're in Expo Go. Install the development build.
- **Google or Apple sign-in on the ESPN page fails:** Google blocks sign-in inside apps.
  Use ESPN's email and password option instead.
- **Stats page doesn't load:** the free Render server sleeps when idle and can take up to a
  minute to wake. Pull down to refresh or tap **Try again**.
