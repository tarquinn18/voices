import { StrictMode, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ClipboardEvent, CSSProperties, PointerEvent as ReactPointerEvent } from 'react';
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
import type { TrackReferenceOrPlaceholder } from '@livekit/components-core';
import { isRemoteParticipant, RoomEvent, Track } from 'livekit-client';
import type { Participant, Room as LiveKitClientRoom } from 'livekit-client';
import '@livekit/components-styles';
import './styles.css';

type RoomInfo = { id: string; name: string };
type ConnectionDetails = { token: string; serverUrl: string; identity: string };
type ActiveConnection = ConnectionDetails & { room: RoomInfo; name: string };
type ChatMessage = { id: string; author: string; text: string; sentAt: number; imageUrl?: string; own?: boolean };
type NetworkQuality = 'unknown' | 'excellent' | 'good' | 'poor' | 'reconnecting';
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
const SUGGESTED_NAMES = ['Алексей', 'Вера', 'Денис', 'Елена', 'Марк', 'Ника', 'Олег', 'Саша', 'Юлия'];
const ROOMS: RoomInfo[] = [
  { id: 'room-1', name: 'Магическое место' },
  { id: 'room-2', name: 'Гостиница «У Рина с Ралом»' },
  { id: 'room-3', name: 'Подземелье урона кринжом' },
  { id: 'room-4', name: 'Палатка на Сигиле' },
  { id: 'room-5', name: 'Комната отдыха в ярости' },
  { id: 'room-6', name: 'Зеленая дверь в белой стене' },
];
function roomFromUrl() {
  const roomId = new URLSearchParams(window.location.search).get('room');
  return ROOMS.find((room) => room.id === roomId) ?? ROOMS[0];
}

