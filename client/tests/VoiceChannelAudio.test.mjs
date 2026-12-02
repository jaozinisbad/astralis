import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { createServer } from 'vite';

let vite, VoiceChannel;
before(async () => {
  vite = await createServer({
    configFile: false, root: fileURLToPath(new URL('../', import.meta.url)),
    server: { middlewareMode: true, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true, include: [] },
    ssr: { optimizeDeps: { noDiscovery: true, include: [] } }, appType: 'custom',
  });
  ({ default: VoiceChannel } = await vite.ssrLoadModule('/src/components/VoiceChannel.jsx'));
});
after(async () => vite?.close());

function track(kind, id) {
  return { kind, id, enabled: true, getSettings: () => ({ height: 1080 }), stop() { this.stopped = true; } };
}
function stream(...tracks) {
  return {
    getTracks: () => tracks,
    getAudioTracks: () => tracks.filter((item) => item.kind === 'audio'),
    getVideoTracks: () => tracks.filter((item) => item.kind === 'video'),
    addTrack(item) { tracks.push(item); },
  };
}

async function withCall(direct, run) {
  const keys = ['window', 'navigator', 'document', 'localStorage', 'Audio', 'RTCPeerConnection'];
  const previous = Object.fromEntries(keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  const microphones = [], audios = [], peers = [], participants = [];
  class AudioContext {
    currentTime = 0;
    createMediaStreamSource() { return { connect() {} }; }
    createGain() { return { gain: { setValueAtTime() {} }, connect() {} }; }
    createMediaStreamDestination() { return { stream: stream(track('audio', 'processed-mic')) }; }
    async close() {}
  }
  class Audio {
    constructor() { audios.push(this); }
    pause() {}
    async setSinkId(id) { this.sinkId = id; }
  }
  class Peer {
    constructor() { this.senders = []; peers.push(this); }
    addTrack(mediaTrack, mediaStream) {
      const sender = {
        track: mediaTrack, stream: mediaStream, getParameters: () => ({}),
        setParameters: async () => {}, replaceTrack: async (next) => { sender.track = next; },
      };
      this.senders.push(sender);
      return sender;
    }
    getSenders() { return this.senders; }
    getTransceivers() { return []; }
    async createOffer() { return { type: 'offer', sdp: 'offer' }; }
    async createAnswer() { return { type: 'answer', sdp: 'answer' }; }
    async setLocalDescription() {}
    async setRemoteDescription() {}
    close() {}
  }
  const values = {
    window: { AudioContext }, document: { addEventListener() {}, removeEventListener() {} },
    localStorage: { getItem: () => JSON.stringify({ perfilEntrada: 'estudio', supressaoRuido: 'desligada' }) },
    navigator: { mediaDevices: { getUserMedia: async () => {
      const mic = stream(track('audio', `raw-mic-${microphones.length}`));
      microphones.push(mic);
      return mic;
    } } }, Audio, RTCPeerConnection: Peer,
  };
  for (const [key, value] of Object.entries(values)) Object.defineProperty(globalThis, key, { configurable: true, value });
  try {
    for (const [id, remoteId] of [['a', 'b'], ['b', 'a']]) {
      const listeners = new Map(), states = [], assignments = [];
      let attachedStream;
      const videoNode = {
        get srcObject() { return attachedStream; },
        set srcObject(value) { attachedStream = value; assignments.push(value); },
      };
      const socket = { id, on: (event, fn) => listeners.set(event, fn), off: (event) => listeners.delete(event), emit() {} };
      const ref = React.createRef();
      let renderer;
      await act(async () => {
        renderer = TestRenderer.create(React.createElement(VoiceChannel, {
          ref, canal: { id: direct ? 'direta:call-1' : 'voice:1', nome: 'Chamada', direta: direct },
          socket, visible: true, nomeUsuario: id.toUpperCase(), onEstadoChange: (value) => states.push(value),
        }), { createNodeMock: ({ type }) => type === 'video' ? videoNode : null });
      });
      const participant = { ref, renderer, listeners, assignments, state: () => states.at(-1), mic: microphones.at(-1) };
      participants.push(participant);
      await act(async () => listeners.get('peers-existentes')({ peers: [{ socketId: remoteId, nome: remoteId.toUpperCase() }] }));
      participant.peer = peers.at(-1);
    }
    await run({ participants, audios, peers, microphones });
  } finally {
    for (const participant of participants) await act(async () => participant.renderer.unmount());
    for (const [key, descriptor] of Object.entries(previous)) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key];
    }
  }
}

async function setControls(participant, muted, deafened) {
  if (participant.state().micMudo !== muted) await act(async () => participant.ref.current.alternarMudo());
  if (participant.state().audioMudo !== deafened) await act(async () => participant.ref.current.alternarAudio());
}

test('ending the previous capture after a source switch keeps the viewer watching the new screen', async () => {
  await withCall(true, async ({ participants: [, viewer] }) => {
    const first = stream(track('video', 'first-window'));
    const next = stream(track('video', 'next-window'));
    const receive = capture => viewer.peer.ontrack({ track: capture.getVideoTracks()[0], streams: [capture] });
    await act(async () => receive(first));
    assert.equal(viewer.state().telaSelecionadaId, 'a');
    await act(async () => receive(next));
    await act(async () => first.getVideoTracks()[0].onended());
    assert.equal(viewer.state().streams.a, next);
    assert.equal(viewer.state().telaSelecionadaId, 'a');
    assert.equal(viewer.assignments.at(-1), next);
    await act(async () => next.getVideoTracks()[0].onended());
    assert.equal(viewer.state().telaSelecionadaId, null);
  });
});

test('screen rooms never open microphones and only play audio from the selected screen', async () => {
  await withCall(false, async ({ participants: [, viewer], microphones, audios }) => {
    assert.equal(microphones.length, 0);
    const micOnly = stream(track('audio', 'legacy-mic'));
    const receive = (media, t) => viewer.peer.ontrack({ track: t, streams: [media] });
    await act(async () => receive(micOnly, micOnly.getAudioTracks()[0]));
    assert.equal(audios.some(audio => audio.srcObject === micOnly), false);
    const shared = stream(track('video', 'screen'), track('audio', 'game'));
    await act(async () => receive(shared, shared.getVideoTracks()[0]));
    const audio = audios.find(item => item.srcObject === shared);
    assert.ok(audio);
    assert.equal(audio.muted, true);
    await act(async () => viewer.ref.current.abrirTransmissao('a'));
    assert.equal(audio.muted, false);
  });
});
