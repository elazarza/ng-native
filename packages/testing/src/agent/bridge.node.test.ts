/**
 * The agent bridge end to end in Node: an app mounted through the bridge on the fake
 * Fabric, the bridge's Metro middleware in an HTTP server, and the CLI talking to it.
 */
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { createServer, request as httpRequest, type Server } from 'node:http';
import { createRequire } from 'node:module';
import { after, afterEach, test } from 'node:test';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { promisify } from 'node:util';
import { Component, signal } from '@angular/core';
import { Pressable, Text, TextInput } from '@ng-native/components';
import type { FabricNode, FabricUIManager } from '@ng-native/fabric';
import { mount } from '@ng-native/platform';
import { createFakeFabric } from '../test-utils.ts';
import { record } from '../device/recorder.ts';
import { agentBridge, type AgentBridgeOptions } from './bridge.ts';

const run = promisify(execFile);
const { withAgentBridge } = createRequire(import.meta.url)('../../agent/metro.cjs') as {
  withAgentBridge: (
    config: object,
    options?: { commandTimeout?: number },
  ) => {
    server: {
      enhanceMiddleware: (m: unknown, s: unknown) => (q: unknown, r: unknown, n: unknown) => void;
    };
  };
};
const cli = new URL('../../agent/cli.mjs', import.meta.url).pathname.replace(
  /^\/([A-Za-z]:)/,
  '$1',
);

@Component({
  selector: 'app-counter',
  imports: [Pressable, Text, TextInput],
  template: `
    <text>Count: {{ count() }}</text>
    <pressable accessibilityRole="button" accessibilityLabel="Add" (press)="add()">
      <text>Add</text>
    </pressable>
    <text-input placeholder="Name" (changeText)="name.set($event)" />
    <text-input placeholder="Locked" [editable]="false" (changeText)="name.set($event)" />
    <text-input placeholder="Code" [maxLength]="4" (changeText)="name.set($event)" />
    <text>Hello {{ name() }}</text>
  `,
})
class Counter {
  protected readonly count = signal(0);
  protected readonly name = signal('');
  protected add(): void {
    this.count.update((n) => n + 1);
    console.warn('added', this.count());
  }
}

const servers: Server[] = [];
const bridges: { stop(): void }[] = [];

/** A bridge that is stopped when its test ends, so the console it wraps is the real one again. */
function open(fabric: Parameters<typeof agentBridge>[0]) {
  const bridge = agentBridge(fabric);
  bridges.push(bridge);
  return bridge;
}

afterEach(() => {
  for (const bridge of bridges.splice(0)) bridge.stop();
});

