/**
 * @fileoverview Metadata and template registry for WebUI GridStack components.
 *
 * Exposes component definitions, default layout configuration, and HTML
 * templates for each panel rendered inside the browser WebUI. The registry
 * keeps component information centralized so layout logic and persistence can
 * look up defaults, while the Grid manager can instantiate panel content
 * without duplicating markup definitions throughout the application.
 */

import type {
  WebUIComponentDefinition,
  WebUIComponentLayout,
  WebUIComponentLayoutMap,
  WebUIComponentTemplate,
  WebUIGridLayout,
} from './types.js';

const DEFAULT_LAYOUT_VERSION = 3;

const COMPONENT_DEFINITIONS: Record<string, WebUIComponentDefinition> = {
  camera: {
    id: 'camera',
    displayName: 'Camera View',
    defaultSize: { w: 7, h: 7 },
    minSize: { w: 2, h: 2 },
    defaultPosition: { x: 0, y: 0 },
  },
  printguard: {
    id: 'printguard',
    displayName: 'PrintGuard',
    defaultSize: { w: 5, h: 5 },
    minSize: { w: 4, h: 3 },
    defaultPosition: { x: 7, y: 0 },
  },
  controls: {
    id: 'controls',
    displayName: 'Controls',
    defaultSize: { w: 6, h: 5 },
    minSize: { w: 4, h: 5 },
    defaultPosition: { x: 6, y: 0 },
  },
  'model-preview': {
    id: 'model-preview',
    displayName: 'Model Preview',
    defaultSize: { w: 6, h: 2 },
    minSize: { w: 2, h: 2 },
    defaultPosition: { x: 6, y: 5 },
  },
  'printer-state': {
    id: 'printer-state',
    displayName: 'Printer State',
    defaultSize: { w: 3, h: 2 },
    minSize: { w: 2, h: 2 },
    defaultPosition: { x: 0, y: 6 },
  },
  'temp-control': {
    id: 'temp-control',
    displayName: 'Temperature Control',
    defaultSize: { w: 3, h: 2 },
    minSize: { w: 2, h: 2 },
    defaultPosition: { x: 3, y: 6 },
  },
  'creator5-temperature': {
    id: 'creator5-temperature',
    displayName: 'Temperature (Multi-tool)',
    defaultSize: { w: 3, h: 4 },
    minSize: { w: 2, h: 3 },
    defaultPosition: { x: 3, y: 6 },
  },
  'filtration-tvoc': {
    id: 'filtration-tvoc',
    displayName: 'Filtration & TVOC',
    defaultSize: { w: 3, h: 2 },
    minSize: { w: 2, h: 2 },
    defaultPosition: { x: 0, y: 8 },
  },
  'job-progress': {
    id: 'job-progress',
    displayName: 'Job Progress',
    defaultSize: { w: 6, h: 2 },
    minSize: { w: 2, h: 2 },
    defaultPosition: { x: 6, y: 7 },
  },
  'job-details': {
    id: 'job-details',
    displayName: 'Job Details',
    defaultSize: { w: 6, h: 3 },
    minSize: { w: 2, h: 2 },
    defaultPosition: { x: 6, y: 9 },
  },
  'spoolman-tracker': {
    id: 'spoolman-tracker',
    displayName: 'Spoolman Tracker',
    defaultSize: { w: 3, h: 2 },
    minSize: { w: 2, h: 2 },
    defaultPosition: { x: 3, y: 8 },
  },
  'ifs-station': {
    id: 'ifs-station',
    displayName: 'Material Station',
    defaultSize: { w: 4, h: 3 },
    minSize: { w: 2, h: 2 },
    defaultPosition: { x: 0, y: 11 },
  },
};

