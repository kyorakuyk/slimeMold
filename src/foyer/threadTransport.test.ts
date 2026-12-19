import { createServer, type ServerResponse } from 'node:http';
import { transferableAbortController } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getChannel } from '../agents/llmChannel';
import type { AgentConfig } from '../types/agent';
import { createThreadWorkspace, type FoyerReply } from './threadWorkspace';
import { loadVaultKey } from '../agents/credentialStore';

vi.mock('../agents/credentialStore', () => ({
  loadVaultKey: vi.fn(),
  loadCredential: vi.fn(async () => null),
  loadEndpointKey: vi.fn(async () => null),
}));

const nodeFetch = globalThis.fetch.bind(globalThis);
const originalFetch = Object.getOwnPropertyDescriptor(window, 'fetch');
function setWindowFetch(fetch: typeof window.fetch) {
  Object.defineProperty(window, 'fetch', { configurable: true, writable: true, value: fetch });
}

const event = (value: string) => `data: ${JSON.stringify({ choices: [{ delta: { content: value } }] })}\n\n`;

describe('live loopback model streaming', () => {
  afterEach(() => {
    if (originalFetch) Object.defineProperty(window, 'fetch', originalFetch);
    else Reflect.deleteProperty(window, 'fetch');
    vi.resetAllMocks();
  });

  it('sends two OpenAI-compatible HTTP requests, receives partial output in both, and cancels only one socket', async () => {
    // Real loopback TCP and real fetch/SSE decoder; only the paid remote service and OS keychain are replaced.
    setWindowFetch((input, init) => {
      const relay = transferableAbortController();
      if (init?.signal?.aborted) relay.abort(init.signal.reason);
      else init?.signal?.addEventListener('abort', () => relay.abort(init.signal?.reason), { once: true });
      return nodeFetch(input, { ...init, signal: relay.signal });
    });
    vi.mocked(loadVaultKey).mockResolvedValue({ apiKey: 'fixture-only', vault: {
      id: 'vault-fixture', label: 'Local fixture', vendor: 'openai', protocol: 'openai', baseUrl: '',
    } });
    const server = createServer();
    const requests = new Map<string, { response: ServerResponse; authorization?: string; closed: Promise<void> }>();
    server.on('request', async (req, res) => {
      try {
        if (req.url !== '/v1/chat/completions' || req.method !== 'POST') {
          res.writeHead(404).end();
          return;
        }
        let data = '';
        for await (const bytes of req) data += String(bytes);
        const { messages, stream } = JSON.parse(data);
        const name = messages.at(-1)?.content;
        if (!stream || (name !== 'alpha' && name !== 'beta')) {
          res.writeHead(400).end();
          return;
        }
        const closed = new Promise<void>((resolve) => res.on('close', resolve));
        requests.set(name, { response: res, authorization: req.headers.authorization, closed });
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const buf = Buffer.from(event(name === 'alpha' ? '甲' : '乙'));
        const split = buf.indexOf(name === 'alpha' ? '甲' : '乙', 0, 'utf8') + 1;
        res.write(buf.subarray(0, split));
        res.write(buf.subarray(split));
      } catch {
        res.destroy();
      }
    });
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('No loopback address');
      const agent: AgentConfig = { id: 'fixture', name: 'Fixture', protocol: 'openai', baseUrl: `http://127.0.0.1:${address.port}/v1`,
        model: 'fixture', credentialKey: 'vault-fixture' };
      const channel = getChannel('frontend');
      const errors: unknown[] = [];
      const reply: FoyerReply = { label: agent.model, send: async (messages, signal, onToken) => {
        try { return (await channel.chat({ agent, messages, signal, onToken })).text; }
        catch (error) { if (!signal.aborted) errors.push(error); throw error; }
      } };
      let seq = 0;
      let persisted = '';
      const workspace = createThreadWorkspace({ read: () => null, write: (value) => { persisted = value; } }, () => String(++seq));
      const a = workspace.create('demo');
      const b = workspace.create('demo');
      const one = workspace.send('demo', a, 'alpha', reply);
      const two = workspace.send('demo', b, 'beta', reply);
      const turns = () => workspace.getSnapshot().threads.map((thread) => thread.turns[0]);
      await vi.waitFor(() => {
        if (errors.length) throw errors[0];
        expect(turns().map((turn) => [turn.state, turn.answer])).toEqual([['running', '甲'], ['running', '乙']]);
      });
      expect([...requests.values()].map((x) => x.authorization)).toEqual(['Bearer fixture-only', 'Bearer fixture-only']);
      expect(workspace.pause('demo', a)).toBe(true);
      await expect(one).resolves.toBe(false);
      let alphaClosed = false;
      void requests.get('alpha')!.closed.then(() => { alphaClosed = true; });
      await vi.waitFor(() => expect(alphaClosed).toBe(true));
      expect(requests.get('beta')?.response.destroyed).toBe(false);
      requests.get('beta')!.response.end(event('继续') + 'data: [DONE]\n\n');
      await expect(two).resolves.toBe(true);
      expect(turns().map((turn) => [turn.state, turn.answer])).toEqual([['paused', '甲'], ['complete', '乙继续']]);
      expect(persisted).not.toContain('fixture-only');
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    }
  });

  it('rejects a missing referenced credential before sending HTTP', async () => {
    const fetch = vi.fn();
    setWindowFetch(fetch);
    vi.mocked(loadVaultKey).mockResolvedValue(null);
    await expect(getChannel('frontend').chat({
      agent: { id: 'fixture', name: 'Fixture', protocol: 'openai', baseUrl: 'http://127.0.0.1:1/v1', credentialKey: 'vault-absent', model: 'fixture' },
      messages: [], signal: new AbortController().signal,
    })).rejects.toThrow('credential is unavailable');
    expect(fetch).not.toHaveBeenCalled();
  });
});
