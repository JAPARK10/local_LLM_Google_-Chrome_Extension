import React, { useEffect, useRef, useState, useCallback } from 'react';
import ReactDOM from 'react-dom/client';
import './sidepanel.css';
import type { 
  BackgroundToPanel, 
  ChatMessage, 
  Source, 
  BgToEmbedWorker, 
  EmbedWorkerToBg, 
  BgToLLMWorker, 
  LLMWorkerToBg,
  IndexedChunk
} from '../types';

// ── Types ──────────────────────────────────────────────────────────────────────

type ScanStatus = 'idle' | 'scanning' | 'ready' | 'error';
type ModelStatus = 'loading' | 'ready';

interface IndexedPage {
  url: string;
  title: string;
}

// ── Helpers ────────────────────────────────────────────────────────────────────

function uid() {
  return Math.random().toString(36).slice(2, 9);
}

function truncate(str: string, max: number) {
  return str.length > max ? str.slice(0, max) + '…' : str;
}

// ── Component ──────────────────────────────────────────────────────────────────

export default function SidePanel() {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState('');
  const [scanStatus, setScanStatus] = useState<ScanStatus>('idle');
  const [modelStatus, setModelStatus] = useState<ModelStatus>('loading');
  const [modelProgress, setModelProgress] = useState('Initializing models…');
  const [indexedPages, setIndexedPages] = useState<IndexedPage[]>([]);
  const [scanProgress, setScanProgress] = useState<{ done: number; total: number } | null>(null);
  const [domain, setDomain] = useState('');
  const [isAnswering, setIsAnswering] = useState(false);

  const portRef = useRef<chrome.runtime.Port | null>(null);
  const chatEndRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const streamingIdRef = useRef<string | null>(null);

  // ── Workers ────────────────────────────────────────────────────────────────

  const embedWorkerRef = useRef<Worker | null>(null);
  const llmWorkerRef = useRef<Worker | null>(null);
  const searchResolveRef = useRef<((chunks: IndexedChunk[]) => void) | null>(null);

  useEffect(() => {
    console.log('[SidePanel] Initializing workers...');
    
    const handleError = (e: ErrorEvent | PromiseRejectionEvent) => {
      const msg = 'reason' in e ? e.reason : e.message;
      console.error('[SidePanel Global Error]', msg);
      setModelStatus('loading');
      setModelProgress(`❌ Error: ${truncate(String(msg), 100)}`);
      setIsAnswering(false);
    };

    window.addEventListener('error', handleError);
    window.addEventListener('unhandledrejection', handleError);

    try {
      // 1. Setup Embedding Worker
      const embedWorker = new Worker(
        new URL('../workers/embedding.worker.ts', import.meta.url),
        { type: 'module' }
      );
      embedWorkerRef.current = embedWorker;

      embedWorker.onmessage = (event: MessageEvent<EmbedWorkerToBg>) => {
        const msg = event.data;
        console.log('[SidePanel] Received from EmbedWorker:', msg.type);
        if (msg.type === 'SEARCH_RESULTS' && searchResolveRef.current) {
          searchResolveRef.current(msg.results);
          searchResolveRef.current = null;
        } else if (msg.type === 'ERROR') {
          handleError(new ErrorEvent('error', { message: msg.error }));
        }
      };

      // 2. Setup LLM Worker
      const llmWorker = new Worker(
        new URL('../workers/llm.worker.ts', import.meta.url),
        { type: 'module' }
      );
      llmWorkerRef.current = llmWorker;

      llmWorker.onmessage = (event: MessageEvent<LLMWorkerToBg>) => {
        const msg = event.data;
        console.log('[SidePanel] Received from LLMWorker:', msg.type);
        handleLlmWorkerMessage(msg);
      };

      // Initialize model
      console.log('[SidePanel] Posting LOAD_MODEL to LLMWorker');
      llmWorker.postMessage({ type: 'LOAD_MODEL' } satisfies BgToLLMWorker);

    } catch (e: any) {
      handleError(new ErrorEvent('error', { message: `Worker initialization failed: ${e.message}` }));
    }

    return () => {
      console.log('[SidePanel] Terminating workers');
      window.removeEventListener('error', handleError);
      window.removeEventListener('unhandledrejection', handleError);
      embedWorkerRef.current?.terminate();
      llmWorkerRef.current?.terminate();
    };
  }, []);

  const handleLlmWorkerMessage = (msg: LLMWorkerToBg) => {
    switch (msg.type) {
      case 'MODEL_LOADING':
        setModelProgress(msg.progress);
        break;
      case 'MODEL_READY':
        setModelStatus('ready');
        break;
      case 'CHUNK':
        appendChunk(msg.text);
        break;
      case 'DONE':
        finishAnswer();
        break;
      case 'ERROR':
        showError(msg.error);
        break;
    }
  };

  // ── Communication & Orchestration ──────────────────────────────────────────
  
  const sendToBackground = useCallback((msg: any) => {
    try {
      if (!portRef.current) {
        console.warn('[SidePanel] Port not connected');
        return;
      }
      portRef.current.postMessage(msg);
    } catch (e) {
      console.warn('[SidePanel] Failed to send to background (port disconnected?):', e);
      // Attempt to reconnect if needed
      try {
        const port = chrome.runtime.connect({ name: 'sidepanel' });
        portRef.current = port;
        port.postMessage(msg);
      } catch (err) {
        console.error('[SidePanel] Reconnection failed:', err);
      }
    }
  }, []);

  useEffect(() => {
    console.log('[SidePanel] Connecting to background script...');
    const port = chrome.runtime.connect({ name: 'sidepanel' });
    portRef.current = port;

    port.onMessage.addListener((msg: BackgroundToPanel) => {
      console.log('[SidePanel] Received from Background:', msg.type);
      switch (msg.type) {
        case 'SCAN_STARTED':
          setDomain(msg.domain);
          setScanStatus('scanning');
          setScanProgress({ done: 0, total: 1 });
          setIndexedPages([]);
          embedWorkerRef.current?.postMessage({ type: 'CLEAR' } satisfies BgToEmbedWorker);
          break;

        case 'RAW_PAGE_DATA':
          console.log('[SidePanel] Indexing page:', msg.url);
          setIndexedPages((prev) => [...prev, { url: msg.url, title: msg.title }]);
          setScanProgress({ done: msg.done, total: msg.total });
          // Send to embedding worker
          embedWorkerRef.current?.postMessage({
            type: 'EMBED_CHUNKS',
            chunks: [{ id: msg.id, url: msg.url, title: msg.title, text: msg.text }]
          } satisfies BgToEmbedWorker);
          break;

        case 'SCAN_DONE':
          setScanStatus('ready');
          setScanProgress(null);
          break;

        case 'SCAN_ERROR':
          setScanStatus('error');
          break;
      }
    });

    return () => port.disconnect();
  }, []);

  // ── RAG Logic ──────────────────────────────────────────────────────────────

  const handleAsk = async (question: string, history: ChatMessage[]) => {
    if (!embedWorkerRef.current || !llmWorkerRef.current) return;

    // 1. Retrieve chunks
    const results = await new Promise<IndexedChunk[]>((resolve) => {
      searchResolveRef.current = resolve;
      embedWorkerRef.current?.postMessage({ type: 'SEARCH', query: question, topK: 5 } satisfies BgToEmbedWorker);
    });

    const sources: Source[] = results.map((c) => ({
      url: c.url,
      title: c.title,
      snippet: c.text.slice(0, 180),
    }));

    // 2. Start assistant message with sources
    const newId = uid();
    streamingIdRef.current = newId;
    setMessages((prev) => [
      ...prev,
      { id: newId, role: 'assistant', content: '', sources, streaming: true },
    ]);

    // 3. Construct prompt
    const contextBlock = results
      .map((c, i) => `[Source ${i + 1}: ${c.title}]\n${c.text}`)
      .join('\n\n---\n\n');

    const historyBlock = history
      .slice(-6)
      .map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content}`)
      .join('\n');

    const prompt = `You are SiteAssist, a helpful AI that answers questions about website content.
Use ONLY the provided context to answer. If the answer is not in the context, say "I couldn't find that in the indexed pages."
Be concise, accurate, and cite the source title when relevant.

=== WEBSITE CONTENT ===
${contextBlock}

=== CONVERSATION HISTORY ===
${historyBlock}

=== USER QUESTION ===
${question}

=== YOUR ANSWER ===`;

    // 4. Generate
    llmWorkerRef.current.postMessage({ type: 'GENERATE', prompt } satisfies BgToLLMWorker);
  };

  // ── Message Handlers ───────────────────────────────────────────────────────

  const appendChunk = (chunk: string) => {
    if (!streamingIdRef.current) return;
    const sid = streamingIdRef.current;
    setMessages((prev) =>
      prev.map((m) => (m.id === sid ? { ...m, content: m.content + chunk } : m))
    );
  };

  const finishAnswer = () => {
    setIsAnswering(false);
    setMessages((prev) =>
      prev.map((m) => (m.id === streamingIdRef.current ? { ...m, streaming: false } : m))
    );
    streamingIdRef.current = null;
  };

  const showError = (err: string) => {
    setIsAnswering(false);
    streamingIdRef.current = null;
    setMessages((prev) => [
      ...prev,
      { id: uid(), role: 'assistant', content: `⚠️ ${err}` },
    ]);
  };

  // ── UI Actions ─────────────────────────────────────────────────────────────

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages]);

  const handleScan = useCallback(() => {
    if (scanStatus === 'scanning') return;
    sendToBackground({ type: 'SCAN_PAGE' });
  }, [scanStatus, sendToBackground]);

  const handleSend = useCallback(() => {
    const q = input.trim();
    if (!q || isAnswering || modelStatus !== 'ready' || scanStatus !== 'ready') return;

    const userMsg: ChatMessage = { id: uid(), role: 'user', content: q };
    const newMessages = [...messages, userMsg];
    setMessages(newMessages);
    setInput('');
    setIsAnswering(true);

    handleAsk(q, newMessages);

    if (textareaRef.current) textareaRef.current.style.height = 'auto';
  }, [input, isAnswering, modelStatus, scanStatus, messages]);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  };

  const handleTextareaChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    setInput(e.target.value);
    e.target.style.height = 'auto';
    e.target.style.height = Math.min(e.target.scrollHeight, 100) + 'px';
  };

  const scanStatusLabel = () => {
    if (scanStatus === 'idle') return 'Not yet indexed';
    if (scanStatus === 'scanning') {
      if (scanProgress) return `Indexing… ${scanProgress.done}/${scanProgress.total} pages`;
      return 'Starting…';
    }
    if (scanStatus === 'ready') return `${indexedPages.length} page${indexedPages.length !== 1 ? 's' : ''} indexed`;
    return 'Error during scan';
  };

  const canChat = modelStatus === 'ready' && scanStatus === 'ready';
  const progressPct = scanProgress
    ? Math.round((scanProgress.done / Math.max(scanProgress.total, 1)) * 100)
    : 0;

  return (
    <div className="app">
      {/* Header */}
      <div className="header">
        <div className="header-brand">
          <div className="header-logo">✦</div>
          <div>
            <div className="header-title">SiteAssist</div>
            {domain && <div className="header-domain">{domain}</div>}
          </div>
        </div>
        <button
          className="btn btn-secondary"
          onClick={() => {
            sendToBackground({ type: 'CLEAR_INDEX' });
            embedWorkerRef.current?.postMessage({ type: 'CLEAR' } satisfies BgToEmbedWorker);
            setIndexedPages([]);
            setScanStatus('idle');
            setScanProgress(null);
            setMessages([]);
          }}
          disabled={scanStatus === 'scanning'}
          title="Clear index and chat"
        >
          ↺ Reset
        </button>
      </div>

      {/* Model loading bar */}
      {modelStatus === 'loading' && (
        <div className="model-loader">
          <div className="spinner" />
          <span>{truncate(modelProgress, 60)}</span>
        </div>
      )}

      {/* Index panel */}
      <div className="index-panel">
        <div className="status-row">
          <div
            className={`status-dot ${
              scanStatus === 'ready'
                ? 'ready'
                : scanStatus === 'scanning'
                ? 'indexing'
                : scanStatus === 'error'
                ? 'error'
                : ''
            }`}
          />
          <span className="status-text">{scanStatusLabel()}</span>
          <button
            className="btn btn-primary"
            onClick={handleScan}
            disabled={scanStatus === 'scanning' || modelStatus === 'loading'}
          >
            {scanStatus === 'scanning' ? '⏳ Scanning…' : scanStatus === 'ready' ? '↻ Re-scan' : '⚡ Scan Site'}
          </button>
        </div>

        {/* Progress bar */}
        {scanStatus === 'scanning' && scanProgress && (
          <div className="progress-bar-wrap">
            <div className="progress-bar-fill" style={{ width: `${progressPct}%` }} />
          </div>
        )}

        {/* Indexed pages chips */}
        {indexedPages.length > 0 && scanStatus !== 'scanning' && (
          <div className="index-pages">
            <div className="index-pages-label">Indexed pages</div>
            <div className="pages-list">
              {indexedPages.map((p) => (
                <div key={p.url} className="page-chip" title={p.url}>
                  {truncate(p.title || p.url, 24)}
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Chat area */}
      <div className="chat-area">
        {messages.length === 0 ? (
          <div className="chat-empty">
            <div className="chat-empty-icon">✦</div>
            <div className="chat-empty-text">
              {scanStatus !== 'ready'
                ? 'Click "Scan Site" to index this website, then ask anything about it.'
                : 'Site indexed! Ask me anything about this page.'}
            </div>
          </div>
        ) : (
          messages.map((msg) => (
            <div key={msg.id} className={`message message-${msg.role}`}>
              <div
                className={`message-bubble${msg.streaming ? ' streaming' : ''}`}
              >
                {msg.content}
              </div>
              {msg.sources && msg.sources.length > 0 && (
                <div className="sources">
                  {msg.sources.map((src: Source, i: number) => (
                    <a
                      key={i}
                      className="source-chip"
                      href={src.url}
                      target="_blank"
                      rel="noreferrer"
                      title={src.snippet}
                    >
                      🔗 {truncate(src.title, 20)}
                    </a>
                  ))}
                </div>
              )}
            </div>
          ))
        )}
        <div ref={chatEndRef} />
      </div>

      {/* Input area */}
      <div className="input-area">
        <div className="input-row">
          <textarea
            ref={textareaRef}
            className="chat-input"
            rows={1}
            placeholder={
              !canChat
                ? scanStatus !== 'ready'
                  ? 'Scan the site first…'
                  : 'Loading AI model…'
                : 'Ask about this website…'
            }
            value={input}
            onChange={handleTextareaChange}
            onKeyDown={handleKeyDown}
            disabled={!canChat || isAnswering}
          />
          <button
            className="send-btn"
            onClick={handleSend}
            disabled={!canChat || isAnswering || !input.trim()}
            title="Send (Enter)"
          >
            {isAnswering ? '⏳' : '➤'}
          </button>
        </div>
        <div className="input-hint">
          {canChat ? 'Enter to send · Shift+Enter for newline' : ''}
        </div>
      </div>
    </div>
  );
}

const rootElement = document.getElementById('root');
if (rootElement) {
  ReactDOM.createRoot(rootElement).render(
    <React.StrictMode>
      <SidePanel />
    </React.StrictMode>
  );
}
