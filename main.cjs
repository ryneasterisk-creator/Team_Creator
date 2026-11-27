const { app, BrowserWindow, ipcMain, shell, safeStorage, dialog } = require('electron');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

let chatgpt;
let mainWindow;
let session = { status: 'disconnected', sharing: false };
let profiles = [];
let models = [];
let selectedModel = '';
const activeRequests = new Map();

function credentialEncryption() {
  const linuxBackends = ['gnome_libsecret', 'kwallet', 'kwallet5', 'kwallet6'];
  const available = () => app.isReady() && safeStorage.isEncryptionAvailable() &&
    (process.platform !== 'linux' || linuxBackends.includes(safeStorage.getSelectedStorageBackend()));
  return {
    id: 'electron-safe-storage-v1',
    isAvailable: available,
    encrypt(plaintext) {
      if (!available()) throw new Error('OS-backed credential encryption is unavailable. Configure a system keyring and restart.');
      return safeStorage.encryptString(plaintext);
    },
    decrypt(ciphertext) {
      if (!available()) throw new Error('OS-backed credential encryption is unavailable.');
      return safeStorage.decryptString(Buffer.from(ciphertext));
    },
  };
}

function publicState() {
  return {
    session,
    profiles,
    models,
    selectedModel,
  };
}
function publish() {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('taskbrief:state', publicState());
}
async function refreshState() {
  session = await chatgpt.getSession();
  profiles = await chatgpt.listProfiles();
    if (session.status === 'connected' && session.sharing) {
    models = await chatgpt.listModels();
    if (!models.some((m) => m.slug === selectedModel)) selectedModel = models[0]?.slug || '';
  } else {
    models = []; selectedModel = '';
  }
  publish();
  return publicState();
}
function validateSender(event) {
  if (!mainWindow || event.sender !== mainWindow.webContents || event.senderFrame !== mainWindow.webContents.mainFrame) {
    throw new Error('This action is only available inside Task Brief Analyzer.');
  }
}
function handle(channel, fn) {
  ipcMain.handle(`taskbrief:${channel}`, (event, ...args) => {
    validateSender(event);
    return fn(...args);
  });
}

