import { app, BrowserWindow } from 'electron';
import path from 'path';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

let mainWindow;
let serverProcess;

function appRoot() {
  return app.isPackaged ? app.getAppPath() : path.join(__dirname, '..');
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
    },
    stdio: 'inherit',
  });
  return new Promise((resolve) => setTimeout(resolve, 1200));
}

async function createWindow() {
  const devUrl = process.env.ELECTRON_START_URL;
  if (!devUrl) await startServer();
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 800,
    minHeight: 600,
    webPreferences: { nodeIntegration: false, contextIsolation: true },
    title: 'Unity',
    icon: path.join(appRoot(), 'public', 'icon-512.png'),
  });
  mainWindow.loadURL(devUrl || 'http://127.0.0.1:3001');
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
