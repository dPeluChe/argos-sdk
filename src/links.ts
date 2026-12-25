import { closestOnPath, type ClickReader } from './clicks.js';

/** Plausible's list, so numbers compare across the two tools. */
export const DOWNLOAD_EXTENSIONS =
  'pdf xlsx docx txt rtf csv exe key pps ppt pptx 7z pkg rar gz zip avi mov mp4 mpeg wmv midi mp3 wav wma dmg iso msi'.split(
    ' ',
  );

// Ingest cuts top-level strings at 2048 chars.
const MAX_URL = 2048;

/** Origin and path only. Drops the query and fragment, not secrets in the path. */
export function originAndPath(url: URL): string {
  return (url.origin + url.pathname).slice(0, MAX_URL);
}

const SECRET_PARAM =
  /([?&#;][^=&#;]*(?:token|secret|passw(?:or)?d|api[-_]?key|jwt|signature|credential)=)[^&#;]+/gi;

/** A URL without the values of its secret-looking parameters: a reset link opens an account. */
export function withoutSecrets(url: string): string {
  return url.replace(SECRET_PARAM, '$1[Filtered]');
}

/**
 * Reports `outbound_click` or `file_download` for the link around the click,
 * or undefined when neither option is on. A file on another host is a
 * download, not both.
 */
export function linkReader(
  outbound: boolean | undefined,
  downloads: boolean | string[] | undefined,
): ClickReader | undefined {
  const extensions =
    downloads === true
      ? DOWNLOAD_EXTENSIONS
      : Array.isArray(downloads)
        ? downloads.map((ext) => ext.replace(/^\./, '').toLowerCase())
        : undefined;
  const outboundOn = outbound === true;
  if (!outboundOn && !extensions) return undefined;

  return (event) => {
    const here = globalThis.location as Location | undefined;
    // auxclick also fires for the right button; only the middle one opens a link.
    if (!here || (event.type === 'auxclick' && event.button !== 1)) return undefined;
    const link = closestOnPath(event, 'a[href], area[href]');
    const href = link?.getAttribute('href');
    if (!link || !href) return undefined;
    let url: URL;
    try {
      // baseURI is what the browser resolves against, <base href> included.
      url = new URL(href, link.baseURI);
    } catch {
      return undefined;
    }
    // mailto:, tel: and javascript: are not navigations to another site.
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;

    const extension = /\.([a-z0-9]+)$/i.exec(url.pathname)?.[1]?.toLowerCase();
    if (extension && extensions?.includes(extension)) {
      return { name: 'file_download', props: { url: originAndPath(url), extension } };
    }
    if (outboundOn && url.host !== here.host) {
      return { name: 'outbound_click', props: { url: originAndPath(url), host: url.host } };
    }
    return undefined;
  };
}
