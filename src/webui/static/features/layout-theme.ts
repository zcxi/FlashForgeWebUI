/**
 * @fileoverview Layout and theme management utilities for the WebUI client.
 *
 * Provides GridStack initialization, per-printer layout persistence, settings
 * dialog management, responsive handling, and WebUI theme customization.
 * Exposes hooks that let the orchestrator react to layout rehydration without
 * introducing direct coupling to UI rendering functions.
 */

import type { ApiResponse, PrinterFeatures, PrinterStatus, WebUISettings } from '../app.js';
import {
  ALL_COMPONENT_IDS,
  DEFAULT_SETTINGS,
  DEMO_SERIAL,
  getCurrentPrinterSerial,
  getCurrentSettings,
  getGridChangeUnsubscribe,
  getCurrentContextId as getStoredContextId,
  gridManager,
  isGridInitialized,
  isMobile as isMobileLayoutEnabled,
  layoutPersistence,
  mobileLayoutManager,
  setCurrentPrinterSerial,
  setGridChangeUnsubscribe,
  setGridInitialized,
  setMobileLayout,
  state,
  updateCurrentSettings,
} from '../core/AppState.js';
import { apiRequest, apiRequestWithMetadata } from '../core/Transport.js';
import type { WebUIComponentLayout, WebUIGridLayout } from '../grid/types.js';
import { componentRegistry } from '../grid/WebUIComponentRegistry.js';
import { $, showToast } from '../shared/dom.js';
import { DEFAULT_WEBUI_THEME as DEFAULT_THEME_COLORS, type ThemeColors } from '../shared/theme.js';
import { updateEditModeToggle } from '../ui/header.js';
import { initializeCamera } from './camera.js';

const GRID_COLUMNS = 12;
const PANEL_SETTINGS_VERSION = 1;

export interface LayoutUiHooks {
  onConnectionStatusUpdate?: (connected: boolean) => void;
  onPrinterStatusUpdate?: (status: PrinterStatus | null) => void;
  onSpoolmanPanelUpdate?: () => void;
  onAfterLayoutRefresh?: () => void;
}

let layoutUiHooks: LayoutUiHooks = {};

export function initializeLayout(hooks: LayoutUiHooks = {}): void {
  layoutUiHooks = { ...hooks };
  updateEditModeToggle(getCurrentSettings().editMode);
}

export function setupLayoutEventHandlers(): void {
  const settingsButton = $('settings-button') as HTMLButtonElement | null;
  const closeButton = $('close-settings') as HTMLButtonElement | null;
  const saveButton = $('save-settings-btn') as HTMLButtonElement | null;
  const resetButton = $('reset-layout-btn') as HTMLButtonElement | null;
  const modal = $('settings-modal');
  const modalEditToggle = $('toggle-edit-mode') as HTMLInputElement | null;
  const applyThemeButton = $('apply-webui-theme-btn') as HTMLButtonElement | null;
  const resetThemeButton = $('reset-webui-theme-btn') as HTMLButtonElement | null;

  settingsButton?.addEventListener('click', () => openSettingsModal());
  closeButton?.addEventListener('click', () => closeSettingsModal());

  saveButton?.addEventListener('click', () => {
    const checkboxes = document.querySelectorAll<HTMLInputElement>(
      '#settings-modal input[type="checkbox"][data-component-id]'
    );
    const visibleComponents = Array.from(checkboxes)
      .filter((checkbox) =>
        checkbox.disabled
          ? getCurrentSettings().visibleComponents.includes(checkbox.dataset.componentId ?? '')
          : checkbox.checked
      )
      .map((checkbox) => checkbox.dataset.componentId ?? '')
      .filter((componentId): componentId is string => componentId.length > 0);

    const editMode = isMobileViewport()
      ? getCurrentSettings().editMode
      : (modalEditToggle?.checked ?? false);

    const updatedSettings: WebUISettings = {
      visibleComponents:
        visibleComponents.length > 0 ? visibleComponents : [...DEFAULT_SETTINGS.visibleComponents],
      editMode,
    };

    updateCurrentSettings(updatedSettings);
    applySettings(updatedSettings);
    persistSettings();
    closeSettingsModal();
  });

  resetButton?.addEventListener('click', () => {
    resetLayoutForCurrentPrinter();
    refreshSettingsUI(getCurrentSettings());
  });

  applyThemeButton?.addEventListener('click', () => {
    void handleApplyWebUITheme();
  });

  resetThemeButton?.addEventListener('click', () => {
    loadDefaultThemeIntoSettings();
  });

  modalEditToggle?.addEventListener('change', (event) => {
    const settings = getCurrentSettings();
    const updatedSettings: WebUISettings = {
      ...settings,
      editMode: (event.target as HTMLInputElement).checked,
    };
    updateCurrentSettings(updatedSettings);
    applySettings(updatedSettings);
    persistSettings();
  });

  modal?.addEventListener('click', (event) => {
    if (event.target === modal) {
      closeSettingsModal();
    }
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      closeSettingsModal();
    }
  });
}

