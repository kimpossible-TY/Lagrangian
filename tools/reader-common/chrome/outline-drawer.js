const clamp = (value, low, high) => Math.max(low, Math.min(high, value));

export function springState(from, to, velocity, seconds) {
  // Locally tuned critical damping, in CSS pixels and seconds.
  const frequency = 30;
  const displacement = from - to;
  const coefficient = velocity + frequency * displacement;
  const decay = Math.exp(-frequency * seconds);
  return {
    position: to + (displacement + coefficient * seconds) * decay,
    velocity: (velocity - frequency * coefficient * seconds) * decay,
  };
}

// A small anticipation before outside-tap dismissal; gestures keep their momentum.
export function drawerMotionState(motion, seconds) {
  const { from, to, velocity, playful } = motion;
  if (!playful) return springState(from, to, velocity, seconds);
  const anticipation = 0.08;
  if (seconds < anticipation) {
    const phase = (Math.PI * seconds) / anticipation;
    return {
      position: from + 4 * (1 - Math.cos(phase)),
      velocity: ((4 * Math.PI) / anticipation) * Math.sin(phase),
    };
  }
  return springState(from + 8, to, 0, seconds - anticipation);
}

export class OutlineDrawer {
  constructor(
    dialog,
    trigger,
    {
      reducedMotion = matchMedia("(prefers-reduced-motion: reduce)"),
      beforeOpen = () => {},
      onVisible = () => {},
    } = {},
  ) {
    this.dialog = dialog;
    this.trigger = trigger;
    this.panel = dialog.querySelector(".reader-drawer-panel");
    this.scrim = dialog.querySelector(".reader-drawer-scrim");
    // Keep presentation alive without relying on a closed dialog's display/overlay
    // transitions. This also previews a swipe without native dialog autofocus.
    this.visual = document.createElement("div");
    this.visual.className = "reader-navigation-visual";
    this.visual.hidden = true;
    this.visual.inert = true;
    this.visual.setAttribute("aria-hidden", "true");
    document.body.append(this.visual);
    this.reduced = reducedMotion;
    this.beforeOpen = beforeOpen;
    this.onVisible = onVisible;
    this.travel = Math.min(352, document.documentElement.clientWidth - 32) + 40;
    this.position = -this.travel;
    this.target = false;
    this.sequence = 0;
    trigger.addEventListener("click", () => (this.target ? this.close() : this.open()));
    dialog.querySelector("#reader-navigation-close").addEventListener("click", () => this.close());
    dialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      this.close();
    });
    dialog.addEventListener("click", (event) => {
      if (event.target === dialog) this.settle(false, undefined, true);
    });
    dialog.addEventListener("close", () => {
      if (!dialog.open) trigger.setAttribute("aria-expanded", "false");
    });
    this.reduced.addEventListener("change", () => {
      this.stop();
      this.paint(this.target ? 0 : -this.travel);
      if (!this.target) this.hideVisual();
    });
    let viewportWidth = document.documentElement.clientWidth;
    window.addEventListener("resize", () => {
      const nextWidth = document.documentElement.clientWidth;
      const widthChanged = nextWidth !== viewportWidth;
      viewportWidth = nextWidth;
      if (!widthChanged || (!dialog.open && this.visual.hidden)) return;
      this.stop();
      this.travel = this.measureTravel();
      this.paint(this.target ? 0 : -this.travel);
      if (!this.target) this.hideVisual();
    });
  }

  measureTravel() {
    // Clear the floating inset and shadow as well as the capsule itself.
    return this.panel.offsetWidth + Math.max(0, this.panel.offsetLeft) + 24;
  }

  paint(position) {
    this.position = clamp(position, -this.travel, 8);
    this.panel.style.transform = `translateX(${this.position}px)`;
    this.scrim.style.opacity = clamp(1 + this.position / this.travel, 0, 1);
  }

  stop() {
    let velocity = 0;
    if (this.motion) {
      const state = drawerMotionState(
        this.motion,
        Math.max(0, Number(this.animation.currentTime) || 0) / 1000,
      );
      this.paint(state.position);
      velocity = state.velocity;
      this.animation.cancel();
      this.scrimAnimation.cancel();
      this.motion = null;
    }
    this.sequence++;
    return velocity;
  }

  hideVisual() {
    this.visual.hidden = true;
    this.dialog.append(this.scrim, this.panel);
  }

  prepare(modal) {
    const readingX = window.scrollX;
    const readingY = window.scrollY;
    const wasHidden = !this.dialog.open && this.visual.hidden;
    if (modal) {
      this.hideVisual();
      if (!this.dialog.open) this.dialog.showModal();
    } else {
      this.visual.append(this.scrim, this.panel);
      this.visual.hidden = false;
    }
    this.dialog.toggleAttribute("data-modal", modal);
    const oldTravel = this.travel;
    this.travel = this.measureTravel();
    if (wasHidden && !this.motion && this.position <= -oldTravel) this.paint(-this.travel);
    this.trigger.setAttribute("aria-expanded", String(modal));
    if (window.scrollX !== readingX || window.scrollY !== readingY)
      window.scrollTo(readingX, readingY);
    if (modal) this.beforeOpen();
    // Announces both a modal open and the swipe preview, whose scrim would
    // otherwise cover a still-hidden toolbar.
    this.onVisible();
  }

  settle(open, velocity, playful = false) {
    const inherited = this.stop();
    this.target = open;
    if (open) this.prepare(true);
    else {
      this.dialog.close();
      this.visual.append(this.scrim, this.panel);
      this.visual.hidden = false;
      this.dialog.removeAttribute("data-modal");
      this.trigger.setAttribute("aria-expanded", "false");
    }
    const to = open ? 0 : -this.travel;
    if (this.reduced.matches || !this.panel.animate) {
      this.paint(to);
      if (!open) this.hideVisual();
      return;
    }
    const from = this.position;
    const speed = velocity ?? inherited;
    // Anticipate only from rest; interrupting an entry preserves its velocity.
    playful = playful && Math.abs(from) < 0.5 && Math.abs(speed) < 10;
    const duration = playful ? 400 : 320;
    const motion = { from, to, velocity: speed, playful };
    const frames = [],
      scrim = [];
    for (let frame = 0; frame <= 40; frame++) {
      const offset = frame / 40;
      const position =
        frame === 40
          ? to
          : clamp(drawerMotionState(motion, (offset * duration) / 1000).position, -this.travel, 8);
      frames.push({ transform: `translateX(${position}px)`, offset });
      scrim.push({ opacity: clamp(1 + position / this.travel, 0, 1), offset });
    }
    const sequence = this.sequence;
    this.motion = motion;
    const timing = { duration, easing: "linear", fill: "forwards" };
    this.animation = this.panel.animate(frames, timing);
    this.scrimAnimation = this.scrim.animate(scrim, timing);
    this.animation.onfinish = () => {
      if (sequence !== this.sequence) return;
      this.paint(to);
      this.animation.cancel();
      this.scrimAnimation.cancel();
      this.motion = null;
      if (!this.target) this.hideVisual();
    };
  }

  open() {
    this.settle(true);
  }
  close() {
    this.settle(false);
  }

  beginDrag() {
    this.stop();
    if (!this.dialog.open) this.prepare(false);
    this.grab = this.position;
    return { width: this.travel, offset: this.grab };
  }

  drag(delta) {
    if (!this.reduced.matches) this.paint(this.grab + delta);
  }
}
