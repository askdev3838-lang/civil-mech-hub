// Fill these in from Supabase → Project Settings → API (or "API Keys").
// The publishable / anon key is SAFE to put here — it is meant to be public.
// NEVER put the secret / service_role key in this file.
window.CONFIG = {
  SUPABASE_URL: "https://ymndmbweiwxeahxgczuv.supabase.co",
  SUPABASE_ANON_KEY: "sb_publishable_Bk8VgktpuSKu5zVe4YcyYQ_rFVpM6eB",

  // Cloudflare Turnstile "Site Key" (public, safe here). Leave "" to switch the bot check off.
  // Order matters: publish the site with the key FIRST, then turn CAPTCHA on in Supabase
  // (Authentication → Attack Protection) with the matching SECRET key. Never put the secret key here.
  TURNSTILE_SITE_KEY: "0x4AAAAAAG1b2mlBBMOO_OdI",

  SITE_NAME: "CoreEngineers",
  CONTACT_EMAIL: "manojdev3838@gmail.com", // optional: shown on the Terms & Privacy page for questions and takedown requests
  TAGLINE: "Practical articles, notes and news on civil and mechanical engineering, written by students and working engineers and reviewed before publishing.",

  // Free, open list of ~10,000 universities worldwide (country, name, e-mail domains).
  UNIVERSITY_LIST_URL:
    "https://raw.githubusercontent.com/Hipo/university-domains-list/master/world_universities_and_domains.json",
};
