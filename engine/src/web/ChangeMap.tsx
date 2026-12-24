import { useEffect, useRef, useState, type RefObject } from "react";
import type { Decision } from "../types.ts";
import { STATE, pendingUnits, stopState, type Stop } from "./model.ts";
import { t } from "./i18n.ts";

type Region = { top: number; height: number };

export function ChangeMap({
  scrollRoot,
  stops,
  showReviewed = true,
  locations,
  decisions,
  current,
  disabled,
  onSelect,
}: {
  scrollRoot: RefObject<HTMLElement | null>;
  stops: Stop[];
  showReviewed?: boolean;
  locations: string[];
  decisions: Record<string, Decision>;
  current: number;
  disabled: boolean;
  onSelect: (index: number) => void;
}) {
  const rail = useRef<HTMLElement>(null),
    drag = useRef<{ pointer: number; offset: number } | null>(null),
    [regions, setRegions] = useState<Region[]>([]),
    [viewport, setViewport] = useState<Region>({ top: 0, height: 0 });
  const visible = stops
    .map((stop, index) => ({ stop, index }))
    .filter(({ stop }) => showReviewed || pendingUnits(stop, decisions).length)
    .map(({ index }) => index);
  const rendered = visible.filter((index) => Boolean(regions[index]));

  useEffect(() => {
    const root = scrollRoot.current,
      track = rail.current;
    if (!root || !track) return;
    let frame = 0,
      needsMeasure = true;
    const update = () => {
      frame = 0;
      const extent = Math.max(root.scrollHeight, 1),
        trackHeight = track.clientHeight,
        maxScroll = Math.max(0, extent - root.clientHeight),
        thumbHeight = Math.min(
          trackHeight,
          Math.max(8, (root.clientHeight / extent) * trackHeight),
        );
      setViewport({
        top: maxScroll
          ? (Math.max(0, Math.min(root.scrollTop, maxScroll)) / maxScroll) *
            (trackHeight - thumbHeight)
          : 0,
        height: thumbHeight,
      });
      if (!needsMeasure) return;
      needsMeasure = false;
      const origin = root.getBoundingClientRect().top + root.clientTop,
        next: (Region | undefined)[] = new Array(stops.length);
      for (const article of root.querySelectorAll<HTMLElement>("[data-stop]")) {
        if (article.closest("[hidden]")) continue;
        const stopIndex = Number(article.dataset.stop);
        if (!Number.isFinite(stopIndex) || stopIndex < 0 || stopIndex >= stops.length) continue;
        const box = article.getBoundingClientRect();
        if (box.width === 0 && box.height === 0) continue;
        const top = Math.max(
            0,
            ((box.top - origin + root.scrollTop) / extent) * trackHeight,
          );
        next[stopIndex] = {
          top,
          height: Math.max(
            0,
            Math.min(
              trackHeight - top,
              Math.max(4, (box.height / extent) * trackHeight),
            ),
          ),
        };
      }
      setRegions(next as Region[]);
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    const observed = new Set<Element>(),
      watch = (el: Element) => {
        if (observed.has(el)) return;
        observed.add(el);
        observer.observe(el);
      },
      unwatch = (el: Element) => {
        if (!observed.delete(el)) return;
        observer.unobserve(el);
      };
    const observer = new ResizeObserver(() => {
      needsMeasure = true;
      schedule();
    });
    watch(root);
    watch(track);
    for (const child of root.children) watch(child);
    for (const article of root.querySelectorAll("[data-stop]")) watch(article);
    // Banners and FullPaper pages mount/resize asynchronously inside #paper.
    const mutations = new MutationObserver((records) => {
      let relevant = false;
      for (const record of records) {
        if ((record.target as Element).closest?.(".pdf-text,.paper-slice,.paper-find-marks,.latex-highlight")) continue;
        if (record.type === "attributes") {
          relevant = true;
          continue;
        }
        for (const child of record.removedNodes) {
          if (!(child instanceof Element)) continue;
          unwatch(child);
          for (const article of child.querySelectorAll("[data-stop]")) unwatch(article);
          relevant = true;
        }
        for (const child of record.addedNodes) {
          if (!(child instanceof Element)) continue;
          if (child.parentElement === root || child.matches("[data-stop],.paper,.paper-page")) watch(child);
          for (const article of child.querySelectorAll("[data-stop]")) watch(article);
          relevant = true;
        }
      }
      if (!relevant) return;
      needsMeasure = true;
      schedule();
    });
    mutations.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ["hidden"] });
    root.addEventListener("scroll", schedule, { passive: true });
    schedule();
    return () => {
      observer.disconnect();
      mutations.disconnect();
      root.removeEventListener("scroll", schedule);
      cancelAnimationFrame(frame);
    };
  }, [scrollRoot, stops]);

  if (!stops.length) return null;

  function scrollAt(clientY: number, offset: number) {
    const root = scrollRoot.current,
      track = rail.current;
    if (!root || !track) return;
    const y = clientY - track.getBoundingClientRect().top - track.clientTop,
      travel = Math.max(1, track.clientHeight - viewport.height);
    root.scrollTo({
      top: ((y - offset) / travel) * (root.scrollHeight - root.clientHeight),
      behavior: "instant",
    });
  }

  return (
    <nav
      ref={rail}
      className="change-map"
      aria-label={t("Change map")}
      onPointerDown={(event) => {
        if (
          event.button !== 0 ||
          (event.target as HTMLElement).closest("button")
        )
          return;
        event.preventDefault();
        const offset = (event.target as HTMLElement).classList.contains(
          "change-map-viewport",
        )
          ? event.clientY -
            event.currentTarget.getBoundingClientRect().top -
            event.currentTarget.clientTop -
            viewport.top
          : viewport.height / 2;
        drag.current = { pointer: event.pointerId, offset };
        event.currentTarget.setPointerCapture(event.pointerId);
        scrollAt(event.clientY, offset);
      }}
      onPointerMove={(event) => {
        if (drag.current?.pointer === event.pointerId)
          scrollAt(event.clientY, drag.current.offset);
      }}
      onPointerUp={(event) => {
        if (drag.current?.pointer === event.pointerId) {
          drag.current = null;
          event.currentTarget.releasePointerCapture(event.pointerId);
        }
      }}
      onLostPointerCapture={() => {
        drag.current = null;
      }}
    >
      <div
        className="change-map-viewport"
        style={{ top: viewport.top, height: viewport.height }}
        aria-hidden="true"
      />
      {stops.map((stop, index) => {
        if (!rendered.includes(index)) return null;
        const region = regions[index];
        if (!region) return null;
        const state = stopState(stop.units, decisions),
          label = `${t("Change {n}", { n: index + 1 })} · ${t(STATE[state] ?? state).toLowerCase()} · ${locations[index]}`;
        return (
          <button
            key={stop.key}
            type="button"
            className="change-map-mark"
            data-stop-index={index}
            data-state={state}
            aria-label={label}
            aria-current={index === current ? "location" : undefined}
            tabIndex={
              index === (rendered.includes(current) ? current : rendered[0])
                ? 0
                : -1
            }
            disabled={disabled}
            style={{ top: region.top, height: region.height }}
            onClick={() => onSelect(index)}
            onKeyDown={(event) => {
              const target =
                event.key === "ArrowDown"
                  ? (rendered[rendered.indexOf(index) + 1] ?? index)
                  : event.key === "ArrowUp"
                    ? (rendered[rendered.indexOf(index) - 1] ?? index)
                    : event.key === "Home"
                      ? rendered[0]
                      : event.key === "End"
                        ? rendered.at(-1)
                        : null;
              if (target == null) return;
              event.preventDefault();
              event.stopPropagation();
              rail.current
                ?.querySelector<HTMLButtonElement>(
                  `[data-stop-index="${Math.max(0, Math.min(stops.length - 1, target))}"]`,
                )
                ?.focus();
            }}
          >
            <span className="change-map-tooltip">{label}</span>
          </button>
        );
      })}
    </nav>
  );
}
