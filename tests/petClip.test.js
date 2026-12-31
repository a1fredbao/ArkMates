const test = require('node:test');
const assert = require('node:assert/strict');
const { packPetCells, planPetAtlases, preparePetSlots, fitPetSpan, needsPetLayers, checkPetTarget } = require('../src/renderer/petScene');
const { petBufferExtent } = require('../src/renderer/petStage');

test('a late Spine mask expands its own cell before the cached bounds shortcut', () => {
  let attachment = null;
  const model = {
    skeleton: { slots: [{ currentGraphics: {}, getAttachment: () => attachment }] },
    getBounds: () => ({ right: 274, y: 231, width: 139, height: 165 }),
  };
  const measure = previous => petBufferExtent(model, previous, preparePetSlots(model), 360, 420, 1, 2);
  const small = measure(null);
  assert.deepEqual(small, { width: 296, height: 208 });
  attachment = { endSlot: {} };
  const full = measure(small);
  assert.deepEqual(full, { width: 360, height: 420 });
  const plan = packPetCells([{ extent: full }, { extent: small }], 2, 4096);
  assert.deepEqual(plan.cells, [{ x: 0, y: 0 }, { x: 0, y: 428 }]);
  assert.equal(plan.height, 636);
  attachment = null;
  assert.equal(measure(full), full);
  assert.deepEqual(measure(null), small);
});

test('masked pets keep the entire viewport across zoom and display resets', () => {
  const model = { getBounds() { assert.fail('mask must bypass pose trimming'); } };
  for (const dpr of [1, 1.25, 1.5, 2]) {
    const extent = petBufferExtent(model, null, true, 360, 420, dpr, dpr * 2);
    assert.deepEqual(extent, { width: 360, height: 420 });
    assert.equal(petBufferExtent(model, extent, true, 360, 420, dpr, dpr * 2), extent);
  }
});

test('active masks trim only outside all live sprite and mesh geometry', () => {
  const mesh = { x: 75, y: 210, right: 292, bottom: 370 };
  const sprite = { x: 115, y: 260, right: 249, bottom: 402 };
  const part = bounds => ({ visible: true, renderable: true, getBounds(skipUpdate) {
    assert.equal(skipUpdate, true);
    return bounds;
  } });
  const slots = [
    { getAttachment: () => ({}), currentGraphics: { renderable: false } },
    { getAttachment: () => ({}), currentSprite: part(sprite) },
    { getAttachment: () => ({}), currentMesh: part(mesh) },
    { getAttachment: () => null, currentMesh: part(null) },
    { getAttachment: () => ({}), currentSprite: { ...part(null), visible: false } },
  ];
  const model = { skeleton: { slots }, getBounds() { assert.fail('clipped aggregate bounds are unreliable'); } };
  const fit = previous => petBufferExtent(model, previous, true, 360, 516, 2, 4);
  const first = fit(null);
  assert.deepEqual(first, { left: 56, width: 256, bottom: 96, height: 232 });
  assert.equal(fit(first), first);
  mesh.bottom = 429;
  const low = fit(first);
  assert.deepEqual(low, { ...first, bottom: 64, height: 264 });
  mesh.y = NaN;
  assert.deepEqual(fit(low), { width: 360, height: 516 });
  mesh.y = 210;
  slots[1].currentSprite.filters = [{}];
  assert.deepEqual(fit(low), { width: 360, height: 516 });
  slots[1].currentSprite.filters = null;
  slots.push({ getAttachment: () => ({}) });
  assert.deepEqual(fit(low), { width: 360, height: 516 });
});

test('keep the atlas cells separated, wrap rows and reject oversized surfaces', () => {
  const wide = { extent: { width: 360, height: 420 } };
  const small = { extent: { width: 248, height: 176 } };
  const plan = packPetCells([wide, small, wide], 2, 1800);
  assert.deepEqual(plan, {
    width: 728, height: 604,
    cells: [{ x: 0, y: 0 }, { x: 0, y: 428 }, { x: 368, y: 0 }],
  });
  assert.equal(packPetCells([wide, wide], 4, 1024), null);
  assert.equal(packPetCells(Array(8).fill(wide), 4, 16384), null);
});

