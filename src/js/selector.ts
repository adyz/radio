/** Shared in-player panel for the station list and the song links. */
export function initSelector(panel: HTMLElement, triggers: HTMLElement[], onOpen: (trigger: HTMLElement) => HTMLElement | undefined) {
  let opener: HTMLElement | undefined;

  function setExpanded(expanded: boolean) {
    panel.classList.toggle('hidden', !expanded);
    for (const trigger of triggers) trigger.setAttribute('aria-expanded', String(expanded));
  }

  function close(restoreFocus = false) {
    if (!opener) return;
    const trigger = opener;
    opener = undefined;
    setExpanded(false);
    if (restoreFocus) trigger.focus({ preventScroll: true });
  }

  function focus(item: HTMLElement) {
    item.focus({ preventScroll: true });
    item.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  for (const trigger of triggers) {
    trigger.addEventListener('click', () => {
      if (opener) return close();
      const first = onOpen(trigger);
      if (!first) return;
      opener = trigger;
      setExpanded(true);
      focus(first);
    });
  }

  panel.addEventListener('keydown', event => {
    const items = Array.from(panel.querySelectorAll<HTMLElement>('button, a[href]'));
    const index = items.indexOf(event.target as HTMLElement);
    if (index < 0) return;
    let next = index;
    switch (event.key) {
      case 'ArrowDown': next = Math.min(index + 1, items.length - 1); break;
      case 'ArrowUp': next = Math.max(index - 1, 0); break;
      case 'Home': next = 0; break;
      case 'End': next = items.length - 1; break;
      case 'ArrowLeft':
      case 'ArrowRight':
        event.preventDefault();
        return close(true);
      case ' ':
        event.preventDefault();
        return items[index].click();
      default: return;
    }
    event.preventDefault();
    focus(items[next]);
  });

  panel.addEventListener('click', event => {
    if ((event.target as Element).closest('button, a[href]')) close(true);
  });
  panel.addEventListener('focusout', event => {
    const next = event.relatedTarget as Node | null;
    if (next && !panel.contains(next)) close();
  });
  document.addEventListener('keydown', event => {
    if (opener && event.key === 'Escape') {
      event.preventDefault();
      close(true);
    }
  });
  document.addEventListener('click', event => {
    const target = event.target as Node;
    if (opener && !panel.contains(target) && !triggers.some(trigger => trigger.contains(target))) close();
  });
}
