import { readdir, readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';

import { z } from 'zod';

import { WORKFLOW_KINDS, WORKFLOW_ROLES, WorkflowSettingsSchema } from '../config/settings.js';
import { ReasoningEffortSchema } from '../core/agent/request.js';
import { HarnessError } from '../core/errors.js';
import { MemoryOperationSchema } from '../memory/updates.js';
import { DashboardError, type DashboardService } from './service.js';

const HOST = '127.0.0.1';
const MAX_BODY_BYTES = 192_000;
const ProjectName = z.string().trim().min(1).max(100);
const ProjectCreate = z.strictObject({
  root: z.string().trim().min(1).max(4096),
  name: ProjectName.optional(),
});
const DirectoryPath = z.string().trim().min(1).max(4096).optional();
const SearchQuery = z.string().trim().min(1).max(200);
const TaskCreate = z.strictObject({
  projectId: z.uuid(),
  title: z.string().trim().min(1).max(120).optional(),
  requirements: z.string().trim().min(1).max(24_000),
  workflow: z.enum(['auto', ...WORKFLOW_KINDS]),
  base: z.string().trim().min(1).max(240).optional(),
  projectCheckout: z.boolean().optional(),
  stayOnBranch: z.boolean().optional(),
  settings: WorkflowSettingsSchema.pick({ agents: true, models: true, efforts: true }).default({}),
});
const MemoryEdit = z.strictObject({
  summary: z.string().trim().min(1).max(500),
  operations: z
    .array(MemoryOperationSchema)
    .min(1)
    .max(30)
    .refine(
      (operations) => operations.every(({ op }) => op !== 'create-config' && op !== 'record-task'),
      'Use the dedicated project configuration action',
    ),
});
const QuickEditCreate = z.strictObject({
  projectId: z.string().max(100),
  providerId: z.string().max(100),
  model: z.string().max(200).nullable().optional(),
  effort: ReasoningEffortSchema.nullable().optional(),
  prompt: z.string().trim().min(1).max(60_000),
  conversationId: z.uuid().optional(),
});
const Approval = z.strictObject({
  requestId: z.uuid(),
  decision: z.enum(['approve', 'reject', 'defer']),
});

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy':
    "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; object-src 'none'",
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Cache-Control': 'no-store',
};
const CONTENT_TYPES: Record<string, string> = {
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.svg': 'image/svg+xml',
};

/** Keep the served client paired with this server even when Vite rebuilds the bundle. */
export async function loadDashboardAssets(frontend: string): Promise<ReadonlyMap<string, Buffer>> {
  const entries = await readdir(frontend, { withFileTypes: true }).catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return [];
    throw error;
  });
  const publicFiles = entries.filter((entry) => entry.isFile()).map(({ name }) => name);
  if (!publicFiles.includes('index.html')) throw new Error('Run npm run dashboard:build first');
  const files = ['index.html'];
  if (publicFiles.includes('favicon.svg')) files.push('favicon.svg');
  if (entries.some((entry) => entry.isDirectory() && entry.name === 'assets')) {
    const assets = await readdir(path.join(frontend, 'assets'), { withFileTypes: true });
    for (const asset of assets) {
      if (asset.isFile() && /^[\w.-]+$/.test(asset.name)) files.push(`assets/${asset.name}`);
    }
  }
  return new Map(
    await Promise.all(
      files.map(
        async (file) =>
          [
            file === 'index.html' ? '/' : `/${file}`,
            await readFile(path.join(frontend, file)),
          ] as const,
      ),
    ),
  );
}

export function acceptDashboardRequest(
  request: Pick<IncomingMessage, 'headers' | 'method'>,
  port: number,
): boolean {
  const host = `${HOST}:${port}`;
  if (request.headers.host !== host) return false;
  const origin = request.headers.origin;
  if (origin !== undefined && origin !== `http://${host}`) return false;
  const site = request.headers['sec-fetch-site'];
  if (site !== undefined && site !== 'same-origin' && site !== 'none') return false;
  if (request.method === 'GET' || request.method === 'HEAD') return true;
  return origin === `http://${host}` && request.headers['x-harness-dashboard'] === '1';
}

