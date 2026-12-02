import { isEditableTarget } from "./shared.js";

const THRESHOLD = 64;
const MAX_PULL = 96;

function rubberBand(raw) {
  if (raw <= THRESHOLD) return Math.max(0, raw);
  return THRESHOLD + (MAX_PULL - THRESHOLD) * (1 - Math.exp(-(raw - THRESHOLD) / 120));
}

export function initPullToRefresh({ indicator, onRefresh, isEnabled = () => true }) {
  if (!indicator) return () => {};
  const ring = indicator.querySelector?.(".ptr-orbital-progress") || null;

  let pullDistance = 0;
  let refreshing = false;
  let touchStartY = null;
  let wheelAccum = 0;
  let wheelTimer = null;

  function applyVisual(distance, state) {
    const clamped = Math.max(0, Math.min(MAX_PULL, distance));
    const ratio = Math.min(1, clamped / THRESHOLD);
    indicator.dataset.state = state;
    if (indicator.style) {
      indicator.style.height = state === "idle" ? "0px" : `${Math.round(clamped)}px`;
      indicator.style.opacity = state === "idle" ? "0" : String(Math.min(1, ratio * 1.15));
    }
    if (ring?.style) {
      ring.style.strokeDashoffset = String(Math.max(0, THRESHOLD - clamped));
    }
  }

  async function triggerRefresh() {
    if (refreshing || !isEnabled()) return;
    refreshing = true;
    applyVisual(THRESHOLD * 0.78, "refreshing");
    try {
      await onRefresh();
    } finally {
      refreshing = false;
      pullDistance = 0;
      wheelAccum = 0;
      applyVisual(0, "idle");
    }
  }

  function atTop() {
    const scrollY =
      typeof window.scrollY === "number"
        ? window.scrollY
        : document.documentElement?.scrollTop || 0;
    return scrollY <= 0;
  }

  function onTouchStart(event) {
    if (refreshing || !isEnabled() || !atTop() || !event.touches?.length) {
      touchStartY = null;
      return;
    }
    clearTimeout(wheelTimer);
    wheelAccum = 0;
    pullDistance = 0;
    touchStartY = event.touches[0].clientY;
    applyVisual(0, "idle");
  }

  function onTouchMove(event) {
    if (touchStartY === null || refreshing || !isEnabled() || !event.touches?.length) return;
    if (!atTop()) {
      touchStartY = null;
      pullDistance = 0;
      applyVisual(0, "idle");
      return;
    }
    const delta = event.touches[0].clientY - touchStartY;
    if (delta <= 0) {
      pullDistance = 0;
      applyVisual(0, "idle");
      return;
    }
    pullDistance = rubberBand(delta);
    applyVisual(pullDistance, pullDistance >= THRESHOLD ? "armed" : "pulling");
  }

  function onTouchEnd() {
    if (touchStartY === null) return;
    touchStartY = null;
    if (pullDistance >= THRESHOLD) {
      triggerRefresh();
    } else {
      pullDistance = 0;
      applyVisual(0, "idle");
    }
  }

  function onTouchCancel() {
    if (touchStartY === null) return;
    touchStartY = null;
    pullDistance = 0;
    applyVisual(0, "idle");
  }

  function onWheel(event) {
    if (touchStartY !== null || refreshing || !isEnabled() || isEditableTarget(event.target)) return;
    if (!atTop() || event.deltaY >= 0) {
      if (wheelAccum > 0) {
        wheelAccum = 0;
        pullDistance = 0;
        clearTimeout(wheelTimer);
        applyVisual(0, "idle");
      }
      return;
    }
    wheelAccum = Math.min(240, wheelAccum + Math.abs(event.deltaY));
    pullDistance = rubberBand(wheelAccum);
    const armed = pullDistance >= THRESHOLD;
    applyVisual(pullDistance, armed ? "armed" : "pulling");
    clearTimeout(wheelTimer);
    wheelTimer = setTimeout(() => {
      if (pullDistance >= THRESHOLD) {
        triggerRefresh();
      } else {
        wheelAccum = 0;
        pullDistance = 0;
        applyVisual(0, "idle");
      }
    }, 140);
  }

  function onKeyDown(event) {
    if (
      (event.metaKey || event.ctrlKey) &&
      !event.shiftKey &&
      !event.altKey &&
      event.key?.toLowerCase() === "r" &&
      isEnabled() &&
      !isEditableTarget(event.target)
    ) {
      event.preventDefault();
      triggerRefresh();
    }
  }

  window.addEventListener("touchstart", onTouchStart, { passive: true });
  window.addEventListener("touchmove", onTouchMove, { passive: true });
  window.addEventListener("touchend", onTouchEnd, { passive: true });
  window.addEventListener("touchcancel", onTouchCancel, { passive: true });
  window.addEventListener("wheel", onWheel, { passive: true });
  window.addEventListener("keydown", onKeyDown);

  applyVisual(0, "idle");

  return function dispose() {
    clearTimeout(wheelTimer);
    window.removeEventListener("touchstart", onTouchStart);
    window.removeEventListener("touchmove", onTouchMove);
    window.removeEventListener("touchend", onTouchEnd);
    window.removeEventListener("touchcancel", onTouchCancel);
    window.removeEventListener("wheel", onWheel);
    window.removeEventListener("keydown", onKeyDown);
  };
}
