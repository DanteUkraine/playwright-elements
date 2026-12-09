// Outside tsconfig include (include: ["src"]); Vite still bundles it
// through the HTML reference, and it leaves an observable trace.
document.documentElement.dataset.side = 'loaded';