/** A Metro with the bridge's middleware, on a free port. */
async function metro(options?: { commandTimeout?: number }): Promise<string> {
  const middleware = withAgentBridge({}, options).server.enhanceMiddleware(
    (_q: unknown, response: { statusCode: number; end(): void }) => {
      response.statusCode = 404;
      response.end();
    },
    {},
  );
  const server = createServer((q, r) => middleware(q, r, () => {}));
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  return `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
}

after(() => {
  for (const server of servers) {
    server.closeAllConnections();
    server.close();
  }
  setTimeout(() => process.exit(0), 50).unref();
});

const agent = async (url: string, ...args: string[]) =>
  (await run(process.execPath, [cli, ...args], { env: { ...process.env, METRO_URL: url } })).stdout;

/** Let the app's first poll arrive. */
const firstPoll = () => new Promise((resolve) => setTimeout(resolve, 300));

test('reads the screen, presses, types and reads logs through the CLI', async () => {
  const url = await metro();
  const bridge = open(createFakeFabric() as never);
  bridge.start(mount(1, Counter, bridge.fabric, {}), { url });
  await firstPoll();

  assert.match(await agent(url, 'screen'), /Text "Count: 0"/);
  const hits = JSON.parse(await agent(url, 'find', 'Role', '["button",{"name":"Add"}]')) as {
    id: number;
  }[];
  assert.equal(hits.length, 1);
  const pressed = await agent(url, 'press', String(hits[0]!.id));
  // The count's text changed in place: the same view, a different line.
  assert.match(
    pressed,
    /^Pressed #\d+\. Settled in \d+ ms; 1 lines of the screen are new and 1 are gone\./,
  );
  await agent(url, 'press', '--text', 'Add');
  assert.match(await agent(url, 'screen'), /Text "Count: 2"/);
  // A bare word is the view's text, as an agent is likely to write it.
  await agent(url, 'press', 'Add');
  assert.match(await agent(url, 'screen'), /Text "Count: 3"/);
  const field = JSON.parse(await agent(url, 'find', 'PlaceholderText', '["Name"]')) as {
    id: number;
  }[];
  await agent(url, 'type', String(field[0]!.id), 'Ada');
  assert.match(await agent(url, 'screen'), /Text "Hello Ada"/);
  // A bare word with no view of that text names the field by its placeholder.
  await agent(url, 'type', 'Name', 'Grace');
  assert.match(await agent(url, 'screen'), /Text "Hello Grace"/);
  // A query that finds nothing says so in a line, not with the whole tree a test would print.
  const missed = await agent(url, 'press', '--text', 'Nowhere').catch((error: Error) => error);
  assert.match(String(missed), /Unable to find a node with text "Nowhere"\. Read the screen/);
  assert.doesNotMatch(String(missed), /RawText/);
  await assert.rejects(
    agent(url, 'press', 'Nowhere'),
    /No view has the text, accessibility label or placeholder "Nowhere"/,
  );
  assert.match(await agent(url, 'logs'), /warn: added 2/);
  // A field that takes no typing is not typed into, and one with a maxLength takes that much.
  await assert.rejects(
    agent(url, 'type', 'Locked', 'Eve'),
    /The text field #\d+ is not editable\./,
  );
  assert.match(await agent(url, 'screen'), /Text "Hello Grace"/);
  assert.match(
    await agent(url, 'type', 'Code', '123456'),
    /^Typed the first 4 characters, its maxLength, into #\d+\./,
  );
  assert.match(await agent(url, 'screen'), /Text "Hello 1234"/);
});

/** Builds committed trees by hand, as the engine would hand them to Fabric. */
function builder(fabric: FabricUIManager) {
  let tag = 100;
  const node = (viewName: string, props: Record<string, unknown>, children: FabricNode[] = []) => {
    const created = fabric.createNode(tag++, viewName, 1, props, {});
    for (const child of children) fabric.appendChild(created, child);
    return created;
  };
  return {
    node,
    paragraph: (text: string, props: Record<string, unknown> = {}) =>
      node('Paragraph', props, [node('RawText', { text })]),
    commit(...roots: FabricNode[]) {
      const set = fabric.createChildSet(1);
      for (const root of roots) fabric.appendChildToSet(set, root);
      fabric.completeRoot(1, set);
    },
  };
}

test('the screen shows what is in front and in the window, and back says where it went', async () => {
  const url = await metro();
  const fake = createFakeFabric();
  fake.frames.set('root', { x: 0, y: 0, width: 400, height: 800 });
  fake.frames.set('far', { x: 0, y: 5000, width: 400, height: 20 });
  const bridge = open(fake as never);
  const { node, paragraph, commit } = builder(bridge.fabric);
  const screen = (title: string, ...content: FabricNode[]) =>
    node('RNSScreen', {}, [
      node('RNSScreenStackHeaderConfig', { title }),
      // A wrapper with one child and nothing shown, folded away.
      node('View', {}, [node('View', { testID: `${title}-body` }, content)]),
    ]);
  const home = screen('Home', paragraph('Under'));
  const feed = screen('Feed', paragraph('Top'), paragraph('Far', { nativeID: 'far' }));
  commit(node('View', { nativeID: 'root' }, [node('RNSScreenStack', {}, [home, feed])]));
  const options: AgentBridgeOptions = {
    url,
    // Pop the top screen as the router would: once its navigation ends, after the back returns.
    back: () =>
      void setTimeout(
        () =>
          commit(
            node('View', { nativeID: 'root' }, [
              node('RNSScreenStack', {}, [screen('Home', paragraph('Under'))]),
            ]),
          ),
        100,
      ),
  };
  bridge.start({ applicationRef: { tick() {} } } as never, options);
  await firstPoll();

  const shown = await agent(url, 'screen');
  assert.match(shown, /^Screen in front: "Feed"/);
  assert.match(shown, /Text "Top"/);
  assert.doesNotMatch(shown, /Under/, 'the screen under the top of the stack is left out');
  assert.doesNotMatch(shown, /Far/, 'a view outside the window is left out');
  assert.doesNotMatch(shown, /^\s*View #/m, 'a wrapper with nothing shown is folded away');
  // Far's paragraph and its text, and the six views of the Home screen under Feed.
  assert.match(shown, /\(8 more views are off screen or behind what is in front/);

  const all = await agent(url, 'screen', '--all');
  assert.match(all, /"Under"/);
  assert.match(all, /"Far"/);

  const back = await agent(url, 'back');
  assert.match(back, /^Went back\. Settled in \d+ ms; a different screen is in front: "Home";/);
  assert.match(await agent(url, 'screen'), /Text "Under"/);
});

test('an action waits for the app to be stable, as while a lazy route loads', async () => {
  const url = await metro();
  const bridge = open(createFakeFabric() as never);
  const { node, paragraph, commit } = builder(bridge.fabric);
  const stack = (...titles: string[]) =>
    node(
      'RNSScreenStack',
      {},
      titles.map((title) =>
        node('RNSScreen', {}, [node('RNSScreenStackHeaderConfig', { title }), paragraph(title)]),
      ),
    );
  // No engine here: a handler for the presses, as the engine registers its own.
  bridge.fabric.registerEventHandler!(() => {});
  const labelled = (label: string) => node('View', { accessibilityLabel: label });
  commit(stack('Home', 'Feed'), labelled('Close'), labelled('Twice'), labelled('Twice'));
  // Angular's isStable: false from the navigation's start until its route has loaded.
  const listeners: ((stable: boolean) => void)[] = [];
  const isStable = {
    subscribe(listener: (stable: boolean) => void) {
      listeners.push(listener);
      listener(true);
      return { unsubscribe() {} };
    },
  };
  const tell = (stable: boolean) => listeners.forEach((listener) => listener(stable));
  bridge.start({ applicationRef: { tick() {}, isStable } } as never, {
    url,
    back: () => {
      tell(false);
      // Nothing commits while the route loads, for longer than the quiet a commit is waited for.
      setTimeout(() => {
        commit(stack('Home'));
        tell(true);
      }, 400);
    },
  });
  await firstPoll();

  // A bare word with no view of that text names a view by its accessibility label, and only one.
  assert.match(await agent(url, 'press', 'Close'), /^Pressed #\d+\./);
  await assert.rejects(
    agent(url, 'press', 'Twice'),
    /2 views have the accessibility label "Twice": #\d+, #\d+\. Use one's number/,
  );

  assert.match(
    await agent(url, 'back'),
    /^Went back\. Settled in \d+ ms; a different screen is in front: "Home";/,
  );
});

test('back without one from the app says how to give it one', async () => {
  const url = await metro();
  const bridge = open(createFakeFabric() as never);
  bridge.start(mount(1, Counter, bridge.fabric, {}), { url });
  await firstPoll();
  await assert.rejects(agent(url, 'back'), /did not give the bridge a back: pass one to start\(\)/);
});

/** An app as Metro sees it: polls under a platform, answers each command with its platform. */
function fakeApp(url: string, platform: string) {
  const app = { polls: 0, stopping: new AbortController() };
  void (async () => {
    let reply: unknown = null;
    while (!app.stopping.signal.aborted) {
      app.polls++;
      const command = (await fetch(`${url}/ng-native/agent/poll`, {
        method: 'POST',
        body: JSON.stringify({ app: platform, platform, reply }),
        signal: app.stopping.signal,
      })
        .then((response) => response.json())
        .catch(() => null)) as { id: string } | null;
      reply = command && { id: command.id, result: `from ${platform}` };
    }
  })();
  return app;
}

test('two apps on one Metro each keep their poll, and --platform picks one', async () => {
  const url = await metro();
  const ios = fakeApp(url, 'ios');
  const android = fakeApp(url, 'android');
  await firstPoll();
  // Each app's poll stays open: the other's poll does not answer it.
  assert.equal(ios.polls + android.polls, 2);

  await assert.rejects(
    agent(url, 'screen'),
    /2 apps are connected \(ios and android\): pass --platform to pick one\./,
  );
  assert.equal(await agent(url, '--platform', 'android', 'screen'), 'from android\n');
  assert.equal(await agent(url, 'screen', '--platform', 'ios'), 'from ios\n');
  await assert.rejects(
    agent(url, '--platform', 'web', 'screen'),
    /No web app is connected to the agent bridge, only ios and android\./,
  );

  // An app that goes mid-poll is forgotten at once, so the other is the one app connected.
  android.stopping.abort();
  await firstPoll();
  assert.equal(await agent(url, 'screen'), 'from ios\n');
  ios.stopping.abort();
});

test('the bridge stops polling when its app is destroyed', async () => {
  const url = await metro();
  const warn = console.warn;
  const bridge = open(createFakeFabric() as never);
  assert.notEqual(console.warn, warn, 'the bridge keeps what the console prints');
  const app = mount(1, Counter, bridge.fabric, {});
  bridge.start(app, { url });
  await firstPoll();
  assert.match(await agent(url, 'screen'), /Count: 0/);
  app.applicationRef.destroy();
  await firstPoll();
  await assert.rejects(agent(url, 'screen'), /No app is connected to the agent bridge/);
  assert.equal(console.warn, warn, 'and puts the console back when its app is destroyed');
});

test('only this machine can send commands or read Metro output', async () => {
  const middleware = withAgentBridge({}).server.enhanceMiddleware(() => {}, {});
  const ask = (url: string, remoteAddress: string, headers: Record<string, string> = {}) =>
    new Promise<number>((resolve) => {
      const request = Object.assign(new EventEmitter(), {
        url,
        headers,
        socket: { remoteAddress },
      });
      const response = {
        writableEnded: false,
        writeHead: (status: number) => resolve(status),
        end() {},
        on() {},
      };
      middleware(request, response, () => resolve(0));
      setImmediate(() => request.emit('end'));
    });
  assert.equal(await ask('/ng-native/agent/command', '192.168.1.20'), 403);
  assert.equal(await ask('/ng-native/agent/metro-logs', '192.168.1.20'), 403);
  assert.equal(await ask('/ng-native/agent/metro-logs', '::ffff:127.0.0.1'), 200);
  assert.equal(await ask('/ng-native/agent/command', '::1'), 503);
  // A tunnel connects from this machine on behalf of anyone, and so does a page in a browser here.
  assert.equal(await ask('/ng-native/agent/command', '127.0.0.1', { 'x-forwarded-for': 'x' }), 403);
  assert.equal(
    await ask('/ng-native/agent/command', '127.0.0.1', { origin: 'https://example.com' }),
    403,
  );
  // A phone on the network loads the bundle from this Metro and polls it the same way.
  const poll = ask('/ng-native/agent/poll', '192.168.1.20');
  const status = await Promise.race([poll, new Promise((r) => setTimeout(() => r('open'), 100))]);
  assert.equal(status, 'open', 'a poll from the network is held open for a command');
});

test('the MCP server lists the tools and answers a call as the command line does', async () => {
  const url = await metro();
  const bridge = open(createFakeFabric() as never);
  bridge.start(mount(1, Counter, bridge.fabric, {}), { url });
  await firstPoll();

  const server = spawn(process.execPath, [cli, 'mcp'], {
    env: { ...process.env, METRO_URL: url },
  });
  const replies = new Map<number, (message: Record<string, unknown>) => void>();
  let buffer = '';
  server.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    buffer += chunk;
    const lines = buffer.split('\n');
    buffer = lines.pop()!;
    for (const line of lines) {
      const message = JSON.parse(line) as { id: number };
      replies.get(message.id)?.(message);
    }
  });
  let id = 0;
  const call = (method: string, params?: object) =>
    new Promise<Record<string, any>>((resolve) => {
      replies.set(++id, resolve);
      server.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  try {
    const init = await call('initialize', { protocolVersion: '2025-06-18' });
    assert.equal(init['result'].serverInfo.name, 'ng-native-agent');
    server.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');

    const { tools } = (await call('tools/list'))['result'];
    const press = tools.find((tool: { name: string }) => tool.name === 'press');
    assert.deepEqual(press.inputSchema.properties.platform.enum, ['ios', 'android']);
    const metroLogs = tools.find((tool: { name: string }) => tool.name === 'metro_logs');
    assert.equal(metroLogs.inputSchema.properties.platform, undefined);

    const pressed = (await call('tools/call', { name: 'press', arguments: { name: 'Add' } }))[
      'result'
    ];
    assert.match(pressed.content[0].text, /^Pressed #\d+\. Settled in \d+ ms;/);
    const screen = (await call('tools/call', { name: 'screen', arguments: {} }))['result'];
    assert.match(screen.content[0].text, /Text "Count: 1"/);

    const missed = (await call('tools/call', { name: 'press', arguments: { name: 'Nowhere' } }))[
      'result'
    ];
    assert.equal(missed.isError, true);
    assert.match(missed.content[0].text, /No view has the text/);
  } finally {
    server.kill();
  }
});

test('the screen shows the selected tab, a screen under a sheet, and no hidden view', async () => {
  const url = await metro();
  const bridge = open(createFakeFabric() as never);
  const { node, paragraph, commit } = builder(bridge.fabric);
  const tab = (screenKey: string, text: string) =>
    node('RNSTabsScreenIOS', { screenKey, title: `Tab ${screenKey}` }, [
      paragraph(text),
      node('View', { accessibilityElementsHidden: true }, [paragraph(`Hidden in ${text}`)]),
    ]);
  // What the app is told a tap on a tab is: the bar saying which tab was selected.
  const selected: unknown[] = [];
  bridge.fabric.registerEventHandler!((_target, type, event) => {
    if (type === 'topTabSelected') selected.push(event);
  });
  commit(
    // The router commits the selection inside navStateRequest, as native-tabs-outlet.ts sends it.
    node('RNSTabsHostIOS', { navStateRequest: { selectedScreenKey: 'b', baseProvenance: 3 } }, [
      tab('a', 'In A'),
      tab('b', 'In B'),
    ]),
    node('RNSScreenStack', {}, [
      node('RNSScreen', {}, [paragraph('Under the sheet')]),
      node('RNSScreen', { stackPresentation: 'formSheet' }, [paragraph('On the sheet')]),
    ]),
    node('View', { 'aria-hidden': true }, [paragraph('Hidden')]),
  );
  bridge.start({ applicationRef: { tick() {} } } as never, { url });
  await firstPoll();

  const shown = await agent(url, 'screen');
  assert.match(shown, /Text "In B"/, 'the selected tab shows');
  assert.doesNotMatch(shown, /In A/, 'a tab the bar is not showing is left out');
  assert.match(shown, /Text "Under the sheet"/, 'a sheet leaves the screen below showing');
  assert.match(shown, /Text "On the sheet"/);
  assert.doesNotMatch(shown, /Hidden/, 'a hidden view is left out, as a query leaves it out');

  // A tab the bar is not showing is still its item: named by its title, and pressed as a tap on it.
  assert.match(shown, /RNSTabsScreenIOS title="Tab a"/);
  assert.match(await agent(url, 'press', 'Tab a'), /^Pressed the tab #\d+\./);
  assert.deepEqual(selected, [
    { selectedScreenKey: 'a', provenance: 3, isRepeated: false, actionOrigin: 'user' },
  ]);
});

test('press reaches an app mounted after another on the same runtime', async () => {
  const url = await metro();
  // One runtime's Fabric, as getFabricUIManager marks it: the engines register one event handler
  // with it for good, so the second surface's bridge is never handed one of its own.
  const fake = createFakeFabric();
  Object.defineProperty(fake, Symbol.for('ng-native.fabricRuntime'), { value: {} });
  const first = open(fake as never);
  const app = mount(1, Counter, first.fabric, {});
  first.start(app, { url });
  await firstPoll();
  await agent(url, 'press', 'Add');
  app.applicationRef.destroy();

  const second = open(fake as never);
  second.start(mount(2, Counter, second.fabric, {}), { url });
  await firstPoll();
  assert.match(await agent(url, 'press', 'Add'), /^Pressed #\d+\. Settled in \d+ ms; 1 lines/);
  assert.match(await agent(url, 'screen'), /Text "Count: 1"/);
});

/** Poll Metro once as an app would, answering the command before with `reply`. */
const pollOnce = (url: string, reply: unknown = null, signal?: AbortSignal, app = 'one') =>
  fetch(`${url}/ng-native/agent/poll`, {
    method: 'POST',
    body: JSON.stringify({ app, platform: 'ios', reply }),
    signal,
  }).then(
    (response) =>
      response.json() as Promise<{ id: string; name: string; args?: { text?: string } } | null>,
  );

test('a command that timed out waiting for the app is not run later', async () => {
  const url = await metro({ commandTimeout: 300 });
  // The app takes a first command and is busy with it: it is not polling.
  const taking = pollOnce(url);
  await firstPoll();
  const slow = agent(url, 'screen').catch((error: Error) => String(error));
  const taken = await taking;
  assert.equal(taken?.name, 'screen');
  const late = agent(url, 'press', 'Send').catch((error: Error) => String(error));
  assert.match(await slow, /The app took screen and did not answer in time: it may still run\./);
  assert.match(await late, /The app did not take press in time, so it was not run\./);

  // The app polls again: the press that was answered as not run must not arrive.
  const stopping = new AbortController();
  const next = pollOnce(url, { id: taken!.id, result: '' }, stopping.signal).catch(() => 'open');
  const arrived = await Promise.race([next, new Promise((r) => setTimeout(() => r('open'), 300))]);
  stopping.abort();
  assert.equal(arrived, 'open');
});

test('an answer too large for Metro is refused, and the app answers that it was', async () => {
  const url = await metro();
  const refused = await fetch(`${url}/ng-native/agent/poll`, {
    method: 'POST',
    body: JSON.stringify({ app: 'big', platform: 'ios', reply: 'x'.repeat(9 << 20) }),
  });
  assert.equal(refused.status, 413);

  // A Metro that hands one command and refuses its answer: the app must not send it again.
  const bodies: { reply?: { id?: string; error?: string; result?: string } }[] = [];
  const server = createServer((request, response) => {
    let text = '';
    request.on('data', (chunk) => (text += chunk));
    request.on('end', () => {
      bodies.push(JSON.parse(text));
      const status = bodies.length === 2 ? 413 : 200;
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(bodies.length === 1 ? { id: 'a-7', name: 'screen' } : null));
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const bridge = open(createFakeFabric() as never);
  bridge.start(mount(1, Counter, bridge.fabric, {}), { url: `http://127.0.0.1:${port}` });
  await firstPoll();
  assert.match(String(bodies[1]?.reply?.result), /Count: 0/);
  assert.equal(bodies[2]?.reply?.id, 'a-7');
  assert.match(String(bodies[2]?.reply?.error), /The answer was too large to send/);
  assert.equal(bodies[3]?.reply, null, 'and the refusal is said once');

  // One huge log entry is kept in part, so the logs still fit in an answer.
  const real = await metro();
  const logging = open(createFakeFabric() as never);
  logging.start(mount(2, Counter, logging.fabric, {}), { url: real });
  console.info('x'.repeat(9 << 20));
  await firstPoll();
  assert.match(await agent(real, 'logs'), /info: x{4000} \.\.\. \(\d+ more characters\)/);
});

