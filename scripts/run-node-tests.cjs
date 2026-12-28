#!/usr/bin/env node
/**
 * Runs both *.test.cjs and the repository's bun:test-style *.test.ts suites on
 * plain Node.js (no Bun runtime required).
 *
 * - *.test.ts files are transpiled with TypeScript into tests/.generated/ so that
 *   relative imports (../webview/...) and node_modules (happy-dom) resolve normally.
 * - `bun:test` maps to `node:test` plus a matcher adapter (including
 *   `.rejects` / `.resolves` and `.not`).
 *
 * Usage:
 *   node scripts/run-node-tests.cjs [test-file-or-dir ...]
 */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');
const nodeTest = require('node:test');
const ts = require('typescript');

const root = path.resolve(__dirname, '..');

function deepEqual(a, b) {
  try {
    assert.deepStrictEqual(a, b);
    return true;
  } catch {
    return false;
  }
}

function makeMatchers(actual, negate = false) {
  const check = (ok, message) => {
    if (negate ? ok : !ok) throw new assert.AssertionError({ message });
  };
  const obj = {
    get not() {
      return makeMatchers(actual, !negate);
    },
    toBe(expected) {
      check(Object.is(actual, expected), `Expected ${JSON.stringify(actual)} ${negate ? 'not ' : ''}to be ${JSON.stringify(expected)}`);
    },
    toEqual(expected) {
      check(deepEqual(actual, expected), `Expected ${JSON.stringify(actual)} ${negate ? 'not ' : ''}to equal ${JSON.stringify(expected)}`);
    },
    toStrictEqual(expected) {
      check(deepEqual(actual, expected), `Expected ${JSON.stringify(actual)} ${negate ? 'not ' : ''}to equal ${JSON.stringify(expected)}`);
    },
    toBeNull() {
      check(actual === null, `Expected ${actual} ${negate ? 'not ' : ''}to be null`);
    },
    toBeUndefined() {
      check(actual === undefined, `Expected ${actual} ${negate ? 'not ' : ''}to be undefined`);
    },
    toBeDefined() {
      check(actual !== undefined, `Expected value ${negate ? 'not ' : ''}to be defined`);
    },
    toBeTruthy() {
      check(Boolean(actual), `Expected ${JSON.stringify(actual)} ${negate ? 'not ' : ''}to be truthy`);
    },
    toBeFalsy() {
      check(!actual, `Expected ${JSON.stringify(actual)} ${negate ? 'not ' : ''}to be falsy`);
    },
    toContain(item) {
      const has = typeof actual === 'string'
        ? actual.includes(item)
        : Array.isArray(actual) || (actual && typeof actual.includes === 'function')
          ? actual.includes(item)
          : false;
      check(has, `Expected ${JSON.stringify(actual)} ${negate ? 'not ' : ''}to contain ${JSON.stringify(item)}`);
    },
    toContainEqual(item) {
      const has = Array.isArray(actual) && actual.some((x) => deepEqual(x, item));
      check(has, `Expected array ${negate ? 'not ' : ''}to contain equal item`);
    },
    toHaveLength(len) {
      check(actual != null && actual.length === len, `Expected length ${actual && actual.length} ${negate ? 'not ' : ''}to be ${len}`);
    },
    toHaveProperty(prop) {
      const val = String(prop).split('.').reduce((o, k) => (o == null ? undefined : o[k]), actual);
      check(val !== undefined, `Expected value ${negate ? 'not ' : ''}to have property ${prop}`);
    },
    toBeGreaterThan(n) {
      check(actual > n, `Expected ${actual} ${negate ? 'not ' : ''}to be > ${n}`);
    },
    toBeGreaterThanOrEqual(n) {
      check(actual >= n, `Expected ${actual} ${negate ? 'not ' : ''}to be >= ${n}`);
    },
    toBeLessThan(n) {
      check(actual < n, `Expected ${actual} ${negate ? 'not ' : ''}to be < ${n}`);
    },
    toBeLessThanOrEqual(n) {
      check(actual <= n, `Expected ${actual} ${negate ? 'not ' : ''}to be <= ${n}`);
    },
    toBeCloseTo(n, digits = 2) {
      check(Math.abs(actual - n) < Math.pow(10, -digits) / 2, `Expected ${actual} ${negate ? 'not ' : ''}to be close to ${n}`);
    },
    toMatch(re) {
      check((re instanceof RegExp ? re : new RegExp(re)).test(String(actual)), `Expected ${JSON.stringify(actual)} ${negate ? 'not ' : ''}to match ${re}`);
    },
    toThrow(pattern) {
      let threw = false;
      let err = null;
      try {
        actual();
      } catch (e) {
        threw = true;
        err = e;
      }
      let ok = threw;
      if (threw && pattern) ok = (pattern instanceof RegExp ? pattern : new RegExp(pattern)).test(String((err && err.message) || err));
      check(ok, `Expected function ${negate ? 'not ' : ''}to throw${pattern ? ' matching ' + pattern : ''}; got ${err}`);
    },
    toBeInstanceOf(cls) {
      check(actual instanceof cls, `Expected value ${negate ? 'not ' : ''}to be instance of ${cls && cls.name}`);
    },
  };

  const wrapAsync = (isReject) => ({
    async toThrow(pattern) {
      let threw = false;
      let err = null;
      try {
        await actual;
      } catch (e) {
        threw = true;
        err = e;
      }
      let ok = isReject ? threw : !threw;
      if (threw && pattern) ok = (pattern instanceof RegExp ? pattern : new RegExp(pattern)).test(String((err && err.message) || err));
      check(ok, `Expected promise ${isReject ? 'to reject' : 'not to reject'}${pattern ? ' with ' + pattern : ''}; got ${isReject ? (err && err.message) || err : 'resolved'}`);
    },
    async toBe(expected) {
      if (isReject) {
        let err = null;
        try { await actual; } catch (e) { err = e; }
        check(err === expected, `Expected rejection to be ${expected}, got ${err}`);
      } else {
        const val = await actual;
        check(Object.is(val, expected), `Expected resolved value to be ${expected}, got ${val}`);
      }
    },
  });

  Object.defineProperty(obj, 'rejects', { get: () => wrapAsync(true) });
  Object.defineProperty(obj, 'resolves', { get: () => wrapAsync(false) });
  return obj;
}

