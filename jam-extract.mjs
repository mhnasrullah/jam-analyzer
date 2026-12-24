#!/usr/bin/env node
/**
 * jam-extract.mjs — Playwright-based jam.dev extractor
 * 
 * Captures:
 *   - metadata.json (creator, timestamp, app URL, OS, browser, window size)
 *   - devtools.json  (Console, Network, Actions, Backend data)
 *   - text-highlights.txt (visible page text)
 *   - frames/ (screenshots at key video timestamps)
 * 
 * Usage:
 *   # Extract a jam recording
 *   node jam-extract.mjs <jam-url> --output-dir <dir>
 * 
 *   # Login via email magic link (interactive — paste link from email)
 *   node jam-extract.mjs --login
 *
 *   # Login via email (non-interactive, set JAM_EMAIL env var)
 *   JAM_EMAIL=you@example.com node jam-extract.mjs --login
 *
 *   # Login via GitHub OAuth (headless, needs credentials)
 *   JAM_GITHUB_USER=... JAM_GITHUB_PASS=... node jam-extract.mjs --login --github
 * 
 * Auth: uses persistent browser profile at ~/.config/jam-dev-analyzer/profile/
 * Run --login first to authenticate via Google/GitHub/Apple OAuth. The session
 * is saved and reused for subsequent extractions (video frames become available).
 */

import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROFILE_DIR = path.join(os.homedir(), '.config', 'jam-dev-analyzer', 'profile');

function parseArgs(argv) {
  const result = { jamUrl: '', outputDir: '', login: false, github: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--output-dir' && argv[i + 1]) { result.outputDir = argv[++i]; }
    else if (argv[i].startsWith('--output-dir=')) result.outputDir = argv[i].split('=')[1];
    else if (argv[i] === '--login') result.login = true;
    else if (argv[i] === '--github') result.github = true;
    else if (!argv[i].startsWith('--')) result.jamUrl = argv[i];
  }
  return result;
}

