import { el, radioSelect, posterImage } from './dom';
import { initSelector } from './selector';

/** Build a listbox from the native station catalog, keeping a single tab stop. */
export function initStationSelector({ onSelect }: { onSelect(index: number): void }): void {
  const panel = el('new_selector__content');
  const template = el<HTMLButtonElement>('new_selector__button_example');
  const options = Array.from(radioSelect.options, (radio, index) => {
    const button = template.cloneNode(true) as HTMLButtonElement;
    button.id = `new_selector__option_${index}`;
    button.setAttribute('role', 'option');
    button.classList.remove('hidden');
    button.textContent = radio.text;
    button.addEventListener('click', () => {
      onSelect(index);
      syncSelection();
    });
    button.addEventListener('focus', () => {
      for (const item of options) item.tabIndex = item === button ? 0 : -1;
    });
    panel.append(button);
    return button;
  });

  function syncSelection() {
    options.forEach((button, index) => {
      const selected = radioSelect.selectedIndex === index;
      button.classList.toggle('bg-Red', selected);
      button.setAttribute('aria-selected', String(selected));
      button.tabIndex = selected ? 0 : -1;
    });
    return options[radioSelect.selectedIndex] ?? options[0];
  }

  syncSelection();
  initSelector(panel, [el('new_selector__button'), posterImage], syncSelection);
}
