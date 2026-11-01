import { StrictMode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ClipboardEvent, ComponentProps, CSSProperties, PointerEvent as ReactPointerEvent } from 'react';
import { createRoot } from 'react-dom/client';
import {
  ControlBar,
  LiveKitRoom,
  RoomAudioRenderer,
  VideoTrack,
  useParticipants,
  useLocalParticipant,
  useRoomContext,
  useTracks,
} from '@livekit/components-react';
import { AudioPresets, ConnectionState, isRemoteParticipant, LocalAudioTrack, RoomEvent, Track } from 'livekit-client';
import type { AudioCaptureOptions, Participant, RemoteParticipant, Room as LiveKitClientRoom } from 'livekit-client';
import type { DeepFilterNoiseFilterProcessor } from 'deepfilternet3-noise-filter';
import '@livekit/components-styles';
import './styles.css';
import { normalizeParticipantVolumes, updateParticipantVolume } from './participantVolumeSettings';

type RoomInfo = { id: string; name: string };
type ConnectionDetails = { token: string; appToken: string; serverUrl: string; identity: string };
type ActiveConnection = ConnectionDetails & { room: RoomInfo; name: string };
type ChatReaction = { emoji: string; count: number; own: boolean; recent?: Array<{ author: string; reactedAt: number }>; truncated?: boolean };
type ChatMessage = { id: string; author: string; text: string; sentAt: number; imageUrl?: string; own?: boolean; reactions?: ChatReaction[] };
type AdminParticipant = { identity: string; name: string };
type NetworkQuality = 'unknown' | 'excellent' | 'good' | 'poor' | 'reconnecting';
type MusicModeStatus = { active: boolean; own: boolean; ownerName?: string };
type TrackReferenceOrPlaceholder = ComponentProps<typeof VideoTrack>['trackRef'];
type VisualParticipant = {
  id: string;
  label?: string;
  participant: Participant;
  track?: TrackReferenceOrPlaceholder;
  isDebug?: boolean;
};

const ROOM_PARTICIPANT_LIMIT = 9;
const DEBUG_NAMES = ['Вера', 'Денис', 'Елена', 'Марк', 'Ника', 'Олег', 'Саша', 'Юлия'];
const DEBUG_USER_NAME = 'Андрей Сергеевич';
const MICROPHONE_DEVICE_KEY = 'call-app.microphone-device-id';
const PROFILE_SETTINGS_KEY = 'call-app.browser-profile-v1';
const SUGGESTED_NAMES = ['Алексей', 'Вера', 'Денис', 'Елена', 'Марк', 'Ника', 'Олег', 'Саша', 'Юлия'];
const CHAT_REACTIONS = ['👍', '❤️', '😂', '😮', '😢', '😡', '🎲', '🔥', '👏', '💯', '🤔', '👀', '🙏', '✅', '❌', '⚔️', '✨', '💀', '🤡', '🍿', '🐱', '🎉'];
const IS_FIREFOX = /Firefox\//i.test(window.navigator.userAgent);
const IS_WINDOWS_CHROMIUM = /Windows/i.test(window.navigator.userAgent) && /(Chrome|Chromium|Edg)\//i.test(window.navigator.userAgent);
const EXPERIMENTAL_DEEP_FILTER_ROOM_ID = 'room-5';
const DEEP_FILTER_ASSET_ROOT = `${window.location.origin}/deepfilternet`;
const DEEP_FILTER_SUPPRESSION_DB = 30;
const ROOMS: RoomInfo[] = [
  { id: 'room-1', name: 'Магическое место' },
  { id: 'room-2', name: 'Гостиница «У Рина с Ралом»' },
  { id: 'room-3', name: 'Подземелье урона кринжом' },
  { id: 'room-4', name: 'Палатка на Сигиле' },
  { id: 'room-5', name: 'Комната отдыха в ярости' },
  { id: 'room-6', name: 'Зеленая дверь в белой стене' },
];

type BrowserProfileSettings = {
  cameraEnabled: boolean;
  microphoneEnabled: boolean;
  noiseSuppression: boolean;
  soundEnabled: boolean;
  microphoneDeviceId: string;
  cameraDeviceId: string;
  audioOutputDeviceId: string;
  participantVolumes: Record<string, number>;
};

let browserProfileSettingsCache: BrowserProfileSettings | undefined;

function validDeviceId(value: unknown) {
  return typeof value === 'string' && value.length > 0 && value.length <= 512 ? value : 'default';
}

function cameraCaptureOptionsForDevice(deviceId: string) {
  return {
    deviceId: deviceId === 'default' ? 'default' : { exact: deviceId },
    // Start in a widely supported native mode. A separate, fail-open pass asks
    // affected Windows Chromium builds to repack the complete frame after the
    // camera is live; keeping that out of initial capture prevents an unusual
    // camera from failing to start altogether.
    width: { ideal: 1280 },
    height: { ideal: 720 },
    frameRate: { ideal: 30, max: 30 },
    resizeMode: 'none' as const,
  };
}

function scaledCameraFrameSize(width: number, height: number) {
  const greatestCommonDivisor = (first: number, second: number): number => second === 0 ? first : greatestCommonDivisor(second, first % second);
  const divisor = greatestCommonDivisor(width, height);
  let multiplier = Math.floor(divisor * 0.8);
  // Even dimensions avoid introducing a new chroma-padding edge in YUV 4:2:0.
  if (multiplier % 2 !== 0) multiplier -= 1;
  const target = { width: width / divisor * multiplier, height: height / divisor * multiplier };
  return target.width >= 320 && target.height >= 240 ? target : null;
}

function getBrowserProfileSettings(): BrowserProfileSettings {
  if (browserProfileSettingsCache) return browserProfileSettingsCache;
  let stored: Partial<BrowserProfileSettings> = {};
  try {
    const parsed = JSON.parse(window.localStorage.getItem(PROFILE_SETTINGS_KEY) ?? '{}') as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) stored = parsed as Partial<BrowserProfileSettings>;
  } catch {
    // Invalid or unavailable storage falls back to the legacy settings below.
  }
  let legacyVolumes: unknown = {};
  try {
    legacyVolumes = JSON.parse(window.localStorage.getItem('call-app.participant-volumes') ?? '{}');
  } catch {
    // Ignore a malformed legacy volume map.
  }
  const booleanSetting = (value: unknown, legacyKey: string, fallback: boolean) => (
    typeof value === 'boolean' ? value : window.localStorage.getItem(legacyKey) === null ? fallback : window.localStorage.getItem(legacyKey) !== 'false'
  );
  browserProfileSettingsCache = {
    cameraEnabled: booleanSetting(stored.cameraEnabled, 'call-app.camera-enabled', true),
    microphoneEnabled: booleanSetting(stored.microphoneEnabled, 'call-app.microphone-enabled', true),
    noiseSuppression: typeof stored.noiseSuppression === 'boolean' ? stored.noiseSuppression : true,
    soundEnabled: typeof stored.soundEnabled === 'boolean' ? stored.soundEnabled : true,
    microphoneDeviceId: validDeviceId(stored.microphoneDeviceId ?? window.localStorage.getItem(MICROPHONE_DEVICE_KEY)),
    cameraDeviceId: validDeviceId(stored.cameraDeviceId),
    audioOutputDeviceId: validDeviceId(stored.audioOutputDeviceId),
    participantVolumes: normalizeParticipantVolumes(stored.participantVolumes ?? legacyVolumes),
  };
  try {
    window.localStorage.setItem(PROFILE_SETTINGS_KEY, JSON.stringify(browserProfileSettingsCache));
  } catch {
    // The call remains usable when private browsing blocks persistence.
  }
  return browserProfileSettingsCache;
}

function updateBrowserProfileSettings(patch: Partial<BrowserProfileSettings>) {
  browserProfileSettingsCache = { ...getBrowserProfileSettings(), ...patch };
  try {
    window.localStorage.setItem(PROFILE_SETTINGS_KEY, JSON.stringify(browserProfileSettingsCache));
  } catch {
    // Settings remain valid for the current tab even if persistent storage fails.
  }
}

function loadSavedParticipantVolumes() {
  return Object.entries(getBrowserProfileSettings().participantVolumes);
}

const participantVolumeByIdentity = new Map<string, number>();
const participantVolumeByName = new Map<string, number>(loadSavedParticipantVolumes());

function saveParticipantVolume(key: string, volume: number) {
  const volumes = updateParticipantVolume(Object.fromEntries(participantVolumeByName), key, volume);
  if (volumes[key] !== volume) return;
  participantVolumeByName.set(key, volume);
  updateBrowserProfileSettings({ participantVolumes: volumes });
}
function roomFromUrl() {
  const roomId = new URLSearchParams(window.location.search).get('room');
  return ROOMS.find((room) => room.id === roomId) ?? ROOMS[0];
}

