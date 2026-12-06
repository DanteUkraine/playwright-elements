// The accessor installer lives in a NEIGHBOURING MODULE; `install(this)` must
// resolve to this body to count as an effectful constructor.
export function install(instance: object, mark: () => void): void {
  Object.defineProperty(instance, 'id', {
    get() {
      mark();
      return 'w1';
    },
  });
}
