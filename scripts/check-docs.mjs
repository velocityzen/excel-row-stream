// Type-checks the TypeScript examples in the docs against the built package,
// the way a consumer's ESM module would import it.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = fileURLToPath(new URL("..", import.meta.url));
const docs = ["README.md", "UPGRADING.md"];
const FENCE = /^```(?:ts|typescript)\n([\s\S]*?)^```$/gm;

// what the examples call without defining it
const PRELUDE =
  "declare function saveOrder(values: unknown[]): Promise<void>;\n";

const examples = new Map();
for (const doc of docs) {
  const text = readFileSync(join(root, doc), "utf8");
  for (const match of text.matchAll(FENCE)) {
    // the line of the example's first line of code
    const line = text.slice(0, match.index).split("\n").length + 1;
    examples.set(join(root, ".docs", `${doc}:${line}.mts`), {
      doc,
      line,
      source: PRELUDE + match[1],
    });
  }
}

const options = {
  module: ts.ModuleKind.NodeNext,
  moduleResolution: ts.ModuleResolutionKind.NodeNext,
  target: ts.ScriptTarget.ES2022,
  strict: true,
  noEmit: true,
  skipLibCheck: true,
  types: ["node"],
};

const host = ts.createCompilerHost(options);
const { fileExists, readFile, getSourceFile } = host;
host.fileExists = (name) => examples.has(name) || fileExists(name);
host.readFile = (name) => examples.get(name)?.source ?? readFile(name);
host.getSourceFile = (name, version, ...rest) => {
  const example = examples.get(name);
  return example
    ? ts.createSourceFile(name, example.source, version)
    : getSourceFile(name, version, ...rest);
};

const program = ts.createProgram([...examples.keys()], options, host);
const diagnostics = ts.getPreEmitDiagnostics(program);

for (const diagnostic of diagnostics) {
  const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n");
  const example = diagnostic.file && examples.get(diagnostic.file.fileName);
  if (example && diagnostic.start !== undefined) {
    const { line } = diagnostic.file.getLineAndCharacterOfPosition(
      diagnostic.start,
    );
    // the prelude is the example's line 0
    console.error(`${example.doc}:${example.line + line - 1}: ${message}`);
  } else {
    console.error(message);
  }
}

if (diagnostics.length > 0) {
  process.exit(1);
}

const resolved = program
  .getSourceFiles()
  .some((file) => file.fileName.endsWith("/build/esm/index.d.ts"));
if (!resolved) {
  console.error("the examples did not load build/esm/index.d.ts");
  process.exit(1);
}

console.log(`checked ${examples.size} examples in ${docs.join(", ")}`);
