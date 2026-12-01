import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import "./sliding-rows.css";

/** Animate intrinsic row height, including nested groups that resize while opening. */
export function SlidingRows({ expanded, children }: { expanded: boolean; children: ReactNode | (() => ReactNode) }) {
  const root = useRef<HTMLDivElement>(null);
  const [retained, setRetained] = useState(expanded);
  useLayoutEffect(() => {
    if (expanded) {
      setRetained(true);
      return;
    }
    if (!retained) return;
    const [closing] = root.current?.getAnimations?.() ?? [];
    if (!closing) {
      setRetained(false);
      return;
    }
    let current = true;
    const release = () => { if (current) setRetained(false); };
    void closing.finished.then(release, release);
    return () => { current = false; };
  }, [expanded, retained]);

  return (
    <div ref={root} className="sliding-rows" data-expanded={expanded} aria-hidden={!expanded || undefined} inert={!expanded}>
      <div className="sliding-rows__inner">
        {(expanded || retained) && (typeof children === "function" ? children() : children)}
      </div>
    </div>
  );
}
