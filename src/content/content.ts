/**
 * Content script – runs in the context of every page the user visits.
 * Extracts clean text and all same-domain links from the current page.
 */

interface PageData {
  url: string;
  title: string;
  text: string;
  links: string[];
}

function extractPageData(): PageData {
  const url = window.location.href;
  const title = document.title || url;

  // ── Remove noisy elements ──
  const noisy = ['script', 'style', 'noscript', 'nav', 'footer', 'header', '[aria-hidden="true"]'];
  const cloned = document.body.cloneNode(true) as HTMLElement;
  noisy.forEach((sel) => {
    cloned.querySelectorAll(sel).forEach((el) => el.remove());
  });

  // Prefer <main> or <article> content, fall back to full body
  const main = cloned.querySelector('main') || cloned.querySelector('article') || cloned;
  const text = (main.textContent || '')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();

  // ── Gather internal links ──
  const origin = window.location.origin;
  const linkEls = document.querySelectorAll<HTMLAnchorElement>('a[href]');
  const seen = new Set<string>();
  const links: string[] = [];

  linkEls.forEach((a) => {
    try {
      const resolved = new URL(a.href, origin);
      if (
        resolved.origin === origin &&
        !resolved.hash && // skip anchor-only links
        !seen.has(resolved.href) &&
        !resolved.pathname.match(/\.(pdf|zip|png|jpg|jpeg|gif|svg|ico|css|js)$/i)
      ) {
        seen.add(resolved.href);
        links.push(resolved.href);
      }
    } catch {
      // malformed href, skip
    }
  });

  return { url, title, text, links };
}

// Listen for requests from background, with safety check for orphaned content scripts
if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message.type === 'PING') {
      sendResponse({ ack: true });
    } else if (message.type === 'GET_PAGE_DATA') {
      sendResponse(extractPageData());
    }
    return true; // keep channel open for async
  });
}