export function setupViewportListener(): void {
  const mediaQuery = window.matchMedia(`(max-width: ${MOBILE_BREAKPOINT}px)`);

  if (mediaQuery.addEventListener) {
    mediaQuery.addEventListener('change', handleViewportChange);
  } else {
    mediaQuery.addListener(handleViewportChange);
  }

  let resizeTimeout: number;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimeout);
    resizeTimeout = window.setTimeout(handleViewportChange, 250);
  });
  window.addEventListener('pagehide', () => {
    if (gridManager.isEditing()) saveCurrentLayoutSnapshot();
  });
}

export const MOBILE_BREAKPOINT = 768;

export function handleViewportChange(): void {
  const mobile = isMobileViewport();

  if (mobile === isMobileLayoutEnabled()) {
    return;
  }

  if (mobile && isGridInitialized()) {
    saveCurrentLayoutSnapshot();
  }

  loadLayoutForCurrentPrinter();
}

export function isMobileViewport(): boolean {
  return window.innerWidth <= MOBILE_BREAKPOINT;
}

export function ensureGridInitialized(): void {
  if (isGridInitialized()) {
    return;
  }

  gridManager.initialize({
    column: GRID_COLUMNS,
    cellHeight: 80,
    margin: 8,
    staticGrid: true,
    float: false,
    animate: true,
    minRow: 11,
  });
  gridManager.disableEdit();
  setGridInitialized(true);
}

export function teardownDesktopLayout(): void {
  if (!isGridInitialized()) {
    return;
  }

  const unsubscribe = getGridChangeUnsubscribe();
  if (unsubscribe) {
    unsubscribe();
    setGridChangeUnsubscribe(null);
  }

  gridManager.disableEdit();
  gridManager.clear();
}

export function teardownMobileLayout(): void {
  mobileLayoutManager.clear();
}

export function resetLayoutContainers(): void {
  teardownDesktopLayout();
  teardownMobileLayout();
}

export function rehydrateLayoutState(): void {
  layoutUiHooks.onConnectionStatusUpdate?.(state.isConnected);

  if (layoutUiHooks.onPrinterStatusUpdate) {
    layoutUiHooks.onPrinterStatusUpdate(state.printerStatus ?? null);
  }

  layoutUiHooks.onSpoolmanPanelUpdate?.();
}

export function ensureCompleteLayout(baseLayout: WebUIGridLayout | null): WebUIGridLayout {
  const defaults = componentRegistry.getDefaultLayout();
  const incoming = baseLayout ?? defaults;
  const normalizedComponents: Record<string, WebUIGridLayout['components'][string]> = {};

  for (const componentId of ALL_COMPONENT_IDS) {
    const defaultConfig = defaults.components?.[componentId];
    const customConfig = incoming.components?.[componentId];
    normalizedComponents[componentId] = sanitizeLayoutConfig(
      componentId,
      defaultConfig,
      customConfig
    );
  }

  if (baseLayout && !baseLayout.components.printguard && normalizedComponents.printguard) {
    placeNewPrintGuard(normalizedComponents);
  }

  const hidden = (incoming.hiddenComponents ?? []).filter((componentId) =>
    ALL_COMPONENT_IDS.includes(componentId)
  );

  return {
    version: defaults.version,
    components: normalizedComponents,
    hiddenComponents: hidden.length > 0 ? hidden : undefined,
  };
}