test('atlas plans stay in actor order and do not overlap at any supported count', () => {
  for (const scale of [2, 2.5, 3, 3.5, 4]) {
    for (let n = 2; n <= 12; n++) {
      const actors = Array.from({ length: n }, (_, i) => ({
        extent: { width: 184 + (i * 7 % 18) * 8, height: 104 + (i * 5 % 14) * 8 },
      }));
      const { cells, width, height } = packPetCells(actors, scale, 8192);
      assert.ok(width * height * scale ** 2 <= 4096 ** 2);
      for (const [i, a] of cells.entries()) {
        const e = actors[i].extent;
        assert.ok(a.x >= 0 && a.x + e.width <= width && a.y >= 0 && a.y + e.height <= height);
        for (let j = 0; j < i; j++) {
          const b = cells[j], f = actors[j].extent;
          assert.ok(a.x + e.width + 8 <= b.x || b.x + f.width + 8 <= a.x ||
            a.y + e.height + 8 <= b.y || b.y + f.height + 8 <= a.y);
        }
      }
    }
  }
});

test('mixed atlases isolate stencil without changing actor order and reject unsupported sizes', () => {
  const large = { extent: { width: 360, height: 420 }, masked: true };
  const small = { extent: { width: 152, height: 168 } };
  const last = { ...small };
  const actors = [small, large, last];
  const [plain, clips] = planPetAtlases(actors, 3, 8192, 4);
  assert.deepEqual(plain.actors, [small, last]);
  assert.equal(plain.stencil, false);
  assert.deepEqual(clips.actors, [large]);
  assert.equal(clips.stencil, true);
  assert.equal(actors[1], large);
  assert.equal(planPetAtlases([small, last], 3, 8192, 4).length, 1);
  assert.equal(planPetAtlases([large, { ...large }], 3, 8192, 4).length, 1);
  assert.deepEqual(planPetAtlases(actors, 3, 1024, 4), []);
  const oversized = Array.from({ length: 8 }, (_, i) => ({ ...large, masked: i % 2 === 0 }));
  assert.deepEqual(planPetAtlases(oversized, 4, 16384, 4), []);
});

test('a detached mesh is skipped until its slot becomes active again', () => {
  let active = true, updates = 0;
  const mesh = { visible: true, renderable: true, verticesBuffer: { update() { updates++; } } };
  const slot = { currentMesh: mesh, getAttachment: () => active ? {} : null };
  const model = { skeleton: { slots: [slot] } };
  preparePetSlots(model);
  active = false;
  preparePetSlots(model);
  assert.equal(updates, 1);
  active = true;
  preparePetSlots(model);
  assert.equal(updates, 2);
});

test('a deform changes Pixi bounds before the same frame is drawn, even with a static transform', t => {
  const { settings } = require('@pixi/settings');
  t.mock.method(settings.ADAPTER, 'createCanvas', () => ({ getContext: () => null }));
  const { SimpleMesh } = require('@pixi/mesh-extras');
  const mesh = new SimpleMesh(undefined, new Float32Array([0, 0, 10, 0, 0, 5]));
  const model = { skeleton: { slots: [{ currentMesh: mesh, getAttachment: () => ({}) }] } };
  assert.equal(mesh.getBounds().width, 10);
  for (const width of [100, 25, 310]) {
    mesh.vertices[2] = width;
    preparePetSlots(model);
    assert.equal(mesh.getBounds().width, width);
    assert.equal(mesh.autoUpdate, false);
  }
  mesh.destroy();
});

test('only an earlier HUD under a later body needs copy, including partially masked meshes', () => {
  const hud = { center: 180, bottom: 180, width: 100, height: 24 };
  const body = { x: 140, right: 220, y: 221, bottom: 400, width: 80, height: 179 };
  const mesh = { visible: true, renderable: true, getBounds: () => body };
  const slot = { currentMesh: mesh, getAttachment: () => ({}) };
  const model = { getBounds: () => body, skeleton: { slots: [slot] } };
  const back = { x: 0, bottom: 420, separate: () => false, overlayBounds: () => hud };
  const front = { ...back, x: 160, extent: { width: 360, height: 420 }, stage: { children: [model] } };
  const layers = () => needsPetLayers([back, front], 420);
  assert.equal(layers(), false);
  front.x = 0;
  assert.equal(layers(), true);
  slot.getAttachment = () => null;
  assert.equal(layers(), false);
  slot.getAttachment = () => ({});
  front.extent = { left: 136, width: 96, height: 420 };
  front.x = -110;
  assert.equal(layers(), true);
  front.x = 0;
  front.clipping = true;
  model.getBounds = () => assert.fail('never trust clipped bounds');
  assert.equal(layers(), true);
  front.bottom += 100;
  assert.equal(layers(), false);
  front.bottom -= 100;
  back.overlayBounds = () => ({ width: 0, height: 0 });
  assert.equal(layers(), true);
  back.overlayBounds = () => null;
  assert.equal(layers(), false);
  front.separate = () => true;
  assert.equal(layers(), true);
});

