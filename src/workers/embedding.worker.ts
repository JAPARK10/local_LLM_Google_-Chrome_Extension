/**
 * Embedding Worker – runs Transformers.js on CPU/WASM in a dedicated worker.
 * Handles: chunking text, computing embeddings, in-memory vector store, cosine similarity search.
 */
import { pipeline, env } from '@xenova/transformers';
import type { BgToEmbedWorker, EmbedWorkerToBg, IndexedChunk } from '../types';

// Tell Transformers.js to use local cache and not to look for a Node.js backend
env.allowLocalModels = false;
env.useBrowserCache = true;

// CRITICAL: Disable proxy AND multi-threading to avoid importScripts errors in extension workers
env.backends.onnx.wasm.proxy = false;
env.backends.onnx.wasm.numThreads = 1;

const MODEL_NAME = 'Xenova/all-MiniLM-L6-v2';
const CHUNK_SIZE = 400; // tokens approx, measured by words
const CHUNK_OVERLAP = 60;

let embedder: Awaited<ReturnType<typeof pipeline>> | null = null;
const store: (IndexedChunk & { embedding: number[] })[] = [];

// ── Helpers ──────────────────────────────────────────────────────────────────

function send(msg: EmbedWorkerToBg) {
  self.postMessage(msg);
}

function cosineSim(a: number[], b: number[]): number {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return dot / (Math.sqrt(na) * Math.sqrt(nb) + 1e-8);
}

function chunkText(text: string): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  const chunks: string[] = [];
  for (let i = 0; i < words.length; i += CHUNK_SIZE - CHUNK_OVERLAP) {
    chunks.push(words.slice(i, i + CHUNK_SIZE).join(' '));
  }
  return chunks;
}

async function getEmbedder() {
  if (!embedder) {
    embedder = await pipeline('feature-extraction', MODEL_NAME, {
      quantized: true,
    });
  }
  return embedder;
}

async function embed(text: string): Promise<number[]> {
  const model = await getEmbedder();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const output = await (model as any)(text, { pooling: 'mean', normalize: true });
  // Transformers.js returns a Tensor with a .data Float32Array
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return Array.from((output as any).data as Float32Array);
}

// ── Message handler ───────────────────────────────────────────────────────────

self.addEventListener('message', async (event: MessageEvent<BgToEmbedWorker>) => {
  const msg = event.data;

  switch (msg.type) {
    case 'EMBED_CHUNKS': {
      try {
        for (const chunk of msg.chunks) {
          const textChunks = chunkText(chunk.text);
          for (let i = 0; i < textChunks.length; i++) {
            const t = textChunks[i];
            if (t.length < 40) continue; // skip trivially short chunks
            const embedding = await embed(t);
            store.push({
              id: `${chunk.id}-${i}`,
              url: chunk.url,
              title: chunk.title,
              text: t,
              embedding,
            });
          }
        }
        send({ type: 'EMBEDDED', count: store.length });
      } catch (e: unknown) {
        send({ type: 'ERROR', error: String(e) });
      }
      break;
    }

    case 'SEARCH': {
      try {
        const qEmbed = await embed(msg.query);
        const topK = msg.topK ?? 5;

        const scored = store.map((chunk) => ({
          chunk,
          score: cosineSim(qEmbed, chunk.embedding),
        }));

        scored.sort((a, b) => b.score - a.score);
        const results = scored.slice(0, topK).map((s) => s.chunk);
        send({ type: 'SEARCH_RESULTS', results });
      } catch (e: unknown) {
        send({ type: 'ERROR', error: String(e) });
      }
      break;
    }

    case 'CLEAR': {
      store.length = 0;
      break;
    }
  }
});

// Signal ready after import
send({ type: 'READY' });
