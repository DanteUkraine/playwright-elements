import { test, expect } from '@playwright/test';
import {
  createStrippableAttribute,
  createTestIds,
  omitTestIdAttribute,
  quote,
  testIds,
  TEST_IDS_ENABLED,
} from '../src/strippable';
import { sid, factory } from '../src/builder';

test.describe('createStrippableAttribute', () => {
  test.describe('flag resolution (R3/R4)', () => {
    test('TEST_IDS_ENABLED is observable (R5)', () => {
      expect(typeof TEST_IDS_ENABLED).toBe('boolean');
    });

    test('canonical testIds.enabled matches TEST_IDS_ENABLED', () => {
      expect(testIds.enabled).toBe(TEST_IDS_ENABLED);
    });
  });

  test.describe('emission (enabled: true)', () => {
    const enabled = createStrippableAttribute('data-testid', { enabled: true });

    test('props returns object with attribute (R6)', () => {
      const id = sid('submit-button');
      expect(enabled.props(id)).toEqual({ 'data-testid': 'submit-button' });
    });

    test('props accepts plain string (A7)', () => {
      expect(enabled.props('my-id')).toEqual({ 'data-testid': 'my-id' });
    });

    test('value returns the id string (A4)', () => {
      const id = sid('my-button');
      expect(enabled.value(id)).toBe('my-button');
    });

    test('value accepts plain string (A7)', () => {
      expect(enabled.value('plain-string')).toBe('plain-string');
    });
  });

  test.describe('stripping (enabled: false)', () => {
    const stripped = createStrippableAttribute('data-testid', { enabled: false });

    test('props returns frozen empty object (R6, R8)', () => {
      const id = sid('submit-button');
      const result = stripped.props(id);
      expect(result).toEqual({});
      expect(Object.isFrozen(result)).toBe(true);
    });

    test('value returns undefined (R6)', () => {
      const id = sid('my-button');
      expect(stripped.value(id)).toBeUndefined();
    });

    test('stripped props is the same frozen instance (R8)', () => {
      const a = stripped.props(sid('a'));
      const b = stripped.props(sid('b'));
      expect(a).toBe(b);
    });
  });

  test.describe('selectors are NEVER stripped (R1)', () => {
    const enabled = createStrippableAttribute('data-testid', { enabled: true });
    const stripped = createStrippableAttribute('data-testid', { enabled: false });

    test('selector produces identical result across modes (R1, AC4)', () => {
      const id = sid('submit-button');
      expect(enabled.selector(id)).toBe(stripped.selector(id));
      expect(enabled.selector(id)).toBe('[data-testid="submit-button"]');
    });

    test('prefixSelector produces identical result across modes (R1)', () => {
      const f = factory('btn');
      expect(enabled.prefixSelector(f)).toBe(stripped.prefixSelector(f));
      expect(enabled.prefixSelector(f)).toBe('[data-testid^="btn-"]');
    });

    test('prefixSelector throws for empty prefix', () => {
      const f = factory('btn');
      const bare = { ...f, prefix: '' } as typeof f;
      expect(() => stripped.prefixSelector(bare)).toThrow('requires a non-empty prefix');
    });

    test('containsSelector produces identical result across modes', () => {
      expect(enabled.containsSelector('user')).toBe(stripped.containsSelector('user'));
      expect(enabled.containsSelector('user')).toBe('[data-testid*="user"]');
    });

    test('endsWithSelector produces identical result across modes', () => {
      expect(enabled.endsWithSelector('-btn')).toBe(stripped.endsWithSelector('-btn'));
      expect(enabled.endsWithSelector('-btn')).toBe('[data-testid$="-btn"]');
    });

    test('anySelector produces identical result across modes', () => {
      expect(enabled.anySelector()).toBe(stripped.anySelector());
      expect(enabled.anySelector()).toBe('[data-testid]');
    });
  });

  test.describe('custom attribute name (A5)', () => {
    test('createStrippableAttribute with custom attribute', () => {
      const qa = createStrippableAttribute('data-qa', { enabled: true });
      const id = sid('submit');
      expect(qa.props(id)).toEqual({ 'data-qa': 'submit' });
      expect(qa.selector(id)).toBe('[data-qa="submit"]');
    });

    test('createTestIds factory', () => {
      const myIds = createTestIds({ attribute: 'data-pw', enabled: true });
      const id = sid('login');
      expect(myIds.props(id)).toEqual({ 'data-pw': 'login' });
      expect(myIds.selector(id)).toBe('[data-pw="login"]');
      expect(myIds.value(id)).toBe('login');
    });

    test('createTestIds with enabled: false strips', () => {
      const myIds = createTestIds({ attribute: 'data-pw', enabled: false });
      expect(myIds.props(sid('x'))).toEqual({});
      expect(myIds.value(sid('x'))).toBeUndefined();
    });
  });

  test.describe('never-strip policy (enabled: true)', () => {
    test('enabled: true overrides global flag', () => {
      const alwaysOn = createStrippableAttribute('data-section-kind', { enabled: true });
      expect(alwaysOn.enabled).toBe(true);
      expect(alwaysOn.props(sid('hero'))).toEqual({ 'data-section-kind': 'hero' });
    });
  });

  test.describe('selector escaping', () => {
    test('selector escapes quotes in id values', () => {
      const attr = createStrippableAttribute('data-testid', { enabled: true });
      expect(attr.selector('id"with"quotes')).toBe('[data-testid="id\\"with\\"quotes"]');
    });

    test('selector escapes backslashes', () => {
      const attr = createStrippableAttribute('data-testid', { enabled: true });
      expect(attr.selector('back\\slash')).toBe('[data-testid="back\\\\slash"]');
    });
  });
});

