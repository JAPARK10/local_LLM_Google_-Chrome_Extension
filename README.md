# ✦ SiteAssist — Fully Local AI for Any Website

SiteAssist is an advanced browser extension that empowers you to interactively chat, analyze, and summarize **any** website content with a fully local, 100% private AI. 

By combining in-browser embedding pipelines and local LLM execution via WebGPU, all calculations happen strictly on your machine. **Zero text, credentials, or telemetry ever leave your browser.**

---

## ✨ Features

*   **🔒 100% Private & Cloudless:** No OpenAI/Anthropic keys, no remote servers, and no usage subscriptions.
*   **⚡ Hardware Accelerated:** Leverages **WebGPU** for blazing-fast LLM inferences and **WASM/CPU** multi-threading for local text embeddings.
*   **🕵️ Granular Web Crawling:**
    *   **+ Current Page:** Extracts clean, readable text from your active browser tab instantly.
    *   **+ Full Site:** Recursively scans, sanitizes, and indexes up to 20 linked pages from the site's origin domain.
*   **📦 Smart Context Manager:** Seamlessly view indexed pages, manually exclude noisy/irrelevant pages, and monitor your real-time Token Context Budget percentage.
*   **💾 Local Session Storage:** Opt-in to persist chat sessions and reasoning threads directly inside Chrome's local sandboxed storage.

---

## ⚙️ Project Tech Stack

*   **Frontend Core:** React 19 + TypeScript + Vite
*   **AI Model Pipeline:**
    *   **Large Language Model:** `@mlc-ai/web-llm` running **TinyLlama-1.1B-Chat-v1.0** (WebGPU).
    *   **Local Text Vectorizer:** `@xenova/transformers` running **all-MiniLM-L6-v2** (WASM).
*   **Build & Packaging:** `@crxjs/vite-plugin` for automated Hot-Reloading Extension bundle compilation.
*   **Styling:** TailwindCSS v4 + Curated CSS variable token dark themes.

---

## 🚀 Installation & Setup Guide

Follow these simple steps to build and run SiteAssist locally on your machine.

### 1. Prerequisites
*   A Chromium-based browser supporting **WebGPU** (Google Chrome v113+ is highly recommended).
*   **Node.js** v18 or newer installed.

### 2. Clone and Install Dependencies
Clone the repository to your local machine and install the package packages:
```bash
git clone https://github.com/JAPARK10/local_LLM_Google_-Chrome_Extension.git
cd local_LLM_Google_-Chrome_Extension
npm install
```

### 3. Build the Extension
To compile the codebase into an unpacked browser extension folder:

**For Development (Recommended with Hot Reloading):**
```bash
npm run dev
```
*This compiles the app in memory and creates a standard `dist` folder that listens to source changes in real-time.*

**For Production Bundle:**
```bash
npm run build
```

### 4. Load the Extension into your Browser
1. Open your browser and navigate to `chrome://extensions/` (or `edge://extensions/`).
2. Switch the **Developer mode** toggle to **ON** in the top-right corner.
3. Click the **"Load unpacked"** button in the top-left.
4. Select the compiled `dist` folder located in your project directory.

*SiteAssist is now installed! Look for the ✦ icon in your extension dashboard.*

---

## 🛠️ How to Use

1.  **Open the Side Panel:** Click on the SiteAssist extension icon in your toolbar to open the companion side panel.
2.  **Wait for Model Load:** On first startup, the AI Engine will automatically download and cache the **TinyLlama** weights. *Progress is shown in an initialization loading screen. Once cached, subsequent starts are near-instant.*
3.  **Gather Context:**
    *   Navigate to a website you want to investigate (e.g., an article, documentation page, or blog post).
    *   Click **`+ Current Page`** to index just that view, or click **`+ Full Site`** to automatically spider the local domain pathways.
4.  **Manage Context (Optional):**
    *   Click **Manage Context** to review all scraped pages.
    *   Toggle the checkboxes to exclude specific pages or purge them from memory using the 🗑️ icon.
5.  **Ask & Analyze:** Type questions inside the input box (e.g., *"Summarize this documentation"* or *"What is the pricing strategy mentioned here?"*). SiteAssist will execute high-accuracy vector searches locally, feed relevant text chunks to the LLM, and stream the reasoning response back to you along with source reference tags.

---

## 📁 Directory Architecture

```plaintext
├── .gitignore              # Standard Git exclusions, including .env & credentials
├── manifest.json           # Extension specifications, CSP configurations, & permissions
├── package.json            # Build automation & production AI dependencies
├── vite.config.ts          # Custom Vite setup + CRXJS extension hooks
├── src
│   ├── background          # Service Worker for multi-page crawl scraping pipelines
│   ├── workers
│   │   ├── embedding.worker.ts  # Handles local Transformers.js text chunking & Vector Store
│   │   └── llm.worker.ts        # Manages WebGPU instance for running the TinyLlama LLM
│   ├── sidepanel           # The Main User Interface & UI components 
│   ├── index.css           # CSS Variable Themes, Glassmorphism styles & Modal resets
│   └── types.ts            # Global typescript interfaces for Worker <-> Main thread exchanges
```

---

## 🛡️ Safety & Verification 

SiteAssist runs completely inside Chrome's sandbox.
*   **No telemetry tracking.**
*   **No user databases.**
*   **No outbound API calls.**
All models are downloaded via secure standard CDN endpoints only once and saved securely in standard HTTP client browser caches.