test('bridges that overlap put the console back, whichever stops first', () => {
  const warn = console.warn;
  const first = agentBridge(createFakeFabric() as never);
  const second = agentBridge(createFakeFabric() as never);
  first.stop();
  assert.notEqual(console.warn, warn, 'the second bridge is still listening');
  second.stop();
  assert.equal(console.warn, warn);
});

test('reload goes through the reload the platform set', async () => {
  const url = await metro();
  const scope = globalThis as { __angularNativeReload?: () => void };
  const before = scope.__angularNativeReload;
  let reloaded = 0;
  scope.__angularNativeReload = () => reloaded++;
  try {
    const bridge = open(createFakeFabric() as never);
    bridge.start(mount(1, Counter, bridge.fabric, {}), { url });
    await firstPoll();
    assert.match(await agent(url, 'reload'), /^Reloading\./);
    await firstPoll();
    assert.equal(reloaded, 1);
  } finally {
    scope.__angularNativeReload = before;
  }
});

test('a tab with no stack of its own is the screen in front, by its title', async () => {
  const url = await metro();
  const bridge = open(createFakeFabric() as never);
  const { node, paragraph, commit } = builder(bridge.fabric);
  commit(
    // The first tab is the one selected: the last tab committed is not the one in front.
    node('RNSTabsHostAndroid', { navStateRequest: { selectedScreenKey: 'library' } }, [
      node('RNSTabsScreenAndroid', { screenKey: 'library', title: 'Library' }, [
        paragraph('Albums'),
      ]),
      node('RNSTabsScreenAndroid', { screenKey: 'search', title: 'Search' }, [paragraph('Find')]),
    ]),
  );
  bridge.start({ applicationRef: { tick() {} } } as never, { url });
  await firstPoll();
  assert.match(await agent(url, 'screen'), /^Screen in front: "Library"\n/);
});

