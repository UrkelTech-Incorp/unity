import { spawn, spawnSync } from 'child_process';

const skipLaunch = Boolean(process.env.CI || process.env.GITHUB_ACTIONS || process.env.UNITY_SKIP_LAUNCH);

const built = spawnSync('npm', ['run', 'build'], {
  stdio: 'inherit',
  shell: true,
});

if (built.status !== 0) {
  process.exit(built.status ?? 1);
}

if (skipLaunch) {
  process.exit(0);
}

const app = spawn('npx', ['electron', '.'], {
  detached: true,
  stdio: 'ignore',
  shell: true,
  env: process.env,
});
app.unref();
