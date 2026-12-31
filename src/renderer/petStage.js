// A stencil can only remove pixels from sprites and meshes. Reading
// their individual world bounds avoids Pixi's mask intersections.
function unmaskedPetBounds(model) {
  const slots = model.skeleton?.slots;
  if (!slots?.length || model.filters?.length) return null;
  let x = Infinity, y = Infinity, right = -Infinity, bottom = -Infinity;
  for (let i = 0; i < slots.length; i++) {
    const slot = slots[i];
    const container = model.slotContainers?.[i];
    if (typeof slot?.getAttachment !== 'function' || container?.filters?.length) return null;
    if (!slot.getAttachment() || container?.visible === false) continue;
    const part = slot.currentMesh || slot.currentSprite;
    if (!part) {
      if (slot.currentGraphics?.renderable === false) continue; // stencil only
      return null;
    }
    if (slot.currentMesh && slot.currentSprite) return null;
    if (part.visible === false || part.renderable === false) continue;
    if (part.filters?.length || typeof part.getBounds !== 'function') return null;
    const b = part.getBounds(true);
    if (!Number.isFinite(b?.x) || !Number.isFinite(b.y) || !Number.isFinite(b.right) ||
        !Number.isFinite(b.bottom) || b.right < b.x || b.bottom < b.y) return null;
    x = Math.min(x, b.x);
    y = Math.min(y, b.y);
    right = Math.max(right, b.right);
    bottom = Math.max(bottom, b.bottom);
  }
  return right > x && bottom > y ? { x, y, right, bottom, width: right - x, height: bottom - y } : null;
}

// WebGL measures both axes from the lower left. Insets translate the
// viewport and the output by opposite whole pixels on both pixel grids.
function petExtent(left, bottom, right, top) {
  const extent = { width: right - left, height: top - bottom };
  if (left) extent.left = left;
  if (bottom) extent.bottom = bottom;
  return extent;
}

function bufferExtent(bounds, previous, width, height, dpr, resolution) {
  const step = 8;
  const pad = 16;
  const x = bounds?.x ?? 0;
  const bottom = height - (bounds?.bottom ?? height);
  if (!Number.isInteger(dpr * step) || !Number.isInteger(resolution * step) ||
      !Number.isInteger(height * dpr) || !Number.isInteger(height * resolution) ||
      !Number.isFinite(bounds?.right) || !Number.isFinite(bounds?.y) ||
      !Number.isFinite(x) || x >= bounds.right || !Number.isFinite(bottom) ||
      (bounds.bottom != null && bounds.bottom <= bounds.y) ||
      !(bounds.width > 0 && bounds.height > 0)) {
    return { width, height };
  }
  const inset = (edge, old, limit) => {
    if (previous && edge >= old + 4) return old;
    const next = Math.floor((edge - pad) / step) * step;
    const maximum = previous ? old : Math.floor((limit - step) / step) * step;
    return Math.max(0, Math.min(maximum, next));
  };
  const expand = (edge, old, limit) => {
    if (old && edge <= old - 4) return old;
    const next = Math.ceil((edge + pad) / step) * step;
    return Math.min(limit, Math.max(old || step, next));
  };
  const oldLeft = previous?.left || 0;
  const oldBottom = previous?.bottom || 0;
  return petExtent(inset(x, oldLeft, width), inset(bottom, oldBottom, height),
    expand(bounds.right, previous && oldLeft + previous.width, width),
    expand(height - bounds.y, previous && oldBottom + previous.height, height));
}

// An unknown attachment must restore the entire drawing buffer before
// this frame's stencil pass. Keep that fallback until the next reset.
function petBufferExtent(model, previous, clipping, width, height, dpr, resolution, history) {
  if (previous?.width === width && previous.height === height) return previous;
  const b = clipping ? unmaskedPetBounds(model) : model.getBounds(true);
  if (!b) return { width, height };
  const left = previous?.left || 0;
  const right = left + (previous?.width || 0);
  const bottom = previous?.bottom || 0;
  const top = bottom + (previous?.height || 0);
  if (previous && b.width > 0 && b.height > 0 &&
      (!left || b.x >= left + 4) && (right === width || b.right <= right - 4) &&
      (!bottom || height - b.bottom >= bottom + 4) && (top === height || height - b.y <= top - 4)) {
    if (!history) return previous;
    // Measure a whole interval of poses. A single small pose between two
    // swings must not repeatedly shrink and regrow the shared atlas.
    const now = performance.now();
    if (!history.until || now - history.last > 500) {
      history.until = now + 6000;
      history.x = b.x ?? 0;
      history.right = b.right;
      history.y = b.y;
      history.bottom = b.bottom ?? height;
    }
    history.last = now;
    history.x = Math.min(history.x, b.x ?? 0);
    history.right = Math.max(history.right, b.right);
    history.y = Math.min(history.y, b.y);
    history.bottom = Math.max(history.bottom, b.bottom ?? height);
    if (now < history.until) return previous;
    history.until = 0;
    const tight = bufferExtent({ ...history, width: b.width, height: b.height }, null, width, height, dpr, resolution);
    const smaller = petExtent(Math.max(left, tight.left || 0), Math.max(bottom, tight.bottom || 0),
      Math.min(right, (tight.left || 0) + tight.width), Math.min(top, (tight.bottom || 0) + tight.height));
    return smaller.width * smaller.height <= previous.width * previous.height * 0.75 ? smaller : previous;
  }
  if (history) history.until = 0;
  return bufferExtent(b, previous, width, height, dpr, resolution);
}

if (typeof module !== 'undefined') module.exports = { bufferExtent, petBufferExtent };