async function main() {
  const { jamUrl, outputDir, login, github } = parseArgs(process.argv.slice(2));

  // ── Login mode: headless OAuth flow ──
  if (login) {
    await doLogin(github);
    return;
  }

  // ── Cookie injection mode ──
  // Set JAM_COOKIE to your jam.dev session cookie string.
  // Get it by logging in on any device, then running this bookmarklet on jam.dev:
  //   javascript:(function(){prompt('Copy:',document.cookie)})()
  const cookieJson = process.env.JAM_COOKIE;
  if (cookieJson) {
    await injectSessionCookie(cookieJson);
  }

  if (!jamUrl) {
    console.error('Usage: node jam-extract.mjs <jam-url> --output-dir <dir>');
    console.error('       node jam-extract.mjs --login');
    process.exit(2);
  }

  const jamId = jamUrl.match(/\/c\/([\w-]+)/)?.[1] || `jam-${Date.now()}`;
  const outDir = outputDir || `/tmp/jam-${jamId}`;
  const framesDir = path.join(outDir, 'frames');
  fs.mkdirSync(framesDir, { recursive: true });

  console.log(`Jam ID: ${jamId}`);
  console.log(`Output: ${outDir}`);

  // Use persistent context — reuses saved auth session
  const hasProfile = fs.existsSync(path.join(PROFILE_DIR, 'Default'));
  const context = hasProfile
    ? await chromium.launchPersistentContext(PROFILE_DIR, {
        headless: true,
        viewport: { width: 1920, height: 1080 },
        userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/148.0.0.0 Safari/537.36',
      })
    : await (async () => {
        const browser = await chromium.launch({ headless: true });
        return browser.newContext({
          viewport: { width: 1920, height: 1080 },
          userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/148.0.0.0 Safari/537.36',
        });
      })();

  const page = await context.newPage();
  const browser = context.browser ? context.browser() : null;

  try {
    // ── 1) Load the jam page ──
    console.log('[1/6] Loading jam page...');
    await page.goto(jamUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });

    // Wait for the main content to render (video player or login)
    await page.waitForSelector('video, [class*="player"], [class*="Video"], button:has-text("Login")', { timeout: 15000 }).catch(() => {});
    await page.waitForTimeout(2000);

    // Take initial screenshot
    await page.screenshot({ path: path.join(framesDir, '00-overview.png'), fullPage: false });

    // ── 2) Extract page metadata ──
    console.log('[2/6] Extracting metadata...');
    const pageText = await page.evaluate(() => document.body.innerText || '');

    const metadata = {
      jamId,
      jamUrl,
      title: await page.title(),
      creator: extractPattern(pageText, /(\S[^\n]+?)\s+created this Jam/),
      createdAt: extractPattern(pageText, /(?:Timestamp|created)\s*\n(.+)/),
      duration: extractPattern(pageText, /(\d+\s*min\s*\d*\s*s)/),
      appUrl: extractPattern(pageText, /(https?:\/\/[^\s]+)/, (u) => !u.includes('jam.dev')),
      os: extractPattern(pageText, /(Windows|macOS|Linux|Android|iOS)[^\n]*/),
      browser: extractPattern(pageText, /(Chrome|Firefox|Safari|Edge)\s+(\d+\.\d+[^\s]*)/),
      windowSize: extractPattern(pageText, /(\d{3,5}\s*x\s*\d{3,5})/),
      visitedUrls: extractAllPatterns(pageText, /https?:\/\/[^\s]+/g).filter(u => !u.includes('jam.dev')).join(', '),
      extractionMethod: 'playwright',
      extractedAt: new Date().toISOString(),
    };

    fs.writeFileSync(path.join(outDir, 'metadata.json'), JSON.stringify(metadata, null, 2));
    console.log('  → metadata.json');

    // ── 3) Save visible text ──
    console.log('[3/6] Saving page text...');
    fs.writeFileSync(path.join(outDir, 'text-highlights.txt'), pageText);
    console.log('  → text-highlights.txt');

    // ── 4) Extract DevTools data (Console, Network, Actions, Backend) ──
    console.log('[4/6] Extracting DevTools...');
    const devtools = { console: [], network: [], actions: [], backend: '' };

    // Click through DevTools tabs
    const tabSelectors = {
      console: 'text=Console',
      network: 'text=Network',
      actions: 'text=Actions',
      backend: 'text=Backend',
    };

    for (const [tab, selector] of Object.entries(tabSelectors)) {
      try {
        await page.click(selector, { timeout: 5000 });
        await page.waitForTimeout(1500);
        const tabText = await page.evaluate(() => document.body.innerText || '');
        // Extract the DevTools section
        const devtoolsSection = tabText.split('DevTools').pop() || tabText;
        devtools[tab] = devtoolsSection.split('\n').filter(l => l.trim()).slice(0, 50);
        await page.screenshot({ path: path.join(framesDir, `01-devtools-${tab}.png`), fullPage: false });
      } catch (e) {
        devtools[tab] = [`[tab not found: ${e.message}]`];
      }
    }

    fs.writeFileSync(path.join(outDir, 'devtools.json'), JSON.stringify(devtools, null, 2));
    console.log('  → devtools.json');

    // ── 5) Capture video frames at action timestamps ──
    console.log('[5/6] Capturing video frames...');

    // Parse actions: the array has alternating timestamp / action lines
    // e.g. ["0:01", "Clicked<button...", "0:02", "Clicked<input..."]
    const actionTimestamps = [];
    const actionsData = devtools.actions || devtools.console || [];
    for (let i = 0; i < actionsData.length - 1; i++) {
      const line = actionsData[i];
      const timeMatch = line.match(/^(\d+:\d{2})$/);
      if (timeMatch && i + 1 < actionsData.length) {
        const action = actionsData[i + 1];
        // Skip if next line is also a timestamp (back-to-back timestamps)
        if (!/^\d+:\d{2}$/.test(action)) {
          actionTimestamps.push({ time: timeMatch[1], action });
        }
      }
    }
    console.log(`  Parsed ${actionTimestamps.length} actions`);

    // Check if video player is accessible (requires login)
    const videoExists = await page.evaluate(() => !!document.querySelector('video'));
    // Only consider unauthenticated if login FORM is visible (not just header button)
    const needsLogin = pageText.includes('Log in or sign up') || pageText.includes('Continue with Apple');

    if (videoExists && !needsLogin && actionTimestamps.length > 0) {
      // Authenticated session — can control video
      const videoInfo = await page.evaluate(() => {
        const v = document.querySelector('video');
        return v ? { duration: v.duration, readyState: v.readyState } : null;
      });

      if (videoInfo?.duration) {
        console.log(`  Video duration: ${videoInfo.duration}s`);
        const totalDuration = videoInfo.duration;
        const numFrames = Math.min(actionTimestamps.length, 20);
        const interval = totalDuration / (numFrames + 1);

        for (let i = 0; i < numFrames; i++) {
          const seekTime = interval * (i + 1);
          const ts = actionTimestamps[Math.min(i, actionTimestamps.length - 1)];
          const frameName = `02-frame-${String(i + 1).padStart(3, '0')}-${formatTime(seekTime)}-${sanitizeFilename(ts.action).slice(0, 30)}.png`;

          try {
            await page.evaluate((t) => {
              const v = document.querySelector('video');
              if (v) { v.currentTime = t; v.pause(); }
            }, seekTime);
            await page.waitForTimeout(800);
            await page.screenshot({ path: path.join(framesDir, frameName), fullPage: false });
          } catch (e) {
            console.log(`  [warn] Frame ${i + 1}: ${e.message}`);
          }
        }
      }
    } else {
      // Unauthenticated or no video — capture the page as-is
      const reason = needsLogin ? 'login required' : videoExists ? 'no actions parsed' : 'no video element';
      console.log(`  Video extraction skipped: ${reason}`);

      // Save parsed actions to a structured file for reference
      if (actionTimestamps.length > 0) {
        const actionsMd = actionTimestamps.map(a => `- **${a.time}** — ${a.action}`).join('\n');
        fs.writeFileSync(path.join(outDir, 'actions-timeline.md'), `# Actions Timeline\n\n${actionsMd}\n`);
      }

      // Take full-page screenshots
      await page.screenshot({ path: path.join(framesDir, '02-page-full.png'), fullPage: true });
    }

    // ── 6) Take a final full-page screenshot ──
    console.log('[6/6] Final screenshot...');
    await page.screenshot({ path: path.join(framesDir, '03-final.png'), fullPage: true });

    // Save page HTML
    const html = await page.content();
    fs.writeFileSync(path.join(outDir, 'page.html'), html);
    console.log('  → page.html');

  } finally {
    if (browser) await browser.close();
    else await context.close();
  }

  // Summary
  const frameCount = fs.readdirSync(framesDir).length;
  console.log('');
  console.log(`Artifacts written to: ${outDir}`);
  console.log(`  - metadata.json`);
  console.log(`  - page.html`);
  console.log(`  - text-highlights.txt`);
  console.log(`  - devtools.json`);
  console.log(`  - frames/ (${frameCount} screenshots)`);
  console.log('');
  console.log('EXTRACTOR_STATUS=completed');
}

