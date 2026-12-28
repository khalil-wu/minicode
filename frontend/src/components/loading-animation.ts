type VisibilityOwner = {
  observer: IntersectionObserver;
  targets: Map<Element, (visible: boolean) => void>;
};

const visibilityOwners = new WeakMap<Document, VisibilityOwner>();
const playStateProperty = "--decorative-animation-play-state";

function observeAnimationVisibility(element: HTMLElement, onChange: (visible: boolean) => void) {
  if (typeof IntersectionObserver === "undefined") {
    onChange(true);
    return;
  }
  const document = element.ownerDocument;
  let owner = visibilityOwners.get(document);
  if (!owner) {
    const targets = new Map<Element, (visible: boolean) => void>();
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) targets.get(entry.target)?.(entry.isIntersecting);
    });
    owner = { observer, targets };
    visibilityOwners.set(document, owner);
  }
  const update = (visible: boolean) => {
    if (visible) element.style.removeProperty(playStateProperty);
    else element.style.setProperty(playStateProperty, "paused");
    onChange(visible);
  };
  update(false);
  owner.targets.set(element, update);
  owner.observer.observe(element);
  return () => {
    owner.targets.delete(element);
    owner.observer.unobserve(element);
    element.style.removeProperty(playStateProperty);
    if (owner.targets.size === 0) {
      owner.observer.disconnect();
      visibilityOwners.delete(document);
    }
  };
}

/** Pauses decorative CSS animations when offscreen or while the document is hidden. */
export function observeDecorativeAnimation(element: HTMLElement): () => void {
  const doc = element.ownerDocument;
  let intersecting = typeof IntersectionObserver === "undefined";
  const sync = () => {
    if (intersecting && !doc.hidden) element.style.removeProperty(playStateProperty);
    else element.style.setProperty(playStateProperty, "paused");
  };
  const stopObserving = observeAnimationVisibility(element, next => {
    intersecting = next;
    sync();
  });
  sync();
  doc.addEventListener("visibilitychange", sync);
  return () => {
    stopObserving?.();
    doc.removeEventListener("visibilitychange", sync);
    element.style.removeProperty(playStateProperty);
  };
}

/** Native RNul default branch: visible running spinners share the document timeline. */
export function synchronizeVisibleSpin(element: HTMLElement) {
  const document = element.ownerDocument;
  let visible = false;
  const canSynchronize = () => visible && element.isConnected && !document.hidden;
  const synchronize = () => {
    if (!canSynchronize()) return;
    queueMicrotask(() => {
      if (!canSynchronize()) return;
      const spin = element.getAnimations?.().find((animation): animation is CSSAnimation =>
        animation instanceof CSSAnimation && animation.animationName === "spin");
      if (spin?.playState === "running") {
        void spin.ready.then(() => {
          if (canSynchronize() && !spin.pending && spin.playState === "running") spin.startTime = 0;
        }, () => {
          // RNul leaves a cancelled pending CSS animation unsynchronized.
        });
      }
    });
  };
  const start = (event: AnimationEvent) => {
    if (event.target === element && event.animationName === "spin") synchronize();
  };
  const stopObserving = observeAnimationVisibility(element, next => {
    visible = next;
    synchronize();
  });
  document.addEventListener("visibilitychange", synchronize);
  element.addEventListener("animationstart", start);
  return () => {
    visible = false;
    stopObserving?.();
    document.removeEventListener("visibilitychange", synchronize);
    element.removeEventListener("animationstart", start);
  };
}
