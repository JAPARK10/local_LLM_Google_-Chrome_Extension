/**
 * Background Service Worker – "Thin" entry point.
 * Responsible ONLY for:
 * 1. Opening Side Panel on click.
 * 2. Multi-page crawl (fetch + text extraction).
 * 3. Sending raw page data to Side Panel for indexing.
 */
import type {
  PanelToBackground,
  BackgroundToPanel,
} from '../types';

console.log('[Background] Service worker script starting...');

// ── Side Panel Setup ─────────────────────────────────────────────────────────

async function initSidePanel() {
  try {
    // @ts-ignore - setPanelBehavior is a newer API
    if (chrome.sidePanel && chrome.sidePanel.setPanelBehavior) {
      await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
      console.log('[Background] Declarative side panel behavior set.');
    }
  } catch (err) {
    console.error('[Background] Failed to set side panel behavior:', err);
  }
}

// 1. Initial set
initSidePanel();

// 2. Manual Fallback: Ensure the panel opens on click even if declarative fails
chrome.action.onClicked.addListener((tab) => {
  console.log('[Background] Action clicked, manually opening side panel.');
  // @ts-ignore
  chrome.sidePanel.open({ windowId: tab.windowId }).catch((err) => {
    console.error('[Background] Manual side panel open failed:', err);
  });
});

chrome.runtime.onInstalled.addListener((details) => {
  console.log('[Background] Extension installed/updated. Reason:', details.reason);
  initSidePanel();
});

chrome.runtime.onStartup.addListener(() => {
  initSidePanel();
});

// ── State ─────────────────────────────────────────────────────────────────────

let panelPort: chrome.runtime.Port | null = null;

// ── Helper: send to sidepanel ─────────────────────────────────────────────────

function sendToPanel(msg: BackgroundToPanel) {
  if (!panelPort) {
    console.warn('[Background] Cannot send message: No sidepanel connected');
    return;
  }
  panelPort.postMessage(msg);
}

function logToPanel(message: string) {
  console.log(`[Background Log] ${message}`);
  sendToPanel({ type: 'SCAN_LOG', message });
}

// ── Side panel connection ─────────────────────────────────────────────────────

chrome.runtime.onConnect.addListener((port) => {
  console.log('[Background] Received connection from:', port.name);
  if (port.name !== 'sidepanel') return;
  panelPort = port;

  port.onDisconnect.addListener(() => {
    console.log('[Background] Sidepanel disconnected');
    panelPort = null;
  });

  port.onMessage.addListener(async (msg: PanelToBackground) => {
    console.log('[Background] Received message from panel:', msg.type);
    handlePanelMessage(msg);
  });
});

/**
 * Fallback: Handle direct sendMessage from panel if the Port is dead.
 */
chrome.runtime.onMessage.addListener((msg: PanelToBackground, _sender, sendResponse) => {
  console.log('[Background] Received direct message:', msg.type);
  handlePanelMessage(msg);
  sendResponse({ ack: true });
  return true;
});

async function handlePanelMessage(msg: PanelToBackground) {
  switch (msg.type) {
    case 'SCAN_CURRENT_PAGE':
      await handleScan('single');
      break;
    case 'SCAN_WHOLE_SITE':
      await handleScan('site');
      break;
    case 'CLEAR_INDEX':
      break;
  }
}

// ── Crawl & index ─────────────────────────────────────────────────────────────

async function executePageDataExtraction(tabId: number) {
  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId },
    func: () => {
      const url = window.location.href;
      const title = document.title || url;

      // ── Remove noisy elements ──
      const noisy = ['script', 'style', 'noscript', 'nav', 'footer', 'header', '[aria-hidden="true"]'];
      const cloned = document.body.cloneNode(true) as HTMLElement;
      noisy.forEach((sel) => {
        cloned.querySelectorAll(sel).forEach((el) => el.remove());
      });

      const main = cloned.querySelector('main') || cloned.querySelector('article') || cloned;
      const text = (main.textContent || '')
        .replace(/\n{3,}/g, '\n\n')
        .replace(/[ \t]{2,}/g, ' ')
        .trim();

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
  });
  return result as { url: string; title: string; text: string; links: string[] };
}