test('a cached clipping polygon is only active when the attachment is still present', () => {
  let attachment = null;
  const model = {
    skeleton: { slots: [{}, { currentGraphics: {}, getAttachment: () => attachment }] },
  };
  assert.equal(preparePetSlots(model), false);
  attachment = { endSlot: {} };
  assert.equal(preparePetSlots(model), true);
  attachment = null;
  assert.equal(preparePetSlots(model), false);
});

test('a cropped body still covers a HUD in the original stage coordinates', () => {
  const hud = { center: 180, bottom: 298, width: 80, height: 20 };
  const body = { x: 150, right: 210, y: 205, bottom: 226 };
  const sprite = { visible: true, renderable: true, getBounds: () => body };
  const slots = [{ currentSprite: sprite, getAttachment: () => ({}) }];
  const back = { x: 0, bottom: 516, separate: () => false, overlayBounds: () => hud };
  const front = { ...back, clipping: true, extent: { width: 360, height: 220, bottom: 96 },
    stage: { children: [{ skeleton: { slots } }] } };
  assert.equal(needsPetLayers([back, front], 516), true);
  front.bottom += 120;
  assert.equal(needsPetLayers([back, front], 516), false);
});

test('a moving group pans a compact composite on both pixel grids without a resize', () => {
  const width = 1513;
  let x, y;
  for (let frame = 0; frame < 500; frame++) {
    const left = 40.25 + 2 * frame, top = 200 - frame;
    x = fitPetSpan(left, left + 300, x, frame * 16, width);
    y = fitPetSpan(top, top + 230, y, frame * 16);
    assert.equal(x.size, 384);
    assert.equal(y.size, 256);
    assert.ok(x.start <= left && x.start + x.size >= left + 300);
    assert.ok(y.start <= top && y.start + y.size >= top + 230);
    assert.ok(Number.isInteger(x.start * 1.25) && Number.isInteger(y.start * 1.25));
  }
  const spread = fitPetSpan(-90, width + 20, x, 8000, width);
  assert.equal(spread.start, 0);
  assert.equal(spread.size, width);
  assert.equal(fitPetSpan(380, 620, spread, 8100, width), spread);
  assert.equal(fitPetSpan(0, width, spread, 8900, width), spread);
  assert.equal(fitPetSpan(380, 620, spread, 9200, width), spread);
  const settled = fitPetSpan(380, 620, spread, 10200, width);
  assert.equal(settled.size, 256);
  const edge = fitPetSpan(width - 70, width + 90, settled, 10300, width);
  assert.ok(edge.start <= width - 70 && edge.start + edge.size >= width);
});

