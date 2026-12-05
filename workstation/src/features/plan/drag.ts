import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import type { Id } from '../../../shared/types.ts';

export type Drag = {
  id: Id;
  pointerId: number;
  startX: number;
  startY: number;
  x: number;
  y: number;
  offX: number;
  offY: number;
  width: number;
  height: number;
  active: boolean;
  timer: number | null;
};

/**
 * Dragging a task by pointer, the same on every view: a mouse picks it up once it moves, a finger
 * after a short hold (moving sooner is scrolling). While it is held the page doesn't scroll under
 * the finger, and the view scrolls at its edges. `aim` says where it would land under the pointer;
 * `drop` is called once, where it was let go.
 */
export function useTaskDrag<T>({
  aim,
  same,
  drop,
  container,
}: {
  aim: (x: number, y: number, id: Id) => T | null;
  same: (a: T, b: T) => boolean;
  drop: (id: Id, target: T) => void;
  container: React.RefObject<HTMLElement | null>;
}) {
  const [drag, setDrag] = useState<Drag | null>(null);
  const [target, setTarget] = useState<T | null>(null);
  const dragRef = useRef<Drag | null>(null);
  const targetRef = useRef<T | null>(null);
  const justDragged = useRef(false);
  // The latest callbacks, so a drop uses what is on screen when it lands.
  const calls = useRef({ aim, same, drop });
  calls.current = { aim, same, drop };

  useEffect(() => {
    if (!drag?.active) return;
    const stop = (e: TouchEvent) => e.preventDefault();
    window.addEventListener('touchmove', stop, { passive: false });
    const scroller = container.current?.closest<HTMLElement>('.project-page');
    const strip = container.current;
    const tick = window.setInterval(() => {
      const d = dragRef.current;
      if (!d) return;
      const edge = (at: number, lo: number, hi: number) =>
        at < lo + 48 ? -12 : at > hi - 48 ? 12 : 0;
      if (scroller) {
        const r = scroller.getBoundingClientRect();
        scroller.scrollTop += edge(d.y, r.top, r.bottom);
      }
      if (strip && strip.scrollWidth > strip.clientWidth) {
        const r = strip.getBoundingClientRect();
        strip.scrollLeft += edge(d.x, r.left, r.right);
      }
    }, 16);
    return () => {
      window.removeEventListener('touchmove', stop);
      window.clearInterval(tick);
    };
  }, [drag?.active, container]);

  const point = (d: Drag) => {
    const t = calls.current.aim(d.x, d.y, d.id);
    const was = targetRef.current;
    if (t === was || (t && was && calls.current.same(t, was))) return;
    targetRef.current = t;
    setTarget(t);
  };

  const begin = (e: ReactPointerEvent<HTMLElement>, id: Id) => {
    if (e.button !== 0) return;
    const r = e.currentTarget.getBoundingClientRect();
    const touch = e.pointerType !== 'mouse';
    const d: Drag = {
      id,
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      x: e.clientX,
      y: e.clientY,
      offX: e.clientX - r.left,
      offY: e.clientY - r.top,
      width: r.width,
      height: r.height,
      active: false,
      timer: null,
    };
    const activate = () => {
      if (dragRef.current !== d) return;
      d.active = true;
      setDrag({ ...d });
      point(d);
      navigator.vibrate?.(10);
    };
    if (touch) d.timer = window.setTimeout(activate, 320);
    dragRef.current = d;
    const move = (ev: PointerEvent) => {
      if (ev.pointerId !== d.pointerId) return;
      d.x = ev.clientX;
      d.y = ev.clientY;
      if (!d.active) {
        if (Math.hypot(d.x - d.startX, d.y - d.startY) <= 6) return;
        // A finger that moves before the hold is up is scrolling, not dragging.
        if (touch) return end();
        activate();
      }
      setDrag({ ...d });
      point(d);
    };
    const end = (ev?: PointerEvent) => {
      if (ev && ev.pointerId !== d.pointerId) return;
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', end);
      window.removeEventListener('pointercancel', cancel);
      if (d.timer) window.clearTimeout(d.timer);
      const t = targetRef.current;
      if (d.active && ev?.type === 'pointerup') {
        // The click that ends a drag is not a click on the task; a drop elsewhere has none.
        justDragged.current = true;
        window.setTimeout(() => (justDragged.current = false), 0);
        if (t) calls.current.drop(d.id, t);
      }
      dragRef.current = null;
      targetRef.current = null;
      setDrag(null);
      setTarget(null);
    };
    const cancel = (ev: PointerEvent) => {
      if (ev.pointerId !== d.pointerId) return;
      d.active = false;
      end(ev);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', end);
    window.addEventListener('pointercancel', cancel);
  };

  /** Whether the click now arriving ends a drag, and so should not open the task. */
  const wasDrag = () => justDragged.current;
  return { drag: drag?.active ? drag : null, target, begin, wasDrag };
}