function installHooks() {
  const bunTestShim = {
    test: nodeTest.test,
    it: nodeTest.test,
    describe: nodeTest.describe,
    suite: nodeTest.suite,
    before: nodeTest.before,
    after: nodeTest.after,
    beforeEach: nodeTest.beforeEach,
    afterEach: nodeTest.afterEach,
    expect: (actual) => makeMatchers(actual, false),
  };

  const origResolve = Module._resolveFilename;
  if (!Module.__haijingBunResolve) {
    Module.__haijingBunResolve = true;
    Module._resolveFilename = function patchedResolve(request, parent, isMain, options) {
      if (request === 'bun:test') return 'bun:test';
      // Files inside tests/.generated/ are one extra directory below tests/
      if (parent && parent.filename) {
        const norm = parent.filename.replace(/\\/g, '/');
        if (norm.includes('/tests/.generated/') && (request.startsWith('./') || request.startsWith('../'))) {
          const fromTests = path.resolve(path.dirname(parent.filename), '..', request);
          for (const cand of [fromTests, fromTests + '.ts', fromTests + '.cjs', fromTests + '.js', path.join(fromTests, 'index.ts')]) {
            if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
              return origResolve.call(this, cand, parent, isMain, options);
            }
          }
        }
      }
      return origResolve.call(this, request, parent, isMain, options);
    };
  }

  const origLoad = Module._load;
  if (!Module.__haijingBunShimLoaded) {
    Module.__haijingBunShimLoaded = true;
    Module._load = function patchedLoad(request, parent, isMain) {
      if (request === 'bun:test') return bunTestShim;
      return origLoad.call(this, request, parent, isMain);
    };
  }

  if (!Module.__haijingTsExt) {
    Module.__haijingTsExt = true;
    require.extensions['.ts'] = function loadTs(mod, filename) {
      const source = fs.readFileSync(filename, 'utf8');
      const js = ts.transpileModule(source, {
        fileName: filename,
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2022,
          esModuleInterop: true,
          importHelpers: false,
          moduleResolution: ts.ModuleResolutionKind.Node10,
        },
      }).outputText;
      mod._compile(js, filename);
    };
  }
}

installHooks();

if (require.main === module) {
  const { spawnSync } = require('node:child_process');
  const genDir = path.join(root, 'tests', '.generated');

  const collectFiles = (targets) => {
    const out = [];
    for (const t of targets) {
      const abs = path.resolve(root, t);
      if (!fs.existsSync(abs)) {
        console.error(`Test target not found: ${abs}`);
        process.exit(2);
      }
      const stat = fs.statSync(abs);
      if (stat.isDirectory()) {
        for (const name of fs.readdirSync(abs).sort()) {
          if (/\.test\.(cjs|mjs|ts)$/.test(name)) out.push(path.join(abs, name));
        }
      } else {
        out.push(abs);
      }
    }
    return out;
  };

  const targets = process.argv.slice(2);
  const files = collectFiles(targets.length ? targets : [path.join(root, 'tests')]);

  fs.mkdirSync(genDir, { recursive: true });
  const runList = files.map((file) => {
    if (!file.endsWith('.ts')) return file;
    const { pathToFileURL } = require('node:url');
    const raw = fs.readFileSync(file, 'utf8');
    const source = raw
      .replace(/import\.meta\.url/g, JSON.stringify(pathToFileURL(file).href))
      .replace(/import\.meta\.dir/g, JSON.stringify(path.dirname(file)));
    const js = ts.transpileModule(source, {
      fileName: file,
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        esModuleInterop: true,
        moduleResolution: ts.ModuleResolutionKind.Node10,
      },
    }).outputText;
    const out = path.join(genDir, path.basename(file, '.ts') + '.test.cjs');
    fs.writeFileSync(out, js, 'utf8');
    return out;
  });

  let status = 1;
  try {
    const res = spawnSync(process.execPath, ['--test', '--require', __filename, ...runList], {
      cwd: root,
      stdio: 'inherit',
      env: { ...process.env },
    });
    status = res.status === null ? 1 : res.status;
  } finally {
    try {
      fs.rmSync(genDir, { recursive: true, force: true });
    } catch {
      // best-effort cleanup
    }
  }
  process.exitCode = status;
}
