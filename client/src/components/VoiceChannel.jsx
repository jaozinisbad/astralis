import React, { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { sincronizarReproducaoDasTelas } from '../audioTela.mjs';
import { getCaptureConstraints, getVideoEncodingParameters, resolveStreamQuality } from '../streamQuality.mjs';
import { resolveVideoCodecPreferences } from '../streamCodecs.mjs';
import { withScreenStartBitrate } from '../streamStartup.mjs';
import { DEFAULT_ROOM_ICE_SERVERS, loadVoiceIceConfiguration } from '../roomIceConfiguration.mjs';
import { createVoicePeerConnection } from '../voicePeerConnection.mjs';
import { alternarTelaCheia } from '../voiceFullscreen.mjs';
import { getScreenCaptureWarning, requestScreenCapture, stopScreenCapture } from '../screenCapture.mjs';
import VoiceCallStage from './VoiceCallStage.jsx';
import VoiceMiniPlayer from './VoiceMiniPlayer.jsx';


// O perfil de captura e o teto de bitrate vêm do seletor compartilhado
// com as salas; cada conexão P2P recebe o limite calculado para esse perfil.
// Bitrate de áudio mais alto que o padrão do Opus (que gira uns 32kbps)
// — com um microfone bom, vale a pena usar mais banda pra manter a
// clareza da voz.

// O áudio do sistema (jogo, música, etc.) se beneficia de mais banda
// ainda que a voz, já que costuma ter mais variação de frequência.
const BITRATE_AUDIO_TELA = 128_000;

// A mídia permanece conectada durante a navegação; visible controla o palco.
// O painel lateral usa os mesmos controles e o mesmo estado da chamada.
const VoiceChannel = forwardRef(function VoiceChannel(
  { canal, socket, nomeUsuario, usuario, visible = false, stageContainer, onCompartilharTela, onAbrirConfiguracoes,
    onDesconectar, onEstadoChange, onAbrirConversa, onAbrirChamada },
  ref
) {
  const [participantes, setParticipantes] = useState([]); // [{socketId, nome}]
  const [erro, setErro] = useState('');
  const [erroCompartilhamento, setErroCompartilhamento] = useState('');
  const [telasMutadas, setTelasMutadas] = useState(() => new Set());
  const [volumesTelas, setVolumesTelas] = useState({});
  const [telaSelecionadaId, setTelaSelecionadaId] = useState(null);
  const [telaMinimizada, setTelaMinimizada] = useState(false);
  const [posicaoMiniPlayer, setPosicaoMiniPlayer] = useState(null);
  const [emTelaCheia, setEmTelaCheia] = useState(false);
  const [paginaInteira, setPaginaInteira] = useState(false);
  const [conectando, setConectando] = useState(true);
  const [connectionState, setConnectionState] = useState('connecting');
  const [compartilhamentoPendente, setCompartilhamentoPendente] = useState(false);
  const [compartilhandoTela, setCompartilhandoTela] = useState(false);
  const [telasRemotas, setTelasRemotas] = useState({}); // socketId -> MediaStream

  const telaLocalRef = useRef(null);
  const pedidoCapturaTelaRef = useRef(0);
  const controladorCapturaTelaRef = useRef(null);

  function cancelarPedidoCapturaTela() {
    pedidoCapturaTelaRef.current += 1;
    controladorCapturaTelaRef.current?.abort();
    controladorCapturaTelaRef.current = null;
  }

  useEffect(() => () => cancelarPedidoCapturaTela(), []);
  const telaTileRef = useRef(null);
  const qualidadeTelaAtualRef = useRef(resolveStreamQuality());
  const preferenciasCodecPorFaixa = useRef(new WeakMap());
  const faixaComBitrateInicial = useRef(new WeakMap());
  const avisouFalhaQualidadeRef = useRef(false);
  const conexoesRef = useRef({}); // socketId -> RTCPeerConnection
  const negociacoesRef = useRef(new Map());
  const audiosTelaRef = useRef({}); // socketId -> HTMLAudioElement (áudio do sistema de quem compartilha tela)
  const telaSelecionadaRef = useRef(null);
  const telasMutadasRef = useRef(new Set());
  const volumesTelasRef = useRef({});
  const contextoAudioRef = useRef(null); // contexto só dos efeitos sonoros
  const telasComSomRef = useRef(new Set());
  // Aplica o teto escolhido e, se a pessoa ativou qualidade inteligente,
  // divide o orçamento entre espectadores para reduzir a demanda de upload.
  const espectadores = useRef(new Map());
  const ajustesPendentes = useRef(new WeakMap());

  function quantidadeAssistindo() {
    return Object.keys(conexoesRef.current).filter(id => espectadores.current.get(id) !== false).length;
  }

  function configurarEnvioTela(remetente, id) {
    const anterior = ajustesPendentes.current.get(remetente) || Promise.resolve();
    const ajuste = anterior.then(async () => {
      if (!telaLocalRef.current?.getTracks().includes(remetente.track)) return;
      const ativo = espectadores.current.get(id) !== false;
      if (remetente.track.kind === 'video') return aplicarQualidadeVideo(remetente, ativo);
      const parametros = remetente.getParameters();
      parametros.encodings = (parametros.encodings?.length ? parametros.encodings : [{}])
        .map(encoding => ({ ...encoding, active: ativo, maxBitrate: BITRATE_AUDIO_TELA }));
      await remetente.setParameters(parametros);
    }).catch(() => {
      if (avisouFalhaQualidadeRef.current) return;
      avisouFalhaQualidadeRef.current = true;
      setErroCompartilhamento('Não foi possível ajustar o envio da tela para um participante.');
    });
    ajustesPendentes.current.set(remetente, ajuste);
  }

  function aplicarQualidadeVideo(remetente, ativo) {
    const qualidade = qualidadeTelaAtualRef.current;
    const numEspectadores = Math.max(1, quantidadeAssistindo());
    const qualidadeVideo = getVideoEncodingParameters(qualidade, numEspectadores);
    const { video } = getCaptureConstraints(qualidade);
    const captura = remetente.track?.getSettings?.() || {};
    const escala = Math.max(1, (captura.width || 0) / video.width.max, (captura.height || 0) / video.height.max);
    const parametros = remetente.getParameters();
    const encodings = parametros.encodings?.length ? parametros.encodings : [{}];
    parametros.encodings = encodings.map((encoding) => ({
      ...encoding,
      active: ativo,
      maxBitrate: qualidadeVideo.maxBitrate,
      maxFramerate: qualidade.fps,
      scaleResolutionDownBy: escala,
    }));
    parametros.degradationPreference = qualidadeVideo.degradationPreference;
    return remetente.setParameters(parametros);
  }

  // Reaplica o bitrate em TODAS as conexões que já estão recebendo a tela —
  // precisa rodar sempre que alguém entra ou sai da call enquanto a tela tá
  // sendo compartilhada, senão quem já estava assistindo fica preso no
  // bitrate de antes (calculado pra um número diferente de espectadores).
  function reaplicarBitrateTela() {
    const tracks = telaLocalRef.current?.getTracks();
    if (!tracks) return;
    Object.entries(conexoesRef.current).forEach(([id, pc]) => {
      pc.getSenders().filter(sender => tracks.includes(sender.track))
        .forEach(sender => configurarEnvioTela(sender, id));
    });
  }

  // Avisa o App sempre que algo que a sidebar precisa mostrar mudar.
  useEffect(() => {
    const streams = { ...telasRemotas };
    if (compartilhandoTela && socket?.id && telaLocalRef.current) streams[socket.id] = telaLocalRef.current;
    onEstadoChange?.({
      participantes,
      compartilhandoTela,
      telasAtivas: Object.keys(streams),
      streams,
      telaSelecionadaId,
      erro,
      erroCompartilhamento,
      conectando,
      connectionState,
      compartilhamentoPendente,
    });
  }, [participantes, compartilhandoTela, telasRemotas, telaSelecionadaId, socket, erro, erroCompartilhamento, conectando, connectionState, compartilhamentoPendente]);

  function tocarEfeito(tipo) {
    try {
      const AudioContext = window.AudioContext || window.webkitAudioContext;
      if (!AudioContext) return;
      const contexto = contextoAudioRef.current || new AudioContext();
      contextoAudioRef.current = contexto;
      contexto.resume().catch(() => {});

      const frequencias = {
        entrar: [523.25, 659.25],
        sair: [659.25, 523.25],
        transmitir: [659.25, 783.99],
        transmissaoRecebida: [783.99, 987.77],
      }[tipo];
      if (!frequencias) return;

      const agora = contexto.currentTime;
      frequencias.forEach((frequencia, indice) => {
        const oscilador = contexto.createOscillator();
        const ganho = contexto.createGain();
        oscilador.type = 'sine';
        oscilador.frequency.value = frequencia;
        ganho.gain.setValueAtTime(0.0001, agora + indice * 0.1);
        ganho.gain.exponentialRampToValueAtTime(0.08, agora + indice * 0.1 + 0.02);
        ganho.gain.exponentialRampToValueAtTime(0.0001, agora + indice * 0.1 + 0.18);
        oscilador.connect(ganho);
        ganho.connect(contexto.destination);
        oscilador.start(agora + indice * 0.1);
        oscilador.stop(agora + indice * 0.1 + 0.2);
      });
    } catch (err) {
      // Efeitos sonoros não podem interromper a chamada.
    }
  }

  async function configurarCodecTela(pc) {
    const track = telaLocalRef.current?.getVideoTracks()[0];
    const transceiver = track && pc.getTransceivers?.().find((item) => item.sender.track === track);
    if (typeof transceiver?.setCodecPreferences === 'function') {
      const cache = preferenciasCodecPorFaixa.current;
      if (!cache.has(track)) {
        cache.set(track, resolveVideoCodecPreferences({ quality: qualidadeTelaAtualRef.current, track }).catch(() => []));
      }
      const preferencias = await cache.get(track);
      if (transceiver.sender.track !== track) return;
      if (preferencias.length) {
        try { transceiver.setCodecPreferences(preferencias); } catch {}
      }
    }
  }

  useEffect(() => {
    if (!socket) return;
    let cancelado = false;
    let entrou = false;
    let peerQueReconecta = null;
    let retomandoChamadaDireta = false;
    const statusDosPeers = new Map();
    const candidatosIniciais = new Map();

    function atualizarConexao() {
      if (!entrou || cancelado) return;
      const estados = [...statusDosPeers.values()];
      if (estados.includes('connected')) retomandoChamadaDireta = false;
      if (estados.includes('connected') && estados.some(estado => estado !== 'connected')) setConnectionState('partial');
      else if (estados.includes('reconnecting')) setConnectionState('reconnecting');
      else if (estados.includes('failed')) setConnectionState('failed');
      else if (retomandoChamadaDireta) setConnectionState('reconnecting');
      else if (estados.includes('connecting')) setConnectionState('connecting');
      else setConnectionState('connected');
    }

    function criarConexao(socketId) {
      const pc = new RTCPeerConnection({ iceServers: DEFAULT_ROOM_ICE_SERVERS });
      conexoesRef.current[socketId] = pc;
      socket.emit('voz:assistindo', { para: socketId, assistindo: telaSelecionadaRef.current === socketId });
      statusDosPeers.set(socketId, 'connecting');
      atualizarConexao();

      // Establish the room transport even before anyone publishes a screen.
      pc.createDataChannel?.('sala', { negotiated: true, id: 0 });

      telaLocalRef.current?.getTracks().forEach((track) => {
        pc.addTrack(track, telaLocalRef.current);
      });
      // Chegou mais um espectador: reequilibra o bitrate de quem já estava
      // vendo, já que agora a banda de upload precisa ser dividida entre
      // mais gente.
      if (telaLocalRef.current) queueMicrotask(() => reaplicarBitrateTela());

      pc.onicecandidate = (e) => {
        if (e.candidate) {
          socket.emit('webrtc-candidato', { para: socketId, candidato: e.candidate });
        }
      };

      let servidoresIce = DEFAULT_ROOM_ICE_SERVERS;
      let iceConfigurado = false;
      const negociacao = createVoicePeerConnection({
        peer: pc,
        polite: socket.id > socketId,
        prepare: async ({ offer, restart }) => {
          if (!iceConfigurado || restart) {
            const servidores = await loadVoiceIceConfiguration(socket);
            if (conexoesRef.current[socketId] !== pc) return;
            if (servidores !== servidoresIce && typeof pc.setConfiguration === 'function') {
              try {
                pc.setConfiguration({ ...pc.getConfiguration(), iceServers: servidores });
                servidoresIce = servidores;
              } catch {}
            }
            iceConfigurado = true;
          }
          if (offer) await configurarCodecTela(pc);
        },
        emit: (evento, campo, descricao) => socket.emit(evento, { para: socketId, [campo]: descricao }),
        onStatus: (estado) => {
          statusDosPeers.set(socketId, estado);
          atualizarConexao();
        },
      });
      negociacoesRef.current.set(socketId, negociacao);
      for (const candidato of candidatosIniciais.get(socketId) || []) void negociacao.receiveCandidate(candidato);
      candidatosIniciais.delete(socketId);

      let videoRemotoAtual;
      pc.ontrack = (e) => {
        if (e.streams[0]?.getAudioTracks().length && e.streams[0]?.getVideoTracks().length) {
          const stream = e.streams[0];
          if (!stream) return;
          const audio = audiosTelaRef.current[socketId] || new Audio();
          audio.autoplay = true;
          audio.volume = (volumesTelasRef.current[socketId] ?? 100) / 100;
          if (audio.srcObject !== stream) {
            audio.muted = true;
            audio.srcObject = stream;
          }
          audiosTelaRef.current[socketId] = audio;
          sincronizarAudioDasTelas();
        }
        if (e.track.kind === 'video') {
          if (!telasComSomRef.current.has(socketId)) {
            telasComSomRef.current.add(socketId);
            tocarEfeito('transmissaoRecebida');
          }
          const streamRecebida = e.streams[0];
          if (canal.direta && !videoRemotoAtual) setTelaSelecionadaId(socketId);
          videoRemotoAtual = e.track;
          setTelasRemotas((atual) => ({ ...atual, [socketId]: streamRecebida }));
          e.track.onended = () => {
            setTelasRemotas((atual) => {
              if (videoRemotoAtual !== e.track || atual[socketId] !== streamRecebida) return atual;
              const copia = { ...atual };
              delete copia[socketId];
              return copia;
            });
          };
        }
      };

      return pc;
    }

    function fecharConexao(socketId) {
      espectadores.current.delete(socketId);
      negociacoesRef.current.get(socketId)?.close();
      negociacoesRef.current.delete(socketId);
      candidatosIniciais.delete(socketId);
      statusDosPeers.delete(socketId);
      conexoesRef.current[socketId]?.close();
      delete conexoesRef.current[socketId];
      atualizarConexao();
      if (audiosTelaRef.current[socketId]) {
        audiosTelaRef.current[socketId].srcObject = null;
        delete audiosTelaRef.current[socketId];
      }
      setTelasRemotas((atual) => {
        const copia = { ...atual };
        delete copia[socketId];
        return copia;
      });
      // Alguém saiu: sobra mais banda de upload pra dividir entre quem
      // ficou vendo a tela, então reequilibra pra cima.
      if (telaLocalRef.current) reaplicarBitrateTela();
    }

    function removerTelaRemota(socketId) {
      telasComSomRef.current.delete(socketId);
      if (audiosTelaRef.current[socketId]) {
        audiosTelaRef.current[socketId].srcObject = null;
        delete audiosTelaRef.current[socketId];
      }
      setTelasRemotas((atual) => {
        const copia = { ...atual };
        const stream = copia[socketId];
        stream?.getVideoTracks().forEach((track) => track.stop());
        delete copia[socketId];
        return copia;
      });
    }

    socket.on('peers-existentes', ({ peers }) => {
      entrou = true;
      setConectando(false);
      setParticipantes([
        ...peers,
        { socketId: socket.id, nome: nomeUsuario },
      ]);
      peers.forEach((p) => {
        if (conexoesRef.current[p.socketId]) return;
        criarConexao(p.socketId);
        void negociacoesRef.current.get(p.socketId)?.offer();
      });
      atualizarConexao();
    });

    socket.on('novo-peer', ({ socketId, nome, avatarCor, avatarUrl }) => {
      if (peerQueReconecta) {
        statusDosPeers.delete(peerQueReconecta);
        peerQueReconecta = null;
        statusDosPeers.set(socketId, 'connecting');
        atualizarConexao();
      }
      if (!retomandoChamadaDireta) tocarEfeito('entrar');
      setParticipantes((atual) => [...atual.filter((item) => item.socketId !== socketId), { socketId, nome, avatarCor: avatarCor || '#9270f4', avatarUrl: avatarUrl || null }]);
    });

    socket.on('webrtc-oferta', ({ de, oferta }) => {
      if (cancelado || !entrou) return;
      const conexaoNova = !conexoesRef.current[de];
      if (conexaoNova) criarConexao(de);
      // A resposta só inclui as mídias pedidas pela oferta.
      return negociacoesRef.current.get(de)?.receiveOffer(oferta, conexaoNova && Boolean(telaLocalRef.current));
    });

    socket.on('webrtc-resposta', ({ de, resposta }) => {
      const pc = conexoesRef.current[de];
      if (!pc) return;
      return negociacoesRef.current.get(de)?.receiveAnswer(resposta, (descricao) => {
        const track = telaLocalRef.current?.getVideoTracks()[0];
        const transceiver = track && pc.getTransceivers?.().find((item) => item.sender.track === track);
        if (!transceiver || faixaComBitrateInicial.current.get(pc) === track) return descricao;
        const maxBitrate = getVideoEncodingParameters(qualidadeTelaAtualRef.current, quantidadeAssistindo()).maxBitrate;
        const ajustada = withScreenStartBitrate(descricao, transceiver.mid, maxBitrate);
        if (ajustada !== descricao) faixaComBitrateInicial.current.set(pc, track);
        return ajustada;
      });
    });

    socket.on('webrtc-candidato', ({ de, candidato }) => {
      if (cancelado || !entrou || !candidato) return;
      const negociacao = negociacoesRef.current.get(de);
      if (negociacao) return negociacao.receiveCandidate(candidato);
      if (!candidatosIniciais.has(de) && candidatosIniciais.size >= 32) return;
      const fila = candidatosIniciais.get(de) || [];
      if (fila.length < 128) fila.push(candidato);
      candidatosIniciais.set(de, fila);
    });

    socket.on('peer-saiu', ({ socketId, reconnecting }) => {
      if (reconnecting && canal.direta) retomandoChamadaDireta = true;
      else tocarEfeito('sair');
      telasComSomRef.current.delete(socketId);
      fecharConexao(socketId);
      if (reconnecting && canal.direta) {
        peerQueReconecta = socketId;
        statusDosPeers.set(socketId, 'reconnecting');
        atualizarConexao();
      }
      setParticipantes((atual) => atual.filter((p) => p.socketId !== socketId));
    });

    function receberPreferencia({ de, assistindo }) {
      if (typeof assistindo !== 'boolean' || espectadores.current.get(de) === assistindo) return;
      espectadores.current.set(de, assistindo);
      reaplicarBitrateTela();
    }
    socket.on('voz:assistindo', receberPreferencia);
    socket.on('tela-parada', ({ socketId }) => {
      removerTelaRemota(socketId);
    });

    function desconectado() {
      entrou = false;
      retomandoChamadaDireta = Boolean(canal.direta && socket.active);
      setConectando(false);
      setConnectionState(socket.active ? 'reconnecting' : 'disconnected');
    }
    function entradaRecusada({ error } = {}) {
      if (cancelado) return;
      setConectando(false);
      setConnectionState('failed');
      setErro(error || 'Não foi possível entrar na chamada.');
    }
    function reconectado() {
      if (cancelado) return;
      entrou = false;
      Object.keys(conexoesRef.current).forEach(fecharConexao);
      statusDosPeers.clear();
      peerQueReconecta = null;
      candidatosIniciais.clear();
      setParticipantes([]);
      setConectando(true);
      setConnectionState(retomandoChamadaDireta ? 'reconnecting' : 'connecting');
      if (!canal.direta) socket.emit('entrar-canal-voz', canal.id);
    }
    socket.on('disconnect', desconectado);
    socket.on('voz:erro', entradaRecusada);
    socket.on('connect', reconectado);

    if (socket.connected !== false) socket.emit('entrar-canal-voz', canal.id);

    return () => {
      cancelado = true;
      cancelarPedidoCapturaTela();
      socket.emit('sair-canal-voz');
      socket.off('peers-existentes');
      socket.off('novo-peer');
      socket.off('webrtc-oferta');
      socket.off('webrtc-resposta');
      socket.off('webrtc-candidato');
      socket.off('peer-saiu');
      socket.off('voz:assistindo', receberPreferencia);
      espectadores.current.clear();
      socket.off('tela-parada');
      socket.off('disconnect', desconectado);
      socket.off('voz:erro', entradaRecusada);
      socket.off('connect', reconectado);

      Object.keys(conexoesRef.current).forEach(fecharConexao);
      stopScreenCapture(telaLocalRef.current).catch(() => {});
      telaLocalRef.current = null;
      setParticipantes([]);
      setTelasRemotas({});
      setTelaSelecionadaId(null);
      telasComSomRef.current.clear();
      setCompartilhandoTela(false);
      contextoAudioRef.current?.close().catch(() => {});
      contextoAudioRef.current = null;
    };
  }, [canal.id, socket]);

  async function renegociarComTodos() {
    await Promise.all([...negociacoesRef.current.values()].map((negociacao) => negociacao.offer()));
  }

  // CORREÇÃO DO BUG "sempre compartilha o monitor 1": antes de chamar
  // getDisplayMedia(), avisamos o processo principal do Electron qual
  // fonte foi escolhida no seletor — sem isso, o Electron sempre decidia
  // sozinho (e sempre escolhia a primeira tela da lista).
  async function iniciarCompartilhamento(config) {
    controladorCapturaTelaRef.current?.abort();
    const controller = new AbortController();
    controladorCapturaTelaRef.current = controller;
    const pedido = ++pedidoCapturaTelaRef.current;
    setCompartilhamentoPendente(true);
    try {
      setErroCompartilhamento('');
      avisouFalhaQualidadeRef.current = false;
      const qualidade = resolveStreamQuality(config);

      // Both rooms and voice channels share the same capture and audio policy.
      const stream = config?.stream || await requestScreenCapture(qualidade, undefined, { signal: controller.signal });
      if (pedido !== pedidoCapturaTelaRef.current) {
        await stopScreenCapture(stream);
        return;
      }
      const aviso = getScreenCaptureWarning(stream);
      if (aviso) setErroCompartilhamento(aviso);
      const videoTrack = stream.getVideoTracks()[0];
      const audioTrackTela = stream.getAudioTracks()[0];
      if (!videoTrack) {
        await stopScreenCapture(stream);
        throw new Error('A captura não retornou vídeo.');
      }
      videoTrack.onended = () => {
        if (telaLocalRef.current === stream) pararCompartilhamento();
      };

      const streamAnterior = telaLocalRef.current;
      if (streamAnterior && streamAnterior !== stream) {
        const tracksAnteriores = streamAnterior.getTracks();
        Object.values(conexoesRef.current).forEach((pc) => {
          pc.getSenders().filter((sender) => tracksAnteriores.includes(sender.track)).forEach((sender) => pc.removeTrack(sender));
        });
      }
      telaLocalRef.current = stream;
      if (streamAnterior && streamAnterior !== stream) stopScreenCapture(streamAnterior).catch(() => {});
      qualidadeTelaAtualRef.current = qualidade;
      setCompartilhandoTela(true);
      if (visible && socket?.id) {
        setTelaMinimizada(false);
        setTelaSelecionadaId(socket.id);
      }
      tocarEfeito('transmitir');

      Object.values(conexoesRef.current).forEach((pc) => {
        pc.addTrack(videoTrack, stream);
        if (audioTrackTela) pc.addTrack(audioTrackTela, stream);
      });
      reaplicarBitrateTela();
      await renegociarComTodos();
    } catch (err) {
      if (pedido !== pedidoCapturaTelaRef.current) return;
      setErroCompartilhamento(
        err?.name === 'AbortError'
          ? 'Compartilhamento de tela cancelado.'
          : 'Não foi possível compartilhar a tela. Verifique as permissões do sistema.',
      );
    } finally {
      if (pedido === pedidoCapturaTelaRef.current) setCompartilhamentoPendente(false);
    }
  }

  async function pararCompartilhamento() {
    cancelarPedidoCapturaTela();
    setCompartilhamentoPendente(false);
    const stream = telaLocalRef.current;
    if (!stream) return;
    const videoTrack = stream.getVideoTracks()[0];
    const audioTrackSistema = stream.getAudioTracks()[0];

    Object.values(conexoesRef.current).forEach((pc) => {
      pc.getSenders().forEach((remetente) => {
        if (
          remetente.track === videoTrack ||
          (audioTrackSistema && remetente.track === audioTrackSistema)
        ) {
          pc.removeTrack(remetente);
        }
      });
    });

    socket.emit('tela-parada');
    telaLocalRef.current = null;
    setCompartilhandoTela(false);
    await Promise.all([stopScreenCapture(stream), renegociarComTodos()]);
  }

  async function abrirTelaCheia() {
    try {
      const elemento = telaTileRef.current;
      if (!elemento) {
        throw new Error('Painel da transmissão não encontrado.');
      }
      setPaginaInteira(await alternarTelaCheia(elemento, document, paginaInteira));
      setErroCompartilhamento('');
    } catch (err) {
      console.error('Falha ao abrir tela cheia:', err);
      setErroCompartilhamento('Não foi possível abrir a transmissão em tela cheia.');
    }
  }

  // CORREÇÃO: antes, o volume de entrada era aplicado num GainNode que só
  // estava ligado à SUA PRÓPRIA saída de áudio — não tinha efeito nenhum
  // no que os outros ouviam. Agora ele ajusta o ganho real do pipeline
  // que alimenta a chamada. A troca de microfone também agora troca de
  // verdade (antes dependia de um IPC sem handler no processo principal,
  // que sempre falhava em silêncio).
  useImperativeHandle(ref, () => ({
    iniciarCompartilhamento,
    pararCompartilhamento,
    alternarTransmissao,
    abrirTransmissao,
    fecharTransmissao: () => setTelaSelecionadaId(null),
  }));

  function alternarTransmissao(socketId) {
    if (telaMinimizada) {
      abrirTransmissao(socketId);
      return;
    }
    setTelaSelecionadaId((atual) => atual === socketId ? null : socketId);
  }

  function abrirTransmissao(socketId) {
    setTelaMinimizada(false);
    setTelaSelecionadaId(socketId);
  }

  function sincronizarAudioDasTelas() {
    sincronizarReproducaoDasTelas(audiosTelaRef.current, {
      telasMutadas: telasMutadasRef.current,
      telaSelecionadaId: telaSelecionadaRef.current,
    });
  }

  // Muda só o áudio, sem parar de ver a tela. Fechar a transmissão também
  // para sua reprodução de áudio. Cada tela compartilhada tem seu áudio
  // próprio — isso não mexe no seu microfone nem no áudio de mais
  // ninguém na call.
  function alternarMuteTela(socketId) {
    const copia = new Set(telasMutadasRef.current);
    if (copia.has(socketId)) copia.delete(socketId);
    else copia.add(socketId);
    telasMutadasRef.current = copia;
    setTelasMutadas(copia);
    sincronizarAudioDasTelas();
  }

  function alterarVolumeTela(socketId, volume) {
    const volumeLimitado = Math.max(0, Math.min(100, Number(volume)));
    const volumes = { ...volumesTelasRef.current, [socketId]: volumeLimitado };
    volumesTelasRef.current = volumes;
    setVolumesTelas(volumes);
    const audio = audiosTelaRef.current[socketId];
    if (audio) {
      audio.volume = volumeLimitado / 100;
    }
  }

  const telaLocalSelecionada = compartilhandoTela && telaSelecionadaId === socket?.id;
  const streamSelecionada = telaLocalSelecionada
    ? telaLocalRef.current
    : telasRemotas[telaSelecionadaId];
  const participanteSelecionado = participantes.find((p) => p.socketId === telaSelecionadaId);

  useEffect(() => {
    const anterior = telaSelecionadaRef.current;
    telaSelecionadaRef.current = telaSelecionadaId;
    if (anterior && anterior !== telaSelecionadaId && conexoesRef.current[anterior]) {
      socket?.emit('voz:assistindo', { para: anterior, assistindo: false });
    }
    if (telaSelecionadaId && conexoesRef.current[telaSelecionadaId]) {
      socket?.emit('voz:assistindo', { para: telaSelecionadaId, assistindo: true });
    }
    sincronizarAudioDasTelas();
  }, [telaSelecionadaId]);

  useEffect(() => {
    if (!telaSelecionadaId) return;
    const selecaoLocalValida = telaSelecionadaId === socket?.id && compartilhandoTela;
    const selecaoRemotaValida = Boolean(telasRemotas[telaSelecionadaId]);
    if (!selecaoLocalValida && !selecaoRemotaValida) setTelaSelecionadaId(null);
  }, [telaSelecionadaId, socket, compartilhandoTela, telasRemotas]);

  useEffect(() => {
    function sincronizarTelaCheia() {
      setEmTelaCheia(document.fullscreenElement === telaTileRef.current);
    }
    document.addEventListener('fullscreenchange', sincronizarTelaCheia);
    return () => document.removeEventListener('fullscreenchange', sincronizarTelaCheia);
  }, []);

  useEffect(() => {
    setPaginaInteira(false);
  }, [telaSelecionadaId, visible, telaMinimizada]);

  const mostrarMiniPlayer = Boolean(streamSelecionada && (!visible || telaMinimizada));
  if (!visible && !mostrarMiniPlayer) return null;
  const localId = socket?.id || 'local';
  const participantesDoPalco = [...new Map([
    ...participantes.filter((p) => p.socketId !== localId),
    { socketId: localId, nome: nomeUsuario || usuario?.nome || 'Você', avatarCor: usuario?.avatarCor, avatarUrl: usuario?.avatarUrl },
  ].map((p) => [p.socketId, p])).values()];

  const stage = visible && <VoiceCallStage
    canal={canal} participantes={participantesDoPalco} socketId={localId}
    peersRef={conexoesRef}
    conectando={conectando} connectionState={connectionState}
    erro={erro} erroCompartilhamento={erroCompartilhamento} compartilhamentoPendente={compartilhamentoPendente}
    compartilhandoTela={compartilhandoTela} streamSelecionada={mostrarMiniPlayer ? null : streamSelecionada}
    telaSelecionadaId={mostrarMiniPlayer ? null : telaSelecionadaId} telaLocalSelecionada={telaLocalSelecionada}
    participanteSelecionado={participanteSelecionado} telasRemotas={telasRemotas}
    streamLocal={compartilhandoTela ? telaLocalRef.current : null}
    telaTileRef={telaTileRef} emTelaCheia={emTelaCheia || paginaInteira} paginaInteira={paginaInteira} telasMutadas={telasMutadas} volumesTelas={volumesTelas}
    onCompartilharTela={onCompartilharTela} onPararCompartilhamento={pararCompartilhamento}
    onDesconectar={onDesconectar} onAbrirConfiguracoes={onAbrirConfiguracoes}
    onAbrirConversa={onAbrirConversa}
    onSelecionarTela={alternarTransmissao} onFecharTela={() => setTelaSelecionadaId(null)}
    onMinimizarTela={() => setTelaMinimizada(true)}
    onTelaCheia={abrirTelaCheia} onMutarTela={alternarMuteTela} onVolumeTela={alterarVolumeTela}
  />;
  return <>
    {stage && (stageContainer === undefined ? stage : stageContainer ? createPortal(stage, stageContainer) : null)}
    {mostrarMiniPlayer && <VoiceMiniPlayer
      stream={streamSelecionada} name={telaLocalSelecionada ? 'Sua tela' : participanteSelecionado?.nome || 'Transmissão'}
      channel={canal.nome} local={telaLocalSelecionada} muted={telasMutadas.has(telaSelecionadaId)}
      position={posicaoMiniPlayer} setPosition={setPosicaoMiniPlayer}
      onRestore={() => { setTelaMinimizada(false); onAbrirChamada?.(); }}
      onMute={() => alternarMuteTela(telaSelecionadaId)}
      onClose={() => setTelaSelecionadaId(null)}
    />}
  </>;
});

export default VoiceChannel;
