import { describe, expect, it } from 'vitest';

import { PopupMatcher, isCrossSite, isPopupRuleList, urlFilterToRegExp, type PopupRule } from './popup-rules.js';

let nextId = 1;
const rule = (
  urlFilter: string,
  extra: Partial<PopupRule['condition']> = {},
  action: 'block' | 'allow' = 'block',
  priority = action === 'allow' ? 2 : 1,
): PopupRule => ({ id: nextId++, priority, action: { type: action }, condition: { urlFilter, ...extra } });

describe('urlFilterToRegExp()', () => {
  const t = (f: string, url: string) => urlFilterToRegExp(f)!.test(url);

  it('|| anchors to the domain or any subdomain', () => {
    expect(t('||pop.example^', 'https://pop.example/x')).toBe(true);
    expect(t('||pop.example^', 'https://a.b.pop.example/')).toBe(true);
    expect(t('||pop.example^', 'https://notpop.example/')).toBe(false);
    expect(t('||pop.example^', 'https://pop.example.com/')).toBe(false);
    expect(t('||pop.example^', 'https://site.com/?u=https://pop.example/')).toBe(false);
  });

  it('^ matches a separator or the end of the URL', () => {
    expect(t('||pop.example^', 'https://pop.example')).toBe(true);
    expect(t('||pop.example^', 'https://pop.example:8080/')).toBe(true);
    expect(t('/ad^', 'https://x.com/ad?')).toBe(true);
    expect(t('/ad^', 'https://x.com/ads')).toBe(false);
  });

  it('handles |, * and regex metacharacters literally', () => {
    expect(t('|https://x.com/', 'https://x.com/a')).toBe(true);
    expect(t('|https://x.com/', 'http://y.com/https://x.com/')).toBe(false);
    expect(t('&zoneid=*&ad_', 'https://x.com/?a=1&zoneid=5&ad_x=1')).toBe(true);
    expect(t('.php?id=', 'https://x.com/a.php?id=1')).toBe(true);
    expect(t('.php?id=', 'https://x.com/aXphpYid=1')).toBe(false);
    expect(t('/end|', 'https://x.com/end')).toBe(true);
    expect(t('/end|', 'https://x.com/end/more')).toBe(false);
  });

  it('is case-insensitive unless asked otherwise', () => {
    expect(urlFilterToRegExp('/Pop/')!.test('https://x.com/pop/')).toBe(true);
    expect(urlFilterToRegExp('/Pop/', true)!.test('https://x.com/pop/')).toBe(false);
  });
});

describe('PopupMatcher', () => {
  it('blocks a matching popup and ignores others', () => {
    const m = new PopupMatcher([rule('||pop.example^')]);
    expect(m.match('https://pop.example/land', 'https://news.example/')).toBe('block');
    expect(m.match('https://fine.example/', 'https://news.example/')).toBeNull();
    expect(m.match('about:blank', 'https://news.example/')).toBeNull();
  });

  it('matches regex rules, and skips ones that do not parse', () => {
    const re = (regexFilter: string): PopupRule => ({
      id: 1, priority: 1, action: { type: 'block' }, condition: { regexFilter },
    });
    const m = new PopupMatcher([re('^https?:\\/\\/.*\\.(club|top)\\/'), re('([')]);
    expect(m.size).toBe(1);
    expect(m.match('https://x.TOP/a', null)).toBe('block');
    expect(m.match('https://x.example/a', null)).toBeNull();
  });

  it('applies domain= to the opener page', () => {
    const m = new PopupMatcher([rule('||pop.example^', { initiatorDomains: ['streams.example'] })]);
    expect(m.match('https://pop.example/', 'https://www.streams.example/watch')).toBe('block');
    expect(m.match('https://pop.example/', 'https://other.example/')).toBeNull();
    expect(m.match('https://pop.example/', null)).toBeNull();
  });

  it('honours excluded opener domains', () => {
    const m = new PopupMatcher([rule('/go/', { excludedInitiatorDomains: ['shop.example'] })]);
    expect(m.match('https://x.example/go/', 'https://shop.example/')).toBeNull();
    expect(m.match('https://x.example/go/', 'https://blog.example/')).toBe('block');
  });

  it('judges third-party against the opener', () => {
    const m = new PopupMatcher([rule('/landing', { domainType: 'thirdParty' })]);
    expect(m.match('https://ads.net/landing', 'https://news.example/')).toBe('block');
    expect(m.match('https://www.news.example/landing', 'https://news.example/')).toBeNull();
    expect(m.match('https://ads.net/landing', null)).toBeNull();
  });

  it('lets an exception win at equal or higher priority, but not over $important', () => {
    const block = rule('||pop.example^');
    const allow = rule('||pop.example^', { initiatorDomains: ['tickets.example'] }, 'allow');
    const m = new PopupMatcher([block, allow]);
    expect(m.match('https://pop.example/', 'https://tickets.example/')).toBe('allow');
    expect(m.match('https://pop.example/', 'https://news.example/')).toBe('block');

    const important = rule('||pop.example^', {}, 'block', 3);
    expect(new PopupMatcher([important, allow]).match('https://pop.example/', 'https://tickets.example/')).toBe('block');
  });
});

describe('isCrossSite()', () => {
  it('compares registrable domains', () => {
    expect(isCrossSite('https://ads.example/x', 'https://comic.test/')).toBe(true);
    expect(isCrossSite('https://img.comic.com/x', 'https://www.comic.com/')).toBe(false);
    expect(isCrossSite('http://127.0.0.1/a', 'http://127.0.0.1:81/b')).toBe(false);
    expect(isCrossSite('about:blank', 'https://comic.com/')).toBe(false);
  });
});

describe('isPopupRuleList()', () => {
  it('accepts compiler output and rejects junk', () => {
    expect(isPopupRuleList([rule('||a^')])).toBe(true);
    expect(isPopupRuleList([])).toBe(true);
    expect(isPopupRuleList({})).toBe(false);
    expect(isPopupRuleList([{ id: 1 }])).toBe(false);
  });
});
