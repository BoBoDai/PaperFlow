/**
 * Minimal runtime polyfills for macOS 13.3–14.3 WKWebView (Safari 16.4–17.3),
 * which supports Tailwind v4 CSS but lacks ES2024 `Promise.withResolvers`
 * required by `pdfjs-dist@6.x` on both the main thread and its Web Worker.
 */

type PromiseWithResolvers = <T>() => {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
};

const promiseCtor = Promise as PromiseConstructor & {
  withResolvers?: PromiseWithResolvers;
};

if (typeof promiseCtor.withResolvers !== 'function') {
  promiseCtor.withResolvers = function withResolvers<T>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };
}
