# CivilMech Journal

**Live site:** <https://askdev3838-lang.github.io/civil-mech-hub/>

A simple, free website where students and engineers publish **civil and mechanical engineering** articles.
Every article is approved by the admin before it goes live. A news bot posts the latest engineering news every day.

**Cost: ₹0 / $0.** Everything runs on free tiers:

| Part | Free service | What it does |
|---|---|---|
| Website | GitHub Pages | Hosts the pages (`index.html`, `app.js`, `styles.css`) |
| Accounts, database, files | Supabase (free plan) | Sign-up, login, articles, uploaded files |
| Daily news bot | GitHub Actions | Runs `bot/fetch_news.py` every morning |
| College list | Hipo university list | ~10,000 universities with their e-mail domains |

## Features

- **Registration** with country, college, stream and year of passing. The college is checked against a worldwide list,
  and if the user's e-mail domain belongs to that college, the admin sees "email matches college".
  The admin can give users a **✓ verified** badge.
- **Write articles** (Civil or Mechanical category) with text formatting, images, PDFs, CAD files, audio, short videos,
  YouTube videos and links.
- **Admin approval**: new and edited articles stay *pending* until you approve them. The database enforces this, not just the page,
  so users can't get around it.
- **Admin panel**: pending queue, approve/reject (with a reason the author sees), unpublish, delete, user list.
- **Daily news bot**: posts headlines, a short summary and a link to the original story.

---

## Setup (about 20 minutes, one time)

> **This site is already set up.** Supabase project, GitHub Pages, login URLs and admin account are done.
> The steps below are kept for reference, or for setting up a copy from scratch.

### 1. Create the free Supabase project
1. Sign up at <https://supabase.com> → **New project** (Free plan). Pick a region close to your users, such as Mumbai.
2. Open **SQL Editor → New query**, paste all of `supabase/schema.sql`, and click **Run**.
3. Open **Project Settings → API Keys** and copy:
   - the **Project URL**
   - the **publishable** key (older projects call it **anon public**). It goes in `config.js`.
   - the **secret** key (older projects call it **service_role**). It goes **only** into GitHub Secrets (step 4). Never put it in `config.js`.
4. Paste the URL and publishable key into `config.js`.

### 2. Put the website on GitHub Pages
1. Create a **public** GitHub repository, for example `civil-mech-hub`, and upload this folder:
   ```
   git init && git add . && git commit -m "First version"
   git branch -M main
   git remote add origin https://github.com/<you>/civil-mech-hub.git
   git push -u origin main
   ```
2. On GitHub, open **Settings → Pages → Build and deployment**, choose **Deploy from a branch** with `main` and `/ (root)`, then click **Save**.
   Your site will be at `https://<you>.github.io/civil-mech-hub/`.

### 3. Connect login e-mails to your site
In Supabase, open **Authentication → URL Configuration**:
- **Site URL**: `https://<you>.github.io/civil-mech-hub/`
- **Redirect URLs**: add the same URL. For local testing, also add `http://localhost:8000/`.

### 4. Make yourself admin
1. Open your site, click **Join**, register, and click the confirmation link in your e-mail.
2. In the Supabase SQL Editor, run this with your own e-mail:
   ```sql
   update public.profiles set role = 'admin', college_verified = true
   where id = (select id from auth.users where email = 'you@example.com');
   ```
3. Reload the site. An **Admin** link appears.

### 5. Turn on the daily news bot
1. On GitHub, open **Settings → Secrets and variables → Actions → New repository secret** and add:
   - `SUPABASE_URL`: your project URL
   - `SUPABASE_SERVICE_KEY`: the **secret / service_role** key
2. Open the **Actions** tab → **Daily engineering news bot** → **Run workflow** to test it now.
   After that it runs automatically every day at 07:00 IST.

To change the news sources, edit `FEEDS` in `bot/fetch_news.py`. To review bot posts before they go live,
set `BOT_AUTO_PUBLISH: "false"` in `.github/workflows/daily-news.yml`.

---

## Running it on your computer
```
cd civil-mech-hub
python -m http.server 8000
```
Then open <http://localhost:8000>.

No Python? With Node.js installed, run `npx http-server -p 8000` in the same folder instead.

## Updating the live site
Edit the files, then:
```
git add .
git commit -m "Describe your change"
git push
```
GitHub Pages updates the site within a minute or two.

**Using two GitHub accounts on one computer:** this repository is set to push as `askdev3838-lang`
(the username is in the remote URL, so Git Credential Manager keeps that login separate from your other account).
Its commit name and e-mail are set for this folder only (`git config user.name` / `user.email`, without `--global`).
If a push asks you to sign in, sign in as **askdev3838-lang**.

## Free-plan limits to know about
- **Sign-up e-mails**: Supabase's built-in e-mail sender only allows a few e-mails per hour, which is fine for testing.
  When more people join, connect a free SMTP service such as **Brevo** (300 e-mails/day free) under
  *Authentication → Emails → SMTP Settings*. This needs no code change.
- **File storage**: 1 GB total, 50 MB per file. Ask users to put long videos on YouTube and add the link.
- **Database**: 500 MB, which holds a very large number of text articles.
- **Inactivity pause**: Supabase pauses free projects after 7 days with no activity. The daily bot keeps your project active.
- **Bot posts**: only headlines, short summaries and links are stored, never full copies of other sites' articles.

When you're ready to pay later, upgrade Supabase to Pro for more storage, add a custom domain on GitHub Pages
and switch to your own SMTP. The code doesn't need to change.

## Files
```
index.html                      page shell
styles.css                      design
app.js                          all pages: home, article, register, login, write, my articles, admin
config.js                       your Supabase URL + publishable key
supabase/schema.sql             database tables, security rules, file storage
bot/fetch_news.py               daily news bot
.github/workflows/daily-news.yml  runs the bot every day
```
