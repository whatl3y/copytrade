/**
 * Stealth Playwright browser helper for Senate eFD scraping.
 *
 * efdsearch.senate.gov sits behind Akamai Bot Manager — plain HTTP requests
 * (regardless of User-Agent) get a 403 with a "$(SERVE_403)" path token and
 * an "Access Denied" page. To get past it we need a real Chromium with:
 *   1) Stealth plugin to mask the WebDriver/automation fingerprints
 *   2) Randomized but coherent UA / viewport / locale (Akamai compares them)
 *   3) `--disable-blink-features=AutomationControlled` launch arg
 *   4) Warmup time on the landing page so the Akamai sensor JS can run
 *      and emit a valid `_abck` cookie before we hit search endpoints
 *   5) Persisted storageState between runs so we don't have to re-warm
 *      every time
 *
 * The pattern mirrors what we use in ~/nodejs/jeffreyepstein/src/libs/Crawler.ts
 * for the justice.gov Epstein crawler, simplified for a single-site scraper.
 */
import path from 'path';
import { promises as fs } from 'fs';
import { Browser, BrowserContext, Page } from 'playwright';
import { chromium } from 'playwright-extra';
import StealthPlugin from 'puppeteer-extra-plugin-stealth';
import { log } from '@copytrade/core';

chromium.use(StealthPlugin() as any);

interface Fingerprint {
  userAgent: string;
  viewport: { width: number; height: number };
  locale: string;
  platform: 'mac' | 'win' | 'linux';
}

const FINGERPRINTS: Fingerprint[] = [
  {
    userAgent:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36',
    viewport: { width: 1440, height: 900 },
    locale: 'en-US',
    platform: 'mac',
  },
  {
    userAgent:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    viewport: { width: 1680, height: 1050 },
    locale: 'en-US',
    platform: 'mac',
  },
  {
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36',
    viewport: { width: 1920, height: 1080 },
    locale: 'en-US',
    platform: 'win',
  },
  {
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    viewport: { width: 1366, height: 768 },
    locale: 'en-US',
    platform: 'win',
  },
];

function pickFingerprint(): Fingerprint {
  return FINGERPRINTS[Math.floor(Math.random() * FINGERPRINTS.length)];
}

/** Jitter helper to make our delays look human. */
export function randomDelay(baseMs: number): number {
  const jitter = baseMs * 0.5;
  return Math.floor(baseMs + Math.random() * jitter * 2 - jitter);
}

export async function jitterWait(baseMs: number): Promise<void> {
  await new Promise((r) => setTimeout(r, randomDelay(baseMs)));
}

const EFD_HOME = 'https://efdsearch.senate.gov/search/home/';
const EFD_SEARCH = 'https://efdsearch.senate.gov/search/';

/** Where we persist the browser session between runs. */
const SESSION_PATH = path.join(
  process.env.EFD_SESSION_DIR || path.join(process.cwd(), '.cache'),
  'efd-session.json',
);

async function loadSession(): Promise<any | undefined> {
  try {
    const buf = await fs.readFile(SESSION_PATH, 'utf8');
    return JSON.parse(buf);
  } catch {
    return undefined;
  }
}

async function saveSession(context: BrowserContext): Promise<void> {
  try {
    await fs.mkdir(path.dirname(SESSION_PATH), { recursive: true });
    const state = await context.storageState();
    await fs.writeFile(SESSION_PATH, JSON.stringify(state), 'utf8');
  } catch (err: any) {
    log.warn({ err: err.message }, 'Could not persist eFD session');
  }
}

/** Light human-like activity to keep the session looking natural. */
async function humanizePage(page: Page): Promise<void> {
  try {
    await jitterWait(800);
    await page.mouse.move(
      200 + Math.random() * 500,
      150 + Math.random() * 300,
      { steps: 8 },
    );
    await page.evaluate(() => window.scrollBy(0, 80 + Math.random() * 120));
    await jitterWait(400);
  } catch {
    // best-effort — don't fail the scrape if mouse jitter throws
  }
}

export interface EfdSession {
  browser: Browser;
  context: BrowserContext;
  page: Page;
  close: () => Promise<void>;
}

/**
 * Launch Chromium, navigate to /search/home/, accept the prohibition
 * agreement if needed, and return a Page positioned at /search/.
 *
 * Subsequent calls reuse the saved session and skip the agreement step
 * unless the cookies have expired.
 */
export async function openEfdSession(options: { headless?: boolean } = {}): Promise<EfdSession> {
  const headless = options.headless ?? (process.env.EFD_HEADLESS !== 'false');
  const fingerprint = pickFingerprint();
  const savedSession = await loadSession();

  log.info(
    {
      headless,
      platform: fingerprint.platform,
      viewport: fingerprint.viewport,
      hasSession: !!savedSession,
    },
    'Launching stealth Chromium for eFD',
  );

  const browser = await chromium.launch({
    headless,
    args: ['--disable-blink-features=AutomationControlled'],
  });

  const context = await browser.newContext({
    userAgent: fingerprint.userAgent,
    viewport: fingerprint.viewport,
    locale: fingerprint.locale,
    storageState: savedSession,
  });

  const page = await context.newPage();

  const close = async () => {
    try {
      await saveSession(context);
    } catch {
      /* ignore */
    }
    await context.close().catch(() => {});
    await browser.close().catch(() => {});
  };

  // Step 1: visit home; if the agreement form is present, accept it.
  try {
    await page.goto(EFD_HOME, { waitUntil: 'domcontentloaded', timeout: 30_000 });
  } catch (err: any) {
    log.error({ err: err.message }, 'Failed to load eFD home page');
    await close();
    throw err;
  }

  await jitterWait(1500); // let Akamai's sensor JS settle
  await humanizePage(page);

  // The agreement checkbox/button only appears when there's no valid session
  // cookie. After saving session, this whole block is a no-op.
  const agreementCheckbox = page.locator('input[name="prohibition_agreement"]');
  if (await agreementCheckbox.count().catch(() => 0)) {
    log.info('eFD agreement form present — accepting');
    try {
      await agreementCheckbox.check({ timeout: 5_000 });
      await jitterWait(600);
      // The submit button is usually unlabelled; submit via the form itself.
      await Promise.all([
        page.waitForLoadState('networkidle', { timeout: 30_000 }),
        page.evaluate(() => {
          const form = document.querySelector(
            'form[action*="/search/home/"], form',
          ) as HTMLFormElement | null;
          if (form) form.submit();
        }),
      ]);
    } catch (err: any) {
      log.warn({ err: err.message }, 'Agreement submit fallback path');
    }
  }

  // Ensure we end up on /search/ — the agreement POST redirects there.
  if (!page.url().endsWith('/search/')) {
    try {
      await page.goto(EFD_SEARCH, { waitUntil: 'domcontentloaded', timeout: 30_000 });
      await jitterWait(1200);
    } catch (err: any) {
      log.warn({ err: err.message }, 'Could not navigate to /search/');
    }
  }
  await humanizePage(page);

  // Sanity: if we're back on the home form, something blocked us.
  if (page.url().includes('/search/home')) {
    log.warn('Still on /search/home/ after agreement — Akamai likely blocked');
  }

  return { browser, context, page, close };
}

export { EFD_HOME, EFD_SEARCH };
