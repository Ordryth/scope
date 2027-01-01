import Link from 'next/link';
import { useRouter } from 'next/router';
import { useEffect, useRef, useState } from 'react';
import type RFB from '@novnc/novnc';
import { request, saveFile } from '../../../lib/api';

async function gather(peer: RTCPeerConnection, signal: AbortSignal) {
  const until = Date.now() + 15000;
  while (peer.iceGatheringState !== 'complete') {
    signal.throwIfAborted();
    if (Date.now() > until) throw Error('The browser could not reach the desktop TURN service.');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
function receiveArchive(
  channel: RTCDataChannel,
  sessionId: string,
  setMessage: (s: string) => void,
  finished: () => void,
  signal: AbortSignal,
) {
  channel.binaryType = 'arraybuffer';
  const chunks: ArrayBuffer[] = [];
  let size = 0,
    complete = false;
  channel.onopen = () => setMessage('Downloading Workspace files…');
  channel.onmessage = ({ data }) => {
    if (data === 'done') {
      complete = true;
      saveFile(new Blob(chunks, { type: 'application/gzip' }), 'scope-workspace-' + sessionId + '.tar.gz');
      setMessage('Workspace archive downloaded.');
      finished();
    } else if (data instanceof ArrayBuffer && (size += data.byteLength) <= 512 * 1024 ** 2) chunks.push(data);
    else {
      complete = true;
      setMessage('Archive failed or exceeded the 512 MiB browser limit.');
      finished();
    }
  };
  channel.onclose = () => {
    if (!signal.aborted && !complete) setMessage('Download interrupted. Open a fresh download link.');
  };
}
export default function DesktopViewer() {
  const { sessionId } = useRouter().query;
  const target = useRef<HTMLDivElement>(null);
  const rfb = useRef<RFB>();
  const exportFiles = useRef<() => void>();
  const [exporting, setExporting] = useState(false);
  const [message, setMessage] = useState('Connecting to your GPU desktop…');
  const [connected, setConnected] = useState(false);
  const [clipboard, setClipboard] = useState('');
  const admission = useRef<{
    id: string;
    download: boolean;
    credentials: Promise<{ viewer: string; iceServers: RTCIceServer[] }>;
  }>();
  useEffect(() => {
    if (typeof sessionId !== 'string' || !target.current) return;
    const path = '/desktop/sessions/' + encodeURIComponent(sessionId);
    const controller = new AbortController(),
      signal = controller.signal;
    let peer: RTCPeerConnection | undefined;
    async function start() {
      if (admission.current?.id !== sessionId) {
        const [ticket, mode] = location.hash.slice(1).split('.');
        history.replaceState(null, '', location.pathname);
        if (!ticket) throw Error('Open the desktop from its session page for a fresh private link.');
        admission.current = {
          id: sessionId as string,
          download: mode === 'download',
          credentials: request(path + '/redeem', 'POST', { ticket }, ''),
        };
      }
      const { download, credentials } = admission.current!;
      const { viewer, iceServers } = await credentials;
      signal.throwIfAborted();
      peer = new RTCPeerConnection({ iceServers, iceTransportPolicy: 'relay' });
      const channel = peer.createDataChannel(download ? 'workspace' : 'display');
      channel.binaryType = 'arraybuffer';
      if (download) {
        receiveArchive(channel, String(sessionId), setMessage, () => peer?.close(), signal);
      } else {
        const { default: Client } = await import('@novnc/novnc');
        signal.throwIfAborted();
        exportFiles.current = () => {
          const file = peer!.createDataChannel('workspace');
          setExporting(true);
          receiveArchive(
            file,
            String(sessionId),
            setMessage,
            () => {
              file.close();
              setExporting(false);
            },
            signal,
          );
          file.addEventListener('close', () => setExporting(false), { once: true });
        };
        const display = new Client(target.current!, channel);
        rfb.current = display;
        display.scaleViewport = true;
        display.addEventListener('connect', () => {
          if (!signal.aborted) {
            setMessage('');
            setConnected(true);
          }
        });
        display.addEventListener('clipboard', (event) =>
          setClipboard((event as CustomEvent<{ text: string }>).detail.text),
        );
        display.addEventListener('disconnect', () => {
          if (!signal.aborted) {
            setConnected(false);
            setMessage('Disconnected. Open the desktop again from its session page.');
          }
        });
      }
      await peer.setLocalDescription(await peer.createOffer());
      await gather(peer, signal);
      const id = crypto.randomUUID(),
        sdp = peer.localDescription!.sdp;
      if (!/ typ relay\b/.test(sdp))
        throw Error('No TURN relay was available. Check your network or contact the SCOPE operator.');
      await request(path + '/offer', 'POST', { id, sdp }, viewer, signal);
      const until = Date.now() + 45000;
      while (Date.now() < until) {
        const result = await request<{ id: string; answer: string | null }>(
          path + '/answer',
          'GET',
          undefined,
          viewer,
          signal,
        );
        if (result.id === id && result.answer) {
          await peer.setRemoteDescription({ type: 'answer', sdp: result.answer });
          const deadline = Date.now() + 20000;
          while (channel.readyState === 'connecting') {
            signal.throwIfAborted();
            if (peer.connectionState === 'failed' || Date.now() > deadline)
              throw Error(
                'The display connection timed out. Open a fresh viewer link and check TURN connectivity.',
              );
            await new Promise((resolve) => setTimeout(resolve, 150));
          }
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
      throw Error('The desktop did not answer. Check the session status and open a fresh link.');
    }
    start().catch((e) => {
      if (!signal.aborted) {
        peer?.close();
        setMessage(e instanceof Error ? e.message : 'Could not open the desktop.');
      }
    });
    return () => {
      exportFiles.current = undefined;
      controller.abort();
      rfb.current?.disconnect();
      rfb.current = undefined;
      peer?.close();
    };
  }, [sessionId]);
  return (
    <main className="desktop-workspace">
      <header>
        <Link href={'/desktop/' + (sessionId ?? '')}>Back to session</Link>
        {connected && (
          <>
            <input
              aria-label="Desktop clipboard"
              value={clipboard}
              onChange={(e) => setClipboard(e.target.value)}
            />
            <button disabled={exporting} onClick={() => exportFiles.current?.()}>
              Download Workspace
            </button>
            <button onClick={() => rfb.current?.clipboardPasteFrom(clipboard)}>Paste into desktop</button>
          </>
        )}
      </header>
      {message && <p role="status">{message}</p>}
      <div ref={target} className="desktop-viewer" />
    </main>
  );
}
