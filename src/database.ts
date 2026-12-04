import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ARCHIVE_STATUSES, ATI_REQUEST_INTERVAL_MS, DELIVERY_RETRY_MS, STATE_KEYS, TENDER_STATUS } from './constants.ts';
import { changes, matches } from './tender.ts';
import type { Filters, PendingDelivery, StoredTender, Tender, TenderEvent } from './types.ts';

const IN_MEMORY = ':memory:';

export class Store {
  private readonly db: DatabaseSync;
  private readonly path: string;

  constructor(path: string) {
    this.path = path;
    if (path !== IN_MEMORY) mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path, { timeout: 5000 });
    this.db.exec('PRAGMA journal_mode = WAL');
    this.migrate();
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS tenders (
        id INTEGER PRIMARY KEY, snapshot TEXT NOT NULL, missing INTEGER NOT NULL, last_seen INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS outbox (
        id TEXT PRIMARY KEY, tender_id INTEGER NOT NULL, event TEXT NOT NULL,
        next_attempt_at INTEGER NOT NULL, attempted_at INTEGER, delivered_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS outbox_tender ON outbox(tender_id);
    `);
  }

  private migrate(): void {
    const oldSchema = () => this.db.prepare('PRAGMA table_info(outbox)').all().some(column => column.name === 'kind');
    if (!oldSchema()) return;
    const unlock = this.lockMonitor();
    try {
      if (!oldSchema()) return;
      if (this.path !== IN_MEMORY) {
        this.db.prepare('VACUUM INTO ?').run(this.path + '-before-refactor-' + Date.now());
      }
      this.transaction(() => {
        this.db.exec('DROP INDEX IF EXISTS outbox_one_new; DROP INDEX IF EXISTS outbox_tender;');
        for (const column of ['kind', 'created_at', 'attempts', 'remote_id', 'last_error']) {
          this.db.exec('ALTER TABLE outbox DROP COLUMN ' + column);
        }
        this.db.exec('ALTER TABLE tenders DROP COLUMN first_seen');
      });
    } finally {
      unlock();
    }
  }

  close(): void {
    this.db.close();
  }

  lockMonitor(): () => void {
    if (this.path === IN_MEMORY) return () => {};
    const lock = new DatabaseSync(this.path + '.run-lock', { timeout: 0 });
    try {
      lock.exec('BEGIN IMMEDIATE');
    } catch (error) {
      lock.close();
      throw new Error('Для этой базы уже запущен монитор или файл блокировки недоступен', { cause: error });
    }
    return () => lock.close();
  }

  private transaction<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  getState(key: string): string | undefined {
    return this.db.prepare('SELECT value FROM state WHERE key = ?').get(key)?.value as string | undefined;
  }

  setState(key: string, value: string): void {
    this.db.prepare('INSERT OR REPLACE INTO state(key, value) VALUES (?, ?)').run(key, value);
  }

  reserveAtiRequest(now: number, bookNextSlot = false): number {
    return this.transaction(() => {
      const slot = Math.max(now, Number(this.getState(STATE_KEYS.nextAtiRequest) ?? 0));
      if (slot === now || bookNextSlot) {
        this.setState(STATE_KEYS.nextAtiRequest, String(slot + ATI_REQUEST_INTERVAL_MS));
      }
      return slot - now;
    });
  }

  private enqueue(kind: TenderEvent['kind'], tender: Tender, before: Tender | null, reason: string | null, now: number): void {
    const id = randomBytes(8).toString('hex');
    const event: TenderEvent = { id, kind, before, tender, reason };
    this.db.prepare('INSERT INTO outbox(id, tender_id, event, next_attempt_at) VALUES (?, ?, ?, ?)')
      .run(id, tender.id, JSON.stringify(event), now);
  }

  needsArchive(active: Tender[]): boolean {
    const ids = new Set(active.map(tender => tender.id));
    return this.db.prepare('SELECT id FROM tenders WHERE missing = 1').all()
      .some(row => !ids.has(Number(row.id)));
  }

  saveScan(active: Tender[], archive: Tender[], filters: Filters, now = Date.now()) {
    return this.transaction(() => {
      const baseline = this.getState(STATE_KEYS.baseline) === undefined;
      const previous = this.db.prepare('SELECT * FROM tenders').all() as unknown as StoredTender[];
      const previousById = new Map(previous.map(row => [row.id, row]));
      const activeIds = new Set(active.map(tender => tender.id));
      const closed = new Map(archive.filter(tender => ARCHIVE_STATUSES.includes(tender.status))
        .map(tender => [tender.id, tender]));
      const save = this.db.prepare(
        'INSERT OR REPLACE INTO tenders (id, snapshot, missing, last_seen) VALUES (?, ?, 0, ?)',
      );
      let eligible = 0;
      let events = 0;
      const notify = (kind: TenderEvent['kind'], tender: Tender, before: Tender | null, reason: string | null = null) => {
        this.enqueue(kind, tender, before, reason, now);
        events++;
      };

      for (const tender of active) {
        const row = previousById.get(tender.id);
        const fits = matches(tender, filters);
        if (fits) eligible++;
        if (row) {
          const before: Tender = JSON.parse(row.snapshot);
          const restored = row.missing === 2;
          if ((fits || matches(before, filters)) && (restored || changes(before, tender).length)) {
            notify('changed', tender, before, restored ? 'Снова появился в активной выдаче' : null);
          }
        } else if (fits && !baseline) {
          notify('new', tender, null);
        }
        save.run(tender.id, JSON.stringify(tender), now);
      }

      const markMissing = this.db.prepare('UPDATE tenders SET snapshot = ?, missing = ? WHERE id = ?');
      for (const row of previous) {
        if (row.missing === 2 || activeIds.has(row.id)) continue;
        const ended = closed.get(row.id);
        const missing = ended ? 2 : row.missing + 1;
        markMissing.run(ended ? JSON.stringify(ended) : row.snapshot, missing, row.id);
        if (missing !== 2) continue;
        const before: Tender = JSON.parse(row.snapshot);
        if (!matches(before, filters)) continue;
        const reason = ended?.status === TENDER_STATUS.CANCELLED ? 'ATI.SU отметила тендер как отменённый'
          : ended?.status === TENDER_STATUS.COMPLETED ? 'ATI.SU отметила тендер как завершённый'
          : 'Дважды отсутствует в полной активной выдаче ATI.SU';
        notify('removed', ended ?? before, before, reason);
      }
      if (baseline) this.setState(STATE_KEYS.baseline, String(now));
      return { baseline, total: active.length, eligible, events };
    });
  }

  findTender(id: number): Tender | null {
    const row = this.db.prepare('SELECT snapshot FROM tenders WHERE id = ?').get(id);
    return row ? JSON.parse(String(row.snapshot)) : null;
  }

  observations(): Map<number, number> {
    return new Map(this.db.prepare('SELECT id, last_seen FROM tenders').all()
      .map(row => [Number(row.id), Number(row.last_seen)]));
  }

  due(now = Date.now()): PendingDelivery[] {
    const rows = this.db.prepare(`
      SELECT event, attempted_at FROM outbox
      WHERE next_attempt_at <= ? AND rowid IN (
        SELECT MIN(rowid) FROM outbox WHERE delivered_at IS NULL GROUP BY tender_id
      )
      ORDER BY rowid LIMIT 25
    `).all(now);
    return rows.map(row => ({
      event: JSON.parse(String(row.event)),
      attemptedAt: row.attempted_at === null ? null : Number(row.attempted_at),
    }));
  }

  startDelivery(id: string, now: number): void {
    this.db.prepare('UPDATE outbox SET attempted_at = ?, next_attempt_at = ? WHERE id = ?')
      .run(now, now + DELIVERY_RETRY_MS, id);
  }

  delivered(id: string): void {
    this.db.prepare('UPDATE outbox SET delivered_at = ? WHERE id = ?').run(Date.now(), id);
  }

  retry(id: string, nextAt: number, ambiguous: boolean): void {
    this.db.prepare(
      'UPDATE outbox SET next_attempt_at = ?, attempted_at = CASE WHEN ? THEN attempted_at ELSE NULL END WHERE id = ?',
    ).run(nextAt, Number(ambiguous), id);
  }

  pendingCount(): number {
    return Number(this.db.prepare('SELECT COUNT(*) AS count FROM outbox WHERE delivered_at IS NULL').get()?.count);
  }
}
