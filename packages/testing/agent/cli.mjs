#!/usr/bin/env node
/**
 * `ng-native-agent`: see and drive a running app in development, for a coding agent.
 *
 *   ng-native-agent screen [--all]              what is in front, one view a line, with ids and frames
 *   ng-native-agent find Role '["button",{"name":"Save"}]'
 *   ng-native-agent press 42 | press Save | press --text Save
 *   ng-native-agent type 42 "hello" [--submit] | type Message "hello"
 *   ng-native-agent logs                        the app's console and uncaught errors
 *   ng-native-agent metro-logs                  what Metro printed: bundling errors, dropped CSS
 *   ng-native-agent screenshot [file.png]       iOS simulator or Android emulator
 *   ng-native-agent back                        go back, as the platform's back would
 *   ng-native-agent reload
 *   ng-native-agent mcp                         the same, as an MCP server on stdio
 *
 * METRO_URL picks the Metro (default http://localhost:8081). With an iOS and an Android app on the
 * same Metro, `--platform ios` or `--platform android` picks one, for every command.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

const METRO = process.env.METRO_URL ?? 'http://localhost:8081';
const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

/** The app to talk to when more than one is connected: `ios`, `android`, or any. */
let platform = '';
/** The MCP server's platform when a call names none: its own `--platform`. */
let defaultPlatform = '';

async function command(name, args = {}) {
  let response;
  try {
    response = await fetch(`${METRO}/ng-native/agent/command`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name, args, platform: platform || undefined }),
    });
  } catch {
    throw new Error(`No Metro at ${METRO}. Start the app with npm start.`);
  }
  const reply = await response.json();
  // Something native over the app, which the committed tree cannot show.
  if (reply?.notice) notices.push(reply.notice);
  if (reply?.error) throw new Error(reply.error);
  return reply.result;
}

const notices = [];
/** The notices the app sent with its last answers, once each. */
const takeNotices = () => [...new Set(notices.splice(0))];

async function metroLogs(lines = 200) {
  const response = await fetch(`${METRO}/ng-native/agent/metro-logs?lines=${lines}`);
  return (await response.json()).join('\n');
}

/** A PNG of the booted iOS simulator, or else the Android device adb sees. */
function screenshot() {
  if (platform !== 'android') {
    try {
      return simulatorScreenshot();
    } catch (error) {
      if (platform === 'ios') throw error;
      // No Xcode or no booted simulator here; try Android.
    }
  }
  const bytes = execFileSync('adb', ['exec-out', 'screencap', '-p'], {
    maxBuffer: 64 << 20,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  // adb exits with 0 when screencap fails on the device, and its output is then the error.
  if (bytes.subarray(1, 4).toString('latin1') !== 'PNG')
    throw new Error(`The device took no screenshot: ${bytes.toString('utf8', 0, 200).trim()}`);
  return bytes;
}

function simulatorScreenshot() {
  const booted = execFileSync('xcrun', ['simctl', 'list', 'devices', 'booted'], {
    encoding: 'utf8',
  });
  if (!/\(Booted\)/.test(booted)) throw new Error('No iOS simulator is booted.');
  return execFileSync('xcrun', ['simctl', 'io', 'booted', 'screenshot', '--type=png', '-'], {
    maxBuffer: 64 << 20,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
}

const TOOLS = [
  {
    name: 'screen',
    description:
      'What the app shows now, as the engine committed it: one native view a line, indented by depth, with its identifying props, an #id to act on and its frame in points [x,y widthxheight]. Only the screen in front and what is inside the window, with wrapper views folded away; all shows every committed view. The native header and system alerts are not views the app committed: a screenshot shows them.',
    inputSchema: { type: 'object', properties: { all: { type: 'boolean' } } },
    run: (args) => command('screen', args),
  },
  {
    name: 'find',
    description:
      'Find views with a Testing Library query. by is Role, Text, LabelText, PlaceholderText, DisplayValue or TestId; query is its arguments, e.g. ["button", {"name": "Save"}] for Role.',
    inputSchema: {
      type: 'object',
      properties: { by: { type: 'string' }, query: { type: 'array' } },
      required: ['by', 'query'],
    },
    run: (args) => command('find', args).then((hits) => JSON.stringify(hits, null, 2)),
  },
  {
    name: 'press',
    description:
      'Press a view the way a finger reaches the engine: touch start and end through its event handler. Give id from screen or find; or name, the text, accessibility label or placeholder of one view, or the title of a tab in a native tab bar; or by and query as find takes them. It does not go through native gesture recognisers. Answers once the app has settled, with what changed.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'number' },
        name: { type: 'string' },
        by: { type: 'string' },
        query: { type: 'array' },
      },
    },
    run: (args) => command('press', args),
  },
  {
    name: 'type',
    description:
      'Replace the text of the text field at or under a view (id, name, or by and query, as press takes them), as the field reports typing to the engine. submit also presses return, which only does something where the field handles it: many forms send from a button instead. Answers once the app has settled, with what changed.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'number' },
        name: { type: 'string' },
        by: { type: 'string' },
        query: { type: 'array' },
        text: { type: 'string' },
        submit: { type: 'boolean' },
      },
      required: ['text'],
    },
    run: (args) => command('type', args),
  },
  {
    name: 'logs',
    description:
      "The app's console output and uncaught errors, newest last. since is a timestamp in ms.",
    inputSchema: { type: 'object', properties: { since: { type: 'number' } } },
    run: (args) =>
      command('logs', args).then(
        (entries) =>
          entries.map((e) => `${new Date(e.at).toISOString()} ${e.level}: ${e.text}`).join('\n') ||
          '(none)',
      ),
  },
  {
    name: 'metro_logs',
    description:
      "What Metro printed: bundling and transform errors, and Angular Native's build warnings such as CSS declarations it dropped.",
    inputSchema: { type: 'object', properties: { lines: { type: 'number' } } },
    run: (args) => metroLogs(args.lines),
  },
  {
    name: 'screenshot',
    description:
      'A screenshot of the booted iOS simulator, or else of the Android device adb sees.',
    inputSchema: { type: 'object', properties: {} },
    run: () => ({ image: screenshot() }),
  },
  {
    name: 'back',
    description:
      "Go back as the platform's back would: pop the screen in front, or close what it presented. Answers once the app has settled, with what changed.",
    inputSchema: { type: 'object', properties: {} },
    run: () => command('back'),
  },
  {
    name: 'reload',
    description: 'Reload the JavaScript bundle, as pressing r in Metro does.',
    inputSchema: { type: 'object', properties: {} },
    run: () => command('reload'),
  },
];

