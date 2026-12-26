# Leaderboard Worker

The games under `static/games/` keep their top-ten lists in a small Cloudflare Worker with a D1 (SQLite) database.
This folder is that Worker. It is not part of the Hugo site and is deployed separately, once.

- `worker.js` is the whole Worker. It makes its own table on first use, and Chenhao's own entries are written in it
  (`GAMES` and `SEED` at the top), not stored in the database.
- `wrangler.toml` is only for deploying from a terminal.

Its address is set as `API` at the top of `static/games/leaderboard.js`. If that is ever emptied, the leaderboard is
hidden on the real site, and a local `hugo server` preview runs on a stand-in that keeps scores in the browser.

## Deploy from the Cloudflare dashboard (no tools needed)

The button names below follow Cloudflare's documentation at the time of writing; the dashboard may word them a
little differently.

1. **Database.** Open the **D1 SQL database** page, select **Create Database**, name it `leaderboard`, and select
   **Create**.
2. **Worker.** Open **Workers & Pages**, select **Create application**, then **Start with Hello World!** and
   **Get started**. Name it `leaderboard` and select **Deploy**. Open the Worker, select the **Edit code** icon
   (**</>**), replace everything in `worker.js` with the contents of this folder's `worker.js`, and save and deploy.
3. **Connect them.** On the Worker, open the **Bindings** tab, select **Add binding**, choose **D1 database**, set the
   **Variable name** to `DB`, pick the `leaderboard` database, and save.
4. **Check.** Open `https://leaderboard.<your-subdomain>.workers.dev/?game=soccer` in a browser. It should answer
   with `{"entries":[{"name":"Chenhao","country":"CH","date":"2026-12-26","you":5,"them":3}]}`.
5. **Tell the games.** Put that address (without the `/?game=...` part) in `const API = '';` at the top of
   `static/games/leaderboard.js`, and publish the site.

The editor's built-in preview has no visitor location, so entries made from it get no country. Real visits do.

## Or deploy from a terminal

This needs Node.js on the machine you run it from.

```
cd leaderboard-worker
npx wrangler login
npx wrangler d1 create leaderboard        # copy the database_id it prints into wrangler.toml
npx wrangler deploy                       # prints the Worker's address
```

Then do steps 4 and 5 above.

## What it stores, and what it does not

Each entry is a name, a score, a two-letter country code and a date. The country is Cloudflare's own lookup of the
visitor's address (`request.cf.country`); the address itself is never read or stored. The date is the server's, in UTC.

## Looking after it

Scores are sent by the visitor's browser, so someone determined can post a score they did not earn. The Worker only
accepts scores a game can really end on, from pages on the site, with a name of at most 20 characters, and it keeps
ten rows per game. To look at or remove entries, open the database's **Console** in the dashboard:

```sql
SELECT id, game, name, country, date, you, them FROM scores ORDER BY game, ord, id;
DELETE FROM scores WHERE id = 12;
```

To move the site to another address, change `ORIGINS` at the top of `worker.js` and deploy again.
