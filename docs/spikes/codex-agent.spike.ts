import { execa } from 'execa';

export class CodexAgent implements Agent {
  name = 'codex';

  async run(request: AgentRequest): Promise<AgentResult> {
    const sandbox = request.mode === 'write' ? 'workspace-write' : 'read-only';

    const { stdout } = await execa('codex', ['exec', '--sandbox', sandbox, request.prompt], {
      cwd: request.cwd,
      timeout: 600_000,
    });

    return { output: stdout };
  }
}