async function handleScan(mode: 'single' | 'site') {
  logToPanel(`Initiating ${mode === 'single' ? 'Single Page' : 'Full Site'} scan...`);
  
  // Use currentWindow: true for Side Panel context
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  
  if (!tab?.id || !tab.url) {
    logToPanel('Error: No active tab identified in the current window.');
    sendToPanel({ type: 'SCAN_DONE', total: 0 });
    return;
  }

  // Handle restricted protocols
  const restrictedProtocols = ['chrome:', 'edge:', 'about:', 'devtools:', 'chrome-extension:'];
  const urlObj = new URL(tab.url);
  if (restrictedProtocols.includes(urlObj.protocol)) {
    logToPanel('⚠️ Restriction: SiteAssist cannot scrape system or browser-internal pages.');
    logToPanel('Please navigate to a standard website to use the scraper.');
    sendToPanel({ type: 'SCAN_DONE', total: 0 });
    return;
  }

  if (tab.url.includes('chrome.google.com/webstore')) {
    logToPanel('⚠️ Restriction: Chrome prevents extensions from scraping the Web Store.');
    sendToPanel({ type: 'SCAN_DONE', total: 0 });
    return;
  }

  const origin = new URL(tab.url).origin;
  logToPanel(`Target domain: ${origin}`);
  sendToPanel({ type: 'SCAN_STARTED', domain: origin });

  // 1. Ensure connectivity (No longer needed, executing script directly)
  // Removed ensureContentScript

  const visited = new Set<string>();
  const queue: string[] = [tab.url];
  let total = 0;
  let done = 0;

  // 2. Phase 1: Current page
  logToPanel('Extracting text from current page...');
  try {
    const pageData = await executePageDataExtraction(tab.id);
    if (pageData && pageData.text) {
      logToPanel(`Success: Found ${pageData.text.length} chars and ${(pageData.links || []).length} links.`);
      visited.add(pageData.url);
      total++;
      done++;
      sendToPanel({ 
        type: 'RAW_PAGE_DATA', 
        url: pageData.url, 
        title: pageData.title, 
        text: pageData.text,
        id: `page-0`,
        total, 
        done 
      });

      // Add discovered links to queue if site mode
      if (mode === 'site') {
        (pageData.links as string[]).forEach((l: string) => {
          if (!visited.has(l)) queue.push(l);
        });
      }
    } else {
      logToPanel('Warning: Current page returned no text.');
    }
  } catch (e) {
    logToPanel(`Phase 1 Error: ${e}`);
  }

  // If single page mode, we are done
  if (mode === 'single') {
    logToPanel(`Scan complete. Indexed ${done} pages.`);
    sendToPanel({ type: 'SCAN_DONE', total: done });
    return;
  }

  // 3. Phase 2: Fetch linked pages (up to 20)
  const MAX_PAGES = 20; 
  const fetchQueue = queue.slice(1, MAX_PAGES + 1);
  total += fetchQueue.length;
  logToPanel(`Phase 2: Queued ${fetchQueue.length} internal links for crawl.`);

  for (const url of fetchQueue) {
    if (visited.has(url)) continue;
    visited.add(url);
    try {
      logToPanel(`Fetching: ${url.replace(origin, '')}`);
      const html = await fetch(url, { signal: AbortSignal.timeout(6000) }).then((r) => r.text());
      const parsed = parseHtml(html, url);
      
      if (parsed.text.length < 100) {
        logToPanel(`Skipped (too short/noisy): ${parsed.title}`);
        done++;
        continue;
      }
      
      done++;
      sendToPanel({ 
        type: 'RAW_PAGE_DATA', 
        url, 
        title: parsed.title, 
        text: parsed.text,
        id: `page-${done}`,
        total, 
        done 
      });
    } catch (err) {
      logToPanel(`Fetch failed for ${url}: ${err}`);
      done++;
    }
  }

  logToPanel(`Scan complete. Indexed ${done} pages.`);
  sendToPanel({ type: 'SCAN_DONE', total: done });
}

/** Minimal HTML text extractor */
function parseHtml(html: string, _url: string): { title: string; text: string } {
  const titleMatch = html.match(/<title[^>]*>([^<]*)<\/title>/i);
  const title = titleMatch ? titleMatch[1].trim() : _url;

  const text = html
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s{2,}/g, ' ')
    .trim();

  return { title, text };
}
