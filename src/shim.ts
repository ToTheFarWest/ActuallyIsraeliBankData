// @actual-app/api reads navigator.platform / navigator.userAgent when it loads. Node 21+ provides a global
// navigator (and assigning to it throws), so only fill it in on older Node versions that lack it.
if (typeof globalThis.navigator === 'undefined') {
  Object.defineProperty(globalThis, 'navigator', {
    value: { platform: 'linux', userAgent: 'node' },
    configurable: true,
    writable: true,
  });
}

export {};
