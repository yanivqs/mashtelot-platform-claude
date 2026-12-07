import { describe, expect, it } from 'vitest';
import { botBlockingMode, isBlockedBot } from './bot-block';

const CLOSED = { allowSearchEngines: false };
const OPEN = { allowSearchEngines: true };

const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const IPHONE =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1';
const GOOGLE = 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)';

describe('isBlockedBot', () => {
  it('lets real browsers through', () => {
    expect(isBlockedBot(CHROME, CLOSED)).toBe(false);
    expect(isBlockedBot(IPHONE, CLOSED)).toBe(false);
  });

  it('blocks crawlers, AI bots, HTTP libraries and an empty user agent', () => {
    for (const ua of [
      'Mozilla/5.0 (compatible; AhrefsBot/7.0; +http://ahrefs.com/robot/)',
      'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2; +https://openai.com/gptbot)',
      'Mozilla/5.0 (compatible; ClaudeBot/1.0; +claudebot@anthropic.com)',
      'Mozilla/5.0 (Linux; Android 5.0) AppleWebKit/537.36 (KHTML, like Gecko) Mobile Safari/537.36 (compatible; Bytespider; spider-feedback@bytedance.com)',
      'meta-externalagent/1.1 (+https://developers.facebook.com/docs/sharing/webmasters/crawler)',
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/131.0.0.0 Safari/537.36',
      'python-requests/2.32.3',
      'curl/8.7.1',
      'Go-http-client/2.0',
      'Scrapy/2.11 (+https://scrapy.org)',
      '',
      null,
    ]) {
      expect(isBlockedBot(ua, CLOSED), String(ua)).toBe(true);
    }
  });

  it('blocks search engines until launch, then lets them in (scrapers stay blocked)', () => {
    expect(isBlockedBot(GOOGLE, CLOSED)).toBe(true);
    expect(isBlockedBot('Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)', CLOSED)).toBe(true);
    expect(isBlockedBot(GOOGLE, OPEN)).toBe(false);
    expect(isBlockedBot('Mozilla/5.0 (compatible; AhrefsBot/7.0; +http://ahrefs.com/robot/)', OPEN)).toBe(true);
  });

  it('keeps link previews in chats working', () => {
    expect(isBlockedBot('WhatsApp/2.23.20.0', CLOSED)).toBe(false);
    expect(isBlockedBot('facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)', CLOSED)).toBe(false);
    expect(isBlockedBot('TelegramBot (like TwitterBot)', CLOSED)).toBe(false);
  });
});

describe('botBlockingMode', () => {
  it('is on in production only, with search engines open after launch', () => {
    expect(botBlockingMode({})).toBeNull();
    expect(botBlockingMode({ VERCEL_ENV: 'preview' })).toBeNull();
    expect(botBlockingMode({ VERCEL_ENV: 'production' })).toEqual({ allowSearchEngines: false });
    expect(botBlockingMode({ VERCEL_ENV: 'production', ALLOW_SEARCH_ENGINES: '1' })).toEqual({ allowSearchEngines: true });
  });
});
