import "@testing-library/jest-dom/vitest";

/** jsdom has no layout: clientWidth/clientHeight read 0, so a virtualized
 *  list computes an empty window, and a real ResizeObserver never fires.
 *  Fixed, nonzero viewport extents plus an inert ResizeObserver give
 *  @tanstack/react-virtual enough geometry to mount its window. */
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
const RO = ResizeObserverStub as unknown as typeof ResizeObserver;
if (!globalThis.ResizeObserver) {
  globalThis.ResizeObserver = RO;
}
if (typeof window !== "undefined" && !window.ResizeObserver) {
  (window as unknown as { ResizeObserver: typeof ResizeObserver }).ResizeObserver = RO;
}
for (const prop of ["clientWidth", "clientHeight"] as const) {
  Object.defineProperty(HTMLElement.prototype, prop, {
    configurable: true,
    get: () => (prop === "clientWidth" ? 1024 : 800),
  });
}

// cmdk scrolls the keyboard-highlighted item into view; jsdom has neither
// layout nor scrollIntoView.
Element.prototype.scrollIntoView = () => {};