test('changing render paths offsets the same cropped stage exactly once', () => {
  // Run the scene with real Pixi containers and intercept its drawing commands.
  const pixi = require('pixi.js');
  const noop = () => {};
  const viewport = [], scissors = [], copies = [];
  let frame, positions, separate = true, now = 0;
  const canvas = () => ({
    style: {}, addEventListener: noop, remove() { this.parentNode = null; },
    getContext() { return { canvas: this, drawImage: (_, ...args) => copies.push(args) }; },
  });
  const renderer = {
    view: canvas(), events: { setTargetElement: noop }, context: { webGLVersion: 2 },
    mask: {}, batch: { flush: noop }, renderTexture: {}, projection: { update: noop },
    gl: {
      MAX_VIEWPORT_DIMS: 1, SAMPLES: 2, STENCIL_BITS: 3, FRAMEBUFFER_COMPLETE: 4,
      getParameter(key) {
        if (key === this.MAX_VIEWPORT_DIMS) return [8192, 8192];
        if (key === this.SAMPLES) return 4;
        return key === this.STENCIL_BITS ? 8 : 8192;
      },
      checkFramebufferStatus: () => 4, enable: noop, disable: noop,
      scissor: (...args) => scissors.push(args),
    },
    framebuffer: { bind: noop, detectSamples: n => n, setViewport: (...args) => viewport.push(args) },
    resize(width, height) {
      this.view.width = width * this.resolution;
      this.view.height = height * this.resolution;
    },
    render(container) {
      if (Object.hasOwn(container, 'render')) container.render(this);
      else positions = container.children.map(sprite => [sprite.x, sprite.y]);
    },
  };
  function attach(child) { child.parentNode = this; }
  const env = {
    PIXI: { ...pixi, Renderer: function () { return renderer; } },
    renderQuality: { ...require('../src/renderer/renderQuality'), configurePixiClarity: noop },
    petBufferExtent, AbortController, clearTimeout, performance: { now: () => now },
    requestAnimationFrame(callback) { frame = callback; return 1; },
    document: { body: { prepend: attach }, createElement: canvas },
    window: { innerWidth: 1513, devicePixelRatio: 2, addEventListener: noop },
  };
  const source = require('node:fs').readFileSync(require.resolve('../src/renderer/petScene'), 'utf8');
  require('node:vm').runInNewContext(source, env);
  const scene = env.createPetScene(360, 516);
  function add(x, top) {
    const actor = scene.add({ stageWrap: { appendChild: attach }, root: { style: { top } }, separate: () => separate });
    actor.x = x;
    const sprite = { visible: true, renderable: true,
      getBounds: () => ({ x: 90, right: 260, y: 218, bottom: 398 }) };
    const model = new pixi.Container();
    model.skeleton = { slots: [
      { getAttachment: () => ({}), currentGraphics: { renderable: false } },
      { getAttachment: () => ({}), currentSprite: sprite },
    ] };
    actor.stage.addChild(model);
    actor.start();
    return actor;
  }
  const sheet = renderer.view;
  const first = add(238.25, '-200px');
  frame();
  assert.deepEqual(viewport.pop(), [-288, -384, 1440, 2064]);
  assert.equal(sheet.style.left, '72px');
  assert.equal(sheet.style.bottom, '96px');

  const second = add(452.5, '10px');
  frame();
  const actors = [first, second];
  const { cells, height } = packPetCells(actors, 4, 8192);
  assert.deepEqual(viewport, cells.map(({ x, y }) => [(x - 72) * 4, (y - 96) * 4, 1440, 2064]));
  assert.deepEqual(scissors, cells.map(({ x, y }) => [x * 4, y * 4, 832, 896]));
  assert.deepEqual(copies, cells.map(({ x, y }) => [x * 4, (height - y - 224) * 4, 832, 896, 0, 0, 832, 896]));
  assert.equal(first.copy.canvas.style.bottom, '96px');

  separate = false;
  now = 500;
  frame();
  assert.equal(sheet.style.bottom, '');
  assert.deepEqual(positions, actors.map(a => [a.x + 72 - parseFloat(sheet.style.left),
    parseFloat(a.root.style.top) + 516 - 96 - parseFloat(sheet.style.top)]));

  copies.length = 0;
  renderer.context.webGLVersion = 1;
  frame();
  assert.deepEqual(copies, actors.map(() => [288, 784, 832, 896, 0, 0, 832, 896]));
  second.stop();
  frame();
  assert.equal(sheet.style.bottom, '96px');
  assert.equal(sheet.style.top, '');
});

function target() {
  const calls = [];
  const gl = {
    SAMPLES: 1, STENCIL_BITS: 2, FRAMEBUFFER: 3, FRAMEBUFFER_COMPLETE: 4,
    samples: 4, stencilBits: 8, status: 4,
    checkFramebufferStatus(target) {
      assert.equal(target, this.FRAMEBUFFER);
      return this.status;
    },
    getParameter(key) {
      if (key === this.SAMPLES) return this.samples;
      if (key === this.STENCIL_BITS) return this.stencilBits;
      assert.fail('unexpected GL parameter');
    },
  };
  const fb = {
    stencil: false,
    enableStencil() { calls.push('attach'); this.stencil = true; },
  };
  const renderer = {
    gl,
    framebuffer: {
      bind(framebuffer) {
        assert.ok(framebuffer === fb || framebuffer === null);
        calls.push(framebuffer ? 'target' : 'screen');
      },
    },
  };
  return { gl, fb, calls, check: active => checkPetTarget(renderer, fb, 4, active) };
}

test('a clip appearing later attaches stencil once and keeps the actual MSAA sample count', () => {
  const { check, fb, calls, gl } = target();
  gl.stencilBits = 0;
  assert.ok(check(false));
  assert.equal(fb.stencil, false);
  gl.stencilBits = 8;
  assert.ok(check(true));
  assert.equal(fb.stencil, true);
  assert.ok(check(true));
  assert.deepEqual(calls, ['target', 'screen', 'attach', 'target', 'screen', 'target', 'screen']);
});

test('reject incomplete or under-sampled targets and always release the framebuffer binding', () => {
  for (const invalid of [{ status: 0 }, { samples: 2 }, { stencilBits: 0 }]) {
    const { gl, check, calls } = target();
    Object.assign(gl, invalid);
    assert.equal(check(true), false);
    assert.equal(calls.at(-1), 'screen');
  }
});
