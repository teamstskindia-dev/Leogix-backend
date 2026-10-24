import { currentDateLine, isMultiPart, needsWebSearch } from './web-search.js';

describe('needsWebSearch', () => {
  it.each([
    ['What is the latest news about India?', 'general'],
    ['aaj ki taaza khabar batao', 'general'],
    ["Who won yesterday's IPL match?", 'general'],
    ['India vs Australia match ka score kya hai abhi', 'casual'],
    ['Delhi weather today', 'general'],
    ['aaj Delhi ka mausam kaisa hai', 'casual'],
    ['gold price today in Mumbai', 'general'],
    ['petrol ka rate kitna hai aaj', 'general'],
    ['Bitcoin price right now', 'research'],
    ['What is the latest version of Next.js?', 'technical_analysis'],
    ['search karo iPhone 18 launch date', 'general'],
    ['Google karke batao Tata Motors share price', 'general'],
    ['abhi market mein kya chal raha hai', 'general'],
    // "bug" makes the rules call these debugging, but they ask about recent news
    ['ok scan the internet and tell me about a recent php bug/vulnerability that put the majority of php running web apps at risk', 'debugging'],
    ['can you explain in simple terms for what was the latest php bug that put most php apps at risk', 'debugging'],
    ['no i am talking about the php bug that has been in news in the last month', 'debugging'],
    ['Any recent CVE in OpenSSL?', 'technical_analysis'],
    ['check the web for Node 26 release notes', 'coding'],
    ['find online the best laptops under 60000', 'general'],
  ] as const)('searches: %s', (q, task) => {
    expect(needsWebSearch(q, task)).toBe(true);
  });

  it.each([
    ['hi', 'casual'],
    ['Explain photosynthesis in simple words', 'general'],
    ['aaj mujhe python sikhao', 'general'],
    ["Write an email for today's team meeting", 'writing'],
    ['Draft a leave letter for tomorrow', 'writing'],
    ['Fix this binary search function', 'coding'],
    ['What is the capital of France?', 'general'],
    ['Implement a search bar in React', 'coding'],
    ['Mujhe ek motivational quote do', 'casual'],
    ['Kal ka plan banane mein help karo', 'general'],
    // The user's own code, not news
    ['I have a new bug in my app since version 2, how do I debug it?', 'debugging'],
    ['Fix the security vulnerability in this login code', 'debugging'],
    ['My recent release crashes with TypeError', 'debugging'],
    ['Explain what a zero-day vulnerability is', 'general'],
  ] as const)('does not search: %s', (q, task) => {
    expect(needsWebSearch(q, task)).toBe(false);
  });
});

describe('currentDateLine', () => {
  it('gives the date and time in the user time zone', () => {
    const line = currentDateLine('Asia/Kolkata', new Date('2026-10-15T12:10:00Z'));
    expect(line).toContain('15 October 2026');
    expect(line).toMatch(/5:40\s*pm/i);
    expect(line).toContain('Asia/Kolkata');
  });

  it('falls back to India time for an unknown time zone', () => {
    expect(currentDateLine('Not/AZone', new Date('2026-10-15T12:10:00Z'))).toContain('Asia/Kolkata');
  });
});

describe('isMultiPart', () => {
  it.each(['latest version of laravel and nest js', 'gold, silver aur petrol ka rate', 'iPhone vs Pixel price', 'dono ka score'])(
    'several things: %s',
    (q) => expect(isMultiPart(q)).toBe(true),
  );
  it.each(['Hey how are you tell me today live current news', 'gold price today', 'latest Next.js version'])(
    'one thing: %s',
    (q) => expect(isMultiPart(q)).toBe(false),
  );
});
