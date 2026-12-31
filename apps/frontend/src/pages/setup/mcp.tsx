import Link from 'next/link';
import { useEffect, useState } from 'react';
import { CopyCode } from '../../components/copy-code';
import manifest from '../../../../mcp/package.json';

type Clients = { claude: string | null; chatgpt: string | null };
export default function McpSetup() {
  const [origin, setOrigin] = useState('');
  const [clients, setClients] = useState<Clients>();
  const [pending, setPending] = useState(true);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    const base = window.location.origin;
    setOrigin(base);
    setPending(true);
    let active = true;
    fetch('/v1/mcp/setup', { signal: controller.signal, cache: 'no-store' })
      .then(async response => {
        if (!response.ok) throw Error();
        const info = await response.json();
        if (info.endpoint !== base + '/v1/mcp' || !info.clients) throw Error();
        if (active) setClients(info.clients);
      }).catch(() => { if (active) setClients(undefined); })
      .finally(() => { if (active) setPending(false); clearTimeout(timer); });
    return () => { active = false; controller.abort(); clearTimeout(timer); };
  }, [attempt]);
  const npm = typeof navigator !== 'undefined' && /Windows/i.test(navigator.userAgent) ? 'npm.cmd' : 'npm';
  return <article className="cli-guide">
    <header><h1>Connect Claude and ChatGPT</h1><p>Use your SCOPE workspace to compare GPU prices and run a deployment from chat.</p></header>
    <section><h2>Set up this computer</h2>
      <p>With Node.js 20.19 or newer installed, run this command. It connects Claude Desktop if installed and opens this browser guide.</p>
      {origin && <CopyCode label="Copy setup command" code={npm + ' exec --yes --package=' + origin + '/downloads/scope-mcp-' + manifest.version + '.tgz -- scope-mcp setup --origin ' + origin} />}
      <p>For browser access alone, continue below. Open your <Link className="link" href="/overview">SCOPE workspace</Link> once to finish signing in.</p>
    </section>
    <section><h2>Connect in the browser</h2>
      {pending ? <p role="status">Checking this installation…</p> : !clients
        ? <p role="status">The hosted connector is unavailable. <button className="link" onClick={() => setAttempt(n => n + 1)}>Check again</button></p>
        : <>
          <CopyCode label="Copy MCP server URL" code={origin + '/v1/mcp'} />
          <h3>Claude</h3>
          {clients.claude ? <>
            <p>Open <a className="link" href="https://claude.ai/settings/connectors">Claude connectors</a>, add a custom connector named SCOPE and paste the server URL. In advanced settings, enter this public OAuth client ID. Leave the secret empty, then connect and sign in.</p>
            <CopyCode label="Copy Claude client ID" code={clients.claude} />
          </> : <p>The operator has not enabled Claude for this installation.</p>}
          <h3>ChatGPT</h3>
          {clients.chatgpt ? <>
            <p>In <a className="link" href="https://chatgpt.com/">ChatGPT on the web</a>, open Plugins → + → Add custom MCP server. Enter SCOPE and the server URL, choose OAuth with a predefined client, and enter this public client ID. Leave the secret empty, review permissions and connect.</p>
            <CopyCode label="Copy ChatGPT client ID" code={clients.chatgpt} />
            <p>OpenAI lists custom MCP connections for Business and Enterprise/Edu workspaces. Ask a workspace admin if the add button is missing. <a className="link" href="https://help.openai.com/en/articles/12584461">Check ChatGPT access</a>.</p>
          </> : <p>The operator has not enabled ChatGPT for this installation.</p>}
        </>}
    </section>
    <section><h2>Check your connection</h2><CopyCode label="Copy first prompt" code="List my SCOPE cloud connections. Do not start a job." /></section>
  </article>;
}
