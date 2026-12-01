const assert = require('node:assert/strict')
const path = require('node:path')
const { test } = require('node:test')
const { buildSync } = require('esbuild')

// Only the overlay's direct children and text measurement are needed here.
class Element {
  constructor() {
    this.children = []
    this.className = ''
    this.isConnected = true
    this.scrollHeight = 20
    this.ownerDocument = document
    this.style = {
      setProperty(name, value) { this[name] = value },
      removeProperty(name) { delete this[name] },
    }
    this.classList = {
      add: name => { this.className += ` ${name}` },
      remove: name => { this.className = this.className.split(' ').filter(value => value !== name).join(' ') },
    }
  }
  appendChild(child) { child.parent = this; this.children.push(child) }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter(child => child !== this) }
  querySelector(selector) { return this.children.find(child => child.className.split(' ').includes(selector.slice(1))) ?? null }
}
const document = { createElement: () => new Element() }
const code = buildSync({
  entryPoints: [path.join(__dirname, '../src/canvas-extensions/overview-mode-canvas-extension.ts')],
  bundle: true, platform: 'node', format: 'cjs', write: false,
}).outputFiles[0].text
const loaded = { exports: {} }
new Function('module', 'exports', 'activeDocument', code)(loaded, loaded.exports, document)
const Overview = loaded.exports.default

function fixture(initial, options = {}) {
  let data = { id: 'card', width: 300, height: 160, ...initial }
  const listeners = new Map(), reads = []
  const settings = {
    overviewModeFeatureEnabled: true, overviewModeZoomThreshold: 0.4,
    overviewModeFileNodeTitle: options.mode ?? 'filename', overviewModeMaxFontSize: 64,
  }
  const workspace = {
    on(name, callback) { listeners.set(name, callback) },
    trigger(name, ...args) { listeners.get(name)?.(...args) },
  }
  const canvas = { wrapperEl: new Element(), nodes: new Map(), tZoom: -2 }
  const node = { id: data.id, canvas, width: data.width, height: data.height,
    nodeEl: new Element(), getData: () => ({ ...data }) }
  const syncFile = () => {
    node.file = options.mounted === false || !data.file ? undefined : {
      path: data.file, basename: path.basename(data.file, path.extname(data.file)),
      extension: path.extname(data.file).slice(1),
    }
  }
  syncFile()
  node.nodeEl.isConnected = options.mounted !== false
  canvas.nodes.set(node.id, node)
  const extension = new Overview({
    settings: { getSetting: name => settings[name] }, registerEvent() {}, register() {},
    app: { workspace, vault: { cachedRead(file) {
      reads.push(file.path)
      return options.read ? options.read(file) : Promise.resolve('---\ntags: sample\n---\n\n# Document heading\nBody')
    } } },
  })
  extension.activeCanvases.add(canvas.wrapperEl)
  return {
    extension, node, canvas, workspace, reads,
    async change(next) {
      data = { ...data, ...next }
      syncFile()
      workspace.trigger('canvas-enhance:node-changed', canvas, node)
      await Promise.resolve()
      await Promise.resolve()
    },
    overlay: () => node.nodeEl.querySelector('.ce-overview-overlay'),
  }
}