export function createDashboardServer(
  service: DashboardService,
  assets: ReadonlyMap<string, Buffer>,
  options: { originPort?: number } = {},
) {
  let activeRequests = 0;
  const clients = new Set<ServerResponse>();
  const server = createServer((request, response) => {
    void handle(request, response).catch((error: unknown) => {
      if (response.headersSent) {
        response.destroy();
        return;
      }
      const status =
        error instanceof DashboardError
          ? error.status
          : error instanceof z.ZodError
            ? 400
            : error instanceof HarnessError
              ? 409
              : 500;
      const message =
        error instanceof z.ZodError
          ? error.issues
              .map((issue) => [issue.path.join('.'), issue.message].filter(Boolean).join(' · '))
              .join('\n')
          : error instanceof Error
            ? error.message
            : String(error);
      json(response, status, { error: service.safeText(message) });
    });
  });
  const unsubscribe = service.subscribe((taskId) => {
    for (const client of clients)
      if (!client.write(`data: ${JSON.stringify({ taskId })}\n\n`)) client.destroy();
  });
  const heartbeat = setInterval(() => {
    for (const client of clients) if (!client.write(': keep-alive\n\n')) client.destroy();
  }, 15_000);
  heartbeat.unref();
  server.once('close', () => {
    unsubscribe();
    clearInterval(heartbeat);
  });

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const address = server.address();
    if (
      !address ||
      typeof address === 'string' ||
      address.address !== HOST ||
      !acceptDashboardRequest(request, options.originPort ?? address.port)
    ) {
      throw new DashboardError(403, 'Only the local dashboard origin is allowed');
    }
    const url = new URL(request.url ?? '/', `http://${HOST}:${address.port}`);
    if (url.origin !== `http://${HOST}:${address.port}`)
      throw new DashboardError(403, 'Invalid request origin');
    const method = request.method;
    const pathname = url.pathname;
    if (method === 'GET' && pathname === '/api/events') {
      if (clients.size >= 24) throw new DashboardError(429, 'Too many open dashboard tabs');
      response.writeHead(200, {
        ...SECURITY_HEADERS,
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store, no-transform',
        'X-Accel-Buffering': 'no',
      });
      clients.add(response);
      response.once('close', () => {
        clients.delete(response);
      });
      response.write('retry: 1500\n\ndata: {"taskId":null}\n\n');
      return;
    }
    if (pathname.startsWith('/api/')) {
      // Lets a long directory search stop when the browser gives up on it.
      const closed = new AbortController();
      response.once('close', () => {
        closed.abort();
      });
      activeRequests++;
      try {
        const result = await api(service, request, url, closed.signal);
        json(response, result.status, result.data);
      } finally {
        activeRequests--;
      }
      return;
    }
    if (method !== 'GET' && method !== 'HEAD') throw new DashboardError(405, 'Method not allowed');
    const content = assets.get(pathname);
    if (!content) throw new DashboardError(404, 'Not found');
    const extension = pathname === '/' ? '.html' : path.extname(pathname);
    response.writeHead(200, {
      ...SECURITY_HEADERS,
      'Content-Type': CONTENT_TYPES[extension] ?? 'application/octet-stream',
    });
    response.end(method === 'HEAD' ? undefined : content);
  }

  return {
    server,
    isIdle: () => activeRequests === 0 && !service.hasActiveJobs(),
    async stop() {
      const closed = new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
        server.closeAllConnections();
      });
      await Promise.all([closed, service.stop()]);
    },
  };
}