function Conference({ currentRoom, identity, name, noiseSuppression, onNoiseSuppressionChange }: { currentRoom: RoomInfo; identity: string; name: string; noiseSuppression: boolean; onNoiseSuppressionChange: (value: boolean) => void }) {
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
  const [soundEnabled, setSoundEnabled] = useState(true);
  const [, setNetworkRevision] = useState(0);
  const [screenShareClaimed, setScreenShareClaimed] = useState(false);
  const [sidePanelWidth, setSidePanelWidth] = useState<number | null>(null);
  const [nameEditorOpen, setNameEditorOpen] = useState(false);
  const [nameDraft, setNameDraft] = useState('');
  const screenShareClaimedRef = useRef(false);
  const chatOpenRef = useRef(false);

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
    const showDeviceError = (error: Error) => setDeviceError(`Не удалось получить доступ к камере или микрофону: ${error.message}`);
    room.on(RoomEvent.MediaDevicesError, showDeviceError);
    return () => room.off(RoomEvent.MediaDevicesError, showDeviceError);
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
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ roomId: currentRoom.id, identity, event, detail }),
        keepalive: true,
      }).catch(() => undefined);
    };
    const onReconnecting = () => { setNetworkQuality('reconnecting'); report('reconnecting'); };
    const onReconnected = () => { setNetworkQuality('unknown'); report('reconnected'); };
    const onDisconnected = (reason?: unknown) => report('disconnected', String(reason ?? 'unknown'));
    const onOffline = () => report('browser-offline');
    const onOnline = () => report('browser-online');
    const onMediaDevicesError = (error: Error) => report('media-devices-error', error.message);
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
    room.on(RoomEvent.ConnectionQualityChanged, onConnectionQualityChanged);
    window.addEventListener('offline', onOffline);
    window.addEventListener('online', onOnline);
    return () => {
      room.off(RoomEvent.Reconnecting, onReconnecting);
      room.off(RoomEvent.Reconnected, onReconnected);
      room.off(RoomEvent.Disconnected, onDisconnected);
      room.off(RoomEvent.MediaDevicesError, onMediaDevicesError);
      room.off(RoomEvent.ConnectionQualityChanged, onConnectionQualityChanged);
      window.removeEventListener('offline', onOffline);
      window.removeEventListener('online', onOnline);
    };
  }, [room, currentRoom.id, identity]);

  useEffect(() => {
    void room.switchActiveDevice('audioinput', 'default').catch(() => {
      // Some browsers do not expose the special "default" id; their own default remains selected.
    });
  }, [room]);

  useEffect(() => {
    let cancelled = false;
    void fetch(`/api/chat?roomId=${encodeURIComponent(currentRoom.id)}`)
      .then(async (response) => {
        if (!response.ok) throw new Error('Не удалось загрузить сообщения.');
        return response.json() as Promise<{ messages: ChatMessage[] }>;
      })
      .then(({ messages }) => {
        if (cancelled) return;
        setChatMessages((currentMessages) => {
          const byId = new Map(currentMessages.map((message) => [message.id, message]));
          messages.forEach((message) => byId.set(message.id, message));
          return [...byId.values()].sort((first, second) => first.sentAt - second.sentAt).slice(-100);
        });
      })
      .catch(() => {
        if (!cancelled) setDeviceError('Не удалось загрузить историю чата.');
      });
    return () => { cancelled = true; };
  }, [currentRoom.id]);

  useEffect(() => {
    const onDataReceived = (payload: Uint8Array, participant?: Participant) => {
      try {
        const payloadObject = JSON.parse(new TextDecoder().decode(payload)) as ChatMessage & { type?: string; identity?: string };
        if (payloadObject.type === 'chat-delete' && participant && payloadObject.identity === participant.identity && typeof payloadObject.id === 'string') {
          setChatMessages((messages) => messages.filter((message) => message.id !== payloadObject.id));
          return;
        }
        if (payloadObject.type !== 'chat' || !participant || typeof payloadObject.text !== 'string') return;
        setChatMessages((messages) => [...messages, {
          id: payloadObject.id,
          author: participant.name || participant.identity,
          text: payloadObject.text,
          sentAt: payloadObject.sentAt,
          imageUrl: payloadObject.imageUrl,
        }].slice(-100));
        if (!chatOpenRef.current) setUnreadCount((count) => count + 1);
      } catch {
        // Other features can use the same data channel; messages not belonging to chat are ignored.
      }
    };
    room.on(RoomEvent.DataReceived, onDataReceived);
    return () => room.off(RoomEvent.DataReceived, onDataReceived);
  }, [room]);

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
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ roomId: currentRoom.id, identity }),
        keepalive,
      });
    } catch {
      // The temporary lock expires server-side if the connection disappears unexpectedly.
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
    };
  }, [room, localParticipant, currentRoom.id, identity]);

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

  async function toggleNoiseSuppression() {
    const nextValue = !noiseSuppression;
    const wasMicrophoneEnabled = localParticipant.isMicrophoneEnabled;
    try {
      if (wasMicrophoneEnabled) await localParticipant.setMicrophoneEnabled(false);
      onNoiseSuppressionChange(nextValue);
      if (wasMicrophoneEnabled) {
        await localParticipant.setMicrophoneEnabled(true, { noiseSuppression: nextValue, echoCancellation: nextValue, autoGainControl: nextValue });
      }
    } catch (error) {
      setDeviceError(`Не удалось изменить шумоподавление: ${error instanceof Error ? error.message : 'неизвестная ошибка'}`);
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
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: nextName }),
      });
      setNameEditorOpen(false);
    } catch (error) {
      setDeviceError(`Не удалось изменить имя: ${error instanceof Error ? error.message : 'неизвестная ошибка'}`);
    }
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
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ roomId: currentRoom.id, identity }),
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
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ roomId: currentRoom.id, identity, name: localParticipant.name || localParticipant.identity, text }),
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
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identity }),
      });
      if (!response.ok) {
        const body = await response.json() as { error?: string };
        throw new Error(body.error ?? 'Не удалось удалить сообщение.');
      }
      await localParticipant.publishData(new TextEncoder().encode(JSON.stringify({ type: 'chat-delete', id: message.id, identity })), { reliable: true, topic: 'chat' });
      setChatMessages((messages) => messages.filter((item) => item.id !== message.id));
    } catch (error) {
      setDeviceError(`Не удалось удалить сообщение: ${error instanceof Error ? error.message : 'неизвестная ошибка'}`);
    }
  }

  async function publishStoredChatMessage(storedMessage: ChatMessage) {
    const message: ChatMessage & { type: 'chat' } = { ...storedMessage, type: 'chat' };
    await localParticipant.publishData(new TextEncoder().encode(JSON.stringify(message)), { reliable: true, topic: 'chat' });
    setChatMessages((messages) => [...messages, { ...message, own: true }].slice(-100));
  }

  async function pasteChatImage(event: ClipboardEvent<HTMLInputElement>) {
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
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ roomId: currentRoom.id, identity, name: localParticipant.name || localParticipant.identity, dataUrl }),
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
          <h1>{currentRoom.name}</h1>
        </div>
        <div className="room-actions">
          <span className={`network-quality network-quality--${networkQuality}`} title={`Качество сети: ${networkQuality === 'excellent' ? 'отличное' : networkQuality === 'good' ? 'нормальное' : networkQuality === 'poor' ? 'плохое' : networkQuality === 'reconnecting' ? 'переподключение' : 'определяется'}`}>
            <NetworkIcon quality={networkQuality} />
          </span>
          <button type="button" className={`noise-toggle${noiseSuppression ? ' is-on' : ''}`} onClick={() => void toggleNoiseSuppression()}>
            Шумодав: {noiseSuppression ? 'вкл' : 'выкл'}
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
                {screenSidebarParticipants.map((participant) => <ParticipantVideo key={participant.id} participant={participant} variant="thumbnail" onSelect={() => setSelectedParticipantId(participant.id)} onEditName={participant.participant.isLocal && !participant.isDebug ? () => { setNameDraft(localParticipant.name); setNameEditorOpen(true); } : undefined} />)}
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
              onEditName={selectedParticipant.participant.isLocal && !selectedParticipant.isDebug ? () => { setNameDraft(localParticipant.name); setNameEditorOpen(true); } : undefined}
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
                    onEditName={participant.participant.isLocal && !participant.isDebug ? () => { setNameDraft(localParticipant.name); setNameEditorOpen(true); } : undefined}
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
                onEditName={participant.participant.isLocal && !participant.isDebug ? () => { setNameDraft(localParticipant.name); setNameEditorOpen(true); } : undefined}
              />
            ))}
          </div>
        ) : (
          <div className="empty-state">Включите камеру в нижней панели, чтобы появиться в комнате. После подключения других участников здесь появится их видео.</div>
        )}
      </section>
      {chatOpen && <LayoutDivider onPointerDown={startChatResize} />}
      {chatOpen && <ChatPanel messages={chatMessages} draft={chatDraft} onDraftChange={setChatDraft} onSend={sendChatMessage} onPasteImage={pasteChatImage} onDelete={deleteChatMessage} onClose={() => setChatOpen(false)} />}
      </div>
      {nameEditorOpen && <div className="name-editor-backdrop" onClick={() => setNameEditorOpen(false)}><form className="name-editor" onSubmit={(event) => void saveName(event)} onClick={(event) => event.stopPropagation()}><h2>Изменить имя</h2><input autoFocus value={nameDraft} maxLength={32} onChange={(event) => setNameDraft(event.target.value)} /><div><button type="button" onClick={() => setNameEditorOpen(false)}>Отмена</button><button>Сохранить</button></div></form></div>}
      <RoomAudioRenderer volume={soundEnabled ? 1 : 0} />
      <div className="bottom-controls">
        <div className="media-controls">
          <AudioOutputControl room={room} enabled={soundEnabled} onToggle={() => setSoundEnabled((enabled) => !enabled)} onError={setDeviceError} />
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

