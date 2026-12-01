import { useEffect, useLayoutEffect, useRef, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';

interface AnchoredPopoverProps {
  anchor: RefObject<HTMLButtonElement | null>;
  id: string;
  label: string;
  width: number;
  maxHeight?: number;
  align?: 'start' | 'end';
  role?: 'dialog' | 'listbox';
  className?: string;
  onDismiss: () => void;
  children: ReactNode;
}

export function AnchoredPopover({ anchor, id, label, width, maxHeight = 320, align = 'start', role = 'dialog', className = '', onDismiss, children }: AnchoredPopoverProps) {
  const panelRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const trigger = anchor.current;
    const panel = panelRef.current;
    if (!trigger || !panel) return;
    const position = () => {
      const edge = 12;
      const gap = 8;
      const bounds = trigger.getBoundingClientRect();
      const fitWidth = Math.max(0, Math.min(width, window.innerWidth - 2 * edge));
      const before = Math.max(0, bounds.top - edge - gap);
      const after = Math.max(0, window.innerHeight - bounds.bottom - edge - gap);
      const above = before > after;
      const alignedEdge = align === 'start' ? bounds.left : bounds.right - fitWidth;
      panel.style.width = `${fitWidth}px`;
      panel.style.left = `${Math.min(Math.max(alignedEdge, edge), window.innerWidth - edge - fitWidth)}px`;
      panel.style.top = `${above ? bounds.top - gap : bounds.bottom + gap}px`;
      panel.style.maxHeight = `${Math.min(maxHeight, above ? before : after)}px`;
      panel.dataset.placement = above ? 'above' : 'below';
    };
    position();
    const initial = panel.querySelector<HTMLElement>('[data-popover-focus], [aria-selected="true"]:not(:disabled)')
      ?? panel.querySelector<HTMLElement>('[role="option"]:not(:disabled)');
    (initial ?? panel).focus({ preventScroll: true });
    window.addEventListener('resize', position);
    window.addEventListener('scroll', position, true);
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(position);
    observer?.observe(trigger);
    return () => {
      window.removeEventListener('resize', position);
      window.removeEventListener('scroll', position, true);
      observer?.disconnect();
    };
  }, [align, anchor, maxHeight, width]);

  useEffect(() => {
    const outside = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Node && !anchor.current?.contains(target) && !panelRef.current?.contains(target)) onDismiss();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      anchor.current?.focus({ preventScroll: true });
      onDismiss();
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [anchor, onDismiss]);

  return createPortal(
    <div ref={panelRef} id={id} className={`anchored-popover ${className}`} role={role} aria-label={label} tabIndex={-1}>
      {children}
    </div>,
    document.body,
  );
}
