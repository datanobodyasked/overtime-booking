# Overtime booking

A simple overtime board that sits next to whatever system a company already has.

- Manager posts shifts (first come, first served) or assigns people by drag and drop
- Workers set availability, book shifts and enter their finish time once
- Only managers can edit afterwards. Overlapping shifts are blocked
- Login by emailed code, remembered for 30 days
- The app does not check working time or rest rules

**Stack:** Cloudflare Workers + D1, Google Apps Script (sends email), plain HTML and JavaScript.

## Setup
1. Create an Apps Script project from `mail/Code.gs`, set `KEY`, run `authorise`, deploy as a web app.
2. Create a D1 database called `overtime` and put its ID in `wrangler.jsonc`.
3. Import this repository into Cloudflare Workers.
4. Add the secrets `ADMIN_EMAIL`, `MAIL_URL` and `MAIL_KEY`.
5. Test copies only: the secret `RESET_NIGHTLY` = `yes` wipes all shifts and availability at midnight and reloads demo data. Never set it on a real installation.
