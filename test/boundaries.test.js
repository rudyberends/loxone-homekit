const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');

// The layer rules of ARCHITECTURE.md, checked against the source: every import in
// src/, resolved to the file it points at.

const SRC = path.resolve(__dirname, '..', 'src');
const INTERCOM = path.join(SRC, 'intercom');
/** What the intercom may import from the rest of the package. */
const INTERCOM_MAY_IMPORT = new Set(['HomeKitHost', 'AccessoryNameRegistry'].map((name) => path.join(SRC, name)));

function sourceFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      return sourceFiles(full);
    }
    return entry.name.endsWith('.ts') ? [full] : [];
  });
}

/** Every module specifier a file imports (`import … from`, `export … from`, `import()`, `require()`). */
function specifiers(file) {
  const source = fs.readFileSync(file, 'utf8');
  const pattern = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s+)['"]([^'"]+)['"]/gm;
  return [...source.matchAll(pattern)].map((match) => match[1]);
}

/** A relative specifier as the module it names, without extension (a directory means its index). */
function resolve(file, specifier) {
  const target = path.resolve(path.dirname(file), specifier);
  if (fs.existsSync(target) && fs.statSync(target).isDirectory()) {
    return path.join(target, 'index');
  }
  return target.replace(/\.(ts|js)$/, '');
}

const inIntercom = (target) => target === INTERCOM || target.startsWith(INTERCOM + path.sep);
const relative = (file) => path.relative(SRC, file);

const imports = sourceFiles(SRC).flatMap((file) =>
  specifiers(file).map((specifier) => ({
    file,
    specifier,
    target: specifier.startsWith('.') ? resolve(file, specifier) : undefined,
  })),
);

test('the rest of the package reaches the intercom only through intercom/index', () => {
  const inbound = imports.filter(({ file, target }) => !inIntercom(file) && target && inIntercom(target));
  assert.ok(inbound.length > 0, 'expected the core to import the intercom somewhere');

  const deep = inbound.filter(({ target }) => target !== path.join(INTERCOM, 'index'));
  assert.deepEqual(deep.map(({ file, specifier }) => `${relative(file)} imports ${specifier}`), []);
});

test('the intercom imports from the rest of the package only HomeKitHost and AccessoryNameRegistry', () => {
  const outbound = imports.filter(({ file, target }) => inIntercom(file) && target && !inIntercom(target));
  assert.ok(outbound.length > 0, 'expected the intercom to import HomeKitHost somewhere');

  const forbidden = outbound.filter(({ target }) => !INTERCOM_MAY_IMPORT.has(target));
  assert.deepEqual(forbidden.map(({ file, specifier }) => `${relative(file)} imports ${specifier}`), []);
});

test('nothing in the package imports homebridge', () => {
  const homebridge = imports.filter(({ specifier }) => specifier === 'homebridge' || specifier.startsWith('homebridge/'));
  assert.deepEqual(homebridge.map(({ file }) => relative(file)), []);
});
