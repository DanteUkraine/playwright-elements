// An unrelated module side effect that must survive a strict build.
export const boot = (): void => {
  (globalThis as Record<string, unknown>).__booted = true;
};