function placeNewPrintGuard(components: WebUIGridLayout['components']): void {
  const camera = components.camera;
  const card = components.printguard;
  if (!camera || !card) return;
  const occupied = Object.entries(components).flatMap(([id, item]) =>
    id !== 'printguard' && item ? [item] : []
  );
  const options = [
    { x: camera.x + camera.w, y: camera.y },
    { x: camera.x - card.w, y: camera.y },
    { x: Math.min(camera.x, GRID_COLUMNS - card.w), y: camera.y + camera.h },
  ];
  const position = options.find(
    ({ x, y }) =>
      x >= 0 &&
      x + card.w <= GRID_COLUMNS &&
      occupied.every(
        (item) =>
          x + card.w <= item.x ||
          item.x + item.w <= x ||
          y + card.h <= item.y ||
          item.y + item.h <= y
      )
  );
  Object.assign(
    card,
    position ?? {
      x: Math.min(camera.x, GRID_COLUMNS - card.w),
      y: Math.max(0, ...occupied.map((item) => item.y + item.h)),
    }
  );
}

export function sanitizeLayoutConfig(
  componentId: string,
  defaults: WebUIComponentLayout | undefined,
  custom: WebUIComponentLayout | undefined
): WebUIComponentLayout {
  const source = custom ?? defaults;
  if (!source) {
    throw new Error(`Missing layout configuration for component ${componentId}`);
  }

  const toInteger = (value: number | undefined): number | undefined => {
    if (value === undefined || Number.isNaN(value)) {
      return undefined;
    }
    return Math.max(0, Math.round(value));
  };

  const definition = componentRegistry.getDefinition(componentId);
  const minW = Math.max(toInteger(custom?.minW ?? defaults?.minW) ?? 0, definition?.minSize.w ?? 0);
  const minH = Math.max(toInteger(custom?.minH ?? defaults?.minH) ?? 0, definition?.minSize.h ?? 0);
  const configuredMaxW = toInteger(custom?.maxW ?? defaults?.maxW);
  const configuredMaxH = toInteger(custom?.maxH ?? defaults?.maxH);
  const maxW = configuredMaxW === undefined ? undefined : Math.max(configuredMaxW, minW);
  const maxH = configuredMaxH === undefined ? undefined : Math.max(configuredMaxH, minH);

  let width = Math.max(1, minW, toInteger(source.w) ?? toInteger(defaults?.w) ?? 1);
  if (maxW !== undefined) {
    width = Math.min(width, maxW);
  }

  let height = Math.max(1, minH, toInteger(source.h) ?? toInteger(defaults?.h) ?? 1);
  if (maxH !== undefined) {
    height = Math.min(height, maxH);
  }

  return {
    x: toInteger(source.x) ?? toInteger(defaults?.x) ?? 0,
    y: toInteger(source.y) ?? toInteger(defaults?.y) ?? 0,
    w: width,
    h: height,
    minW,
    minH,
    maxW,
    maxH,
    locked: custom?.locked ?? defaults?.locked ?? false,
  };
}

export function loadSettingsForSerial(serialNumber: string | null): WebUISettings {
  const stored = layoutPersistence.loadSettings(serialNumber) as
    | (Partial<WebUISettings> & { version?: number })
    | null;
  if (!stored) {
    return { ...DEFAULT_SETTINGS };
  }

  const visibleComponents = Array.isArray(stored.visibleComponents)
    ? stored.visibleComponents.filter(
        (componentId): componentId is string =>
          typeof componentId === 'string' && ALL_COMPONENT_IDS.includes(componentId)
      )
    : [...DEFAULT_SETTINGS.visibleComponents];

  if (visibleComponents.length === 0) {
    visibleComponents.push(...DEFAULT_SETTINGS.visibleComponents);
  }

  const needsMigration =
    Array.isArray(stored.visibleComponents) && stored.version !== PANEL_SETTINGS_VERSION;
  if (
    needsMigration &&
    visibleComponents.includes('camera') &&
    !visibleComponents.includes('printguard')
  ) {
    visibleComponents.push('printguard');
  }
  const settings = {
    visibleComponents,
    editMode: stored.editMode === true,
  };
  if (serialNumber && needsMigration) {
    layoutPersistence.saveSettings(serialNumber, { ...settings, version: PANEL_SETTINGS_VERSION });
  }
  return settings;
}

export function persistSettings(): void {
  const serial = getCurrentPrinterSerial();
  if (!serial) {
    return;
  }
  layoutPersistence.saveSettings(serial, {
    ...getCurrentSettings(),
    version: PANEL_SETTINGS_VERSION,
  });
}