test('only the app a command went to answers it, and no answer to another Metro does', async () => {
  const url = await metro({ commandTimeout: 2000 });
  const taking = pollOnce(url);
  await firstPoll();
  const asked = agent(url, 'screen');
  const taken = (await taking)!;
  // Another app answers with the command's id, as one would whose Metro counted from 1 again.
  const stopping = new AbortController();
  void pollOnce(url, { id: taken.id, result: 'from two' }, stopping.signal, 'two').catch(() => {});
  await firstPoll();
  void pollOnce(url, { id: taken.id, result: 'from one' }, stopping.signal).catch(() => {});
  assert.equal(await asked, 'from one\n');
  stopping.abort();

  // A Metro started again names its commands apart from the one before it, so the answer an app
  // sends again once Metro is back, to a command of the old one, matches none of the new.
  const restarted = await metro();
  const retaking = pollOnce(restarted);
  await firstPoll();
  const again = agent(restarted, 'screen');
  const retaken = (await retaking)!;
  assert.notEqual(retaken.id, taken.id);
  // The app is busy with that command when another is sent: an answer naming the one it has not
  // taken yet, as its number is easy to guess, answers nothing.
  const queued = agent(restarted, 'screen');
  await firstPoll();
  const guessed = retaken.id.replace(/\d+$/, (n) => String(Number(n) + 1));
  const next = (await pollOnce(restarted, { id: guessed, result: 'early' }))!;
  assert.equal(next.id, guessed);
  void pollOnce(restarted, { id: retaken.id, result: 'done' });
  assert.equal(await again, 'done\n');
  void pollOnce(restarted, { id: guessed, result: 'in turn' });
  assert.equal(await queued, 'in turn\n');
});

