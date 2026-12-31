import React, { useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { needsSearch, searchOptions, startingWith, type SelectOption } from '../lib/optionSearch';

/**
 * Every dropdown in the app: a <select> whose list, when it is a long one, has
 * a search bar on top (31 Dec 2026, owner's request; a list of 5 or fewer has
 * none, `needsSearch`). Written the same way as a <select>:
 *
 *   <SearchSelect value={v} onChange={e => setV(e.target.value)} className="…">
 *     <option value="">Choose…</option>
 *   </SearchSelect>
 *
 * searchSelect.test.ts refuses a plain <select>, so new dropdowns follow
 * the same rule. The ERP has the same component.
 *
 * The list is a browser popover: it is drawn above everything, so a pop-up or
 * a scrolling table never cuts it off, and Android's Back closes it.
 */
type Props = {
  value: string | number;
  /** Called with `e.target.value`, as a <select> does. */
  onChange: (e: React.ChangeEvent<HTMLSelectElement>) => void;
  /** <option>s only. */
  children: React.ReactNode;
  required?: boolean;
} & Pick<React.ButtonHTMLAttributes<HTMLButtonElement>,
  'id' | 'className' | 'title' | 'disabled' | 'autoFocus' | 'onClick' | 'onKeyDown' | 'aria-label' | 'aria-labelledby' | 'aria-describedby' | 'aria-invalid'>;

const textOf = (node: React.ReactNode): string =>
  React.Children.toArray(node).map(n => (typeof n === 'string' || typeof n === 'number' ? String(n) : React.isValidElement<{ children?: React.ReactNode }>(n) ? textOf(n.props.children) : '')).join('');

function readOptions(children: React.ReactNode): SelectOption[] {
  return React.Children.toArray(children).flatMap(child => {
    if (!React.isValidElement<{ value?: string | number; disabled?: boolean; children?: React.ReactNode }>(child)) return [];
    if (child.type !== 'option') return readOptions(child.props.children);
    const label = textOf(child.props.children);
    return [{ value: String(child.props.value ?? label), label, disabled: !!child.props.disabled }];
  });
}

export default function SearchSelect({ value, onChange, children, required, className = '', disabled, onClick, onKeyDown, ...rest }: Props) {
  const listId = useId();
  const options = readOptions(children);
  const current = String(value);
  // As a <select>: a value with no option of its own shows the first one.
  const shown = options.find(o => o.value === current) ?? options.find(o => !o.disabled) ?? options[0];
  const longest = options.reduce((a, o) => (o.label.length > a.length ? o.label : a), '');
  /** The letter it was opened with, if any, and the name read out for it. */
  const [opened, setOpened] = useState<{ text: string; label: string } | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const wasOpen = useRef(false);
  const open = opened !== null && !disabled;

  // The caption beside or around a dropdown names it for a screen reader.
  const named = rest['aria-label'] || rest['aria-labelledby'];
  useLayoutEffect(() => {
    const el = button.current;
    if (!el || named) return;
    const around = el.closest('label');
    // Only the caption straight before it: another field's would be wrong.
    let before = el.previousElementSibling;
    if (before?.matches('input[aria-hidden]')) before = before.previousElementSibling;
    const beside = before instanceof HTMLLabelElement && !before.control ? before.textContent : '';
    const caption = around
      ? [...around.childNodes].filter(n => !n.contains(el)).map(n => n.textContent).join(' ')
      : el.labels?.length ? '' : beside;
    const name = caption?.trim() || (el.labels?.length ? '' : rest.title);
    if (name) el.setAttribute('aria-label', name);
  }, [named, rest.title]);

  const show = (text = '') => {
    const el = button.current;
    setOpened({ text, label: (el?.getAttribute('aria-label') || el?.labels?.[0]?.textContent || 'choices').trim() });
  };
  const close = (refocus: boolean) => {
    setOpened(null);
    if (refocus) button.current?.focus({ preventScroll: true });
  };
  const pick = (next: SelectOption) => {
    close(true);
    // Two choices may share a value ("Custom: x" and "+ Enter Custom…").
    if (next.value === current && next.label === shown?.label) return;
    const target = { value: next.value } as HTMLSelectElement;
    onChange({ target, currentTarget: target } as React.ChangeEvent<HTMLSelectElement>);
  };

  return (
    <>
      {required && (
        // Stops the form being saved empty, as `required` on a <select> does,
        // and opens the list that was missed.
        <input
          required value={current} onChange={() => undefined} disabled={disabled} tabIndex={-1} aria-hidden="true"
          onFocus={() => button.current?.focus()}
          onInvalid={e => {
            e.preventDefault();
            const first = [...(e.currentTarget.form?.elements ?? [])].find(x => (x as HTMLInputElement).validity?.valid === false);
            if (first === e.currentTarget) { button.current?.scrollIntoView({ block: 'nearest' }); show(); }
          }}
          className="fixed top-0 left-0 w-px h-px p-0 border-0 opacity-0 pointer-events-none"
        />
      )}
      {open && (
        <Panel
          anchor={button} listId={listId} options={options} selected={shown} initial={opened.text} label={opened.label}
          onPick={pick} onClose={close}
        />
      )}
      <button
        {...rest}
        ref={button}
        type="button"
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-required={required || undefined}
        disabled={disabled}
        // The press that closes the list must not open it again.
        onPointerDown={() => { wasOpen.current = open; }}
        onClick={e => {
          onClick?.(e);
          if (wasOpen.current) { wasOpen.current = false; close(false); } else show();
        }}
        onKeyDown={e => {
          onKeyDown?.(e);
          if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
          wasOpen.current = false;
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); show(); }
          else if (e.key.length === 1 && e.key !== ' ') { e.preventDefault(); show(e.key); }
        }}
        className={`inline-flex max-w-full items-center justify-between gap-1.5 text-left cursor-pointer disabled:cursor-not-allowed ${className}`}
      >
        {/* As wide as its longest choice, like a <select>, so picking never moves the page. */}
        <span className="grid min-w-0 flex-1">
          <span className="truncate">{shown?.label || '\u00a0'}</span>
          <span aria-hidden="true" className="invisible h-0 overflow-hidden whitespace-nowrap">{longest}</span>
        </span>
        {/* Some screens draw their own arrow as a background picture. */}
        {!className.includes('bg-[url(') && <svg className="h-[1em] w-[1em] shrink-0 opacity-60" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M6 9l6 6 6-6" /></svg>}
      </button>
    </>
  );
}