// Inject cookies from a raw cookie string (from tablet bookmarklet)
async function injectSessionCookie(cookieString) {
  console.log('[cookie] Injecting session cookies...');
  fs.mkdirSync(path.dirname(PROFILE_DIR), { recursive: true });

  const context = await chromium.launchPersistentContext(PROFILE_DIR, {
    headless: true,
    viewport: { width: 1920, height: 1080 },
    userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/148.0.0.0 Safari/537.36',
  });

  try {
    const cookies = cookieString.split(';').map(c => c.trim()).filter(Boolean).map(c => {
      const [name, ...rest] = c.split('=');
      return { name: name.trim(), value: rest.join('=').trim() };
    });

    console.log(`[cookie] Parsed ${cookies.length} cookies: ${cookies.map(c => c.name).join(', ')}`);

    const page = await context.newPage();
    await page.goto('https://jam.dev', { waitUntil: 'domcontentloaded', timeout: 30000 });

    for (const c of cookies) {
      try {
        await context.addCookies([{
          name: c.name, value: c.value, domain: '.jam.dev',
          path: '/', httpOnly: false, secure: true, sameSite: 'Lax',
        }]);
      } catch (e) { console.log(`[cookie] Skipped ${c.name}: ${e.message}`); }
    }

    await page.goto('https://jam.dev/c/ad822df2-95f3-41cf-b7e3-4002403a2cbb', { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForTimeout(3000);
    const pageText = await page.evaluate(() => document.body.innerText || '');
    const needsLogin = pageText.includes('Log in or sign up') || pageText.includes('Continue with Apple');

    if (!needsLogin) {
      console.log('[cookie] ✓ Session injected — video access available!');
      console.log(`[cookie] Session saved to ${PROFILE_DIR}`);
    } else {
      console.log('[cookie] ⚠ Still seeing login prompt — cookies may be incomplete.');
    }
  } finally {
    await context.close();
  }
}

// ── Headless login via Email Magic Link ──
// Opens jam.dev/login, enters email, waits for you to paste the magic link.
// After successful auth, session is saved to ~/.config/jam-dev-analyzer/profile/
//
// Alternative: GitHub OAuth (headless, needs credentials)
//   Set JAM_GITHUB_USER + JAM_GITHUB_PASS [+ JAM_GITHUB_TOTP_SECRET]
//   Then run: node jam-extract.mjs --login --github
async function doLogin(useGitHub = false) {
  console.log(`[login] Launching headless browser...`);
  fs.mkdirSync(path.dirname(PROFILE_DIR), { recursive: true });

  const context = await chromium.launchPersistentContext(PROFILE_DIR, {
    headless: true,
    viewport: { width: 1920, height: 1080 },
    userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/148.0.0.0 Safari/537.36',
  });
  const page = await context.newPage();

  try {
    // 1) Go to jam.dev/login
    console.log('[login] Navigating to jam.dev/login...');
    await page.goto('https://jam.dev/login', { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForTimeout(2000);

    if (useGitHub) {
      await loginViaGitHub(page);
    } else {
      await loginViaEmailMagicLink(page);
    }

    // Verify success
    await page.waitForTimeout(2000);
    const finalUrl = page.url();
    console.log(`[login] Final URL: ${finalUrl}`);

    if (finalUrl.includes('jam.dev') && !finalUrl.includes('/login')) {
      console.log('[login] ✓ Successfully logged into jam.dev!');
      console.log(`[login] Session saved to ${PROFILE_DIR}`);
    } else {
      console.log('[login] ⚠ May not be logged in — try opening a jam URL to verify.');
    }

  } catch (err) {
    console.error(`[login] Error: ${err.message}`);
    process.exit(1);
  } finally {
    await context.close();
  }

  console.log('[login] Done. You can now run extractions with video frame capture.');
  process.exit(0);
}

// Email magic link flow: enter email → jam.dev sends link → user pastes it
async function loginViaEmailMagicLink(page) {
  // Read email from env or prompt
  let email = process.env.JAM_EMAIL;
  if (!email) {
    // Prompt via stdin (works over SSH)
    const { createInterface } = await import('node:readline');
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    email = await new Promise(resolve => {
      rl.question('[login] Enter your email for jam.dev magic link: ', (ans) => {
        rl.close();
        resolve(ans.trim());
      });
    });
  }
  if (!email) {
    console.error('[login] No email provided. Set JAM_EMAIL env var or enter when prompted.');
    process.exit(1);
  }

  console.log(`[login] Entering email: ${email}`);

  // Find the email input and submit
  const emailInput = await page.$('input[type="email"], input[name="email"], input[placeholder*="email" i]');
  if (!emailInput) {
    console.error('[login] Could not find email input field on login page.');
    process.exit(1);
  }

  await emailInput.fill(email);
  await page.waitForTimeout(500);

  // Click the submit/continue button
  await page.click('button[type="submit"], button:has-text("Continue")');
  await page.waitForTimeout(3000);

  // Check if we're on a "check your email" page
  const pageText = await page.evaluate(() => document.body.innerText || '');
  console.log(`[login] Page after submit: ${pageText.slice(0, 200)}`);

  // Prompt for magic link
  const { createInterface } = await import('node:readline');
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const magicLink = await new Promise(resolve => {
    rl.question('[login] Check your email. Paste the magic link here: ', (ans) => {
      rl.close();
      resolve(ans.trim());
    });
  });

  if (!magicLink || !magicLink.startsWith('http')) {
    console.error('[login] Invalid magic link. Must start with http/https.');
    process.exit(1);
  }

  console.log('[login] Navigating to magic link...');
  await page.goto(magicLink, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForTimeout(3000);
}

// GitHub OAuth flow (headless, needs JAM_GITHUB_USER + JAM_GITHUB_PASS)
async function loginViaGitHub(page) {
  const ghUser = process.env.JAM_GITHUB_USER;
  const ghPass = process.env.JAM_GITHUB_PASS;
  const totpSecret = process.env.JAM_GITHUB_TOTP_SECRET;

  if (!ghUser || !ghPass) {
    console.error('[login] GitHub OAuth requires JAM_GITHUB_USER and JAM_GITHUB_PASS env vars.');
    process.exit(1);
  }

  console.log('[login] Clicking GitHub OAuth...');
  await page.click('button:has-text("GitHub"), a:has-text("GitHub")');
  await page.waitForTimeout(3000);

  const currentUrl = page.url();
  console.log(`[login] Current URL: ${currentUrl}`);

  if (currentUrl.includes('github.com')) {
    const needsLogin = await page.$('input[name="login"]');
    if (needsLogin) {
      console.log('[login] GitHub login required — filling credentials...');
      await page.fill('input[name="login"]', ghUser);
      await page.fill('input[name="password"]', ghPass);
      await page.click('input[type="submit"], button[type="submit"]');
      await page.waitForTimeout(3000);

      const needsOtp = await page.$('input[name="app_otp"]');
      if (needsOtp && totpSecret) {
        console.log('[login] 2FA required — generating TOTP...');
        const totp = generateTOTP(totpSecret);
        await page.fill('input[name="app_otp"]', totp);
        await page.click('button[type="submit"]');
        await page.waitForTimeout(3000);
      } else if (needsOtp) {
        console.error('[login] GitHub 2FA required. Set JAM_GITHUB_TOTP_SECRET and retry, or use email magic link login.');
        process.exit(1);
      }
    }

    const needsAuth = await page.$('button:has-text("Authorize")');
    if (needsAuth) {
      console.log('[login] Authorizing jam.dev app...');
      await page.click('button:has-text("Authorize")');
      await page.waitForTimeout(5000);
    }
  }
}

// Generate TOTP code
function generateTOTP(secret) {
  const crypto = require('crypto');
  const base32Decode = (s) => {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
    s = s.toUpperCase().replace(/=+$/, '').replace(/[^A-Z2-7]/g, '');
    let bits = 0, value = 0, bytes = [];
    for (let i = 0; i < s.length; i++) {
      value = (value << 5) | alphabet.indexOf(s[i]);
      bits += 5;
      if (bits >= 8) { bytes.push((value >>> (bits - 8)) & 255); bits -= 8; }
    }
    return Buffer.from(bytes);
  };
  const key = base32Decode(secret);
  const counter = Math.floor(Date.now() / 1000 / 30);
  const buf = Buffer.alloc(8);
  buf.writeBigInt64BE(BigInt(counter));
  const hmac = crypto.createHmac('sha1', key).update(buf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const code = ((hmac[offset] & 0x7f) << 24) | (hmac[offset + 1] << 16) | (hmac[offset + 2] << 8) | hmac[offset + 3];
  return String(code % 1000000).padStart(6, '0');
}

function extractPattern(text, regex, filter) {
  const match = text.match(regex);
  if (!match) return '';
  const value = match[1] || match[0];
  if (filter && !filter(value)) return '';
  return value.trim();
}

function extractAllPatterns(text, regex) {
  return [...text.matchAll(regex)].map(m => m[0].trim());
}

function formatTime(seconds) {
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}m${String(s).padStart(2, '0')}s`;
}

function sanitizeFilename(s) {
  return s.replace(/[^a-zA-Z0-9_-]/g, '_').replace(/_+/g, '_').slice(0, 60);
}

main().catch(err => {
  console.error(`ERROR: ${err.message}`);
  process.exit(1);
});
