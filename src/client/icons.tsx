import React from 'react'

export type IconName =
  | 'today' | 'chat' | 'graph' | 'bank' | 'wrong' | 'quiz' | 'upload' | 'report' | 'settings'
  | 'plus' | 'search' | 'close' | 'arrowLeft' | 'arrowRight' | 'chevronDown' | 'chevronRight' | 'chevronUp'
  | 'check' | 'trash' | 'edit' | 'sparkles' | 'clock' | 'refresh' | 'link' | 'file' | 'image' | 'camera'
  | 'flag' | 'target' | 'book' | 'layers' | 'play' | 'pause' | 'more' | 'info' | 'alert' | 'eye' | 'eyeOff'
  | 'download' | 'external' | 'menu' | 'sun' | 'moon' | 'monitor' | 'filter' | 'pin' | 'lightbulb' | 'list'
  | 'send' | 'drag' | 'undo' | 'trash2' | 'graduation' | 'logout' | 'maximize' | 'minimize' | 'zoomIn' | 'zoomOut'

const paths: Record<IconName, React.ReactNode> = {
  today: <><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" /></>,
  chat: <path d="M21 11.5a8.4 8.4 0 0 1-9 8.5 8.7 8.7 0 0 1-3.8-.9L3 21l1.8-5A8.3 8.3 0 0 1 3.6 11 8.4 8.4 0 0 1 12 3a8.4 8.4 0 0 1 9 8.5Z" />,
  graph: <><circle cx="6" cy="6" r="2.2" /><circle cx="18" cy="8" r="2.2" /><circle cx="10" cy="18" r="2.2" /><circle cx="17" cy="17" r="1.6" /><path d="m7.8 7.2 8 .6M7.1 7.8l2.2 8.1M12 16.9l3.4-.2M16.1 9.6l.7 5.9" /></>,
  bank: <><path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H20v16.5H6.5A2.5 2.5 0 0 0 4 22Z" /><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20M8 7h8M8 11h6" /></>,
  wrong: <><circle cx="12" cy="12" r="9" /><path d="M12 8v5M12 16.5v.1" /></>,
  quiz: <><rect x="4" y="3" width="16" height="18" rx="3" /><path d="M8 8.5h8M8 12.5h4M8 16.5h6" /><path d="m15 14 1.5 1.5 2.8-3" /></>,
  upload: <><path d="M12 16V4M7 9l5-5 5 5" /><path d="M4 16v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3" /></>,
  report: <><path d="M4 20V4M4 20h16" /><path d="M8 16v-5M12 16V8M16 16v-3" /></>,
  settings: <><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.7 1.7 0 0 0 .34 1.88l.06.06-2.83 2.83-.06-.06a1.7 1.7 0 0 0-1.88-.34 1.7 1.7 0 0 0-1.03 1.56V21h-4v-.08A1.7 1.7 0 0 0 8.94 19.4a1.7 1.7 0 0 0-1.88.34l-.06.06-2.83-2.83.06-.06A1.7 1.7 0 0 0 4.6 15a1.7 1.7 0 0 0-1.56-1.03H3v-4h.08A1.7 1.7 0 0 0 4.6 8.94a1.7 1.7 0 0 0-.34-1.88L4.2 7l2.83-2.83.06.06A1.7 1.7 0 0 0 9 4.6a1.7 1.7 0 0 0 1.03-1.56V3h4v.08A1.7 1.7 0 0 0 15.06 4.6a1.7 1.7 0 0 0 1.88-.34L17 4.2 19.8 7l-.06.06a1.7 1.7 0 0 0-.34 1.88A1.7 1.7 0 0 0 21 9.97h.04v4h-.08A1.7 1.7 0 0 0 19.4 15Z" /></>,
  plus: <path d="M12 5v14M5 12h14" />,
  search: <><circle cx="11" cy="11" r="7" /><path d="m20 20-4.2-4.2" /></>,
  close: <path d="m6 6 12 12M18 6 6 18" />,
  arrowLeft: <path d="M19 12H5M11 6l-6 6 6 6" />,
  arrowRight: <path d="M5 12h14M13 6l6 6-6 6" />,
  chevronDown: <path d="m6 9 6 6 6-6" />,
  chevronRight: <path d="m9 6 6 6-6 6" />,
  chevronUp: <path d="m6 15 6-6 6 6" />,
  check: <path d="m5 12 4.5 4.5L19 7" />,
  trash: <><path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v5M14 11v5" /></>,
  edit: <><path d="M4 20h4L19 9l-4-4L4 16v4Z" /><path d="m13.5 6.5 4 4" /></>,
  sparkles: <><path d="m12 3 1.7 5.3L19 10l-5.3 1.7L12 17l-1.7-5.3L5 10l5.3-1.7L12 3ZM19 16l.8 2.2L22 19l-2.2.8L19 22l-.8-2.2L16 19l2.2-.8L19 16Z" /></>,
  clock: <><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></>,
  refresh: <><path d="M20 7v5h-5M4 17v-5h5" /><path d="M6.1 8.3A7 7 0 0 1 19.7 12M4.3 12A7 7 0 0 0 17.9 15.7" /></>,
  link: <><path d="M10 13a5 5 0 0 0 7 .1l2-2a5 5 0 0 0-7.1-7.1l-1.1 1.1" /><path d="M14 11a5 5 0 0 0-7-.1l-2 2A5 5 0 0 0 12.1 20l1.1-1.1" /></>,
  file: <><path d="M6 3h8l4 4v14H6Z" /><path d="M14 3v4h4M9 12h6M9 16h6" /></>,
  image: <><rect x="3" y="4" width="18" height="16" rx="3" /><circle cx="8.5" cy="9.5" r="1.5" /><path d="m21 15-5-5-9 9" /></>,
  camera: <><path d="M4 8h3l1.5-2h7L17 8h3a1 1 0 0 1 1 1v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V9a1 1 0 0 1 1-1Z" /><circle cx="12" cy="13" r="4" /></>,
  flag: <><path d="M5 22V4M5 5h12l-2 4 2 4H5" /></>,
  target: <><circle cx="12" cy="12" r="9" /><circle cx="12" cy="12" r="5" /><circle cx="12" cy="12" r="1" /></>,
  book: <><path d="M4 5a2 2 0 0 1 2-2h5v17H6a2 2 0 0 0-2 2Z" /><path d="M20 5a2 2 0 0 0-2-2h-5v17h5a2 2 0 0 1 2 2Z" /></>,
  layers: <><path d="m12 3 9 5-9 5-9-5 9-5ZM3 12l9 5 9-5M3 16l9 5 9-5" /></>,
  play: <path d="m8 5 11 7-11 7Z" />,
  pause: <path d="M8 5v14M16 5v14" />,
  more: <><circle cx="5" cy="12" r="1" /><circle cx="12" cy="12" r="1" /><circle cx="19" cy="12" r="1" /></>,
  info: <><circle cx="12" cy="12" r="9" /><path d="M12 11v6M12 7.5v.1" /></>,
  alert: <><path d="M12 3 2.8 20h18.4L12 3Z" /><path d="M12 9v5M12 17.5v.1" /></>,
  eye: <><path d="M2 12s3.6-6 10-6 10 6 10 6-3.6 6-10 6S2 12 2 12Z" /><circle cx="12" cy="12" r="2.8" /></>,
  eyeOff: <><path d="m3 3 18 18M10.6 6.2A9.7 9.7 0 0 1 12 6c6.4 0 10 6 10 6a16 16 0 0 1-3 3.7M6.3 6.3A16 16 0 0 0 2 12s3.6 6 10 6c1.5 0 2.9-.3 4.1-.8M9.9 9.9a3 3 0 0 0 4.2 4.2" /></>,
  download: <><path d="M12 3v12M7 10l5 5 5-5M4 21h16" /></>,
  external: <><path d="M14 4h6v6M20 4l-9 9" /><path d="M18 13v5a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h5" /></>,
  menu: <path d="M4 7h16M4 12h16M4 17h16" />,
  sun: <><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" /></>,
  moon: <path d="M20 15.5A8.5 8.5 0 0 1 8.5 4 8.5 8.5 0 1 0 20 15.5Z" />,
  monitor: <><rect x="3" y="4" width="18" height="12" rx="2" /><path d="M8 20h8M12 16v4" /></>,
  filter: <path d="M3 5h18l-7 8v6l-4 2v-8L3 5Z" />,
  pin: <><path d="M12 17v5M7 3h10l-1.5 6 3 3v2h-13v-2l3-3L7 3Z" /></>,
  lightbulb: <><path d="M9 18h6M10 22h4" /><path d="M8.2 14.5A6 6 0 1 1 15.8 14.5c-.7.6-1 1.3-1 2.5H9.2c0-1.2-.3-1.9-1-2.5Z" /></>,
  list: <path d="M8 6h13M8 12h13M8 18h13M3 6h.1M3 12h.1M3 18h.1" />,
  send: <path d="m22 2-7 20-4-9-9-4 20-7Z" />,
  drag: <><circle cx="9" cy="6" r="1" /><circle cx="15" cy="6" r="1" /><circle cx="9" cy="12" r="1" /><circle cx="15" cy="12" r="1" /><circle cx="9" cy="18" r="1" /><circle cx="15" cy="18" r="1" /></>,
  undo: <><path d="M9 7 4 12l5 5" /><path d="M4 12h9a7 7 0 0 1 7 7" /></>,
  trash2: <><path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v5M14 11v5" /></>,
  graduation: <><path d="m2 9 10-5 10 5-10 5L2 9Z" /><path d="M6 11.5V16c3 3 9 3 12 0v-4.5M22 9v6" /></>,
  logout: <><path d="M10 4H5a1 1 0 0 0-1 1v14a1 1 0 0 0 1 1h5M15 8l4 4-4 4M19 12H9" /></>,
  maximize: <path d="M8 3H3v5M16 3h5v5M8 21H3v-5M16 21h5v-5" />,
  minimize: <path d="M3 8h5V3M21 8h-5V3M3 16h5v5M21 16h-5v5" />,
  zoomIn: <><circle cx="11" cy="11" r="7" /><path d="m20 20-4.2-4.2M11 8v6M8 11h6" /></>,
  zoomOut: <><circle cx="11" cy="11" r="7" /><path d="m20 20-4.2-4.2M8 11h6" /></>,
}

