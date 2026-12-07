import { describe, expect, it } from 'vitest';
import { alertsToSend, evaluateHealth, thresholdsFromEnv, type HealthSnapshot } from './health-check';

const T = thresholdsFromEnv({});
const base: HealthSnapshot = {
  calls: 1_000,
  rows: 10_000,
  statsReset: '2026-12-01T00:00:00.000Z',
  dbMb: 100,
  storageMb: 300,
  failedJobs: 0,
};
const at = (h: number) => new Date(Date.UTC(2026, 11, 7, h));

describe('evaluateHealth', () => {
  it('quiet day: rates computed, no alerts', () => {
    const r = evaluateHealth({ at: at(0), snapshot: base }, { ...base, calls: 11_000, rows: 210_000 }, at(1), T);
    expect(r.rowsPerDay).toBe(200_000 * 24);
    expect(r.callsPerDay).toBe(10_000 * 24);
    expect(r.alerts).toEqual([]);
  });

  it('the December 2026 crawler pattern raises a rows alert within an hour', () => {
    // ~36 full catalog loads a minute, ~3,000 rows each
    const r = evaluateHealth({ at: at(0), snapshot: base }, { ...base, calls: 50_000, rows: 10_000 + 36 * 60 * 3_000 }, at(1), T);
    expect(r.alerts.map((a) => a.key)).toContain('rows');
  });

  it('no rate when stats were reset, counters went backwards, or too little time passed', () => {
    expect(evaluateHealth({ at: at(0), snapshot: base }, { ...base, statsReset: 'x', rows: 1e9 }, at(1), T).rowsPerDay).toBeNull();
    expect(evaluateHealth({ at: at(0), snapshot: base }, { ...base, rows: 5 }, at(1), T).rowsPerDay).toBeNull();
    expect(
      evaluateHealth({ at: at(0), snapshot: base }, { ...base, rows: 1e9 }, new Date(at(0).getTime() + 60_000), T).rowsPerDay,
    ).toBeNull();
    expect(evaluateHealth(null, base, at(1), T).rowsPerDay).toBeNull();
  });

  it('size and failed-job alerts', () => {
    const r = evaluateHealth(null, { ...base, dbMb: 450, storageMb: 900, failedJobs: 2 }, at(1), T);
    expect(r.alerts.map((a) => a.key).sort()).toEqual(['db', 'jobs', 'storage']);
  });

  it('thresholds come from env when valid', () => {
    expect(thresholdsFromEnv({ HEALTH_MAX_DB_MB: '6000', HEALTH_MAX_STORAGE_MB: 'abc' })).toMatchObject({ dbMb: 6000, storageMb: 800 });
  });
});

describe('alertsToSend', () => {
  const rows = { key: 'rows' as const, message: '' };
  const db = { key: 'db' as const, message: '' };
  it('repeats a load alert after 6 hours and a size alert after a week', () => {
    expect(alertsToSend([rows, db], {}, at(10))).toHaveLength(2);
    expect(alertsToSend([rows, db], { rows: at(5), db: at(5) }, at(10))).toEqual([]);
    expect(alertsToSend([rows, db], { rows: at(4), db: at(4) }, at(10))).toEqual([rows]);
  });
});
