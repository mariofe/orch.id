interface AgentRequest {
  prompt: string;
  cwd: string;
  mode: 'read-only' | 'write';
  sessionId?: string;
}

interface AgentResult {
  output: string;
  sessionId?: string;
  inputTokens?: number;
  outputTokens?: number;
}

interface Agent {
  name: string;
  run(request: AgentRequest): Promise<AgentResult>;
}