export function updatePrintGuardAvailability(available: boolean): void {
  if (state.printGuardAvailable === available) return;
  state.printGuardAvailable = available;
  const show = available && getCurrentSettings().visibleComponents.includes('printguard');
  const manager = isMobileViewport() ? mobileLayoutManager : gridManager;
  if (show) manager.showComponent('printguard');
  else manager.hideComponent('printguard');
  const checkbox = $('toggle-printguard') as HTMLInputElement | null;
  if (checkbox) updatePanelVisibilityOption(checkbox, available, show);
}

export function applySettings(settings: WebUISettings): void {
  const mobile = isMobileViewport();

  for (const componentId of ALL_COMPONENT_IDS) {
    const shouldShow = shouldComponentBeVisible(
      componentId,
      settings,
      state.printerFeatures ?? null
    );

    if (mobile) {
      if (shouldShow) {
        mobileLayoutManager.showComponent(componentId);
      } else {
        mobileLayoutManager.hideComponent(componentId);
      }
    } else {
      if (!isGridInitialized()) {
        return;
      }
      if (shouldShow) {
        gridManager.showComponent(componentId);
      } else {
        gridManager.hideComponent(componentId);
      }
    }
  }

  if (!mobile && isGridInitialized()) {
    if (settings.editMode) {
      gridManager.enableEdit();
    } else {
      if (gridManager.isEditing()) saveCurrentLayoutSnapshot();
      gridManager.disableEdit();
    }
  }

  updateEditModeToggle(mobile ? false : settings.editMode);
  initializeCamera();
}

export function refreshSettingsUI(settings: WebUISettings): void {
  const printerLimits = $('creator5-http-limits');
  if (printerLimits) printerLimits.hidden = state.printerFeatures?.hasMultiTool !== true;

  const layoutCustomization = $('layout-customization-settings');
  if (layoutCustomization) layoutCustomization.hidden = isMobileViewport();
  const editModeToggle = $('toggle-edit-mode') as HTMLInputElement | null;
  if (editModeToggle) editModeToggle.checked = settings.editMode;

  const checkboxes = document.querySelectorAll<HTMLInputElement>(
    '#settings-modal input[type="checkbox"][data-component-id]'
  );

  checkboxes.forEach((checkbox) => {
    const componentId = checkbox.dataset.componentId;
    if (!componentId) {
      return;
    }

    const supported = isComponentSupported(componentId, state.printerFeatures ?? null);
    updatePanelVisibilityOption(checkbox, supported, settings.visibleComponents.includes(componentId));
  });

  updateEditModeToggle(settings.editMode);
}

function updatePanelVisibilityOption(
  checkbox: HTMLInputElement,
  supported: boolean,
  checked: boolean
): void {
  checkbox.disabled = !supported;
  checkbox.checked = supported && checked;
  const label = checkbox.closest('label');
  if (label) label.hidden = !supported;
}

export function handleLayoutChange(layout: WebUIGridLayout): void {
  const serial = getCurrentPrinterSerial();
  if (!serial) {
    return;
  }
  layoutPersistence.save(layout, serial);
}

export function saveCurrentLayoutSnapshot(): void {
  if (!isGridInitialized()) {
    return;
  }
  const serial = getCurrentPrinterSerial();
  if (!serial) {
    return;
  }
  const snapshot = gridManager.serialize();
  layoutPersistence.saveNow(snapshot, serial);
}

export function loadLayoutForCurrentPrinter(): void {
  let serial = getCurrentPrinterSerial();
  if (!serial) {
    serial = DEMO_SERIAL;
    setCurrentPrinterSerial(serial);
  }

  const mobile = isMobileViewport();

  resetLayoutContainers();

  if (mobile) {
    mobileLayoutManager.initialize();
    mobileLayoutManager.load(ALL_COMPONENT_IDS);
    setMobileLayout(true);
  } else {
    ensureGridInitialized();
    const storedLayout = layoutPersistence.load(serial);
    const layout = ensureCompleteLayout(storedLayout);

    gridManager.load(layout);

    const unsubscribe = getGridChangeUnsubscribe();
    if (unsubscribe) {
      unsubscribe();
    }
    setGridChangeUnsubscribe(gridManager.onChange(handleLayoutChange));
    setMobileLayout(false);
  }

  const updatedSettings = loadSettingsForSerial(serial);
  updateCurrentSettings(updatedSettings);
  applySettings(updatedSettings);
  refreshSettingsUI(updatedSettings);
  rehydrateLayoutState();
  layoutUiHooks.onAfterLayoutRefresh?.();
}