test.describe('quote (CSS attribute selector value)', () => {
  test('wraps the value in double quotes', () => {
    expect(quote('plain')).toBe('"plain"');
    expect(quote('')).toBe('""');
  });

  test('escapes backslashes before quotes, so the selector stays parseable', () => {
    expect(quote('say "hi"')).toBe('"say \\"hi\\""');
    // Backslash first: quoting 'a\"' must not leave a dangling escape.
    expect(quote('back\\slash')).toBe('"back\\\\slash"');
    expect(quote('mixed\\"x')).toBe('"mixed\\\\\\"x"');
  });

  test('matches the escaping used by a strippable selector', () => {
    const attr = createStrippableAttribute('data-testid', { enabled: true });
    expect(attr.selector('id"q')).toBe(`[data-testid=${quote('id"q')}]`);
  });
});

test.describe('omitTestIdAttribute (verified forwarding helper)', () => {
  test('strip=true removes the reserved key case-insensitively and keeps the rest in order', () => {
    const out = omitTestIdAttribute({ title: 'a', 'data-testid': 'x', 'DATA-TESTID': 'y', 'Data-TestId': 'z', id: 'b' }, 'data-testid', true);
    expect(out).toEqual({ title: 'a', id: 'b' });
    expect(Object.keys(out)).toEqual(['title', 'id']);
  });

  test('strip=false (the runtime default when enabled) returns the same object', () => {
    const props = { 'data-testid': 'x', title: 'a' };
    expect(omitTestIdAttribute(props, 'data-testid', false)).toBe(props);
  });

  test('the default flag keeps props when test IDs are enabled', () => {
    const props = { 'data-testid': 'x', title: 'a' };
    const out = omitTestIdAttribute(props);
    if (TEST_IDS_ENABLED) expect(out).toBe(props);
    else expect(out).toEqual({ title: 'a' });
  });

  test('a custom attribute is stripped, others kept', () => {
    const out = omitTestIdAttribute({ 'data-qa': 'x', 'DATA-QA': 'y', title: 'a' }, 'data-qa', true);
    expect(out).toEqual({ title: 'a' });
  });

  test('own symbol keys and an own `__proto__` key survive the copy', () => {
    // `Object.fromEntries` creates REAL own properties, `__proto__` included -
    // the E2E lane hands the object over untouched, so the stripping copy has to
    // carry the same own enumerable keys.
    const marker = Symbol('own-marker');
    const props: Record<PropertyKey, string> = Object.fromEntries([
      ['title', 'kept'],
      ['__proto__', 'proto-marker'],
      ['data-testid', 'removed'],
    ]);
    props[marker] = 'symbol-marker';
    const out = omitTestIdAttribute(props, 'data-testid', true) as Record<PropertyKey, string>;

    expect(Object.hasOwn(out, marker)).toBe(true);
    expect(out[marker]).toBe('symbol-marker');
    expect(Object.hasOwn(out, '__proto__')).toBe(true);
    expect(Object.getOwnPropertyDescriptor(out, '__proto__')?.value).toBe('proto-marker');
    // The copy keeps an ordinary prototype: `__proto__` is a plain own key, not
    // a re-pointed prototype.
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(Object.hasOwn(out, 'title')).toBe(true);
    expect(Object.hasOwn(out, 'data-testid')).toBe(false);
    expect(Object.getOwnPropertyNames(out).sort()).toEqual(['__proto__', 'title']);
  });

  test('the copied keys stay enumerable, writable and configurable like the source', () => {
    const out = omitTestIdAttribute({ title: 'a', n: 1 }, 'data-testid', true) as Record<string, unknown>;
    const descriptor = Object.getOwnPropertyDescriptor(out, 'title');
    expect(descriptor).toEqual({ value: 'a', enumerable: true, writable: true, configurable: true });
    // A non-enumerable own key is not copied, exactly as a spread would skip it.
    const hidden = Object.defineProperty({ title: 'a' }, 'secret', { value: 1, enumerable: false });
    expect(Object.hasOwn(omitTestIdAttribute(hidden, 'data-testid', true), 'secret')).toBe(false);
  });

  test('getters are read once, like a spread would, and ref/handlers/ARIA pass through', () => {
    let reads = 0;
    const props = { get label() { reads++; return 'L'; }, ref: () => undefined, onClick: () => undefined, 'aria-label': 'x' };
    const out = omitTestIdAttribute(props, 'data-testid', true) as typeof props;
    expect(reads).toBe(1);
    expect(out.label).toBe('L');
    expect(out['aria-label']).toBe('x');
    expect(typeof out.onClick).toBe('function');
  });
});
