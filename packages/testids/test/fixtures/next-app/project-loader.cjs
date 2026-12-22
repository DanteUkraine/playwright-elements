// The project's own loader, which runs after the adapter's: the page shows that it ran.
module.exports = function projectLoader(source) {
  return source.replace("'project loader: not run'", "'project loader: ran'");
};