export function openSettingsModal(): void {
  const modal = $('settings-modal');
  if (!modal) return;
  refreshSettingsUI(getCurrentSettings());
  void loadCurrentThemeIntoSettings();
  modal.classList.remove('hidden');
}

export function closeSettingsModal(): void {
  const modal = $('settings-modal');
  if (!modal) return;
  modal.classList.add('hidden');
}

export function resetLayoutForCurrentPrinter(): void {
  const serial = getCurrentPrinterSerial();
  if (!serial) {
    return;
  }

  layoutPersistence.reset(serial);
  updateCurrentSettings({ ...DEFAULT_SETTINGS });
  persistSettings();
  loadLayoutForCurrentPrinter();
  showToast('Layout reset to default', 'info');
}

export function isSpoolmanAvailableForCurrentContext(): boolean {
  if (!state.spoolmanConfig?.enabled) {
    return false;
  }

  if (!state.spoolmanConfig.contextId) {
    return true;
  }

  return state.spoolmanConfig.contextId === getStoredContextId();
}

export function isComponentSupported(
  componentId: string,
  features: PrinterFeatures | null
): boolean {
  if (componentId === 'printguard') return state.printGuardAvailable;
  if (componentId === 'spoolman-tracker') return isSpoolmanAvailableForCurrentContext();
  if (componentId === 'camera') return features?.hasCamera !== false;

  if (componentId === 'filtration-tvoc') {
    return Boolean(features?.hasFiltration);
  }

  // The single-nozzle temperature card and the multi-tool (Creator 5) card are
  // mutually exclusive — pick one based on the printer's tool configuration.
  if (componentId === 'temp-control') {
    return !features?.hasMultiTool;
  }

  if (componentId === 'creator5-temperature') {
    return Boolean(features?.hasMultiTool);
  }

  if (componentId === 'ifs-station') {
    return Boolean(features?.hasMaterialStation);
  }

  return true;
}

export function shouldComponentBeVisible(
  componentId: string,
  settings: WebUISettings,
  features: PrinterFeatures | null
): boolean {
  if (!settings.visibleComponents.includes(componentId)) {
    return false;
  }
  return isComponentSupported(componentId, features);
}

export async function loadWebUITheme(): Promise<void> {
  try {
    const response = await apiRequestWithMetadata<unknown>('/api/webui/theme');

    if (response.ok && isThemeColors(response.data)) {
      applyWebUITheme(response.data);
      return;
    }

    console.warn(
      'WebUI theme endpoint returned unexpected payload. Falling back to default.',
      response.status
    );
  } catch (error) {
    console.error('Error loading WebUI theme:', error);
  }

  applyDefaultTheme();
}

export function applyWebUITheme(theme: ThemeColors): void {
  const root = document.documentElement;

  root.style.setProperty('--theme-primary', theme.primary);
  root.style.setProperty('--theme-secondary', theme.secondary);
  root.style.setProperty('--theme-background', theme.background);
  root.style.setProperty('--theme-surface', theme.surface);
  root.style.setProperty('--theme-text', theme.text);
  const luminance = relativeLuminance(theme.primary);
  root.style.setProperty('--text-on-accent', luminance > 0.18 ? '#131f33' : '#ffffff');
  const scheme = relativeLuminance(theme.background) > 0.25 ? 'light' : 'dark';
  root.style.colorScheme = scheme;
  root.dataset.colorScheme = scheme;
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', theme.background);

  const primaryHover = lightenColor(theme.primary, 15);
  const secondaryHover = lightenColor(theme.secondary, 15);
  root.style.setProperty('--theme-primary-hover', primaryHover);
  root.style.setProperty('--theme-secondary-hover', secondaryHover);
}

