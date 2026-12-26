import React from 'react'
import { Icon, type IconName } from './icons.tsx'

export function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(' ')
}

type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'soft' | 'danger' | 'onDark'
type ButtonSize = 'sm' | 'md' | 'lg'

export function Button({ children, variant = 'secondary', size = 'md', icon, iconRight, loading, className, type = 'button', disabled, ...rest }: {
  children?: React.ReactNode; variant?: ButtonVariant; size?: ButtonSize; icon?: IconName; iconRight?: IconName;
  loading?: boolean; className?: string
} & Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'children'>) {
  return (
    <button type={type} className={cx('dsl-btn', `dsl-btn--${variant}`, `dsl-btn--${size}`, className)} disabled={disabled || loading} {...rest}>
      {loading ? <span className="dsl-btn-spinner" aria-hidden="true" /> : icon ? <Icon name={icon} size={size === 'sm' ? 15 : 17} /> : null}
      {children ? <span className="dsl-btn-label">{children}</span> : null}
      {iconRight ? <Icon name={iconRight} size={size === 'sm' ? 15 : 17} /> : null}
    </button>
  )
}

export function IconButton({ icon, label, variant = 'ghost', size = 'md', active, className, loading, ...rest }: {
  icon: IconName; label: string; variant?: ButtonVariant; size?: 'sm' | 'md' | 'lg'; active?: boolean; loading?: boolean; className?: string
} & Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'children'>) {
  return (
    <button type="button" aria-label={label} title={label} className={cx('dsl-icon-btn', `dsl-icon-btn--${variant}`, `dsl-icon-btn--${size}`, active && 'is-active', className)} disabled={rest.disabled || loading} {...rest}>
      {loading ? <span className="dsl-btn-spinner" aria-hidden="true" /> : <Icon name={icon} size={size === 'sm' ? 16 : 18} />}
    </button>
  )
}

type BadgeTone = 'neutral' | 'accent' | 'error' | 'warning' | 'success' | 'info' | 'ai' | 'gold'
export function Badge({ children, tone = 'neutral', icon, className, title }: {
  children: React.ReactNode; tone?: BadgeTone; icon?: IconName; className?: string; title?: string
}) {
  return <span className={cx('dsl-badge', `dsl-badge--${tone}`, className)} title={title}>{icon ? <Icon name={icon} size={12} /> : null}{children}</span>
}

export function Kbd({ children }: { children: React.ReactNode }) {
  return <kbd className="dsl-kbd">{children}</kbd>
}

export function Card({ children, className, onClick, tone, selected, ...rest }: {
  children: React.ReactNode; className?: string; tone?: 'plain' | 'mist' | 'error' | 'quiet'; selected?: boolean
} & React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cx('dsl-card', tone && `dsl-card--${tone}`, selected && 'is-selected', onClick && 'is-clickable', className)} onClick={onClick} {...rest}>{children}</div>
}

export function PageHeader({ eyebrow, title, description, actions, back }: {
  eyebrow?: React.ReactNode; title: React.ReactNode; description?: React.ReactNode; actions?: React.ReactNode;
  back?: { label: string; onClick: () => void }
}) {
  return (
    <header className="dsl-page-header">
      <div className="dsl-page-header-main">
        {back ? <button type="button" className="dsl-back" onClick={back.onClick}><Icon name="arrowLeft" size={15} />{back.label}</button> : null}
        {eyebrow ? <div className="dsl-eyebrow">{eyebrow}</div> : null}
        <h1 className="dsl-page-title">{title}</h1>
        {description ? <p className="dsl-page-desc">{description}</p> : null}
      </div>
      {actions ? <div className="dsl-page-actions">{actions}</div> : null}
    </header>
  )
}

