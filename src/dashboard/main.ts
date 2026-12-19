import path from 'node:path';
import { parseArgs } from 'node:util';

import { loadConfig } from '../config/config.js';
import { createContainer } from '../container.js';
import { createDashboardServer, loadDashboardAssets } from './http.js';
import { DashboardService } from './service.js';

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      port: { type: 'string', default: '4173' },
      config: { type: 'string' },
      project: { type: 'string' },
    },
  });
  const port = Number(values.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error('Port must be an integer from 1 to 65535');
  const frontend = path.resolve(import.meta.dirname, '../../dashboard/dist');
  const assets = await loadDashboardAssets(frontend);
  const container = createContainer(
    await loadConfig(values.config ? { configPath: values.config } : {}),
  );
  const service = new DashboardService(container);
  if (values.project) await service.addProject(path.resolve(values.project));
  const dashboard = createDashboardServer(service, assets);
  dashboard.server.once('error', (error) => {
    process.stderr.write(`Dashboard: ${error.message}\n`);
    process.exitCode = 1;
  });
  dashboard.server.listen(port, '127.0.0.1', () =>
    process.stdout.write(`orch.ai dashboard · http://127.0.0.1:${port}\n`),
  );
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    void dashboard.stop();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

void main().catch((error: unknown) => {
  process.stderr.write(`Dashboard: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
