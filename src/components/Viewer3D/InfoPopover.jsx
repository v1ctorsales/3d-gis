import { useEffect, useRef, useState } from "react";
import { PanelIcon } from "./PanelSection";
import styles from "./Viewer3D.module.css";

/**
 * Discreet "ⓘ" button that reveals a popover. Mouse hover previews it;
 * a click (or tap, where there is no hover) pins it open until the next
 * click, a click outside, or Escape.
 */
export default function InfoPopover({ label, children }) {
  const [pinned, setPinned] = useState(false);
  const [hovered, setHovered] = useState(false);
  const rootRef = useRef(null);
  const open = pinned || hovered;

  useEffect(() => {
    if (!pinned) return;
    const onDown = (e) => {
      if (!rootRef.current?.contains(e.target)) setPinned(false);
    };
    const onKey = (e) => {
      if (e.key === "Escape") setPinned(false);
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [pinned]);

  return (
    <div
      ref={rootRef}
      className={styles.infoAnchor}
      onPointerEnter={(e) => e.pointerType === "mouse" && setHovered(true)}
      onPointerLeave={(e) => e.pointerType === "mouse" && setHovered(false)}
    >
      <button
        type="button"
        className={`${styles.toolbarButton} ${styles.infoButton}${
          pinned ? ` ${styles.infoButtonActive}` : ""
        }`}
        onClick={() => setPinned((p) => !p)}
        aria-label={label}
        aria-expanded={open}
        title={open ? undefined : label}
      >
        <PanelIcon name="info" size={16} />
      </button>
      {open && (
        <div className={styles.infoPopover} role="dialog" aria-label={label}>
          {children}
        </div>
      )}
    </div>
  );
}
