import { app, BrowserWindow } from 'electron';
import path from 'path';
import fs from 'fs';
import http from 'http';
import { spawn, spawnSync } from 'child_process';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

let mainWindow;
let serverProcess;

function appRoot() {
  return app.isPackaged ? app.getAppPath() : path.join(__dirname, '..');
}

function ensureClient() {
  const indexFile = path.join(appRoot(), 'dist', 'index.html');
  if (fs.existsSync(indexFile) || app.isPackaged) return;
  spawnSync('npm', ['run', 'build'], {
    cwd: appRoot(),
    stdio: 'inherit',
    shell: true,
    env: { ...process.env, UNITY_SKIP_LAUNCH: '1' },
  });
}

function startServer() {
  const root = appRoot();
  const serverPath = path.join(root, 'server', 'index.js');
  serverProcess = spawn(process.execPath, [serverPath], {
    cwd: root,
    env: {
      ...process.env,
      PORT: '3001',
      ELECTRON_RUN_AS_NODE: '1',
      UNITY_SKIP_LAUNCH: '1',
    },
    stdio: 'inherit',
  });
}

function waitForServer() {
  return new Promise((resolve) => {
    const started = Date.now();
    const tick = () => {
      const req = http.get('http://127.0.0.1:3001/', (res) => {
        res.resume();
        resolve(true);
      });
      req.on('error', () => {
        if (Date.now() - started > 20000) resolve(false);
        else setTimeout(tick, 250);
      });
    };
    tick();
  });
}

async function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 800,
    minHeight: 600,
    webPreferences: { nodeIntegration: false, contextIsolation: true },
    title: 'Unity',
    icon: path.join(appRoot(), 'public', 'icon-512.png'),
    show: false,
  });
  mainWindow.once('ready-to-show', () => mainWindow.show());
  await mainWindow.loadURL('data:text/html,' + encodeURIComponent(
    '<!doctype html><title>Unity</title><body style="margin:0;height:100vh;display:grid;place-items:center;background:#0f172a;color:#f1f5f9;font-family:system-ui"><p>Opening Unity…</p></body>'
  ));

  const devUrl = process.env.ELECTRON_START_URL;
  if (!devUrl) {
    ensureClient();
    startServer();
    await waitForServer();
  }
  await mainWindow.loadURL(devUrl || 'http://127.0.0.1:3001');
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

app.whenReady().then(createWindow);
app.on('window-all-closed', () => {
  if (serverProcess) serverProcess.kill();
  if (process.platform !== 'darwin') app.quit();
});
app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});
