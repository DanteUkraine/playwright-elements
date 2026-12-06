// No test metadata: a plain side-effect module the HTML entry loads twice
// (page-relative src and an entity-encoded root src decode to the same file).
document.documentElement.dataset.side = 'loaded';
