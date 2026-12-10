/** Browser-tab preference for guarding against accidental printer commands. */

const STORAGE_KEY = 'flashforge-webui-printer-mode';
const CONTROL_SELECTOR = '[data-control-only]';

let controlMode = false;

export function isViewMode(): boolean {
  return !controlMode;
}

export function requireControlMode(): void {
  if (isViewMode()) {
    throw new Error('Switch to Control mode to change the printer.');
  }
}

function updateControl(element: HTMLElement): void {
  element.inert = isViewMode();
}

export function setupPrinterMode(): void {
  try {
    controlMode = sessionStorage.getItem(STORAGE_KEY) === 'control';
  } catch {
    // The tab can still change mode if browser storage is unavailable.
  }

  const toggle = document.getElementById('printer-mode-toggle');
  const label = document.getElementById('printer-mode-label');
  if (!toggle || !label) return;

  const render = () => {
    document.documentElement.dataset.printerMode = controlMode ? 'control' : 'view';
    label.textContent = controlMode ? 'Control mode' : 'View mode';
    toggle.title = controlMode ? 'Switch to View mode' : 'Switch to Control mode';
    toggle.setAttribute('aria-label', `${label.textContent}. ${toggle.title}`);
    document.querySelectorAll<HTMLElement>(CONTROL_SELECTOR).forEach(updateControl);
  };

  toggle.addEventListener('click', () => {
    controlMode = !controlMode;
    try {
      sessionStorage.setItem(STORAGE_KEY, controlMode ? 'control' : 'view');
    } catch {
      // Keep the current mode in memory.
    }
    render();
  });

  // GridStack and the status renderers create controls after initial page load.
  new MutationObserver((records) => {
    for (const { addedNodes } of records) {
      addedNodes.forEach((node) => {
        if (!(node instanceof HTMLElement)) return;
        if (node.matches(CONTROL_SELECTOR)) updateControl(node);
        node.querySelectorAll<HTMLElement>(CONTROL_SELECTOR).forEach(updateControl);
      });
    }
  }).observe(document.body, { childList: true, subtree: true });

  render();
}
