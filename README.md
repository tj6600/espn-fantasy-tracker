# Fantasy League Stats (ESPN and Yahoo fantasy football)

Enter an ESPN or Yahoo league ID and season, and get:

| Tab | What it shows |
| --- | --- |
| Manager stats | Record, points for/against, high/low, consistency, max possible points, lineup %, close games, blowouts, streaks, adds and trades |
| Playoffs | Current seeds with your league's tiebreaker, playoff odds and seed chances, clinched / eliminated, what each team needs ("in if they win and X loses", points-for gaps), who to root for, and "pick the winner" what-ifs for the remaining games |
| True ranks | All-play record (every team vs every team every week), expected wins, luck, record vs the weekly median, power rank |
| Schedule | Hardest to easiest schedules, plus a grid of every team's record on every other team's schedule |
| Positional ranks | Starter points by position (QB, RB, WR, TE, D/ST, K) ranked across the league |
| Trades | Every trade graded at the trade and as it played out, managers ranked by trading, a trade builder that values any proposed deal for both teams, and trade ideas for your team |
| Drafted team | Each team's record if it kept only its drafted players, plus draft steals, busts and the full board |
| Starters vs bench | Starter and bench points, points left on the bench, games lost to lineup choices |
| Team analysis | One team at a time: summary, MVP, best pick and pickup, weekly score chart, position ranks, game log |

## Run it

