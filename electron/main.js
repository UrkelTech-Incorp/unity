import { app, BrowserWindow } from 'electron';
import path from 'path';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

let mainWindow;
let serverProcess;

function startServer() {
  return new Promise((resolve) => {
    const serverPath = path.join(__dirname, '..', 'server', 'index.js');
    serverProcess = spawn('node', [serverPath], {
      env: { ...process.env, PORT: '3001' },
      stdio: 'inherit'
    });
    setTimeout(resolve, 1500);
  });
}

async function createWindow() {
  await startServer();
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 800,
    minHeight: 600,
    webPreferences: { nodeIntegration: false, contextIsolation: true },
    title: 'Unity',
    icon: path.join(__dirname, '..', 'public', 'icon-256.png')
  });
  mainWindow.loadURL('http://localhost:3001');
  mainWindow.on('closed', () => { mainWindow = null; });
}

app.whenReady().then(createWindow);
app.on('window-all-closed', () => {
  if (serverProcess) serverProcess.kill();
  if (process.platform !== 'darwin') app.quit();
});
app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});
