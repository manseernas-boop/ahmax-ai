# AHMAX - Netlify version

Project layout:
- `public/index.html`  -> the website
- `public/admin.html`  -> admin panel (opens at /adminpanel)
- `netlify/functions/api.mjs` -> the backend (all /api/* routes + video files)
- `netlify.toml`, `package.json` -> Netlify settings

Users, credits, chats and videos are stored in Netlify Blobs (built into Netlify, no setup).

## Deploy (GitHub method)
1. Create a GitHub repo and upload everything in this folder (the `.env` file is NOT included - keep it that way).
2. Netlify -> Add new site -> Import from Git -> pick the repo. Leave build command empty. Publish dir `public` and functions dir are read from netlify.toml.
3. Site configuration -> Environment variables -> add:
   MAGIC_HOUR_API_KEY, ADMIN_PASSWORD, DAILY_FREE_CREDITS=200, VIDEO_COST=25,
   CREDIT_TIMEZONE=Africa/Lagos, MAX_SIGNUPS_PER_IP_PER_DAY=3
4. Deploys -> Trigger deploy -> Deploy site (so the variables are picked up).
5. Open your site. Admin: your-site.netlify.app/adminpanel. Health check: /api/health

## Deploy (Netlify CLI method, no GitHub)
npm i -g netlify-cli && npm install && netlify login && netlify deploy --prod

Note: dragging the folder into Netlify's drag-and-drop box will NOT work - it does not install packages or build functions.

## Limits on Netlify
- Attachments are limited to about 5 MB each.
- Videos are saved into Netlify Blobs after Magic Hour finishes; each one is limited to the ~6 MB function response size when played, which is fine for 3-10 s 480p clips.
