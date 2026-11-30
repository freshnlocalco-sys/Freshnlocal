import React from 'react';
import { Leaf } from 'lucide-react';

/**
 * What a product shows when it has no image, and its category has none to fall
 * back on either (36 products on the shop, 30 Nov 2026).
 *
 * Rendering <img src=""> instead made React warn, made the browser re-request
 * the page, and left the card's loading shimmer running for ever because the
 * image never loaded. This is a plain block that needs no network at all.
 */
export function NoImage({ name, className = '' }: { name?: string; className?: string }) {
  return (
    <div
      role="img"
      aria-label={name ? `${name}: no photo yet` : 'No photo yet'}
      className={`flex flex-col items-center justify-center gap-1.5 bg-secondary/40 text-muted-foreground ${className}`}
    >
      <Leaf className="w-8 h-8 opacity-40" aria-hidden="true" />
      {name && (
        <span className="px-3 text-center text-[10px] font-bold uppercase tracking-wider line-clamp-2 opacity-70">{name}</span>
      )}
    </div>
  );
}
