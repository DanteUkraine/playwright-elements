module.exports = function projectLoader(source) {
  return `${source}\n// read by the project's own loader\n`;
};
