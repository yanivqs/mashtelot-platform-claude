import { describe, expect, it } from 'vitest';
import { clientIp, guardCatalogQuery, MAX_FACETS, MAX_QUERY_LENGTH, RateLimiter } from './crawl-guard';

const guard = (qs: string) => guardCatalogQuery(new URLSearchParams(qs));

describe('guardCatalogQuery', () => {
  it('passes the URLs the catalog itself builds', () => {
    for (const qs of [
      'category=trees',
      'q=ורד&sort=price_asc',
      'letter=א&page=2',
      'light=sun&water=low&season=spring',
      'brand=topik',
      'type=שיח',
      'utm_source=facebook&fbclid=abc&category=trees',
    ]) {
      expect(guard(qs), qs).toEqual({ action: 'ok' });
    }
  });

  it('strips unknown params, invalid values, empty values and duplicates', () => {
    expect(guard('category=trees&foo=1')).toEqual({ action: 'redirect', search: '?category=trees' });
    expect(guard('light=moon')).toEqual({ action: 'redirect', search: '' });
    expect(guard('sort=random&page=abc&letter=zz')).toEqual({ action: 'redirect', search: '' });
    expect(guard('q=&category=trees')).toEqual({ action: 'redirect', search: '?category=trees' });
    expect(guard('light=sun&light=shade')).toEqual({ action: 'redirect', search: '?light=sun' });
  });

  it('caps facet count, page number and search length', () => {
    const facets = 'light=sun&water=low&season=spring&color=red&growth=fast&native=yes';
    const r = guard(facets);
    expect(r.action).toBe('redirect');
    const kept = new URLSearchParams(r.action === 'redirect' ? r.search : '');
    expect([...kept.keys()].length).toBe(MAX_FACETS);
    expect(guard('page=999999')).toEqual({ action: 'redirect', search: '' });
    const long = guard(`q=${'א'.repeat(200)}`);
    expect(long.action === 'redirect' && new URLSearchParams(long.search).get('q')!.length).toBe(MAX_QUERY_LENGTH);
  });
});

describe('RateLimiter', () => {
  it('allows up to the limit per window, then blocks until the window resets', () => {
    const rl = new RateLimiter(3, 60_000);
    expect([1, 2, 3].map(() => rl.allow('ip', 0))).toEqual([true, true, true]);
    expect(rl.allow('ip', 1_000)).toBe(false);
    expect(rl.allow('other', 1_000)).toBe(true);
    expect(rl.allow('ip', 60_000)).toBe(true);
  });

  it('does not grow without bound', () => {
    const rl = new RateLimiter(1, 60_000, 100);
    for (let i = 0; i < 1_000; i++) rl.allow(`ip${i}`, 0);
    expect((rl as unknown as { hits: Map<string, unknown> }).hits.size).toBeLessThanOrEqual(100);
  });
});

describe('clientIp', () => {
  it('takes the first forwarded address', () => {
    expect(clientIp(new Headers({ 'x-forwarded-for': '1.2.3.4, 10.0.0.1' }))).toBe('1.2.3.4');
    expect(clientIp(new Headers({ 'x-real-ip': '5.6.7.8' }))).toBe('5.6.7.8');
    expect(clientIp(new Headers())).toBe('unknown');
  });
});
