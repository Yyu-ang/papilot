import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PNG } from 'pdf-lib/cjs/utils/png.js';

test('the shipped favicon keeps all five Papilot stripes', () => {
  const { width, height, rgbChannel, alphaChannel } = PNG.load(readFileSync(new URL('../public/favicon.png', import.meta.url)));
  assert.equal(width, 64);
  assert.equal(height, 64);
  const stripes: string[] = [];
  let previous = 'background';
  // Cross the mark perpendicular to its stripes. Count separated colour
  // bands in the actual PNG, so a stale or regenerated mini icon fails too.
  for (let i = 0; i < width; i++) {
    const index = i * width + i, alpha = alphaChannel?.[index] ?? 255;
    const [r, g, b] = rgbChannel.subarray(index * 3, index * 3 + 3);
    const colour = alpha < 200 ? 'background'
      : r < 100 && b < 180 ? 'navy'
        : r < 140 && b > 180 && g > 70 ? 'blue'
          : r > 200 && g < 180 && b < 180 ? 'coral' : 'background';
    if (colour !== 'background' && colour !== previous) stripes.push(colour);
    previous = colour;
  }
  assert.deepEqual(stripes, ['navy', 'navy', 'coral', 'blue', 'blue']);
});