const COMPONENT_TEMPLATES: Record<string, WebUIComponentTemplate> = {
  camera: {
    id: 'camera',
    html: `
      <div class="panel panel-camera" id="camera-panel">
        <div class="panel-header camera-header">
          <span>Camera</span>
          <button type="button" id="camera-reconnect" class="control-btn" hidden>Reconnect</button>
        </div>
        <div class="panel-content camera-panel-content" id="camera-container">
          <div id="camera-placeholder" class="no-camera" role="status">Camera unavailable</div>
          <div id="camera-fps-overlay" class="camera-fps-overlay hidden">-- FPS</div>
        </div>
      </div>
    `,
  },
  printguard: {
    id: 'printguard',
    html: `
      <section class="panel printguard-card" aria-labelledby="printguard-title">
        <div class="panel-header">
          <i data-lucide="shield-check" aria-hidden="true"></i>
          <h2 id="printguard-title">PrintGuard</h2>
        </div>
        <div id="printguard-panel" class="panel-content printguard-panel" hidden></div>
      </section>
    `,
  },
  controls: {
    id: 'controls',
    html: `
      <div class="panel" id="control-grid">
        <div class="panel-header">Controls
          <span class="view-mode-note">Locked in View mode</span>
          <button type="button" class="control-btn" id="btn-adjust-print" data-control-only hidden disabled aria-haspopup="dialog" aria-controls="print-adjustments-dialog">Adjust Print</button>
        </div>
        <div class="panel-content controls-content">
          <div id="job-actions" class="job-actions" role="group" aria-label="Current print">
            <button id="btn-pause" class="control-btn" data-control-only disabled>Pause</button>
            <button id="btn-resume" class="control-btn" data-control-only disabled>Resume</button>
            <button id="btn-cancel" class="control-btn" data-control-only disabled>Cancel Print</button>
            <p id="job-command-status" role="status" hidden></p>
          </div>
          <div class="utility-actions">
            <button id="btn-led-on" data-control-only class="control-btn">LED On</button>
            <button id="btn-clear-status" data-control-only class="control-btn">Clear Status</button>
            <button id="btn-led-off" data-control-only class="control-btn">LED Off</button>
            <button id="btn-home-axes" data-control-only class="control-btn">Home Axes</button>
            <button id="btn-start-recent" data-control-only class="control-btn">Recent Files</button>
            <button id="btn-start-local" data-control-only class="control-btn">Local Files</button>
            <button id="btn-refresh" class="control-btn">Refresh Status</button>
            <button id="btn-upload-job" data-control-only class="control-btn">Upload Job</button>
          </div>
        </div>
      </div>
    `,
  },
  'model-preview': {
    id: 'model-preview',
    html: `
      <div class="panel" id="model-preview-panel">
        <div class="panel-header">Model Preview</div>
        <div class="panel-content" id="model-preview">
          <div class="no-preview">No preview available</div>
        </div>
      </div>
    `,
  },
  'printer-state': {
    id: 'printer-state',
    html: `
      <div class="panel" id="printer-state-panel">
        <div class="panel-header">Printer State</div>
        <div class="panel-content">
          <div class="state-row">
            <span>Status:</span>
            <span id="printer-status">Unknown</span>
          </div>
          <div id="printer-door-row" class="state-row" hidden>
            <span>Door and lid</span>
            <span id="printer-door-status" aria-live="polite">Unknown</span>
          </div>
          <div class="state-row">
            <span>Lifetime Print Time:</span>
            <span id="lifetime-print-time">--</span>
          </div>
          <div class="state-row">
            <span>Lifetime Filament:</span>
            <span id="lifetime-filament">--</span>
          </div>
        </div>
      </div>
    `,
  },
  'temp-control': {
    id: 'temp-control',
    html: `
      <div class="panel" id="temp-control-panel">
        <div class="panel-header">Temperature Control</div>
        <div class="panel-content">
          <div class="temp-row">
            <span>Bed: <span id="bed-temp">--°C / --°C</span></span>
            <div class="temp-buttons">
              <button id="btn-bed-set" data-control-only class="temp-btn">Set</button>
              <button id="btn-bed-off" data-control-only class="temp-btn">Off</button>
            </div>
          </div>
          <div class="temp-row">
            <span>Extruder: <span id="extruder-temp">--°C / --°C</span></span>
            <div class="temp-buttons">
              <button id="btn-extruder-set" data-control-only class="temp-btn">Set</button>
              <button id="btn-extruder-off" data-control-only class="temp-btn">Off</button>
            </div>
          </div>
        </div>
      </div>
    `,
  },
  'creator5-temperature': {
    id: 'creator5-temperature',
    html: `
      <div class="panel" id="creator5-temp-panel">
        <div class="panel-header">Temperature</div>
        <div class="panel-content">
          <div class="c5-temps-unavailable hidden" id="c5-temps-unavailable">
            Per-tool temperature control is not available for this printer.
          </div>
          <div class="c5-temps-body" id="c5-temps-body">
            <div class="c5-tool-grid" id="c5-tool-grid"></div>
            <div class="temp-row">
              <span>Bed: <span id="c5-bed-temp">--°C / --°C</span></span>
              <div class="temp-buttons">
                <button class="temp-btn" data-control-only data-c5-action="set" data-heater="bed">Set</button>
                <button class="temp-btn" data-control-only data-c5-action="off" data-heater="bed">Off</button>
              </div>
            </div>
            <div class="temp-row hidden" id="c5-chamber-row">
              <span>Chamber: <span id="c5-chamber-temp">--°C / --°C</span></span>
              <div class="temp-buttons">
                <button class="temp-btn" data-control-only data-c5-action="set" data-heater="chamber">Set</button>
                <button class="temp-btn" data-control-only data-c5-action="off" data-heater="chamber">Off</button>
              </div>
            </div>
          </div>
        </div>
      </div>
    `,
  },
  'filtration-tvoc': {
    id: 'filtration-tvoc',
    html: `
      <div class="panel" id="filtration-panel">
        <div class="panel-header">Filtration &amp; TVOC</div>
        <div class="panel-content">
          <div class="filtration-section" id="filtration-section">
            <div class="status-title">Filtration: <span id="filtration-status">Off</span></div>
            <div class="filtration-buttons">
              <button id="btn-external-filtration" data-control-only class="filtration-btn">External</button>
              <button id="btn-internal-filtration" data-control-only class="filtration-btn">Internal</button>
              <button id="btn-no-filtration" data-control-only class="filtration-btn">Off</button>
            </div>
          </div>
          <div class="tvoc-info hidden" id="tvoc-info">
            <div class="status-title">TVOC Level: <span id="tvoc-status">--</span></div>
          </div>
        </div>
      </div>
    `,
  },
  'job-progress': {
    id: 'job-progress',
    html: `
      <div class="panel" id="job-progress-panel">
        <div class="panel-header">Job Progress</div>
        <div class="panel-content">
          <div class="job-row">
            <span>Current Job:</span>
            <span id="current-job">No active job</span>
          </div>
          <div class="progress-row">
            <span>Progress:</span>
            <span id="progress-percentage">0%</span>
          </div>
          <progress id="progress-bar" value="0" max="100"></progress>
        </div>
      </div>
    `,
  },
  'job-details': {
    id: 'job-details',
    html: `
      <div class="panel" id="job-details-panel">
        <div class="panel-header">Job Details</div>
        <div class="panel-content job-details-content">
          <div class="detail-row">
            <span>Layer:</span>
            <span id="layer-info">-- / --</span>
          </div>
          <div class="detail-row">
            <span>Job time:</span>
            <span id="elapsed-time">--:--</span>
          </div>
          <div class="detail-row">
            <span>Time remaining:</span>
            <span id="time-remaining">--:--</span>
          </div>
          <div class="detail-row">
            <span>Finishes at:</span>
            <span id="finishes-at">--:--</span>
          </div>
          <div class="detail-row">
            <span>Weight:</span>
            <span id="job-weight">--</span>
          </div>
          <div class="detail-row">
            <span>Length:</span>
            <span id="job-length">--</span>
          </div>
        </div>
      </div>
    `,
  },
  'spoolman-tracker': {
    id: 'spoolman-tracker',
    html: `
      <div class="panel" id="spoolman-panel">
        <div class="panel-header">Spoolman Tracker</div>
        <div class="panel-content">
          <div id="spoolman-disabled" class="spoolman-state hidden">
            <div class="spoolman-message" id="spoolman-disabled-message">Spoolman integration is disabled</div>
          </div>
          <div id="spoolman-station" class="spoolman-state hidden">
            <div class="spoolman-message" id="spoolman-station-note">Choose a spool for each tool when you match materials for an upload.</div>
            <div class="spool-stats" id="spoolman-station-job"></div>
            <div class="spool-meta" id="spoolman-station-summary"></div>
          </div>
          <div id="spoolman-no-spool" class="spoolman-state hidden">
            <div class="spoolman-message">No spool selected</div>
            <button id="btn-select-spool" data-control-only class="control-btn">Select Spool</button>
          </div>
          <div id="spoolman-active" class="spoolman-state hidden">
            <div class="spool-info">
              <div class="spool-color-indicator" id="spool-color"></div>
              <div class="spool-details">
                <div class="spool-name" id="spool-name">--</div>
                <div class="spool-meta" id="spool-meta">--</div>
              </div>
            </div>
            <div class="spool-stats">
              <div class="stat-row">
                <span>Remaining:</span>
                <span id="spool-remaining">--</span>
              </div>
            </div>
            <button id="btn-change-spool" data-control-only class="temp-btn">Change</button>
          </div>
        </div>
      </div>
    `,
  },
  'ifs-station': {
    id: 'ifs-station',
    html: `
      <div class="panel ifs-card" id="ifs-station-panel">
        <div class="panel-header">Material Station</div>
        <div class="panel-content">
          <div class="ifs-card-state ifs-card-unavailable hidden">
            <div class="ifs-card-message">Material station not available on this printer</div>
          </div>
          <div class="ifs-card-state ifs-card-disconnected hidden">
            <div class="ifs-card-message">Material station disconnected</div>
          </div>
          <div class="ifs-card-state ifs-card-active hidden">
            <div class="ifs-card-slots">
              <button type="button" class="ifs-card-slot" data-control-only data-slot="1">
                <span class="ifs-card-swatch"></span>
                <span class="ifs-card-slot-info">
                  <span class="ifs-card-slot-label">Slot 1</span>
                  <span class="ifs-card-slot-material">Empty</span>
                </span>
              </button>
              <button type="button" class="ifs-card-slot" data-control-only data-slot="2">
                <span class="ifs-card-swatch"></span>
                <span class="ifs-card-slot-info">
                  <span class="ifs-card-slot-label">Slot 2</span>
                  <span class="ifs-card-slot-material">Empty</span>
                </span>
              </button>
              <button type="button" class="ifs-card-slot" data-control-only data-slot="3">
                <span class="ifs-card-swatch"></span>
                <span class="ifs-card-slot-info">
                  <span class="ifs-card-slot-label">Slot 3</span>
                  <span class="ifs-card-slot-material">Empty</span>
                </span>
              </button>
              <button type="button" class="ifs-card-slot" data-control-only data-slot="4">
                <span class="ifs-card-swatch"></span>
                <span class="ifs-card-slot-info">
                  <span class="ifs-card-slot-label">Slot 4</span>
                  <span class="ifs-card-slot-material">Empty</span>
                </span>
              </button>
            </div>
          </div>
        </div>
      </div>
    `,
  },
};

