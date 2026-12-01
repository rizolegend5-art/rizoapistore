# RIZO API STORE

## Vercel (steps)
1. Upload this folder to GitHub, import it in Vercel (Framework: Other, no build command).
2. Vercel dashboard -> **Storage** -> create **Upstash Redis** (free) -> connect it to this project.
   It adds the env vars (KV_REST_API_URL / KV_REST_API_TOKEN or UPSTASH_REDIS_REST_*) by itself.
3. **Redeploy**. Open `/api/health` - it should show `"storage":"redis"`.
   If you see an error, open Vercel -> project -> **Logs** and copy the red line.
Without step 2 the login page shows "Database not connected yet" instead of crashing.

## Katabump / VPS / local
`npm start` (runs `node start.js`). Users are saved in `data/users.json` - keep that folder when redeploying.

## Settings
Contact links: `CFG` at the top of `views/index.html`, and the links in `views/login.html`.

## After editing views/*.html
Run `node build-pages.js` (updates lib/pages.js, the embedded copy used if Vercel can't read the files), then push.