/** Send a body in the pieces given, each in its own packet. */
const postInPieces = (url: string, pieces: Buffer[]) =>
  new Promise<string>((resolve, reject) => {
    const request = httpRequest(url, { method: 'POST' }, (response) => {
      let text = '';
      response.setEncoding('utf8').on('data', (chunk: string) => (text += chunk));
      response.on('end', () => resolve(text));
    });
    request.on('error', reject);
    request.setNoDelay(true);
    void (async () => {
      for (const piece of pieces) {
        request.write(piece);
        await new Promise((sent) => setTimeout(sent, 50));
      }
      request.end();
    })();
  });

/** A body cut inside its first character of several bytes. */
const cutInACharacter = (value: unknown, character: string): Buffer[] => {
  const body = Buffer.from(JSON.stringify(value));
  const at = body.indexOf(Buffer.from(character)) + 1;
  return [body.subarray(0, at), body.subarray(at)];
};

test('a character split between two packets reaches the app and the agent whole', async () => {
  const url = await metro();
  const said = 'שלום 😀';
  const taking = pollOnce(url);
  await firstPoll();
  // The agent's command, cut inside the first Hebrew letter.
  const asked = postInPieces(
    `${url}/ng-native/agent/command`,
    cutInACharacter({ name: 'type', args: { text: said } }, 'ש'),
  );
  const taken = (await taking)!;
  assert.equal(taken.args?.text, said);
  // And the app's answer, cut inside the emoji.
  void postInPieces(
    `${url}/ng-native/agent/poll`,
    cutInACharacter({ app: 'one', platform: 'ios', reply: { id: taken.id, result: said } }, '😀'),
  ).catch(() => {});
  assert.equal((JSON.parse(await asked) as { result: string }).result, said);
});

