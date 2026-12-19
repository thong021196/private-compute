'use client';

import NextLink from 'next/link';
import { useRouter } from 'next/navigation';
import { type ComponentProps, useRef } from 'react';

type Props = ComponentProps<typeof NextLink>;

/**
 * `next/link` that prefetches on intent (pointer over, keyboard focus, touch start) instead of on viewport.
 *
 * Viewport prefetch sends one server request per visible link: a 25-row machines page fired 33 of them, which at
 * 10,000 users costs more than the pages themselves. Prefetching when the person is about to click keeps
 * navigation instant for the link they actually choose. Pass `prefetch` explicitly to override.
 */
export default function Link({ prefetch, onMouseEnter, onFocus, onTouchStart, ...props }: Props) {
  const router = useRouter();
  const warmed = useRef(false);
  const warm = () => {
    if (warmed.current || prefetch === false || typeof props.href !== 'string') return;
    warmed.current = true;
    router.prefetch(props.href);
  };
  return (
    <NextLink
      {...props}
      prefetch={prefetch ?? false}
      onMouseEnter={(e) => {
        warm();
        onMouseEnter?.(e);
      }}
      onFocus={(e) => {
        warm();
        onFocus?.(e);
      }}
      onTouchStart={(e) => {
        warm();
        onTouchStart?.(e);
      }}
    />
  );
}