app.whenReady().then(async () => {
  const { createChatGPT, CHATGPT_USAGE_URL } = await import('@siwc/local');
  chatgpt = createChatGPT({
    appName: 'Task Brief Analyzer',
    appId: 'task-brief-analyzer',
    redirectPort: 8787,
    storageDir: path.join(app.getPath('userData'), 'chatgpt'),
    credentialEncryption: credentialEncryption(),
    sendHostId: true,
    openBrowser: async (url) => {
      const target = new URL(url);
      if (target.origin !== 'https://auth.openai.com') throw new Error('Blocked unexpected sign-in destination.');
      await shell.openExternal(target.href);
    },
  });

  handle('get-state', async () => refreshState());
  handle('sign-in', async (options = {}) => {
    await chatgpt.signIn(options && options.reconsent ? { reconsent: true } : {});
    return refreshState();
  });
  handle('disconnect', async () => {
    await chatgpt.disconnect();
    return refreshState();
  });
  handle('set-model', async (slug) => {
    if (typeof slug !== 'string' || !models.some((m) => m.slug === slug)) throw new Error('Choose a model available to the connected ChatGPT account.');
    selectedModel = slug;
    publish();
    return selectedModel;
  });
  handle('cancel', async (requestId) => {
    if (typeof requestId === 'string') activeRequests.get(requestId)?.abort();
    return true;
  });
  handle('generate', async ({ requestId, prompt, model, purpose }) => {
    if (session.status !== 'connected' || !session.sharing) throw Object.assign(new Error('Sign in and enable ChatGPT plan usage first.'), { code: 'sharing_not_enabled' });
    if (typeof requestId !== 'string' || requestId.length > 120) throw new Error('Invalid request identifier.');
    if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 120000) throw new Error('The prompt is empty or too large.');
    const chosen = models.find((m) => m.slug === model) || models.find((m) => m.slug === selectedModel);
    if (!chosen) throw new Error('No model is available. Reconnect ChatGPT and refresh the model list.');
    if (activeRequests.has(requestId)) throw new Error('This request is already running.');
    const controller = new AbortController();
    activeRequests.set(requestId, controller);
    let timer;
    try {
      const instructions = purpose === 'analysis'
        ? 'You are an expert assignment brief analyst. Follow the supplied instructions exactly. Return one valid JSON object only. Do not wrap it in Markdown fences or add commentary.'
        : 'Follow the requested JSON format and language. Use the supplied brief, distinguish evidence from assumptions, and respect academic integrity restrictions.';
      const operation = chatgpt.streamResponse({
        model: chosen.slug,
        input: prompt,
        instructions,
        signal: controller.signal,
        onDelta: (delta) => { if (!controller.signal.aborted && mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('taskbrief:progress', { requestId, count: typeof delta === "string" ? delta.length : 0 }); },
      });
      const result = await Promise.race([operation, new Promise((_, reject) => {
        timer = setTimeout(() => { reject(Object.assign(new Error("ChatGPT request timed out."), { code: "timeout" })); controller.abort(); }, purpose === "draft" ? 180000 : purpose === "analysis" ? 120000 : 90000);
        controller.signal.addEventListener("abort", () => reject(Object.assign(new Error("Request stopped."), {code:"cancelled"})), {once:true});
      })]);
      if (typeof result?.text !== "string" || !result.text.trim()) throw new Error("ChatGPT returned no response text.");
      return result.text;
    } catch (error) {
      if (error?.code === 'timeout') throw error;
      if (controller.signal.aborted || error?.name === 'AbortError') throw Object.assign(new Error('Request cancelled.'), { code: 'cancelled' });
      throw Object.assign(new Error(error?.message || 'ChatGPT request failed.'), { code: error?.code || 'upstream_error' });
    } finally {
      clearTimeout(timer);
      activeRequests.delete(requestId);
    }
  });
  handle('save-draft-pdf', async (sections) => {
    if (!Array.isArray(sections) || !sections.length || sections.length > 2 || sections.some(s => !s || !['English','नेपाली'].includes(s.language) || typeof s.text !== 'string' || s.text.length > 150000)) throw new Error('Invalid draft content.');
    const selected = await dialog.showSaveDialog(mainWindow, {defaultPath:'Task-draft.pdf', filters:[{name:'PDF',extensions:['pdf']}]});
    if (selected.canceled || !selected.filePath) return {saved:false};
    const format = require('./draft-format.js');
    if (sections.length !== 1 || sections[0].language !== 'English' || /[\u0900-\u097f]/.test(sections[0].text)) throw new Error('English-only draft required.');
    const html = '<!doctype html><html lang="en"><meta charset="utf-8"><style>@page{size:A4;margin:25.4mm}body{margin:0}'+format.css+'</style><body class="academic-paper">'+format.render(sections[0].text)+'</body></html>';
    const win = new BrowserWindow({show:false,webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false,javascript:false}});
    try { await win.loadURL('data:text/html;charset=utf-8,'+encodeURIComponent(html)); const pdf=await win.webContents.printToPDF({pageSize:'A4',printBackground:true,preferCSSPageSize:true}); await require('node:fs/promises').writeFile(selected.filePath,pdf); return {saved:true}; } finally {if(!win.isDestroyed())win.destroy();}
  });
  handle('open-usage', async () => shell.openExternal(CHATGPT_USAGE_URL));

  chatgpt.subscribe((next) => {
    session = next;
    if (session.status !== 'connected' || !session.sharing) { models = []; selectedModel = ''; }
    publish();
  });

  mainWindow = new BrowserWindow({
    width: 1180,
    height: 860,
    minWidth: 850,
    minHeight: 650,
    title: 'Task Brief Analyzer',
    backgroundColor: '#f4f7f8',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://')) shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event, url) => {
    const own = pathToFileURL(path.join(__dirname, 'index.html')).href;
    if (url !== own) event.preventDefault();
  });
  await mainWindow.loadFile(path.join(__dirname, 'index.html'));
}).catch(error => { console.error('Startup failed:', error); require('electron').dialog.showErrorBox('Startup failed', String(error.message)); app.quit(); });

app.on('before-quit', () => {
  for (const controller of activeRequests.values()) controller.abort();
  chatgpt?.cancelSignIn();
});
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    // Restarting the app is the safest way to recreate its isolated runtime.
    app.quit();
  }
});