const write = (message) =>
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');

const PLATFORM = {
  type: 'string',
  enum: ['ios', 'android'],
  description: 'Which app, when an iOS and an Android app are both connected to this Metro.',
};

/** A tool as tools/list shows it: every tool but metro_logs can pick the app by platform. */
function listed({ run, ...tool }) {
  if (tool.name === 'metro_logs') return tool;
  const { properties } = tool.inputSchema;
  return {
    ...tool,
    inputSchema: { ...tool.inputSchema, properties: { ...properties, platform: PLATFORM } },
  };
}

/** One tool call's MCP content: the notices the app sent with it, then its text or image. */
async function call(params) {
  const tool = TOOLS.find((t) => t.name === params.name);
  if (!tool) return { content: [{ type: 'text', text: `No tool ${params.name}` }], isError: true };
  const { platform: chosen, ...args } = params.arguments ?? {};
  platform = chosen ?? defaultPlatform;
  try {
    const result = await tool.run(args);
    const content = result?.image
      ? [{ type: 'image', data: result.image.toString('base64'), mimeType: 'image/png' }]
      : [{ type: 'text', text: typeof result === 'string' ? result : JSON.stringify(result) }];
    return { content: [...takeNotices().map((text) => ({ type: 'text', text })), ...content] };
  } catch (error) {
    return {
      content: [{ type: 'text', text: [...takeNotices(), error.message].join('\n') }],
      isError: true,
    };
  }
}

async function answer({ id, method, params }) {
  if (method === 'initialize') {
    return write({
      id,
      result: {
        protocolVersion: params?.protocolVersion ?? '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'ng-native-agent', version },
      },
    });
  }
  if (method === 'tools/list') return write({ id, result: { tools: TOOLS.map(listed) } });
  if (method === 'tools/call') return write({ id, result: await call(params) });
  if (id === undefined) return; // A notification.
  if (method === 'ping') return write({ id, result: {} });
  write({ id, error: { code: -32601, message: `No method ${method}` } });
}

/** An MCP server on stdio, one message a line, answered in order. */
function mcp() {
  let buffer = '';
  let queue = Promise.resolve();
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buffer += chunk;
    const lines = buffer.split('\n');
    buffer = lines.pop();
    for (const line of lines.filter((l) => l.trim())) {
      queue = queue
        .then(() => answer(JSON.parse(line)))
        .catch((error) => console.error(error.message));
    }
  });
}

/**
 * The view a command line names: `42` by its number, `--text Save` by its text, and `Save` by its
 * text, accessibility label or placeholder, whichever names one view.
 */
function targetOf(rest) {
  if (rest[0] === '--text') return { by: 'Text', query: [rest[1]] };
  const word = rest[0] ?? '';
  return /^#?\d+$/.test(word) ? { id: Number(word.replace('#', '')) } : { name: word };
}

/** The command line's arguments as the tool takes them. */
function argsOf(name, rest) {
  const flag = rest[0] === '--text';
  const target = targetOf(rest);
  switch (name) {
    case 'screen':
      return { all: rest.includes('--all') };
    case 'find':
      return { by: rest[0], query: JSON.parse(rest[1] ?? '[]') };
    case 'press':
      return target;
    case 'type':
      return { ...target, text: rest[flag ? 2 : 1], submit: rest.includes('--submit') };
    default:
      return {};
  }
}

async function main() {
  const argv = process.argv.slice(2);
  const at = argv.indexOf('--platform');
  if (at >= 0) platform = argv.splice(at, 2)[1] ?? '';
  const [name, ...rest] = argv;
  if (name === 'mcp') {
    defaultPlatform = platform;
    return mcp();
  }
  if (name === 'screenshot') {
    const file = rest[0] ?? 'screenshot.png';
    writeFileSync(file, screenshot());
    return console.log(file);
  }
  if (name === 'metro-logs') return console.log(await metroLogs(Number(rest[0] ?? 200)));
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) {
    console.error(
      'Commands: screen, find, press, type, back, logs, metro-logs, screenshot, reload, mcp',
    );
    process.exit(2);
  }
  const result = await tool.run(argsOf(name, rest));
  for (const notice of takeNotices()) console.log(`Note: ${notice}`);
  console.log(result);
}

main().catch((error) => {
  for (const notice of takeNotices()) console.error(`Note: ${notice}`);
  console.error(error.message);
  process.exit(1);
});
