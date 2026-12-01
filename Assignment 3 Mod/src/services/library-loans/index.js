// LIBRARY LOANS  (Campus Life)
//
// Borrowing has exactly the same race condition as an elective seat: a title
// has N physical copies and several students may hit "borrow" at once. The
// same atomic() guard is reused here rather than a second, subtly different
// solution — one pattern for one class of problem.

import { createService } from '../../shared/service.js';
import { wrap, badRequest, notFound, conflict, forbidden } from '../../shared/errors.js';
import { requireRole, requireUser, hasRole, callerUsername, STAFF } from '../../shared/roles.js';
import { publish, EVENTS } from '../../shared/events.js';

const LOAN_DAYS = 14;

export function build() {
  return createService({
    name: 'library-loans',
    domain: 'Campus Life',
    routes({ app, store, log }) {
      const titles = store.collection('titles');
      const loans = store.collection('loans');

      app.get('/library/titles', wrap(async (req, res) => {
        const q = (req.query.q ?? '').toLowerCase();
        res.json(titles.find((t) => !q || t.title.toLowerCase().includes(q) || t.author.toLowerCase().includes(q)));
      }));

      /** Staff add a title to the catalogue. */
      app.post('/library/titles', wrap(async (req, res) => {
        requireRole(req, STAFF, 'add library titles');
        const { title, author, copies } = req.body ?? {};
        if (!title || !author) throw badRequest('title and author are required');
        const n = Number(copies ?? 1);
        if (!Number.isInteger(n) || n < 1 || n > 500) throw badRequest('copies must be a whole number from 1 to 500');
        res.status(201).json(titles.insert({ id: titles.nextId('BK'), title: String(title).trim(), author: String(author).trim(), copies: n, onLoan: 0 }));
      }));

      app.get('/library/titles/:id', wrap(async (req, res) => {
        const t = titles.findById(req.params.id);
        if (!t) throw notFound('Title');
        res.json({ ...t, available: t.copies - t.onLoan });
      }));

      app.post('/library/loans', wrap(async (req, res) => {
        const { titleId } = req.body ?? {};
        // You borrow for yourself; staff may issue to a named borrower.
        const self = requireUser(req);
        const borrower = hasRole(req, STAFF) && req.body?.borrower ? req.body.borrower : (callerUsername(req) ?? self);
        if (!titleId) throw badRequest('titleId is required');
        if (!borrower) throw badRequest('borrower is required');

        const outcome = await titles.atomic(() => {
          const title = titles.findById(titleId);
          if (!title) return { kind: 'NOT_FOUND' };
          if (loans.findOne({ titleId, borrower, status: 'ON_LOAN' })) return { kind: 'DUPLICATE' };
          if (title.onLoan >= title.copies) return { kind: 'NO_COPIES', title };

          const due = new Date(Date.now() + LOAN_DAYS * 86_400_000).toISOString();
          const loan = loans.insert({
            id: loans.nextId('LN'), titleId, borrower, status: 'ON_LOAN', dueAt: due,
          });
          titles.update(title.id, { onLoan: title.onLoan + 1 });
          return { kind: 'ISSUED', loan, title };
        });

        if (outcome.kind === 'NOT_FOUND') throw notFound('Title');
        if (outcome.kind === 'DUPLICATE') throw conflict('You already have this title on loan', 'ALREADY_ON_LOAN');
        if (outcome.kind === 'NO_COPIES') {
          throw conflict(`All ${outcome.title.copies} copies are on loan`, 'NO_COPIES_AVAILABLE');
        }
        res.status(201).json(outcome.loan);
        await publish(EVENTS.LOAN_ISSUED, {
          loanId: outcome.loan.id, titleId, borrower, dueAt: outcome.loan.dueAt,
        }, log);
      }));

      app.post('/library/loans/:id/return', wrap(async (req, res) => {
        const self = requireUser(req);
        const me = callerUsername(req) ?? self;
        const result = await titles.atomic(() => {
          const loan = loans.findById(req.params.id);
          if (!loan || loan.status !== 'ON_LOAN') return null;
          if (loan.borrower !== me && loan.borrower !== self && !hasRole(req, STAFF)) return { forbidden: true };
          loans.update(loan.id, { status: 'RETURNED', returnedAt: new Date().toISOString() });
          const title = titles.findById(loan.titleId);
          if (title) titles.update(title.id, { onLoan: Math.max(0, title.onLoan - 1) });
          return loan;
        });
        if (!result) throw notFound('Active loan');
        if (result.forbidden) throw forbidden('You may only return your own loans');
        res.json({ returned: result.id, overdue: Date.now() > Date.parse(result.dueAt) });
      }));

      // Staff see every loan; anyone else only their own.
      app.get('/library/loans', wrap(async (req, res) => {
        const self = requireUser(req);
        const borrower = hasRole(req, STAFF) ? req.query.borrower : (callerUsername(req) ?? self);
        res.json(loans.find((l) =>
          (!borrower || l.borrower === borrower) && (!req.query.status || l.status === req.query.status)));
      }));

      app.get('/library/loans/overdue', wrap(async (req, res) => {
        requireRole(req, STAFF, 'see overdue loans');
        const now = Date.now();
        res.json(loans.find((l) => l.status === 'ON_LOAN' && Date.parse(l.dueAt) < now));
      }));

      // Called by the overdue-sweep function. Deliberately idempotent: a cron
      // platform guarantees at-least-once delivery, so the second call for the
      // same loan must not send a second reminder.
      app.post('/library/loans/:id/flag-overdue', wrap(async (req, res) => {
        requireRole(req, STAFF, 'flag loans');
        const loan = loans.findById(req.params.id);
        if (!loan) throw notFound('Loan');
        if (loan.overdueFlaggedAt) {
          throw conflict('This loan has already been flagged overdue', 'ALREADY_FLAGGED');
        }
        if (loan.status !== 'ON_LOAN' || Date.parse(loan.dueAt) > Date.now()) {
          throw conflict('This loan is not overdue', 'NOT_OVERDUE');
        }
        const daysLate = Math.floor((Date.now() - Date.parse(loan.dueAt)) / 86_400_000);
        const updated = loans.update(loan.id, { overdueFlaggedAt: new Date().toISOString(), daysLate });
        res.json(updated);
        await publish(EVENTS.LOAN_OVERDUE, {
          loanId: loan.id, titleId: loan.titleId, borrower: loan.borrower,
          dueAt: loan.dueAt, daysLate,
        }, log);
      }));
    },

    seed({ store }) {
      const titles = store.collection('titles');
      const t = (title, author, copies) =>
        titles.insert({ id: titles.nextId('BK'), title, author, copies, onLoan: 0 });
      t('Building Microservices', 'Sam Newman', 3);
      t('Microservices Patterns', 'Chris Richardson', 2);
      t('Clean Architecture', 'Robert C. Martin', 4);
      t('The Scrum Guide (print)', 'Schwaber & Sutherland', 1);
    },
  });
}