function Conference({ currentRoom, appToken, name, noiseSuppression, musicMode, onNoiseSuppressionChange, onMusicModeChange, onCameraPreferenceChange, onMicrophonePreferenceChange, onCameraDeviceChange, onMicrophoneDeviceChange }: { currentRoom: RoomInfo; appToken: string; name: string; noiseSuppression: boolean; musicMode: boolean; onNoiseSuppressionChange: (value: boolean) => void; onMusicModeChange: (value: boolean) => void; onCameraPreferenceChange: (value: boolean) => void; onMicrophonePreferenceChange: (value: boolean) => void; onCameraDeviceChange: (deviceId: string) => void; onMicrophoneDeviceChange: (deviceId: string) => void }) {
  const room = useRoomContext();
  const { localParticipant } = useLocalParticipant();
  const tracks = useTracks([Track.Source.Camera]);
  const screenTracks = useTracks([Track.Source.ScreenShare]);
  const participants = useParticipants();
  const [selectedParticipantId, setSelectedParticipantId] = useState<string | null>(null);
  const [debugNames, setDebugNames] = useState<string[]>([]);
  const [debugError, setDebugError] = useState('');
  const [deviceError, setDeviceError] = useState('');
  const [chatOpen, setChatOpen] = useState(false);
  const [chatWidth, setChatWidth] = useState<number | null>(null);
  const [unreadCount, setUnreadCount] = useState(0);
  const [chatDraft, setChatDraft] = useState('');
  const [chatMessages, setChatMessages] = useState<ChatMessage[]>([]);
  const [networkQuality, setNetworkQuality] = useState<NetworkQuality>('unknown');
  const [soundEnabled, setSoundEnabled] = useState(() => getBrowserProfileSettings().soundEnabled);
  const [, setNetworkRevision] = useState(0);
  const [screenShareClaimed, setScreenShareClaimed] = useState(false);
  const [sidePanelWidth, setSidePanelWidth] = useState<number | null>(null);
  const [nameEditorOpen, setNameEditorOpen] = useState(false);
  const [nameDraft, setNameDraft] = useState('');
  const [adminOpen, setAdminOpen] = useState(false);
  const [adminPin, setAdminPin] = useState('');
  const [adminAuthorized, setAdminAuthorized] = useState(false);
  const [adminParticipants, setAdminParticipants] = useState<AdminParticipant[]>([]);
  const [deepFilterReady, setDeepFilterReady] = useState(false);
  const [deepFilterActive, setDeepFilterActive] = useState(false);
  const [deepFilterUnavailable, setDeepFilterUnavailable] = useState(false);
  const [musicModeStatus, setMusicModeStatus] = useState<MusicModeStatus>({ active: false, own: false });
  const [musicModeSwitching, setMusicModeSwitching] = useState(false);
  const adminClickCountRef = useRef(0);
  const adminClickResetRef = useRef<number | undefined>(undefined);
  const screenShareClaimedRef = useRef(false);
  const musicModeClaimedRef = useRef(false);
  const noiseSuppressionBeforeMusicRef = useRef(noiseSuppression);
  const deepFilterReadyRef = useRef(false);
  const deepFilterUnavailableRef = useRef(false);
  const deepFilterSwitchingRef = useRef(false);
  const deepFilterPreparePromiseRef = useRef<Promise<boolean> | null>(null);
  const deepFilterStartPromiseRef = useRef<Promise<void> | null>(null);
  const deepFilterProcessorRef = useRef<DeepFilterNoiseFilterProcessor | null>(null);
  const internalMicrophoneRestartRef = useRef(false);
  const initialMicrophoneDeviceSyncedRef = useRef(false);
  const preferredMicrophoneDeviceRef = useRef(getBrowserProfileSettings().microphoneDeviceId);
  const repackedCameraTracksRef = useRef(new WeakSet<MediaStreamTrack>());
  const cameraWasEnabledRef = useRef(false);
  const chatOpenRef = useRef(false);
  const chatRefreshTimerRef = useRef<number | undefined>(undefined);
  const authorizedHeaders = useMemo(() => ({ 'Content-Type': 'application/json', Authorization: `Bearer ${appToken}` }), [appToken]);
  const publishDefaults = room.options.publishDefaults ?? (room.options.publishDefaults = {});
  const mutableRoomOptions = room.options as typeof room.options & { stopMicTrackOnMute?: boolean };

  const refreshMusicModeStatus = useCallback(async () => {
    try {
      const response = await fetch(`/api/music-mode/status?roomId=${encodeURIComponent(currentRoom.id)}`, { headers: authorizedHeaders });
      if (!response.ok) return;
      setMusicModeStatus(await response.json() as MusicModeStatus);
    } catch {
      // The mode itself keeps working if this supplementary shared indicator cannot refresh.
    }
  }, [authorizedHeaders, currentRoom.id]);

  useEffect(() => {
    void refreshMusicModeStatus();
    const interval = window.setInterval(() => void refreshMusicModeStatus(), 10_000);
    return () => window.clearInterval(interval);
  }, [refreshMusicModeStatus]);

  const orderedTracks = useMemo(
    () => [...tracks].sort((first, second) => Number(Boolean(second.participant.isLocal)) - Number(Boolean(first.participant.isLocal))),
    [tracks],
  );
  const visualParticipants = useMemo<VisualParticipant[]>(() => {
    const tracksByIdentity = new Map(orderedTracks.map((track) => [track.participant.identity, track]));
    const realParticipants = [...participants]
      .sort((first, second) => Number(Boolean(second.isLocal)) - Number(Boolean(first.isLocal)))
      .map((participant) => ({
        id: `real:${participant.identity}`,
        participant,
        track: tracksByIdentity.get(participant.identity),
      }));
    const localParticipant = participants.find((participant) => participant.isLocal);
    const localTrack = localParticipant && tracksByIdentity.get(localParticipant.identity);
    if (!localParticipant || !localTrack) return realParticipants;
    return [...realParticipants, ...debugNames.map((debugName, index) => ({
      id: `debug:${index}:${debugName}`,
      label: debugName,
      participant: localParticipant,
      track: localTrack,
      isDebug: true,
    }))];
  }, [debugNames, orderedTracks, participants]);
  const selectedParticipant = visualParticipants.find((participant) => participant.id === selectedParticipantId);
  const otherParticipants = selectedParticipant
    ? visualParticipants.filter((participant) => participant.id !== selectedParticipant.id)
    : [];
  const activeScreenTrack = screenTracks[0];
  const remoteScreenIsActive = screenTracks.some((track) => !track.participant.isLocal);
  const screenSidebarParticipants = activeScreenTrack
    ? visualParticipants.filter((participant) => participant.id !== `real:${activeScreenTrack.participant.identity}`)
    : [];
  const sidePanelStyle = sidePanelWidth === null ? undefined : { '--side-panel-width': `${sidePanelWidth}px` } as CSSProperties;
  const chatPanelStyle = chatWidth === null ? undefined : { '--chat-panel-width': `${chatWidth}px` } as CSSProperties;

  function startSidebarResize(event: ReactPointerEvent<HTMLDivElement>) {
    const layout = event.currentTarget.parentElement;
    if (!layout) return;
    event.preventDefault();
    const resize = (moveEvent: PointerEvent) => {
      const bounds = layout.getBoundingClientRect();
      const nextWidth = Math.round(Math.min(Math.max(bounds.right - moveEvent.clientX, 180), Math.min(520, bounds.width * 0.48)));
      setSidePanelWidth(nextWidth);
    };
    const stopResize = () => {
      document.removeEventListener('pointermove', resize);
      document.removeEventListener('pointerup', stopResize);
    };
    document.addEventListener('pointermove', resize);
    document.addEventListener('pointerup', stopResize, { once: true });
  }

  function startChatResize(event: ReactPointerEvent<HTMLDivElement>) {
    const layout = event.currentTarget.parentElement;
    if (!layout) return;
    event.preventDefault();
    const resize = (moveEvent: PointerEvent) => {
      const bounds = layout.getBoundingClientRect();
      const nextWidth = Math.round(Math.min(Math.max(bounds.right - moveEvent.clientX, 280), Math.min(560, bounds.width * 0.48)));
      setChatWidth(nextWidth);
    };
    const stopResize = () => {
      document.removeEventListener('pointermove', resize);
      document.removeEventListener('pointerup', stopResize);
    };
    document.addEventListener('pointermove', resize);
    document.addEventListener('pointerup', stopResize, { once: true });
  }

  useEffect(() => {
    if (selectedParticipantId && !selectedParticipant) {
      setSelectedParticipantId(null);
    }
  }, [selectedParticipantId, selectedParticipant]);

  useEffect(() => {
    const showDeviceError = (error: Error, kind?: MediaDeviceKind) => setDeviceError(`Не удалось переключить ${kind === 'audioinput' ? 'микрофон' : kind === 'videoinput' ? 'камеру' : 'устройство'}: ${error.message}`);
    room.on(RoomEvent.MediaDevicesError, showDeviceError);
    return () => { room.off(RoomEvent.MediaDevicesError, showDeviceError); };
  }, [room]);

  useEffect(() => {
    if (!deviceError) return;
    const timeout = window.setTimeout(() => setDeviceError(''), 5000);
    return () => window.clearTimeout(timeout);
  }, [deviceError]);

  useEffect(() => {
    const report = (event: string, detail = '') => {
      void fetch('/api/telemetry', {
        method: 'POST',
        headers: authorizedHeaders,
        body: JSON.stringify({ roomId: currentRoom.id, event, detail }),
        keepalive: true,
      }).catch(() => undefined);
    };
    const onReconnecting = () => { setNetworkQuality('reconnecting'); report('reconnecting'); };
    const onReconnected = () => { setNetworkQuality('unknown'); report('reconnected'); };
    const onDisconnected = (reason?: unknown) => report('disconnected', String(reason ?? 'unknown'));
    const onOffline = () => report('browser-offline');
    const onOnline = () => report('browser-online');
    const onMediaDevicesError = (error: Error, kind?: MediaDeviceKind) => report('media-devices-error', `${kind ?? 'unknown'}:${error.name}:${error.message}`);
    const onActiveDeviceChanged = (kind: MediaDeviceKind, deviceId: string) => {
      if (kind === 'audioinput') {
        preferredMicrophoneDeviceRef.current = deviceId;
        updateBrowserProfileSettings({ microphoneDeviceId: deviceId });
        onMicrophoneDeviceChange(deviceId);
      } else if (kind === 'videoinput') {
        updateBrowserProfileSettings({ cameraDeviceId: deviceId });
        onCameraDeviceChange(deviceId);
      }
      report('active-device-changed', `${kind}:${deviceId === 'default' ? 'default' : 'specific'}`);
    };
    const onConnectionQualityChanged = (quality: string, participant?: Participant) => {
      if (!participant || participant.isLocal) {
        setNetworkQuality(normalizeNetworkQuality(quality));
        report('connection-quality', quality);
      } else {
        setNetworkRevision((revision) => revision + 1);
      }
    };
    report('joined');
    room.on(RoomEvent.Reconnecting, onReconnecting);
    room.on(RoomEvent.Reconnected, onReconnected);
    room.on(RoomEvent.Disconnected, onDisconnected);
    room.on(RoomEvent.MediaDevicesError, onMediaDevicesError);
    room.on(RoomEvent.ActiveDeviceChanged, onActiveDeviceChanged);
    room.on(RoomEvent.ConnectionQualityChanged, onConnectionQualityChanged);
    window.addEventListener('offline', onOffline);
    window.addEventListener('online', onOnline);
    return () => {
      room.off(RoomEvent.Reconnecting, onReconnecting);
      room.off(RoomEvent.Reconnected, onReconnected);
      room.off(RoomEvent.Disconnected, onDisconnected);
      room.off(RoomEvent.MediaDevicesError, onMediaDevicesError);
      room.off(RoomEvent.ActiveDeviceChanged, onActiveDeviceChanged);
      room.off(RoomEvent.ConnectionQualityChanged, onConnectionQualityChanged);
      window.removeEventListener('offline', onOffline);
      window.removeEventListener('online', onOnline);
    };
  }, [room, currentRoom.id, authorizedHeaders, onCameraDeviceChange, onMicrophoneDeviceChange]);

  useEffect(() => {
    updateBrowserProfileSettings({ soundEnabled });
  }, [soundEnabled]);

  const refreshChat = useCallback(async (countUnread = false) => {
    const response = await fetch(`/api/chat?roomId=${encodeURIComponent(currentRoom.id)}`, { headers: authorizedHeaders });
    if (!response.ok) throw new Error('Не удалось загрузить сообщения.');
    const { messages } = await response.json() as { messages: ChatMessage[] };
    setChatMessages((currentMessages) => {
      if (countUnread && !chatOpenRef.current) {
        const currentIds = new Set(currentMessages.map((message) => message.id));
        const incomingCount = messages.filter((message) => !message.own && !currentIds.has(message.id)).length;
        if (incomingCount) setUnreadCount((count) => count + incomingCount);
      }
      return messages.sort((first, second) => first.sentAt - second.sentAt).slice(-100);
    });
  }, [authorizedHeaders, currentRoom.id]);

  const scheduleChatRefresh = useCallback(() => {
    if (chatRefreshTimerRef.current !== undefined) return;
    chatRefreshTimerRef.current = window.setTimeout(() => {
      chatRefreshTimerRef.current = undefined;
      void refreshChat(true).catch(() => undefined);
    }, 1000);
  }, [refreshChat]);

  useEffect(() => {
    let cancelled = false;
    void refreshChat().catch(() => { if (!cancelled) setDeviceError('Не удалось загрузить историю чата.'); });
    const interval = window.setInterval(() => {
      if (!cancelled) void refreshChat(true).catch(() => undefined);
    }, 10_000);
    return () => { cancelled = true; window.clearInterval(interval); };
  }, [refreshChat]);

  useEffect(() => {
    const onDataReceived = (payload: Uint8Array, participant?: Participant) => {
      if (payload.byteLength > 256) return;
      try {
        const payloadObject = JSON.parse(new TextDecoder().decode(payload)) as { type?: unknown };
        // The data channel is only a low-latency invalidation signal. Message
        // contents always come from the authenticated server API.
        if (participant && ['chat-sync', 'chat', 'chat-delete', 'chat-reaction'].includes(String(payloadObject.type))) {
          scheduleChatRefresh();
        }
      } catch {
        // Other features can use the same data channel; messages not belonging to chat are ignored.
      }
    };
    room.on(RoomEvent.DataReceived, onDataReceived);
    return () => {
      room.off(RoomEvent.DataReceived, onDataReceived);
      window.clearTimeout(chatRefreshTimerRef.current);
      chatRefreshTimerRef.current = undefined;
    };
  }, [room, scheduleChatRefresh]);

  useEffect(() => {
    chatOpenRef.current = chatOpen;
    if (chatOpen) setUnreadCount(0);
  }, [chatOpen]);

  async function releaseScreenShare(keepalive = false) {
    if (!screenShareClaimedRef.current) return;
    screenShareClaimedRef.current = false;
    setScreenShareClaimed(false);
    try {
      await fetch('/api/screen-share/release', {
        method: 'POST',
        headers: authorizedHeaders,
        body: JSON.stringify({ roomId: currentRoom.id }),
        keepalive,
      });
    } catch {
      // The temporary lock expires server-side if the connection disappears unexpectedly.
    }
  }

  async function releaseMusicMode(keepalive = false) {
    if (!musicModeClaimedRef.current) return;
    musicModeClaimedRef.current = false;
    try {
      await fetch('/api/music-mode/release', {
        method: 'POST',
        headers: authorizedHeaders,
        body: JSON.stringify({ roomId: currentRoom.id }),
        keepalive,
      });
    } catch {
      // The server-side lock also has a finite expiry for unexpected browser closes.
    }
  }

  useEffect(() => {
    const onLocalTrackUnpublished = () => {
      if (!localParticipant.isScreenShareEnabled) void releaseScreenShare();
    };
    room.on(RoomEvent.LocalTrackUnpublished, onLocalTrackUnpublished);
    return () => {
      room.off(RoomEvent.LocalTrackUnpublished, onLocalTrackUnpublished);
      void releaseScreenShare(true);
      void releaseMusicMode(true);
    };
  }, [room, localParticipant, currentRoom.id]);

  useEffect(() => {
    if (!screenShareClaimed) return;
    let consecutiveFailures = 0;
    const renew = async () => {
      try {
        const response = await fetch('/api/screen-share/claim', { method: 'POST', headers: authorizedHeaders, body: JSON.stringify({ roomId: currentRoom.id }) });
        if (response.ok) {
          consecutiveFailures = 0;
          return;
        }
        consecutiveFailures += 1;
        if (response.status === 409 || response.status === 401 || consecutiveFailures >= 2) {
          screenShareClaimedRef.current = false;
          setScreenShareClaimed(false);
          await localParticipant.setScreenShareEnabled(false).catch(() => undefined);
          setDeviceError('Демонстрация остановлена: сервер не смог продлить блокировку.');
        }
      } catch {
        consecutiveFailures += 1;
        if (consecutiveFailures >= 2) setDeviceError('Не удаётся продлить блокировку демонстрации. Проверьте соединение.');
      }
    };
    const interval = window.setInterval(() => void renew(), 60_000);
    return () => window.clearInterval(interval);
  }, [screenShareClaimed, authorizedHeaders, currentRoom.id, localParticipant]);

  useEffect(() => {
    if (!musicMode || !musicModeClaimedRef.current) return;
    let consecutiveFailures = 0;
    const renew = async () => {
      try {
        const response = await fetch('/api/music-mode/claim', { method: 'POST', headers: authorizedHeaders, body: JSON.stringify({ roomId: currentRoom.id }) });
        if (response.ok) {
          consecutiveFailures = 0;
          return;
        }
        consecutiveFailures += 1;
        if (response.status === 409 || response.status === 401 || consecutiveFailures >= 2) {
          musicModeClaimedRef.current = false;
          publishDefaults.audioPreset = AudioPresets.music;
          publishDefaults.forceStereo = false;
          onMusicModeChange(false);
          onNoiseSuppressionChange(noiseSuppressionBeforeMusicRef.current);
          await configureNoiseProcessing(noiseSuppressionBeforeMusicRef.current).catch(() => undefined);
          setDeviceError('Режим Кенку выключен: сервер не смог продлить блокировку.');
        }
      } catch {
        consecutiveFailures += 1;
        if (consecutiveFailures >= 2) setDeviceError('Не удаётся продлить блокировку режима Кенку. Проверьте соединение.');
      }
    };
    const interval = window.setInterval(() => void renew(), 60_000);
    return () => window.clearInterval(interval);
  }, [musicMode, authorizedHeaders, currentRoom.id, room, publishDefaults, onMusicModeChange, onNoiseSuppressionChange]);

  useEffect(() => {
    // Some Chromium builds report camera control as mute/unmute, others as a
    // publication change. Reading the participant's effective state avoids
    // coupling preference persistence to either implementation.
    const syncCameraPreference = () => {
      if (localParticipant.isCameraEnabled) {
        cameraWasEnabledRef.current = true;
        onCameraPreferenceChange(true);
      } else if (cameraWasEnabledRef.current) {
        onCameraPreferenceChange(false);
      }
    };
    const interval = window.setInterval(syncCameraPreference, 350);
    syncCameraPreference();
    return () => window.clearInterval(interval);
  }, [localParticipant, onCameraPreferenceChange]);

  useEffect(() => {
    const markInitialMicrophoneAsDefault = (publication?: { source: Track.Source }) => {
      if (initialMicrophoneDeviceSyncedRef.current || publication?.source && publication.source !== Track.Source.Microphone) return;
      const microphonePublication = localParticipant.getTrackPublication(Track.Source.Microphone);
      if (!microphonePublication) return;
      initialMicrophoneDeviceSyncedRef.current = true;
      if (preferredMicrophoneDeviceRef.current !== 'default') return;
      // The browser resolves the reserved "default" device to a physical id.
      // LiveKit then exposes that physical id in its menu even though the system
      // default was requested. Keep the semantic selection as "default" so both
      // the UI and later microphone restarts follow OS changes.
      localParticipant.activeDeviceMap.set('audioinput', 'default');
      room.emit(RoomEvent.ActiveDeviceChanged, 'audioinput', 'default');
    };
    markInitialMicrophoneAsDefault();
    room.on(RoomEvent.LocalTrackPublished, markInitialMicrophoneAsDefault);
    return () => { room.off(RoomEvent.LocalTrackPublished, markInitialMicrophoneAsDefault); };
  }, [localParticipant, room]);

  useEffect(() => {
    if (!IS_WINDOWS_CHROMIUM) return;
    let stopped = false;
    const report = (detail: string) => {
      void fetch('/api/telemetry', {
        method: 'POST', headers: authorizedHeaders,
        body: JSON.stringify({ roomId: currentRoom.id, event: 'camera-buffer-repack', detail }),
        keepalive: true,
      }).catch(() => undefined);
    };
    const repackCameraFrame = async (published?: { source: Track.Source }) => {
      if (published?.source && published.source !== Track.Source.Camera) return;
      const publication = localParticipant.getTrackPublication(Track.Source.Camera);
      const mediaTrack = publication?.track?.mediaStreamTrack;
      if (!mediaTrack || mediaTrack.readyState !== 'live' || repackedCameraTracksRef.current.has(mediaTrack)) return;
      repackedCameraTracksRef.current.add(mediaTrack);
      const before = mediaTrack.getSettings();
      try {
        if (!before.width || !before.height) {
          report('skip:source-dimensions-unavailable');
          return;
        }
        const target = scaledCameraFrameSize(before.width, before.height);
        if (!target || target.width === before.width && target.height === before.height) {
          report(`skip:unsupported-source-size:${before.width}x${before.height}`);
          return;
        }
        const supported = navigator.mediaDevices.getSupportedConstraints() as MediaTrackSupportedConstraints & { resizeMode?: boolean };
        const constraints: MediaTrackConstraints & { resizeMode?: ConstrainDOMString } = {
          width: { exact: target.width },
          height: { exact: target.height },
          aspectRatio: { exact: before.width / before.height },
          frameRate: { ideal: 30, max: 30 },
        };
        if (supported.resizeMode) constraints.resizeMode = { exact: 'crop-and-scale' };
        await mediaTrack.applyConstraints(constraints);
        if (stopped) return;
        const after = mediaTrack.getSettings() as MediaTrackSettings & { resizeMode?: string };
        report(`ok:${before.width ?? '?'}x${before.height ?? '?'}>${after.width ?? '?'}x${after.height ?? '?'};resize=${String(after.resizeMode ?? 'unknown')}`);
      } catch (error) {
        if (!stopped) report(`skip:${error instanceof Error ? `${error.name}:${error.message}` : String(error)}`);
      }
    };
    const onActiveDeviceChanged = (kind: MediaDeviceKind) => {
      if (kind === 'videoinput') window.setTimeout(() => void repackCameraFrame(), 0);
    };
    void repackCameraFrame();
    room.on(RoomEvent.LocalTrackPublished, repackCameraFrame);
    room.on(RoomEvent.ActiveDeviceChanged, onActiveDeviceChanged);
    return () => {
      stopped = true;
      room.off(RoomEvent.LocalTrackPublished, repackCameraFrame);
      room.off(RoomEvent.ActiveDeviceChanged, onActiveDeviceChanged);
    };
  }, [authorizedHeaders, currentRoom.id, localParticipant, room]);

  useEffect(() => {
    const onLocalTrackPublished = (publication: { source: Track.Source }) => {
      if (publication.source === Track.Source.Microphone) onMicrophonePreferenceChange(true);
    };
    const onTrackMuted = (publication: { source: Track.Source }, participant: { isLocal: boolean }) => {
      if (participant.isLocal && publication.source === Track.Source.Microphone && !internalMicrophoneRestartRef.current) onMicrophonePreferenceChange(false);
    };
    const onTrackUnmuted = (publication: { source: Track.Source }, participant: { isLocal: boolean }) => {
      if (participant.isLocal && publication.source === Track.Source.Microphone && !internalMicrophoneRestartRef.current) onMicrophonePreferenceChange(true);
    };
    room.on(RoomEvent.LocalTrackPublished, onLocalTrackPublished);
    room.on(RoomEvent.TrackMuted, onTrackMuted);
    room.on(RoomEvent.TrackUnmuted, onTrackUnmuted);
    return () => {
      room.off(RoomEvent.LocalTrackPublished, onLocalTrackPublished);
      room.off(RoomEvent.TrackMuted, onTrackMuted);
      room.off(RoomEvent.TrackUnmuted, onTrackUnmuted);
    };
  }, [room, onMicrophonePreferenceChange]);

  useEffect(() => {
    const isTextInput = (target: EventTarget | null) => target instanceof HTMLElement && ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.code !== 'Space' || event.repeat || isTextInput(event.target)) return;
      event.preventDefault();
      void localParticipant.setMicrophoneEnabled(!localParticipant.isMicrophoneEnabled).catch((error: Error) => setDeviceError(`Не удалось переключить микрофон: ${error.message}`));
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [localParticipant]);

  const deepFilterAvailableForRoom = currentRoom.id === EXPERIMENTAL_DEEP_FILTER_ROOM_ID;

  function reportDeepFilterStatus(detail: string) {
    void fetch('/api/telemetry', {
      method: 'POST', headers: authorizedHeaders,
      body: JSON.stringify({ roomId: currentRoom.id, event: 'deepfilter-status', detail }),
      keepalive: true,
    }).catch(() => undefined);
  }

  function markDeepFilterUnavailable(error: unknown) {
    const detail = error instanceof Error ? error.message : String(error);
    deepFilterReadyRef.current = false;
    deepFilterUnavailableRef.current = true;
    setDeepFilterReady(false);
    setDeepFilterUnavailable(true);
    setDeepFilterActive(false);
    console.warn('DeepFilterNet is unavailable; using browser noise suppression instead.', error);
    void fetch('/api/telemetry', {
      method: 'POST', headers: authorizedHeaders,
      body: JSON.stringify({ roomId: currentRoom.id, event: 'deepfilter-error', detail }),
      keepalive: true,
    }).catch(() => undefined);
  }

  async function ensureDeepFilterReady() {
    if (deepFilterReadyRef.current && deepFilterProcessorRef.current) return true;
    if (deepFilterUnavailableRef.current) return false;
    if (deepFilterPreparePromiseRef.current) return deepFilterPreparePromiseRef.current;
    const operation = (async () => {
      try {
        const { DeepFilterNoiseFilterProcessor: Processor } = await import('deepfilternet3-noise-filter');
        if (!Processor.isSupported()) throw new Error('браузер не поддерживает AudioWorklet или WebAssembly');
        const processor = new Processor({
          sampleRate: 48_000,
          noiseReductionLevel: DEEP_FILTER_SUPPRESSION_DB,
          enabled: true,
          assetConfig: { cdnUrl: DEEP_FILTER_ASSET_ROOT },
        });
        // Download and compile the 24 MB model in the background. setProcessor()
        // will then only build the audio graph instead of stalling first speech.
        await processor.processor.initialize();
        deepFilterProcessorRef.current = processor;
        deepFilterReadyRef.current = true;
        setDeepFilterReady(true);
        setDeepFilterUnavailable(false);
        reportDeepFilterStatus('prepared');
        return true;
      } catch (error) {
        markDeepFilterUnavailable(error);
        return false;
      }
    })();
    const trackedOperation = operation.finally(() => {
      if (deepFilterPreparePromiseRef.current === trackedOperation) deepFilterPreparePromiseRef.current = null;
    });
    deepFilterPreparePromiseRef.current = trackedOperation;
    return trackedOperation;
  }

  useEffect(() => {
    if (!deepFilterAvailableForRoom) return;
    let cancelled = false;
    void ensureDeepFilterReady().then((ready) => {
      if (!cancelled && ready) reportDeepFilterStatus('prepared-background');
    });
    return () => {
      cancelled = true;
      deepFilterReadyRef.current = false;
    };
  }, [deepFilterAvailableForRoom, authorizedHeaders, currentRoom.id]);

  async function stopDeepFilter() {
    await deepFilterStartPromiseRef.current?.catch(() => undefined);
    const publication = localParticipant.getTrackPublication(Track.Source.Microphone);
    const processor = publication?.track instanceof LocalAudioTrack ? publication.track.getProcessor() : undefined;
    if (processor && processor === deepFilterProcessorRef.current) await deepFilterProcessorRef.current.setEnabled(false);
    setDeepFilterActive(false);
  }

  function startDeepFilter(): Promise<void> {
    // The caller supplies the desired state. Do not read the React prop here:
    // immediately after clicking "вкл" it still contains the previous `false`
    // value until React commits the state update.
    if (!deepFilterAvailableForRoom || !deepFilterReadyRef.current || musicMode || musicModeClaimedRef.current || !localParticipant.isMicrophoneEnabled) return Promise.resolve();
    if (deepFilterStartPromiseRef.current) return deepFilterStartPromiseRef.current;
    const publication = localParticipant.getTrackPublication(Track.Source.Microphone);
    if (!(publication?.track instanceof LocalAudioTrack)) return Promise.resolve();
    const microphoneTrack = publication.track;
    const operation = (async () => {
      try {
        const ready = await ensureDeepFilterReady();
        const processor = deepFilterProcessorRef.current;
        if (!ready || !processor) throw new Error('модель не загрузилась');
        // DeepFilterNet replaces only browser noise suppression. Echo
        // cancellation and automatic gain remain useful for quiet voices.
        await microphoneTrack.mediaStreamTrack.applyConstraints({
          noiseSuppression: false,
          autoGainControl: true,
          echoCancellation: true,
        });
        if (microphoneTrack.getProcessor() === processor) {
          await processor.setEnabled(true);
        } else {
          await microphoneTrack.setProcessor(processor);
        }
        setDeepFilterActive(true);
        reportDeepFilterStatus('active');
      } catch (error) {
        await microphoneTrack.mediaStreamTrack.applyConstraints({
          noiseSuppression: true,
          autoGainControl: true,
          echoCancellation: true,
        }).catch(() => undefined);
        markDeepFilterUnavailable(error);
        throw error;
      }
    })();
    const trackedOperation = operation.finally(() => {
      if (deepFilterStartPromiseRef.current === trackedOperation) deepFilterStartPromiseRef.current = null;
    });
    deepFilterStartPromiseRef.current = trackedOperation;
    return trackedOperation;
  }

  async function restartMicrophone(captureOptions: AudioCaptureOptions) {
    if (!localParticipant.isMicrophoneEnabled) return;
    const selectedDeviceId = room.getActiveDevice('audioinput') ?? 'default';
    const deviceConstraint = selectedDeviceId === 'default' ? 'default' : { exact: selectedDeviceId };
    const previousStopOnMute = mutableRoomOptions.stopMicTrackOnMute;
    mutableRoomOptions.stopMicTrackOnMute = true;
    internalMicrophoneRestartRef.current = true;
    try {
      await localParticipant.setMicrophoneEnabled(false);
      await localParticipant.setMicrophoneEnabled(true, { ...captureOptions, deviceId: deviceConstraint });
      if (selectedDeviceId === 'default') {
        // Publishing resolves the alias to a physical id again; retain the
        // user's semantic choice after the internal restart.
        localParticipant.activeDeviceMap.set('audioinput', 'default');
        room.emit(RoomEvent.ActiveDeviceChanged, 'audioinput', 'default');
      }
    } finally {
      mutableRoomOptions.stopMicTrackOnMute = previousStopOnMute;
      window.setTimeout(() => { internalMicrophoneRestartRef.current = false; }, 0);
    }
  }

  async function enforceMusicModeCapture() {
    const publication = localParticipant.getTrackPublication(Track.Source.Microphone);
    if (!(publication?.track instanceof LocalAudioTrack)) throw new Error('Сначала включите микрофон.');
    const mediaTrack = publication.track.mediaStreamTrack;
    await mediaTrack.applyConstraints({
      noiseSuppression: { exact: false },
      echoCancellation: { exact: false },
      autoGainControl: { exact: false },
      channelCount: { ideal: 2 },
    });
    const settings = mediaTrack.getSettings();
    void fetch('/api/telemetry', {
      method: 'POST', headers: authorizedHeaders,
      body: JSON.stringify({ roomId: currentRoom.id, event: 'music-mode-settings', detail: `on:ns=${String(settings.noiseSuppression)},ec=${String(settings.echoCancellation)},agc=${String(settings.autoGainControl)},ch=${String(settings.channelCount)}` }),
      keepalive: true,
    }).catch(() => undefined);
    if (settings.noiseSuppression === true || settings.echoCancellation === true || settings.autoGainControl === true) {
      throw new Error('браузер не отключил обработку речи для выбранного микрофона');
    }
  }

  async function configureNoiseProcessing(enabled: boolean) {
    const customDeepFilterRequested = enabled && deepFilterAvailableForRoom && !musicMode && !musicModeClaimedRef.current;
    if (customDeepFilterRequested && !deepFilterReadyRef.current) await ensureDeepFilterReady();
    const useDeepFilter = customDeepFilterRequested && deepFilterReadyRef.current;
    // Attaching a processor directly keeps the already-published microphone
    // alive. Recreating it here caused LiveKit to re-fire its publication
    // event and made the processor state oscillate in the UI.
    if (useDeepFilter) {
      await startDeepFilter();
      return;
    }
    await stopDeepFilter();
    if (!localParticipant.isMicrophoneEnabled) return;
    const publication = localParticipant.getTrackPublication(Track.Source.Microphone);
    if (!(publication?.track instanceof LocalAudioTrack)) return;
    const captureOptions = {
      noiseSuppression: enabled,
      echoCancellation: enabled,
      autoGainControl: enabled,
    };
    try {
      // Most desktop browsers can change their built-in processing on the
      // existing source. This preserves the published track and avoids the
      // one-to-two-second silence caused by closing and reopening the device.
      await publication.track.mediaStreamTrack.applyConstraints(captureOptions);
    } catch {
      // A few devices reject live constraint changes. Keep the compatible
      // restart path for them instead of leaving the requested mode unapplied.
      await restartMicrophone(captureOptions);
    }
  }

  useEffect(() => {
    if (!deepFilterReady || !noiseSuppression || musicMode || musicModeClaimedRef.current || !deepFilterAvailableForRoom || !localParticipant.isMicrophoneEnabled || deepFilterActive || deepFilterSwitchingRef.current) return;
    deepFilterSwitchingRef.current = true;
    void configureNoiseProcessing(true)
      .catch((error) => setDeviceError(`Не удалось включить экспериментальный шумодав: ${error instanceof Error ? error.message : 'неизвестная ошибка'}`))
      .finally(() => { deepFilterSwitchingRef.current = false; });
  }, [deepFilterReady, noiseSuppression, musicMode, deepFilterAvailableForRoom, localParticipant, localParticipant.isMicrophoneEnabled, deepFilterActive]);

  useEffect(() => {
    const onLocalTrackPublished = () => {
      if (deepFilterReady && noiseSuppression && !musicMode && !musicModeClaimedRef.current && deepFilterAvailableForRoom) {
        void startDeepFilter().catch((error) => {
          setDeviceError(`Не удалось включить DeepFilterNet: ${error instanceof Error ? error.message : 'неизвестная ошибка'}`);
        });
      }
    };
    room.on(RoomEvent.LocalTrackPublished, onLocalTrackPublished);
    return () => { room.off(RoomEvent.LocalTrackPublished, onLocalTrackPublished); };
  }, [room, deepFilterReady, noiseSuppression, musicMode, deepFilterAvailableForRoom, localParticipant]);

  async function toggleNoiseSuppression() {
    const nextValue = !noiseSuppression;
    try {
      onNoiseSuppressionChange(nextValue);
      await configureNoiseProcessing(nextValue);
    } catch (error) {
      setDeviceError(`Не удалось изменить шумоподавление: ${error instanceof Error ? error.message : 'неизвестная ошибка'}`);
    }
  }

  async function toggleMusicMode() {
    if (musicModeSwitching) return;
    const nextValue = !musicMode;
    const previousPreset = publishDefaults.audioPreset;
    const previousForceStereo = publishDefaults.forceStereo;
    const previousNoiseSuppression = noiseSuppression;
    setMusicModeSwitching(true);
    try {
      if (nextValue) {
        if (!localParticipant.isMicrophoneEnabled) throw new Error('Сначала включите микрофон.');
        const response = await fetch('/api/music-mode/claim', {
          method: 'POST', headers: authorizedHeaders, body: JSON.stringify({ roomId: currentRoom.id }),
        });
        const body = await response.json() as { error?: string };
        if (!response.ok) throw new Error(body.error ?? 'Не удалось включить режим музыки.');
        musicModeClaimedRef.current = true;
      }
      publishDefaults.audioPreset = nextValue ? AudioPresets.musicHighQualityStereo : AudioPresets.music;
      publishDefaults.forceStereo = nextValue;
      if (nextValue) await stopDeepFilter();
      if (nextValue) {
        noiseSuppressionBeforeMusicRef.current = noiseSuppression;
        onNoiseSuppressionChange(false);
      } else {
        onNoiseSuppressionChange(noiseSuppressionBeforeMusicRef.current);
      }
      const enableNoiseProcessing = nextValue ? false : noiseSuppressionBeforeMusicRef.current;
      if (nextValue) {
        await restartMicrophone({ noiseSuppression: { exact: false }, echoCancellation: { exact: false }, autoGainControl: { exact: false }, channelCount: { ideal: 2 } });
        await enforceMusicModeCapture();
      } else {
        await configureNoiseProcessing(enableNoiseProcessing);
      }
      if (!nextValue) await releaseMusicMode();
      onMusicModeChange(nextValue);
    } catch (error) {
      publishDefaults.audioPreset = previousPreset;
      publishDefaults.forceStereo = previousForceStereo;
      onNoiseSuppressionChange(previousNoiseSuppression);
      onMusicModeChange(musicMode);
      if (nextValue) {
        await releaseMusicMode();
        await configureNoiseProcessing(previousNoiseSuppression).catch(() => undefined);
      } else {
        await restartMicrophone({ noiseSuppression: { exact: false }, echoCancellation: { exact: false }, autoGainControl: { exact: false }, channelCount: { ideal: 2 } }).catch(() => undefined);
        await enforceMusicModeCapture().catch(() => undefined);
      }
      setDeviceError(`Не удалось изменить режим музыки: ${error instanceof Error ? error.message : 'неизвестная ошибка'}`);
    } finally {
      setMusicModeSwitching(false);
      void refreshMusicModeStatus();
    }
  }

  async function saveName(event: React.FormEvent) {
    event.preventDefault();
    const nextName = nameDraft.trim();
    if (nextName.length < 2 || nextName.length > 32) {
      setDeviceError('Имя должно содержать от 2 до 32 символов.');
      return;
    }
    try {
      await localParticipant.setName(nextName);
      void fetch('/api/remembered-name', {
        method: 'POST',
        headers: authorizedHeaders,
        body: JSON.stringify({ name: nextName }),
      });
      setNameEditorOpen(false);
    } catch (error) {
      setDeviceError(`Не удалось изменить имя: ${error instanceof Error ? error.message : 'неизвестная ошибка'}`);
    }
  }

  function handleRoomTitleClick() {
    adminClickCountRef.current += 1;
    window.clearTimeout(adminClickResetRef.current);
    adminClickResetRef.current = window.setTimeout(() => { adminClickCountRef.current = 0; }, 1600);
    if (adminClickCountRef.current >= 5) {
      adminClickCountRef.current = 0;
      setAdminOpen(true);
    }
  }

  const adminHeaders = { ...authorizedHeaders, 'x-admin-pin': adminPin };
  async function loadAdminParticipants() {
    const response = await fetch(`/api/admin/participants?roomId=${encodeURIComponent(currentRoom.id)}`, { headers: adminHeaders });
    const body = await response.json() as { participants?: AdminParticipant[]; error?: string };
    if (!response.ok) throw new Error(body.error ?? 'Не удалось получить список участников.');
    setAdminParticipants(body.participants ?? []);
  }
  async function verifyAdmin(event: React.FormEvent) {
    event.preventDefault();
    try {
      const response = await fetch('/api/admin/verify', { method: 'POST', headers: adminHeaders });
      if (!response.ok) throw new Error('Неверный PIN или слишком много попыток.');
      setAdminAuthorized(true);
      await loadAdminParticipants();
    } catch (error) { setDeviceError(error instanceof Error ? error.message : 'Не удалось открыть панель.'); }
  }
  async function removeAdminParticipant(target: AdminParticipant) {
    if (!window.confirm(`Отключить «${target.name}» от комнаты?`)) return;
    const response = await fetch('/api/admin/remove-participant', { method: 'POST', headers: adminHeaders, body: JSON.stringify({ roomId: currentRoom.id, targetIdentity: target.identity }) });
    if (!response.ok) { setDeviceError('Не удалось отключить участника.'); return; }
    setAdminParticipants((participants) => participants.filter((participant) => participant.identity !== target.identity));
  }


  function addDebugParticipant() {
    if (!orderedTracks.some((track) => track.participant.isLocal)) {
      setDebugError('Сначала включите камеру: тестовая плитка использует ваш видеотрек.');
      return;
    }
    if (visualParticipants.length >= ROOM_PARTICIPANT_LIMIT) {
      setDebugError(`В комнате максимум ${ROOM_PARTICIPANT_LIMIT} участников.`);
      return;
    }
    setDebugError('');
    setDebugNames((names) => [...names, DEBUG_NAMES.find((debugName) => !names.includes(debugName)) ?? `Гость ${names.length + 1}`]);
  }

  async function toggleScreenShare() {
    try {
      if (localParticipant.isScreenShareEnabled) {
        await localParticipant.setScreenShareEnabled(false);
        await releaseScreenShare();
        return;
      }
      if (remoteScreenIsActive) {
        setDeviceError('Другой участник уже демонстрирует экран. Попросите его остановить показ.');
        return;
      }
      const response = await fetch('/api/screen-share/claim', {
        method: 'POST',
        headers: authorizedHeaders,
        body: JSON.stringify({ roomId: currentRoom.id }),
      });
      const body = await response.json() as { error?: string };
      if (!response.ok) throw new Error(body.error ?? 'Не удалось начать демонстрацию.');
      screenShareClaimedRef.current = true;
      setScreenShareClaimed(true);
      const publication = await localParticipant.setScreenShareEnabled(true);
      if (!publication) await releaseScreenShare();
    } catch (error) {
      await releaseScreenShare();
      setDeviceError(`Не удалось включить демонстрацию: ${error instanceof Error ? error.message : 'неизвестная ошибка'}`);
    }
  }

  async function sendChatMessage(event: React.FormEvent) {
    event.preventDefault();
    const text = chatDraft.trim();
    if (!text) return;
    try {
      const response = await fetch('/api/chat', {
        method: 'POST',
        headers: authorizedHeaders,
        body: JSON.stringify({ roomId: currentRoom.id, text }),
      });
      const storedMessage = await response.json() as ChatMessage & { error?: string };
      if (!response.ok) throw new Error(storedMessage.error ?? 'Не удалось сохранить сообщение.');
      await publishStoredChatMessage(storedMessage);
      setChatDraft('');
    } catch (error) {
      setDeviceError(`Не удалось отправить сообщение: ${error instanceof Error ? error.message : 'неизвестная ошибка'}`);
    }
  }

  async function deleteChatMessage(message: ChatMessage) {
    try {
      const response = await fetch(`/api/chat/${encodeURIComponent(message.id)}`, {
        method: 'DELETE',
        headers: authorizedHeaders,
      });
      if (!response.ok) {
        const body = await response.json() as { error?: string };
        throw new Error(body.error ?? 'Не удалось удалить сообщение.');
      }
      await notifyChatChanged().catch(() => undefined);
      setChatMessages((messages) => messages.filter((item) => item.id !== message.id));
    } catch (error) {
      setDeviceError(`Не удалось удалить сообщение: ${error instanceof Error ? error.message : 'неизвестная ошибка'}`);
    }
  }

  async function toggleChatReaction(message: ChatMessage, emoji: string) {
    try {
      const response = await fetch(`/api/chat/${encodeURIComponent(message.id)}/reactions`, {
        method: 'POST', headers: authorizedHeaders, body: JSON.stringify({ emoji }),
      });
      const storedMessage = await response.json() as ChatMessage & { error?: string };
      if (!response.ok) throw new Error(storedMessage.error ?? 'Не удалось поставить реакцию.');
      setChatMessages((messages) => messages.map((item) => item.id === storedMessage.id ? { ...item, reactions: storedMessage.reactions } : item));
      await notifyChatChanged().catch(() => undefined);
    } catch (error) {
      setDeviceError(`Не удалось поставить реакцию: ${error instanceof Error ? error.message : 'неизвестная ошибка'}`);
    }
  }

  async function publishStoredChatMessage(storedMessage: ChatMessage) {
    setChatMessages((messages) => [...messages.filter((message) => message.id !== storedMessage.id), { ...storedMessage, own: true }].sort((first, second) => first.sentAt - second.sentAt).slice(-100));
    await notifyChatChanged().catch(() => undefined);
  }

  async function notifyChatChanged() {
    await localParticipant.publishData(new TextEncoder().encode(JSON.stringify({ type: 'chat-sync' })), { reliable: true, topic: 'chat' });
  }

  async function pasteChatImage(event: ClipboardEvent<HTMLTextAreaElement>) {
    const imageItem = [...event.clipboardData.items].find((item) => item.type.startsWith('image/'));
    if (!imageItem) return;
    event.preventDefault();
    const clipboardImage = imageItem.getAsFile();
    if (!clipboardImage) return;
    const image = await compressChatImage(clipboardImage);
    if (image.size > 5 * 1024 * 1024) {
      setDeviceError('Картинка для чата не должна быть больше 5 МБ.');
      return;
    }
    try {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(new Error('Не удалось прочитать картинку.'));
        reader.readAsDataURL(image);
      });
      const response = await fetch('/api/chat/image', {
        method: 'POST', headers: authorizedHeaders,
        body: JSON.stringify({ roomId: currentRoom.id, dataUrl }),
      });
      const storedMessage = await response.json() as ChatMessage & { error?: string };
      if (!response.ok) throw new Error(storedMessage.error ?? 'Не удалось сохранить картинку.');
      await publishStoredChatMessage(storedMessage);
    } catch (error) {
      setDeviceError(`Не удалось отправить картинку: ${error instanceof Error ? error.message : 'неизвестная ошибка'}`);
    }
  }

  return (
    <main className="conference">
      <header>
        <div>
          <h1 onClick={handleRoomTitleClick}>{currentRoom.name}</h1>
        </div>
        <div className="room-actions">
          <span className={`network-quality network-quality--${networkQuality}`} title={`Качество сети: ${networkQuality === 'excellent' ? 'отличное' : networkQuality === 'good' ? 'нормальное' : networkQuality === 'poor' ? 'плохое' : networkQuality === 'reconnecting' ? 'переподключение' : 'определяется'}`}>
            <NetworkIcon quality={networkQuality} />
          </span>
          <button type="button" className={`noise-toggle${noiseSuppression ? ' is-on' : ''}`} onClick={() => void toggleNoiseSuppression()} disabled={musicMode || musicModeSwitching}>
            Шумодав{deepFilterAvailableForRoom ? deepFilterUnavailable ? ' (браузер)' : ' (ДФ)' : ''}: {noiseSuppression ? 'вкл' : 'выкл'}
          </button>
          <button
            type="button"
            className={`music-mode-toggle${musicMode ? ' is-on' : ''}${musicModeStatus.active && !musicModeStatus.own && !musicMode ? ' is-busy' : ''}`}
            onClick={() => void toggleMusicMode()}
            disabled={musicModeSwitching || (musicModeStatus.active && !musicModeStatus.own && !musicMode)}
          >
            {musicModeSwitching
              ? `Режим Кенку: ${musicMode ? 'выключается…' : 'включается…'}`
              : musicMode
                ? 'Режим Кенку: вкл'
                : musicModeStatus.active && !musicModeStatus.own
                  ? `Режим Кенку: включён у ${musicModeStatus.ownerName ?? 'другого участника'}`
                  : 'Режим Кенку: выкл'}
          </button>
          <button type="button" className={`screen-share-button${screenShareClaimed ? ' is-on' : ''}`} onClick={() => void toggleScreenShare()}>
            {screenShareClaimed ? 'Остановить показ' : 'Демонстрация экрана'}
          </button>
          {name === DEBUG_USER_NAME && <button type="button" className="debug-add-button" onClick={addDebugParticipant}>Тест +</button>}
          <span className="room-limit">{visualParticipants.length} / {ROOM_PARTICIPANT_LIMIT} участников</span>
        </div>
      </header>
      <div className={`conference-content${chatOpen ? ' has-chat' : ''}`} style={chatPanelStyle}>
      <section className="video-area">
        {debugError && <p className="room-error" role="alert">{debugError}</p>}
        {deviceError && <p className="device-error" role="alert">{deviceError}</p>}
        {activeScreenTrack ? (
          <div className={`screen-layout${screenSidebarParticipants.length ? ' has-sidebar' : ''}${visualParticipants.length >= 6 ? ' screen-layout--many' : ''}`} style={sidePanelStyle}>
            <div className="screen-stage">
              <VideoTrack trackRef={activeScreenTrack} />
              <span className="screen-label">{activeScreenTrack.participant.name || activeScreenTrack.participant.identity} демонстрирует экран</span>
            </div>
            {screenSidebarParticipants.length > 0 && <LayoutDivider onPointerDown={startSidebarResize} />}
            {screenSidebarParticipants.length > 0 && (
              <div className={`participant-strip${visualParticipants.length >= 6 ? ' participant-strip--two-columns' : ''}`} aria-label="Камеры участников">
                {screenSidebarParticipants.map((participant) => <ParticipantVideo key={participant.id} participant={participant} variant="thumbnail" onSelect={() => setSelectedParticipantId(participant.id)} onEditName={participant.participant.isLocal && !participant.isDebug ? () => { setNameDraft(localParticipant.name ?? localParticipant.identity); setNameEditorOpen(true); } : undefined} />)}
              </div>
            )}
          </div>
        ) : selectedParticipant ? (
          <div className={`room-layout${otherParticipants.length ? ' has-sidebar' : ''}${visualParticipants.length >= 6 ? ' room-layout--many' : ''}`} style={sidePanelStyle}>
            <ParticipantVideo
              participant={selectedParticipant}
              variant="main"
              isSelected
              onSelect={() => setSelectedParticipantId(null)}
              onEditName={selectedParticipant.participant.isLocal && !selectedParticipant.isDebug ? () => { setNameDraft(localParticipant.name ?? localParticipant.identity); setNameEditorOpen(true); } : undefined}
            />
            {otherParticipants.length > 0 && <LayoutDivider onPointerDown={startSidebarResize} />}
            {otherParticipants.length > 0 && (
              <div className={`participant-strip${visualParticipants.length >= 6 ? ' participant-strip--two-columns' : ''}`} aria-label="Остальные участники">
                {otherParticipants.map((participant) => (
                  <ParticipantVideo
                    key={participant.id}
                    participant={participant}
                    variant="thumbnail"
                    onSelect={() => setSelectedParticipantId(participant.id)}
                    onEditName={participant.participant.isLocal && !participant.isDebug ? () => { setNameDraft(localParticipant.name ?? localParticipant.identity); setNameEditorOpen(true); } : undefined}
                  />
                ))}
              </div>
            )}
          </div>
        ) : visualParticipants.length > 0 ? (
          <div className={`participant-grid participant-grid--${visualParticipants.length}`} aria-label="Участники комнаты">
            {visualParticipants.map((participant) => (
              <ParticipantVideo
                key={participant.id}
                participant={participant}
                variant="grid"
                onSelect={() => setSelectedParticipantId(participant.id)}
                onEditName={participant.participant.isLocal && !participant.isDebug ? () => { setNameDraft(localParticipant.name ?? localParticipant.identity); setNameEditorOpen(true); } : undefined}
              />
            ))}
          </div>
        ) : (
          <div className="empty-state">Включите камеру в нижней панели, чтобы появиться в комнате. После подключения других участников здесь появится их видео.</div>
        )}
      </section>
      {chatOpen && <LayoutDivider onPointerDown={startChatResize} />}
      {chatOpen && <ChatPanel messages={chatMessages} draft={chatDraft} onDraftChange={setChatDraft} onSend={sendChatMessage} onPasteImage={pasteChatImage} onDelete={deleteChatMessage} onReaction={toggleChatReaction} onClose={() => setChatOpen(false)} />}
      </div>
      {nameEditorOpen && <div className="name-editor-backdrop" onClick={() => setNameEditorOpen(false)}><form className="name-editor" onSubmit={(event) => void saveName(event)} onClick={(event) => event.stopPropagation()}><h2>Изменить имя</h2><input autoFocus value={nameDraft} maxLength={32} onChange={(event) => setNameDraft(event.target.value)} /><div><button type="button" onClick={() => setNameEditorOpen(false)}>Отмена</button><button>Сохранить</button></div></form></div>}
      {adminOpen && <div className="name-editor-backdrop" onClick={() => { setAdminOpen(false); setAdminAuthorized(false); setAdminPin(''); }}><form className="name-editor admin-panel" onSubmit={(event) => void verifyAdmin(event)} onClick={(event) => event.stopPropagation()}>{!adminAuthorized ? <><h2>PIN администратора</h2><input autoFocus type="password" inputMode="numeric" value={adminPin} onChange={(event) => setAdminPin(event.target.value)} /><div><button type="button" onClick={() => setAdminOpen(false)}>Отмена</button><button>Открыть</button></div></> : <><h2>Участники комнаты</h2><div className="admin-participants">{adminParticipants.map((participant) => <div key={participant.identity}><span>{participant.name}</span><button type="button" onClick={() => void removeAdminParticipant(participant)}>Отключить</button></div>)}</div><div><button type="button" onClick={() => void loadAdminParticipants()}>Обновить</button><button type="button" onClick={() => setAdminOpen(false)}>Закрыть</button></div></>}</form></div>}
      <RoomAudioRenderer volume={soundEnabled ? 1 : 0} />
      <div className="bottom-controls">
        <div className="media-controls">
          <AudioOutputControl room={room} enabled={soundEnabled} initialDeviceId={getBrowserProfileSettings().audioOutputDeviceId} onToggle={() => setSoundEnabled((enabled) => !enabled)} onDeviceChange={(deviceId) => updateBrowserProfileSettings({ audioOutputDeviceId: deviceId })} onError={setDeviceError} />
          <ControlBar variation="verbose" saveUserChoices={false} controls={{ microphone: true, chat: false, screenShare: false, leave: true }} />
        </div>
        <button type="button" className={`chat-fab${unreadCount ? ' has-unread' : ''}`} onClick={() => setChatOpen((isOpen) => !isOpen)} aria-label={chatOpen ? 'Закрыть чат' : 'Открыть чат'}>
          <ChatIcon />{unreadCount > 0 && <span>{unreadCount}</span>}
        </button>
      </div>
    </main>
  );
}

