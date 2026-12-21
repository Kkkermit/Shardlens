import { describe, expect, it } from 'vitest';
import { nextSort } from '../src/table-sort';

describe('sorting a table by its headers', () => {
  it('starts a column in its own direction and flips it on the next click', () => {
    expect(nextSort(undefined, 'name', 'asc')).toEqual({ key: 'name', dir: 'asc' });
    expect(nextSort({ key: 'members', dir: 'desc' }, 'name', 'asc')).toEqual({ key: 'name', dir: 'asc' });
    expect(nextSort({ key: 'name', dir: 'asc' }, 'name', 'asc')).toEqual({ key: 'name', dir: 'desc' });
    expect(nextSort({ key: 'runs', dir: 'desc' }, 'runs', 'desc')).toEqual({ key: 'runs', dir: 'asc' });
  });
});
