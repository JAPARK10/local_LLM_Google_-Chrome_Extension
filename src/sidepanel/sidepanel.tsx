import React, { useEffect, useRef, useState, useCallback, useMemo } from 'react';
import ReactDOM from 'react-dom/client';
import '../index.css';
import type { 
  BackgroundToPanel, 
  ChatMessage, 
  Source, 
  BgToEmbedWorker, 
  EmbedWorkerToBg, 
  BgToLLMWorker, 
  LLMWorkerToBg,
  IndexedChunk,
  ChatSession
} from '../types';

console.log('[SidePanel] Script loaded');

type ScanStatus = 'idle' | 'scanning' | 'ready' | 'error';
type ModelStatus = 'loading' | 'ready';

interface IndexedPage {
  url: string;
  title: string;
  included: boolean;
  length: number;
}

const MAX_CHAR_BUDGET = 20000;

function uid() {
  return Math.random().toString(36).slice(2, 9);
}

function truncate(str: string, max: number) {
  return str.length > max ? str.slice(0, max) + '…' : str;
}

export default function SidePanel() {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState('');
  const [scanStatus, setScanStatus] = useState<ScanStatus>('idle');
  const [modelStatus, setModelStatus] = useState<ModelStatus>('loading');
  const [modelProgress, setModelProgress] = useState('Initializing Engine…');
  const [modelProgressPct, setModelProgressPct] = useState(0);
  
  const [indexedPages, setIndexedPages] = useState<IndexedPage[]>([]);
  const [scanProgress, setScanProgress] = useState<{ done: number; total: number } | null>(null);
  const [domain, setDomain] = useState('');
  
  const [isAnswering, setIsAnswering] = useState(false);
  const [isConnected, setIsConnected] = useState(false);
  const [systemLogs, setSystemLogs] = useState<string[]>([]);

  // ── New State for Context & History ──
  const [showContextModal, setShowContextModal] = useState(false);
  const [showHistoryModal, setShowHistoryModal] = useState(false);
  const [deletingUrls, setDeletingUrls] = useState<Record<string, boolean>>({});
  
  const [sessionId, setSessionId] = useState<string>(uid());
  const [saveLocally, setSaveLocally] = useState<boolean>(false);
  const [savedSessions, setSavedSessions] = useState<ChatSession[]>([]);

  const portRef = useRef<chrome.runtime.Port | null>(null);
  const chatEndRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const streamingIdRef = useRef<string | null>(null);

  const logDebug = useCallback((msg: string) => {
    const time = new Date().toLocaleTimeString([], { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
    const logLine = `[${time}] ${msg}`;
    console.log(`[SidePanel Debug] ${logLine}`);
    setSystemLogs(prev => [logLine, ...prev].slice(0, 20));
  }, []);

  // ── Storage & History Management ──
  useEffect(() => {
    chrome.storage.local.get(['savedSessions', 'saveLocalPreference'], (result) => {
      if (result.savedSessions) {
        setSavedSessions(result.savedSessions);
      }
      if (result.saveLocalPreference !== undefined) {
        setSaveLocally(result.saveLocalPreference);
      }
    });
  }, []);

  const saveCurrentSession = useCallback((msgs: ChatMessage[], savePref: boolean) => {
    if (!savePref) return;
    setSavedSessions(prev => {
      const existingIdx = prev.findIndex(s => s.id === sessionId);
      const title = msgs.length > 0 ? (msgs[0].content.slice(0, 30) + '...') : 'New Chat';
      const newSession: ChatSession = {
        id: sessionId,
        title,
        updatedAt: Date.now(),
        messages: msgs,
        lastContextDomain: domain
      };
      
      let next = [...prev];
      if (existingIdx >= 0) {
        next[existingIdx] = newSession;
      } else {
        next.unshift(newSession);
      }
      chrome.storage.local.set({ savedSessions: next });
      return next;
    });
  }, [sessionId, domain]);

  const handleToggleSave = (checked: boolean) => {
    setSaveLocally(checked);
    chrome.storage.local.set({ saveLocalPreference: checked });
    
    if (checked) {
      saveCurrentSession(messages, true);
    } else {
      // User unchecked, delete current session from storage
      setSavedSessions(prev => {
        const next = prev.filter(s => s.id !== sessionId);
        chrome.storage.local.set({ savedSessions: next });
        return next;
      });
    }
  };

  const startNewChat = () => {
    setSessionId(uid());
    setMessages([]);
    setIndexedPages([]);
    setScanStatus('idle');
    setScanProgress(null);
    embedWorkerRef.current?.postMessage({ type: 'CLEAR' } satisfies BgToEmbedWorker);
  };

  const loadSession = (session: ChatSession) => {
    setSessionId(session.id);
    setMessages(session.messages);
    setSaveLocally(true); // if loading from storage, it implies we want it saved
    setShowHistoryModal(false);
  };

  // ── Workers ────────────────────────────────────────────────────────────────

  const embedWorkerRef = useRef<Worker | null>(null);
  const llmWorkerRef = useRef<Worker | null>(null);
  const searchResolveRef = useRef<((chunks: IndexedChunk[]) => void) | null>(null);
  const llmWorkerMessageHandlerRef = useRef<(msg: LLMWorkerToBg) => void>(() => {});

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
        llmWorkerMessageHandlerRef.current(msg);
      };

      // Initialize model
      llmWorker.postMessage({ type: 'LOAD_MODEL' } satisfies BgToLLMWorker);

    } catch (e: any) {
      handleError(new ErrorEvent('error', { message: `Worker initialization failed: ${e.message}` }));
    }

    return () => {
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
        setModelProgressPct(msg.progressPct);
        break;
      case 'MODEL_READY':
        setModelStatus('ready');
        setModelProgressPct(100);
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

  llmWorkerMessageHandlerRef.current = handleLlmWorkerMessage;

  // ── Communication ──────────────────────────────────────────────────────────
  
  const sendToBackground = useCallback(async (msg: any) => {
    logDebug(`Push: ${msg.type}`);
    if (portRef.current) {
      try {
        portRef.current.postMessage(msg);
        return;
      } catch (e) {
        portRef.current = null;
        setIsConnected(false);
      }
    }
    // Fallback
    try {
      const response = await chrome.runtime.sendMessage(msg);
      if (response?.ack) return;
    } catch (e) { /* silent */ }

    // Reconnect
    try {
      const port = chrome.runtime.connect({ name: 'sidepanel' });
      portRef.current = port;
      setIsConnected(true);
      port.postMessage(msg);
    } catch (err) {
      setIsConnected(false);
    }
  }, [logDebug]);

  useEffect(() => {
    const port = chrome.runtime.connect({ name: 'sidepanel' });
    portRef.current = port;
    setIsConnected(true);

    port.onDisconnect.addListener(() => setIsConnected(false));

    port.onMessage.addListener((msg: BackgroundToPanel) => {
      switch (msg.type) {
        case 'SCAN_STARTED':
          setDomain(msg.domain);
          setScanStatus('scanning');
          setScanProgress({ done: 0, total: 1 });
          break;

        case 'RAW_PAGE_DATA':
          const charLen = msg.text.length;
          setIndexedPages(prev => {
            const currentBudget = prev.filter(p => p.included).reduce((acc, p) => acc + p.length, 0);
            const canInclude = currentBudget + charLen <= MAX_CHAR_BUDGET;
            return [...prev, { url: msg.url, title: msg.title, included: canInclude, length: charLen }];
          });
          setScanProgress({ done: msg.done, total: msg.total });
          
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

        case 'SCAN_LOG':
          logDebug(msg.message);
          break;
      }
    });

    return () => port.disconnect();
  }, [logDebug]);

  // ── RAG Logic ──────────────────────────────────────────────────────────────

  const handleAsk = useCallback(async (question: string, history: ChatMessage[]) => {
    if (!llmWorkerRef.current) return;

    let results: IndexedChunk[] = [];
    
    // Only search if we have included pages
    const hasIncludedPages = indexedPages.some(p => p.included);
    if (hasIncludedPages && embedWorkerRef.current) {
      const searchStart = performance.now();
      logDebug('Embedding & searching knowledge...');
      
      const rawResults = await new Promise<IndexedChunk[]>((resolve) => {
        searchResolveRef.current = resolve;
        embedWorkerRef.current?.postMessage({ type: 'SEARCH', query: question, topK: 5 } satisfies BgToEmbedWorker);
      });
      
      // Filter results to only included URLs
      const includedUrls = new Set(indexedPages.filter(p => p.included).map(p => p.url));
      results = rawResults.filter(r => includedUrls.has(r.url));
      
      const searchEnd = performance.now();
      logDebug(`Vector search complete: ${Math.round(searchEnd - searchStart)}ms`);
    } else {
      logDebug('No context included. Proceeding as General Assistant.');
    }

    const sources: Source[] = results.map((c) => ({
      url: c.url,
      title: c.title, // Fixed to map chunk title properly
      snippet: c.text.slice(0, 180),
    }));

    const newId = uid();
    streamingIdRef.current = newId;
    setMessages((prev) => [
      ...prev,
      { id: newId, role: 'assistant', content: '', sources, streaming: true },
    ]);

    const contextBlock = results
      .map((c, i) => `[Source ${i + 1}: ${c.title}]\n${c.text}`)
      .join('\n\n---\n\n');

    const messagesToSend: Array<{ role: 'system' | 'user' | 'assistant', content: string }> = [
      {
        role: 'system',
        content: 'You are SiteAssist, a helpful AI assistant. Use the provided website context to answer accurately if relevant.'
      }
    ];
    
    // Add last 6 turns of conversation to avoid context bloating
    history.slice(-6).forEach(m => {
      messagesToSend.push({ role: m.role, content: m.content });
    });

    if (contextBlock.length > 0 && messagesToSend.length > 1) {
      const lastMsgIndex = messagesToSend.length - 1;
      messagesToSend[lastMsgIndex].content = `=== SCRAPED WEBSITES ===\n${contextBlock}\n\nAbove there are a couple of scraped websites which are used to answer the following question.\n\nQuestion: ${messagesToSend[lastMsgIndex].content}`;
    }

    logDebug('AI Reasoning started...');
    (window as any)._llmStartTime = performance.now();
    llmWorkerRef.current.postMessage({ type: 'GENERATE', messages: messagesToSend } satisfies BgToLLMWorker);
  }, [indexedPages, logDebug]);

  const appendChunk = (chunk: string) => {
    if (!streamingIdRef.current) return;
    if ((window as any)._llmStartTime) {
      const ttft = Math.round(performance.now() - (window as any)._llmStartTime);
      logDebug(`Reasoning complete. First word in ${ttft}ms.`);
      (window as any)._llmStartTime = null;
    }
    const sid = streamingIdRef.current;
    let updatedMsgs: ChatMessage[] = [];
    setMessages((prev) => {
      updatedMsgs = prev.map((m) => (m.id === sid ? { ...m, content: m.content + chunk } : m));
      return updatedMsgs;
    });
  };

  const finishAnswer = () => {
    setIsAnswering(false);
    let finalMsgs: ChatMessage[] = [];
    setMessages((prev) => {
      finalMsgs = prev.map((m) => (m.id === streamingIdRef.current ? { ...m, streaming: false } : m));
      return finalMsgs;
    });
    streamingIdRef.current = null;
    // Auto-save history after generation completes
    if (saveLocally) {
       // Timeout ensures state is updated
       setTimeout(() => setMessages(m => { saveCurrentSession(m, saveLocally); return m; }), 100);
    }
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

  const handleSend = useCallback(() => {
    const q = input.trim();
    if (!q || isAnswering || modelStatus !== 'ready') return;

    const userMsg: ChatMessage = { id: uid(), role: 'user', content: q };
    const newMessages = [...messages, userMsg];
    
    setMessages(newMessages);
    setInput('');
    setIsAnswering(true);
    
    // Save locally on user send
    if (saveLocally) saveCurrentSession(newMessages, saveLocally);

    handleAsk(q, newMessages);
    if (textareaRef.current) textareaRef.current.style.height = 'auto';
  }, [input, isAnswering, modelStatus, saveLocally, saveCurrentSession, messages, handleAsk]);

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

  // ── Context Manager Logic ──────────────────────────────────────────────────

  const currentContextCharLength = useMemo(() => {
    return indexedPages.filter(p => p.included).reduce((acc, p) => acc + p.length, 0);
  }, [indexedPages]);

  const isBudgetExceeded = currentContextCharLength > MAX_CHAR_BUDGET;

  const togglePageIncluded = (url: string) => {
    setIndexedPages(prev => prev.map(p => {
      if (p.url === url) {
        // Warning: We allow manual toggling even if it exceeds, giving power to the user.
        return { ...p, included: !p.included };
      }
      return p;
    }));
  };

  const deletePage = (url: string) => {
    if (deletingUrls[url]) {
      // Confirmed delete
      setIndexedPages(prev => prev.filter(p => p.url !== url));
      const newDels = {...deletingUrls};
      delete newDels[url];
      setDeletingUrls(newDels);
    } else {
      // Step 1: Confirm state
      setDeletingUrls(prev => ({ ...prev, [url]: true }));
      setTimeout(() => {
        setDeletingUrls(prev => {
          if (!prev[url]) return prev;
          const revert = {...prev};
          delete revert[url];
          return revert;
        });
      }, 3000); // 3-second timeout to cancel confirmation
    }
  };

  const canChat = modelStatus === 'ready';

  return (
    <div className="app-container">
      {/* Loading Overlay */}
      {modelStatus === 'loading' && (
        <div className="loading-overlay">
          <div className="loading-title">SiteAssist AI</div>
          <div className="progress-track">
            <div className="progress-fill" style={{ width: `${modelProgressPct}%` }} />
          </div>
          <div className="progress-text pulse">
            Lade Engine herunter... ({modelProgressPct}%)
          </div>
          <div className="text-[10px] text-text-muted mt-8 max-w-[200px]">
            {truncate(modelProgress, 100)}
          </div>
        </div>
      )}

      {/* Header */}
      <header className="header">
        <div className="logo-group">
          <div className="text-xl px-1 cursor-pointer" onClick={startNewChat} title="New Chat">✦</div>
          <h1 className="cursor-pointer" onClick={startNewChat} title="New Chat">SiteAssist</h1>
        </div>
        <div className="flex items-center gap-2">
          <button 
            className="btn-header" 
            onClick={startNewChat}
          >
            ＋ New Chat
          </button>
          <button 
            className="btn-header" 
            onClick={() => setShowHistoryModal(true)}
          >
            📋 History
          </button>
          <div className="w-[1px] h-4 bg-border mx-1" />
          <label className="toggle-group" title="Save Chat to local device storage">
            <span className="switch-label">Save</span>
            <div className="switch">
              <input 
                type="checkbox" 
                checked={saveLocally}
                onChange={(e) => handleToggleSave(e.target.checked)}
              />
              <span className="slider"></span>
            </div>
          </label>
        </div>
      </header>

      {/* Control Panel (Scan Actions) */}
      <div className="px-5 py-4 bg-bg-secondary/30 border-b border-border">
        <div className="btn-grid">
          <button
            className={`btn-secondary !py-2.5 ${scanStatus === 'scanning' ? 'opacity-50 cursor-not-allowed' : ''}`}
            onClick={() => sendToBackground({ type: 'SCAN_CURRENT_PAGE' })}
            disabled={scanStatus === 'scanning'}
            title="Scan only the current loaded page."
          >
             {scanStatus === 'scanning' ? 'Scanning...' : '+ Current Page'}
          </button>
          <button
            className={`btn-primary !py-2.5 ${scanStatus === 'scanning' ? 'opacity-50 cursor-not-allowed' : ''}`}
            onClick={() => sendToBackground({ type: 'SCAN_WHOLE_SITE' })}
            disabled={scanStatus === 'scanning'}
            title="Scan up to 20 linked pages from this site."
          >
             {scanStatus === 'scanning' ? 'Scanning...' : '＋ Full Site'}
          </button>
        </div>

        {/* Scan Progress Bar */}
        {scanStatus === 'scanning' && scanProgress && (
          <div className="w-full h-1 bg-bg-primary rounded-full overflow-hidden mt-3">
            <div className="h-full bg-accent transition-all duration-300" style={{ width: `${Math.round((scanProgress.done / Math.max(scanProgress.total, 1)) * 100)}%` }} />
          </div>
        )}
      </div>

      {/* Setup "Manage Context" Module */}
      <div className="px-5 py-2.5 border-b border-border bg-bg-primary flex justify-between items-center">
         <div className="text-[10px] text-text-muted font-bold uppercase tracking-wider">
            Context: <span className="text-accent underline font-bold">{indexedPages.length} Pages</span>
         </div>
         <button 
            className="btn-secondary !py-1.5 !px-3 !text-[10px]"
            onClick={() => setShowContextModal(true)}
         >
            Manage Context
         </button>
      </div>

      {/* Chat Area */}
      <main className="chat-area">
        {messages.length === 0 ? (
          <div className="flex-1 flex flex-col items-center justify-center text-center opacity-40 py-10">
            <div className="text-4xl mb-4">✦</div>
            <p className="text-sm max-w-[220px] leading-relaxed font-medium">
              I'm SiteAssist, your fully local AI.
              <br/><br/>
              Ask me general questions, or fetch website context to summarize sites!
            </p>
          </div>
        ) : (
          messages.map((msg) => (
            <div key={msg.id} className={`message-row ${msg.role}`}>
              <div className="message-label">{msg.role === 'assistant' ? 'SiteAssist' : 'You'}</div>
              <div className="message-bubble">
                {msg.streaming && !msg.content ? (
                  <div className="flex items-center gap-2 italic">
                    <div className="spinner !w-3 !h-3" />
                    Reasoning...
                  </div>
                ) : (
                  <div className="whitespace-pre-wrap">{msg.content}</div>
                )}
                
                {msg.sources && msg.sources.length > 0 && !msg.streaming && (
                  <div className="sources-container">
                    {msg.sources.map((src: Source, i: number) => (
                      <a
                        key={i}
                        className="source-tag"
                        href={src.url}
                        target="_blank"
                        rel="noreferrer"
                        title={src.snippet}
                      >
                        🔗 {truncate(src.title || src.url, 15)}
                      </a>
                    ))}
                  </div>
                )}
              </div>
            </div>
          ))
        )}
        <div ref={chatEndRef} className="h-4" />
      </main>

      {/* Input Area */}
      <footer className="input-container">
        <div className="input-wrapper focus-within:ring-1 ring-accent">
          <textarea
            ref={textareaRef}
            rows={1}
            placeholder={
              !canChat ? 'Loading Engine…' : 'Ask me anything...'
            }
            value={input}
            onChange={handleTextareaChange}
            onKeyDown={handleKeyDown}
            disabled={!canChat}
          />
          <button
            className="send-btn"
            onClick={handleSend}
            disabled={!canChat || isAnswering || !input.trim()}
          >
            {isAnswering ? <div className="spinner !w-4 !h-4 !border-white/30 !border-t-white" /> : '➤'}
          </button>
        </div>
      </footer>

      {/* Diagnostic Logs */}
      <div className="border-t border-border bg-bg-primary shrink-0 transform translate-y-0">
          <div className="overflow-y-auto px-3 py-1 font-mono" style={{ maxHeight: '20vh' }}>
            {systemLogs.length === 0 ? (
              <div className="text-[8px] text-text-muted italic opacity-30 mt-1">System logs standing by...</div>
            ) : (
              systemLogs.map((log, i) => (
                <div key={i} className="text-[8px] text-text-secondary/60 leading-tight py-0.5 border-b border-border/10 last:border-0 truncate">
                  {log}
                </div>
              ))
            )}
          </div>
      </div>

      {/* ── Context Manager Modal ── */}
      {showContextModal && (
        <div className="modal-overlay">
          <div className="modal-content">
            <div className="modal-header">
               <div className="modal-title">Manage Input Context</div>
               <button className="modal-close" onClick={() => setShowContextModal(false)}>✕</button>
            </div>
            
            <div className="px-5 py-3 border-b border-border bg-bg-secondary flex flex-col gap-2">
               <div className="flex justify-between items-center text-[10px] text-text-muted font-bold uppercase tracking-wider">
                 <span>Context Budget</span>
                 <span className={isBudgetExceeded ? 'text-error' : 'text-success'}>
                   {Math.round((currentContextCharLength / MAX_CHAR_BUDGET) * 100)}% Used
                 </span>
               </div>
               <div className="w-full h-1.5 bg-bg-primary rounded-full overflow-hidden">
                 <div 
                   className={`h-full transition-all ${isBudgetExceeded ? 'bg-error' : 'bg-success'}`}
                   style={{ width: `${Math.min((currentContextCharLength / MAX_CHAR_BUDGET) * 100, 100)}%` }} 
                 />
               </div>
               {isBudgetExceeded && (
                 <div className="text-[10px] text-error">
                   ⚠️ Input context size limit reached. Newly scraped pages will not be included to the context by default.
                 </div>
               )}
            </div>

            <div className="modal-body">
              {indexedPages.length === 0 ? (
                <div className="text-center text-text-muted opacity-50 text-sm py-10">No pages scraped yet.</div>
              ) : (
                indexedPages.map(page => (
                  <div key={page.url} className={`context-item ${!page.included ? 'excluded' : ''}`}>
                    <input 
                      type="checkbox" 
                      className="context-toggle" 
                      checked={page.included} 
                      onChange={() => togglePageIncluded(page.url)} 
                    />
                    <div className="context-info">
                      <div className="context-title" title={page.title}>{page.title || 'Untitled Page'}</div>
                      <div className="context-url" title={page.url}>{page.url}</div>
                    </div>
                    <button 
                      className={`context-delete ${deletingUrls[page.url] ? 'confirming' : ''}`}
                      onClick={() => deletePage(page.url)}
                      title={deletingUrls[page.url] ? 'Click again to confirm delete' : 'Delete page'}
                    >
                      🗑️
                    </button>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}

      {/* ── Chat Histories Modal ── */}
      {showHistoryModal && (
        <div className="modal-overlay">
          <div className="modal-content">
            <div className="modal-header">
               <div className="modal-title">Chat Histories</div>
               <button className="modal-close" onClick={() => setShowHistoryModal(false)}>✕</button>
            </div>
            <div className="modal-body">
              {savedSessions.length === 0 ? (
                <div className="text-center text-text-muted opacity-50 text-sm py-10">No saved chats found.</div>
              ) : (
                savedSessions.sort((a,b) => b.updatedAt - a.updatedAt).map(session => (
                  <div key={session.id} className="history-item" onClick={() => loadSession(session)}>
                    <div className="font-semibold text-sm text-text truncate">{session.title}</div>
                    <div className="history-meta">
                      <span>📅 {new Date(session.updatedAt).toLocaleDateString()} {new Date(session.updatedAt).toLocaleTimeString([], {hour: '2-digit', minute:'2-digit'})}</span>
                      {session.lastContextDomain && <span>· 🌐 {new URL(session.lastContextDomain).hostname.replace('www.','')}</span>}
                      <span>· 💬 {session.messages.length} msgs</span>
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}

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
