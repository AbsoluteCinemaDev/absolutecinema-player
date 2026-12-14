// Absolute Cinema's own player on the TV (14 Dec 2026).
//
// Google's Default Media Receiver keeps only about 10 s ahead of the current spot and a couple of
// seconds behind, so every skip or rewind fetched the film again over the Wi-Fi (13–17 Mbit/s to
// the user's TV: 3–6 s a jump). This player plays the film's package (HLS with fMP4 pieces)
// through Shaka Player and keeps up to WINDOW seconds before and after the spot. What's behind
// costs no network: it's what was watched. What's ahead fills as fast as the Wi-Fi allows. If the
// TV's memory can't hold it all, Shaka shrinks the window by itself (it lowers its goal when the
// browser says the buffer is full). Skips and rewinds inside the window play at once.
//
// The app talks to it like to Google's receiver (LOAD, SEEK, PLAY, PAUSE, tracks, styles), so
// nothing else changes on the iPad and iPhone. It also sends, on its own channel, how big the
// window is and how fast the film arrives, for the app's test log.
'use strict';

const NAMESPACE = 'urn:x-cast:com.absolutecinema.player';
const VERSION = '2026-12-14.1';
const WINDOW = 120;        // seconds before and after the spot, at most

const context = cast.framework.CastReceiverContext.getInstance();
const player = context.getPlayerManager();

// MARK: Playing

const playbackConfig = new cast.framework.PlaybackConfig();
// After the picture runs out (a jump outside the window), play on as soon as half a second is in
playbackConfig.autoResumeDuration = 0.5;
playbackConfig.shakaConfig = {
  streaming: {
    bufferingGoal: WINDOW,     // ahead: as much as the Wi-Fi brings, up to the window
    bufferBehind: WINDOW,      // behind: what was watched stays, up to the window
    rebufferingGoal: 0.5,      // starting and after a jump outside the window: play as soon as possible
    evictionGoal: 2,
    retryParameters: { timeout: 30000, maxAttempts: 5, baseDelay: 300, backoffFactor: 2 },
  },
};

// The pieces are fMP4, whatever the app forgot to say
player.setMessageInterceptor(cast.framework.messages.MessageType.LOAD, (request) => {
  const media = request.media || {};
  if ((media.contentType || '').includes('mpegurl')) {
    media.hlsSegmentFormat = media.hlsSegmentFormat || cast.framework.messages.HlsSegmentFormat.FMP4;
    media.hlsVideoSegmentFormat = media.hlsVideoSegmentFormat || cast.framework.messages.HlsVideoSegmentFormat.FMP4;
  }
  loadAsked = Date.now();
  say({ type: 'load', at: request.currentTime || 0 });
  return request;
});

// Whether a jump lands inside the window, for the log
player.setMessageInterceptor(cast.framework.messages.MessageType.SEEK, (request) => {
  const target = request.currentTime;
  if (typeof target === 'number') {
    const inside = windowAround(target) !== null;
    seekAsked = { at: Date.now(), target, inside };
  }
  return request;
});

// MARK: Reporting to the app

let loadAsked = 0;
let seekAsked = null;
let lastWindow = null;

function say(message) {
  try {
    context.sendCustomMessage(NAMESPACE, undefined, Object.assign({ version: VERSION }, message));
  } catch (error) {
    // No app connected right now
  }
}

function mediaElement() {
  if (typeof player.getMediaElement === 'function') {
    const element = player.getMediaElement();
    if (element) return element;
  }
  const direct = document.querySelector('video');
  if (direct) return direct;
  const host = document.querySelector('cast-media-player');
  return host && host.shadowRoot ? host.shadowRoot.querySelector('video') : null;
}

// The buffered stretch around `time`: { behind, ahead } in seconds, or null if it isn't loaded
function windowAround(time) {
  const element = mediaElement();
  if (!element || !element.buffered) return null;
  const ranges = element.buffered;
  for (let i = 0; i < ranges.length; i++) {
    // Pieces of picture and sound meet with tiny gaps; 0.3 s still counts as joined
    if (ranges.start(i) - 0.3 <= time && time <= ranges.end(i) + 0.3) {
      let start = ranges.start(i), end = ranges.end(i);
      for (let j = i - 1; j >= 0 && ranges.end(j) + 0.3 >= start; j--) start = ranges.start(j);
      for (let j = i + 1; j < ranges.length && ranges.start(j) - 0.3 <= end; j++) end = ranges.end(j);
      return { behind: Math.max(0, time - start), ahead: Math.max(0, end - time) };
    }
  }
  return null;
}

function bandwidth() {
  try {
    const stats = typeof player.getStats === 'function' ? player.getStats() : null;
    if (stats && stats.estimatedBandwidth) return Math.round(stats.estimatedBandwidth / 1e5) / 10;   // Mbit/s
  } catch (error) { /* not known */ }
  return null;
}

// Every 2 s while a film is on: the window, when it changed by more than a few seconds
setInterval(() => {
  const element = mediaElement();
  if (!element || !element.duration) return;
  const around = windowAround(element.currentTime) || { behind: 0, ahead: 0 };
  const now = { behind: Math.round(around.behind), ahead: Math.round(around.ahead) };
  if (lastWindow && Math.abs(now.behind - lastWindow.behind) < 10 && Math.abs(now.ahead - lastWindow.ahead) < 10) return;
  lastWindow = now;
  say({ type: 'window', time: Math.round(element.currentTime), behind: now.behind, ahead: now.ahead, mbits: bandwidth() });
}, 2000);

player.addEventListener(cast.framework.events.EventType.PLAYING, () => {
  if (seekAsked) {
    say({ type: 'seeked', inside: seekAsked.inside, seconds: (Date.now() - seekAsked.at) / 1000 });
    seekAsked = null;
  } else if (loadAsked) {
    say({ type: 'started', seconds: (Date.now() - loadAsked) / 1000 });
    loadAsked = 0;
  }
});

player.addEventListener(cast.framework.events.EventType.ERROR, (event) => {
  say({ type: 'error', code: event.detailedErrorCode || null, reason: event.reason || null,
        detail: event.error && event.error.message ? String(event.error.message).slice(0, 200) : null });
});

// MARK: Start

const options = new cast.framework.CastReceiverOptions();
options.playbackConfig = playbackConfig;
options.useShakaForHls = true;
options.customNamespaces = { [NAMESPACE]: cast.framework.system.MessageType.JSON };
// Paused for a long while (a break), the film stays on the TV
options.disableIdleTimeout = true;
context.start(options);
