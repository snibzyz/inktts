/** ประกาศจาก INKOS มุมขวาล่าง ไม่บังงานและไม่แย่งโฟกัส ปิดแล้วไม่ขึ้นอีกจนกว่าประกาศจะถูกแก้ */
import { useCallback, useEffect, useState } from 'react'

export type Announcement = { id: string; level: string; title: string; body: string; fix: string | null; url: string | null; updated_at: string }
export type AnnouncementsSnapshot = { fresh?: Announcement[] }
export type AnnouncementsApi = {
  get: () => Promise<AnnouncementsSnapshot>
  dismiss: (id: string, updatedAt: string) => Promise<{ ok: boolean; snapshot: AnnouncementsSnapshot }>
  onUpdate: (handler: (snapshot: AnnouncementsSnapshot) => void) => () => void
}

const LOOK: Record<string, { label: string; icon: string; color: string }> = {
  down: { label: 'ขัดข้อง', icon: 'codicon-error', color: 'text-red-400' },
  warn: { label: 'มีปัญหา', icon: 'codicon-warning', color: 'text-amber-400' },
  ok: { label: 'ใช้ได้แล้ว', icon: 'codicon-pass-filled', color: 'text-emerald-400' },
  info: { label: 'แจ้งให้ทราบ', icon: 'codicon-info', color: 'text-sky-400' },
}

export function AnnouncementCard({ api, openUrl }: { api: AnnouncementsApi | undefined; openUrl: (url: string) => void }) {
  const [fresh, setFresh] = useState<Announcement[]>([])
  const [open, setOpen] = useState(false)

  useEffect(() => {
    if (!api) return
    let mounted = true
    const show = (s: AnnouncementsSnapshot | null) => mounted && setFresh(s?.fresh ?? [])
    const off = api.onUpdate(show)
    api.get().then(show).catch(() => {})
    return () => {
      mounted = false
      off()
    }
  }, [api])

  const item = fresh[0]
  const close = useCallback(() => {
    if (!api || !item) return
    setOpen(false)
    void api.dismiss(item.id, item.updated_at).then((r) => setFresh(r.snapshot.fresh ?? []))
  }, [api, item])
  if (!item) return null

  const look = LOOK[item.level] ?? LOOK.info
  const more = Boolean(item.body || item.fix || item.url)
  return (
    <aside role="status" className="fixed bottom-8 right-4 z-40 w-[360px] max-w-[calc(100vw-2rem)] rounded-md border border-vscode-border bg-vscode-surface p-3 text-[13px] leading-[1.6] text-vscode-fg-bright shadow-lg">
      <div className="flex items-start gap-2.5">
        <i className={`codicon ${look.icon} ${look.color} mt-[3px] text-[16px]`} aria-hidden />
        <div className="min-w-0 flex-1">
          <p className={`text-[12px] ${look.color}`}>
            {look.label}
            {fresh.length > 1 ? ` (อีก ${fresh.length - 1} เรื่อง)` : ''}
          </p>
          <p className="break-words font-medium">{item.title}</p>
        </div>
        <button type="button" aria-label="ปิดประกาศ" onClick={close} className="flex min-h-7 min-w-7 items-center justify-center rounded-sm hover:bg-vscode-list-hover">
          <i className="codicon codicon-close" aria-hidden />
        </button>
      </div>
      {open ? (
        <div className="mt-2 max-h-60 space-y-2 overflow-y-auto whitespace-pre-line break-words border-t border-vscode-border pt-2">
          {item.body ? <p>{item.body}</p> : null}
          {item.fix ? <p>ทำตอนนี้: {item.fix}</p> : null}
          {item.url ? (
            <button type="button" onClick={() => openUrl(item.url!)} className="min-h-7 underline">
              อ่านเพิ่มเติม
            </button>
          ) : null}
        </div>
      ) : null}
      {more ? (
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="mt-1.5 min-h-7 text-[12px] underline">
          {open ? 'ย่อ' : 'รายละเอียด'}
        </button>
      ) : null}
    </aside>
  )
}