export function SectionHeader({ title, description, action, icon }: {
  title: React.ReactNode; description?: React.ReactNode; action?: React.ReactNode; icon?: IconName
}) {
  return (
    <div className="dsl-section-header">
      <div className="dsl-section-heading">
        {icon ? <span className="dsl-section-icon"><Icon name={icon} size={17} /></span> : null}
        <div><h2 className="dsl-section-title">{title}</h2>{description ? <p className="dsl-section-desc">{description}</p> : null}</div>
      </div>
      {action ? <div className="dsl-section-action">{action}</div> : null}
    </div>
  )
}

export function Segmented<T extends string>({ value, options, onChange, ariaLabel, className, size = 'md' }: {
  value: T; options: Array<{ value: T; label: string; icon?: IconName; count?: number }>; onChange: (value: T) => void;
  ariaLabel?: string; className?: string; size?: 'sm' | 'md'
}) {
  return (
    <div className={cx('dsl-segmented', `dsl-segmented--${size}`, className)} role="tablist" aria-label={ariaLabel}>
      {options.map(opt => (
        <button key={opt.value} type="button" role="tab" aria-selected={value === opt.value} className={cx('dsl-segmented-btn', value === opt.value && 'is-active')} onClick={() => onChange(opt.value)}>
          {opt.icon ? <Icon name={opt.icon} size={15} /> : null}
          <span>{opt.label}</span>
          {opt.count !== undefined ? <span className="dsl-segmented-count">{opt.count}</span> : null}
        </button>
      ))}
    </div>
  )
}

export function ProgressRing({ value, size = 46, stroke = 4, color, track, label, children }: {
  value: number | null | undefined; size?: number; stroke?: number; color?: string; track?: string; label?: string; children?: React.ReactNode
}) {
  const v = value === null || value === undefined || !Number.isFinite(Number(value)) ? null : Math.max(0, Math.min(100, Number(value)))
  const r = (size - stroke) / 2
  const c = 2 * Math.PI * r
  return (
    <span className="dsl-ring" style={{ width: size, height: size }} role="img" aria-label={label ?? (v === null ? '暂无数据' : `掌握度 ${Math.round(v)}%`)}>
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden="true">
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke={track ?? 'var(--dsl-mastery-track)'} strokeWidth={stroke} />
        {v !== null ? <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke={color ?? 'var(--dsl-accent)'} strokeWidth={stroke}
          strokeLinecap="round" strokeDasharray={`${(c * v) / 100} ${c}`} transform={`rotate(-90 ${size / 2} ${size / 2})`} /> : null}
      </svg>
      <span className="dsl-ring-center">{children ?? (v === null ? '—' : Math.round(v))}</span>
    </span>
  )
}

export function MasteryBadge({ value, band, color, label }: { value?: number | null; band?: string; color?: string; label?: string }) {
  const b = band ?? 'none'
  const preset: Record<string, { text: string; cls: string }> = {
    none: { text: '未测', cls: 'mastery-none' },
    red: { text: '待巩固', cls: 'mastery-red' },
    orange: { text: '在进步', cls: 'mastery-orange' },
    lime: { text: '接近掌握', cls: 'mastery-lime' },
    green: { text: '已掌握', cls: 'mastery-green' },
  }
  const p = preset[b] ?? preset.none
  return <span className={cx('dsl-mastery-badge', p.cls)} style={color ? { color } : undefined}><i aria-hidden="true" />{label ?? p.text}{value !== undefined && value !== null ? <b>{Math.round(value)}</b> : null}</span>
}

export function EmptyState({ icon, title, description, actionLabel, onAction, children, compact }: {
  icon?: IconName; title: string; description?: React.ReactNode; actionLabel?: string; onAction?: () => void; children?: React.ReactNode; compact?: boolean
}) {
  return (
    <div className={cx('dsl-empty', compact && 'dsl-empty--compact')}>
      {icon ? <div className="dsl-empty-icon"><Icon name={icon} size={compact ? 20 : 26} /></div> : null}
      <h3>{title}</h3>
      {description ? <p>{description}</p> : null}
      {children}
      {actionLabel && onAction ? <Button variant="primary" onClick={onAction}>{actionLabel}</Button> : null}
    </div>
  )
}

