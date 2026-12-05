// Sentinal Copilot Console — Electron main.
// The daemon (src/server.ts on :8890) owns all truth: dispatch, tools,
// SQLite, audit. This shell only hosts the HUD — same engine/surface
// separation as sentinal-ops console.
const { app, BrowserWindow } = require('electron');
const { spawn } = require('child_process');
const http = require('http');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const PORT = 8890;
const URL = `http://localhost:${PORT}`;

let serverProc = null;

function ping() {
  return new Promise((resolve) => {
    const req = http.get(`${URL}/status`, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.setTimeout(1500, () => { req.destroy(); resolve(false); });
  });
}

async function waitForServer(tries = 60) {
  for (let i = 0; i < tries; i++) {
    if (await ping()) return true;
    await new Promise(r => setTimeout(r, 500));
  }
  return false;
}

function startServer() {
  // Node 24 runs the .ts sources directly (type stripping) — no build step.
  serverProc = spawn('node', ['src/server.ts'], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  serverProc.stdout.on('data', d => process.stdout.write(`[copilot] ${d}`));
  serverProc.stderr.on('data', d => process.stderr.write(`[copilot] ${d}`));
  serverProc.on('exit', (code) => { serverProc = null; if (code) console.error(`[copilot] exited ${code}`); });
}

app.whenReady().then(async () => {
  const alreadyUp = await ping();
  if (!alreadyUp) {
    startServer();
    const ok = await waitForServer();
    if (!ok) {
      console.error('[copilot] daemon did not come up on :8890');
    }
  }
  const win = new BrowserWindow({
    width: 1500, height: 950,
    backgroundColor: '#0a0d12',
    title: 'Sentinal Copilot',
    autoHideMenuBar: true,
    webPreferences: { contextIsolation: true },
  });
  win.loadURL(URL);
  win.removeMenu();
});

app.on('window-all-closed', () => {
  if (serverProc) { try { serverProc.kill(); } catch { /* noop */ } }
  app.quit();
});

app.on('before-quit', () => {
  if (serverProc) { try { serverProc.kill(); } catch { /* noop */ } }
});
