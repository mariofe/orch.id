import { useEffect, useRef, useState, type ReactNode } from 'react';

export const glyphs = {
  sun: 'M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M19 5l-1.5 1.5m-11 11L5 19M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0Z',
  moon: 'M20 15a8.8 8.8 0 0 1-11-11 8.9 8.9 0 1 0 11 11Z',
  monitor: 'M3 4h18v13H3zm9 13v4m-4 0h8',
  tasks: 'M9 6h11M9 12h11M9 18h11M3 6h1M3 12h1M3 18h1',
  folder: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z',
  memory: 'M5 4h12a2 2 0 0 1 2 2v14H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2ZM3 16h16M8 8h6M8 12h4',
  bench: 'M4 20h16M7 16V9M12 16V4M17 16v-5',
  usage: 'M3 14h4l3-7 4 11 2-4h5',
  plus: 'M12 5v14M5 12h14',
  search: 'M20 20l-4.5-4.5M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0Z',
  chevron: 'm9 6 6 6-6 6',
  down: 'm6 9 6 6 6-6',
  arrow: 'M19 12H5m7 7-7-7 7-7',
  external: 'M7 17 17 7M7 7h10v10',
  clock: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM12 7v5l3 2',
  play: 'm9 5 11 7-11 7Z',
  check: 'm5 12 4 4L19 6',
  stop: 'M6 6h12v12H6z',
  alert: 'M12 8v5m0 3h.01M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z',
  zap: 'm13 2-9 12h7l-1 8 10-12h-7z',
  fix: 'm14 7 3 3 4-4a6 6 0 0 1-8 8l-6 6-3-3 6-6a6 6 0 0 1 8-8z',
  workflow: 'M6 4v16M6 12h9m0 0-3-3m3 3-3 3M6 4h4m-4 16h4',
  review: 'M12 5c5 0 9 7 9 7s-4 7-9 7-9-7-9-7 4-7 9-7Zm3 7a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z',
  layers: 'm12 3 9 5-9 5-9-5zM3 12l9 5 9-5M3 16l9 5 9-5',
  terminal: 'm5 7 4 5-4 5m7 0h7',
  branch: 'M6 4v16m0-4h6a6 6 0 0 0 6-6V5M4 4h4M4 20h4M16 5h4',
  filter: 'M4 6h16M7 12h10m-7 6h4',
  x: 'm6 6 12 12M6 18 18 6',
  refresh: 'M20 6v5h-5m5 0a8 8 0 1 0-1 6',
  edit: 'm15 6 3 3M5 19l4-1L20 7l-3-3L6 15z',
  copy: 'M8 8h12v12H8zM16 4H4v12',
  shield: 'M12 21c-6-3-8-7-8-12V5l8-2 8 2v4c0 5-2 9-8 12Z',
  inbox: 'M5 5h14l3 9v5H2v-5zm-3 9h6l2 2h4l2-2h6',
  settings: 'M4 7h16M4 17h16M8 4v6m8 4v6',
  panel: 'M3 5h18v14H3zM9 5v14',
  file: 'M5 3h9l5 5v13H5zm9 0v5h5',
} as const;

export type IconName = keyof typeof glyphs;
export function Icon({ name, size = 18 }: { name: IconName; size?: number }) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.65"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={glyphs[name]} />
    </svg>
  );
}

export function formText(form: FormData, name: string): string {
  const value = form.get(name);
  return typeof value === 'string' ? value.trim() : '';
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function api<T>(
  url: string,
  method = 'GET',
  body?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  const request: RequestInit = { method, ...(signal && { signal }) };
  if (method !== 'GET') {
    request.headers = { 'X-Harness-Dashboard': '1', 'Content-Type': 'application/json' };
    request.body = JSON.stringify(body ?? {});
  }
  const response = await fetch(`/api${url}`, request);
  const data: unknown = await response.json();
  if (!response.ok) {
    const message =
      typeof data === 'object' && data !== null && 'error' in data ? data.error : undefined;
    throw new Error(typeof message === 'string' ? message : `Request failed (${response.status})`);
  }
  return data as T;
}

// Callers choose the response type defined by their same-origin endpoint.
// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters
export function useResource<T>(url: string | null, revision = 0) {
  const [active, setActive] = useState<{
    url: string;
    data?: T;
    error?: string;
  }>();
  useEffect(() => {
    if (!url) return;
    const controller = new AbortController();
    void api<T>(url, 'GET', undefined, controller.signal).then(
      (data) => {
        if (!controller.signal.aborted) setActive({ url, data });
      },
      (error: unknown) => {
        if (!controller.signal.aborted) setActive({ url, error: messageOf(error) });
      },
    );
    return () => {
      controller.abort();
    };
  }, [url, revision]);
  return active?.url === url ? active : undefined;
}

export function Dialog({
  title,
  children,
  onClose,
  wide = false,
}: {
  title: string;
  children: ReactNode;
  onClose: () => void;
  wide?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    const focused = document.activeElement;
    dialog?.showModal();
    dialog?.querySelector<HTMLElement>('[data-initial-focus]')?.focus();
    return () => {
      dialog?.close();
      if (focused instanceof HTMLElement && focused.isConnected) focused.focus();
    };
  }, []);
  return (
    <dialog
      ref={ref}
      aria-label={title}
      className={wide ? 'dialog wide' : 'dialog'}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
    >
      <div className="dialog-heading">
        <h2>{title}</h2>
        <button type="button" className="icon-button" onClick={onClose} aria-label="Close dialog">
          <Icon name="x" />
        </button>
      </div>
      {children}
    </dialog>
  );
}

export function Notice({
  children,
  tone = 'error',
}: {
  children: ReactNode;
  tone?: 'error' | 'info';
}) {
  return (
    <div className={`notice ${tone}`} role={tone === 'error' ? 'alert' : 'status'}>
      <Icon name={tone === 'error' ? 'alert' : 'shield'} /> <div>{children}</div>
    </div>
  );
}

export function Empty({
  icon = 'inbox',
  title,
  children,
}: {
  icon?: IconName;
  title: string;
  children?: ReactNode;
}) {
  return (
    <div className="empty">
      <span className="empty-mark">
        <Icon name={icon} size={24} />
      </span>
      <h3>{title}</h3>
      {children}
    </div>
  );
}

const STATUS_NAMES: Record<string, string> = {
  'awaiting-approval': 'Needs approval',
  succeeded: 'Completed',
  failed: 'Failed',
  pending: 'Queued',
  canceled: 'Canceled',
  running: 'Running',
  interrupted: 'Interrupted',
  passed: 'Passed',
  skipped: 'Skipped',
  'timed-out': 'Timed out',
  'spawn-error': 'Spawn error',
  approve: 'Approved',
  'request-changes': 'Changes requested',
  'signed-in': 'Signed in',
  'sign-in-required': 'Sign-in required',
  'not-installed': 'Not installed',
  'status-unavailable': 'Status unavailable',
};

export function Status({ value }: { value: string }) {
  return (
    <span className={`status status-${value}`}>
      <i />
      {STATUS_NAMES[value] ?? value.replaceAll('-', ' ')}
    </span>
  );
}

export function pretty(value: unknown): string {
  if (value === undefined) return '';
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2);
}

export const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
export const usd = new Intl.NumberFormat(undefined, {
  style: 'currency',
  currency: 'USD',
  maximumFractionDigits: 3,
});

export function duration(ms: number | null): string {
  if (ms === null) return '—';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const seconds = Math.round(ms / 1000);
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

export function timestamp(at: string): string {
  return new Date(at).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export function shortDate(at: string): string {
  return new Date(at).toLocaleString([], {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}
