import { cn } from '@/ui/cn';

/** ป้าย "แนะนำ" เล็ก ๆ ข้างชื่อบริการ (sidebar + หัวหน้าบริการ) */
export function RecommendedBadge({ className = '' }: { className?: string }) {
  return (
    <span
      className={cn(
        'inline-flex items-center min-h-4 px-1.5 py-0.5 leading-[1.6] rounded-full text-[10px] font-bold',
        'bg-vscode-success/15 text-vscode-success border border-vscode-success/40',
        className,
      )}
    >
      แนะนำ
    </span>
  );
}
