// A project loader that compiles TypeScript to JavaScript, which its rule then names `*.js`.
const ts = require('typescript');

module.exports = function compileLoader(source) {
  return ts.transpileModule(source, { compilerOptions: { jsx: ts.JsxEmit.Preserve, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
};
