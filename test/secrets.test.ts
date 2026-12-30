import { afterEach, describe, expect, it } from 'vitest';
import { maskParams, withoutSecrets, withoutSecretsInText } from '../src/secrets.js';

const CODE = 'x1'.repeat(10);

describe('maskParams', () => {
  afterEach(() => {
    maskParams();
  });

  it.each([
    ['/a?folio=1&page=2', '/a?folio=[Filtered]&page=2'],
    [
      '/a?FOLIO=x&folio[]=y&folio[1]=z',
      '/a?FOLIO=[Filtered]&folio[]=[Filtered]&folio[1]=[Filtered]',
    ],
    ['/a?user-rfc=x#userRfc=y', '/a?user-rfc=[Filtered]#userRfc=[Filtered]'],
    ['/l?next=%2Fa%3Ffolio%3D1', '/l?next=%2Fa%3Ffolio%3D[Filtered]'],
    ['/a?user+rfc=x&user%20rfc=y', '/a?user+rfc=[Filtered]&user%20rfc=[Filtered]'],
    [
      '/a?order[folio]=x&order%5Bfolio%5D[]=y',
      '/a?order[folio]=[Filtered]&order%5Bfolio%5D[]=[Filtered]',
    ],
    ['/a?folio=A;91?2;&page=2', '/a?folio=[Filtered]&page=2'],
    ['/a?folio=;91&page=2', '/a?folio=[Filtered]&page=2'],
    ['/a?folio=A;page=2', '/a?folio=[Filtered];page=2'],
    ['/l?next=%2Fa%3Ffolio%3DA%26c%3DJos%E9', '/l?next=%2Fa%3Ffolio%3D[Filtered]%26c%3DJos%25E9'],
  ])('masks what the app names: %s', (url, want) => {
    maskParams(['folio', 'user_rfc']);
    expect(withoutSecrets(url)).toBe(want);
    expect(withoutSecrets(want)).toBe(want);
  });

  it('leaves names that only look alike', () => {
    maskParams(['folio']);
    const url = '/a?folios=1&folio2=2&portfolio=3&q=folio';
    expect(withoutSecrets(url)).toBe(url);
  });

  it.each([[['folio', undefined, null, 5, '', '--']], ['folio'], [new Set(['folio'])]])(
    'skips what is not a name instead of failing: %o',
    (names) => {
      maskParams(names);
      expect(withoutSecrets('/a?folio=1&5=x&=y&page=2')).toBe('/a?folio=[Filtered]&5=x&=y&page=2');
    },
  );

  it.each([[undefined], [null], [true], [7], [{}]])('takes %o as no names', (names) => {
    maskParams(names);
    expect(withoutSecrets('/a?folio=1')).toBe('/a?folio=1');
  });

  it('masks the URLs inside prose and keeps the prose', () => {
    maskParams(['folio']);
    expect(
      withoutSecretsInText(`GET "/a?folio=1" failed; see <https://a.test/?page=2&folio=3>`),
    ).toBe(`GET "/a?folio=[Filtered]" failed; see <https://a.test/?page=2&folio=[Filtered]>`);
  });

  it('replaces the previous list', () => {
    maskParams(['folio']);
    maskParams();
    expect(withoutSecrets('/a?folio=1&token=x')).toBe('/a?folio=1&token=[Filtered]');
  });
});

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

  it.each([[[]], [['folio']]])('reads a long URL once, whatever it is made of (%o)', (names) => {
    maskParams(names);
    const units = ['?', '?a=', '%25', '&token', '://a:', '?a=%3Fb%3D', '1', '[1.', 'a-_'];
    for (const unit of [...units, ';', '&folio=1;', '[]', '[a]', '%E9', ' ', '+', '=[Filtered];']) {
      const start = performance.now();
      withoutSecretsInText(`/x?${unit.repeat(200_000 / unit.length)}a=x`);
      expect(performance.now() - start, unit).toBeLessThan(1000);
    }
    maskParams();
  });
});

it.each(['password_confirmation', 'passwordConfirm', 'card_number', 'cvv', 'iban'])(
  'masks %s, as ingest does',
  (name) => {
    expect(withoutSecrets(`/pay?${name}=x1234`)).toBe(`/pay?${name}=[Filtered]`);
  },
);
