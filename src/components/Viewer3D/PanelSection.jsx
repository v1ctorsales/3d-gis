import styles from "./Viewer3D.module.css";

// Feather-style 24×24 stroke icons for the side-panel sections.
const ICON_PATHS = {
  surface: (
    <>
      <polygon points="1 6 1 22 8 18 16 22 23 18 23 2 16 6 8 2 1 6" />
      <line x1="8" y1="2" x2="8" y2="18" />
      <line x1="16" y1="6" x2="16" y2="22" />
    </>
  ),
  overlays: (
    <>
      <polygon points="12 2 2 7 12 12 22 7 12 2" />
      <polyline points="2 17 12 22 22 17" />
      <polyline points="2 12 12 17 22 12" />
    </>
  ),
  terrain: (
    <>
      <path d="M2 20 9 8l4 6 3-4 6 10z" />
      <circle cx="17" cy="5" r="1.5" />
    </>
  ),
  tools: (
    <>
      <path d="M21.3 15.3 8.7 2.7a1 1 0 0 0-1.4 0L2.7 7.3a1 1 0 0 0 0 1.4l12.6 12.6a1 1 0 0 0 1.4 0l4.6-4.6a1 1 0 0 0 0-1.4z" />
      <path d="m7.5 10.5 2-2" />
      <path d="m10.5 13.5 2-2" />
      <path d="m13.5 16.5 2-2" />
    </>
  ),
  info: (
    <>
      <circle cx="12" cy="12" r="10" />
      <line x1="12" y1="16" x2="12" y2="12" />
      <line x1="12" y1="8" x2="12.01" y2="8" />
    </>
  ),
};

export function PanelIcon({ name, size = 16 }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {ICON_PATHS[name]}
    </svg>
  );
}

/**
 * Collapsible side-panel group: icon + title, a one-line summary of the
 * current state (shown while collapsed, so you can see what's on without
 * opening it) and a chevron.
 */
export default function PanelSection({
  id,
  icon,
  title,
  summary,
  open,
  onToggle,
  children,
}) {
  const bodyId = `panel-section-${id}`;
  return (
    <div className={styles.section}>
      <button
        type="button"
        className={`${styles.sectionHeader}${open ? ` ${styles.sectionHeaderOpen}` : ""}`}
        onClick={onToggle}
        aria-expanded={open}
        aria-controls={bodyId}
      >
        <span className={styles.sectionIcon}>
          <PanelIcon name={icon} />
        </span>
        <span className={styles.sectionTitle}>{title}</span>
        {!open && summary && (
          <span className={styles.sectionSummary}>{summary}</span>
        )}
        <svg
          className={`${styles.sectionChevron}${open ? ` ${styles.sectionChevronOpen}` : ""}`}
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <polyline points="6 9 12 15 18 9" />
        </svg>
      </button>
      <div
        id={bodyId}
        className={`${styles.sectionBody}${open ? ` ${styles.sectionBodyOpen}` : ""}`}
        inert={!open}
      >
        <div className={styles.sectionContent}>{children}</div>
      </div>
    </div>
  );
}
