// ── Message types for worker ↔ background ↔ sidepanel communication ──

export type Role = 'user' | 'assistant';

export interface ChatMessage {
  id: string;
  role: Role;
  content: string;
  sources?: Source[];
  streaming?: boolean;
}

export interface Source {
  url: string;
  title: string;
  snippet: string;
}

export interface IndexedChunk {
  id: string;
  url: string;
  title: string;
  text: string;
  embedding?: number[];
}

// ── Messages from SidePanel → Background ──
export type PanelToBackground =
  | { type: 'SCAN_CURRENT_PAGE' }
  | { type: 'SCAN_WHOLE_SITE' }
  | { type: 'CLEAR_INDEX' };

export interface ChatSession {
  id: string;
  title: string;
  updatedAt: number;
  messages: ChatMessage[];
  lastContextDomain: string; // Optional context about what they were looking at
}

// ── Messages from Background → SidePanel ──
export type BackgroundToPanel =
  | { type: 'SCAN_STARTED'; domain: string }
  | { type: 'RAW_PAGE_DATA'; url: string; title: string; text: string; id: string; done: number; total: number }
  | { type: 'SCAN_DONE'; total: number }
  | { type: 'SCAN_ERROR'; error: string }
  | { type: 'SCAN_LOG'; message: string };

// ── Messages from SidePanel → Worker (Internal) ──
// These stay internal to SidePanel.tsx workers but defined here for consistency

export type BgToEmbedWorker =
  | { type: 'EMBED_CHUNKS'; chunks: IndexedChunk[] }
  | { type: 'SEARCH'; query: string; topK?: number }
  | { type: 'CLEAR' };

export type EmbedWorkerToBg =
  | { type: 'READY' }
  | { type: 'EMBEDDED'; count: number }
  | { type: 'SEARCH_RESULTS'; results: IndexedChunk[] }
  | { type: 'ERROR'; error: string };

export type BgToLLMWorker =
  | { type: 'LOAD_MODEL' }
  | { type: 'GENERATE'; messages: Array<{ role: 'system' | 'user' | 'assistant', content: string }> };

export type LLMWorkerToBg =
  | { type: 'MODEL_LOADING'; progress: string; progressPct: number }
  | { type: 'MODEL_READY' }
  | { type: 'CHUNK'; text: string }
  | { type: 'DONE' }
  | { type: 'ERROR'; error: string };
