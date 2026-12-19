'use client';

import { useRef } from 'react';

/** Keeps the latest value in a ref so effects can read it without re-running. */
export function useLatest<T>(value: T) {
  const ref = useRef(value);
  ref.current = value;
  return ref;
}