Needs [Node.js](https://nodejs.org) 18 or newer. There are no packages to install.

```bash
cd espn-fantasy-tracker
npm start            # or: node server.js
```

Open http://localhost:3000, type your league ID and season, and click **Load league**. Click **Try the demo** to see a sample league.

Your league ID is the number after `leagueId=` in your ESPN league URL. You can paste the whole URL into the box.

### Private leagues

Either make the league viewable to the public (League Manager → Basic Settings), or open **Private league?** and paste your `espn_s2` and `SWID` cookies from espn.com.

## How it works

* `server.js` serves the page and a small API. ESPN won't answer requests made directly from a browser, so the server fetches the data.
* `lib/espn.js` calls ESPN's unofficial API: league settings, teams, schedule and draft, then each week's box scores and transactions, then game logs for every drafted or traded player.
* `lib/trade-eval.js` values trades for the trade builder and trade ideas. The browser loads the same file from `/trade-eval.js`, so the page and the server value trades the same way.
* `lib/playoffs.js` works out the playoff picture: it checks every win/loss combination of the remaining games for clinched / eliminated and "in if ..." conditions, and simulates the rest of the season (projected lineups plus recent scoring) for odds and points-for tiebreaks. The browser loads it from `/playoffs.js` for what-if picks. Playoff spots and the tiebreaker come from the league settings (`playoffTeamCount`, `playoffSeedingRule`); unknown tiebreakers fall back to points for. The demo shows it mid-season at `/api/demo?asOf=13&live=1`.
* `lib/stats.js` computes everything. Records and ranks use regular-season games only.
* `lib/mock.js` builds the demo league in ESPN's exact data format.
* `npm test` runs sanity checks on the math.

Results are cached for 10 minutes per league. Seasons 2018 and later are supported.

## Troubleshooting

If trades, waiver claims or player game logs don't show up, run:

```bash
npm run diagnose -- <leagueId> <season>
```

It prints what ESPN returned (transaction types, which data requests worked) without any cookies or personal info, so it's safe to share. For a private league, set `ESPN_S2` and `SWID` environment variables first.


## Putting it online

The site is one small Node server, so any Node host works. With [Render](https://render.com) (free tier):

1. Sign in to Render with GitHub and create a **Web Service** from this repository.
2. Build command: `npm install` (or leave empty). Start command: `npm start`.
3. Under **Environment**, add these secret values:
   - `ESPN_S2` and `SWID`: your ESPN cookies, so your league's trades load in full for every visitor. They stay on the server and are never sent to the page.
   - `HOME_LEAGUES`: your league ID (comma-separate several). Your cookies are only used for these leagues.
4. Deploy. Render redeploys automatically whenever the GitHub repo changes.

Visitors can still load any other league by pasting their own cookies under **Private league?**. Signing out of espn.com makes your saved cookies stop working; paste new ones into Render if that happens.


## Yahoo leagues

Pick **Yahoo** above the league form, click **Sign in with Yahoo**, and choose one of your leagues (or paste its ID, the number after `/f1/` in the Yahoo league URL). Yahoo only shares league data through its official API, after the league member signs in, so the site owner has to register a free Yahoo app once:

1. Go to <https://developer.yahoo.com/apps/create/> and sign in with any Yahoo account.
2. Fill in:
   - **Application Name**: anything, e.g. `Fantasy League Stats`.
   - **Redirect URI(s)**: `https://espn-fantasy-tracker.onrender.com/auth/yahoo/callback` (your site's address + `/auth/yahoo/callback`; Yahoo requires https).
   - **API Permissions**: tick **Fantasy Sports**, **Read**.
3. Create the app and copy the **Client ID** and **Client Secret**.
4. In Render, under **Environment**, add `YAHOO_CLIENT_ID` and `YAHOO_CLIENT_SECRET`. Render redeploys; the Yahoo option then shows **Sign in with Yahoo**.

**Testing on your own computer:** Yahoo won't redirect to `http://localhost`, so locally use copy-paste sign-in: start the server with
`YAHOO_CLIENT_ID=… YAHOO_CLIENT_SECRET=… YAHOO_REDIRECT_URI=oob npm start` (on Windows PowerShell, set each with `$env:YAHOO_CLIENT_ID="…"` first). Clicking **Sign in with Yahoo** opens Yahoo in a new tab; after you allow access, Yahoo shows a code to paste back on the page. The same app works for both, since `oob` is always allowed.

How it works: the browser keeps the Yahoo sign-in in an encrypted, HttpOnly cookie that only this server can read (encrypted with `SESSION_SECRET` if set, otherwise the Yahoo client secret). The site asks Yahoo for read access only and never sees the Yahoo password. Every stat is computed the same way as for ESPN, with a few differences because Yahoo's API doesn't provide some data:
- **No player projections**: "projected" values (trade-day scores, trade builder, trade ideas) use each player's average over his last 4 games.
- **No trade offers or failed waiver claims**: the Trade offers table and lost-claim stats are empty. Completed trades, adds, drops and FAAB bids all come through.
- A first load reads every week of the league and can take 30 to 60 seconds; results are cached for 10 minutes.

If a Yahoo league looks wrong, `/api/yahoo/raw?path=league/<game>.l.<id>/settings` (while signed in) shows exactly what Yahoo sent for one API path, and the league data includes a `league.diag` summary.

## Connect ESPN browser extension

The `extension` folder is a small Chrome/Edge extension that fills a visitor's ESPN sign-in into the site, so they don't need developer tools.

- **Try it yourself:** go to `chrome://extensions` (or `edge://extensions`), turn on **Developer mode**, click **Load unpacked** and pick the `extension` folder.
- **Use it:** sign in at espn.com, open the stats site, click the extension's icon, then **Connect ESPN**, then load the league.
- **Share it with others:** publish it on the Chrome Web Store (one-time $5 developer fee): zip the contents of the `extension` folder and upload it at the Chrome Web Store Developer Dashboard. The store asks for a short privacy note; the extension only reads the espn_s2 and SWID cookies and puts them in the page you're on.

The extension doesn't send cookies anywhere itself. The site sends them to its own server only when a league is loaded, and the server doesn't save them.


## Connect my phone

Phones can't run browser extensions. After connecting ESPN on a computer, click **Connect my phone** (under the Connect ESPN section) and scan the QR code. The phone's browser gets the same sign-in. The code works once and expires after 5 minutes; it's kept only in the server's memory.


## Phone app

The `mobile` folder is an iPhone/Android app (Expo). You sign in to ESPN inside the app and it picks up the `espn_s2` and `SWID` cookies by itself, then shows the stats site with your sign-in filled in. Setup steps are in [mobile/README.md](mobile/README.md).
