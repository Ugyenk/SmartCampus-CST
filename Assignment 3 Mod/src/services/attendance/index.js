// ATTENDANCE  (Academic)
//
// Replaces the paper roster. Because every mark is stored, a student's
// percentage is known continuously rather than at the end of a semester —
// which is what lets the platform warn someone while they can still act on it.

import { createService } from '../../shared/service.js';
import { wrap, badRequest, notFound, forbidden, conflict } from '../../shared/errors.js';
import { requireRole, requireUser, hasRole, callerId, callerStudentId, callerUsername, TEACHING, STAFF } from '../../shared/roles.js';
import { publish, EVENTS } from '../../shared/events.js';

// College rule: 90% of classes to sit the examination; 80% for a student whose
// medical report has been accepted. One place decides which line applies.
export const THRESHOLD = 90;
export const MEDICAL_THRESHOLD = 80;
const DECISIONS = ['APPROVED', 'REJECTED'];

/** The line a student must stay above in a module: 80 with an accepted medical report, otherwise 90. */
export function thresholdFor(medical, studentId, moduleCode) {
  const excused = medical.findOne((m) => m.studentId === studentId && m.status === 'APPROVED'
    && (m.moduleCode == null || m.moduleCode === moduleCode));
  return excused ? MEDICAL_THRESHOLD : THRESHOLD;
}

