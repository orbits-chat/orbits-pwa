const paths = {
  reaction: 'M12.5 4.6a6.7 6.7 0 1 0 3 6.6M6.6 10.8a2.7 2.7 0 0 0 4.8 0M7 8h.15M10.85 8H11M13 5h5m-2.5-2.5v5',
  thread: 'M5.5 14 2.5 17v-5a3 3 0 0 1-.5-1.7V6a3 3 0 0 1 3-3h10a3 3 0 0 1 3 3v5a3 3 0 0 1-3 3ZM6 7h8m-8 3h5',
  edit: 'm4 12.5 9.2-9.2a1.4 1.4 0 0 1 2 0l1.5 1.5a1.4 1.4 0 0 1 0 2L7.5 16 3 17Zm7.7-7.7 3.5 3.5',
  delete: 'M3.5 5.5h13m-8.5 0V3h4v2.5M5 5.5l.7 11a1 1 0 0 0 1 1h6.6a1 1 0 0 0 1-1l.7-11M8.5 8.5v5.5m3-5.5v5.5',
  attach: 'm7 11.5 5.4-5.4a2 2 0 1 1 2.8 2.8l-6.8 6.8A3.6 3.6 0 0 1 3.3 10.6l7.4-7.4',
  search: 'M13.2 13.2 17 17m-2-8.5a6 6 0 1 1-12 0 6 6 0 0 1 12 0Z',
  members: 'M2.5 16v-1a3.5 3.5 0 0 1 3.5-3.5h3a3.5 3.5 0 0 1 3.5 3.5v1m2-4.3a3.5 3.5 0 0 1 3 3.3v1M10.5 6.5a3 3 0 1 1-6 0 3 3 0 0 1 6 0Zm2-2.8a3 3 0 0 1 0 5.6',
  invite: 'M2.5 16v-1A3.5 3.5 0 0 1 6 11.5h3a3.5 3.5 0 0 1 3.5 3.5v1M10.5 6.5a3 3 0 1 1-6 0 3 3 0 0 1 6 0ZM16 7v6m-3-3h6',
  settings: 'm8 3-.5 2-1.3.8-2-.6-2 3.4 1.5 1.4v1.5l-1.5 1.4 2 3.4 2-.6 1.3.8.5 2h4l.5-2 1.3-.8 2 .6 2-3.4-1.5-1.4V10l1.5-1.4-2-3.4-2 .6-1.3-.8-.5-2Zm4.2 7.8a2.2 2.2 0 1 1-4.4 0 2.2 2.2 0 0 1 4.4 0Z',
  back: 'm12.5 4.5-5.5 5.5 5.5 5.5',
  close: 'm5 5 10 10m0-10L5 15',
  more: 'M4 10h.1m5.9 0h.1m5.9 0h.1',
  sun: 'M14 10a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM10 2v1m0 14v1M2 10h1m14 0h1M4.3 4.3l.8.8m9.8 9.8.8.8m0-11.4-.8.8m-9.8 9.8-.8.8',
  lock: 'M5 9h10a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1v-6a1 1 0 0 1 1-1Zm2 0V6.5a3 3 0 0 1 6 0V9',
  moon: 'M17 12.2A7.2 7.2 0 0 1 7.8 3 7.2 7.2 0 1 0 17 12.2Z',
} as const

export function Icon({ name }: { name: keyof typeof paths }) {
  return <svg className="icon" width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false"><path d={paths[name]} /></svg>
}
