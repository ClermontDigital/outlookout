import { useLayoutEffect, useRef, type RefObject } from 'react';
import type { Settings } from '../../shared/types.ts';

const root = document.documentElement, calm = matchMedia('(prefers-reduced-motion: reduce)');
let wanted = true;
const mark = () => { root.dataset.motion = wanted && !calm.matches ? 'on' : 'off'; };
calm.addEventListener('change', mark);
/** Motion is on unless the person turned it off here, or asked their computer for less of it. motion.css follows the same attribute. */
export const setMotion = (s: Pick<Settings, 'animations'>) => { wanted = s.animations; mark(); };
const on = () => root.dataset.motion === 'on' && document.visibilityState === 'visible';
const OUT = 'cubic-bezier(.1, .9, .2, 1)';

/**
 * Let something fade away after it has really gone. The app removes it at once and a lifeless copy plays the exit, so
 * nothing ever waits for an animation: focus, clicks and the next screen are already live. The copy lives in the page's
 * body, so this suits things whose styles don't depend on where they are. Not for anything holding a message body.
 */
export function useLeave(ref: RefObject<HTMLElement | null>, className = '', ms = 160) {
  useLayoutEffect(() => {
    const el = ref.current;
    return () => {
      if (!el || !on() || el.querySelector('iframe')) return;
      const box = el.getBoundingClientRect(), copy = document.createElement('div');
      copy.className = `${el.className} ghost ${className}`; copy.inert = true; copy.setAttribute('aria-hidden', 'true');
      copy.innerHTML = el.innerHTML;
      // What was typed or chosen isn't part of the markup.
      const fields = 'input, select, textarea', was = el.querySelectorAll<HTMLInputElement>(fields);
      copy.querySelectorAll<HTMLInputElement>(fields).forEach((x, i) => { const y = was[i]!; if (x.type === 'checkbox' || x.type === 'radio') { x.name = ''; x.checked = y.checked; } else if (x.type !== 'file') x.value = y.value; });
      copy.querySelectorAll('[id]').forEach(x => x.removeAttribute('id'));
      Object.assign(copy.style, { left: `${box.left}px`, top: `${box.top}px`, width: `${box.width}px`, height: `${box.height}px` });
      queueMicrotask(() => { if (el.isConnected) return; document.body.append(copy); setTimeout(() => copy.remove(), ms); });
    };
  }, [ref, className, ms]);
}

/**
 * Ease new content in where the element itself stays: another folder's messages, another message, another week.
 * With a number, moving forward comes in from the right and moving back from the left; `still` only fades.
 */
export function useArrive(ref: RefObject<HTMLElement | null>, key: string | number | null, pick: (el: HTMLElement) => Iterable<Element> = el => [el], opts: { from?: number; ms?: number; still?: boolean } = {}) {
  const last = useRef(key);
  useLayoutEffect(() => {
    const was = last.current; last.current = key;
    if (was === key || was === null || !ref.current || !on()) return;
    const translate = opts.still ? '0 0' : typeof key === 'number' && typeof was === 'number' ? `${key > was ? 28 : -28}px 0` : '0 6px';
    for (const el of pick(ref.current)) el.animate([{ opacity: opts.from ?? 0, translate }, {}], { duration: opts.ms ?? 200, easing: OUT });
  }, [key]);
}

/**
 * Rows of a list close the gap when one goes and make room when one comes. `still` is anything that means "the list
 * itself moved" (scrolling, another folder): then the rows just are where they are.
 */
export function useGlide(rows: { id: string; y: number }[], still: string) {
  const last = useRef({ still, at: new Map<string, number>() });
  useLayoutEffect(() => {
    const was = last.current, at = new Map(rows.map(r => [r.id, r.y]));
    last.current = { still, at };
    if (was.still !== still || !was.at.size || !on()) return;
    for (const [id, y] of at) {
      const from = was.at.get(id);
      if (from === y || (from !== undefined && Math.abs(from - y) > innerHeight)) continue;
      document.getElementById(id)?.animate(from === undefined ? [{ opacity: 0 }, {}] : [{ translate: `0 ${from - y}px` }, { translate: '0 0' }], { duration: 200, easing: OUT });
    }
  });
}

/** Cross-fade the whole window between two looks, such as themes. The change itself always happens, animated or not. */
export function crossFade(change: () => void) {
  if (!on()) { change(); return; }
  const t = document.startViewTransition(change);
  t.ready.catch(() => {}); t.finished.catch(() => {});
}
