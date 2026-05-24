/**
 * Tiny HTTP helpers shared across scrapers. Built on Node 22's native fetch.
 * - Enforces a polite delay between SEC calls (10 req/s ceiling)
 * - Always sets a User-Agent identifying the operator (SEC + many gov portals
 *   require this — anonymous requests get blocked)
 */
import { config } from '@copytrade/core';

let lastSecCallAt = 0;
const SEC_MIN_INTERVAL_MS = 110; // ~9 req/s — well under SEC's 10 req/s ceiling

export async function secFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const wait = SEC_MIN_INTERVAL_MS - (Date.now() - lastSecCallAt);
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastSecCallAt = Date.now();

  const headers = new Headers(init.headers);
  if (!headers.has('User-Agent')) headers.set('User-Agent', config.sources.secUserAgent);
  if (!headers.has('Accept-Encoding')) headers.set('Accept-Encoding', 'gzip, deflate');
  return fetch(url, { ...init, headers });
}

export async function plainFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  if (!headers.has('User-Agent')) {
    // Generic UA for non-SEC sources (House Clerk, Senate eFD, CourtListener)
    headers.set('User-Agent', config.sources.secUserAgent);
  }
  return fetch(url, { ...init, headers });
}

export async function fetchBuffer(url: string, init: RequestInit = {}): Promise<Buffer> {
  const res = await plainFetch(url, init);
  if (!res.ok) throw new Error(`GET ${url} failed: ${res.status}`);
  const ab = await res.arrayBuffer();
  return Buffer.from(ab);
}

export async function fetchText(url: string, init: RequestInit = {}): Promise<string> {
  const res = await plainFetch(url, init);
  if (!res.ok) throw new Error(`GET ${url} failed: ${res.status}`);
  return res.text();
}
