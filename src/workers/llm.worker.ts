/**
 * LLM Worker – runs @mlc-ai/web-llm (WebGPU) in a dedicated worker.
 * Handles model loading, streaming generation, and graceful error reporting.
 */
import * as webllm from '@mlc-ai/web-llm';
import type { BgToLLMWorker, LLMWorkerToBg } from '../types';

// TinyLlama-1.1B – Faster version for better browser performance
const MODEL_ID = 'TinyLlama-1.1B-Chat-v1.0-q4f16_1-MLC';

let engine: webllm.MLCEngine | null = null;
let modelReady = false;

function send(msg: LLMWorkerToBg) {
  self.postMessage(msg);
}

async function loadModel() {
  try {
    engine = new webllm.MLCEngine();

    engine.setInitProgressCallback((report) => {
      send({ 
        type: 'MODEL_LOADING', 
        progress: report.text,
        progressPct: Math.round(report.progress * 100)
      });
    });

    await engine.reload(MODEL_ID, {
      context_window_size: 4096,
    });

    modelReady = true;
    send({ type: 'MODEL_READY' });
  } catch (e: unknown) {
    send({ type: 'ERROR', error: `Failed to load model: ${String(e)}` });
  }
}

async function generate(messages: Array<{ role: 'system' | 'user' | 'assistant', content: string }>) {
  if (!engine || !modelReady) {
    send({ type: 'ERROR', error: 'Model not loaded yet. Please wait.' });
    return;
  }

  try {
    const stream = await engine.chat.completions.create({
      messages,
      stream: true,
      temperature: 0.3,
      max_tokens: 1024,
    });

    for await (const chunk of stream) {
      const delta = chunk.choices[0]?.delta?.content;
      if (delta) {
        send({ type: 'CHUNK', text: delta });
      }
    }

    send({ type: 'DONE' });
  } catch (e: unknown) {
    const errStr = String(e);
    if (errStr.includes('Instance reference no longer exists')) {
      send({ type: 'ERROR', error: 'GPU device lost. Re-initializing model...' });
      modelReady = false;
      loadModel(); // Attempt to recover
    } else {
      send({ type: 'ERROR', error: `Generation error: ${errStr}` });
    }
  }
}

self.addEventListener('message', (event: MessageEvent<BgToLLMWorker>) => {
  const msg = event.data;
  switch (msg.type) {
    case 'LOAD_MODEL':
      loadModel();
      break;
    case 'GENERATE':
      generate(msg.messages);
      break;
  }
});
