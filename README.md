# Fantasy League Stats (ESPN fantasy football)

Enter an ESPN league ID and season, and get:

| Tab | What it shows |
| --- | --- |
| Manager stats | Record, points for/against, high/low, consistency, max possible points, lineup %, close games, blowouts, streaks, adds and trades |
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