const GAP = 4, EDGE = 8, TALLEST = 420;

function Panel({ anchor, listId, options, selected, initial, label, onPick, onClose }: {
  anchor: React.RefObject<HTMLElement | null>;
  listId: string;
  options: SelectOption[];
  selected: SelectOption | undefined;
  initial: string;
  label: string;
  onPick: (option: SelectOption) => void;
  onClose: (refocus: boolean) => void;
}) {
  // Settled on opening, so the bar never comes or goes under a finger.
  const [searchable] = useState(() => needsSearch(options));
  const [query, setQuery] = useState(searchable ? initial : '');
  // Rebuilt by the parent on each of its renders; the labels are what matters.
  const key = options.map(o => `${o.value}\u0000${o.label}\u0000${o.disabled}`).join('\u0001');
  const results = useMemo(() => searchOptions(query, options), [query, key]);
  const isSelected = (o: SelectOption) => o.value === selected?.value && o.label === selected.label;
  const [active, setActive] = useState(() => {
    const chosen = Math.max(0, results.findIndex(isSelected));
    return !initial ? chosen : searchable ? 0 : startingWith(initial, results, -1) ?? chosen;
  });
  const panel = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);

  useLayoutEffect(() => {
    const el = panel.current;
    const from = anchor.current;
    if (!el || !from) return;
    el.showPopover?.();
    let natural = 0;
    // Inside what can be seen: on a tablet the keyboard covers half the screen.
    const place = () => {
      const v = window.visualViewport;
      const top = v?.offsetTop ?? 0, left = v?.offsetLeft ?? 0, w = v?.width ?? window.innerWidth, h = v?.height ?? window.innerHeight;
      const a = from.getBoundingClientRect();
      const width = w < 640 ? w - EDGE * 2 : Math.min(Math.max(a.width, 280), w - EDGE * 2);
      el.style.width = `${width}px`;
      el.style.left = `${Math.max(left + EDGE, Math.min(a.left, left + w - EDGE - width))}px`;
      if (!natural) { el.style.maxHeight = `${TALLEST}px`; natural = el.offsetHeight; }
      const below = top + h - a.bottom - GAP - EDGE;
      const above = a.top - top - GAP - EDGE;
      const enough = Math.min(natural, 260);
      let y = top + EDGE, room = h - EDGE * 2;
      if (below >= enough && a.bottom > top) { y = a.bottom + GAP; room = below; }
      else if (above >= enough && a.top < top + h) { room = above; y = a.top - GAP - Math.min(natural, room); }
      el.style.top = `${y}px`;
      el.style.maxHeight = `${Math.min(TALLEST, room)}px`;
    };
    place();
    const moved = (e: Event) => { if (!(e.target instanceof Node && el.contains(e.target))) place(); };
    window.addEventListener('scroll', moved, true);
    window.addEventListener('resize', place);
    window.visualViewport?.addEventListener('resize', place);
    window.visualViewport?.addEventListener('scroll', place);
    // A short list on a touch screen can be read without the keyboard over it.
    const touch = window.matchMedia('(pointer: coarse)').matches;
    (!searchable ? list.current : touch && options.length <= 10 && !initial ? el : input.current)?.focus({ preventScroll: true });
    return () => {
      window.removeEventListener('scroll', moved, true);
      window.removeEventListener('resize', place);
      window.visualViewport?.removeEventListener('resize', place);
      window.visualViewport?.removeEventListener('scroll', place);
    };
    // Once, on opening.
  }, []);

  useLayoutEffect(() => {
    const box = list.current;
    const row = box?.children[active] as HTMLElement | undefined;
    if (!box || !row) return;
    if (row.offsetTop < box.scrollTop) box.scrollTop = row.offsetTop;
    else if (row.offsetTop + row.offsetHeight > box.scrollTop + box.clientHeight) box.scrollTop = row.offsetTop + row.offsetHeight - box.clientHeight;
  }, [active, query]);

  const step = (by: number) => {
    for (let i = active + by; i >= 0 && i < results.length; i += by) if (!results[i].disabled) { setActive(i); return; }
  };
  const onKeyDown = (e: React.KeyboardEvent) => {
    // Nothing typed here may reach the pop-up or the page behind.
    e.stopPropagation();
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'ArrowDown') { e.preventDefault(); step(1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); step(-1); }
    else if (e.key === 'Enter' || (e.key === ' ' && !searchable)) { e.preventDefault(); const o = results[active]; if (o && !o.disabled) onPick(o); }
    else if (e.key === 'Escape' || e.key === 'Tab') { e.preventDefault(); onClose(true); }
    // A list without a search bar goes to the next choice with that letter, as a <select> does.
    else if (!searchable && e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) { e.preventDefault(); setActive(startingWith(e.key, results, active) ?? active); }
  };

  return (
    <div
      ref={panel}
      popover="auto"
      tabIndex={-1}
      onToggle={e => { if (e.newState === 'closed') onClose(false); }}
      onKeyDown={onKeyDown}
      // Not a press on the row, form or caption the dropdown sits in.
      onClick={e => { e.preventDefault(); e.stopPropagation(); }}
      style={{ margin: 0, right: 'auto', bottom: 'auto' }}
      className="fixed z-[200] flex flex-col overflow-hidden rounded-xl border border-border bg-white p-0 font-sans text-left text-sm font-normal normal-case tracking-normal whitespace-normal text-foreground shadow-2xl focus:outline-none"
    >
      {searchable && <div className="shrink-0 border-b border-border p-2">
        <input
          ref={input}
          type="text"
          role="combobox"
          aria-label={`Search ${label}`}
          aria-expanded="true"
          aria-autocomplete="list"
          aria-controls={listId}
          aria-activedescendant={results[active] ? `${listId}-${active}` : undefined}
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          enterKeyHint="done"
          placeholder="Search…"
          value={query}
          onChange={e => { e.stopPropagation(); setQuery(e.target.value); setActive(0); }}
          className="w-full min-h-10 rounded-lg border border-border bg-white px-3 text-sm pointer-coarse:text-base text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-primary"
        />
      </div>}
      <ul
        ref={list} id={listId} role="listbox" aria-label={label}
        tabIndex={searchable ? undefined : -1}
        aria-activedescendant={!searchable && results[active] ? `${listId}-${active}` : undefined}
        className="relative min-h-0 flex-1 overflow-y-auto overscroll-contain py-1 focus:outline-none"
      >
        {results.map((o, i) => (
          <li
            key={`${o.value}|${i}`}
            id={`${listId}-${i}`}
            role="option"
            aria-selected={isSelected(o)}
            aria-disabled={o.disabled || undefined}
            onMouseDown={e => e.preventDefault()}
            onMouseMove={() => { if (!o.disabled && i !== active) setActive(i); }}
            onClick={() => { if (!o.disabled) onPick(o); }}
            className={`flex min-h-10 items-center justify-between gap-2 px-3 py-2 break-words ${o.disabled ? 'text-muted-foreground/60' : 'cursor-pointer'} ${i === active && !o.disabled ? 'bg-primary/15' : ''} ${isSelected(o) ? 'font-bold' : ''}`}
          >
            <span className="min-w-0">{o.label}</span>
            {isSelected(o) && <span aria-hidden="true" className="shrink-0 text-primary">✓</span>}
          </li>
        ))}
      </ul>
      {results.length === 0 && <p role="status" className="shrink-0 px-3 pb-3 text-muted-foreground">Nothing matches “{query.trim()}”.</p>}
    </div>
  );
}
