import { header, type HeaderSource } from './spine.js';

/** What a request has to show: a web `Request`, node's or Express's own. */
export interface IncomingRequest {
  method?: string | undefined;
  url?: string | URL | undefined;
  /** Express rewrites `url` inside a mounted router and keeps the whole one here. */
  originalUrl?: string | undefined;
  headers: HeaderSource;
}

export interface AIVisitProps {
  path: string;
  user_agent: string;
  signature_agent?: string;
  status?: number;
}

// Wide on purpose: ingest names the agent, so a new bot of a known vendor, or
// any `Something-User/1.0`, needs no SDK release.
const AI_AGENT =
  /openai|oai-|chatgpt|gptbot|claude|anthropic|perplexity|mistralai|cohere|deepseek|bytespider|ccbot|duckassist|applebot|amazonbot|amzn-|google-(?:agent|gemini|notebooklm|cloudvertex)|meta-(?:external(?:agent|fetcher)|webindexer)|[a-z]-user\/\d/i;

// A person in the desktop app of a vendor: `Claude/1.0 Chrome/138 Electron/37`.
const DESKTOP_APP = /\bElectron\/\d/i;

// Assets, and what a crawler reads around the pages (sitemaps and feeds are XML).
const NOT_A_PAGE =
  /^\/(?:_next\/|robots\.txt$)|\.(?:m?js|css|map|xml|png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|otf|mp4|webm)$/i;

const MAX_USER_AGENT = 256;
const MAX_SIGNATURE_AGENT = 128;
const MAX_PATH = 512;

function pathOf(url: string): string {
  const path = url.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, '').replace(/[?#].*$/s, '');
  return (path || '/').slice(0, MAX_PATH);
}

/** The visit of an AI agent reading a page, or `undefined` for anybody and anything else. */
export function aiVisitFrom(request: IncomingRequest): AIVisitProps | undefined {
  if ((request.method ?? 'GET').toUpperCase() !== 'GET') return undefined;
  const userAgent = header(request.headers, 'user-agent') ?? '';
  // Agents that drive a real browser look like Chrome and sign their requests.
  const signed = header(request.headers, 'signature-agent')?.trim();
  if (
    !signed &&
    (!AI_AGENT.test(userAgent.slice(0, MAX_USER_AGENT)) || DESKTOP_APP.test(userAgent))
  )
    return undefined;
  const url = request.originalUrl ?? request.url;
  if (!url) return undefined;
  const path = pathOf(String(url));
  if (NOT_A_PAGE.test(path)) return undefined;
  return {
    path,
    user_agent: userAgent.slice(0, MAX_USER_AGENT),
    ...(signed && { signature_agent: signed.slice(0, MAX_SIGNATURE_AGENT) }),
  };
}
