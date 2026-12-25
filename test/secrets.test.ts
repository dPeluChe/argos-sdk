import { describe, expect, it } from 'vitest';
import { withoutSecrets } from '../src/secrets.js';

const CODE = 'x1'.repeat(10);

describe('withoutSecrets', () => {
  it.each([
    ['/reset?token=8f3c&lang=es', '/reset?token=[Filtered]&lang=es'],
    ['/a?API-KEY=b;user[token]=c', '/a?API-KEY=[Filtered];user[token]=[Filtered]'],
    ['/a?user%5Bpassword%5D=c&tok%65n=d', '/a?user%5Bpassword%5D=[Filtered]&tok%65n=[Filtered]'],
    ['/login?next=/invite?token=8f3c', '/login?next=/invite?token=[Filtered]'],
    [
      '/login?next=%2Finvite%3Ftoken%3D8f3c%26a%3D1&b=2',
      '/login?next=%2Finvite%3Ftoken%3D[Filtered]%26a%3D1&b=2',
    ],
    [
      '/l?u=%2Fl%3Fu%3D%252Fr%253Ftoken%253D8f3c',
      '/l?u=%2Fl%3Fu%3D%252Fr%253Ftoken%253D[Filtered]',
    ],
    ['/auth/confirm?token_hash=8f3c&type=email', '/auth/confirm?token_hash=[Filtered]&type=email'],
    [
      `/action?oobCode=${CODE}&__clerk_ticket=${CODE}`,
      '/action?oobCode=[Filtered]&__clerk_ticket=[Filtered]',
    ],
    [
      `/cb#code=${CODE}&otp=4930&sig=9ad1&pwd=abc`,
      '/cb#code=[Filtered]&otp=[Filtered]&sig=[Filtered]&pwd=[Filtered]',
    ],
    ['https://ana:hunter2@a.test/x?y=1', 'https://ana:[Filtered]@a.test/x?y=1'],
  ])('masks %s', (url, want) => {
    expect(withoutSecrets(url)).toBe(want);
    expect(withoutSecrets(want)).toBe(want);
  });

  it.each([
    '/list?page_token=abc&nextToken=d&continuation_token=e&tokens=812',
    '/shop?code=MX&ticket=1234&otp=sms&auth=google&pass=2&forgot_password=1',
    '/o?key=uploads/2026/a-very-long-name-of-a-photo-0001.png&q=token',
    '/a?next=%2Fpricing%3Futm_source%3Dx&bad=%zz&empty_token=',
    'https://a.test:8443/x@y',
    '?u=https://x.test:80&email=a@b.test',
  ])('leaves %s', (url) => {
    expect(withoutSecrets(url)).toBe(url);
  });

  it('reads a long URL once, whatever it is made of', () => {
    for (const unit of ['?', '?a=', '%25', '&token', '://a:', '?a=%3Fb%3D', '1', '[1.', 'a-_']) {
      const start = performance.now();
      withoutSecrets(`/x?${unit.repeat(200_000 / unit.length)}a=x`);
      expect(performance.now() - start, unit).toBeLessThan(1000);
    }
  });
});
