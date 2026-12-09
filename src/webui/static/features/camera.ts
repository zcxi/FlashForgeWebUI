/**
 * @fileoverview Camera streaming helpers for the WebUI client using go2rtc.
 *
 * Unified camera streaming uses go2rtc as the streaming gateway. All camera
 * types (MJPEG and RTSP) are handled through go2rtc, which provides
 * WebRTC/MSE/MJPEG fallback for browser playback.
 */

import type { CameraProxyConfigResponse } from '../app.js';
import { getCurrentContextId, state } from '../core/AppState.js';
import { apiRequest } from '../core/Transport.js';
import { $ } from '../shared/dom.js';

interface VideoRTCElement extends HTMLElement {
  src: string;
  mode: string;
  media: string;
  ondisconnect(): void;
}

interface CameraConnection {
  readonly container: HTMLElement;
  readonly contextId: string | null;
  readonly authToken: string | null;
  readonly controller: AbortController;
  player?: VideoRTCElement;
  showFpsOverlay?: boolean;
}

const FIRST_FRAME_TIMEOUT_MS = 10000;
let connection: CameraConnection | null = null;

function setCameraMessage(container: HTMLElement, message: string): void {
  const placeholder = container.querySelector('#camera-placeholder');
  if (placeholder) {
    placeholder.textContent = message;
    placeholder.classList.toggle('hidden', !message);
  }
}

function setCameraStreaming(current: CameraConnection, streaming: boolean): void {
  const overlay = current.container.querySelector('#camera-fps-overlay');
  if (overlay) {
    overlay.classList.toggle('hidden', !current.showFpsOverlay || !streaming);
    overlay.textContent = streaming ? 'Streaming' : 'Offline';
  }
}

export function teardownCameraStreamElements(): void {
  const current = connection;
  connection = null;
  if (current) {
    current.controller.abort();
    current.player?.ondisconnect();
    current.player?.remove();
    setCameraStreaming(current, false);
    setCameraMessage(current.container, 'Camera offline');
  }
}

function isCurrentConnection(current: CameraConnection): boolean {
  return (
    connection === current &&
    current.container.isConnected &&
    current.contextId === getCurrentContextId() &&
    current.authToken === state.authToken
  );
}

function watchFirstFrame(current: CameraConnection, player: VideoRTCElement): void {
  const video = player.querySelector('video');
  if (!video) return;

  const observer = new MutationObserver(() => {
    if (video.poster) showVideo();
  });
  const timeout = window.setTimeout(() => {
    if (isCurrentConnection(current)) {
      setCameraMessage(current.container, 'Waiting for video. Reconnect to retry.');
    }
  }, FIRST_FRAME_TIMEOUT_MS);

  function cleanup(): void {
    observer.disconnect();
    window.clearTimeout(timeout);
    video?.removeEventListener('loadeddata', showVideo);
    current.controller.signal.removeEventListener('abort', cleanup);
  }

  function showVideo(): void {
    cleanup();
    if (isCurrentConnection(current)) {
      setCameraMessage(current.container, '');
      setCameraStreaming(current, true);
    }
  }

  // go2rtc displays MJPEG with the video element's poster instead of playing it.
  observer.observe(video, { attributes: true, attributeFilter: ['poster'] });
  video.addEventListener('loadeddata', showVideo, { once: true });
  current.controller.signal.addEventListener('abort', cleanup, { once: true });
  if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA || video.poster) showVideo();
}

async function loadCameraStream(container: HTMLElement): Promise<void> {
  const contextId = getCurrentContextId();
  const authToken = state.authToken;
  if (
    connection?.container === container &&
    connection.contextId === contextId &&
    connection.authToken === authToken
  ) {
    return;
  }

  teardownCameraStreamElements();
  const current: CameraConnection = {
    container,
    contextId,
    authToken,
    controller: new AbortController(),
  };
  connection = current;
  setCameraMessage(container, 'Connecting to camera…');

  try {
    const query = contextId ? `?${new URLSearchParams({ contextId })}` : '';
    const config = await apiRequest<CameraProxyConfigResponse>(`/api/camera/proxy-config${query}`, {
      signal: current.controller.signal,
    });
    if (!isCurrentConnection(current)) return;
    if (!config.success) {
      throw new Error(config.error || 'Failed to get camera configuration');
    }
    if (!config.wsUrl) {
      throw new Error('No WebSocket URL provided for camera stream');
    }

    await customElements.whenDefined('video-rtc');
    if (!isCurrentConnection(current)) return;
    const wsUrl = new URL(config.wsUrl, window.location.href);
    if (authToken) wsUrl.searchParams.set('token', authToken);

    const player = document.createElement('video-rtc') as VideoRTCElement;
    player.mode = config.mode || 'webrtc,mse,mjpeg';
    player.media = 'video';
    player.src = wsUrl.href;
    current.showFpsOverlay = config.showCameraFps;
    current.player = player;
    container.appendChild(player);
    watchFirstFrame(current, player);
  } catch (error) {
    if (!isCurrentConnection(current)) return;
    teardownCameraStreamElements();
    const message = error instanceof Error ? error.message : 'Camera configuration error';
    setCameraMessage(container, message);
  }
}

export function initializeCamera(): void {
  const container = $('camera-container');
  const reconnect = $('camera-reconnect') as HTMLButtonElement | null;
  const available =
    state.printerFeatures?.hasCamera === true && (!state.authRequired || Boolean(state.authToken));

  if (reconnect) {
    reconnect.hidden = !available;
    reconnect.onclick = () => {
      teardownCameraStreamElements();
      initializeCamera();
    };
  }

  if (!available || !container || container.closest('.grid-item-hidden, .hidden, [hidden]')) {
    teardownCameraStreamElements();
    return;
  }

  void loadCameraStream(container);
}
