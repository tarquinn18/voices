import { useEffect, useMemo, useSyncExternalStore } from 'react';
import type { ComponentProps } from 'react';
import { AudioTrack, StartAudio, useRoomContext, useTracks } from '@livekit/components-react';
import { RemoteAudioTrack, Track } from 'livekit-client';
import type { Participant } from 'livekit-client';
import { ParticipantPlayback } from './participantPlayback';

let playbackContext: AudioContext | undefined;

// One context per browser tab. LiveKit handles resume and output device routing;
// supplying it explicitly also prevents Room cleanup from closing it in StrictMode.
export function getPlaybackContext() {
  playbackContext ??= new AudioContext();
  return playbackContext;
}

type AudioRef = NonNullable<ComponentProps<typeof AudioTrack>['trackRef']>;

function ParticipantAudio({ trackRef, volume, soundEnabled }: {
  trackRef: AudioRef; volume: number; soundEnabled: boolean;
}) {
  const track = trackRef.publication.track;
  const playback = useMemo(() => track instanceof RemoteAudioTrack
    ? new ParticipantPlayback(getPlaybackContext(), track) : undefined, [track]);
  useEffect(() => { playback?.update(volume, soundEnabled); }, [playback, volume, soundEnabled]);
  useEffect(() => () => playback?.dispose(), [playback]);
  // Do not pass volume: there must be just one owner of the SDK gain value.
  return <AudioTrack trackRef={trackRef} />;
}

export function ParticipantAudioRenderer({ soundEnabled, resolveVolume, subscribe, getRevision }: {
  soundEnabled: boolean;
  resolveVolume: (participant: Participant) => number;
  subscribe: (listener: () => void) => () => void;
  getRevision: () => number;
}) {
  const room = useRoomContext();
  useSyncExternalStore(subscribe, getRevision);
  const tracks = useTracks([Track.Source.Microphone, Track.Source.ScreenShareAudio, Track.Source.Unknown], {
    updateOnlyOn: [], onlySubscribed: true, room,
  }).filter((ref) => !ref.participant.isLocal && ref.publication.kind === Track.Kind.Audio);
  return <><StartAudio label="Включить воспроизведение звука" /><div style={{ display: 'none' }}>{tracks.map((trackRef) => (
    <ParticipantAudio key={`${trackRef.participant.identity}:${trackRef.publication.trackSid}`}
      trackRef={trackRef} volume={resolveVolume(trackRef.participant)} soundEnabled={soundEnabled} />
  ))}</div></>;
}
