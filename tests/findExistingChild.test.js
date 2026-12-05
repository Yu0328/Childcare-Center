import { describe, it, expect } from 'vitest';
import { findExistingChild } from '../src/domain/findExistingChild.js';

describe('findExistingChild', () => {
  const children = [
    { id: 1, name: '王小明 ', birthDate: '2024-03-05' },
    { id: 2, name: '林小美', birthDate: undefined },
    { id: 3, name: '陳小安', birthDate: '2024-01-01' },
  ];

  it('ignores whitespace in names', () => {
    expect(findExistingChild(children, { name: '王小明', birthDate: '2024-03-05' })?.id).toBe(1);
  });

  it('matches a child with no saved birth date by name', () => {
    expect(findExistingChild(children, { name: '林小美', birthDate: '2024-06-01' })?.id).toBe(2);
  });

  it('still tells apart same-name children with different birth dates', () => {
    expect(findExistingChild(children, { name: '陳小安', birthDate: '2023-01-01' })).toBeUndefined();
  });
});