function relativeLuminance(hex: string): number {
  const value = Number.parseInt(hex.slice(1), 16);
  const channel = (shift: number): number => {
    const normalized = ((value >> shift) & 0xff) / 255;
    return normalized <= 0.04045 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(16) + 0.7152 * channel(8) + 0.0722 * channel(0);
}

export function lightenColor(hex: string, percent: number): string {
  const num = parseInt(hex.replace('#', ''), 16);

  if (Number.isNaN(num)) {
    return hex;
  }

  const r = Math.min(255, Math.floor((num >> 16) + (255 - (num >> 16)) * (percent / 100)));
  const g = Math.min(
    255,
    Math.floor(((num >> 8) & 0x00ff) + (255 - ((num >> 8) & 0x00ff)) * (percent / 100))
  );
  const b = Math.min(
    255,
    Math.floor((num & 0x0000ff) + (255 - (num & 0x0000ff)) * (percent / 100))
  );
  return `#${((r << 16) | (g << 8) | b).toString(16).padStart(6, '0')}`;
}

export async function loadCurrentThemeIntoSettings(): Promise<void> {
  try {
    const theme = await apiRequest<ThemeColors>('/api/webui/theme');
    setThemeInputValues(theme);
  } catch (error) {
    console.error('Error loading theme into settings:', error);
    setThemeInputValues(DEFAULT_THEME_COLORS);
  }
}

export function loadDefaultThemeIntoSettings(): void {
  setThemeInputValues(DEFAULT_THEME_COLORS);
  showToast('Theme reset to defaults. Click Apply to save.', 'info');
}

export async function handleApplyWebUITheme(): Promise<void> {
  try {
    const theme = getThemeFromInputs();

    await apiRequest<ApiResponse>('/api/webui/theme', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(theme),
    });

    applyWebUITheme(theme);
    showToast('Theme applied successfully', 'success');
  } catch (error) {
    console.error('Error applying theme:', error);
    showToast('Error applying theme', 'error');
  }
}

export function applyDefaultTheme(): void {
  applyWebUITheme(DEFAULT_THEME_COLORS);
}

function setThemeInputValues(theme: ThemeColors): void {
  const primaryInput = $('webui-theme-primary') as HTMLInputElement | null;
  const secondaryInput = $('webui-theme-secondary') as HTMLInputElement | null;
  const backgroundInput = $('webui-theme-background') as HTMLInputElement | null;
  const surfaceInput = $('webui-theme-surface') as HTMLInputElement | null;
  const textInput = $('webui-theme-text') as HTMLInputElement | null;

  if (primaryInput) primaryInput.value = theme.primary;
  if (secondaryInput) secondaryInput.value = theme.secondary;
  if (backgroundInput) backgroundInput.value = theme.background;
  if (surfaceInput) surfaceInput.value = theme.surface;
  if (textInput) textInput.value = theme.text;
}

function getThemeFromInputs(): ThemeColors {
  const primaryInput = $('webui-theme-primary') as HTMLInputElement | null;
  const secondaryInput = $('webui-theme-secondary') as HTMLInputElement | null;
  const backgroundInput = $('webui-theme-background') as HTMLInputElement | null;
  const surfaceInput = $('webui-theme-surface') as HTMLInputElement | null;
  const textInput = $('webui-theme-text') as HTMLInputElement | null;

  const primary = primaryInput?.value ?? DEFAULT_THEME_COLORS.primary;
  const secondary = secondaryInput?.value ?? DEFAULT_THEME_COLORS.secondary;
  const background = backgroundInput?.value ?? DEFAULT_THEME_COLORS.background;
  const surface = surfaceInput?.value ?? DEFAULT_THEME_COLORS.surface;
  const text = textInput?.value ?? DEFAULT_THEME_COLORS.text;

  return {
    primary: isValidHexColor(primary) ? primary : DEFAULT_THEME_COLORS.primary,
    secondary: isValidHexColor(secondary) ? secondary : DEFAULT_THEME_COLORS.secondary,
    background: isValidHexColor(background) ? background : DEFAULT_THEME_COLORS.background,
    surface: isValidHexColor(surface) ? surface : DEFAULT_THEME_COLORS.surface,
    text: isValidHexColor(text) ? text : DEFAULT_THEME_COLORS.text,
  };
}

function isValidHexColor(value: string): boolean {
  return /^#([0-9a-fA-F]{6})$/.test(value);
}

function isThemeColors(value: unknown): value is ThemeColors {
  if (!value || typeof value !== 'object') {
    return false;
  }

  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.primary === 'string' &&
    typeof candidate.secondary === 'string' &&
    typeof candidate.background === 'string' &&
    typeof candidate.surface === 'string' &&
    typeof candidate.text === 'string'
  );
}
