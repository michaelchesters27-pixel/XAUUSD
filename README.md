# XAUUSD Liquidity Sweep Background Scanner

GitHub / Netlify / Supabase package using the same dashboard style as the reference scanner, rebuilt for the locked XAUUSD liquidity sweep model.

## Locked core
- Asset: XAUUSD only
- Bias timeframe: H1
- Context timeframe: M15
- Trigger timeframe: M5
- Bias filter: H1 EMA50 direction only
- Active scan windows: 08:00-10:00 and 13:30-15:00 UK time
- Active scan cadence: every 5 minutes
- Set RR: live step control (default 1.5)
- Session caps: separate London and New York idea limits
- Background scans: server-side on Netlify, not browser-based

## Netlify environment variables
Add these in Netlify:
- `APP_TIMEZONE`
- `TWELVEDATA_API_KEY`
- `SUPABASE_URL`
- `SUPABASE_SERVICE_ROLE_KEY`

## Deploy steps
1. Push this whole folder to a new GitHub repo.
2. Create a Netlify site from that repo.
3. Add the four Netlify environment variables above.
4. In Supabase SQL editor, run `supabase/sql/schema.sql`.
5. Deploy the site.
6. Open the dashboard and press **Run Scan Now** once to seed the first state row if needed.

## Notes
- `scan-active` is scheduled every 5 minutes on weekdays.
- The frontend reads the latest state from Supabase and lets you change runtime settings.
- The scanner is allowed to return zero ideas on a day. It does not force a setup.