async function compressChatImage(image: File) {
  if (image.type === 'image/gif') return image;
  try {
    const bitmap = await createImageBitmap(image);
    const scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext('2d');
    if (!context) return image;
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    const compressed = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/webp', 0.82));
    return compressed ? new File([compressed], 'chat-image.webp', { type: 'image/webp' }) : image;
  } catch {
    return image;
  }
}

function LayoutDivider({ onPointerDown }: { onPointerDown: (event: ReactPointerEvent<HTMLDivElement>) => void }) {
  return <div className="layout-divider" onPointerDown={onPointerDown} role="separator" aria-orientation="vertical" aria-label="Изменить ширину ленты участников" />;
}

function ChatPanel({ messages, draft, onDraftChange, onSend, onPasteImage, onDelete, onReaction, onClose }: { messages: ChatMessage[]; draft: string; onDraftChange: (value: string) => void; onSend: (event: React.FormEvent) => Promise<void>; onPasteImage: (event: ClipboardEvent<HTMLTextAreaElement>) => Promise<void>; onDelete: (message: ChatMessage) => Promise<void>; onReaction: (message: ChatMessage, emoji: string) => Promise<void>; onClose: () => void }) {
  const messagesElement = useRef<HTMLDivElement>(null);
  const draftElement = useRef<HTMLTextAreaElement>(null);
  const previousMessageIdsRef = useRef<Set<string>>(new Set());
  const messagesInitializedRef = useRef(false);
  const chatPinnedToBottomRef = useRef(true);
  const [previewImageUrl, setPreviewImageUrl] = useState<string | null>(null);
  const [messageToDelete, setMessageToDelete] = useState<ChatMessage | null>(null);

  useLayoutEffect(() => {
    const element = messagesElement.current;
    if (!element) return;
    const previousIds = previousMessageIdsRef.current;
    const newMessages = messages.filter((message) => !previousIds.has(message.id));
    const firstRender = !messagesInitializedRef.current;
    const ownMessageAdded = newMessages.some((message) => message.own);
    const shouldFollowNewMessages = newMessages.length > 0 && chatPinnedToBottomRef.current;
    previousMessageIdsRef.current = new Set(messages.map((message) => message.id));
    messagesInitializedRef.current = true;
    if (!messages.length || (!firstRender && !ownMessageAdded && !shouldFollowNewMessages)) return;

    const forceScroll = firstRender || ownMessageAdded;
    const scrollToBottom = () => {
      if (!forceScroll && !chatPinnedToBottomRef.current) return;
      element.scrollTop = element.scrollHeight;
      chatPinnedToBottomRef.current = true;
    };
    let secondFrame: number | undefined;
    const firstFrame = window.requestAnimationFrame(() => {
      secondFrame = window.requestAnimationFrame(scrollToBottom);
    });
    const delayedScroll = window.setTimeout(scrollToBottom, 250);
    return () => {
      window.cancelAnimationFrame(firstFrame);
      if (secondFrame !== undefined) window.cancelAnimationFrame(secondFrame);
      window.clearTimeout(delayedScroll);
    };
  }, [messages]);

  function updateChatScrollPosition() {
    const element = messagesElement.current;
    if (!element) return;
    chatPinnedToBottomRef.current = element.scrollHeight - element.scrollTop - element.clientHeight <= 64;
  }

  function keepLoadedImageVisible() {
    const element = messagesElement.current;
    if (!element || !chatPinnedToBottomRef.current) return;
    element.scrollTop = element.scrollHeight;
  }

  useLayoutEffect(() => {
    const element = draftElement.current;
    if (!element) return;
    element.style.height = 'auto';
    const styles = window.getComputedStyle(element);
    const lineHeight = Number.parseFloat(styles.lineHeight);
    const verticalPadding = Number.parseFloat(styles.paddingTop) + Number.parseFloat(styles.paddingBottom);
    const maximumHeight = lineHeight * 5 + verticalPadding + 2;
    element.style.height = `${Math.min(element.scrollHeight, maximumHeight)}px`;
    element.style.overflowY = element.scrollHeight > maximumHeight ? 'auto' : 'hidden';
  }, [draft]);

  return (
    <aside className="chat-panel" aria-label="Чат комнаты">
      <div className="chat-panel-header"><strong>Чат комнаты</strong><button type="button" onClick={onClose} aria-label="Закрыть чат">×</button></div>
      <div className="chat-messages" aria-live="polite" ref={messagesElement} onScroll={updateChatScrollPosition}>
        {messages.length === 0 ? <p className="chat-empty">Сообщения существуют только пока вы подключены к комнате.</p> : messages.map((message) => (
          <article className={`chat-message${message.own ? ' is-own' : ''}`} key={message.id}>
            <strong>{message.own ? 'Вы' : message.author}</strong>
            {message.text && <span>{message.text}</span>}
            {message.imageUrl && <button type="button" className="chat-image-button" onClick={() => setPreviewImageUrl(message.imageUrl!)}><img src={message.imageUrl} alt="Открыть картинку" onLoad={keepLoadedImageVisible} /></button>}
            <div className="chat-message-footer"><MessageReactions message={message} onReaction={onReaction} /><div className="chat-message-meta"><time>{new Date(message.sentAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</time>{message.own && <button type="button" className="chat-delete-button" onClick={() => setMessageToDelete(message)} aria-label="Удалить сообщение" title="Удалить сообщение">×</button>}</div></div>
          </article>
        ))}
      </div>
      <form className="chat-form" onSubmit={(event) => void onSend(event)}>
        <textarea ref={draftElement} value={draft} rows={1} maxLength={500} onChange={(event) => onDraftChange(event.target.value)} onPaste={(event) => void onPasteImage(event)} onKeyDown={(event) => { if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); event.currentTarget.form?.requestSubmit(); } }} placeholder="Написать сообщение" aria-label="Сообщение" />
        <button type="submit" aria-label="Отправить сообщение">↑</button>
      </form>
      {previewImageUrl && <div className="image-preview-backdrop" role="presentation" onClick={() => setPreviewImageUrl(null)}>
        <div className="image-preview-dialog" role="dialog" aria-modal="true" aria-label="Просмотр картинки" onClick={(event) => event.stopPropagation()}>
          <button type="button" onClick={() => setPreviewImageUrl(null)} aria-label="Закрыть просмотр">×</button>
          <img src={previewImageUrl} alt="Картинка из чата" />
        </div>
      </div>}
      {messageToDelete && <div className="name-editor-backdrop" role="presentation" onClick={() => setMessageToDelete(null)}><div className="name-editor" role="dialog" aria-modal="true" aria-labelledby="delete-message-title" onClick={(event) => event.stopPropagation()}><h2 id="delete-message-title">Удалить сообщение?</h2><p>Сообщение исчезнет у всех участников комнаты.</p><div><button type="button" onClick={() => setMessageToDelete(null)}>Отмена</button><button type="button" onClick={() => { void onDelete(messageToDelete); setMessageToDelete(null); }}>Удалить</button></div></div></div>}
    </aside>
  );
}

