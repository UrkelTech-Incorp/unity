import { spawn } from 'child_process';

const child = spawn('electron', ['.'], {
  stdio: 'inherit',
  shell: true,
  env: { ...process.env, ELECTRON_START_URL: 'http://127.0.0.1:5173' },
});

child.on('exit', (code) => process.exit(code ?? 0));
