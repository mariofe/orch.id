import { HarnessError } from '../../core/errors.js';

/**
 * Flags that disable approval or sandbox protections. Adapters must never
 * pass them; `assertNoBypassFlags` enforces this at runtime as a backstop.
 */
export const FORBIDDEN_FLAGS: readonly string[] = [
  '--dangerously-skip-permissions',
  '--allow-dangerously-skip-permissions',
  '--dangerously-bypass-approvals-and-sandbox',
  '--dangerously-bypass-hook-trust',
  '--yolo',
  '--approve-for-me',
  '--not-so-yolo',
  '--full-auto',
  'bypassPermissions',
  'danger-full-access',
];

export function assertNoBypassFlags(args: readonly string[]): void {
  const found = args.find((arg) =>
    FORBIDDEN_FLAGS.some((flag) => arg === flag || arg.startsWith(`${flag}=`)),
  );
  if (found !== undefined) {
    throw new HarnessError(
      'UNSAFE_ARGUMENTS',
      `Refusing to run a provider CLI with a protection-bypassing argument: ${found}`,
    );
  }
}
