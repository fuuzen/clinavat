import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";

interface Props {
  anchorRef: RefObject<HTMLElement | null>;
  onClose: () => void;
  children: ReactNode;
}

interface MenuPosition {
  top: number;
  left: number;
}

/**
 * Portal-rendered sidebar context menu backed by a full-screen backdrop so opening a row menu
 * blocks interaction with the rest of the page and closes cleanly on any outside click.
 */
export default function SidebarContextMenu({ anchorRef, onClose, children }: Props) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<MenuPosition | null>(null);

  useLayoutEffect(() => {
    const anchor = anchorRef.current;
    const menu = menuRef.current;
    if (!anchor || !menu) return;

    const update = () => {
      const rect = anchor.getBoundingClientRect();
      const menuRect = menu.getBoundingClientRect();
      const gutter = 8;
      const gap = 4;
      const width = menuRect.width || 168;
      const height = menuRect.height || 140;
      const spaceBelow = window.innerHeight - rect.bottom - gap - gutter;
      const spaceAbove = rect.top - gap - gutter;
      const openAbove = spaceBelow < height && spaceAbove > spaceBelow;
      const top = openAbove
        ? Math.max(gutter, rect.top - gap - height)
        : Math.max(gutter, Math.min(rect.bottom + gap, window.innerHeight - gutter - height));
      const left = Math.max(gutter, Math.min(rect.right - width, window.innerWidth - gutter - width));
      setPosition({ top, left });
    };

    update();
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, [anchorRef]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [onClose]);

  return createPortal(
    <>
      <div
        className="context-menu-backdrop"
        aria-hidden="true"
        onMouseDown={(event) => {
          event.preventDefault();
          event.stopPropagation();
          onClose();
        }}
        onContextMenu={(event) => {
          event.preventDefault();
          event.stopPropagation();
          onClose();
        }}
      />
      <div
        ref={menuRef}
        className="context-menu context-menu-portal"
        role="menu"
        style={{
          top: position?.top ?? 0,
          left: position?.left ?? 0,
          visibility: position ? "visible" : "hidden",
        }}
      >
        {children}
      </div>
    </>,
    document.body,
  );
}