export function Icon({ name, size = 18, className, strokeWidth = 1.7, style }: {
  name: IconName; size?: number; className?: string; strokeWidth?: number; style?: React.CSSProperties
}) {
  return (
    <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false" style={style}>
      {paths[name]}
    </svg>
  )
}

export function BrandMark({ size = 34 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" aria-hidden="true" className="dsl-brand-mark-svg">
      <defs>
        <linearGradient id="dsl-mark-bg" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#1f8d6f" />
          <stop offset="1" stopColor="#0f5e52" />
        </linearGradient>
      </defs>
      <rect x="2" y="2" width="60" height="60" rx="18" fill="url(#dsl-mark-bg)" />
      <path d="M15 21c5-2.8 10-2.8 15 0v23c-5-2.5-10-2.5-15 0V21Z" fill="#fff8e8" />
      <path d="M35 21c5-2.8 10-2.8 15 0v23c-5-2.5-10-2.5-15 0V21Z" fill="#f1dfb9" />
      <path d="M30 21v23" stroke="#b7a178" strokeWidth="1.4" strokeLinecap="round" />
      <path d="M20 28c3-1 6-1 8 0M20 34c3-1 6-1 8 0M38 28c2.5-.9 5-.9 7.5 0M38 34c2.5-.9 5-.9 7.5 0" stroke="#c7ae80" strokeWidth="1.4" strokeLinecap="round" />
      <path d="M45.5 9.5 47 14l4.5 1.5L47 17l-1.5 4.5L44 17l-4.5-1.5L44 14l1.5-4.5Z" fill="#ffd58b" />
    </svg>
  )
}