const DEFAULT_LAYOUT_COMPONENTS: WebUIComponentLayoutMap = {
  camera: { x: 0, y: 0, w: 7, h: 7 },
  printguard: { x: 7, y: 0, w: 5, h: 5 },
  'job-progress': { x: 7, y: 5, w: 5, h: 2 },
  controls: { x: 0, y: 7, w: 5, h: 5 },
  'temp-control': { x: 5, y: 7, w: 4, h: 2 },
  'creator5-temperature': { x: 5, y: 7, w: 4, h: 4 },
  'printer-state': { x: 9, y: 7, w: 3, h: 3 },
  'job-details': { x: 5, y: 11, w: 7, h: 3 },
  'model-preview': { x: 0, y: 12, w: 5, h: 3 },
  'ifs-station': { x: 5, y: 14, w: 7, h: 3 },
  'filtration-tvoc': { x: 0, y: 15, w: 5, h: 2 },
  'spoolman-tracker': { x: 0, y: 17, w: 5, h: 2 },
};

const COMPONENT_IDS = Object.keys(COMPONENT_DEFINITIONS);

export const DEFAULT_LAYOUT: WebUIGridLayout = {
  version: DEFAULT_LAYOUT_VERSION,
  components: DEFAULT_LAYOUT_COMPONENTS,
};