function deferred() {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

test('image file cards never get overview titles, including uppercase paths before mounting', async () => {
  for (const extension of ['avif', 'bmp', 'gif', 'jpeg', 'jpg', 'png', 'svg', 'webp']) {
    for (const suffix of [extension, extension.toUpperCase()]) for (const mounted of [true, false]) {
      for (const mode of ['filename', 'first-line']) {
        const f = fixture({ type: 'file', file: `images/Example.${suffix}` }, { mounted, mode })
        assert.equal(await f.extension.getTitle(f.node), null, `${suffix}, mounted=${mounted}, ${mode}`)
        await f.extension.updateNodeOverlay(f.node)
        assert.equal(f.overlay(), null)
        assert.deepEqual(f.reads, [])
      }
    }
  }
})

test('replacing a file card with an image removes its existing overview overlay', async () => {
  const f = fixture({ type: 'file', file: 'Reference.pdf' })
  await f.extension.updateNodeOverlay(f.node)
  assert.equal(f.overlay().querySelector('.ce-overview-text').textContent, 'Reference')
  await f.change({ file: 'images/Photo.PNG' })
  assert.equal(f.overlay(), null)
  assert.equal(await f.extension.getTitle(f.node), null)
})

test('a delayed Markdown read cannot cover a replacement image or poison its title cache', async () => {
  const pending = deferred()
  const f = fixture({ type: 'file', file: 'Old.md' }, { mode: 'first-line', read: () => pending.promise })
  const updating = f.extension.updateNodeOverlay(f.node)
  assert.deepEqual(f.reads, ['Old.md'])
  await f.change({ file: 'New.webp' })
  assert.equal(f.overlay(), null)
  pending.resolve('# Stale Markdown title')
  await updating
  assert.equal(f.overlay(), null)
  assert.equal(await f.extension.getTitle(f.node), null, 'a stale read must not replace the current cached title')
})

test('concurrent overview updates share one Markdown read and create one overlay', async () => {
  const pending = deferred()
  const f = fixture({ type: 'file', file: 'Document.md' }, { mode: 'first-line', read: () => pending.promise })
  const updates = Array.from({ length: 3 }, () => f.extension.updateNodeOverlay(f.node))
  assert.deepEqual(f.reads, ['Document.md'])
  pending.resolve('# Shared title')
  await Promise.all(updates)
  assert.equal(f.node.nodeEl.children.length, 1)
  assert.equal(f.overlay().querySelector('.ce-overview-text').textContent, 'Shared title')
  await f.extension.updateNodeOverlay(f.node)
  assert.deepEqual(f.reads, ['Document.md'], 'settled titles should remain cached too')
})

test('text card headers, headings and first-line fallback retain their overview titles', async () => {
  const f = fixture({ type: 'text', text: 'Intro\n# Body heading', cardContent: { header: ' Card header ' } })
  await f.extension.updateNodeOverlay(f.node)
  assert.equal(f.overlay().querySelector('.ce-overview-text').textContent, 'Card header')
  await f.change({ cardContent: { header: '' } })
  assert.equal(f.overlay().querySelector('.ce-overview-text').textContent, 'Body heading')
  await f.change({ text: '---\ntags: sample\n---\n\nFirst visible line\nBody' })
  assert.equal(f.overlay().querySelector('.ce-overview-text').textContent, 'First visible line')
})

test('Markdown filename and first-line modes and non-image file titles remain unchanged', async () => {
  for (const [file, mode, expected, readCount] of [
    ['notes/Document.md', 'filename', 'Document', 0],
    ['notes/Document.md', 'first-line', 'Document heading', 1],
    ['Reference.pdf', 'filename', 'Reference', 0],
    ['Reference.pdf', 'first-line', 'Reference', 0],
  ]) {
    const f = fixture({ type: 'file', file }, { mode })
    await f.extension.updateNodeOverlay(f.node)
    assert.equal(f.overlay().querySelector('.ce-overview-text').textContent, expected)
    assert.equal(await f.extension.getTitle(f.node), expected)
    assert.equal(f.reads.length, readCount, 'the current title should stay cached')
  }
})

test('a delayed title cannot revive an overlay after leaving overview, closing the canvas or removing its node', async () => {
  for (const stop of [
    f => { f.canvas.tZoom = 0; f.extension.update(f.canvas) },
    f => { f.workspace.trigger('canvas-enhance:canvas-view-unloaded:before', { canvas: f.canvas }) },
    f => { f.canvas.nodes.delete(f.node.id); f.workspace.trigger('canvas-enhance:node-removed', f.canvas, f.node) },
    f => { f.canvas.nodes.set(f.node.id, { ...f.node, nodeEl: new Element() }) },
  ]) {
    const pending = deferred()
    const f = fixture({ type: 'file', file: 'Document.md' }, { mode: 'first-line', read: () => pending.promise })
    const updating = f.extension.updateNodeOverlay(f.node)
    stop(f)
    pending.resolve('# Finished after removal')
    await updating
    assert.equal(f.overlay(), null)
  }
})
