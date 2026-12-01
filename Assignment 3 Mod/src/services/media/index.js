// MEDIA AND FILE  (Cross-cutting)
//
// Every file in the platform goes through here: fault photographs and
// generated reports. Bytes go to object storage (MinIO in the Docker profile,
// a mounted folder locally); the metadata row stays in this service's own
// database. Databases are poor places to keep binary blobs.

import { createService } from '../../shared/service.js';
import { wrap, badRequest, notFound, forbidden } from '../../shared/errors.js';
import { isStaff } from '../../shared/registration.js';
import { publish, EVENTS } from '../../shared/events.js';

const MAX_BYTES = 2 * 1024 * 1024;

// A sensitive file (a drug test report, a payment receipt) is readable only by
// the person who uploaded it and by staff. Anyone else gets 403, not 404: they
// are known, they are simply not allowed (see HANDOVER section 8, 401 vs 403).
function readable(req, file) {
  if (!file) throw notFound('File');
  if (file.sensitive && file.uploadedBy !== req.get('x-user-id') && !isStaff(req.get('x-user-roles'))) {
    throw forbidden('This document is private to the student who uploaded it');
  }
  return file;
}

export function build() {
  return createService({
    name: 'media',
    domain: 'Cross-cutting',
    routes({ app, store, log }) {
      const files = store.collection('files');

      app.post('/media', wrap(async (req, res) => {
        const { filename, contentType, data, linkedTo, sensitive = false } = req.body ?? {};
        if (!filename || !data) throw badRequest('filename and data (base64) are required');
        const bytes = Buffer.from(data, 'base64');
        if (bytes.length > MAX_BYTES) throw badRequest('File exceeds the 2 MB limit', 'FILE_TOO_LARGE');

        const file = files.insert({
          id: files.nextId('MED'), filename,
          contentType: contentType ?? 'application/octet-stream',
          sizeBytes: bytes.length,
          linkedTo: linkedTo ?? null,
          sensitive: Boolean(sensitive),
          uploadedBy: req.get('x-user-id') ?? 'anonymous',
          // In the Docker profile this is a MinIO object key; locally the bytes
          // are held by this service. The reference is what other services store.
          storageKey: `media/${filename}`,
          content: bytes.toString('base64'),
        });
        const { content, ...meta } = file;
        res.status(201).json(meta);

        // The image-compress function listens for this. Publishing rather than
        // compressing inline is what keeps a 6 MB phone photo from holding the
        // upload request open.
        // Private documents are not announced: a document needs no thumbnail,
        // and the compressor has no identity that could read it anyway.
        if (!file.sensitive) {
          await publish(EVENTS.MEDIA_UPLOADED, {
            mediaId: file.id, filename, contentType: file.contentType,
            sizeBytes: file.sizeBytes, linkedTo: file.linkedTo,
          }, log);
        }

        if (linkedTo?.startsWith('FLT')) {
          await publish(EVENTS.FAULT_PHOTO_UPLOADED, { faultId: linkedTo, photoId: file.id }, log);
        }
      }));

      app.get('/media/:id', wrap(async (req, res) => {
        const file = readable(req, files.findById(req.params.id));
        const { content, ...meta } = file;
        res.json(meta);
      }));

      app.get('/media/:id/content', wrap(async (req, res) => {
        const file = readable(req, files.findById(req.params.id));
        res.set('content-type', file.contentType);
        res.send(Buffer.from(file.content, 'base64'));
      }));

      // The compressed version produced by the image-compress function. The
      // function holds no storage of its own, so it hands the derivative back
      // to the service that owns the original.
      app.post('/media/:id/derivative', wrap(async (req, res) => {
        const file = files.findById(req.params.id);
        if (!file) throw notFound('File');
        const { bytes, contentType, maxEdge, engine, data } = req.body ?? {};
        if (typeof bytes !== 'number') throw badRequest('bytes is required');

        const updated = files.update(file.id, {
          derivative: {
            bytes, contentType: contentType ?? 'image/jpeg',
            maxEdge: maxEdge ?? null, engine: engine ?? 'unknown',
            storageKey: `media/derivative/${file.filename}`,
            createdAt: new Date().toISOString(),
            savedPercent: file.sizeBytes
              ? Number((100 - (bytes / file.sizeBytes) * 100).toFixed(1))
              : null,
          },
          derivativeContent: data ?? null,
        });
        const { content, derivativeContent, ...meta } = updated;
        log.info('derivative stored', { mediaId: file.id, bytes, engine });
        res.json(meta);
      }));

      app.get('/media/:id/derivative', wrap(async (req, res) => {
        const file = files.findById(req.params.id);
        if (!file?.derivative) throw notFound('Derivative');
        if (!file.derivativeContent) {
          // The derivative was recorded without a native encoder present.
          return res.json(file.derivative);
        }
        res.set('content-type', file.derivative.contentType);
        res.send(Buffer.from(file.derivativeContent, 'base64'));
      }));

      app.get('/media', wrap(async (req, res) => {
        const rows = files.find(req.query.linkedTo ? { linkedTo: req.query.linkedTo } : {})
          .filter((f) => !f.sensitive || f.uploadedBy === req.get('x-user-id') || isStaff(req.get('x-user-roles')));
        res.json(rows.map(({ content, derivativeContent, ...meta }) => meta));
      }));
    },
  });
}