function MessageReactions({ message, onReaction }: { message: ChatMessage; onReaction: (message: ChatMessage, emoji: string) => Promise<void> }) {
  const [pickerOpen, setPickerOpen] = useState(false);
  const [visibleDetailsEmoji, setVisibleDetailsEmoji] = useState<string | null>(null);
  const reactionsElement = useRef<HTMLDivElement>(null);
  const reactions = message.reactions ?? [];
  const visibleDetails = reactions.find((reaction) => reaction.emoji === visibleDetailsEmoji);
  useEffect(() => {
    if (!pickerOpen) return;
    const closeOnOutsideClick = (event: PointerEvent) => {
      if (!reactionsElement.current?.contains(event.target as Node)) setPickerOpen(false);
    };
    document.addEventListener('pointerdown', closeOnOutsideClick);
    return () => document.removeEventListener('pointerdown', closeOnOutsideClick);
  }, [pickerOpen]);
  return <div className="message-reactions" ref={reactionsElement}>
    {reactions.map((reaction) => <button type="button" key={reaction.emoji} className={`message-reaction${reaction.own ? ' is-own' : ''}`} onMouseEnter={() => setVisibleDetailsEmoji(reaction.emoji)} onMouseLeave={() => setVisibleDetailsEmoji(null)} onFocus={() => setVisibleDetailsEmoji(reaction.emoji)} onBlur={() => setVisibleDetailsEmoji(null)} onClick={() => void onReaction(message, reaction.emoji)}>{reaction.emoji}<span>{reaction.count}</span></button>)}
    <button type="button" className="message-reaction-add" aria-label="Добавить реакцию" onClick={() => setPickerOpen((open) => !open)}>＋</button>
    {visibleDetails?.recent && visibleDetails.recent.length > 0 && <span className="message-reaction-tooltip" role="tooltip">{visibleDetails.recent.map((entry, index) => <span className="message-reaction-tooltip-row" key={`${entry.author}-${entry.reactedAt}-${index}`}><span>{entry.author}</span><time>{new Date(entry.reactedAt).toLocaleString([], { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}</time></span>)}{visibleDetails.truncated && <span className="message-reaction-tooltip-more">…</span>}</span>}
    {pickerOpen && <div className="message-reaction-picker">{CHAT_REACTIONS.map((emoji) => <button type="button" key={emoji} onClick={() => { void onReaction(message, emoji); setPickerOpen(false); }}>{emoji}</button>)}</div>}
  </div>;
}

function ChatIcon() { return <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1.5 2.25A1.75 1.75 0 0 1 3.25.5h9.5a1.75 1.75 0 0 1 1.75 1.75v7.5a1.75 1.75 0 0 1-1.75 1.75H6.5l-3.7 3.2c-.65.56-1.65.1-1.65-.76V2.25zm2.25 3a.75.75 0 1 0 0 1.5h8.5a.75.75 0 1 0 0-1.5h-8.5zm0 3a.75.75 0 1 0 0 1.5h5.75a.75.75 0 1 0 0-1.5H3.75z" /></svg>; }
function networkQualityLabel(quality: NetworkQuality) {
  return quality === 'excellent' ? 'отличное' : quality === 'good' ? 'нормальное' : quality === 'poor' ? 'плохое' : quality === 'reconnecting' ? 'переподключение' : 'определяется';
}
function normalizeNetworkQuality(quality: unknown): NetworkQuality {
  return quality === 'excellent' || quality === 'good' || quality === 'poor' || quality === 'reconnecting' ? quality : 'unknown';
}
function networkQualityFromParticipant(participant: Participant): NetworkQuality {
  return normalizeNetworkQuality((participant as Participant & { connectionQuality?: unknown }).connectionQuality);
}
function NetworkIcon({ quality }: { quality: NetworkQuality }) { return <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1 12.5h2v2H1v-2zm4-4h2v6H5v-6zm4-4h2v10H9v-10zm4-3h2v13h-2v-13z" opacity={quality === 'reconnecting' ? '.35' : '1'} /></svg>; }

function AudioOutputControl({ room, enabled, initialDeviceId, onToggle, onDeviceChange, onError }: { room: LiveKitClientRoom; enabled: boolean; initialDeviceId: string; onToggle: () => void; onDeviceChange: (deviceId: string) => void; onError: (message: string) => void }) {
  const [isOpen, setIsOpen] = useState(false);
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState(initialDeviceId);
  const controlElement = useRef<HTMLDivElement>(null);

  const loadDevices = async () => {
    try {
      const allDevices = await navigator.mediaDevices.enumerateDevices();
      setDevices(allDevices.filter((device) => device.kind === 'audiooutput'));
    } catch {
      // The browser's system-default output remains available even without enumeration.
    }
  };

  useEffect(() => {
    void loadDevices();
    navigator.mediaDevices.addEventListener?.('devicechange', loadDevices);
    return () => navigator.mediaDevices.removeEventListener?.('devicechange', loadDevices);
  }, []);

  useEffect(() => {
    if (initialDeviceId === 'default') return;
    void room.switchActiveDevice('audiooutput', initialDeviceId).catch((error) => {
      onError(`Не удалось восстановить вывод звука: ${error instanceof Error ? error.message : 'устройство недоступно'}`);
    });
  }, [initialDeviceId, onError, room]);

  useEffect(() => {
    if (!isOpen) return;
    const closeOnOutsidePointerDown = (event: PointerEvent) => {
      if (controlElement.current && !controlElement.current.contains(event.target as Node)) setIsOpen(false);
    };
    document.addEventListener('pointerdown', closeOnOutsidePointerDown);
    return () => document.removeEventListener('pointerdown', closeOnOutsidePointerDown);
  }, [isOpen]);

  async function chooseDevice(deviceId: string) {
    try {
      await room.switchActiveDevice('audiooutput', deviceId);
      setSelectedDeviceId(deviceId);
      onDeviceChange(deviceId);
      setIsOpen(false);
    } catch (error) {
      onError(`Не удалось выбрать вывод звука: ${error instanceof Error ? error.message : 'этот браузер не поддерживает выбор устройства'}`);
    }
  }

  const defaultDevice = devices.find((device) => device.deviceId === 'default');
  const defaultDeviceLabel = defaultDevice?.label || 'Default';

  return <div className={`audio-output-control${enabled ? '' : ' is-muted'}`} ref={controlElement}>
    <button type="button" className="audio-output-button" onClick={onToggle} aria-label={enabled ? 'Выключить звук' : 'Включить звук'}>{enabled ? <VolumeIcon /> : <SoundMutedIcon />}<span>Звук</span></button>
    <button type="button" className="audio-output-menu-trigger" onClick={() => { if (!isOpen) void loadDevices(); setIsOpen((open) => !open); }} aria-expanded={isOpen} aria-label="Выбрать устройство вывода звука"><ChevronDownIcon /></button>
    {isOpen && <div className="audio-output-menu" role="menu" aria-label="Устройство вывода звука">
      <button type="button" role="menuitem" className={selectedDeviceId === 'default' ? 'is-selected' : ''} onClick={() => void chooseDevice('default')}>{defaultDeviceLabel}</button>
      {devices.filter((device) => device.deviceId !== 'default').map((device, index) => <button type="button" role="menuitem" key={device.deviceId} className={selectedDeviceId === device.deviceId ? 'is-selected' : ''} onClick={() => void chooseDevice(device.deviceId)}>{device.label || `Устройство вывода ${index + 1}`}</button>)}
      {devices.length === 0 && <p>Браузер не дал список устройств. Будет использоваться системное.</p>}
    </div>}
  </div>;
}

function ChevronDownIcon() { return <svg className="audio-output-chevron" viewBox="0 0 16 16" aria-hidden="true"><path d="M3.2 5.8a.75.75 0 0 1 1.06 0L8 9.54l3.74-3.74a.75.75 0 1 1 1.06 1.06l-4.27 4.27a.75.75 0 0 1-1.06 0L3.2 6.86a.75.75 0 0 1 0-1.06z" /></svg>; }
function SoundMutedIcon() { return <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1 5.5A1.5 1.5 0 0 1 2.5 4H5l3-2.5A1 1 0 0 1 9.5 2.3v11.4A1 1 0 0 1 8 14.5L5 12H2.5A1.5 1.5 0 0 1 1 10.5v-5zm10.15-1.2a.75.75 0 0 1 1.06 0L13.9 6l1.7-1.7a.75.75 0 0 1 1.06 1.06l-1.7 1.7 1.7 1.7a.75.75 0 0 1-1.06 1.06l-1.7-1.7-1.7 1.7a.75.75 0 1 1-1.06-1.06l1.7-1.7-1.7-1.7a.75.75 0 0 1 0-1.06z" /></svg>; }

function ParticipantVideo({
  participant,
  variant,
  isSelected = false,
  onSelect,
  onEditName,
}: {
  participant: VisualParticipant;
  variant: 'main' | 'thumbnail' | 'grid';
  isSelected?: boolean;
  onSelect: () => void;
  onEditName?: () => void;
}) {
  const room = useRoomContext();
  const { track } = participant;
  const name = participant.participant.name || participant.participant.identity;
  const label = participant.label ?? (participant.participant.isLocal ? `${name} (вы)` : name);
  const initials = name.trim().slice(0, 2).toUpperCase() || '?';
  const isSpeaking = participant.participant.isSpeaking;
  const isMicrophoneEnabled = participant.participant.isMicrophoneEnabled;
  const isCameraEnabled = participant.participant.isCameraEnabled;
  const isRemote = isRemoteParticipant(participant.participant);
  const remoteParticipant = isRemote ? participant.participant as RemoteParticipant : undefined;
  const remoteNetworkQuality = isRemote ? networkQualityFromParticipant(participant.participant) : 'unknown';
  const legacyVolumeKey = name.trim();
  const participantProfileId = participant.participant.attributes['call.profile'];
  const volumeKey = participantProfileId ? `profile:${participantProfileId}` : legacyVolumeKey;
  const [volumeOpen, setVolumeOpen] = useState(false);
  const [volume, setVolume] = useState(() => participantVolumeByIdentity.get(participant.participant.identity) ?? participantVolumeByName.get(volumeKey) ?? participantVolumeByName.get(legacyVolumeKey) ?? 1);
  const volumeCloseTimer = useRef<number | undefined>(undefined);

  useEffect(() => {
    if (!isRemote) return;
    const savedVolume = participantVolumeByIdentity.get(participant.participant.identity) ?? participantVolumeByName.get(volumeKey) ?? participantVolumeByName.get(legacyVolumeKey) ?? 1;
    if (participantProfileId && !participantVolumeByName.has(volumeKey) && participantVolumeByName.has(legacyVolumeKey)) {
      saveParticipantVolume(volumeKey, savedVolume);
    }
    const applySavedVolume = () => remoteParticipant?.setVolume(savedVolume);
    const timers: number[] = [];
    const applyAfterAudioAttach = () => {
      applySavedVolume();
      // RoomAudioRenderer creates its media element just after subscription and initially sets its own volume.
      // Reapply after it has attached the element, otherwise a stored 0% only appears in the slider.
      [0, 250, 1000].forEach((delay) => timers.push(window.setTimeout(applySavedVolume, delay)));
    };
    setVolume(savedVolume);
    participantVolumeByIdentity.set(participant.participant.identity, savedVolume);
    applyAfterAudioAttach();
    const onTrackSubscribed = (_track: unknown, _publication: unknown, remoteParticipant: Participant) => {
      if (remoteParticipant.identity === participant.participant.identity) applyAfterAudioAttach();
    };
    room.on(RoomEvent.TrackSubscribed, onTrackSubscribed);
    return () => {
      room.off(RoomEvent.TrackSubscribed, onTrackSubscribed);
      timers.forEach((timer) => window.clearTimeout(timer));
    };
  }, [isRemote, legacyVolumeKey, participant.participant, participantProfileId, remoteParticipant, room, volumeKey]);

  useEffect(() => () => window.clearTimeout(volumeCloseTimer.current), []);

  function scheduleVolumeClose() {
    window.clearTimeout(volumeCloseTimer.current);
    volumeCloseTimer.current = window.setTimeout(() => setVolumeOpen(false), 3000);
  }

  function updateVolume(value: number) {
    if (!isRemote) return;
    setVolume(value);
    participantVolumeByIdentity.set(participant.participant.identity, value);
    saveParticipantVolume(volumeKey, value);
    remoteParticipant?.setVolume(value);
    scheduleVolumeClose();
  }

  function toggleVolume() {
    setVolumeOpen((isOpen) => {
      if (!isOpen) scheduleVolumeClose();
      else window.clearTimeout(volumeCloseTimer.current);
      return !isOpen;
    });
  }

  return (
    <div
      className={`participant-video participant-video--${variant}${isSelected ? ' is-selected' : ''}${isSpeaking ? ' is-speaking' : ''}${participant.participant.isLocal ? ' is-local' : ''}${participant.isDebug ? ' is-debug' : ''}`}
      onClick={onSelect}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onSelect();
        }
      }}
      role="button"
      tabIndex={0}
      aria-label={`Показать крупно: ${label}`}
    >
      {track && isCameraEnabled ? (
        participant.participant.isLocal && !participant.isDebug
          ? <CanvasVideo trackRef={track} mirror />
          : IS_FIREFOX && isRemote
          ? <CanvasVideo trackRef={track} />
          : <VideoTrack trackRef={track} style={{ objectFit: 'contain', objectPosition: 'center', background: '#090a10' }} />
      ) : <span className="camera-off-avatar" aria-label={`${label}: камера выключена`}>{initials}</span>}
      {onEditName ? <button type="button" className="participant-name participant-name--editable" onClick={(event) => { event.stopPropagation(); onEditName(); }}>{label}</button> : <span className="participant-name">{label}</span>}
      {participant.isDebug && <span className="debug-badge">тест</span>}
      {isRemote && <span className={`participant-network-quality network-quality--${remoteNetworkQuality}`} title={`Качество сети ${label}: ${networkQualityLabel(remoteNetworkQuality)}`}><NetworkIcon quality={remoteNetworkQuality} /></span>}
      {isRemote && <div className="participant-volume" onClick={(event) => event.stopPropagation()}>
        <button type="button" onClick={toggleVolume} aria-label={`Громкость: ${Math.round(volume * 100)}%`}><VolumeIcon /></button>
        {volumeOpen && <div className="participant-volume-popover"><input type="range" min="0" max="1" step="0.05" value={volume} onChange={(event) => updateVolume(Number(event.target.value))} aria-label={`Громкость ${label}`} /><span>{Math.round(volume * 100)}%</span></div>}
      </div>}
      <span className="media-state-icons">
        {(!track || !isCameraEnabled) && <MediaDisabledIcon kind="camera" />}
        {!isMicrophoneEnabled && <MediaDisabledIcon kind="microphone" />}
      </span>
      {isSpeaking && <span className="speaking-indicator" title={`${label} говорит`} aria-label={`${label} говорит`} />}
    </div>
  );
}

function CanvasVideo({ trackRef, mirror = false }: { trackRef: NonNullable<TrackReferenceOrPlaceholder>; mirror?: boolean }) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const video = videoRef.current;
    const canvas = canvasRef.current;
    if (!video || !canvas) return;
    // A WebGL upload can expose padded columns from some camera/driver video
    // buffers as a duplicated stripe. Canvas 2D's drawImage uses the visible
    // video rectangle, so both normal and mirrored previews share this path.
    const context = canvas.getContext('2d', { alpha: false });
    if (!context) return;
    const drawFrame = () => {
      if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA || video.videoWidth === 0 || video.videoHeight === 0) return;
      if (canvas.width !== video.videoWidth || canvas.height !== video.videoHeight) {
        canvas.width = video.videoWidth;
        canvas.height = video.videoHeight;
      }
      context.setTransform(1, 0, 0, 1, 0, 0);
      context.clearRect(0, 0, canvas.width, canvas.height);
      if (mirror) context.setTransform(-1, 0, 0, 1, canvas.width, 0);
      context.drawImage(video, 0, 0, canvas.width, canvas.height);
      context.setTransform(1, 0, 0, 1, 0, 0);
    };

    let stopped = false;
    let frameCallbackId: number | undefined;
    let animationFrameId: number | undefined;

    const scheduleFrame = () => {
      if (stopped) return;
      if (typeof video.requestVideoFrameCallback === 'function') {
        frameCallbackId = video.requestVideoFrameCallback(() => {
          drawFrame();
          scheduleFrame();
        });
      } else {
        animationFrameId = window.requestAnimationFrame(() => {
          drawFrame();
          scheduleFrame();
        });
      }
    };

    drawFrame();
    scheduleFrame();
    return () => {
      stopped = true;
      if (frameCallbackId !== undefined && typeof video.cancelVideoFrameCallback === 'function') video.cancelVideoFrameCallback(frameCallbackId);
      if (animationFrameId !== undefined) window.cancelAnimationFrame(animationFrameId);
    };
  }, [mirror, trackRef]);

  return (
    <span className="canvas-video">
      <VideoTrack ref={videoRef} trackRef={trackRef} className="canvas-video-source" />
      <canvas ref={canvasRef} className="canvas-video-output" aria-hidden="true" />
    </span>
  );
}

