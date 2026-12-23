// A project loader under a glob of its own that matches the same modules: it runs after the adapter's too.
module.exports = function otherGlobLoader(source) {
  return source.replace("'other glob loader: not run'", "'other glob loader: ran'");
};
