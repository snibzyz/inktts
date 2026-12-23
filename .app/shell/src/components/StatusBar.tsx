import { useStore } from '@/state/store';
import { Codicon } from '@/ui/Codicon';
import { cn } from '@/ui/cn';

const LOOK = {
  info: { icon: 'info', color: 'text-vscode-fg-dim' },
  ok: { icon: 'pass-filled', color: 'text-vscode-success' },
  fail: { icon: 'error', color: 'text-vscode-error' },
  warn: { icon: 'warning', color: 'text-vscode-warning' },
  run: { icon: 'sync', color: 'text-vscode-fg-dim' },
} as const;

/** ผลของคำสั่งล่าสุด เห็นได้ทุกหน้า */
export function StatusBar() {
  const { kind, message } = useStore((s) => s.status);
  const look = LOOK[kind];
  return (
    <div role="status" className="flex-none flex items-center gap-2 min-h-8 px-4 py-1 border-t border-vscode-border text-[12px] leading-[1.7]">
      <Codicon name={look.icon} size={13} spin={kind === 'run'} className={cn('flex-none', look.color)} />
      <span className="truncate text-vscode-fg" title={message}>{message}</span>
    </div>
  );
}