export function Spinner({ label = '正在加载' }: { label?: string }) {
  return <div className="dsl-loading" role="status"><span className="dsl-spinner" aria-hidden="true" /><span>{label}</span></div>
}

export function Field({ label, hint, error, children, required, htmlFor, className }: {
  label?: React.ReactNode; hint?: React.ReactNode; error?: React.ReactNode; children: React.ReactNode; required?: boolean; htmlFor?: string; className?: string
}) {
  return (
    <div className={cx('dsl-field', className)}>
      {label ? <label className="dsl-field-label" htmlFor={htmlFor}>{label}{required ? <span className="dsl-required">*</span> : null}</label> : null}
      {children}
      {error ? <div className="dsl-field-error" role="alert">{error}</div> : hint ? <div className="dsl-field-hint">{hint}</div> : null}
    </div>
  )
}

export function StatTile({ label, value, hint, tone = 'neutral', icon }: {
  label: string; value: React.ReactNode; hint?: React.ReactNode; tone?: 'neutral' | 'accent' | 'error' | 'warm' | 'success'; icon?: IconName
}) {
  return (
    <div className={cx('dsl-stat', `dsl-stat--${tone}`)}>
      <div className="dsl-stat-head">{icon ? <Icon name={icon} size={15} /> : null}<span>{label}</span></div>
      <div className="dsl-stat-value">{value}</div>
      {hint ? <div className="dsl-stat-hint">{hint}</div> : null}
    </div>
  )
}

function useDialog(open: boolean, onClose: () => void, closeLabel = '关闭') {
  const ref = React.useRef<HTMLDivElement>(null)
  const closeRef = React.useRef(onClose)
  closeRef.current = onClose
  React.useEffect(() => {
    if (!open) return
    const previous = document.activeElement as HTMLElement | null
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.stopPropagation(); closeRef.current() }
      if (e.key === 'Tab' && ref.current) {
        const root = ref.current
        const focusables = root.querySelectorAll<HTMLElement>('button:not([disabled]), [href], input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])')
        if (focusables.length === 0) return
        const first = focusables[0]!
        const last = focusables[focusables.length - 1]!
        if (!root.contains(document.activeElement)) { e.preventDefault(); first.focus(); return }
        if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus() }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus() }
      }
    }
    document.addEventListener('keydown', onKey, true)
    const timer = window.setTimeout(() => {
      const root = ref.current
      if (!root) return
      const inputs = root.querySelectorAll<HTMLElement>('input:not([disabled]):not([type="hidden"]), textarea:not([disabled]), select:not([disabled])')
      const target = root.querySelector<HTMLElement>('[data-autofocus]') ?? inputs[0]
        ?? root.querySelector<HTMLElement>('button:not([disabled]), [href], [tabindex]:not([tabindex="-1"])')
      target?.focus?.()
    }, 30)
    return () => {
      document.removeEventListener('keydown', onKey, true)
      window.clearTimeout(timer)
      if (previous && previous.isConnected) { try { previous.focus({ preventScroll: true }) } catch { /* ignore */ } }
    }
  }, [open])
  return ref
}

export function Modal({ open, onClose, title, description, children, footer, size = 'md', icon }: {
  open: boolean; onClose: () => void; title: React.ReactNode; description?: React.ReactNode; children: React.ReactNode;
  footer?: React.ReactNode; size?: 'sm' | 'md' | 'lg' | 'xl'; icon?: IconName
}) {
  const ref = useDialog(open, onClose)
  if (!open) return null
  return (
    <div className="dsl-scrim" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose() }}>
      <div ref={ref} className={cx('dsl-modal', `dsl-modal--${size}`)} role="dialog" aria-modal="true" aria-label={typeof title === 'string' ? title : '对话框'}>
        <div className="dsl-modal-head">
          <div className="dsl-modal-title-wrap">
            {icon ? <span className="dsl-modal-icon"><Icon name={icon} size={19} /></span> : null}
            <div><h2 className="dsl-modal-title">{title}</h2>{description ? <p className="dsl-modal-desc">{description}</p> : null}</div>
          </div>
          <IconButton icon="close" label="关闭" size="sm" onClick={onClose} />
        </div>
        <div className="dsl-modal-body">{children}</div>
        {footer ? <div className="dsl-modal-foot">{footer}</div> : null}
      </div>
    </div>
  )
}