function cloneLayout(layout: WebUIComponentLayout | undefined): WebUIComponentLayout | undefined {
  if (!layout) {
    return undefined;
  }
  return { ...layout };
}

function cloneGridLayout(layout: WebUIGridLayout): WebUIGridLayout {
  const clonedEntries = Object.entries(layout.components ?? {}).reduce<WebUIComponentLayoutMap>(
    (acc, [componentId, config]) => {
      acc[componentId] = cloneLayout(config);
      return acc;
    },
    {}
  );

  return {
    version: layout.version,
    components: clonedEntries,
    hiddenComponents: layout.hiddenComponents ? [...layout.hiddenComponents] : undefined,
  };
}

export function getComponentDefinition(componentId: string): WebUIComponentDefinition | undefined {
  return COMPONENT_DEFINITIONS[componentId];
}

export function getDefaultLayoutConfig(componentId: string): WebUIComponentLayout | undefined {
  return cloneLayout(DEFAULT_LAYOUT_COMPONENTS[componentId]);
}

export function getAllComponentIds(): string[] {
  return [...COMPONENT_IDS];
}

export function getComponentTemplate(componentId: string): WebUIComponentTemplate | undefined {
  return COMPONENT_TEMPLATES[componentId];
}

const componentInstanceCache = new Map<string, HTMLElement>();

export function createComponentElement(componentId: string): HTMLElement {
  const cached = componentInstanceCache.get(componentId);
  if (cached) {
    return cached;
  }

  const template = COMPONENT_TEMPLATES[componentId];
  if (!template) {
    throw new Error(`Unknown component: ${componentId}`);
  }

  const wrapper = document.createElement('template');
  wrapper.innerHTML = template.html.trim();
  const element = wrapper.content.firstElementChild as HTMLElement | null;
  if (!element) {
    throw new Error(`Template missing root element for ${componentId}`);
  }

  element.dataset.componentId = componentId;
  componentInstanceCache.set(componentId, element);
  return element;
}

export const componentRegistry = {
  getDefinition: getComponentDefinition,
  getDefault: getDefaultLayoutConfig,
  getAllIds: getAllComponentIds,
  getTemplate: getComponentTemplate,
  createElement: createComponentElement,
  getDefaultLayout(): WebUIGridLayout {
    return cloneGridLayout(DEFAULT_LAYOUT);
  },
};
