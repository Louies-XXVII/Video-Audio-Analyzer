const TILE_SIZE = 8;
const RGB_CHANNELS = 3;

// A local check keeps small changes visible even when the global score is high.
const TILE_MEAN_LIMIT = 10;
const BODY = { colorChange: 22, isolatedChange: 105, edgeChange: 16 };
const LOWER_THIRD = { colorChange: 15, isolatedChange: 70, edgeChange: 11 };

function channelPeak(a, b, i) {
  return Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2]));
}

function lumaDelta(a, b, i) {
  return (77 * (a[i] - b[i]) + 150 * (a[i + 1] - b[i + 1]) + 29 * (a[i + 2] - b[i + 2])) / 256;
}

/**
 * Compare presentation-sized packed RGB24 images. Global similarity is
 * 1 - mean absolute channel difference / 255. The independent local checks
 * retain coherent color and edge changes, with stricter protection where
 * subtitle glyphs often appear. These checks do not identify sound, objects,
 * people or textual meaning.
 */
export function createFrameSimilarity({ width, height, threshold = 0.90 }) {
  if (!Number.isSafeInteger(width) || width <= 0 || !Number.isSafeInteger(height) || height <= 0 ||
      !Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
    throw new RangeError('Expected positive image dimensions and a similarity threshold between 0 and 1.');
  }
  const stride = width * RGB_CHANNELS;
  const frameBytes = stride * height;
  if (!Number.isSafeInteger(frameBytes)) throw new RangeError('Image dimensions exceed a safe range.');
  const maxDifference = (1 - threshold) * (frameBytes * 255);
  const captionStart = Math.floor(height * 2 / 3);

  function similar(a, b) {
    if (a === b || (Buffer.isBuffer(a) && a.equals(b))) return true;
    let totalDifference = 0;
    for (let top = 0; top < height; top += TILE_SIZE) {
      const bottom = Math.min(top + TILE_SIZE, height);
      for (let left = 0; left < width; left += TILE_SIZE) {
        const right = Math.min(left + TILE_SIZE, width);
        let tileDifference = 0;
        let changedEdges = 0;
        for (let y = top; y < bottom; y++) {
          const limits = y >= captionStart ? LOWER_THIRD : BODY;
          let i = y * stride + left * RGB_CHANNELS;
          for (let x = left; x < right; x++, i += RGB_CHANNELS) {
            const dr = Math.abs(a[i] - b[i]);
            const dg = Math.abs(a[i + 1] - b[i + 1]);
            const db = Math.abs(a[i + 2] - b[i + 2]);
            tileDifference += dr + dg + db;
            const peak = Math.max(dr, dg, db);
            if (peak >= limits.isolatedChange) return false;
            if (peak >= limits.colorChange && (
              (x > 0 && channelPeak(a, b, i - RGB_CHANNELS) >= limits.colorChange) ||
              (y > 0 && channelPeak(a, b, i - stride) >= limits.colorChange)
            )) return false;
            if (peak >= limits.edgeChange / 2) {
              const delta = lumaDelta(a, b, i);
              const edgeChanged =
                (x > 0 && Math.abs(delta - lumaDelta(a, b, i - RGB_CHANNELS)) >= limits.edgeChange) ||
                (y > 0 && Math.abs(delta - lumaDelta(a, b, i - stride)) >= limits.edgeChange);
              if (edgeChanged && ++changedEdges >= 2) return false;
            }
          }
        }
        const tileBytes = (bottom - top) * (right - left) * RGB_CHANNELS;
        if (tileDifference > TILE_MEAN_LIMIT * tileBytes) return false;
        totalDifference += tileDifference;
        if (totalDifference > maxDifference + 1e-7) return false;
      }
    }
    return true;
  }

  return function canMerge(candidate, previous, baseline) {
    if (![candidate, previous, baseline].every(frame => frame instanceof Uint8Array && frame.length === frameBytes)) {
      throw new TypeError('Expected complete packed RGB24 frames.');
    }
    return similar(candidate, previous) && (previous === baseline || similar(candidate, baseline));
  };
}

export function canMergeFrames(candidate, previous, baseline, options) {
  return createFrameSimilarity(options)(candidate, previous, baseline);
}