function VolumeIcon() { return <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1 5.5A1.5 1.5 0 0 1 2.5 4H5l3-2.5A1 1 0 0 1 9.5 2.3v11.4A1 1 0 0 1 8 14.5L5 12H2.5A1.5 1.5 0 0 1 1 10.5v-5zm10.2-1.45a.75.75 0 0 1 1.06 0 5.6 5.6 0 0 1 0 7.9.75.75 0 1 1-1.06-1.06 4.1 4.1 0 0 0 0-5.78.75.75 0 0 1 0-1.06zm1.86-1.86a.75.75 0 0 1 1.06 0 8.25 8.25 0 0 1 0 11.62.75.75 0 0 1-1.06-1.06 6.75 6.75 0 0 0 0-9.5.75.75 0 0 1 0-1.06z" /></svg>; }

function MediaDisabledIcon({ kind }: { kind: 'camera' | 'microphone' }) {
  const label = kind === 'camera' ? 'Камера выключена' : 'Микрофон выключен';
  return (
    <span title={label} aria-label={label}>
      {kind === 'camera' ? (
        <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1.35.65a.5.5 0 1 0-.7.7l14 14a.5.5 0 0 0 .7-.7L11 10.3V4.5A1.5 1.5 0 0 0 9.5 3H3.7zM0 4.5A1.5 1.5 0 0 1 .94 3.1l9.53 9.53c-.26.22-.6.36-.97.36h-8A1.5 1.5 0 0 1 0 11.5zM15.2 3.6l-2.8 2.1a1 1 0 0 0-.4.8v3a1 1 0 0 0 .4.8l2.8 2.1a.5.5 0 0 0 .8-.4V4a.5.5 0 0 0-.8-.4" /></svg>
      ) : (
        <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M12.23 11.52a5.48 5.48 0 0 0 1.25-2.97.5.5 0 0 0-1-.1 4.5 4.5 0 0 1-.96 2.36l-1.07-1.07c.35-.49.55-1.09.55-1.74V3a3 3 0 0 0-6 0v1.29L1.35.65a.5.5 0 1 0-.7.7l14 14a.5.5 0 0 0 .7-.7zM8 12.5a4.5 4.5 0 0 0 2.65-.86l.74.74c-.65.36-1.38.59-2.15.66V15h2a.5.5 0 0 1 0 1h-5a.5.5 0 0 1 0-1h2v-1.52a5.5 5.5 0 0 1-4.97-4.93.5.5 0 0 1 1-.1A4.5 4.5 0 0 0 8 12.5" /></svg>
      )}
    </span>
  );
}

function JoinScreen({ initialName, initialRoom, onConnected }: { initialName: string; initialRoom: RoomInfo; onConnected: (details: ActiveConnection) => void }) {
  const [name, setName] = useState(initialName);
  const [namePlaceholder] = useState(() => SUGGESTED_NAMES[Math.floor(Math.random() * SUGGESTED_NAMES.length)]);
  const [room, setRoom] = useState<RoomInfo>(initialRoom);
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const [participantCounts, setParticipantCounts] = useState<Record<string, number>>({});
  const [rememberedNameLoaded, setRememberedNameLoaded] = useState(false);
  const [hasRememberedName, setHasRememberedName] = useState(false);
  const automaticJoinAttempted = useRef(false);
  const linkedRoomId = new URLSearchParams(window.location.search).get('room');
  const isDirectRoomLink = ROOMS.some((item) => item.id === linkedRoomId);

  useEffect(() => {
    let active = true;
    const loadCounts = async () => {
      try {
        const response = await fetch('/api/rooms');
        if (!response.ok) return;
        const body = await response.json() as { counts: Record<string, number> };
        if (active) setParticipantCounts(body.counts);
      } catch {
        // The count is supplementary; joining remains available if LiveKit is temporarily unreachable.
      }
    };
    void loadCounts();
    const interval = window.setInterval(() => void loadCounts(), 5000);
    return () => { active = false; window.clearInterval(interval); };
  }, []);

  useEffect(() => {
    let active = true;
    void fetch('/api/remembered-name')
      .then((response) => response.ok ? response.json() as Promise<{ name?: unknown }> : null)
      .then((body) => {
        if (!active || typeof body?.name !== 'string' || body.name.trim().length < 2) return;
        const rememberedName = body.name.trim();
        setName((currentName) => currentName.trim() ? currentName : rememberedName);
        setHasRememberedName(true);
      })
      .catch(() => undefined)
      .finally(() => { if (active) setRememberedNameLoaded(true); });
    return () => { active = false; };
  }, []);

  async function connectWithName(nextName: string) {
    const normalizedName = nextName.trim();
    if (normalizedName.length < 2 || normalizedName.length > 32) {
      setError('Введите имя длиной от 2 до 32 символов.');
      return;
    }
    setPending(true);
    setError('');
    try {
      const response = await fetch('/api/connection-details', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: normalizedName, roomId: room.id }),
      });
      const body = await response.json() as ConnectionDetails & { error?: string };
      if (!response.ok) throw new Error(body.error ?? 'Не удалось подключиться.');
      onConnected({ ...body, room, name: normalizedName });
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Неизвестная ошибка.');
    } finally {
      setPending(false);
    }
  }

  useEffect(() => {
    if (!isDirectRoomLink || !rememberedNameLoaded || !hasRememberedName || name.trim().length < 2 || pending || automaticJoinAttempted.current) return;
    automaticJoinAttempted.current = true;
    void connectWithName(name);
  }, [isDirectRoomLink, rememberedNameLoaded, hasRememberedName, name, pending]);

  function join(event: React.FormEvent) {
    event.preventDefault();
    void connectWithName(name);
  }

  return (
    <main className="join-page">
      <form className="join-card" onSubmit={join}>
        <h1>Выберите комнату</h1>
        <p>Шесть постоянных комнат. Вход — по имени, без регистрации.</p>
        <div className="room-picker" role="radiogroup" aria-label="Комната">
          {ROOMS.map((item) => (
            <button key={item.id} type="button" role="radio" aria-checked={room.id === item.id} className={room.id === item.id ? 'is-selected' : ''} onClick={() => setRoom(item)}>
              <span className="room-name">{item.name}</span>
              <span className="room-count">({participantCounts[item.id] ?? 0}/{ROOM_PARTICIPANT_LIMIT} человек)</span>
            </button>
          ))}
        </div>
        <label>
          Как вас показать в комнате
          <input autoFocus value={name} maxLength={32} onChange={(event) => setName(event.target.value)} placeholder={`Например, ${namePlaceholder}`} />
        </label>
        {error && <p className="error" role="alert">{error}</p>}
        <button disabled={pending}>{pending ? 'Подключаем…' : 'Войти в комнату'}</button>
      </form>
    </main>
  );
}

