"use client";

import { useEffect, useRef } from "react";

/**
 * The living layer behind the auth column: the brand's dot grid fading out from the middle, a soft
 * spotlight on the grid that follows the pointer, and a slow accent glow behind the form (ob.css).
 * Purely decorative and inert; the pointer is not followed with reduced motion or a touch screen.
 */
export function Aura() {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches || !window.matchMedia("(pointer: fine)").matches) return;
    let frame = 0;
    let x = 0;
    let y = 0;
    const paint = () => {
      frame = 0;
      el.style.setProperty("--mx", `${x}px`);
      el.style.setProperty("--my", `${y}px`);
      el.dataset.lit = "";
    };
    const move = (e: PointerEvent) => {
      x = e.clientX;
      y = e.clientY;
      if (!frame) frame = requestAnimationFrame(paint);
    };
    const leave = () => delete el.dataset.lit;
    window.addEventListener("pointermove", move, { passive: true });
    document.documentElement.addEventListener("pointerleave", leave);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("pointermove", move);
      document.documentElement.removeEventListener("pointerleave", leave);
    };
  }, []);

  return (
    <div ref={ref} className="sx-aura" aria-hidden="true">
      <span className="sx-glow" />
    </div>
  );
}
