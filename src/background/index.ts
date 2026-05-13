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

chrome.runtime.onInstalled.addListener(() => {
  console.log('[Background] Extension installed/updated');
  // @ts-ignore - setPanelBehavior is a newer API
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true })
    .catch((err) => console.error('[Background] Failed to set panel behavior:', err));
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
    switch (msg.type) {
      case 'SCAN_PAGE':
        await handleScan();
        break;
      case 'CLEAR_INDEX':
        break;
    }
  });
});

// ── Crawl & index ─────────────────────────────────────────────────────────────

async function handleScan() {
  console.log('[Background] Starting scan...');
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab?.id || !tab.url) {
    console.error('[Background] No active tab found to scan');
    return;
  }

  const origin = new URL(tab.url).origin;
  console.log('[Background] Scanning domain:', origin);
  sendToPanel({ type: 'SCAN_STARTED', domain: origin });

  // Get current page data via content script
  const visited = new Set<string>();
  const queue: string[] = [tab.url];
  let total = 0;
  let done = 0;

  // Phase 1: Current page
  try {
    const pageData = await chrome.tabs.sendMessage(tab.id, { type: 'GET_PAGE_DATA' });
    if (pageData?.text) {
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

      // Add discovered links to queue
      (pageData.links as string[]).forEach((l: string) => {
        if (!visited.has(l)) queue.push(l);
      });
    }
  } catch (e) {
    console.error('[Background] Content script communication failed:', e);
  }

  // Phase 2: Fetch linked pages (up to 20)
  const MAX_PAGES = 20; 
  const fetchQueue = queue.slice(1, MAX_PAGES + 1);
  total += fetchQueue.length;

  for (const url of fetchQueue) {
    if (visited.has(url)) continue;
    visited.add(url);
    try {
      const html = await fetch(url, { signal: AbortSignal.timeout(6000) }).then((r) => r.text());
      const parsed = parseHtml(html, url);
      if (parsed.text.length < 100) {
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
    } catch {
      done++;
    }
  }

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