async function api(
  service: DashboardService,
  request: IncomingMessage,
  url: URL,
  signal: AbortSignal,
): Promise<{ status: number; data: unknown }> {
  const parts = url.pathname
    .split('/')
    .slice(2)
    .map((part) => decodeURIComponent(part));
  const [resource, id, action, extra] = parts;
  if (extra !== undefined) throw new DashboardError(404, 'Endpoint not found');
  const ok = (data: unknown, status = 200) => ({ status, data });
  const method = request.method;
  if (resource === 'overview' && id === undefined && method === 'GET')
    return ok(await service.overview(url.searchParams.get('project') ?? undefined));
  if (resource === 'models' && id === 'reveal' && action === undefined && method === 'POST') {
    await service.revealConfig();
    return ok({ revealed: true });
  }
  if (resource === 'models' && id === 'phases' && action === 'agents' && method === 'PUT') {
    const { agent } = z.strictObject({ agent: z.string().max(100) }).parse(await body(request));
    return ok(await service.setAllPhaseAgents(agent));
  }
  if (resource === 'models' && id === 'phases' && action === undefined && method === 'PUT') {
    const input = z
      .strictObject({
        scope: z.enum(['defaults', ...WORKFLOW_KINDS]),
        role: z.enum(WORKFLOW_ROLES),
        agent: z.string().max(100).nullable(),
        model: z.string().max(200).nullable(),
        effort: z.string().max(20).nullable().default(null),
      })
      .parse(await body(request));
    return ok(
      await service.setPhaseDefault(
        input.scope,
        input.role,
        input.agent,
        input.model,
        input.effort,
      ),
    );
  }
  if (resource === 'models' && id === 'commands' && action === undefined && method === 'PUT')
    return ok(
      await service.setAllowedCommands(
        z.strictObject({ rules: z.array(z.string().max(220)).max(40) }).parse(await body(request))
          .rules,
      ),
    );
  if (resource === 'models' && id && action === 'effort' && method === 'PUT')
    return ok(
      await service.setProviderEffort(
        id,
        z.strictObject({ effort: z.string().max(20).nullable() }).parse(await body(request)).effort,
      ),
    );
  if (resource === 'models' && id && action === undefined && method === 'PUT')
    return ok(
      await service.setProviderModel(
        id,
        z.strictObject({ model: z.string().max(200).nullable() }).parse(await body(request)).model,
      ),
    );
  if (resource === 'models' && id === undefined && method === 'GET')
    return ok(await service.modelSettings());
  if (resource === 'providers') {
    if (id === undefined && method === 'GET') return ok(await service.providerHealth());
    if (id && action === 'status' && method === 'GET') return ok(await service.providerStatus(id));
    if (id && action === 'usage' && method === 'POST') return ok(await service.providerUsage(id));
  }
  if (resource === 'directories' && action === undefined && method === 'GET') {
    if (id === undefined)
      return ok(
        await service.browseDirectories(
          DirectoryPath.parse(url.searchParams.get('path') ?? undefined),
        ),
      );
    if (id === 'search')
      return ok(
        await service.findRepositories(SearchQuery.parse(url.searchParams.get('q') ?? ''), signal),
      );
  }
  if (resource === 'projects') {
    if (id === undefined && method === 'POST') {
      const input = ProjectCreate.parse(await body(request));
      return ok(await service.addProject(input.root, input.name), 201);
    }
    if (id && action === undefined && method === 'PATCH') {
      const { name } = z.strictObject({ name: ProjectName }).parse(await body(request));
      return ok(await service.renameProject(id, name));
    }
    if (id && action === undefined && method === 'DELETE') {
      await service.removeProject(id);
      return ok({ removed: true });
    }
    if (id && action === 'inspect' && method === 'GET') return ok(await service.inspectProject(id));
    if (id && action === 'skills' && method === 'GET') return ok(await service.skills(id));
    if (id && action === 'memory' && method === 'GET') return ok(await service.memory(id));
    if (id && action === 'memory-preview' && method === 'POST') {
      return ok(await service.proposeMemory(id, MemoryEdit.parse(await body(request))));
    }
    if (id && action === 'checkout' && method === 'GET') return ok(await service.checkout(id));
    if (id && action === 'checkout' && method === 'POST') {
      const { branch } = z
        .strictObject({ branch: z.string().min(1).max(250) })
        .parse(await body(request));
      return ok(await service.switchBranch(id, branch));
    }
    if (id && action === 'branches' && method === 'GET') return ok(await service.branches(id));
    if (id && action === 'config-preview' && method === 'POST')
      return ok(await service.proposeProjectConfig(id));
    if (id && action === 'memory-apply' && method === 'POST') {
      const { proposalId } = z.strictObject({ proposalId: z.uuid() }).parse(await body(request));
      return ok(await service.applyMemory(id, proposalId));
    }
  }
  if (resource === 'tasks') {
    if (id === undefined && method === 'POST')
      return ok(await service.start(TaskCreate.parse(await body(request))), 202);
    if (id && action === undefined && method === 'GET') return ok(await service.detail(id));
    if (id && action === 'archives' && method === 'GET') return ok(await service.archives(id));
    if (id && action === 'diff' && method === 'GET') return ok(await service.diff(id));
    if (id && action === 'handoff' && method === 'GET') return ok(await service.handoff(id));
    if (id && action === 'resume' && method === 'POST') return ok(await service.resume(id), 202);
    if (id && action === 'retry' && method === 'POST') return ok(await service.retry(id), 202);
    if (id && action === 'cancel' && method === 'POST') {
      await service.cancel(id);
      return ok({ requested: true }, 202);
    }
    if (id && action === 'approval' && method === 'POST') {
      const input = Approval.parse(await body(request));
      service.decide(id, input.requestId, input.decision);
      return ok({ recorded: true });
    }
  }
  if (resource === 'edits') {
    if (id === undefined && method === 'POST')
      return ok(await service.startQuickEdit(QuickEditCreate.parse(await body(request))), 202);
    if (id && action === undefined && method === 'GET') return ok(service.quickEdit(id));
    if (id && action === 'cancel' && method === 'POST') {
      service.cancelQuickEdit(id);
      return ok({ requested: true }, 202);
    }
  }
  if (resource === 'benchmarks' && action === undefined && method === 'GET') {
    return ok(
      id
        ? await service.benchmark(id, url.searchParams.get('baseline') ?? undefined)
        : await service.benchmarks(),
    );
  }
  throw new DashboardError(404, 'Endpoint not found');
}

async function body(request: IncomingMessage): Promise<unknown> {
  if (request.headers['content-type']?.split(';')[0] !== 'application/json') {
    throw new DashboardError(415, 'Expected application/json');
  }
  if (Number(request.headers['content-length'] ?? 0) > MAX_BODY_BYTES)
    throw new DashboardError(413, 'Request is too large');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new DashboardError(413, 'Request is too large');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  } catch {
    throw new DashboardError(400, 'Invalid JSON body');
  }
}

function json(response: ServerResponse, status: number, data: unknown): void {
  response.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
  });
  response.end(JSON.stringify(data));
}