test('a Metro without the bridge is asked again after a wait, and said once', async () => {
  let wrapped = false;
  const polls: { reply?: { id?: string; result?: string } | null }[] = [];
  const server = createServer((request, response) => {
    let text = '';
    request.on('data', (chunk) => (text += chunk));
    request.on('end', () => {
      if (wrapped) polls.push(JSON.parse(text));
      else polls.push({});
      response.writeHead(wrapped ? 200 : 404, { 'content-type': 'application/json' });
      const first = wrapped && !polls.some((poll) => poll.reply);
      response.end(JSON.stringify(first ? { id: 'a-1', name: 'screen' } : null));
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const url = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
  const warn = console.warn;
  const warned: string[] = [];
  console.warn = (...values: unknown[]) => warned.push(values.join(' '));
  try {
    const bridge = open(createFakeFabric() as never);
    bridge.start(mount(1, Counter, bridge.fabric, {}), { url });
    await firstPoll();
    assert.equal(polls.length, 1, 'the route that is missing is not asked for in a loop');
    await new Promise((resolve) => setTimeout(resolve, 1000));
    assert.equal(polls.length, 2);
    // Metro is started again with the bridge: the app finds it at its next try.
    wrapped = true;
    await new Promise((resolve) => setTimeout(resolve, 2500));
    assert.ok(polls.some((poll) => /Count: 0/.test(String(poll.reply?.result))));
    assert.deepEqual(
      warned.filter((text) => /agent bridge got 404/.test(text)).length,
      1,
      warned.join('\n'),
    );
  } finally {
    console.warn = warn;
  }
});

test('an id or a view names only what is in front, and typing needs one field', async () => {
  const url = await metro();
  const bridge = open(createFakeFabric() as never);
  const { node, commit } = builder(bridge.fabric);
  const typed: unknown[] = [];
  bridge.fabric.registerEventHandler!((_target, type, event) => {
    if (type === 'topChange') typed.push((event as { target: number }).target);
  });
  const field = (placeholder: string) => node('AndroidTextInput', { placeholder });
  commit(
    node('RNSTabsHostAndroid', { navStateRequest: { selectedScreenKey: 'b' } }, [
      node('RNSTabsScreenAndroid', { screenKey: 'a', title: 'A' }, [field('In A')]),
      node('RNSTabsScreenAndroid', { screenKey: 'b', title: 'B' }, [field('In B')]),
    ]),
    node('RNSScreenStack', { accessibilityLabel: 'Stack' }, [
      node('RNSScreen', {}, [field('Under')]),
      node('RNSScreen', {}, [
        node('View', { accessibilityLabel: 'Form' }, [field('First'), field('Second')]),
      ]),
    ]),
  );
  bridge.start({ applicationRef: { tick() {} } } as never, { url });
  await firstPoll();
  const all = await agent(url, 'screen', '--all');
  const id = (placeholder: string) =>
    new RegExp(`placeholder="${placeholder}" #(\\d+)`).exec(all)![1]!;
  const host = /RNSTabsHostAndroid #(\d+)/.exec(all)![1]!;

  // The bar holds the field of the tab it shows and of the one it does not: only the first is typed into.
  assert.match(await agent(url, 'type', host, 'x'), new RegExp(`^Typed into #${id('In B')}\\.`));
  assert.deepEqual(typed, [Number(id('In B'))]);
  // An id kept from before a navigation, of a view a screen now covers or a tab no longer shows.
  for (const hidden of ['In A', 'Under'])
    await assert.rejects(
      agent(url, 'type', id(hidden), 'x'),
      /The view #\d+ is hidden or behind what is in front now\. Read the screen again\./,
    );
  await assert.rejects(agent(url, 'press', '999'), /No view #999 on screen now\./);
  await assert.rejects(
    agent(url, 'type', 'Form', 'x'),
    new RegExp(`2 text fields are under #\\d+: #${id('First')}, #${id('Second')}\\. Use one's`),
  );
  assert.equal(typed.length, 1);
  // A tab the bar is not showing is still its item, and pressed by its number.
  const tabA = /RNSTabsScreenAndroid title="A" #(\d+)/.exec(all)![1]!;
  assert.match(await agent(url, 'press', tabA), /^Pressed the tab #\d+\./);
});

test('a press on a native button or switch fires what the control fires, once', async () => {
  const url = await metro();
  const bridge = open(createFakeFabric() as never);
  const { node, commit } = builder(bridge.fabric);
  const fired: unknown[] = [];
  bridge.fabric.registerEventHandler!((_target, type, event) => {
    if (!/^topTouch/.test(type)) fired.push([type, event]);
  });
  commit(
    node('NgNativeButton', { title: 'Buy' }),
    node('NgNativeButton', { title: 'Sold out', enabled: false }),
    node('Switch', { value: true }),
    node('Switch', { value: false, disabled: true }),
  );
  bridge.start({ applicationRef: { tick() {} } } as never, { url });
  await firstPoll();
  // The four views, in the order committed: the builder numbers them from 100.
  for (const id of ['100', '101', '102', '103'])
    assert.match(await agent(url, 'press', id), /^Pressed #\d+\./);
  assert.deepEqual(fired, [
    ['topButtonPress', { target: 100 }],
    ['topChange', { target: 102, value: false }],
  ]);
});

test('a press on a tab says what its bar last showed, and never an older count', async () => {
  const url = await metro();
  const fake = createFakeFabric();
  const bridge = open(fake as never);
  const { node, commit } = builder(bridge.fabric);
  const selected: unknown[] = [];
  bridge.fabric.registerEventHandler!((_target, type, event) => {
    if (type === 'topTabSelected') selected.push(event);
  });
  const tabs = ['a', 'b'].map((screenKey) =>
    node('RNSTabsScreenIOS', { screenKey, title: `Tab ${screenKey}` }),
  );
  const host = node(
    'RNSTabsHostIOS',
    { navStateRequest: { selectedScreenKey: 'b', baseProvenance: 3 } },
    tabs,
  );
  commit(host);
  bridge.start({ applicationRef: { tick() {} } } as never, { url });
  await firstPoll();
  const tap = async (title: string) => {
    selected.length = 0;
    await agent(url, 'press', title);
    return selected.at(-1) as { provenance: number; isRepeated: boolean };
  };
  const native = (selectedScreenKey: string, provenance: number, actionOrigin: string) =>
    fake.emit(host as never, 'topTabSelected', { selectedScreenKey, provenance, actionOrigin });

  // The tab the app asked for is the one in front: a tap on it is a repeat, which the app leaves
  // a running navigation alone for.
  assert.deepEqual(await tap('Tab b'), {
    selectedScreenKey: 'b',
    provenance: 3,
    isRepeated: true,
    actionOrigin: 'user',
  });
  // Native did what the app asked and counted it: its count is the one a tap carries now.
  native('b', 4, 'programmatic-js');
  assert.deepEqual(await tap('Tab a'), {
    selectedScreenKey: 'a',
    provenance: 4,
    isRepeated: false,
    actionOrigin: 'user',
  });
  // While the app has not answered that tap, as while a guard runs, the bar is on the tab tapped.
  assert.equal((await tap('Tab a')).isRepeated, true);
  assert.equal((await tap('Tab b')).isRepeated, false, 'a tap back to the tab the app is still on');
  // A finger on the real bar, then the agent on the same tab.
  native('a', 5, 'user');
  assert.deepEqual(await tap('Tab a'), {
    selectedScreenKey: 'a',
    provenance: 5,
    isRepeated: true,
    actionOrigin: 'user',
  });
  // The app asks for a tab again, with a count behind native's: the tab is the app's, not the count.
  commit(
    bridge.fabric.cloneNodeWithNewProps(host, {
      navStateRequest: { selectedScreenKey: 'b', baseProvenance: 4 },
    }),
  );
  assert.deepEqual(await tap('Tab b'), {
    selectedScreenKey: 'b',
    provenance: 5,
    isRepeated: true,
    actionOrigin: 'user',
  });
});

test('a press says why it cannot be sent when a surface was mounted before the bridge', async () => {
  const url = await metro();
  const fake = createFakeFabric();
  Object.defineProperty(fake, Symbol.for('ng-native.fabricRuntime'), { value: {} });
  // A surface on the runtime's own Fabric takes the one registration the engines make with it.
  const plain = mount(1, Counter, fake as never, {});
  plain.applicationRef.destroy();
  const bridge = open(fake as never);
  bridge.start(mount(2, Counter, bridge.fabric, {}), { url });
  await firstPoll();
  assert.match(await agent(url, 'screen'), /Text "Count: 0"/);
  await assert.rejects(
    agent(url, 'press', 'Add'),
    /Cannot send topTouchStart: a surface was mounted on this runtime before the first one recorded/,
  );
});

test('a stopped recorder and what it recorded are released while the runtime runs on', async () => {
  setFlagsFromString('--expose-gc');
  const gc = runInNewContext('gc') as () => void;
  // The runtime's Fabric keeps the handler it was given, as native does, for good.
  const fake = createFakeFabric();
  Object.defineProperty(fake, Symbol.for('ng-native.fabricRuntime'), { value: {} });
  const surface = (rootTag: number): WeakRef<object> => {
    const recorder = record(fake as never);
    const { node, commit } = builder(recorder.fabric);
    recorder.fabric.registerEventHandler!(() => {});
    commit(node('View', { rootTag }));
    recorder.stop();
    return new WeakRef(recorder.committed()[0]!);
  };
  const released = [surface(1), surface(2)];
  for (let pass = 0; pass < 5; pass++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    gc();
  }
  assert.deepEqual(
    released.map((root) => root.deref()),
    [undefined, undefined],
  );
});