function App() {
  const [details, setDetails] = useState<ActiveConnection | null>(null);
  const [rememberedName, setRememberedName] = useState('');
  const [noiseSuppression, setNoiseSuppression] = useState(() => getBrowserProfileSettings().noiseSuppression);
  const [musicMode, setMusicMode] = useState(false);
  const [cameraEnabled, setCameraEnabled] = useState(() => getBrowserProfileSettings().cameraEnabled);
  const [microphoneEnabled, setMicrophoneEnabled] = useState(() => getBrowserProfileSettings().microphoneEnabled);
  const microphoneDeviceIdRef = useRef(getBrowserProfileSettings().microphoneDeviceId);
  const cameraDeviceIdRef = useRef(getBrowserProfileSettings().cameraDeviceId);
  const microphoneDeviceId = microphoneDeviceIdRef.current;
  const cameraDeviceId = cameraDeviceIdRef.current;
  const microphoneDeviceConstraint = microphoneDeviceId === 'default' ? 'default' : { exact: microphoneDeviceId };
  const cameraCaptureOptions = cameraCaptureOptionsForDevice(cameraDeviceId);
  const rememberMicrophoneDevice = useCallback((deviceId: string) => {
    microphoneDeviceIdRef.current = deviceId;
    updateBrowserProfileSettings({ microphoneDeviceId: deviceId });
  }, []);
  const rememberCameraDevice = useCallback((deviceId: string) => {
    cameraDeviceIdRef.current = deviceId;
    updateBrowserProfileSettings({ cameraDeviceId: deviceId });
  }, []);
  const rememberMicrophonePreference = useCallback((enabled: boolean) => {
    // localStorage writes are synchronous, so even an immediate hard refresh
    // after clicking mute observes the new value.
    updateBrowserProfileSettings({ microphoneEnabled: enabled });
    setMicrophoneEnabled(enabled);
  }, []);
  const rememberCameraPreference = useCallback((enabled: boolean) => {
    updateBrowserProfileSettings({ cameraEnabled: enabled });
    setCameraEnabled(enabled);
  }, []);
  const liveKitRoomOptions = useMemo(() => {
    if (!details) return undefined;
    const initialMicrophoneDeviceId = microphoneDeviceIdRef.current;
    const initialCameraDeviceId = cameraDeviceIdRef.current;
    const initialMicrophoneDeviceConstraint = initialMicrophoneDeviceId === 'default' ? 'default' : { exact: initialMicrophoneDeviceId };
    return {
      adaptiveStream: true,
      dynacast: true,
        // Keep the legacy two-PC flow: the SDK's single-PC reconnect configuration
        // is rejected by Chromium in the home WebRTC connection probe.
        singlePeerConnection: false,
      // LiveKit recreates its Room whenever the serialized options change.
      // Freeze creation options for the lifetime of this connection; device
      // and mute changes are applied directly to the existing participant.
      audioCaptureDefaults: {
        deviceId: initialMicrophoneDeviceConstraint,
        echoCancellation: noiseSuppression && !musicMode,
        noiseSuppression: noiseSuppression && !musicMode,
        autoGainControl: noiseSuppression && !musicMode,
        channelCount: musicMode ? 2 : undefined,
      },
      videoCaptureDefaults: cameraCaptureOptionsForDevice(initialCameraDeviceId),
      publishDefaults: {
        audioPreset: musicMode ? AudioPresets.musicHighQualityStereo : AudioPresets.music,
        forceStereo: musicMode,
        videoEncoding: { maxBitrate: 500_000, maxFramerate: 15 },
      },
    };
    // A new token means a new connection and is the only time these creation
    // defaults should be rebuilt.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [details?.token]);

  useEffect(() => {
    updateBrowserProfileSettings({ noiseSuppression });
  }, [noiseSuppression]);
  if (!details) return <JoinScreen initialName={rememberedName} initialRoom={roomFromUrl()} onConnected={(connection) => { window.history.replaceState(null, '', `?room=${connection.room.id}`); setRememberedName(connection.name); setDetails(connection); }} />;
  return (
    <LiveKitRoom
      key={details.token}
      token={details.token}
      serverUrl={details.serverUrl}
      connect
      // Do not feed the custom processor state back into LiveKitRoom options. Changing
      // these options while a processor is attached recreates the microphone
      // and causes an endless browser/custom-processor switching loop.
      audio={microphoneEnabled ? { deviceId: microphoneDeviceConstraint, echoCancellation: noiseSuppression && !musicMode, noiseSuppression: noiseSuppression && !musicMode, autoGainControl: noiseSuppression && !musicMode, channelCount: musicMode ? 2 : undefined } : false}
      video={cameraEnabled ? cameraCaptureOptions : false}
      options={liveKitRoomOptions}
      onDisconnected={() => {
        window.history.replaceState(null, '', window.location.pathname);
        setDetails(null);
      }}
    >
      <Conference currentRoom={details.room} appToken={details.appToken} name={details.name} noiseSuppression={noiseSuppression} musicMode={musicMode} onNoiseSuppressionChange={setNoiseSuppression} onMusicModeChange={setMusicMode} onCameraPreferenceChange={rememberCameraPreference} onMicrophonePreferenceChange={rememberMicrophonePreference} onCameraDeviceChange={rememberCameraDevice} onMicrophoneDeviceChange={rememberMicrophoneDevice} />
    </LiveKitRoom>
  );
}

createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>);
