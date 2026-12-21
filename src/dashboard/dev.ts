import { fork, type ChildProcess } from 'node:child_process';
import { watch } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

import react from '@vitejs/plugin-react';
import { createServer } from 'vite';

const HOST = '127.0.0.1';

function portNumber(value: string): number {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error('Ports must be integers from 1 to 65535');
  return port;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      port: { type: 'string', default: '5173' },
      'api-port': { type: 'string', default: '4174' },
      config: { type: 'string' },
      project: { type: 'string' },
    },
  });
  const port = portNumber(values.port);
  const apiPort = portNumber(values['api-port']);
  if (port === apiPort) throw new Error('The frontend and API need different ports');

  const root = path.resolve(import.meta.dirname, '../..');
  const frontend = path.join(root, 'dashboard');
  const vite = await createServer({
    configFile: false,
    root: frontend,
    plugins: [react()],
    server: {
      host: HOST,
      port,
      strictPort: true,
      cors: false,
      fs: { allow: [frontend, path.join(root, 'node_modules')] },
      // Preserve the browser's Host and Origin so the API can verify both.
      proxy: { '/api/': { target: `http://${HOST}:${apiPort}`, changeOrigin: false } },
    },
  });
  try {
    await vite.listen();
  } catch (error) {
    await vite.close();
    throw error;
  }

  const args = ['--port', String(apiPort), '--dev-origin-port', String(port)];
  if (values.config) args.push('--config', values.config);
  if (values.project) args.push('--project', values.project);
  let backend: ChildProcess | undefined;
  let ready = false;
  let pending = false;
  let requested = false;
  let waiting = false;
  let closing = false;

  function startBackend(): void {
    pending = false;
    ready = false;
    requested = false;
    waiting = false;
    const child = fork(path.join(import.meta.dirname, 'main.ts'), args, {
      execArgv: ['--import', 'tsx'],
    });
    backend = child;
    child.on('message', (message) => {
      if (message === 'ready') {
        ready = true;
        process.stdout.write('Dashboard API ready\n');
      } else if (message === 'busy') {
        requested = false;
        if (!waiting) {
          waiting = true;
          process.stdout.write('Backend changed. Reloading after active dashboard tasks finish.\n');
        }
      } else if (message === 'reloading') {
        ready = false;
        process.stdout.write('Reloading dashboard API\n');
      }
    });
    child.once('error', (error) => {
      process.stderr.write(`Dashboard API: ${error.message}\n`);
    });
    child.once('close', (code) => {
      backend = undefined;
      if (!closing && code !== 0) {
        process.stderr.write('Dashboard API stopped. Save a backend file to retry.\n');
      }
    });
  }

  const watcher = watch(path.join(root, 'src'), { recursive: true }, (_event, file) => {
    if (file === null || file.endsWith('.ts')) pending = true;
  });
  const tick = setInterval(() => {
    if (!pending) return;
    if (!backend) {
      startBackend();
    } else if (ready && !requested && backend.connected) {
      requested = true;
      backend.send('reload', (error) => {
        if (error) requested = false;
      });
    }
  }, 350);
  const stop = () => {
    if (closing) return;
    closing = true;
    clearInterval(tick);
    watcher.close();
    backend?.kill('SIGTERM');
    void vite.close();
  };
  watcher.on('error', (error) => {
    process.stderr.write(`Dashboard watcher: ${error.message}\n`);
    stop();
    process.exitCode = 1;
  });
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  startBackend();
  process.stdout.write(`orch.id development dashboard · http://${HOST}:${port}\n`);
}

void main().catch((error: unknown) => {
  process.stderr.write(`Dashboard: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