export function Drawer({ open, onClose, title, subtitle, children, footer, width, headerExtra }: {
  open: boolean; onClose: () => void; title: React.ReactNode; subtitle?: React.ReactNode; children: React.ReactNode; footer?: React.ReactNode; width?: number; headerExtra?: React.ReactNode
}) {
  const ref = useDialog(open, onClose)
  if (!open) return null
  return (
    <div className="dsl-scrim dsl-scrim--drawer" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose() }}>
      <aside ref={ref} className="dsl-drawer" role="dialog" aria-modal="true" aria-label={typeof title === 'string' ? title : '详情面板'} style={width ? { width: `min(${width}px, 94vw)` } : undefined}>
        <div className="dsl-drawer-head">
          <div className="dsl-drawer-title-wrap"><h2 className="dsl-drawer-title">{title}</h2>{subtitle ? <div className="dsl-drawer-subtitle">{subtitle}</div> : null}</div>
          <div className="dsl-row dsl-row--tight">{headerExtra}<IconButton icon="close" label="关闭" size="sm" onClick={onClose} /></div>
        </div>
        <div className="dsl-drawer-body">{children}</div>
        {footer ? <div className="dsl-drawer-foot">{footer}</div> : null}
      </aside>
    </div>
  )
}

/** Simple accessible popover menu anchored in normal flow (use CSS position: relative on the parent). */
export function Menu({ open, onClose, items, align = 'right', width = 190 }: {
  open: boolean; onClose: () => void; align?: 'left' | 'right'; width?: number;
  items: Array<{ label: string; icon?: IconName; onClick: () => void; danger?: boolean; disabled?: boolean; divider?: boolean }>
}) {
  const ref = React.useRef<HTMLDivElement>(null)
  React.useEffect(() => {
    if (!open) return
    const close = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) onClose() }
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    const t = window.setTimeout(() => document.addEventListener('mousedown', close), 0)
    document.addEventListener('keydown', key)
    return () => { window.clearTimeout(t); document.removeEventListener('mousedown', close); document.removeEventListener('keydown', key) }
  }, [open, onClose])
  if (!open) return null
  return (
    <div ref={ref} className={cx('dsl-menu', align === 'left' ? 'dsl-menu--left' : 'dsl-menu--right')} style={{ width }} role="menu">
      {items.map((item, i) => (
        <React.Fragment key={i}>
          {item.divider ? <div className="dsl-menu-divider" /> : null}
          <button type="button" role="menuitem" className={cx('dsl-menu-item', item.danger && 'is-danger')} disabled={item.disabled} onClick={() => { onClose(); item.onClick() }}>
            {item.icon ? <Icon name={item.icon} size={15} /> : null}<span>{item.label}</span>
          </button>
        </React.Fragment>
      ))}
    </div>
  )
}

export function InlineNotice({ tone = 'info', icon, children, action }: { tone?: 'info' | 'warn' | 'error' | 'success'; icon?: IconName; children: React.ReactNode; action?: React.ReactNode }) {
  const defaultIcon: IconName = tone === 'warn' || tone === 'error' ? 'alert' : tone === 'success' ? 'check' : 'info'
  return (
    <div className={cx('dsl-notice', `dsl-notice--${tone}`)} role={tone === 'error' ? 'alert' : undefined}>
      <Icon name={icon ?? defaultIcon} size={16} />
      <div className="dsl-notice-text">{children}</div>
      {action ? <div className="dsl-notice-action">{action}</div> : null}
    </div>
  )
}

export function Divider({ label }: { label?: string }) {
  if (label) return <div className="dsl-divider dsl-divider--label"><span>{label}</span></div>
  return <div className="dsl-divider" />
}