function ChatPanel({ messages, draft, onDraftChange, onSend, onPasteImage, onDelete, onClose }: { messages: ChatMessage[]; draft: string; onDraftChange: (value: string) => void; onSend: (event: React.FormEvent) => Promise<void>; onPasteImage: (event: ClipboardEvent<HTMLInputElement>) => Promise<void>; onDelete: (message: ChatMessage) => Promise<void>; onClose: () => void }) {
  const messagesElement = useRef<HTMLDivElement>(null);
  const [previewImageUrl, setPreviewImageUrl] = useState<string | null>(null);
  const [messageToDelete, setMessageToDelete] = useState<ChatMessage | null>(null);

  useLayoutEffect(() => {
    if (!messages.length) return;
    const element = messagesElement.current;
    if (element) {
      const scrollToBottom = () => { element.scrollTop = element.scrollHeight; };
      requestAnimationFrame(() => requestAnimationFrame(scrollToBottom));
      const delayedScroll = window.setTimeout(scrollToBottom, 250);
      return () => window.clearTimeout(delayedScroll);
    }
  }, [messages]);

  return (
    <aside className="chat-panel" aria-label="Чат комнаты">
      <div className="chat-panel-header"><strong>Чат комнаты</strong><button type="button" onClick={onClose} aria-label="Закрыть чат">×</button></div>
      <div className="chat-messages" aria-live="polite" ref={messagesElement}>
        {messages.length === 0 ? <p className="chat-empty">Сообщения существуют только пока вы подключены к комнате.</p> : messages.map((message) => (
          <article className={`chat-message${message.own ? ' is-own' : ''}`} key={message.id}>
            <strong>{message.own ? 'Вы' : message.author}</strong>
            {message.text && <span>{message.text}</span>}
            {message.imageUrl && <button type="button" className="chat-image-button" onClick={() => setPreviewImageUrl(message.imageUrl!)}><img src={message.imageUrl} alt="Открыть картинку" /></button>}
            <div className="chat-message-meta"><time>{new Date(message.sentAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</time>{message.own && <button type="button" className="chat-delete-button" onClick={() => setMessageToDelete(message)} aria-label="Удалить сообщение" title="Удалить сообщение">×</button>}</div>
          </article>
        ))}
      </div>
      <form className="chat-form" onSubmit={(event) => void onSend(event)}>
        <input value={draft} maxLength={500} onChange={(event) => onDraftChange(event.target.value)} onPaste={(event) => void onPasteImage(event)} placeholder="Написать сообщение" aria-label="Сообщение" />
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

function AudioOutputControl({ room, enabled, onToggle, onError }: { room: LiveKitClientRoom; enabled: boolean; onToggle: () => void; onError: (message: string) => void }) {
  const [isOpen, setIsOpen] = useState(false);
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState('default');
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
      setIsOpen(false);
    } catch (error) {
      onError(`Не удалось выбрать вывод звука: ${error instanceof Error ? error.message : 'этот браузер не поддерживает выбор устройства'}`);
    }
  }

  const defaultDevice = devices.find((device) => device.deviceId === 'default');
  const defaultDeviceLabel = defaultDevice?.label || 'Default';

  return <div className="audio-output-control" ref={controlElement}>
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
  const { track } = participant;
  const name = participant.participant.name || participant.participant.identity;
  const label = participant.label ?? (participant.participant.isLocal ? `${name} (вы)` : name);
  const initials = name.trim().slice(0, 2).toUpperCase() || '?';
  const isSpeaking = participant.participant.isSpeaking;
  const isMicrophoneEnabled = participant.participant.isMicrophoneEnabled;
  const isCameraEnabled = participant.participant.isCameraEnabled;
  const isRemote = isRemoteParticipant(participant.participant);
  const remoteNetworkQuality = isRemote ? networkQualityFromParticipant(participant.participant) : 'unknown';
  const [volumeOpen, setVolumeOpen] = useState(false);
  const [volume, setVolume] = useState(1);
  const volumeCloseTimer = useRef<number | undefined>(undefined);

  useEffect(() => {
    if (!isRemote) return;
    participant.participant.setVolume(1);
  }, [isRemote, participant.participant]);

  useEffect(() => () => window.clearTimeout(volumeCloseTimer.current), []);

  function scheduleVolumeClose() {
    window.clearTimeout(volumeCloseTimer.current);
    volumeCloseTimer.current = window.setTimeout(() => setVolumeOpen(false), 3000);
  }

  function updateVolume(value: number) {
    if (!isRemote) return;
    setVolume(value);
    participant.participant.setVolume(value);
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
      {track && isCameraEnabled ? <VideoTrack trackRef={track} style={{ objectFit: 'contain', objectPosition: 'center', background: '#090a10' }} /> : <span className="camera-off-avatar" aria-label={`${label}: камера выключена`}>{initials}</span>}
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
        setName((currentName) => currentName.trim() ? currentName : body.name.trim());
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
    if (!isDirectRoomLink || !rememberedNameLoaded || name.trim().length < 2 || pending || automaticJoinAttempted.current) return;
    automaticJoinAttempted.current = true;
    void connectWithName(name);
  }, [isDirectRoomLink, rememberedNameLoaded, name, pending]);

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
  const [noiseSuppression, setNoiseSuppression] = useState(true);
  if (!details) return <JoinScreen initialName={rememberedName} initialRoom={roomFromUrl()} onConnected={(connection) => { window.history.replaceState(null, '', `?room=${connection.room.id}`); setRememberedName(connection.name); setDetails(connection); }} />;
  return (
    <LiveKitRoom
      key={details.token}
      token={details.token}
      serverUrl={details.serverUrl}
      connect
      audio={{ deviceId: 'default', echoCancellation: noiseSuppression, noiseSuppression, autoGainControl: noiseSuppression }}
      video
      options={{
        adaptiveStream: true,
        dynacast: true,
        publishDefaults: {
          videoEncoding: { maxBitrate: 500_000, maxFramerate: 15 },
        },
      }}
      onDisconnected={() => {
        window.history.replaceState(null, '', window.location.pathname);
        setDetails(null);
      }}
    >
      <Conference currentRoom={details.room} identity={details.identity} name={details.name} noiseSuppression={noiseSuppression} onNoiseSuppressionChange={setNoiseSuppression} />
    </LiveKitRoom>
  );
}

createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>);
