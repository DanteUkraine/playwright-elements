export function install(instance: object, mark: () => void): void {
  Object.defineProperty(instance, 'id', {
    get() {
      mark();
      return 'w1';
    },
  });
}
