// The Python side of the browser build. scripts/build_static.py copies this
// file into the site, and the page (pyCall in static/app.js) starts it as a
// module worker, so Python never holds up the page.
//
// It starts Pyodide (Python made to run in a browser), unpacks app.zip - the
// same app.py, resolver.py and tables the local app uses - and runs
// app.main(). After that every /api/... call the page makes is handed to
// Python and its answer sent back. Nothing here knows about any one route.

const T0 = performance.now();
const marks = {};               // how many ms after T0 each step was done
const mark = name => { marks[name] = Math.round(performance.now() - T0); };
const log = [];                 // what Python printed while starting
let handle = null;              // Python's app.app.handle
let ready = null;               // settles when Python is up

async function start(cfg) {
  // The bundle downloads while Pyodide starts.
  const bundle = fetch(cfg.bundle).then(r => {
    if (!r.ok) throw new Error('app.zip: HTTP ' + r.status);
    return r.arrayBuffer();
  }).then(buf => { mark('bundle'); return buf; });
  bundle.catch(() => {});       // reported below, where it is awaited
  const { loadPyodide } = await import(cfg.pyodide + 'pyodide.mjs');
  mark('loader');
  const py = await loadPyodide({ indexURL: cfg.pyodide,
                                 stdout: line => log.push(line),
                                 stderr: line => log.push(line) });
  mark('python');
  py.unpackArchive(await bundle, 'zip', { extractDir: '/app' });
  // Your collections, as the page last stored them (see pyCall).
  if (typeof cfg.collections === 'string')
    py.FS.writeFile('/app/collections.json', cfg.collections);
  mark('unpacked');
  py.runPython(`
import os, sys
os.chdir('/app')
sys.path.insert(0, '/app')
import app
app.main()
`);
  handle = py.pyimport('app').app.handle;
  mark('ready');
}

// The files this worker downloaded, with their size over the wire.
function downloads() {
  return performance.getEntriesByType('resource').map(r => ({
    url: r.name, wire: r.transferSize, packed: r.encodedBodySize,
    full: r.decodedBodySize, ms: Math.round(r.duration) }));
}

self.onmessage = async e => {
  const m = e.data;
  if (m.type === 'init') {
    ready = start(m);
    try {
      await ready;
      self.postMessage({ type: 'ready', marks, log, downloads: downloads() });
    } catch (err) {
      self.postMessage({ type: 'failed', error: String((err && err.message) || err), log });
    }
    return;
  }
  try {
    await ready;
    const out = handle(m.method, m.url, m.body, m.contentType);
    const [status, text] = out.toJs();
    out.destroy();
    self.postMessage({ type: 'answer', id: m.id, status, text });
  } catch (err) {
    self.postMessage({ type: 'answer', id: m.id,
                       failed: String((err && err.message) || err) });
  }
};
