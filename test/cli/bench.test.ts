import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { useGitSandbox } from '../workspace/git-repo.js';
import { benchmarkAgents, CALC, makeBenchmark } from '../evaluation/fixtures.js';
import { cli, useHarnessHomes } from './harness.js';

const { createRepo } = useGitSandbox();
const harnessHome = useHarnessHomes();

describe('harness bench', () => {
  it('lists strategies with the configured providers', async () => {
    const bench = await makeBenchmark(createRepo, {
      suite: {
        strategies: [
          { id: 'validated-claude', extends: 'single-agent-validated', provider: 'claude-code' },
        ],
      },
    });
    const { run } = cli(harnessHome(), bench.repo.root, benchmarkAgents().providers);
    const { code, out } = await run(['bench', 'strategies', '--suite', bench.suiteFile]);
    expect(code).toBe(0);
    expect(out).toMatch(
      /codex-only {2}\(default\)\n.*\n {2}stages: implement only · implementer codex/,
    );
    expect(out).toMatch(
      /full-workflow.*\n.*\n {2}stages: plan, review, validation, approval · planner claude-code, implementer codex, reviewer claude-code, corrector codex/,
    );
    expect(out).toMatch(
      /validated-claude\n.*\n {2}stages: validation · implementer claude-code, corrector claude-code/,
    );
    expect(out).toMatch(/Context strategies: standard/);
  });

  it('checks a suite and shows every command it would run, before anything is trusted', async () => {
    const bench = await makeBenchmark(createRepo);
    const { run } = cli(harnessHome(), bench.repo.root, benchmarkAgents().providers);
    const first = await run(['bench', 'check', bench.suiteFile]);
    expect(first.code).toBe(0);
    expect(first.out).toMatch(/validation +visible: .*test\/visible\.mjs/);
    expect(first.out).toMatch(/hidden acceptance +hidden-sub: /);
    expect(first.out).toMatch(/hidden regression +hidden-add: /);
    expect(first.out).toMatch(/NOT TRUSTED/);
    const trusted = await run(['bench', 'check', bench.suiteFile, '--trust']);
    expect(trusted.out).toMatch(/\n {2}trusted\n/);
    expect((await run(['bench', 'check', bench.suiteFile])).out).not.toMatch(/NOT TRUSTED/);
  });

  it('reports hidden files that agents could read in the starting commit', async () => {
    const bench = await makeBenchmark(createRepo);
    const leaked = await readFile(
      path.join(bench.suiteDir, 'hidden', 'calc', 'test', 'hidden-sub.mjs'),
      'utf8',
    );
    await bench.repo.write('test/hidden-sub.mjs', leaked);
    const commit = (await bench.repo.commitAll('leak')).trim();
    const suite = JSON.parse(await readFile(bench.suiteFile, 'utf8')) as {
      tasks: { commit: string }[];
    };
    const task = suite.tasks[0];
    if (task) task.commit = commit;
    await writeFile(bench.suiteFile, JSON.stringify(suite));
    const { run } = cli(harnessHome(), bench.repo.root, benchmarkAgents().providers);
    const { code, out } = await run(['bench', 'check', bench.suiteFile]);
    expect(code).toBe(1);
    expect(out).toMatch(/PROBLEM: hidden file test\/hidden-sub\.mjs is in the starting commit/);
  });

  it('runs nothing without trust when nobody can be asked', async () => {
    const bench = await makeBenchmark(createRepo);
    const agents = benchmarkAgents();
    const { run } = cli(harnessHome(), bench.repo.root, agents.providers);
    const { code, err } = await run([
      'bench',
      'run',
      bench.suiteFile,
      '-s',
      'codex-only',
      '-n',
      '1',
    ]);
    expect(code).toBe(1);
    expect(err).toMatch(/not trusted\. Review them with: harness bench check/);
    expect(agents.calls).toHaveLength(0);
  });

  it(
    'runs strategies, writes JSON and Markdown reports, and rebuilds them',
    { timeout: 60_000 },
    async () => {
      const bench = await makeBenchmark(createRepo);
      const agents = benchmarkAgents({
        implement: { codex: CALC.partial, 'claude-code': CALC.good },
      });
      const { run } = cli(harnessHome(), bench.repo.root, agents.providers, {
        interactive: true,
        answers: [true],
      });
      const out = path.join(bench.repo.dir, 'results');
      const {
        code,
        out: stdout,
        err,
      } = await run([
        'bench',
        'run',
        bench.suiteFile,
        '-s',
        'codex-only,claude-only',
        '-n',
        '2',
        '-o',
        out,
      ]);
      expect(code).toBe(0);
      expect(err).toMatch(/Trust and run these commands\?/);
      expect(err).toMatch(/baseline fix-sub: validation fails, 1 regression check\(s\) usable/);
      expect(err).toMatch(/\[4\/4\] fix-sub\//);
      expect(stdout).toMatch(/codex-only +completion +0% \(0\/2\)/);
      expect(stdout).toMatch(/claude-only +completion 100% \(2\/2\)/);
      expect(stdout).toMatch(/claude-only: insufficient data/);
      expect(existsSync(path.join(out, 'results.json'))).toBe(true);
      const markdown = await readFile(path.join(out, 'report.md'), 'utf8');
      expect(markdown).toMatch(/^# Benchmark: calc-suite/);
      expect(markdown).toMatch(/\| \*\*codex-only\*\* \| 2 \| 0% \(0%–66%\)/);
      expect(markdown).toMatch(/\| fix-sub _\(bug\)_ \| 0\/2 \| \*\*2\/2\*\* \| claude-only \|/);
      expect(markdown).toMatch(
        /## Expectations[\s\S]*fix-sub \| codex-only \| minCompletionRate \| 0\.5 \| 0/,
      );
      const report = JSON.parse(await readFile(path.join(out, 'report.json'), 'utf8')) as {
        strategies: { strategyId: string; falseSuccess: { count: number } }[];
      };
      expect(report.strategies.find((s) => s.strategyId === 'codex-only')?.falseSuccess.count).toBe(
        2,
      );

      const rebuilt = await run([
        'bench',
        'report',
        out,
        '--format',
        'json',
        '--baseline',
        'claude-only',
      ]);
      expect(JSON.parse(rebuilt.out)).toMatchObject({
        settings: { baseline: 'claude-only' },
      });
      const again = await run([
        'bench',
        'run',
        bench.suiteFile,
        '-s',
        'codex-only',
        '-n',
        '1',
        '-o',
        out,
      ]);
      expect(again.code).toBe(1);
      expect(again.err).toMatch(/RESULTS_MISMATCH/);
    },
  );

  it('rejects unknown strategies and providers before running', async () => {
    const bench = await makeBenchmark(createRepo, {
      suite: { strategies: [{ id: 'gemini-only', extends: 'codex-only', provider: 'gemini' }] },
    });
    const { run } = cli(harnessHome(), bench.repo.root, benchmarkAgents().providers);
    const unknown = await run(['bench', 'run', bench.suiteFile, '-s', 'magic']);
    expect(unknown.err).toMatch(/Unknown strategy "magic"/);
    const missing = await run(['bench', 'run', bench.suiteFile, '-s', 'gemini-only']);
    expect(missing.err).toMatch(/no provider "gemini" for implementer/);
  });
});
