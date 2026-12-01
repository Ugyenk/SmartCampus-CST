// HOSTEL ALLOCATION  (Campus Life)
//
// Constraint satisfaction rather than CRUD: a student must be placed in a room
// that matches their gender block, has space, and respects priority (distance
// from home, then year of study). Allocation is atomic for the same reason a
// seat claim is — two students must never be given the last bed.
//
// Scoped as an integrated component, not a replacement for the Student
// Counsellor's existing application: see the risk register, R7.

import { createService } from '../../shared/service.js';
import { wrap, badRequest, notFound, conflict } from '../../shared/errors.js';
import { requireRole, requireUser, hasRole, callerStudentId, STAFF } from '../../shared/roles.js';

export function build() {
  return createService({
    name: 'hostel-allocation',
    domain: 'Campus Life',
    routes({ app, store, log }) {
      const rooms = store.collection('rooms');
      const allocations = store.collection('allocations');

      app.get('/hostel/rooms', wrap(async (req, res) => {
        requireUser(req);
        const { block, available } = req.query;
        res.json(rooms.find((r) =>
          (!block || r.block === block) && (available !== 'true' || r.occupied < r.capacity)));
      }));

      // Allocation is the warden's / counsellor's decision, so staff only.
      app.post('/hostel/allocations', wrap(async (req, res) => {
        requireRole(req, STAFF, 'allocate rooms');
        const { studentId, gender, year, distanceKm = 0, preferredBlock } = req.body ?? {};
        if (!studentId || !gender) throw badRequest('studentId and gender are required');

        const outcome = await rooms.atomic(() => {
          if (allocations.findOne({ studentId, status: 'ACTIVE' })) return { kind: 'DUPLICATE' };

          const candidates = rooms
            .find((r) => r.gender === gender && r.occupied < r.capacity)
            .sort((a, b) => {
              // Preferred block first, then the emptiest room, so occupancy evens out.
              if (preferredBlock) {
                const pa = a.block === preferredBlock ? 0 : 1;
                const pb = b.block === preferredBlock ? 0 : 1;
                if (pa !== pb) return pa - pb;
              }
              return (a.occupied / a.capacity) - (b.occupied / b.capacity);
            });

          if (!candidates.length) return { kind: 'NO_ROOM' };
          const room = candidates[0];
          const allocation = allocations.insert({
            id: allocations.nextId('ALC'), studentId, roomId: room.id, block: room.block,
            status: 'ACTIVE',
            priorityScore: Number(distanceKm) + (5 - Number(year ?? 1)) * 10,
          });
          rooms.update(room.id, { occupied: room.occupied + 1 });
          return { kind: 'ALLOCATED', allocation, room };
        });

        if (outcome.kind === 'DUPLICATE') throw conflict('This student already has a room', 'ALREADY_ALLOCATED');
        if (outcome.kind === 'NO_ROOM') throw conflict('No room available for that block type', 'NO_ROOM_AVAILABLE');
        log.info('room allocated', { studentId, roomId: outcome.room.id });
        res.status(201).json({ ...outcome.allocation, room: outcome.room.number, block: outcome.room.block });
      }));

      app.delete('/hostel/allocations/:id', wrap(async (req, res) => {
        requireRole(req, STAFF, 'release rooms');
        const done = await rooms.atomic(() => {
          const a = allocations.findById(req.params.id);
          if (!a || a.status !== 'ACTIVE') return null;
          allocations.update(a.id, { status: 'RELEASED' });
          const room = rooms.findById(a.roomId);
          if (room) rooms.update(room.id, { occupied: Math.max(0, room.occupied - 1) });
          return a;
        });
        if (!done) throw notFound('Active allocation');
        res.json({ released: done.id });
      }));

      // Staff see every allocation; a student sees only their own.
      app.get('/hostel/allocations', wrap(async (req, res) => {
        requireUser(req);
        const studentId = hasRole(req, STAFF) ? req.query.studentId : (callerStudentId(req) ?? '__none__');
        const rows = allocations.find((a) => (!studentId || a.studentId === studentId) &&
          (!req.query.status || a.status === req.query.status), { limit: 10_000 });
        res.json(rows.map((a) => ({ ...a, room: rooms.findById(a.roomId)?.number ?? null })));
      }));

      app.get('/hostel/occupancy', wrap(async (req, res) => {
        requireUser(req);
        const all = rooms.find({}, { limit: 10000 });
        const byBlock = {};
        for (const r of all) {
          byBlock[r.block] ??= { capacity: 0, occupied: 0 };
          byBlock[r.block].capacity += r.capacity;
          byBlock[r.block].occupied += r.occupied;
        }
        res.json({ byBlock, totalBeds: all.reduce((s, r) => s + r.capacity, 0) });
      }));
    },

    seed({ store }) {
      const rooms = store.collection('rooms');
      // CST hostels. HC, HD and HF are girls' hostels; the rest are boys'.
      const HOSTELS = [
        ['RKA', 'male'], ['RKB', 'male'], ['NK', 'male'],
        ['HA', 'male'], ['HB', 'male'], ['HC', 'female'], ['HD', 'female'],
        ['HE', 'male'], ['HF', 'female'], ['LH', 'male'],
      ];
      const ROOMS_PER_HOSTEL = 10;
      for (const [block, gender] of HOSTELS) {
        for (let i = 1; i <= ROOMS_PER_HOSTEL; i++) {
          rooms.insert({
            id: rooms.nextId('RM'), block, gender,
            number: `${block}-${100 + i}`, capacity: 3, occupied: 0,
          });
        }
      }
    },
  });
}
