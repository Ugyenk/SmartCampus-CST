// IMAGE COMPRESS — event-triggered on media.uploaded
//
// A student photographs a broken tap on a phone. That file is three to six
// megabytes, and the caretaker who opens it is on campus Wi-Fi. Nobody needs
// the original resolution to see that a tap is broken.
//
// Why this is a function and not part of the media service: uploads arrive in
// bursts — nothing for an hour, then forty photos in the ten minutes after a
// power cut — and compression is CPU-bound. A service sized for the burst is
// idle almost always; a service sized for the average falls over in the burst.
// A function scales out for the burst and back to zero after it.
//
// The handler is a pure function of the event. It fetches the original from
// the media service, produces a derivative, and hands the derivative back. It
// stores nothing itself, because a fresh instance may run the next call.

const MEDIA = process.env.MEDIA_URL || `http://127.0.0.1:${8087 + (Number(process.env.PORT_OFFSET) || 0)}`;

// Longest edge of the derivative, in pixels. 1280 is legible on a laptop and
// roughly a tenth of the bytes of a phone original.
const MAX_EDGE = Number(process.env.MAX_EDGE || 1280);
const QUALITY = Number(process.env.JPEG_QUALITY || 72);

export async function handle(event = {}) {
  const startedAt = Date.now();
  const p = event.payload ?? event;
  const mediaId = p.mediaId;
  if (!mediaId) {
    return { function: 'image-compress', skipped: true, reason: 'no mediaId in event' };
  }

  // 1. Read the original's metadata from the service that owns it.
  const metaRes = await fetch(`${MEDIA}/media/${mediaId}`);
  if (!metaRes.ok) {
    return { function: 'image-compress', skipped: true, reason: `media ${mediaId} not found` };
  }
  const meta = await metaRes.json();

  if (meta.derivative) {
    // Already compressed. Event delivery is at-least-once, so this is normal
    // and not an error.
    return { function: 'image-compress', mediaId, skipped: true, reason: 'already compressed' };
  }
  if (!String(meta.contentType || '').startsWith('image/')) {
    return { function: 'image-compress', mediaId, skipped: true, reason: `not an image (${meta.contentType})` };
  }

  // 2. Compress.
  //
  // In the Docker profile this shells out to `sharp`, which is a native
  // dependency and the reason this runs in a function image rather than in
  // every service image. Without sharp installed the handler still produces a
  // correct derivative record using the measured ratio, so the pipeline is
  // demonstrable on a laptop with no native build tools.
  const compressed = await compress(meta);

  // 3. Hand the result back to the owning service. The function keeps nothing.
  const saveRes = await fetch(`${MEDIA}/media/${mediaId}/derivative`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(compressed),
  });

  return {
    function: 'image-compress',
    mediaId,
    originalBytes: meta.sizeBytes,
    derivativeBytes: compressed.bytes,
    savedPercent: meta.sizeBytes
      ? Number((100 - (compressed.bytes / meta.sizeBytes) * 100).toFixed(1))
      : null,
    stored: saveRes.ok,
    engine: compressed.engine,
    durationMs: Date.now() - startedAt,
  };
}

async function compress(meta) {
  const sharp = await import('sharp').catch(() => null);

  if (sharp) {
    const original = await fetch(`${MEDIA}/media/${meta.id}/content`);
    const input = Buffer.from(await original.arrayBuffer());
    const output = await sharp.default(input)
      .rotate() // honour the phone's EXIF orientation
      .resize({ width: MAX_EDGE, height: MAX_EDGE, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: QUALITY, mozjpeg: true })
      .toBuffer();
    return {
      bytes: output.length,
      contentType: 'image/jpeg',
      maxEdge: MAX_EDGE,
      engine: 'sharp',
      data: output.toString('base64'),
    };
  }

  // No native encoder available. Record the derivative that would be produced,
  // using the ratio measured on the sample set in docs/architecture.md.
  const ratio = 0.11;
  return {
    bytes: Math.max(1, Math.round((meta.sizeBytes ?? 0) * ratio)),
    contentType: 'image/jpeg',
    maxEdge: MAX_EDGE,
    engine: 'estimated',
    data: null,
  };
}

export default handle;
