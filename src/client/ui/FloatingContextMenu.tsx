import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import css from './styles.module.css';

export interface FloatingContextMenuProps {
  readonly x: number;
  readonly y: number;
  readonly testId: string;
  readonly header: ReactNode;
  readonly onClose: () => void;
  readonly children: ReactNode;
}

/**
 * Portals a floating context menu to `document.body`, clamps it within viewport bounds (>= 8px margin),
 * and dismisses on outside `pointerdown`, `Escape`, `blur`, `resize`, or outside `scroll`.
 */
export function FloatingContextMenu({
  x,
  y,
  testId,
  header,
  onClose,
  children,
}: FloatingContextMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const [coords, setCoords] = useState({ x, y });

  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!menu) return;
    const rect = menu.getBoundingClientRect();
    const clampedX = Math.max(8, Math.min(x, window.innerWidth - rect.width - 8));
    const clampedY = Math.max(8, Math.min(y, window.innerHeight - rect.height - 8));
    setCoords((prev) =>
      prev.x === clampedX && prev.y === clampedY ? prev : { x: clampedX, y: clampedY },
    );
  }, [x, y]);

  useEffect(() => {
    const handlePointerDown = (ev: PointerEvent) => {
      if (menuRef.current?.contains(ev.target as Node | null)) return;
      onCloseRef.current();
    };
    const handleScroll = (ev: Event) => {
      if (ev.target instanceof Node && menuRef.current?.contains(ev.target)) return;
      onCloseRef.current();
    };
    const dismiss = () => onCloseRef.current();
    const handleKeyDown = (ev: globalThis.KeyboardEvent) => {
      if (ev.key === 'Escape') onCloseRef.current();
    };
    window.addEventListener('pointerdown', handlePointerDown, true);
    window.addEventListener('blur', dismiss);
    window.addEventListener('resize', dismiss);
    window.addEventListener('scroll', handleScroll, true);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('pointerdown', handlePointerDown, true);
      window.removeEventListener('blur', dismiss);
      window.removeEventListener('resize', dismiss);
      window.removeEventListener('scroll', handleScroll, true);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, []);

  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      data-testid={testId}
      onClick={(ev) => ev.stopPropagation()}
      style={{ left: coords.x, top: coords.y }}
      className={css.contextMenu}
    >
      <div className={css.contextMenuHead}>{header}</div>
      {children}
    </div>,
    document.body,
  );
}
