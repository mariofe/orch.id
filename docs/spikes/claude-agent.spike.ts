import { execa } from 'execa';

export class ClaudeAgent implements Agent {
  name = 'claude';

  async run(request: AgentRequest): Promise<AgentResult> {
    const args = ['-p', request.prompt, '--output-format', 'json'];

    if (request.mode === 'read-only') {
      args.push('--tools', 'Read,Grep,Glob', '--allowedTools', 'Read,Grep,Glob');
    }

    const { stdout } = await execa('claude', args, {
      cwd: request.cwd,
      timeout: 600_000,
    });

    const result = JSON.parse(stdout);

    if (result.is_error) {
      throw new Error(result.result);
    }

    return {
      output: result.result,
      sessionId: result.session_id,
    };
  }
}