export function build() {
  return createService({
    name: 'attendance',
    domain: 'Academic',
    routes({ app, store, log }) {
      const sessions = store.collection('sessions');
      const marks = store.collection('marks');
      const medical = store.collection('medical');

      // Taking attendance is a lecturer's job (staff may too).
      app.post('/attendance/sessions', wrap(async (req, res) => {
        requireRole(req, TEACHING, 'take attendance');
        const { moduleCode, date, lecturer } = req.body ?? {};
        if (!moduleCode || !date) throw badRequest('moduleCode and date are required');
        res.status(201).json(sessions.insert({
          id: sessions.nextId('SES'), moduleCode, date,
          lecturer: lecturer ?? callerUsername(req) ?? req.get('x-user-id') ?? null,
        }));
      }));

      app.get('/attendance/sessions', wrap(async (req, res) => {
        requireRole(req, TEACHING, 'see class sessions');
        res.json(sessions.find(req.query.moduleCode ? { moduleCode: req.query.moduleCode } : {}, { limit: 10_000 }));
      }));

      app.post('/attendance/sessions/:id/marks', wrap(async (req, res) => {
        requireRole(req, TEACHING, 'mark attendance');
        const session = sessions.findById(req.params.id);
        if (!session) throw notFound('Session');
        const entries = Array.isArray(req.body?.marks) ? req.body.marks : [];
        if (!entries.length) throw badRequest('marks[] is required');

        const saved = entries.map((m) => {
          const existing = marks.findOne({ sessionId: session.id, studentId: m.studentId });
          const row = { sessionId: session.id, moduleCode: session.moduleCode,
                        studentId: m.studentId, present: Boolean(m.present) };
          return existing ? marks.update(existing.id, row) : marks.insert(row);
        });
        res.status(201).json({ sessionId: session.id, recorded: saved.length });

        // One event per student, so downstream services can react per person.
        for (const m of saved) {
          await publish(EVENTS.ATTENDANCE_RECORDED, {
            studentId: m.studentId, moduleCode: m.moduleCode, present: m.present,
          }, log);

          const pct = percentFor(marks, m.studentId, m.moduleCode);
          const line = thresholdFor(medical, m.studentId, m.moduleCode);
          if (pct !== null && pct < line) {
            await publish(EVENTS.ATTENDANCE_BELOW_THRESHOLD, {
              studentId: m.studentId, moduleCode: m.moduleCode,
              percentage: pct, threshold: line,
            }, log);
          }
        }
      }));

      // A student sees their own percentages; lecturers and staff see anyone's.
      app.get('/attendance/students/:studentId/summary', wrap(async (req, res) => {
        requireUser(req);
        if (!hasRole(req, TEACHING) && req.params.studentId !== callerStudentId(req)) {
          throw forbidden('You may only see your own attendance');
        }
        const rows = marks.find({ studentId: req.params.studentId });
        const byModule = {};
        for (const r of rows) {
          byModule[r.moduleCode] ??= { attended: 0, held: 0 };
          byModule[r.moduleCode].held += 1;
          if (r.present) byModule[r.moduleCode].attended += 1;
        }
        const sid = req.params.studentId;
        res.json({
          studentId: sid,
          threshold: THRESHOLD,
          medicalThreshold: MEDICAL_THRESHOLD,
          modules: Object.entries(byModule).map(([moduleCode, v]) => {
            const percentage = Math.round((v.attended / v.held) * 100);
            const threshold = thresholdFor(medical, sid, moduleCode);
            return { moduleCode, ...v, percentage, threshold, medical: threshold === MEDICAL_THRESHOLD, atRisk: percentage < threshold };
          }),
          medicalReports: medical.find({ studentId: sid }, { limit: 100 }).map(publicView),
        });
      }));

      app.get('/attendance/at-risk', wrap(async (req, res) => {
        requireRole(req, TEACHING, 'see students at risk');
        const all = marks.find({}, { limit: 100000 });
        const key = (r) => `${r.studentId}|${r.moduleCode}`;
        const agg = {};
        for (const r of all) {
          agg[key(r)] ??= { studentId: r.studentId, moduleCode: r.moduleCode, attended: 0, held: 0 };
          agg[key(r)].held += 1;
          if (r.present) agg[key(r)].attended += 1;
        }
        res.json(Object.values(agg)
          .map((a) => {
            const threshold = thresholdFor(medical, a.studentId, a.moduleCode);
            return { ...a, percentage: Math.round((a.attended / a.held) * 100), threshold, medical: threshold === MEDICAL_THRESHOLD };
          })
          .filter((a) => a.percentage < a.threshold));
      }));

      // ---- medical reports ------------------------------------------------
      // A student submits the report (uploaded to media as a private file);
      // the administration checks it. Lecturers see only the outcome: the
      // report itself is health data and stays with the office.

      app.post('/attendance/medical', wrap(async (req, res) => {
        requireUser(req);
        const staff = hasRole(req, STAFF);
        const studentId = staff && req.body?.studentId ? String(req.body.studentId) : callerStudentId(req);
        if (!studentId) throw forbidden('Only a student account can submit a medical report');
        const { documentId, moduleCode = null, from = null, to = null, note = null } = req.body ?? {};
        if (!documentId || typeof documentId !== 'string') throw badRequest('Attach the medical report (documentId)', 'DOCUMENT_REQUIRED');
        if (moduleCode != null && !/^[A-Z]{2,5}\d{3}$/.test(String(moduleCode))) throw badRequest('moduleCode looks wrong (e.g. SWE302)');
        for (const [k, d] of [['from', from], ['to', to]]) {
          if (d != null && Number.isNaN(Date.parse(d))) throw badRequest(`${k} must be a date`);
        }
        if (from && to && Date.parse(to) < Date.parse(from)) throw badRequest('"to" is before "from"');
        if (note != null && String(note).length > 300) throw badRequest('Keep the note under 300 characters');

        const outcome = await medical.atomic(() => {
          const waiting = medical.findOne((m) => m.studentId === studentId && m.status === 'PENDING'
            && (m.moduleCode ?? null) === (moduleCode ?? null));
          if (waiting) return { kind: 'WAITING', waiting };
          return { kind: 'OK', row: medical.insert({
            id: medical.nextId('MED'), studentId, moduleCode, from, to,
            note: note == null ? null : String(note).trim() || null,
            documentId, status: 'PENDING', submittedBy: callerId(req),
          }) };
        });
        if (outcome.kind === 'WAITING') {
          throw conflict(`A report for ${moduleCode ?? 'all modules'} is already waiting to be checked (${outcome.waiting.id})`, 'ALREADY_SUBMITTED');
        }
        res.status(201).json(outcome.row);
      }));

      /** Staff see every report (and the document id); lecturers see outcomes; a student sees their own. */
      app.get('/attendance/medical', wrap(async (req, res) => {
        requireUser(req);
        const { status, mine } = req.query;
        let rows;
        if (mine === 'true' || !hasRole(req, TEACHING)) {
          const sid = callerStudentId(req);
          rows = sid ? medical.find({ studentId: sid }, { limit: 1000 }) : [];
        } else {
          rows = medical.find({}, { limit: 10_000 });
          if (!hasRole(req, STAFF)) rows = rows.map(publicView);
        }
        if (status) rows = rows.filter((m) => m.status === status);
        rows.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
        res.json(rows);
      }));

      app.post('/attendance/medical/:id/review', wrap(async (req, res) => {
        requireRole(req, STAFF, 'check medical reports');
        const { decision, reason } = req.body ?? {};
        if (!DECISIONS.includes(decision)) throw badRequest('decision must be APPROVED or REJECTED');
        const why = String(reason ?? '').trim() || null;
        if (decision === 'REJECTED' && !why) throw badRequest('Give the student a reason for the rejection');
        const row = medical.findById(req.params.id);
        if (!row) throw notFound('Medical report');
        if (row.status !== 'PENDING') throw conflict(`This report was already ${row.status.toLowerCase()}`, 'ALREADY_REVIEWED');
        const updated = medical.update(row.id, {
          status: decision, review: { by: callerUsername(req) ?? callerId(req), at: new Date().toISOString(), reason: why },
        });
        res.json(updated);
        await publish(EVENTS.MEDICAL_REVIEWED, {
          reportId: row.id, studentId: row.studentId, moduleCode: row.moduleCode ?? null,
          decision, reason: why, threshold: decision === 'APPROVED' ? MEDICAL_THRESHOLD : THRESHOLD,
        }, log);
      }));
    },
  });
}

/** What a lecturer may see of a medical report: the outcome, not the document or the note. */
const publicView = ({ documentId, note, ...rest }) => rest;

function percentFor(marks, studentId, moduleCode) {
  const rows = marks.find({ studentId, moduleCode });
  if (!rows.length) return null;
  return Math.round((rows.filter((r) => r.present).length / rows.length) * 100);
}
